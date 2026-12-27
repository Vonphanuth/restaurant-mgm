import { one, rows, type Db, type Row } from './db.js';
import type { Column } from './pdf.js';

export interface Report {
  title: string;
  /** SQL with $1 = first day and $2 = last day of the period. */
  sql: string;
  columns: Column[];
}
const IN_RANGE = `e.entry_at >= $1::date AND e.entry_at < $2::date + 1`;
const NET = `e.sign * (i.subtotal - i.discount)`;
const c = (key: string, label: string, kind?: Column['kind']): Column => (kind ? { key, label, kind } : { key, label });

export const REPORTS: Record<string, Report> = {
  sales: {
    title: 'Daily Sales',
    sql: `SELECT to_char(e.entry_at, 'YYYY-MM-DD') AS day, count(DISTINCT i.order_id) FILTER (WHERE sign = 1)::int AS orders, sum(${NET}) AS net, sum(sign * i.service_charge) AS service,
        sum(sign * i.vat) AS vat, sum(sign * i.total) AS total, round(sum(sign * i.total * i.khr_per_usd)) AS total_khr
      FROM sales_entry e JOIN invoice i USING (invoice_id) WHERE ${IN_RANGE} GROUP BY 1 ORDER BY 1`,
    columns: [c('day', 'Date'), c('orders', 'Orders', 'num'), c('net', 'Net food sales', 'usd'), c('service', 'Service charge', 'usd'), c('vat', 'VAT', 'usd'), c('total', 'Total', 'usd'), c('total_khr', 'Total (KHR)', 'khr')],
  },
  items: {
    title: 'Item Sales and Food Cost',
    sql: `SELECT m.item_code, m.item_name, g.category_name, coalesce(x.qty, 0) AS qty, coalesce(x.revenue, 0) AS revenue, coalesce(x.cost, 0) AS cost,
        round(coalesce(x.cost / nullif(x.revenue, 0) * 100, 0), 1) AS food_cost_pct, coalesce(x.revenue - x.cost, 0) AS margin
      FROM menu_item m JOIN menu_category g USING (category_id) LEFT JOIN (
        SELECT d.menu_item_id, sum(d.qty)::int AS qty, sum(d.amount) AS revenue, round(sum(coalesce(k.cost, 0)), 2) AS cost FROM order_detail d
        JOIN (SELECT DISTINCT order_id FROM sales_entry e WHERE sign = 1 AND ${IN_RANGE}) o USING (order_id)
        LEFT JOIN LATERAL (SELECT -sum(s.qty * b.unit_cost) AS cost FROM stock_movement s JOIN stock_batch b USING (batch_id) WHERE s.order_detail_id = d.order_detail_id) k ON true
        WHERE d.status <> 'Cancelled' GROUP BY 1) x USING (menu_item_id)
      WHERE m.status <> 'Inactive' OR x.qty > 0 ORDER BY qty DESC, m.item_code`,
    columns: [c('item_code', 'Code'), c('item_name', 'Item'), c('category_name', 'Category'), c('qty', 'Sold', 'num'), c('revenue', 'Revenue', 'usd'), c('cost', 'Food cost', 'usd'), c('food_cost_pct', 'Food cost %', 'pct'), c('margin', 'Margin', 'usd')],
  },
  payments: {
    title: 'Payments by Method',
    sql: `SELECT method_name, count(*) FILTER (WHERE payment_type = 'Payment')::int AS payments, sum(amount_usd) FILTER (WHERE payment_type = 'Payment') AS received,
        coalesce(-sum(amount_usd) FILTER (WHERE payment_type = 'Refund'), 0) AS refunded, sum(amount_usd) AS net, sum(tip_usd) AS tips
      FROM payment WHERE status IN ('Successful','Refunded') AND created_at >= $1::date AND created_at < $2::date + 1 GROUP BY 1 ORDER BY net DESC`,
    columns: [c('method_name', 'Method'), c('payments', 'Payments', 'num'), c('received', 'Received', 'usd'), c('refunded', 'Refunded', 'usd'), c('net', 'Net', 'usd'), c('tips', 'Tips', 'usd')],
  },
  channels: {
    title: 'Order Types and Customers',
    sql: `SELECT o.order_type, count(DISTINCT o.order_id)::int AS orders, sum(e.sign * i.total) AS total,
        count(DISTINCT o.customer_id) FILTER (WHERE NOT EXISTS (SELECT 1 FROM orders p WHERE p.customer_id = o.customer_id AND p.order_date < $1::date))::int AS new_customers,
        count(DISTINCT o.customer_id) FILTER (WHERE EXISTS (SELECT 1 FROM orders p WHERE p.customer_id = o.customer_id AND p.order_date < $1::date))::int AS returning_customers
      FROM sales_entry e JOIN invoice i USING (invoice_id) JOIN orders o ON o.order_id = e.order_id WHERE ${IN_RANGE} GROUP BY 1 ORDER BY total DESC`,
    columns: [c('order_type', 'Order type'), c('orders', 'Orders', 'num'), c('total', 'Total', 'usd'), c('new_customers', 'New customers', 'num'), c('returning_customers', 'Returning customers', 'num')],
  },
  waste: {
    title: 'Stock Loss and Waste',
    sql: `SELECT to_char(m.created_at, 'YYYY-MM-DD') AS day, i.ingredient_name, m.movement_type, -m.qty AS qty, i.unit, round(-m.qty * b.unit_cost, 2) AS cost, m.note
      FROM stock_movement m JOIN stock_batch b USING (batch_id) JOIN ingredient i USING (ingredient_id)
      WHERE m.movement_type IN ('Damage','Expired','Theft','Count Difference') AND m.created_at >= $1::date AND m.created_at < $2::date + 1 ORDER BY m.movement_id DESC`,
    columns: [c('day', 'Date'), c('ingredient_name', 'Ingredient'), c('movement_type', 'Reason'), c('qty', 'Quantity lost', 'num'), c('unit', 'Unit'), c('cost', 'Cost', 'usd'), c('note', 'Note')],
  },
  stock: {
    title: 'Current Stock Valuation',
    sql: `SELECT ingredient_name, unit, on_hand, min_level, expired_qty, next_expiry, round(avg_cost, 3) AS avg_cost, round((on_hand + expired_qty) * avg_cost, 2) AS value
      FROM ingredient_stock WHERE $1::date IS NOT NULL AND $2::date IS NOT NULL ORDER BY 1`,
    columns: [c('ingredient_name', 'Ingredient'), c('unit', 'Unit'), c('on_hand', 'On hand', 'num'), c('min_level', 'Minimum', 'num'), c('expired_qty', 'Expired', 'num'), c('next_expiry', 'Next expiry'), c('avg_cost', 'Average cost', 'num'), c('value', 'Value', 'usd')],
  },
  staff: {
    title: 'Staff Performance',
    sql: `SELECT s.staff_code, s.staff_name, 'Waiter' AS work, count(DISTINCT o.order_id)::int AS orders, coalesce(sum(o.guest_count) FILTER (WHERE x.first), 0)::int AS guests, sum(x.total) AS sales
      FROM (SELECT e.order_id, e.sign * i.total AS total, e.sign = 1 AND row_number() OVER (PARTITION BY e.order_id ORDER BY e.entry_at, e.invoice_id) = 1 AS first FROM sales_entry e JOIN invoice i USING (invoice_id) WHERE ${IN_RANGE}) x
      JOIN orders o USING (order_id) JOIN staff s USING (staff_id) GROUP BY s.staff_id
      UNION ALL SELECT s.staff_code, s.staff_name, 'Cashier', count(DISTINCT p.invoice_id)::int, 0, sum(p.amount_usd) FROM payment p JOIN user_account u ON u.user_id = p.created_by JOIN staff s USING (staff_id)
      WHERE p.status IN ('Successful','Refunded') AND p.created_at >= $1::date AND p.created_at < $2::date + 1 GROUP BY s.staff_id ORDER BY work, sales DESC`,
    columns: [c('staff_code', 'Code'), c('staff_name', 'Name'), c('work', 'Role'), c('orders', 'Orders', 'num'), c('guests', 'Guests', 'num'), c('sales', 'Sales', 'usd')],
  },
  'vat-summary': {
    title: 'Monthly VAT Summary (GDT style)',
    sql: `SELECT to_char(e.entry_at, 'YYYY-MM') AS period, CASE WHEN sign = 1 THEN 'Taxable sales' ELSE 'Credit notes' END AS entry, i.vat_rate, count(*)::int AS documents,
        sum(sign * (i.total - i.vat)) AS taxable, sum(sign * i.vat) AS vat, round(sum(sign * (i.total - i.vat) * i.khr_per_usd)) AS taxable_khr, round(sum(sign * i.vat * i.khr_per_usd)) AS vat_khr
      FROM sales_entry e JOIN invoice i USING (invoice_id) WHERE ${IN_RANGE} GROUP BY 1, 2, 3 ORDER BY 1, 2 DESC, 3`,
    columns: [c('period', 'Tax period'), c('entry', 'Entry'), c('vat_rate', 'VAT rate', 'pct'), c('documents', 'Documents', 'num'), c('taxable', 'Taxable value (USD)', 'usd'), c('vat', 'Output VAT (USD)', 'usd'), c('taxable_khr', 'Taxable value (KHR)', 'khr'), c('vat_khr', 'Output VAT (KHR)', 'khr')],
  },
  'vat-invoices': {
    title: 'VAT Sales Journal',
    sql: `SELECT to_char(e.entry_at, 'YYYY-MM-DD') AS day, i.invoice_no, CASE WHEN sign = 1 THEN 'Sale' ELSE 'Credit note' END AS entry, coalesce(k.customer_name, 'General customer') AS customer,
        sign * (i.total - i.vat) AS taxable, sign * i.vat AS vat, sign * i.total AS total, i.khr_per_usd, round(sign * i.vat * i.khr_per_usd) AS vat_khr
      FROM sales_entry e JOIN invoice i USING (invoice_id) JOIN orders o ON o.order_id = i.order_id LEFT JOIN customer k USING (customer_id) WHERE ${IN_RANGE} ORDER BY e.entry_at, i.invoice_id`,
    columns: [c('day', 'Date'), c('invoice_no', 'Invoice'), c('entry', 'Type'), c('customer', 'Customer'), c('taxable', 'Taxable (USD)', 'usd'), c('vat', 'VAT (USD)', 'usd'), c('total', 'Total (USD)', 'usd'), c('khr_per_usd', 'Rate', 'num'), c('vat_khr', 'VAT (KHR)', 'khr')],
  },
  eod: {
    title: 'End of Day Report',
    sql: `WITH s AS (SELECT e.sign, i.* FROM sales_entry e JOIN invoice i USING (invoice_id) WHERE ${IN_RANGE}),
        p AS (SELECT * FROM payment WHERE status IN ('Successful','Refunded') AND created_at >= $1::date AND created_at < $2::date + 1),
        h AS (SELECT * FROM cash_shift WHERE closed_at >= $1::date AND closed_at < $2::date + 1)
      SELECT section, line, amount FROM (
        SELECT 1 AS n, 'Sales' AS section, 'Gross food sales' AS line, coalesce(sum(subtotal) FILTER (WHERE sign = 1), 0) AS amount FROM s
        UNION ALL SELECT 2, 'Sales', 'Discounts', coalesce(-sum(discount) FILTER (WHERE sign = 1), 0) FROM s
        UNION ALL SELECT 3, 'Sales', 'Service charge', coalesce(sum(service_charge) FILTER (WHERE sign = 1), 0) FROM s
        UNION ALL SELECT 4, 'Sales', 'Room and delivery charges', coalesce(sum(room_charge + delivery_fee) FILTER (WHERE sign = 1), 0) FROM s
        UNION ALL SELECT 5, 'Sales', 'VAT', coalesce(sum(vat) FILTER (WHERE sign = 1), 0) FROM s
        UNION ALL SELECT 6, 'Sales', 'Refunds', coalesce(-sum(total) FILTER (WHERE sign = -1), 0) FROM s
        UNION ALL SELECT 7, 'Sales', 'Net total', coalesce(sum(sign * total), 0) FROM s
        UNION ALL SELECT 10, 'Payments', method_name, sum(amount_usd) FROM p GROUP BY method_name
        UNION ALL SELECT 20, 'Payments', 'Tips', coalesce(sum(tip_usd), 0) FROM p
        UNION ALL SELECT 30, 'Cash drawer', 'Closed shifts: difference in USD', coalesce(sum(counted_usd - expected_usd), 0) FROM h) q ORDER BY n, line`,
    columns: [c('section', 'Section'), c('line', 'Line'), c('amount', 'Amount', 'usd')],
  },
};

export const runReport = (db: Db, r: Report, from: string, to: string): Promise<Row[]> => rows(db, r.sql, [from, to]);

export async function eodText(db: Db, day: string): Promise<string> {
  const data = await runReport(db, REPORTS.eod!, day, day);
  return `End of Day Report ${day}\n` + data.map((r) => `${r.line}: $${Number(r.amount).toFixed(2)}`).join('\n');
}

export async function dashboard(db: Db) {
  const revenue = (offset: string) => `coalesce(sum(e.sign * i.total) FILTER (WHERE e.entry_at >= current_date - interval '${offset}' AND e.entry_at < now() - interval '${offset}'), 0)`;
  const [today, daily, hourly, top, slow, payments, types, tables, low, peak] = await Promise.all([
    one(db, `SELECT ${revenue('0 days')} AS today, ${revenue('1 day')} AS yesterday, ${revenue('7 days')} AS last_week, ${revenue('1 month')} AS last_month,
        (SELECT count(*)::int FROM orders WHERE order_date >= current_date AND order_status <> 'Cancelled') AS orders,
        (SELECT coalesce(sum(guest_count), 0)::int FROM orders WHERE order_date >= current_date AND order_status <> 'Cancelled') AS guests,
        (SELECT round(count(*)::numeric / nullif((SELECT count(*) FROM dining_table WHERE table_status <> 'Out of Service'), 0), 2) FROM orders WHERE order_type = 'Dine-in' AND order_status = 'Paid' AND closed_at >= current_date) AS turnover
      FROM sales_entry e JOIN invoice i USING (invoice_id) WHERE e.entry_at > current_date - interval '32 days'`),
    rows(db, `SELECT to_char(d, 'YYYY-MM-DD') AS day, coalesce(sum(e.sign * i.total), 0) AS total FROM generate_series(current_date - 13, current_date, '1 day') d
      LEFT JOIN sales_entry e ON e.entry_at >= d AND e.entry_at < d + interval '1 day' LEFT JOIN invoice i USING (invoice_id) GROUP BY d ORDER BY d`),
    rows(db, `SELECT h AS hour, count(o.order_id)::int AS orders FROM generate_series(6, 22) h LEFT JOIN orders o ON extract(hour FROM o.order_date) = h AND o.order_date >= current_date AND o.order_status <> 'Cancelled' GROUP BY h ORDER BY h`),
    rows(db, `SELECT m.item_name, sum(d.qty)::int AS qty FROM order_detail d JOIN orders o USING (order_id) JOIN menu_item m USING (menu_item_id) WHERE d.status <> 'Cancelled' AND o.order_date > now() - interval '7 days' GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 7`),
    rows(db, `SELECT m.item_name, coalesce(sum(d.qty) FILTER (WHERE o.order_date > now() - interval '7 days'), 0)::int AS qty FROM menu_item m LEFT JOIN order_detail d ON d.menu_item_id = m.menu_item_id AND d.status <> 'Cancelled' LEFT JOIN orders o USING (order_id)
      WHERE m.status = 'Available' GROUP BY m.menu_item_id ORDER BY 2, 1 LIMIT 5`),
    rows(db, `SELECT CASE WHEN m.is_cash THEN 'Cash' WHEN m.shows_khqr THEN 'KHQR and mobile' ELSE 'Card and other' END AS name, sum(p.amount_usd) AS total FROM payment p JOIN payment_method m USING (method_name)
      WHERE p.status IN ('Successful','Refunded') AND p.created_at > now() - interval '7 days' GROUP BY 1 ORDER BY 2 DESC`),
    rows(db, `SELECT order_type AS name, count(*)::int AS total FROM orders WHERE order_status <> 'Cancelled' AND order_date > now() - interval '7 days' GROUP BY 1 ORDER BY 2 DESC`),
    rows(db, `SELECT table_status AS status, count(*)::int AS n FROM dining_table GROUP BY 1`),
    rows(db, `SELECT ingredient_name, on_hand, unit, min_level, next_expiry FROM ingredient_stock WHERE on_hand <= min_level OR next_expiry <= current_date + (SELECT value::int FROM app_setting WHERE key = 'expiry_alert_days') ORDER BY on_hand / nullif(min_level, 0) NULLS LAST LIMIT 8`),
    one(db, `SELECT extract(hour FROM order_date)::int AS hour FROM orders WHERE order_date > now() - interval '30 days' AND order_status <> 'Cancelled' GROUP BY 1 ORDER BY count(*) DESC LIMIT 1`),
  ]);
  return { ...today, daily, hourly, top, slow, payments, types, tables, low, peakHour: peak?.hour ?? null };
}
