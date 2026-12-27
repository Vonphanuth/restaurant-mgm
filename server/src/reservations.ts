import { bad, conflict, one, rows, settings, type Db } from './db.js';
import { notify, publish } from './events.js';
import { findOrCreateCustomer, nextNo } from './orders.js';

export interface Booking {
  name: string; phone: string; startsAt: string; guests: number; tableNo?: string | null; zoneId?: number | null; source: string; note: string; deposit: number; status: 'Pending' | 'Confirmed';
}
/** Tables free for the whole requested period, smallest suitable first. */
export async function freeTables(db: Db, startsAt: string, guests: number, zoneId: number | null = null) {
  const minutes = Number((await settings(db)).reservation_duration_minutes);
  return rows(
    db,
    `SELECT t.table_no, t.capacity, t.zone_id, z.zone_name, t.table_type FROM dining_table t JOIN zone z USING (zone_id)
     WHERE t.capacity >= $2 AND ($3::int IS NULL OR t.zone_id = $3) AND t.table_status <> 'Out of Service'
       AND NOT EXISTS (SELECT 1 FROM reservation r WHERE r.table_no = t.table_no AND r.status IN ('Pending','Confirmed','Seated')
         AND tstzrange(r.starts_at, r.ends_at) && tstzrange($1::timestamptz, $1::timestamptz + $4 * interval '1 minute'))
       AND NOT (t.table_status IN ('Occupied','Waiting for Bill') AND $1::timestamptz < now() + interval '30 minutes')
     ORDER BY t.capacity, length(t.table_no), t.table_no`,
    [startsAt, guests, zoneId, minutes],
  );
}
export async function book(db: Db, b: Booking) {
  const start = new Date(b.startsAt).getTime();
  if (!(start > Date.now() - 5 * 60_000)) throw bad('Choose a time in the future');
  if (start > Date.now() + 180 * 86_400_000) throw bad('Reservations open 180 days ahead');
  const free = await freeTables(db, b.startsAt, b.guests, b.zoneId ?? null);
  const table = b.tableNo ? free.find((t) => t.table_no === b.tableNo) : free[0];
  if (!table) throw conflict(b.tableNo ? `Table ${b.tableNo} is not free at that time` : 'No table is free for that time and group size');
  const minutes = Number((await settings(db)).reservation_duration_minutes);
  const customerId = await findOrCreateCustomer(db, b.name, b.phone);
  const r = await one(
    db,
    `INSERT INTO reservation (reservation_no, customer_id, table_no, starts_at, ends_at, guest_count, source, note, deposit, status)
     VALUES ($1,$2,$3,$4,$4::timestamptz + $5 * interval '1 minute',$6,$7,$8,$9,$10) RETURNING *`,
    [await nextNo(db, 'reservation_no_seq', 'RSV', 5), customerId, table.table_no, b.startsAt, minutes, b.guests, b.source, b.note, b.deposit, b.status],
  );
  return r!;
}

/** Runs every 30 seconds and after each change: no-shows, table holds and reminders. */
export async function syncReservations(db: Db) {
  const s = await settings(db);
  const noShows = await rows(
    db,
    `UPDATE reservation r SET status = 'No-show' FROM customer c WHERE c.customer_id = r.customer_id AND r.status IN ('Pending','Confirmed')
       AND r.starts_at + $1 * interval '1 minute' < now() RETURNING r.reservation_no, r.table_no, c.customer_name`,
    [Number(s.reservation_hold_minutes)],
  );
  for (const n of noShows) await notify(db, 'No-show', `${n.customer_name} (${n.reservation_no}) did not arrive. Table ${n.table_no} was released.`, `noshow:${n.reservation_no}`);
  const DUE = `EXISTS (SELECT 1 FROM reservation r WHERE r.table_no = t.table_no AND r.status IN ('Pending','Confirmed') AND r.starts_at < now() + interval '1 hour')`;
  const held = await db.query(`UPDATE dining_table t SET table_status = 'Reserved' WHERE table_status = 'Available' AND merged_into IS NULL AND ${DUE}`);
  const freed = await db.query(`UPDATE dining_table t SET table_status = 'Available' WHERE table_status = 'Reserved' AND NOT ${DUE}`);
  const due = await rows(
    db,
    `UPDATE reservation r SET reminded_at = now() FROM customer c WHERE c.customer_id = r.customer_id AND r.status IN ('Pending','Confirmed') AND r.reminded_at IS NULL
       AND r.starts_at BETWEEN now() AND now() + interval '2 hours'
     RETURNING r.reservation_no, r.table_no, r.guest_count, to_char(r.starts_at, 'HH24:MI') AS at, c.customer_name, c.phone`,
  );
  for (const d of due)
    await notify(db, 'Reservation', `Remind ${d.customer_name} (${d.phone}): table ${d.table_no} at ${d.at} for ${d.guest_count}`, `remind:${d.reservation_no}`, true);
  if (noShows.length || held.rowCount || freed.rowCount) publish('tables', 'reservations');
}
