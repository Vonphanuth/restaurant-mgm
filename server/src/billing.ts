import { z } from 'zod';
import { bad, conflict, fxRate, need, one, rows, settings, type Db, type Row } from './db.js';
import { allocate, bestDiscounts, cents, computeBill, round2, toKhr, usd, type Discount, type Promo } from './money.js';
import { PROMO_ACTIVE, setTableStatus } from './orders.js';
import { money, reason } from './routes/util.js';

export const billSchema = z.object({
  coupon: z.string().trim().toUpperCase().max(40).optional(),
  method: z.string().max(40).optional(),
  points: z.number().int().min(0).max(1_000_000).default(0),
  manual: z.object({ type: z.enum(['Percentage', 'Amount']), value: money, reason }).optional(),
  split: z
    .discriminatedUnion('mode', [
      z.object({ mode: z.literal('none') }),
      z.object({ mode: z.literal('equal'), parts: z.number().int().min(2).max(20) }),
      z.object({
        mode: z.literal('items'),
        parts: z.array(z.object({ label: z.string().trim().max(40).default(''), lines: z.array(z.object({ id: z.number().int(), qty: z.number().int().min(1) })).min(1) })).min(2).max(20),
      }),
    ])
    .default({ mode: 'none' }),
});
export type BillOptions = z.infer<typeof billSchema>;

const BILLABLE = `SELECT d.*, m.category_id, m.item_name FROM order_detail d JOIN menu_item m USING (menu_item_id) WHERE d.order_id = $1 AND d.status <> 'Cancelled' ORDER BY 1`;

/** Price a whole order first, then share every amount across the splits so that they add up to the cent. */
export async function calculateBill(db: Db, order: Row, opt: BillOptions) {
  const lines = await rows(db, BILLABLE, [order.order_id]);
  if (!lines.length) throw bad('This order has no items');
  if (lines.some((l) => ['New', 'Pending Approval'].includes(l.status))) throw conflict('Send or remove unsent items before billing');
  const s = await settings(db);
  const rate = await fxRate(db);
  const subtotal = usd(lines.reduce((a, l) => a + cents(l.amount), 0));

  const promos: Promo[] = (await rows(db, `SELECT p.* FROM promotion p WHERE p.promo_type <> 'Happy Hour' AND ${PROMO_ACTIVE}`)).map((p) => ({
    id: p.promotion_id, name: p.promotion_name, type: p.promo_type, value: p.value, coupon: p.coupon_code, minSpend: p.min_spend,
    categoryId: p.category_id, menuItemId: p.menu_item_id, method: p.method_name, stackable: p.is_stackable,
  }));
  if (opt.coupon) {
    const c = promos.find((p) => p.coupon === opt.coupon);
    if (!c) throw bad('This coupon code is not valid right now');
    if (subtotal < c.minSpend) throw bad(`This coupon needs a minimum spend of $${c.minSpend.toFixed(2)}`);
    if (c.method && c.method !== opt.method) throw bad(`This coupon is only valid when paying with ${c.method}`);
  }
  const member = order.customer_id ? await one(db, 'SELECT tier_name, discount_pct, points FROM customer_summary WHERE customer_id = $1', [order.customer_id]) : undefined;
  const discounts: Discount[] = bestDiscounts(
    lines.map((l) => ({ menuItemId: l.menu_item_id, categoryId: l.category_id, qty: l.qty, unitPrice: l.unit_price, alreadyDiscounted: l.promotion_id !== null })),
    promos,
    { coupon: opt.coupon ?? null, method: opt.method ?? null, tier: member ? { name: member.tier_name, pct: member.discount_pct } : null },
  );
  const left = () => usd(cents(subtotal) - discounts.reduce((a, d) => a + cents(d.amount), 0));
  let manualPct = 0;
  if (opt.manual && opt.manual.value > 0) {
    if (opt.manual.type === 'Percentage' && opt.manual.value > 100) throw bad('A discount cannot exceed 100%');
    const amount = Math.min(opt.manual.type === 'Percentage' ? round2((subtotal * opt.manual.value) / 100) : opt.manual.value, left());
    manualPct = (amount / subtotal) * 100;
    if (amount > 0) discounts.push({ promotionId: null, description: `Discount: ${opt.manual.reason}`, amount, method: null });
  }
  let pointsUsed = 0;
  if (opt.points > 0) {
    if (!member) throw bad('Link a customer to the order before redeeming points');
    if (opt.points > member.points) throw bad(`This customer has only ${member.points} points`);
    const value = Number(s.point_value_usd);
    pointsUsed = Math.min(opt.points, Math.ceil(left() / value));
    const amount = Math.min(round2(pointsUsed * value), left());
    if (amount > 0) discounts.push({ promotionId: null, description: `${pointsUsed} loyalty points`, amount, method: null });
    else pointsUsed = 0;
  }
  const discount = usd(discounts.reduce((a, d) => a + cents(d.amount), 0));

  let roomCharge = 0;
  if (order.table_no) {
    const t = await one(db, 'SELECT sum(room_charge) AS room, sum(min_spend) AS min FROM dining_table WHERE table_no = $1 OR merged_into = $1', [order.table_no]);
    roomCharge = round2(t!.room + Math.max(0, t!.min - (subtotal - discount)));
  }
  const delivery = (await one(db, 'SELECT delivery_fee FROM delivery WHERE order_id = $1', [order.order_id]))?.delivery_fee ?? 0;
  const vatRate = s.vat_enabled === 'true' ? Number(s.vat_rate) : 0;
  const serviceRate = order.order_type === 'Dine-in' ? Number(s.service_rate) : 0;
  const bill = computeBill({ subtotal, discount, roomCharge, deliveryFee: delivery, serviceRate, vatRate });

  // Work out which part of each line belongs to which bill.
  type Part = { label: string; lines: { id: number; name: string; qty: number; amount: number }[] };
  let parts: Part[];
  const { split } = opt;
  if (split.mode === 'items') {
    const used = new Map<number, number>();
    parts = split.parts.map((p, i) => ({
      label: p.label || `Bill ${i + 1} of ${split.parts.length}`,
      lines: p.lines.map((x) => {
        const l = lines.find((y) => y.order_detail_id === x.id);
        if (!l) throw bad('An item in the split does not belong to this order');
        used.set(x.id, (used.get(x.id) ?? 0) + x.qty);
        return { id: x.id, name: l.item_name, qty: x.qty, amount: round2(l.unit_price * x.qty) };
      }),
    }));
    if (parts.some((p) => new Set(p.lines.map((l) => l.id)).size !== p.lines.length)) throw bad('An item is listed twice in one bill');
    if (lines.some((l) => used.get(l.order_detail_id) !== l.qty)) throw bad('Every item must be assigned to exactly one bill');
  } else {
    const n = split.mode === 'equal' ? split.parts : 1;
    const even = Array.from({ length: n }, () => 1);
    parts = even.map((_, i) => ({ label: n === 1 ? 'Full bill' : `Bill ${i + 1} of ${n}`, lines: [] }));
    for (const l of lines) {
      const amounts = allocate(l.amount, even);
      parts.forEach((p, i) => p.lines.push({ id: l.order_detail_id, name: l.item_name, qty: Math.round((l.qty / n) * 1000) / 1000, amount: amounts[i]! }));
    }
  }
  const subs = parts.map((p) => usd(p.lines.reduce((a, l) => a + cents(l.amount), 0)));
  const share = (n: number) => allocate(n, subs);
  const cols = { service: share(bill.service), room: share(roomCharge), delivery: share(delivery), vat: share(bill.vat) };
  const perDiscount = discounts.map((d) => ({ ...d, shares: share(d.amount) }));
  const invoices = parts.map((p, i) => {
    const ds = perDiscount.map((d) => ({ promotionId: d.promotionId, description: d.description, amount: d.shares[i]! })).filter((d) => d.amount > 0);
    const dsum = usd(ds.reduce((a, d) => a + cents(d.amount), 0));
    const total = usd(cents(subs[i]!) - cents(dsum) + cents(cols.service[i]!) + cents(cols.room[i]!) + cents(cols.delivery[i]!) + cents(cols.vat[i]!));
    return { ...p, subtotal: subs[i]!, discounts: ds, discount: dsum, service: cols.service[i]!, room: cols.room[i]!, delivery: cols.delivery[i]!, vat: cols.vat[i]!, total, totalKhr: toKhr(total, rate) };
  });
  return {
    invoices, subtotal, discount, total: bill.total, totalKhr: toKhr(bill.total, rate), rate, vatRate, serviceRate, pointsUsed,
    method: discounts.find((d) => d.method)?.method ?? null,
    needsApproval: manualPct > Number(s.large_discount_pct) + 1e-9,
    manualLabel: opt.manual ? `Discount: ${opt.manual.reason}` : null,
  };
}

export async function invoiceFull(db: Db, id: number): Promise<Row> {
  const inv = await need(
    db,
    'Invoice',
    `SELECT i.*, o.order_no, o.order_type, o.table_no, o.customer_id, s.staff_name, coalesce(cs.staff_name, u.username) AS cashier,
       b.address, b.phone, b.vat_tin, (SELECT value FROM app_setting WHERE key = 'restaurant_name') AS restaurant_name,
       (SELECT deposit FROM reservation r WHERE r.order_id = o.order_id) AS deposit
     FROM invoice i JOIN orders o USING (order_id) LEFT JOIN staff s USING (staff_id) LEFT JOIN user_account u ON u.user_id = i.created_by
     LEFT JOIN staff cs ON cs.staff_id = u.staff_id CROSS JOIN (SELECT * FROM branch ORDER BY branch_id LIMIT 1) b WHERE i.invoice_id = $1`,
    [id],
  );
  inv.lines = await rows(
    db,
    `SELECT l.qty, l.amount, m.item_name, coalesce((SELECT string_agg(o.option_name, ', ') FROM order_detail_option x JOIN menu_option o USING (option_id)
       WHERE x.order_detail_id = l.order_detail_id), '') AS options
     FROM invoice_line l JOIN order_detail d USING (order_detail_id) JOIN menu_item m USING (menu_item_id) WHERE l.invoice_id = $1 ORDER BY l.order_detail_id`,
    [id],
  );
  inv.discounts = await rows(db, 'SELECT description, amount FROM invoice_discount WHERE invoice_id = $1 ORDER BY 1', [id]);
  inv.payments = await rows(db, 'SELECT * FROM payment WHERE invoice_id = $1 ORDER BY payment_id', [id]);
  const sum = (st: string[]) => usd((inv.payments as Row[]).filter((p) => st.includes(p.status) && p.payment_type === 'Payment').reduce((a, p) => a + cents(p.amount_usd), 0));
  inv.paid = sum(['Successful', 'Refunded']);
  inv.due = inv.status === 'Open' ? usd(cents(inv.total) - cents(sum(['Successful', 'Pending']))) : 0;
  inv.due_khr = toKhr(inv.due, inv.khr_per_usd);
  inv.total_khr = toKhr(inv.total, inv.khr_per_usd);
  return inv;
}

/** Orders become Paid only when successful payments cover every bill. */
export async function settle(db: Db, invoiceId: number) {
  const inv = await one(db, 'SELECT * FROM invoice WHERE invoice_id = $1 FOR UPDATE', [invoiceId]);
  const paid = await one(db, `SELECT coalesce(sum(amount_usd), 0) AS s FROM payment WHERE invoice_id = $1 AND status = 'Successful' AND payment_type = 'Payment'`, [invoiceId]);
  if (inv!.status !== 'Open' || cents(paid!.s) < cents(inv!.total)) return;
  await db.query(`UPDATE invoice SET status = 'Paid', paid_at = now() WHERE invoice_id = $1`, [invoiceId]);
  const order = await one(db, 'SELECT * FROM orders WHERE order_id = $1', [inv!.order_id]);
  if (order!.customer_id) {
    const pts = Math.floor(inv!.total * Number((await settings(db)).points_per_usd));
    if (pts > 0) await db.query('INSERT INTO loyalty_txn (customer_id, invoice_id, points) VALUES ($1,$2,$3)', [order!.customer_id, invoiceId, pts]);
  }
  if (await one(db, `SELECT 1 FROM invoice WHERE order_id = $1 AND status = 'Open'`, [inv!.order_id])) return;
  await db.query(`UPDATE orders SET order_status = 'Paid', closed_at = now() WHERE order_id = $1`, [inv!.order_id]);
  await db.query(`UPDATE reservation SET status = 'Completed' WHERE order_id = $1`, [inv!.order_id]);
  await setTableStatus(db, order!.table_no, 'Cleaning');
}

export async function shiftTotals(db: Db, shiftId: number) {
  const r = await one(
    db,
    `SELECT s.*, round(s.opening_usd + coalesce(sum(CASE WHEN p.currency = 'USD' THEN p.tendered END), 0) - coalesce(sum(p.change_usd), 0), 2) AS calc_usd,
       (s.opening_khr + coalesce(sum(CASE WHEN p.currency = 'KHR' THEN p.tendered END), 0) - coalesce(sum(p.change_khr), 0))::int AS calc_khr
     FROM cash_shift s LEFT JOIN payment p ON p.shift_id = s.shift_id AND p.method_name = 'Cash' AND p.status IN ('Successful','Refunded')
     WHERE s.shift_id = $1 GROUP BY s.shift_id`,
    [shiftId],
  );
  return r!;
}
