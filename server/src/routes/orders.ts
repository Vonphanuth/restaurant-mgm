import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { access, approvalSchema, audit, requireApproval } from '../auth.js';
import { bad, conflict, need, pool, rows, tx, type Db } from '../db.js';
import { notify, publish } from '../events.js';
import { addItems, createOrder, findOrCreateCustomer, itemsSchema, lockOpenOrder, MENU_SQL, ORDER_LINES_SQL, ORDER_SQL, recalcOrder, sendToKitchen, setTableStatus } from '../orders.js';
import { returnForLine } from '../stock.js';
import { body, intParam, money, phone, query, reason, strParam, text } from './util.js';

const changed = () => publish('orders', 'tables', 'kds', 'menu');

async function closeEmptyOrder(db: Db, orderId: number, tableNo: string | null, note: string, dirty: boolean) {
  await db.query(`UPDATE orders SET order_status = 'Cancelled', closed_at = now(), note = left(concat_ws(' | ', nullif(note, ''), $2::text), 500) WHERE order_id = $1`, [orderId, note]);
  await db.query(`UPDATE reservation SET status = 'Completed' WHERE order_id = $1 AND status = 'Seated'`, [orderId]);
  await setTableStatus(db, tableNo, dirty ? 'Cleaning' : 'Available');
}

export default async function (app: FastifyInstance) {
  // ---------- Tables ----------
  app.get('/api/tables', access('tables.view'), async () => ({
    zones: await rows(pool, 'SELECT * FROM zone ORDER BY zone_id'),
    tables: await rows(
      pool,
      `SELECT t.*, z.zone_name, o.order_id, o.order_no, o.order_status, o.guest_count, o.order_date, o.customer_name, o.subtotal, o.pending_lines, o.ready_lines,
         (SELECT json_build_object('starts_at', r.starts_at, 'name', c.customer_name, 'guests', r.guest_count, 'id', r.reservation_id)
          FROM reservation r JOIN customer c USING (customer_id) WHERE r.table_no = t.table_no AND r.status IN ('Pending','Confirmed')
          AND r.starts_at < now() + interval '12 hours' ORDER BY r.starts_at LIMIT 1) AS next_reservation
       FROM dining_table t JOIN zone z USING (zone_id)
       LEFT JOIN (${ORDER_SQL} WHERE o.order_status NOT IN ('Paid','Cancelled')) o ON o.table_no = t.table_no
       ORDER BY z.zone_id, length(t.table_no), t.table_no`,
    ),
  }));

  const tableSchema = z.object({
    zoneId: z.number().int(), capacity: z.number().int().min(1).max(100),
    tableType: z.enum(['Standard', 'Booth', 'Round Table', 'Private Room']), minSpend: money.default(0), roomCharge: money.default(0),
  });
  app.put('/api/tables/:no', access('tables.edit'), async (req) => {
    const no = strParam(req, 'no').toUpperCase();
    if (!/^[A-Z0-9-]{1,8}$/.test(no)) throw bad('Table number may use letters, digits and dashes only');
    const b = body(req, tableSchema);
    await tx(async (db) => {
      await db.query(
        `INSERT INTO dining_table (table_no, zone_id, capacity, table_type, min_spend, room_charge, qr_token)
         VALUES ($1,$2,$3,$4,$5,$6, replace(gen_random_uuid()::text, '-', ''))
         ON CONFLICT (table_no) DO UPDATE SET zone_id = $2, capacity = $3, table_type = $4, min_spend = $5, room_charge = $6`,
        [no, b.zoneId, b.capacity, b.tableType, b.minSpend, b.roomCharge],
      );
      await audit(db, req, 'Save table', 'Table', no, b);
    });
    publish('tables');
    return { ok: true };
  });
  app.post('/api/zones', access('tables.edit'), async (req) => {
    const b = body(req, z.object({ name: text(60) }));
    await pool.query('INSERT INTO zone (branch_id, zone_name) SELECT min(branch_id), $1 FROM branch', [b.name]);
    publish('tables');
    return { ok: true };
  });
  app.post('/api/tables/:no/status', access('tables.operate'), async (req) => {
    const no = strParam(req, 'no');
    const { status } = body(req, z.object({ status: z.enum(['Available', 'Cleaning', 'Out of Service']) }));
    await tx(async (db) => {
      const t = await need(db, 'Table', 'SELECT * FROM dining_table WHERE table_no = $1 FOR UPDATE', [no]);
      if (['Occupied', 'Waiting for Bill'].includes(t.table_status)) throw conflict('This table has an active order');
      await setTableStatus(db, no, status);
      await audit(db, req, 'Table status', 'Table', no, { from: t.table_status, to: status });
    });
    publish('tables');
    return { ok: true };
  });

  app.post('/api/tables/:no/merge', access('tables.operate'), async (req) => {
    const primary = strParam(req, 'no');
    const { others } = body(req, z.object({ others: z.array(z.string()).min(1).max(10) }));
    if (others.includes(primary)) throw bad('Choose a different table to merge');
    await tx(async (db) => {
      const all = [primary, ...new Set(others)];
      const tables = await rows(
        db,
        `SELECT t.*, EXISTS (SELECT 1 FROM dining_table c WHERE c.merged_into = t.table_no) AS has_children
         FROM dining_table t WHERE table_no = ANY($1) ORDER BY table_no FOR UPDATE`,
        [all],
      );
      if (tables.length !== all.length) throw bad('Unknown table');
      for (const t of tables) {
        if (t.merged_into) throw conflict(`Table ${t.table_no} is already merged into ${t.merged_into}`);
        if (t.table_no !== primary && t.has_children) throw conflict(`Split table ${t.table_no} first`);
        if (!['Available', 'Occupied'].includes(t.table_status)) throw conflict(`Table ${t.table_no} is ${t.table_status}`);
      }
      const active = await rows(db, `SELECT * FROM orders WHERE table_no = ANY($1) AND order_status NOT IN ('Paid','Cancelled') ORDER BY (table_no = $2) DESC, order_id`, [all, primary]);
      for (const o of active) await lockOpenOrder(db, o.order_id);
      const [main, ...rest] = active;
      for (const o of rest) {
        await db.query(
          `UPDATE order_detail SET order_id = $1, batch_no = batch_no + (SELECT coalesce(max(batch_no), 0) FROM order_detail WHERE order_id = $1) WHERE order_id = $2`,
          [main!.order_id, o.order_id],
        );
        await db.query(`UPDATE orders SET guest_count = guest_count + $2, customer_id = coalesce(customer_id, $3) WHERE order_id = $1`, [main!.order_id, o.guest_count, o.customer_id]);
        await db.query(`UPDATE orders SET order_status = 'Cancelled', closed_at = now(), note = $2 WHERE order_id = $1`, [o.order_id, `Merged into ${main!.order_no}`]);
      }
      if (main && main.table_no !== primary) await db.query('UPDATE orders SET table_no = $2 WHERE order_id = $1', [main.order_id, primary]);
      await db.query('UPDATE dining_table SET merged_into = $1 WHERE table_no = ANY($2)', [primary, others]);
      await setTableStatus(db, primary, main ? 'Occupied' : 'Available');
      if (main) await recalcOrder(db, main.order_id);
      await audit(db, req, 'Merge tables', 'Table', primary, { others });
    });
    changed();
    return { ok: true };
  });
  app.post('/api/tables/:no/split', access('tables.operate'), async (req) => {
    const no = strParam(req, 'no');
    await tx(async (db) => {
      const freed = await rows(db, `UPDATE dining_table SET merged_into = NULL, table_status = 'Available' WHERE merged_into = $1 RETURNING table_no`, [no]);
      if (!freed.length) throw bad('This table is not merged');
      await audit(db, req, 'Split tables', 'Table', no, { freed: freed.map((f) => f.table_no) });
    });
    publish('tables');
    return { ok: true };
  });

  // ---------- Orders ----------
  app.get('/api/orders', access('orders.view'), async (req) => {
    const q = query(req, z.object({ scope: z.enum(['active', 'closed']).default('active') }));
    return rows(
      pool,
      `${ORDER_SQL} WHERE ${q.scope === 'active' ? `o.order_status NOT IN ('Paid','Cancelled')` : `o.order_status IN ('Paid','Cancelled')`} ORDER BY o.order_id DESC LIMIT 150`,
    );
  });
  app.get('/api/orders/:id', access('orders.view'), async (req) => {
    const id = intParam(req);
    const order = await need(pool, 'Order', `${ORDER_SQL} WHERE o.order_id = $1`, [id]);
    return {
      ...order,
      lines: await rows(pool, `${ORDER_LINES_SQL} WHERE d.order_id = $1 ORDER BY d.order_detail_id`, [id]),
      delivery: (await rows(pool, 'SELECT d.*, s.staff_name AS rider_name FROM delivery d LEFT JOIN staff s ON s.staff_id = d.rider_id WHERE order_id = $1', [id]))[0] ?? null,
      log: await rows(
        pool,
        `SELECT a.audit_id, a.action, a.detail, a.created_at, u.username, v.username AS approver FROM audit_log a LEFT JOIN user_account u USING (user_id)
         LEFT JOIN user_account v ON v.user_id = a.approved_by WHERE a.entity = 'Order' AND a.entity_id = $1 ORDER BY a.audit_id DESC`,
        [String(id)],
      ),
    };
  });
  app.get('/api/pos/menu', access('orders.view'), () =>
    rows(pool, `${MENU_SQL} WHERE m.status <> 'Inactive' ORDER BY c.sort_order, m.item_code`),
  );

  const newOrder = z.object({
    type: z.enum(['Dine-in', 'Takeaway', 'Delivery']),
    source: z.enum(['POS', 'Telegram', 'Facebook', 'Grab', 'Nham24']).default('POS'),
    tableNo: z.string().nullish(), guests: z.number().int().min(1).max(200).default(1), note: z.string().max(300).default(''),
    customerName: text(80).optional(), phone: phone.optional(), address: text(300).optional(),
    deliveryFee: money.default(0), isCod: z.boolean().default(false), externalRef: z.string().max(60).optional(),
  });
  app.post('/api/orders', access('orders.add'), async (req) => {
    const b = body(req, newOrder);
    if (b.type === 'Delivery' && !(b.customerName && b.phone && b.address)) throw bad('Delivery needs a customer name, phone number and address');
    const order = await tx(async (db) => {
      const customerId = b.customerName && b.phone ? await findOrCreateCustomer(db, b.customerName, b.phone) : null;
      const o = await createOrder(db, { ...b, customerId, staffId: req.user!.staffId });
      if (b.type === 'Delivery')
        await db.query('INSERT INTO delivery (order_id, recipient_name, phone, address, delivery_fee, is_cod, external_ref) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [o.order_id, b.customerName, b.phone, b.address, b.deliveryFee, b.isCod, b.externalRef ?? null]);
      await audit(db, req, 'Create order', 'Order', o.order_id, { type: b.type, table: b.tableNo ?? null });
      return o;
    });
    changed();
    return order;
  });
  app.patch('/api/orders/:id', access('orders.edit'), async (req) => {
    const id = intParam(req);
    const b = body(req, z.object({ guests: z.number().int().min(1).max(200).optional(), note: z.string().max(300).optional(), customerId: z.number().int().nullable().optional() }));
    await tx(async (db) => {
      const o = await lockOpenOrder(db, id);
      await db.query('UPDATE orders SET guest_count = $2, note = $3, customer_id = $4 WHERE order_id = $1',
        [id, b.guests ?? o.guest_count, b.note ?? o.note, b.customerId === undefined ? o.customer_id : b.customerId]);
      await audit(db, req, 'Edit order', 'Order', id, b);
    });
    changed();
    return { ok: true };
  });
  app.post('/api/orders/:id/items', access('orders.add'), async (req) => {
    const id = intParam(req);
    const b = body(req, z.object({ items: itemsSchema, send: z.boolean().default(false) }));
    await tx(async (db) => {
      const o = await lockOpenOrder(db, id);
      if (!o.staff_id) await db.query('UPDATE orders SET staff_id = $2 WHERE order_id = $1', [id, req.user!.staffId]);
      await addItems(db, id, b.items, 'New');
      await audit(db, req, 'Add items', 'Order', id, { items: b.items });
      if (b.send) await sendToKitchen(db, req, id);
    });
    changed();
    return { ok: true };
  });
  app.post('/api/orders/:id/send', access('orders.add'), async (req) => {
    const id = intParam(req);
    await tx(async (db) => {
      await lockOpenOrder(db, id);
      await sendToKitchen(db, req, id);
    });
    changed();
    return { ok: true };
  });
  /** Staff decision on items ordered by guests through the QR menu or website. */
  app.post('/api/orders/:id/review', access('orders.edit'), async (req) => {
    const id = intParam(req);
    const { approve } = body(req, z.object({ approve: z.boolean() }));
    await tx(async (db) => {
      const o = await lockOpenOrder(db, id);
      const r = await db.query(`UPDATE order_detail SET status = $2 WHERE order_id = $1 AND status = 'Pending Approval'`, [id, approve ? 'New' : 'Cancelled']);
      if (!r.rowCount) throw bad('There are no items waiting for approval');
      if (!o.staff_id) await db.query('UPDATE orders SET staff_id = $2 WHERE order_id = $1', [id, req.user!.staffId]);
      await audit(db, req, approve ? 'Approve guest items' : 'Reject guest items', 'Order', id, { count: r.rowCount });
      if (approve) await sendToKitchen(db, req, id);
      else if (!(await rows(db, `SELECT 1 FROM order_detail WHERE order_id = $1 AND status <> 'Cancelled'`, [id])).length)
        await closeEmptyOrder(db, id, o.table_no, 'Rejected by staff', false);
    });
    changed();
    return { ok: true };
  });

  app.patch('/api/order-lines/:id', access('orders.edit'), async (req) => {
    const id = intParam(req);
    const b = body(req, z.object({ qty: z.number().int().min(1).max(99), note: z.string().max(200).default('') }));
    await tx(async (db) => {
      const l = await need(db, 'Item', 'SELECT * FROM order_detail WHERE order_detail_id = $1', [id]);
      await lockOpenOrder(db, l.order_id);
      const r = await db.query(`UPDATE order_detail SET qty = $2, note = $3 WHERE order_detail_id = $1 AND status = 'New'`, [id, b.qty, b.note]);
      if (!r.rowCount) throw conflict('This item has already been sent to the kitchen');
      await audit(db, req, 'Edit item', 'Order', l.order_id, { line: id, from: l.qty, to: b.qty });
    });
    changed();
    return { ok: true };
  });

  const removal = z.object({ reason: reason.optional(), approval: approvalSchema.optional() });
  /** Unsent lines can be removed freely. Lines already sent need a reason and a manager PIN. */
  app.post('/api/order-lines/:id/remove', access('orders.edit'), async (req) => {
    const id = intParam(req);
    const b = body(req, removal);
    const before = await need(pool, 'Item', 'SELECT status FROM order_detail WHERE order_detail_id = $1', [id]);
    const sent = !['New', 'Pending Approval'].includes(before.status);
    if (sent && !b.reason) throw bad('Give a reason for removing a sent item');
    const approver = sent ? await requireApproval(req, b.approval) : null;
    await tx(async (db) => {
      const { order_id } = await need(db, 'Item', 'SELECT order_id FROM order_detail WHERE order_detail_id = $1', [id]);
      await lockOpenOrder(db, order_id);
      const l = await need(db, 'Item', `${ORDER_LINES_SQL} WHERE d.order_detail_id = $1`, [id]);
      if (l.status === 'Cancelled') throw conflict('This item was already removed');
      if (!['New', 'Pending Approval'].includes(l.status) && !approver) throw conflict('This item was just sent to the kitchen. Manager approval is now required.');
      if (l.status === 'Sent to Kitchen') await returnForLine(db, id, req.user!.userId);
      await db.query(`UPDATE order_detail SET status = 'Cancelled' WHERE order_detail_id = $1`, [id]);
      await recalcOrder(db, order_id);
      await audit(db, req, 'Remove item', 'Order', order_id, { item: l.item_name, qty: l.qty, amount: l.amount, was: l.status, reason: b.reason ?? null }, approver);
    });
    changed();
    return { ok: true };
  });
  app.post('/api/orders/:id/cancel', access('orders.edit'), async (req) => {
    const id = intParam(req);
    const b = body(req, removal);
    const SENT = `SELECT * FROM order_detail WHERE order_id = $1 AND status IN ('Sent to Kitchen','Preparing','Ready','Served')`;
    const needsPin = (await rows(pool, SENT, [id])).length > 0;
    if (needsPin && !b.reason) throw bad('Give a reason for cancelling this order');
    const approver = needsPin ? await requireApproval(req, b.approval) : null;
    await tx(async (db) => {
      const o = await lockOpenOrder(db, id);
      const sent = await rows(db, SENT, [id]);
      if (sent.length && !approver) throw conflict('Items were just sent to the kitchen. Manager approval is now required.');
      for (const l of sent) if (l.status === 'Sent to Kitchen') await returnForLine(db, l.order_detail_id, req.user!.userId);
      await db.query(`UPDATE order_detail SET status = 'Cancelled' WHERE order_id = $1`, [id]);
      await closeEmptyOrder(db, id, o.table_no, b.reason ?? 'Cancelled before sending', sent.length > 0);
      await audit(db, req, 'Cancel order', 'Order', id, { order: o.order_no, sentItems: sent.length, reason: b.reason ?? null }, approver);
    });
    changed();
    return { ok: true };
  });
  app.post('/api/orders/:id/transfer', access('tables.operate'), async (req) => {
    const id = intParam(req);
    const { tableNo } = body(req, z.object({ tableNo: z.string() }));
    await tx(async (db) => {
      const o = await need(db, 'Order', 'SELECT * FROM orders WHERE order_id = $1 FOR UPDATE', [id]);
      if (['Paid', 'Cancelled'].includes(o.order_status) || !o.table_no) throw conflict('This order cannot be moved');
      const tables = await rows(db, 'SELECT * FROM dining_table WHERE table_no = ANY($1) OR merged_into = $2 ORDER BY table_no FOR UPDATE', [[o.table_no, tableNo], o.table_no]);
      if (tables.some((t) => t.merged_into === o.table_no)) throw conflict('Split the merged tables before moving this order');
      const target = tables.find((t) => t.table_no === tableNo);
      const source = tables.find((t) => t.table_no === o.table_no);
      if (!target || target.table_status !== 'Available' || target.merged_into) throw conflict(`Table ${tableNo} is not available`);
      await db.query('UPDATE orders SET table_no = $2 WHERE order_id = $1', [id, tableNo]);
      await setTableStatus(db, tableNo, source!.table_status);
      await setTableStatus(db, o.table_no, 'Cleaning');
      await audit(db, req, 'Transfer table', 'Order', id, { from: o.table_no, to: tableNo });
    });
    changed();
    return { ok: true };
  });

  // ---------- Kitchen display ----------
  app.get('/api/kds', access('kds.view'), () =>
    rows(
      pool,
      `SELECT d.order_detail_id, d.qty, d.status, d.batch_no, d.note, d.options, d.sent_at, d.started_at, d.ready_at, d.item_name, d.station_name, d.prep_minutes,
         o.order_id, o.order_no, o.order_type, o.table_no
       FROM (${ORDER_LINES_SQL}) d JOIN orders o USING (order_id)
       WHERE d.status IN ('Sent to Kitchen','Preparing') OR (d.status = 'Ready' AND d.ready_at > now() - interval '30 minutes')
       ORDER BY d.sent_at, d.order_detail_id`,
    ),
  );
  /** Valid kitchen steps: Sent -> Preparing -> Ready (chef), Ready -> Served (waiter). */
  const step = (to: 'Preparing' | 'Ready' | 'Served', from: string[], stamp: string) => async (req: Parameters<typeof intParam>[0]) => {
    const id = intParam(req);
    await tx(async (db) => {
      const l = await need(db, 'Item', `SELECT d.order_id, d.qty, m.item_name, o.order_no, o.table_no, o.order_type FROM order_detail d JOIN menu_item m USING (menu_item_id) JOIN orders o USING (order_id) WHERE order_detail_id = $1`, [id]);
      await db.query('SELECT 1 FROM orders WHERE order_id = $1 FOR UPDATE', [l.order_id]);
      const r = await db.query(`UPDATE order_detail SET status = $2, ${stamp} = now()${to === 'Ready' ? ', started_at = coalesce(started_at, now())' : ''} WHERE order_detail_id = $1 AND status = ANY($3)`, [id, to, from]);
      if (!r.rowCount) throw conflict('This item was already updated');
      await recalcOrder(db, l.order_id);
      if (to === 'Ready') await notify(db, 'Ready', `${l.qty} x ${l.item_name} ready for ${l.table_no ? `table ${l.table_no}` : `${l.order_type} ${l.order_no}`}`);
    });
    changed();
    return { ok: true };
  };
  app.post('/api/order-lines/:id/start', access('kds.update'), step('Preparing', ['Sent to Kitchen'], 'started_at'));
  app.post('/api/order-lines/:id/ready', access('kds.update'), step('Ready', ['Sent to Kitchen', 'Preparing'], 'ready_at'));
  app.post('/api/order-lines/:id/serve', access('orders.edit'), step('Served', ['Ready'], 'served_at'));

  // ---------- Delivery ----------
  app.get('/api/deliveries', access('delivery.view'), () =>
    rows(
      pool,
      `SELECT v.*, o.order_no, o.order_status, o.source, o.order_date, s.staff_name AS rider_name,
         coalesce((SELECT sum(total) FROM invoice i WHERE i.order_id = o.order_id AND i.status IN ('Open','Paid')), 0) AS bill_total,
         coalesce((SELECT sum(amount) FROM order_detail d WHERE d.order_id = o.order_id AND d.status <> 'Cancelled'), 0) AS subtotal
       FROM delivery v JOIN orders o USING (order_id) LEFT JOIN staff s ON s.staff_id = v.rider_id
       WHERE o.order_status <> 'Cancelled' AND (v.delivery_status <> 'Delivered' OR o.order_date > now() - interval '2 days') ORDER BY v.order_id DESC`,
    ),
  );
  app.get('/api/riders', access('delivery.view'), () =>
    rows(pool, `SELECT s.staff_id, s.staff_name FROM staff s JOIN staff_position p USING (staff_id) WHERE p.position_name = 'Delivery' AND s.is_active ORDER BY 2`),
  );
  app.patch('/api/deliveries/:id', access('delivery.update'), async (req) => {
    const id = intParam(req);
    const b = body(req, z.object({ riderId: z.number().int().nullable(), status: z.enum(['Preparing', 'On the Way', 'Delivered']) }));
    if (b.status !== 'Preparing' && !b.riderId) throw bad('Assign a rider first');
    await tx(async (db) => {
      const v = await need(db, 'Delivery', 'SELECT * FROM delivery WHERE order_id = $1 FOR UPDATE', [id]);
      if (b.status !== 'Preparing' && (await rows(db, `SELECT 1 FROM order_detail WHERE order_id = $1 AND status IN ('New','Pending Approval','Sent to Kitchen','Preparing')`, [id])).length)
        throw conflict('The kitchen has not finished this order');
      await db.query('UPDATE delivery SET rider_id = $2, delivery_status = $3 WHERE order_id = $1', [id, b.riderId, b.status]);
      if (b.status === 'Delivered') {
        await db.query(`UPDATE order_detail SET status = 'Served', served_at = now() WHERE order_id = $1 AND status = 'Ready'`, [id]);
        await recalcOrder(db, id);
      }
      await audit(db, req, 'Delivery status', 'Order', id, { from: v.delivery_status, to: b.status });
    });
    publish('orders', 'delivery', 'kds');
    return { ok: true };
  });
}
