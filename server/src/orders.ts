import crypto from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from './auth.js';
import { bad, conflict, need, one, rows, type Db, type Row } from './db.js';
import { round2 } from './money.js';
import { consumeForLines } from './stock.js';

export const itemsSchema = z
  .array(
    z.object({
      menuItemId: z.number().int(),
      qty: z.number().int().min(1).max(99),
      optionIds: z.array(z.number().int()).max(20).default([]),
      note: z.string().trim().max(200).default(''),
    }),
  )
  .min(1, 'Add at least one item')
  .max(60);
export type Items = z.infer<typeof itemsSchema>;

/** Conditions shared by Happy Hour and bill promotions: active, within date, time and weekday. */
export const PROMO_ACTIVE = `p.is_active AND current_date BETWEEN p.start_date AND p.end_date
  AND localtime BETWEEN p.start_time AND p.end_time
  AND (NOT EXISTS (SELECT 1 FROM promotion_day d WHERE d.promotion_id = p.promotion_id)
    OR EXISTS (SELECT 1 FROM promotion_day d WHERE d.promotion_id = p.promotion_id AND d.weekday = extract(dow FROM now())))`;

export const MENU_SQL = `SELECT m.*, c.category_name, c.sort_order,
    CASE WHEN m.status = 'Inactive' THEN 'Inactive'
         WHEN m.status = 'Sold Out' OR m.out_of_stock THEN 'Sold Out'
         WHEN m.status = 'Seasonal' AND current_date NOT BETWEEN m.season_start AND m.season_end THEN 'Out of Season'
         ELSE 'Available' END AS effective_status,
    hh.promotion_id AS happy_id, hh.promotion_name AS happy_name, hh.value AS happy_pct,
    round(m.unit_price * (1 - coalesce(hh.value, 0) / 100), 2) AS current_price,
    coalesce((SELECT json_agg(json_build_object('option_id', o.option_id, 'group_name', o.group_name, 'option_name', o.option_name,
        'price_delta', o.price_delta, 'is_multi', o.is_multi) ORDER BY o.option_id)
      FROM menu_option o WHERE o.menu_item_id = m.menu_item_id AND o.is_active), '[]') AS options
  FROM menu_item m JOIN menu_category c USING (category_id)
  LEFT JOIN LATERAL (SELECT p.promotion_id, p.promotion_name, p.value FROM promotion p WHERE p.promo_type = 'Happy Hour' AND ${PROMO_ACTIVE}
    AND (p.category_id IS NULL OR p.category_id = m.category_id) AND (p.menu_item_id IS NULL OR p.menu_item_id = m.menu_item_id)
    ORDER BY p.value DESC LIMIT 1) hh ON true`;

export async function nextNo(db: Db, seq: 'order_no_seq' | 'invoice_no_seq' | 'po_no_seq' | 'reservation_no_seq' | 'customer_code_seq', prefix: string, pad: number) {
  const r = await one(db, 'SELECT nextval($1::regclass) AS n', [seq]);
  return prefix + String(r!.n).padStart(pad, '0');
}

export async function findOrCreateCustomer(db: Db, name: string, phoneRaw: string): Promise<number> {
  const phone = normalizePhone(phoneRaw);
  const found = await one(db, 'SELECT customer_id FROM customer WHERE phone = $1', [phone]);
  if (found) return found.customer_id;
  const code = await nextNo(db, 'customer_code_seq', 'C', 3);
  const r = await one(
    db,
    'INSERT INTO customer (customer_code, customer_name, phone) VALUES ($1,$2,$3) ON CONFLICT (phone) DO UPDATE SET phone = excluded.phone RETURNING customer_id',
    [code, name, phone],
  );
  return r!.customer_id;
}
export function normalizePhone(p: string) {
  const digits = p.replace(/[^\d+]/g, '').replace(/^\+?855/, '0');
  if (!/^0\d{8,9}$/.test(digits)) throw bad('Enter a valid Cambodian phone number, for example 012 345 678');
  return digits;
}

export async function setTableStatus(db: Db, tableNo: string | null, status: string) {
  if (tableNo) await db.query('UPDATE dining_table SET table_status = $2 WHERE table_no = $1 OR merged_into = $1', [tableNo, status]);
}

export async function createOrder(db: Db, o: { type: 'Dine-in' | 'Takeaway' | 'Delivery'; source: string; tableNo?: string | null; customerId?: number | null; staffId?: number | null; guests?: number; note?: string }) {
  if (o.type === 'Dine-in') {
    if (!o.tableNo) throw bad('Choose a table');
    const t = await need(db, 'Table', 'SELECT * FROM dining_table WHERE table_no = $1 FOR UPDATE', [o.tableNo]);
    if (t.merged_into) throw conflict(`Table ${t.table_no} is merged into ${t.merged_into}`);
    if (t.table_status !== 'Available') throw conflict(`Table ${t.table_no} is ${t.table_status}`);
  }
  const row = await one(
    db,
    `INSERT INTO orders (order_no, order_type, source, table_no, customer_id, staff_id, guest_count, note, tracking_code)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [await nextNo(db, 'order_no_seq', 'ORD', 5), o.type, o.source, o.type === 'Dine-in' ? o.tableNo : null, o.customerId ?? null,
      o.staffId ?? null, o.guests ?? 1, o.note ?? '', crypto.randomBytes(9).toString('base64url')],
  );
  if (o.type === 'Dine-in') await setTableStatus(db, o.tableNo!, 'Occupied');
  return row!;
}

/** Lock an order that may still be changed. */
export async function lockOpenOrder(db: Db, id: number): Promise<Row> {
  const o = await need(db, 'Order', 'SELECT * FROM orders WHERE order_id = $1 FOR UPDATE', [id]);
  if (['Paid', 'Cancelled'].includes(o.order_status)) throw conflict(`Order ${o.order_no} is already ${o.order_status}`);
  if (await one(db, `SELECT 1 FROM invoice WHERE order_id = $1 AND status IN ('Open','Paid')`, [id]))
    throw conflict('A bill has already been issued. Void the bill before changing the order.');
  return o;
}

export async function addItems(db: Db, orderId: number, items: Items, status: 'New' | 'Pending Approval') {
  const ids: number[] = [];
  const menu = new Map((await rows(db, `${MENU_SQL} WHERE m.menu_item_id = ANY($1)`, [items.map((i) => i.menuItemId)])).map((m) => [m.menu_item_id, m]));
  for (const it of items) {
    const m = menu.get(it.menuItemId);
    if (!m) throw bad('A menu item no longer exists');
    if (m.effective_status !== 'Available') throw conflict(`${m.item_name} is ${m.effective_status}`);
    const chosen = [...new Set(it.optionIds)].map((id) => {
      const o = (m.options as Row[]).find((x) => x.option_id === id);
      if (!o) throw bad(`Invalid option for ${m.item_name}`);
      return o;
    });
    const single = chosen.filter((o) => !o.is_multi).map((o) => o.group_name);
    if (new Set(single).size !== single.length) throw bad(`Choose only one ${single[0]} for ${m.item_name}`);
    const list = round2(m.unit_price + chosen.reduce((s, o) => s + Number(o.price_delta), 0));
    const price = round2(list * (1 - (m.happy_pct ?? 0) / 100));
    const d = await one(
      db,
      `INSERT INTO order_detail (order_id, menu_item_id, qty, list_price, unit_price, promotion_id, note, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING order_detail_id`,
      [orderId, it.menuItemId, it.qty, list, price, m.happy_id, it.note, status],
    );
    for (const o of chosen)
      await db.query('INSERT INTO order_detail_option VALUES ($1,$2,$3)', [d!.order_detail_id, o.option_id, o.price_delta]);
    ids.push(d!.order_detail_id);
  }
  return ids;
}

/** Send every unsent line as a new kitchen batch and deduct stock. */
export async function sendToKitchen(db: Db, req: FastifyRequest | null, orderId: number) {
  const lines = await rows(db, `SELECT order_detail_id FROM order_detail WHERE order_id = $1 AND status = 'New' ORDER BY 1`, [orderId]);
  if (!lines.length) throw bad('There are no new items to send');
  const ids = lines.map((l) => l.order_detail_id as number);
  await consumeForLines(db, ids, req?.user?.userId ?? null);
  const b = await one(db, 'SELECT coalesce(max(batch_no), 0) + 1 AS n FROM order_detail WHERE order_id = $1', [orderId]);
  await db.query(`UPDATE order_detail SET status = 'Sent to Kitchen', sent_at = now(), batch_no = $2 WHERE order_detail_id = ANY($1)`, [ids, b!.n]);
  await recalcOrder(db, orderId);
  await audit(db, req, 'Send to kitchen', 'Order', orderId, { batch: b!.n, lines: ids });
}

/** The order status always follows from the status of its lines. */
export async function recalcOrder(db: Db, orderId: number) {
  await db.query(
    `UPDATE orders o SET order_status = CASE
        WHEN s.sent = 0 THEN 'New'
        WHEN s.served = s.sent THEN 'Served'
        WHEN s.served + s.ready = s.sent THEN 'Ready'
        WHEN s.served + s.ready + s.preparing > 0 THEN 'Preparing'
        ELSE 'Sent to Kitchen' END
     FROM (SELECT count(*) FILTER (WHERE status IN ('Sent to Kitchen','Preparing','Ready','Served')) AS sent,
        count(*) FILTER (WHERE status = 'Preparing') AS preparing, count(*) FILTER (WHERE status = 'Ready') AS ready,
        count(*) FILTER (WHERE status = 'Served') AS served FROM order_detail WHERE order_id = $1) s
     WHERE o.order_id = $1 AND o.order_status NOT IN ('Paid','Cancelled')`,
    [orderId],
  );
}

export const ORDER_LINES_SQL = `SELECT d.*, m.item_name, m.station_name, m.prep_minutes, m.category_id, p.promotion_name,
    coalesce((SELECT string_agg(o.option_name, ', ' ORDER BY o.option_id) FROM order_detail_option x JOIN menu_option o USING (option_id)
      WHERE x.order_detail_id = d.order_detail_id), '') AS options
  FROM order_detail d JOIN menu_item m USING (menu_item_id) LEFT JOIN promotion p USING (promotion_id)`;

export const ORDER_SQL = `SELECT o.*, s.staff_name, c.customer_name, c.phone AS customer_phone,
    coalesce((SELECT sum(amount) FROM order_detail d WHERE d.order_id = o.order_id AND d.status <> 'Cancelled'), 0) AS subtotal,
    (SELECT count(*)::int FROM order_detail d WHERE d.order_id = o.order_id AND d.status = 'Pending Approval') AS pending_lines,
    (SELECT count(*)::int FROM order_detail d WHERE d.order_id = o.order_id AND d.status = 'Ready') AS ready_lines,
    (SELECT coalesce(json_agg(table_no ORDER BY table_no), '[]') FROM dining_table t WHERE t.merged_into = o.table_no
       AND o.order_status NOT IN ('Paid','Cancelled')) AS merged_tables,
    EXISTS (SELECT 1 FROM invoice i WHERE i.order_id = o.order_id AND i.status = 'Open') AS has_open_bill,
    (SELECT deposit FROM reservation r WHERE r.order_id = o.order_id) AS deposit
  FROM orders o LEFT JOIN staff s USING (staff_id) LEFT JOIN customer c USING (customer_id)`;
