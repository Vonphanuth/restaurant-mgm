import { conflict, one, rows, type Db } from './db.js';
import { notify } from './events.js';

/** Lock ingredient rows in a fixed order so that concurrent orders can never deadlock or oversell. */
const lock = (db: Db, ids: number[]) =>
  db.query('SELECT 1 FROM ingredient WHERE ingredient_id = ANY($1) ORDER BY ingredient_id FOR UPDATE', [ids]);

/** First Expired, First Out. Expired batches are never used for cooking. */
async function takeFefo(db: Db, ingredientId: number, qty: number, type: string, opts: { line?: number; user: number | null; note?: string; allowExpired?: boolean }) {
  const batches = await rows(
    db,
    `SELECT batch_id, qty_remaining FROM stock_batch WHERE ingredient_id = $1 AND qty_remaining > 0
       AND ($2 OR expiry_date IS NULL OR expiry_date >= current_date)
     ORDER BY expiry_date NULLS LAST, received_at, batch_id`,
    [ingredientId, opts.allowExpired ?? false],
  );
  let left = Math.round(qty * 10000);
  for (const b of batches) {
    if (left <= 0) break;
    const use = Math.min(left, Math.round(b.qty_remaining * 10000));
    await db.query('UPDATE stock_batch SET qty_remaining = qty_remaining - $2 WHERE batch_id = $1', [b.batch_id, use / 10000]);
    await db.query(
      'INSERT INTO stock_movement (batch_id, order_detail_id, movement_type, qty, note, created_by) VALUES ($1,$2,$3,$4,$5,$6)',
      [b.batch_id, opts.line ?? null, type, -use / 10000, opts.note ?? '', opts.user],
    );
    left -= use;
  }
  if (left > 0) {
    const i = await one(db, 'SELECT ingredient_name FROM ingredient WHERE ingredient_id = $1', [ingredientId]);
    throw conflict(`Not enough stock: ${i?.ingredient_name}`);
  }
}

/** Deduct recipe ingredients for order lines being sent to the kitchen. */
export async function consumeForLines(db: Db, lineIds: number[], user: number | null) {
  const needs = await rows(
    db,
    `SELECT d.order_detail_id, r.ingredient_id, r.qty * d.qty AS qty FROM order_detail d JOIN recipe r USING (menu_item_id)
     WHERE d.order_detail_id = ANY($1) ORDER BY r.ingredient_id, d.order_detail_id`,
    [lineIds],
  );
  const ids = [...new Set(needs.map((n) => n.ingredient_id as number))];
  await lock(db, ids);
  for (const n of needs) await takeFefo(db, n.ingredient_id, n.qty, 'Sale', { line: n.order_detail_id, user });
  await afterStockChange(db, ids);
}

/** Put ingredients back when a line is removed before cooking started. */
export async function returnForLine(db: Db, lineId: number, user: number | null) {
  const used = await rows(
    db,
    `SELECT m.batch_id, b.ingredient_id, -sum(m.qty) AS qty FROM stock_movement m JOIN stock_batch b USING (batch_id)
     WHERE m.order_detail_id = $1 GROUP BY m.batch_id, b.ingredient_id HAVING sum(m.qty) < 0`,
    [lineId],
  );
  const ids = [...new Set(used.map((u) => u.ingredient_id as number))];
  await lock(db, ids);
  for (const u of used) {
    await db.query('UPDATE stock_batch SET qty_remaining = qty_remaining + $2 WHERE batch_id = $1', [u.batch_id, u.qty]);
    await db.query(
      `INSERT INTO stock_movement (batch_id, order_detail_id, movement_type, qty, note, created_by) VALUES ($1,$2,'Return',$3,'Removed before cooking',$4)`,
      [u.batch_id, lineId, u.qty, user],
    );
  }
  await afterStockChange(db, ids);
}

export async function receiveBatch(db: Db, b: { ingredientId: number; qty: number; unitCost: number; expiry: string | null; poId?: number; note?: string; type?: string; user: number | null }) {
  const batch = await one(
    db,
    'INSERT INTO stock_batch (ingredient_id, po_id, qty_remaining, unit_cost, expiry_date) VALUES ($1,$2,$3,$4,$5) RETURNING batch_id',
    [b.ingredientId, b.poId ?? null, b.qty, b.unitCost, b.expiry],
  );
  await db.query('INSERT INTO stock_movement (batch_id, movement_type, qty, note, created_by) VALUES ($1,$2,$3,$4,$5)', [
    batch!.batch_id, b.type ?? 'Receipt', b.qty, b.note ?? '', b.user,
  ]);
}

/** Signed adjustment. Losses leave FEFO (oldest first, expired included); gains create a batch at the current average cost. */
export async function adjustStock(db: Db, ingredientId: number, delta: number, type: string, note: string, user: number | null) {
  if (delta === 0) return;
  await lock(db, [ingredientId]);
  if (delta < 0) await takeFefo(db, ingredientId, -delta, type, { user, note, allowExpired: true });
  else {
    const s = await one(db, 'SELECT avg_cost, next_expiry FROM ingredient_stock WHERE ingredient_id = $1', [ingredientId]);
    await receiveBatch(db, { ingredientId, qty: delta, unitCost: s?.avg_cost ?? 0, expiry: s?.next_expiry ?? null, note, type, user });
  }
  await afterStockChange(db, [ingredientId]);
}

/** Refresh automatic Sold Out flags and raise low-stock alerts. */
export async function afterStockChange(db: Db, ingredientIds: number[]) {
  const changed = await rows(
    db,
    `WITH calc AS (
       SELECT m.menu_item_id, EXISTS (SELECT 1 FROM recipe r JOIN ingredient_stock s USING (ingredient_id)
         WHERE r.menu_item_id = m.menu_item_id AND s.on_hand < r.qty) AS out
       FROM menu_item m WHERE m.menu_item_id IN (SELECT menu_item_id FROM recipe WHERE ingredient_id = ANY($1)))
     UPDATE menu_item m SET out_of_stock = calc.out FROM calc
     WHERE m.menu_item_id = calc.menu_item_id AND m.out_of_stock <> calc.out RETURNING m.item_name, m.out_of_stock`,
    [ingredientIds],
  );
  for (const c of changed)
    if (c.out_of_stock) await notify(db, 'Sold Out', `${c.item_name} is now Sold Out: an ingredient has run out`, null, true);
  const low = await rows(
    db,
    'SELECT ingredient_id, ingredient_name, on_hand, unit FROM ingredient_stock WHERE ingredient_id = ANY($1) AND on_hand <= min_level',
    [ingredientIds],
  );
  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Phnom_Penh' });
  for (const l of low)
    await notify(db, 'Low Stock', `${l.ingredient_name} is low: ${l.on_hand} ${l.unit} left`, `low:${l.ingredient_id}:${day}`, true);
}

export async function refreshAll(db: Db) {
  await afterStockChange(db, (await rows(db, 'SELECT ingredient_id FROM ingredient')).map((r) => r.ingredient_id));
}
