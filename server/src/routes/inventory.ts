import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { access, audit } from '../auth.js';
import { bad, conflict, need, one, pool, rows, tx } from '../db.js';
import { publish } from '../events.js';
import { cents } from '../money.js';
import { nextNo } from '../orders.js';
import { adjustStock, afterStockChange, receiveBatch } from '../stock.js';
import { body, date, intParam, money, phone, text } from './util.js';

const qty = z.number().positive().max(1_000_000);
const cost = z.number().min(0).max(100_000);

export default async function (app: FastifyInstance) {
  app.get('/api/inventory', access('inventory.view'), async () => ({
    stock: await rows(pool, `SELECT *, on_hand <= min_level AS is_low, next_expiry <= current_date + (SELECT value::int FROM app_setting WHERE key = 'expiry_alert_days') AS is_expiring,
      round((on_hand + expired_qty) * avg_cost, 2) AS value FROM ingredient_stock ORDER BY (on_hand <= min_level) DESC, ingredient_name`),
    batches: await rows(pool, `SELECT b.*, i.ingredient_name, i.unit, b.expiry_date - current_date AS days_left FROM stock_batch b JOIN ingredient i USING (ingredient_id) WHERE qty_remaining > 0 ORDER BY expiry_date NULLS LAST, batch_id LIMIT 400`),
    movements: await rows(pool, `SELECT m.*, i.ingredient_name, i.unit, u.username FROM stock_movement m JOIN stock_batch b USING (batch_id) JOIN ingredient i USING (ingredient_id) LEFT JOIN user_account u ON u.user_id = m.created_by ORDER BY movement_id DESC LIMIT 150`),
  }));
  const ingredient = z.object({ name: text(80), unit: z.enum(['kg', 'g', 'liter', 'ml', 'bottle', 'can', 'case', 'piece']), minLevel: z.number().min(0).max(1_000_000) });
  app.post('/api/ingredients', access('inventory.edit'), async (req) => {
    const b = body(req, ingredient);
    const r = await one(pool, 'INSERT INTO ingredient (ingredient_name, unit, min_level) VALUES ($1,$2,$3) RETURNING ingredient_id', [b.name, b.unit, b.minLevel]);
    await audit(pool, req, 'Add ingredient', 'Ingredient', r!.ingredient_id, b);
    publish('inventory');
    return { id: r!.ingredient_id };
  });
  app.put('/api/ingredients/:id', access('inventory.edit'), async (req) => {
    const id = intParam(req);
    const b = body(req, ingredient);
    await tx(async (db) => {
      const old = await need(db, 'Ingredient', 'SELECT * FROM ingredient WHERE ingredient_id = $1', [id]);
      if (old.unit !== b.unit && (await one(db, 'SELECT 1 FROM stock_batch WHERE ingredient_id = $1 LIMIT 1', [id]))) throw conflict('The unit cannot change once stock has been recorded');
      await db.query('UPDATE ingredient SET ingredient_name = $2, unit = $3, min_level = $4 WHERE ingredient_id = $1', [id, b.name, b.unit, b.minLevel]);
      await audit(db, req, 'Edit ingredient', 'Ingredient', id, b);
    });
    publish('inventory');
    return { id };
  });
  app.post('/api/inventory/adjust', access('inventory.edit'), async (req) => {
    const b = body(req, z.object({ ingredientId: z.number().int(), qty, type: z.enum(['Damage', 'Expired', 'Theft']), note: z.string().max(200).default('') }));
    await tx(async (db) => {
      await adjustStock(db, b.ingredientId, -b.qty, b.type, b.note, req.user!.userId);
      await audit(db, req, 'Stock adjustment', 'Ingredient', b.ingredientId, b);
    });
    publish('inventory', 'menu');
    return { ok: true };
  });
  /** Stock take: compare counted quantities with the system and book the differences. */
  app.post('/api/inventory/count', access('inventory.edit'), async (req) => {
    const b = body(req, z.object({ note: z.string().max(200).default(''), counts: z.array(z.object({ ingredientId: z.number().int(), counted: z.number().min(0).max(1_000_000) })).min(1).max(500) }));
    const diffs = await tx(async (db) => {
      const out: object[] = [];
      for (const c of [...b.counts].sort((x, y) => x.ingredientId - y.ingredientId)) {
        await need(db, 'Ingredient', 'SELECT 1 FROM ingredient WHERE ingredient_id = $1 FOR UPDATE', [c.ingredientId]);
        const s = await need(db, 'Ingredient', 'SELECT ingredient_name, on_hand + expired_qty AS system FROM ingredient_stock WHERE ingredient_id = $1', [c.ingredientId]);
        const diff = Math.round((c.counted - s.system) * 10000) / 10000;
        if (diff === 0) continue;
        await adjustStock(db, c.ingredientId, diff, 'Count Difference', b.note || 'Stock take', req.user!.userId);
        out.push({ ingredient: s.ingredient_name, system: s.system, counted: c.counted, diff });
      }
      await audit(db, req, 'Stock take', 'Inventory', 'count', { diffs: out });
      return out;
    });
    publish('inventory', 'menu');
    return { diffs };
  });

  app.get('/api/suppliers', access('inventory.view'), () => rows(pool, 'SELECT * FROM supplier ORDER BY supplier_name'));
  app.post('/api/suppliers', access('inventory.edit'), async (req) => {
    const b = body(req, z.object({ name: text(100), phone, supplies: z.string().max(200).default('') }));
    await pool.query('INSERT INTO supplier (supplier_name, phone, supplies) VALUES ($1,$2,$3) ON CONFLICT (supplier_name) DO UPDATE SET phone = $2, supplies = $3', [b.name, b.phone, b.supplies]);
    await audit(pool, req, 'Save supplier', 'Supplier', b.name);
    publish('inventory');
    return { ok: true };
  });

  const PO = `SELECT p.*, s.supplier_name, coalesce(t.total, 0) AS total, coalesce(y.paid, 0) AS paid,
      CASE WHEN p.status = 'Received' THEN coalesce(t.total, 0) - coalesce(y.paid, 0) ELSE 0 END AS payable,
      (SELECT json_agg(json_build_object('ingredient_id', l.ingredient_id, 'name', i.ingredient_name, 'unit', i.unit, 'qty', l.qty, 'unit_cost', l.unit_cost) ORDER BY i.ingredient_name)
       FROM purchase_order_line l JOIN ingredient i USING (ingredient_id) WHERE l.po_id = p.po_id) AS lines
    FROM purchase_order p JOIN supplier s USING (supplier_id)
    LEFT JOIN LATERAL (SELECT round(sum(qty * unit_cost), 2) AS total FROM purchase_order_line l WHERE l.po_id = p.po_id) t ON true
    LEFT JOIN LATERAL (SELECT sum(amount) AS paid FROM supplier_payment x WHERE x.po_id = p.po_id) y ON true`;
  app.get('/api/purchase-orders', access('inventory.view'), () => rows(pool, `${PO} ORDER BY p.po_id DESC LIMIT 150`));
  app.post('/api/purchase-orders', access('inventory.edit'), async (req) => {
    const b = body(req, z.object({ supplierId: z.number().int(), lines: z.array(z.object({ ingredientId: z.number().int(), qty, unitCost: cost })).min(1).max(100) }));
    if (new Set(b.lines.map((l) => l.ingredientId)).size !== b.lines.length) throw bad('Each ingredient may appear only once');
    await tx(async (db) => {
      const p = await one(db, 'INSERT INTO purchase_order (po_no, supplier_id, created_by) VALUES ($1,$2,$3) RETURNING po_id', [await nextNo(db, 'po_no_seq', 'PO', 5), b.supplierId, req.user!.userId]);
      for (const l of b.lines) await db.query('INSERT INTO purchase_order_line VALUES ($1,$2,$3,$4)', [p!.po_id, l.ingredientId, l.qty, l.unitCost]);
      await audit(db, req, 'Create purchase order', 'Purchase Order', p!.po_id, b);
    });
    publish('inventory');
    return { ok: true };
  });
  app.post('/api/purchase-orders/:id/receive', access('inventory.edit'), async (req) => {
    const id = intParam(req);
    const b = body(req, z.object({ expiry: z.array(z.object({ ingredientId: z.number().int(), date: date.nullable() })).default([]) }));
    await tx(async (db) => {
      const p = await need(db, 'Purchase order', 'SELECT * FROM purchase_order WHERE po_id = $1 FOR UPDATE', [id]);
      if (p.status !== 'Ordered') throw conflict(`This purchase order is already ${p.status}`);
      const lines = await rows(db, 'SELECT * FROM purchase_order_line WHERE po_id = $1 ORDER BY ingredient_id', [id]);
      for (const l of lines)
        await receiveBatch(db, { ingredientId: l.ingredient_id, qty: l.qty, unitCost: l.unit_cost, expiry: b.expiry.find((e) => e.ingredientId === l.ingredient_id)?.date ?? null, poId: id, note: p.po_no, user: req.user!.userId });
      await db.query(`UPDATE purchase_order SET status = 'Received', received_at = now() WHERE po_id = $1`, [id]);
      await afterStockChange(db, lines.map((l) => l.ingredient_id));
      await audit(db, req, 'Receive goods', 'Purchase Order', id, { po: p.po_no });
    });
    publish('inventory', 'menu');
    return { ok: true };
  });
  app.post('/api/purchase-orders/:id/cancel', access('inventory.edit'), async (req) => {
    const id = intParam(req);
    const r = await pool.query(`UPDATE purchase_order SET status = 'Cancelled' WHERE po_id = $1 AND status = 'Ordered'`, [id]);
    if (!r.rowCount) throw conflict('Only open purchase orders can be cancelled');
    await audit(pool, req, 'Cancel purchase order', 'Purchase Order', id);
    publish('inventory');
    return { ok: true };
  });
  app.post('/api/purchase-orders/:id/pay', access('inventory.edit'), async (req) => {
    const id = intParam(req);
    const b = body(req, z.object({ amount: money.refine((n) => n > 0, 'Enter an amount') }));
    await tx(async (db) => {
      await db.query('SELECT 1 FROM purchase_order WHERE po_id = $1 FOR UPDATE', [id]);
      const p = await need(db, 'Purchase order', `${PO} WHERE p.po_id = $1`, [id]);
      if (cents(b.amount) > cents(p.payable)) throw bad(`The amount payable is $${p.payable.toFixed(2)}`);
      await db.query('INSERT INTO supplier_payment (po_id, amount, paid_by) VALUES ($1,$2,$3)', [id, b.amount, req.user!.userId]);
      await audit(db, req, 'Pay supplier', 'Purchase Order', id, b);
    });
    publish('inventory');
    return { ok: true };
  });
}
