import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { access, audit } from '../auth.js';
import { bad, conflict, need, pool, rows, tx } from '../db.js';
import { publish } from '../events.js';
import { createOrder, findOrCreateCustomer, normalizePhone, ORDER_SQL } from '../orders.js';
import { book, freeTables, syncReservations } from '../reservations.js';
import { body, date, intParam, money, phone, query, text } from './util.js';

const when = z.iso.datetime({ offset: true, error: 'Choose a valid date and time' });

export default async function (app: FastifyInstance) {
  app.get('/api/reservations', access('reservations.view'), (req) => {
    const q = query(req, z.object({ date: date.optional() }));
    return rows(pool, `SELECT r.*, c.customer_name, c.phone FROM reservation r JOIN customer c USING (customer_id)
      WHERE CASE WHEN $1::date IS NULL THEN r.starts_at > now() - interval '3 hours' ELSE r.starts_at::date = $1::date END ORDER BY r.starts_at LIMIT 300`, [q.date ?? null]);
  });
  app.get('/api/reservations/free', access('reservations.view'), (req) => {
    const q = query(req, z.object({ at: when, guests: z.coerce.number().int().min(1).max(100) }));
    return freeTables(pool, q.at, q.guests);
  });
  app.post('/api/reservations', access('reservations.edit'), async (req) => {
    const b = body(req, z.object({
      name: text(80), phone, startsAt: when, guests: z.number().int().min(1).max(100), tableNo: z.string().nullish(), zoneId: z.number().int().nullish(),
      source: z.enum(['Walk-in', 'Phone', 'Telegram', 'Facebook', 'Website']), note: z.string().max(300).default(''), deposit: money.default(0),
    }));
    const r = await tx(async (db) => {
      const row = await book(db, { ...b, status: 'Confirmed' });
      await audit(db, req, 'Create reservation', 'Reservation', row.reservation_id, { no: row.reservation_no, table: row.table_no, deposit: b.deposit });
      await syncReservations(db);
      return row;
    });
    publish('reservations', 'tables');
    return r;
  });
  app.post('/api/reservations/:id/status', access('reservations.edit'), async (req) => {
    const id = intParam(req);
    const { status } = body(req, z.object({ status: z.enum(['Confirmed', 'Cancelled', 'No-show']) }));
    await tx(async (db) => {
      const r = await need(db, 'Reservation', 'SELECT * FROM reservation WHERE reservation_id = $1 FOR UPDATE', [id]);
      if (!['Pending', 'Confirmed'].includes(r.status)) throw conflict(`This reservation is already ${r.status}`);
      await db.query('UPDATE reservation SET status = $2 WHERE reservation_id = $1', [id, status]);
      await audit(db, req, 'Reservation status', 'Reservation', id, { from: r.status, to: status });
      await syncReservations(db);
    });
    publish('reservations', 'tables');
    return { ok: true };
  });
  app.post('/api/reservations/:id/seat', access('reservations.edit'), async (req) => {
    const id = intParam(req);
    const order = await tx(async (db) => {
      const r = await need(db, 'Reservation', 'SELECT * FROM reservation WHERE reservation_id = $1 FOR UPDATE', [id]);
      if (!['Pending', 'Confirmed'].includes(r.status)) throw conflict(`This reservation is already ${r.status}`);
      if (new Date(r.starts_at).getTime() > Date.now() + 2 * 3_600_000) throw bad('This reservation is more than 2 hours away');
      await db.query(`UPDATE dining_table SET table_status = 'Available' WHERE table_no = $1 AND table_status = 'Reserved'`, [r.table_no]);
      const o = await createOrder(db, { type: 'Dine-in', source: 'POS', tableNo: r.table_no, customerId: r.customer_id, staffId: req.user!.staffId, guests: r.guest_count, note: r.note });
      await db.query(`UPDATE reservation SET status = 'Seated', order_id = $2 WHERE reservation_id = $1`, [id, o.order_id]);
      await audit(db, req, 'Seat reservation', 'Order', o.order_id, { reservation: r.reservation_no });
      return o;
    });
    publish('reservations', 'tables', 'orders');
    return order;
  });

  // ---------- Customers ----------
  app.get('/api/customers', access('customers.view'), (req) => {
    const q = query(req, z.object({ search: z.string().max(60).default('') }));
    return rows(pool, `SELECT * FROM customer_summary WHERE $1 = '' OR customer_name ILIKE '%'||$1||'%' OR phone LIKE '%'||$1||'%' ORDER BY total_spent DESC, customer_id LIMIT 200`, [q.search]);
  });
  app.get('/api/customers/:id', access('customers.view'), async (req) => {
    const id = intParam(req);
    return {
      ...(await need(pool, 'Customer', 'SELECT * FROM customer_summary WHERE customer_id = $1', [id])),
      orders: await rows(pool, `${ORDER_SQL} WHERE o.customer_id = $1 ORDER BY o.order_id DESC LIMIT 30`, [id]),
      favourites: await rows(pool, `SELECT m.item_name, sum(d.qty)::int AS qty FROM order_detail d JOIN orders o USING (order_id) JOIN menu_item m USING (menu_item_id) WHERE o.customer_id = $1 AND d.status <> 'Cancelled' GROUP BY 1 ORDER BY 2 DESC LIMIT 5`, [id]),
    };
  });
  const customer = z.object({ name: text(80), phone, telegram: z.string().max(60).nullish(), email: z.union([z.literal(''), z.email()]).nullish(), birthDate: z.union([z.literal(''), date]).nullish() });
  app.post('/api/customers', access('customers.edit'), async (req) => {
    const b = body(req, customer);
    return tx(async (db) => {
      const id = await findOrCreateCustomer(db, b.name, b.phone);
      await db.query('UPDATE customer SET telegram = coalesce($2, telegram), email = coalesce($3, email), birth_date = coalesce($4, birth_date) WHERE customer_id = $1', [id, b.telegram || null, b.email || null, b.birthDate || null]);
      await audit(db, req, 'Save customer', 'Customer', id);
      return { id };
    });
  });
  app.put('/api/customers/:id', access('customers.edit'), async (req) => {
    const id = intParam(req);
    const b = body(req, customer);
    const r = await pool.query('UPDATE customer SET customer_name = $2, phone = $3, telegram = $4, email = $5, birth_date = $6 WHERE customer_id = $1',
      [id, b.name, normalizePhone(b.phone), b.telegram || null, b.email || null, b.birthDate || null]);
    if (!r.rowCount) throw bad('Customer not found');
    await audit(pool, req, 'Save customer', 'Customer', id);
    return { id };
  });
}
