import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { access, audit } from '../auth.js';
import { config } from '../config.js';
import { bad, need, one, pool, rows, tx } from '../db.js';
import { publish } from '../events.js';
import { MENU_SQL } from '../orders.js';
import { refreshAll } from '../stock.js';
import { body, date, intParam, money, text } from './util.js';

const itemSchema = z.object({
  name: text(80), categoryId: z.number().int(), station: z.enum(['Hot', 'Cold', 'Grill', 'Bar']), price: money.refine((n) => n > 0, 'Price must be greater than 0'),
  description: z.string().max(400).default(''), prepMinutes: z.number().int().min(1).max(240),
  status: z.enum(['Available', 'Sold Out', 'Inactive', 'Seasonal']), seasonStart: date.nullish(), seasonEnd: date.nullish(),
  options: z.array(z.object({ group: text(40), name: text(60), price: money, multi: z.boolean().default(false) })).max(40).default([]),
  recipe: z.array(z.object({ ingredientId: z.number().int(), qty: z.number().positive().max(100000) })).max(40).default([]),
});

export default async function (app: FastifyInstance) {
  app.get('/api/menu', access('menu.view'), async () => ({
    categories: await rows(pool, 'SELECT * FROM menu_category ORDER BY sort_order'),
    items: await rows(pool, `SELECT x.*, k.food_cost, k.food_cost_pct,
        coalesce((SELECT json_agg(json_build_object('ingredient_id', r.ingredient_id, 'name', i.ingredient_name, 'unit', i.unit, 'qty', r.qty) ORDER BY i.ingredient_name)
          FROM recipe r JOIN ingredient i USING (ingredient_id) WHERE r.menu_item_id = x.menu_item_id), '[]') AS recipe
      FROM (${MENU_SQL}) x JOIN menu_item_cost k USING (menu_item_id) ORDER BY x.sort_order, x.item_code`),
  }));
  app.post('/api/menu/categories', access('menu.edit'), async (req) => {
    const b = body(req, z.object({ name: text(40) }));
    await pool.query('INSERT INTO menu_category (category_name, sort_order) SELECT $1, coalesce(max(sort_order), 0) + 1 FROM menu_category', [b.name]);
    await audit(pool, req, 'Add category', 'Menu', b.name);
    publish('menu');
    return { ok: true };
  });

  const save = async (req: Parameters<typeof intParam>[0], id: number | null) => {
    const b = body(req, itemSchema);
    if (b.status === 'Seasonal' && !(b.seasonStart && b.seasonEnd && b.seasonEnd >= b.seasonStart)) throw bad('Seasonal items need a valid start and end date');
    const itemId = await tx(async (db) => {
      const vals = [b.name, b.categoryId, b.station, b.price, b.description, b.prepMinutes, b.status, b.seasonStart ?? null, b.seasonEnd ?? null];
      let old = null;
      let item;
      if (id) {
        old = await need(db, 'Menu item', 'SELECT item_name, unit_price, status FROM menu_item WHERE menu_item_id = $1 FOR UPDATE', [id]);
        item = await one(db, `UPDATE menu_item SET item_name=$1, category_id=$2, station_name=$3, unit_price=$4, description=$5, prep_minutes=$6, status=$7, season_start=$8, season_end=$9
          WHERE menu_item_id = $10 RETURNING menu_item_id`, [...vals, id]);
      } else
        item = await one(db, `INSERT INTO menu_item (item_code, item_name, category_id, station_name, unit_price, description, prep_minutes, status, season_start, season_end)
          SELECT 'M' || lpad((coalesce(max(substring(item_code FROM 2)::int), 0) + 1)::text, 3, '0'), $1,$2,$3,$4,$5,$6,$7,$8,$9 FROM menu_item WHERE item_code ~ '^M[0-9]+$' RETURNING menu_item_id`, vals);
      const mid = item!.menu_item_id;
      // Options may be referenced by past orders, so they are switched off rather than deleted.
      await db.query('UPDATE menu_option SET is_active = false WHERE menu_item_id = $1', [mid]);
      for (const o of b.options)
        await db.query(`INSERT INTO menu_option (menu_item_id, group_name, option_name, price_delta, is_multi) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (menu_item_id, group_name, option_name) DO UPDATE SET price_delta = $4, is_multi = $5, is_active = true`, [mid, o.group, o.name, o.price, o.multi]);
      await db.query('DELETE FROM recipe WHERE menu_item_id = $1', [mid]);
      for (const r of b.recipe) await db.query('INSERT INTO recipe VALUES ($1,$2,$3)', [mid, r.ingredientId, r.qty]);
      if (!b.recipe.length) await db.query('UPDATE menu_item SET out_of_stock = false WHERE menu_item_id = $1', [mid]);
      await refreshAll(db);
      await audit(db, req, id ? 'Edit menu item' : 'Add menu item', 'Menu', mid, { before: old, after: { name: b.name, price: b.price, status: b.status } });
      return mid as number;
    });
    publish('menu');
    return { id: itemId };
  };
  app.post('/api/menu', access('menu.edit'), (req) => save(req, null));
  app.put('/api/menu/:id', access('menu.edit'), (req) => save(req, intParam(req)));

  app.addContentTypeParser(['image/jpeg', 'image/png', 'image/webp'], { parseAs: 'buffer', bodyLimit: 3 * 1024 * 1024 }, (_req, data, done) => done(null, data));
  app.put('/api/menu/:id/photo', access('menu.edit'), async (req) => {
    const id = intParam(req);
    const buf = req.body;
    if (!Buffer.isBuffer(buf)) throw bad('Upload a JPEG, PNG or WebP photo');
    const ext = buf.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? 'jpg'
      : buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) ? 'png'
      : buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP' ? 'webp' : null;
    if (!ext) throw bad('Upload a JPEG, PNG or WebP photo');
    const old = await need(pool, 'Menu item', 'SELECT photo_url FROM menu_item WHERE menu_item_id = $1', [id]);
    const name = `${id}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
    await fs.writeFile(path.join(config.uploadDir, name), buf);
    await pool.query('UPDATE menu_item SET photo_url = $2 WHERE menu_item_id = $1', [id, `/uploads/${name}`]);
    if (old.photo_url) await fs.rm(path.join(config.uploadDir, path.basename(old.photo_url)), { force: true });
    await audit(pool, req, 'Change photo', 'Menu', id);
    publish('menu');
    return { url: `/uploads/${name}` };
  });

  // ---------- Promotions ----------
  app.get('/api/promotions', access('promotions.view'), () =>
    rows(pool, `SELECT p.*, c.category_name, m.item_name, ARRAY(SELECT weekday FROM promotion_day d WHERE d.promotion_id = p.promotion_id ORDER BY 1) AS weekdays FROM promotion p
      LEFT JOIN menu_category c USING (category_id) LEFT JOIN menu_item m ON m.menu_item_id = p.menu_item_id ORDER BY p.is_active DESC, p.promotion_id`),
  );
  const time = z.string().regex(/^\d\d:\d\d(:\d\d)?$/, 'Use a time like 14:00');
  const promo = z.object({
    name: text(80), type: z.enum(['Percentage', 'Amount', 'Buy 1 Get 1', 'Happy Hour']), value: money, coupon: z.string().trim().toUpperCase().max(30).nullish(), minSpend: money.default(0),
    startDate: date, endDate: date, startTime: time.default('00:00'), endTime: time.default('23:59:59'), categoryId: z.number().int().nullish(), menuItemId: z.number().int().nullish(),
    method: z.string().nullish(), stackable: z.boolean().default(false), active: z.boolean().default(true), weekdays: z.array(z.number().int().min(0).max(6)).default([]),
  });
  const savePromo = async (req: Parameters<typeof intParam>[0], id: number | null) => {
    const b = body(req, promo);
    if (b.endDate < b.startDate) throw bad('The end date must not be before the start date');
    if (b.endTime <= b.startTime) throw bad('The end time must be after the start time');
    if (b.type !== 'Buy 1 Get 1' && b.value <= 0) throw bad('Enter a value greater than 0');
    if (['Percentage', 'Happy Hour'].includes(b.type) && b.value > 100) throw bad('A percentage cannot exceed 100');
    if (b.type === 'Happy Hour' && (b.coupon || b.method || b.minSpend > 0)) throw bad('Happy Hour changes menu prices, so it cannot use a coupon, minimum spend or payment method');
    await tx(async (db) => {
      const vals = [b.name, b.type, b.value, b.coupon || null, b.minSpend, b.startDate, b.endDate, b.startTime, b.endTime, b.categoryId ?? null, b.menuItemId ?? null, b.method || null, b.stackable, b.active];
      const r = id
        ? await one(db, `UPDATE promotion SET promotion_name=$1, promo_type=$2, value=$3, coupon_code=$4, min_spend=$5, start_date=$6, end_date=$7, start_time=$8, end_time=$9, category_id=$10, menu_item_id=$11, method_name=$12, is_stackable=$13, is_active=$14 WHERE promotion_id=$15 RETURNING promotion_id`, [...vals, id])
        : await one(db, `INSERT INTO promotion (promotion_name, promo_type, value, coupon_code, min_spend, start_date, end_date, start_time, end_time, category_id, menu_item_id, method_name, is_stackable, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING promotion_id`, vals);
      if (!r) throw bad('Promotion not found');
      await db.query('DELETE FROM promotion_day WHERE promotion_id = $1', [r.promotion_id]);
      for (const d of new Set(b.weekdays)) await db.query('INSERT INTO promotion_day VALUES ($1,$2)', [r.promotion_id, d]);
      await audit(db, req, 'Save promotion', 'Promotion', r.promotion_id, b);
    });
    publish('promotions', 'menu');
    return { ok: true };
  };
  app.post('/api/promotions', access('promotions.edit'), (req) => savePromo(req, null));
  app.put('/api/promotions/:id', access('promotions.edit'), (req) => savePromo(req, intParam(req)));
}
