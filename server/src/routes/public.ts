import type { FastifyInstance } from 'fastify';
import QRCode from 'qrcode';
import { z } from 'zod';
import { access, audit, COOKIE, cookieOptions, createSession, hashSecret } from '../auth.js';
import { bad, conflict, HttpError, fxRate, need, one, pool, rows, settings, tx } from '../db.js';
import { notify, publish } from '../events.js';
import { addItems, createOrder, findOrCreateCustomer, itemsSchema, lockOpenOrder, MENU_SQL, nextNo, normalizePhone, ORDER_LINES_SQL, ORDER_SQL, sendToKitchen } from '../orders.js';
import { book, freeTables, syncReservations } from '../reservations.js';
import { body, date, phone, query, strParam, text } from './util.js';

const PUBLIC_FIELDS = 'x.menu_item_id, x.item_name, x.category_name, x.unit_price, x.current_price, x.happy_name, x.happy_pct, x.description, x.photo_url, x.prep_minutes, x.options';

/** Guest pages: no sign-in. Responses never include staff, cost or other customers' data. */
export default async function (app: FastifyInstance) {
  app.get('/api/public/menu', access('public'), async () => {
    const s = await settings(pool);
    return {
      restaurant: s.restaurant_name, rate: await fxRate(pool), deliveryFee: Number(s.delivery_fee), vat: s.vat_enabled === 'true' ? Number(s.vat_rate) : 0, service: Number(s.service_rate),
      items: await rows(pool, `SELECT ${PUBLIC_FIELDS} FROM (${MENU_SQL}) x WHERE x.effective_status = 'Available' ORDER BY x.sort_order, x.item_code`),
    };
  });
  const byToken = (token: string) => need(pool, 'Table', 'SELECT t.*, coalesce(t.merged_into, t.table_no) AS main_table FROM dining_table t WHERE t.qr_token = $1', [token]);
  app.get('/api/public/table/:token', access('public', 120), async (req) => {
    const t = await byToken(strParam(req, 'token'));
    const o = await one(pool, `${ORDER_SQL} WHERE o.table_no = $1 AND o.order_status NOT IN ('Paid','Cancelled')`, [t.main_table]);
    return {
      tableNo: t.table_no,
      order: o ? { orderNo: o.order_no, status: o.order_status, subtotal: o.subtotal, lines: await rows(pool, `SELECT x.order_detail_id, x.item_name, x.options, x.qty, x.amount, x.status FROM (${ORDER_LINES_SQL}) x WHERE x.order_id = $1 AND x.status <> 'Cancelled' ORDER BY 1`, [o.order_id]) } : null,
    };
  });
  app.post('/api/public/table/:token/order', access('public', 12), async (req) => {
    const t = await byToken(strParam(req, 'token'));
    const b = body(req, z.object({ items: itemsSchema, guests: z.number().int().min(1).max(50).default(1) }));
    const review = await tx(async (db) => {
      const auto = (await settings(db)).qr_order_approval !== 'true';
      const active = await one(db, `SELECT order_id FROM orders WHERE table_no = $1 AND order_status NOT IN ('Paid','Cancelled')`, [t.main_table]);
      if (!active && t.table_status !== 'Available') throw conflict('Please ask our staff to open this table for you');
      const id = active ? (await lockOpenOrder(db, active.order_id)).order_id : (await createOrder(db, { type: 'Dine-in', source: 'QR Menu', tableNo: t.main_table, guests: b.guests })).order_id;
      const waiting = await one(db, `SELECT count(*)::int AS n FROM order_detail WHERE order_id = $1 AND status = 'Pending Approval'`, [id]);
      if (waiting!.n + b.items.length > 60) throw conflict('Please wait for our staff to confirm your earlier items');
      await addItems(db, id, b.items, auto ? 'New' : 'Pending Approval');
      await audit(db, req, 'Guest order (QR)', 'Order', id, { table: t.table_no, items: b.items.length });
      if (auto) await sendToKitchen(db, req, id);
      else await notify(db, 'QR Order', `Table ${t.table_no}: guest items are waiting for approval`);
      return !auto;
    });
    publish('orders', 'tables', 'kds');
    return { needsApproval: review };
  });

  app.post('/api/public/orders', access('public', 6), async (req) => {
    const b = body(req, z.object({ type: z.enum(['Takeaway', 'Delivery']), name: text(80), phone, address: z.string().trim().max(300).default(''), note: z.string().max(300).default(''), items: itemsSchema }));
    if (b.type === 'Delivery' && b.address.length < 5) throw bad('Enter a delivery address');
    const o = await tx(async (db) => {
      const customerId = await findOrCreateCustomer(db, b.name, b.phone);
      const order = await createOrder(db, { type: b.type, source: 'Website', customerId, note: b.note });
      if (b.type === 'Delivery')
        await db.query('INSERT INTO delivery (order_id, recipient_name, phone, address, delivery_fee, is_cod) VALUES ($1,$2,$3,$4,$5,true)', [order.order_id, b.name, normalizePhone(b.phone), b.address, Number((await settings(db)).delivery_fee)]);
      await addItems(db, order.order_id, b.items, 'Pending Approval');
      await audit(db, req, 'Website order', 'Order', order.order_id, { type: b.type });
      await notify(db, 'Website Order', `${b.type} ${order.order_no} is waiting for approval`, null, true);
      return order;
    });
    publish('orders', 'delivery');
    return { orderNo: o.order_no, code: o.tracking_code };
  });
  app.get('/api/public/track/:code', access('public', 120), async (req) => {
    const o = await need(pool, 'Order', `SELECT o.order_id, o.order_no, o.order_type, o.order_status, o.order_date, v.delivery_status FROM orders o LEFT JOIN delivery v USING (order_id) WHERE o.tracking_code = $1 AND o.order_type <> 'Dine-in'`, [strParam(req, 'code')]);
    const lines = await rows(pool, `SELECT x.order_detail_id, x.item_name, x.options, x.qty, x.amount, x.status FROM (${ORDER_LINES_SQL}) x WHERE x.order_id = $1 ORDER BY 1`, [o.order_id]);
    const { order_id: _, ...rest } = o;
    return { ...rest, waiting: lines.some((l) => l.status === 'Pending Approval'), lines };
  });

  const when = z.iso.datetime({ offset: true, error: 'Choose a valid date and time' });
  app.get('/api/public/availability', access('public', 60), async (req) => {
    const q = query(req, z.object({ at: when, guests: z.coerce.number().int().min(1).max(50) }));
    const free = await freeTables(pool, q.at, q.guests);
    return { available: free.length > 0, zones: [...new Map(free.map((f) => [f.zone_id, { id: f.zone_id, name: f.zone_name }])).values()] };
  });
  app.post('/api/public/reservations', access('public', 6), async (req) => {
    const b = body(req, z.object({ name: text(80), phone, startsAt: when, guests: z.number().int().min(1).max(50), zoneId: z.number().int().nullish(), note: z.string().max(300).default('') }));
    const r = await tx(async (db) => {
      const row = await book(db, { ...b, source: 'Website', deposit: 0, status: 'Pending' });
      await audit(db, req, 'Website reservation', 'Reservation', row.reservation_id, { no: row.reservation_no });
      await notify(db, 'Reservation', `New website reservation ${row.reservation_no}: ${b.guests} guests, table ${row.table_no}`, null, true);
      await syncReservations(db);
      return row;
    });
    publish('reservations', 'tables');
    return { reservationNo: r.reservation_no, tableNo: r.table_no, startsAt: r.starts_at, status: r.status };
  });

  // ---------- Customer accounts ----------
  app.post('/api/public/register', access('public', 5), async (req, reply) => {
    const b = body(req, z.object({ name: text(80), phone, email: z.union([z.literal(''), z.email()]).default(''), birthDate: z.union([z.literal(''), date]).default(''), password: z.string().min(8, 'Password must have at least 8 characters').max(200) }));
    const number = normalizePhone(b.phone);
    const hash = await hashSecret(b.password);
    const userId = await tx(async (db) => {
      // Without SMS verification, an online visitor must never be able to claim an existing customer's history.
      if (await one(db, 'SELECT 1 FROM customer WHERE phone = $1', [number])) throw new HttpError(409, 'This phone number is already registered. Please ask our staff to help you.');
      const c = await one(db, 'INSERT INTO customer (customer_code, customer_name, phone, email, birth_date) VALUES ($1,$2,$3,$4,$5) RETURNING customer_id',
        [await nextNo(db, 'customer_code_seq', 'C', 3), b.name, number, b.email || null, b.birthDate || null]);
      const u = await one(db, 'INSERT INTO user_account (username, password_hash, customer_id) VALUES ($1,$2,$3) RETURNING user_id', [number, hash, c!.customer_id]);
      await db.query(`INSERT INTO user_role VALUES ($1, 'Customer')`, [u!.user_id]);
      return u!.user_id as number;
    });
    reply.setCookie(COOKIE, await createSession(userId), cookieOptions);
    return { ok: true };
  });
  app.get('/api/my', access('customer'), async (req) => {
    const id = req.user!.customerId;
    return {
      profile: await one(pool, 'SELECT customer_code, customer_name, phone, email, points, tier_name, discount_pct, total_spent, order_count FROM customer_summary WHERE customer_id = $1', [id]),
      orders: await rows(pool, `SELECT o.order_no, o.order_date, o.order_type, o.order_status, coalesce((SELECT sum(total) FROM invoice i WHERE i.order_id = o.order_id AND i.status = 'Paid'), 0) AS total,
        (SELECT string_agg(d.qty || ' x ' || m.item_name, ', ') FROM order_detail d JOIN menu_item m USING (menu_item_id) WHERE d.order_id = o.order_id AND d.status <> 'Cancelled') AS items FROM orders o WHERE o.customer_id = $1 ORDER BY o.order_id DESC LIMIT 50`, [id]),
      reservations: await rows(pool, 'SELECT reservation_no, starts_at, guest_count, table_no, status FROM reservation WHERE customer_id = $1 ORDER BY starts_at DESC LIMIT 30', [id]),
    };
  });

  /** QR code image for a table, used on the printable table cards. */
  app.get('/api/tables/:no/qr', access('tables.view'), async (req) => {
    const t = await need(pool, 'Table', 'SELECT table_no, qr_token FROM dining_table WHERE table_no = $1', [strParam(req, 'no')]);
    const { origin } = query(req, z.object({ origin: z.url().max(200).refine((u) => /^https?:/.test(u), 'Invalid address') }));
    const url = `${new URL(origin).origin}/menu/${t.qr_token}`;
    return { tableNo: t.table_no, url, image: await QRCode.toDataURL(url, { width: 360, margin: 2 }) };
  });
}
