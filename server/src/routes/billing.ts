import type { FastifyInstance } from 'fastify';
import QRCode from 'qrcode';
import { z } from 'zod';
import { access, approvalSchema, approvers, audit, requireApproval, type User } from '../auth.js';
import { billSchema, calculateBill, invoiceFull, settle, shiftTotals } from '../billing.js';
import { bad, conflict, need, one, pool, rows, settings, tx, type Db } from '../db.js';
import { publish } from '../events.js';
import { khqrPayload } from '../khqr.js';
import { cents, tender, toKhr, usd } from '../money.js';
import { nextNo, ORDER_SQL, recalcOrder, setTableStatus } from '../orders.js';
import { receiptPdf } from '../pdf.js';
import { body, intParam, money, query, reason } from './util.js';

const changed = () => publish('orders', 'tables', 'billing', 'dashboard');

async function openShift(db: Db, user: User) {
  const s = await one(db, 'SELECT shift_id FROM cash_shift WHERE user_id = $1 AND closed_at IS NULL FOR SHARE', [user.userId]);
  if (!s) throw conflict('Open your cashier shift first');
  return s.shift_id as number;
}

export default async function (app: FastifyInstance) {
  app.get('/api/approvers', access('staff'), () => approvers(pool));
  app.get('/api/payment-methods', access('staff'), () => rows(pool, `SELECT * FROM payment_method ORDER BY is_cash DESC, shows_khqr DESC, method_name`));

  app.get('/api/billing/queue', access('billing.view'), () =>
    rows(pool, `${ORDER_SQL} WHERE o.order_status NOT IN ('Paid','Cancelled') AND EXISTS (SELECT 1 FROM order_detail d WHERE d.order_id = o.order_id AND d.status <> 'Cancelled')
      ORDER BY EXISTS (SELECT 1 FROM dining_table t WHERE t.table_no = o.table_no AND t.table_status = 'Waiting for Bill') DESC, o.order_id`),
  );
  app.get('/api/orders/:id/invoices', access('billing.view'), async (req) => {
    const list = await rows(pool, `SELECT invoice_id FROM invoice WHERE order_id = $1 AND status <> 'Void' ORDER BY 1`, [intParam(req)]);
    return Promise.all(list.map((i) => invoiceFull(pool, i.invoice_id)));
  });
  app.post('/api/orders/:id/request-bill', access('orders.edit'), async (req) => {
    const id = intParam(req);
    await tx(async (db) => {
      const o = await need(db, 'Order', 'SELECT * FROM orders WHERE order_id = $1 FOR UPDATE', [id]);
      if (['Paid', 'Cancelled'].includes(o.order_status)) throw conflict('This order is closed');
      await setTableStatus(db, o.table_no, 'Waiting for Bill');
      await audit(db, req, 'Request bill', 'Order', id);
    });
    changed();
    return { ok: true };
  });

  app.post('/api/orders/:id/bill/preview', access('billing.add'), async (req) => {
    const order = await need(pool, 'Order', 'SELECT * FROM orders WHERE order_id = $1', [intParam(req)]);
    return calculateBill(pool, order, body(req, billSchema));
  });
  app.post('/api/orders/:id/bill', access('billing.add'), async (req) => {
    const id = intParam(req);
    const b = body(req, billSchema.extend({ approval: approvalSchema.optional() }));
    const pre = await need(pool, 'Order', 'SELECT * FROM orders WHERE order_id = $1', [id]);
    const approver = (await calculateBill(pool, pre, b)).needsApproval ? await requireApproval(req, b.approval) : null;
    const ids = await tx(async (db) => {
      const order = await need(db, 'Order', 'SELECT * FROM orders WHERE order_id = $1 FOR UPDATE', [id]);
      if (['Paid', 'Cancelled'].includes(order.order_status)) throw conflict('This order is closed');
      if (await one(db, `SELECT 1 FROM invoice WHERE order_id = $1 AND status IN ('Open','Paid')`, [id])) throw conflict('A bill was already issued for this order');
      if (order.customer_id) await db.query('SELECT 1 FROM customer WHERE customer_id = $1 FOR UPDATE', [order.customer_id]); // points balance
      const bill = await calculateBill(db, order, b);
      if (bill.needsApproval && !approver) throw conflict('The order changed. Please review the bill again.');
      const out: number[] = [];
      for (const i of bill.invoices) {
        const inv = await one(
          db,
          `INSERT INTO invoice (invoice_no, order_id, label, subtotal, discount, service_charge, room_charge, delivery_fee, vat_rate, service_rate, vat, total, khr_per_usd, method_name, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING invoice_id`,
          [await nextNo(db, 'invoice_no_seq', 'INV', 6), id, i.label, i.subtotal, i.discount, i.service, i.room, i.delivery, bill.vatRate, bill.serviceRate, i.vat, i.total, bill.rate, bill.method, req.user!.userId],
        );
        out.push(inv!.invoice_id);
        for (const l of i.lines) await db.query('INSERT INTO invoice_line VALUES ($1,$2,$3,$4)', [inv!.invoice_id, l.id, l.qty, l.amount]);
        for (const d of i.discounts)
          await db.query('INSERT INTO invoice_discount (invoice_id, promotion_id, description, amount, approved_by) VALUES ($1,$2,$3,$4,$5)',
            [inv!.invoice_id, d.promotionId, d.description, d.amount, d.description === bill.manualLabel ? approver : null]);
      }
      if (bill.pointsUsed) await db.query('INSERT INTO loyalty_txn (customer_id, invoice_id, points) VALUES ($1,$2,$3)', [order.customer_id, out[0], -bill.pointsUsed]);
      await setTableStatus(db, order.table_no, 'Waiting for Bill');
      await audit(db, req, 'Issue bill', 'Order', id, { total: bill.total, bills: out.length, discount: bill.discount, manual: b.manual ?? null }, approver);
      for (const i of out) await settle(db, i); // a fully discounted bill needs no payment
      return out;
    });
    changed();
    return Promise.all(ids.map((i) => invoiceFull(pool, i)));
  });

  const sensitive = z.object({ reason, approval: approvalSchema.optional() });
  app.post('/api/orders/:id/bill/void', access('billing.add'), async (req) => {
    const id = intParam(req);
    const b = body(req, sensitive);
    const approver = await requireApproval(req, b.approval);
    await tx(async (db) => {
      const o = await need(db, 'Order', 'SELECT * FROM orders WHERE order_id = $1 FOR UPDATE', [id]);
      const inv = await rows(db, `SELECT invoice_id, invoice_no, status, total FROM invoice WHERE order_id = $1 AND status IN ('Open','Paid') FOR UPDATE`, [id]);
      const ids = inv.map((i) => i.invoice_id);
      if (!inv.length) throw bad('There is no bill to void');
      if (inv.some((i) => i.status === 'Paid') || (await one(db, `SELECT 1 FROM payment WHERE invoice_id = ANY($1) AND status IN ('Successful','Pending')`, [ids])))
        throw conflict('Payments were already taken on this bill. Refund the paid bill, or mark pending payments as failed.');
      await db.query(`UPDATE invoice SET status = 'Void' WHERE invoice_id = ANY($1)`, [ids]);
      await db.query('INSERT INTO loyalty_txn (customer_id, invoice_id, points) SELECT customer_id, invoice_id, -points FROM loyalty_txn WHERE invoice_id = ANY($1)', [ids]);
      await setTableStatus(db, o.table_no, 'Occupied');
      await recalcOrder(db, id);
      await audit(db, req, 'Void bill', 'Order', id, { invoices: inv.map((i) => i.invoice_no), total: usd(inv.reduce((s, i) => s + cents(i.total), 0)), reason: b.reason }, approver);
    });
    changed();
    return { ok: true };
  });

  // ---------- Invoices and payments ----------
  app.get('/api/invoices', access('billing.view'), async (req) => {
    const q = query(req, z.object({ search: z.string().max(40).default('') }));
    return rows(pool, `SELECT i.invoice_id, i.invoice_no, i.label, i.total, i.status, i.created_at, i.paid_at, o.order_no, o.table_no, o.order_type FROM invoice i JOIN orders o USING (order_id)
      WHERE $1 = '' OR i.invoice_no ILIKE '%' || $1 || '%' OR o.order_no ILIKE '%' || $1 || '%' OR o.table_no ILIKE $1 ORDER BY i.invoice_id DESC LIMIT 100`, [q.search]);
  });
  app.get('/api/invoices/:id', access('billing.view'), (req) => invoiceFull(pool, intParam(req)));
  app.get('/api/invoices/:id/pdf', access('billing.view'), async (req, reply) => {
    const { width } = query(req, z.object({ width: z.enum(['58', '80']).default('80') }));
    const inv = await invoiceFull(pool, intParam(req));
    return reply.type('application/pdf').header('content-disposition', `inline; filename="${inv.invoice_no}.pdf"`).send(await receiptPdf(inv, Number(width) as 58 | 80));
  });

  app.post('/api/invoices/:id/payments', access('billing.add'), async (req) => {
    const id = intParam(req);
    const b = body(req, z.object({
      method: z.string(), currency: z.enum(['USD', 'KHR']).default('USD'), tendered: z.number().positive().max(1_000_000_000), tip: money.default(0),
      change: z.enum(['Mixed', 'KHR']).default('Mixed'), transactionRef: z.string().trim().max(60).optional(), pending: z.boolean().default(false),
    }));
    if (b.currency === 'KHR' && !Number.isInteger(b.tendered)) throw bad('Riel amounts must be whole numbers');
    if (b.currency === 'USD' && !money.safeParse(b.tendered).success) throw bad('Use at most two decimal places');
    const paymentId = await tx(async (db) => {
      const { order_id } = await need(db, 'Invoice', 'SELECT order_id FROM invoice WHERE invoice_id = $1', [id]);
      await db.query('SELECT 1 FROM orders WHERE order_id = $1 FOR UPDATE', [order_id]);
      const inv = await invoiceFull(db, id);
      if (inv.status !== 'Open') throw conflict(`This invoice is ${inv.status}`);
      if (inv.due <= 0) throw conflict('Nothing is due on this invoice');
      const m = await need(db, 'Payment method', 'SELECT * FROM payment_method WHERE method_name = $1', [b.method]);
      if (inv.method_name && inv.method_name !== b.method) throw conflict(`The discount on this bill requires payment by ${inv.method_name}`);
      const isDeposit = b.method === 'Reservation Deposit';
      if (isDeposit) {
        const used = await one(db, `SELECT coalesce(sum(amount_usd), 0) AS s FROM payment JOIN invoice USING (invoice_id) WHERE order_id = $1 AND payment.method_name = $2 AND payment.status = 'Successful'`, [order_id, b.method]);
        const left = usd(cents(inv.deposit ?? 0) - cents(used!.s));
        if (b.currency !== 'USD' || b.tip > 0 || b.tendered > left) throw bad(`The reservation deposit available is $${left.toFixed(2)}`);
      }
      const pending = b.pending && !m.is_cash && !isDeposit;
      if (!m.is_cash && !isDeposit && !pending && !b.transactionRef) throw bad('Enter the transaction reference shown in the bank app');
      let t;
      try {
        t = tender({ due: inv.due, tip: b.tip, currency: b.currency, tendered: b.tendered, rate: inv.khr_per_usd, isCash: m.is_cash, change: b.change });
      } catch (e) {
        throw bad((e as Error).message);
      }
      const p = await one(
        db,
        `INSERT INTO payment (invoice_id, shift_id, method_name, currency, tendered, amount_usd, tip_usd, change_usd, change_khr, transaction_ref, status, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING payment_id`,
        [id, await openShift(db, req.user!), b.method, b.currency, b.tendered, t.applied, b.tip, t.changeUsd, t.changeKhr, b.transactionRef || null, pending ? 'Pending' : 'Successful', req.user!.userId],
      );
      await audit(db, req, pending ? 'Start payment' : 'Take payment', 'Invoice', id, { method: b.method, amount: t.applied });
      if (!pending) await settle(db, id);
      return p!.payment_id;
    });
    changed();
    return { paymentId, invoice: await invoiceFull(pool, id) };
  });
  /** The cashier confirms a mobile payment only after seeing it arrive in the merchant's own bank app. */
  app.post('/api/payments/:id/resolve', access('billing.add'), async (req) => {
    const id = intParam(req);
    const b = body(req, z.object({ success: z.boolean(), transactionRef: z.string().trim().max(60).default('') }));
    if (b.success && !b.transactionRef) throw bad('Enter the transaction reference shown in the bank app');
    const invoiceId = await tx(async (db) => {
      const p = await need(db, 'Payment', 'SELECT p.invoice_id, i.order_id FROM payment p JOIN invoice i USING (invoice_id) WHERE payment_id = $1', [id]);
      await db.query('SELECT 1 FROM orders WHERE order_id = $1 FOR UPDATE', [p.order_id]);
      const r = await db.query(`UPDATE payment SET status = $2, transaction_ref = nullif($3, '') WHERE payment_id = $1 AND status = 'Pending'`, [id, b.success ? 'Successful' : 'Failed', b.transactionRef]);
      if (!r.rowCount) throw conflict('This payment is no longer pending');
      await audit(db, req, b.success ? 'Confirm payment' : 'Payment failed', 'Invoice', p.invoice_id, { payment: id, ref: b.transactionRef });
      if (b.success) await settle(db, p.invoice_id);
      return p.invoice_id as number;
    });
    changed();
    return invoiceFull(pool, invoiceId);
  });
  app.get('/api/payments/:id/khqr', access('billing.add'), async (req) => {
    const p = await need(pool, 'Payment', 'SELECT p.*, i.invoice_no FROM payment p JOIN invoice i USING (invoice_id) JOIN payment_method m ON m.method_name = p.method_name WHERE payment_id = $1 AND m.shows_khqr', [intParam(req)]);
    const s = await settings(pool);
    const payload = khqrPayload({
      accountId: s.bakong_account_id || 'demo_restaurant@demo', merchantName: s.restaurant_name!, city: s.merchant_city!,
      currency: p.currency, amount: p.tendered, billNo: p.invoice_no,
    });
    return { payload, image: await QRCode.toDataURL(payload, { width: 320, margin: 2 }), configured: Boolean(s.bakong_account_id) };
  });

  app.post('/api/invoices/:id/refund', access('billing.add'), async (req) => {
    const id = intParam(req);
    const b = body(req, sensitive.extend({ cashCurrency: z.enum(['USD', 'KHR']).default('USD') }));
    const approver = await requireApproval(req, b.approval);
    await tx(async (db) => {
      const inv = await need(db, 'Invoice', 'SELECT * FROM invoice WHERE invoice_id = $1 FOR UPDATE', [id]);
      if (inv.status !== 'Paid') throw conflict('Only paid invoices can be refunded');
      const shift = await openShift(db, req.user!);
      const paid = await rows(db, `SELECT * FROM payment WHERE invoice_id = $1 AND status = 'Successful' AND payment_type = 'Payment'`, [id]);
      for (const p of paid) {
        const currency = p.method_name === 'Cash' ? b.cashCurrency : 'USD';
        await db.query(
          `INSERT INTO payment (invoice_id, shift_id, method_name, payment_type, refund_of, currency, tendered, amount_usd, status, created_by, approved_by)
           VALUES ($1,$2,$3,'Refund',$4,$5,$6,$7,'Successful',$8,$9)`,
          [id, shift, p.method_name, p.payment_id, currency, currency === 'USD' ? -p.amount_usd : -toKhr(p.amount_usd, inv.khr_per_usd), -p.amount_usd, req.user!.userId, approver],
        );
        await db.query(`UPDATE payment SET status = 'Refunded' WHERE payment_id = $1`, [p.payment_id]);
      }
      await db.query(`UPDATE invoice SET status = 'Refunded' WHERE invoice_id = $1`, [id]);
      await db.query('INSERT INTO loyalty_txn (customer_id, invoice_id, points) SELECT customer_id, invoice_id, -points FROM loyalty_txn WHERE invoice_id = $1', [id]);
      await audit(db, req, 'Refund', 'Invoice', id, { invoice: inv.invoice_no, total: inv.total, reason: b.reason }, approver);
    });
    changed();
    return invoiceFull(pool, id);
  });

  // ---------- Cashier shifts ----------
  app.get('/api/shifts/current', access('billing.view'), async (req) => {
    const s = await one(pool, 'SELECT shift_id FROM cash_shift WHERE user_id = $1 AND closed_at IS NULL', [req.user!.userId]);
    return { shift: s ? await shiftTotals(pool, s.shift_id) : null };
  });
  app.get('/api/shifts', access('reports.view'), () =>
    rows(pool, `SELECT c.*, s.staff_name, c.counted_usd - c.expected_usd AS diff_usd, c.counted_khr - c.expected_khr AS diff_khr FROM cash_shift c JOIN user_account USING (user_id) JOIN staff s USING (staff_id) ORDER BY shift_id DESC LIMIT 60`),
  );
  const drawer = z.object({ usd: money, khr: z.number().int().min(0).max(2_000_000_000), note: z.string().max(300).default('') });
  app.post('/api/shifts/open', access('billing.add'), async (req) => {
    const b = body(req, drawer);
    await tx(async (db) => {
      if (await one(db, 'SELECT 1 FROM cash_shift WHERE user_id = $1 AND closed_at IS NULL', [req.user!.userId])) throw conflict('Your shift is already open');
      const s = await one(db, 'INSERT INTO cash_shift (user_id, opening_usd, opening_khr, note) VALUES ($1,$2,$3,$4) RETURNING shift_id', [req.user!.userId, b.usd, b.khr, b.note]);
      await audit(db, req, 'Open shift', 'Shift', s!.shift_id, b);
    });
    publish('billing');
    return { ok: true };
  });
  app.post('/api/shifts/close', access('billing.add'), async (req) => {
    const b = body(req, drawer);
    const result = await tx(async (db) => {
      const s = await one(db, 'SELECT shift_id FROM cash_shift WHERE user_id = $1 AND closed_at IS NULL FOR UPDATE', [req.user!.userId]);
      if (!s) throw conflict('You have no open shift');
      if (await one(db, `SELECT 1 FROM payment WHERE shift_id = $1 AND status = 'Pending'`, [s.shift_id])) throw conflict('Confirm or fail pending payments before closing the shift');
      const t = await shiftTotals(db, s.shift_id);
      await db.query('UPDATE cash_shift SET closed_at = now(), counted_usd = $2, counted_khr = $3, expected_usd = $4, expected_khr = $5, note = $6 WHERE shift_id = $1',
        [s.shift_id, b.usd, b.khr, t.calc_usd, t.calc_khr, b.note]);
      const out = { expectedUsd: t.calc_usd, expectedKhr: t.calc_khr, diffUsd: usd(cents(b.usd) - cents(t.calc_usd)), diffKhr: b.khr - t.calc_khr };
      await audit(db, req, 'Close shift', 'Shift', s.shift_id, out);
      return out;
    });
    publish('billing');
    return result;
  });
}
