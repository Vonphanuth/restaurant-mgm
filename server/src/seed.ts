import crypto from 'node:crypto';
import { hashSecret } from './auth.js';
import { settle, shiftTotals } from './billing.js';
import { one, tx, type Db, type Row } from './db.js';
import { computeBill, round2 } from './money.js';
import { nextNo } from './orders.js';
import { receiveBatch, refreshAll } from './stock.js';

const SETTINGS: [string, string, string][] = [
  ['restaurant_name', 'Restaurant MGM', 'Name on receipts and guest pages'],
  ['merchant_city', 'Phnom Penh', 'City in the KHQR code'],
  ['bakong_account_id', '', 'Bakong account that receives KHQR payments, for example name@bank. Empty = demo code'],
  ['vat_enabled', 'true', 'Charge VAT (only for VAT-registered restaurants)'],
  ['vat_rate', '10', 'VAT %'],
  ['service_rate', '10', 'Service charge % for dine-in'],
  ['large_discount_pct', '10', 'Manual discounts above this % need manager approval'],
  ['qr_order_approval', 'true', 'Staff must approve QR menu orders before the kitchen sees them'],
  ['reservation_hold_minutes', '15', 'Minutes to hold a table before No-show'],
  ['reservation_duration_minutes', '120', 'Length of a reservation in minutes'],
  ['session_idle_minutes', '30', 'Sign out after this many idle minutes'],
  ['points_per_usd', '1', 'Loyalty points earned per USD paid'],
  ['point_value_usd', '0.02', 'Value of one point when redeemed, in USD'],
  ['delivery_fee', '1.50', 'Delivery fee for website orders, in USD'],
  ['expiry_alert_days', '3', 'Days before expiry to warn'],
  ['overtime_multiplier', '1.5', 'Overtime pay multiplier'],
  ['late_grace_minutes', '10', 'Late arrivals up to this many minutes are not deducted'],
  ['nssf_employee_pct', '2', 'NSSF employee pension contribution %. Confirm the current rate with NSSF'],
  ['nssf_employer_pct', '5.4', 'NSSF employer contribution % (0.8 risk + 2.6 health + 2 pension). Confirm the current rate'],
  ['nssf_min_wage_khr', '400000', 'Lowest monthly wage used for NSSF, in KHR'],
  ['nssf_max_wage_khr', '1200000', 'Highest monthly wage used for NSSF, in KHR'],
];

const PERMISSIONS: [string, string, string, string][] = [
  // code, module, description, roles besides Admin (M C W K)
  ['menu.view', 'Menu', 'View menu, recipes and food cost', 'M'],
  ['menu.edit', 'Menu', 'Add and edit menu items, prices and recipes', 'M'],
  ['tables.view', 'Tables', 'View the floor', 'MCW'],
  ['tables.operate', 'Tables', 'Change status, merge, split and transfer', 'MCW'],
  ['tables.edit', 'Tables', 'Add and edit tables and zones', 'M'],
  ['orders.view', 'Orders', 'View orders', 'MCW'],
  ['orders.add', 'Orders', 'Create orders and add items', 'MCW'],
  ['orders.edit', 'Orders', 'Edit, serve, approve guest items, remove with PIN', 'MCW'],
  ['kds.view', 'Kitchen', 'View the kitchen display', 'MKW'],
  ['kds.update', 'Kitchen', 'Start items and mark them ready', 'MK'],
  ['reservations.view', 'Reservations', 'View reservations', 'MCW'],
  ['reservations.edit', 'Reservations', 'Create, confirm, seat and cancel', 'MCW'],
  ['customers.view', 'Customers', 'View customers and history', 'MC'],
  ['customers.edit', 'Customers', 'Add and edit customers', 'MC'],
  ['billing.view', 'Billing', 'View bills and receipts', 'MC'],
  ['billing.add', 'Billing', 'Issue bills, take payments, run a cashier shift', 'MC'],
  ['approvals.grant', 'Approvals', 'Approve voids, refunds and large discounts by PIN', 'M'],
  ['inventory.view', 'Inventory', 'View stock, suppliers and purchases', 'M'],
  ['inventory.edit', 'Inventory', 'Adjust, count, purchase and receive stock', 'M'],
  ['staff.view', 'Staff', 'View staff, attendance and leave', 'M'],
  ['staff.edit', 'Staff', 'Edit staff, schedules and leave decisions', 'M'],
  ['payroll.view', 'Staff', 'View salaries and payslips', 'M'],
  ['payroll.edit', 'Staff', 'Run payroll and change salaries', ''],
  ['promotions.view', 'Promotions', 'View promotions', 'MC'],
  ['promotions.edit', 'Promotions', 'Add and edit promotions', 'M'],
  ['delivery.view', 'Delivery', 'View deliveries', 'MCW'],
  ['delivery.update', 'Delivery', 'Assign riders and update status', 'MCW'],
  ['reports.view', 'Reports', 'View the dashboard and reports', 'M'],
  ['reports.export', 'Reports', 'Export CSV and PDF', 'M'],
  ['users.view', 'Security', 'View user accounts and permissions', ''],
  ['users.edit', 'Security', 'Manage accounts and permissions', ''],
  ['audit.view', 'Security', 'View audit log and login history', 'M'],
  ['settings.view', 'Settings', 'View settings', 'M'],
  ['settings.edit', 'Settings', 'Change settings and the exchange rate', ''],
];
const ROLES: [string, string, string][] = [
  ['Admin', 'Owner: full access', '*'], ['Manager', 'Runs daily operations and approves sensitive actions', 'M'], ['Cashier', 'Bills, payments and cash drawer', 'C'],
  ['Waiter', 'Tables, orders and service', 'W'], ['Chef', 'Kitchen display', 'K'], ['Customer', 'Online customer account', '-'],
];

/** Reference data every installation needs. Never overwrites values an administrator changed. */
async function seedBase(db: Db) {
  for (const s of SETTINGS) await db.query('INSERT INTO app_setting VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', s);
  await db.query('INSERT INTO fx_rate SELECT current_date, 4100 WHERE NOT EXISTS (SELECT 1 FROM fx_rate)');
  await db.query(`INSERT INTO branch (name, address, phone, vat_tin) SELECT 'Main Branch', 'Phnom Penh, Cambodia', '023 000 000', 'K000-000000000 (sample)' WHERE NOT EXISTS (SELECT 1 FROM branch)`);
  for (const p of PERMISSIONS) await db.query('INSERT INTO permission VALUES ($1,$2,$3) ON CONFLICT (permission_code) DO UPDATE SET module = $2, description = $3', p.slice(0, 3));
  for (const [name, description, letter] of ROLES) {
    const isNew = (await db.query('INSERT INTO role VALUES ($1,$2) ON CONFLICT DO NOTHING', [name, description])).rowCount;
    if (!isNew && name !== 'Admin') continue;
    for (const [code, , , roles] of PERMISSIONS)
      if (letter === '*' || roles.includes(letter)) await db.query('INSERT INTO role_permission VALUES ($1,$2) ON CONFLICT DO NOTHING', [name, code]);
  }
}

type StaffSeed = [string, string, string, number, string, string | null, string | null, string | null, string[]];
const STAFF: StaffSeed[] = [
  // name, gender, phone, salary, positions, username, password, pin, roles
  ['Vanna', 'Male', '012 111 001', 230, 'Waiter', 'waiter', 'Waiter@2026', '1470', ['Waiter']],
  ['Lina', 'Female', '012 111 002', 230, 'Waiter', 'waiter2', 'Waiter@2026', '1590', ['Waiter']],
  ['Sophea Chan', 'Female', '012 111 003', 900, 'Admin', 'admin', 'Admin@2026', '900100', ['Admin']],
  ['Bopha Keo', 'Female', '012 111 004', 550, 'Manager', 'manager', 'Manager@2026', '2580', ['Manager']],
  ['Ratha Lim', 'Male', '012 111 005', 280, 'Cashier', 'cashier', 'Cashier@2026', '3690', ['Cashier']],
  ['Vuthy Sam', 'Male', '012 111 006', 450, 'Chef', 'chef', 'Chef@2026', '4560', ['Chef']],
  ['Piseth Noun', 'Male', '012 111 007', 250, 'Bartender', 'bar', 'Chef@2026', '7410', ['Chef']],
  ['Maly Touch', 'Female', '012 111 008', 210, 'Cleaner', null, null, null, []],
  ['Kosal Heng', 'Male', '012 111 009', 220, 'Delivery', null, null, null, []],
  ['Chenda Ros', 'Female', '012 111 010', 215, 'Kitchen Helper', null, null, null, []],
];
const INGREDIENTS: [string, string, number, number, number, number][] = [
  // name, unit, minimum, opening quantity, unit cost, shelf life in days
  ['Jasmine Rice', 'kg', 20, 120, 0.9, 240], ['Beef', 'kg', 5, 32, 9.5, 6], ['Pork', 'kg', 5, 26, 5.5, 6], ['Chicken', 'kg', 5, 30, 4.2, 6],
  ['Catfish Fillet', 'kg', 4, 18, 5.8, 5], ['Prawns', 'kg', 3, 12, 11, 4], ['Eggs', 'piece', 60, 360, 0.12, 21], ['Rice Noodles', 'kg', 5, 30, 1.4, 30],
  ['Mixed Vegetables', 'kg', 6, 35, 1.2, 7], ['Green Papaya', 'kg', 3, 16, 0.8, 8], ['Coconut Milk', 'liter', 4, 25, 2.2, 45], ['Kroeung Curry Paste', 'kg', 1, 7, 6, 30],
  ['Fish Sauce', 'liter', 2, 14, 1.8, 365], ['Kampot Pepper', 'kg', 0.3, 2, 22, 365], ['Cooking Oil', 'liter', 5, 38, 1.7, 200], ['Coffee Beans', 'kg', 2, 14, 11, 120],
  ['Condensed Milk', 'can', 10, 70, 1.1, 300], ['Sugar', 'kg', 3, 22, 0.9, 365], ['Oranges', 'kg', 5, 34, 1.5, 14], ['Limes', 'kg', 2, 11, 1.6, 14],
  ['Mango', 'kg', 4, 20, 1.3, 7], ['Sticky Rice', 'kg', 3, 20, 1.3, 240], ['Pumpkin', 'kg', 3, 15, 0.7, 20], ['Draft Beer', 'liter', 20, 120, 1.6, 60],
  ['Coca-Cola', 'can', 24, 240, 0.38, 270], ['Drinking Water', 'bottle', 24, 300, 0.15, 365], ['Ice', 'kg', 15, 150, 0.1, 3], ['Coconut', 'piece', 10, 60, 0.6, 14],
];
type MenuSeed = [string, string, string, number, string, number, [string, number][], string?];
const MENU: MenuSeed[] = [
  ['Fried Rice', 'Main Course', 'Hot', 4, 'Wok-fried jasmine rice with egg, vegetables and your choice of size', 10, [['Jasmine Rice', 0.2], ['Eggs', 1], ['Mixed Vegetables', 0.08], ['Pork', 0.06], ['Cooking Oil', 0.02]], 'rice'],
  ['Iced Coffee', 'Coffee', 'Bar', 2, 'Strong Cambodian coffee over ice with condensed milk', 4, [['Coffee Beans', 0.02], ['Condensed Milk', 0.12], ['Ice', 0.2]], 'coffee'],
  ['Beef Noodle', 'Main Course', 'Hot', 5, 'Rice noodle soup with sliced beef and fresh herbs', 12, [['Rice Noodles', 0.15], ['Beef', 0.1], ['Mixed Vegetables', 0.06], ['Fish Sauce', 0.01]], 'spicy'],
  ['Orange Juice', 'Beverage', 'Bar', 2.5, 'Freshly squeezed oranges, no added sugar', 4, [['Oranges', 0.4], ['Ice', 0.15]]],
  ['Fish Amok', 'Main Course', 'Hot', 6.5, 'Steamed catfish in coconut curry with kroeung, served in banana leaf', 20, [['Catfish Fillet', 0.18], ['Coconut Milk', 0.12], ['Kroeung Curry Paste', 0.03], ['Jasmine Rice', 0.15], ['Eggs', 1]], 'spicy'],
  ['Beef Lok Lak', 'Main Course', 'Hot', 6, 'Stir-fried beef cubes with Kampot pepper and lime sauce, rice and fried egg', 15, [['Beef', 0.18], ['Kampot Pepper', 0.003], ['Limes', 0.04], ['Jasmine Rice', 0.15], ['Eggs', 1], ['Mixed Vegetables', 0.05]], 'spicy'],
  ['Chicken Curry', 'Main Course', 'Hot', 5.5, 'Mild red curry with sweet potato, served with rice', 18, [['Chicken', 0.2], ['Coconut Milk', 0.12], ['Kroeung Curry Paste', 0.03], ['Jasmine Rice', 0.15]], 'spicy'],
  ['Grilled Pork with Rice', 'Main Course', 'Grill', 3.5, 'Bai sach chrouk: marinated pork, rice and pickles', 12, [['Pork', 0.15], ['Jasmine Rice', 0.2], ['Mixed Vegetables', 0.04]], 'rice'],
  ['Kampot Pepper Prawns', 'Main Course', 'Grill', 9.5, 'Grilled prawns with green Kampot pepper sauce', 18, [['Prawns', 0.22], ['Kampot Pepper', 0.005], ['Limes', 0.04]], 'spicy'],
  ['Green Papaya Salad', 'Appetizer', 'Cold', 3.5, 'Shredded papaya with lime, peanuts and herbs', 8, [['Green Papaya', 0.2], ['Limes', 0.04], ['Fish Sauce', 0.02]], 'spicy'],
  ['Fresh Spring Rolls', 'Appetizer', 'Cold', 3, 'Rice paper rolls with prawns, vegetables and dipping sauce', 8, [['Prawns', 0.06], ['Mixed Vegetables', 0.1], ['Rice Noodles', 0.04]]],
  ['Beef Skewers', 'Appetizer', 'Grill', 4, 'Four lemongrass beef skewers', 12, [['Beef', 0.14], ['Kroeung Curry Paste', 0.015]]],
  ['Samlor Korko', 'Soup', 'Hot', 4.5, 'Traditional vegetable soup with catfish and toasted rice', 18, [['Catfish Fillet', 0.12], ['Mixed Vegetables', 0.2], ['Pumpkin', 0.08], ['Kroeung Curry Paste', 0.02]]],
  ['Sour Fish Soup', 'Soup', 'Hot', 5, 'Samlor machu with catfish, tomato and tamarind', 16, [['Catfish Fillet', 0.16], ['Mixed Vegetables', 0.12], ['Limes', 0.03]]],
  ['Mango Sticky Rice', 'Dessert', 'Cold', 3, 'Ripe mango with coconut sticky rice', 6, [['Mango', 0.2], ['Sticky Rice', 0.12], ['Coconut Milk', 0.05]]],
  ['Pumpkin Custard', 'Dessert', 'Cold', 2.75, 'Steamed pumpkin filled with coconut custard', 5, [['Pumpkin', 0.2], ['Eggs', 1], ['Coconut Milk', 0.05], ['Sugar', 0.03]]],
  ['Iced Latte', 'Coffee', 'Bar', 2.75, 'Espresso with milk over ice', 5, [['Coffee Beans', 0.02], ['Condensed Milk', 0.15], ['Ice', 0.2]], 'coffee'],
  ['Hot Coffee', 'Coffee', 'Bar', 1.75, 'Freshly brewed black coffee', 4, [['Coffee Beans', 0.018]], 'coffee'],
  ['Fresh Coconut', 'Beverage', 'Bar', 1.5, 'Chilled young coconut', 2, [['Coconut', 1]]],
  ['Lime Soda', 'Beverage', 'Bar', 1.75, 'Fresh lime, sugar and soda', 4, [['Limes', 0.06], ['Sugar', 0.02], ['Ice', 0.15]]],
  ['Coca-Cola', 'Beverage', 'Bar', 1.25, 'Served cold, 330 ml can', 1, [['Coca-Cola', 1]]],
  ['Draft Beer', 'Beverage', 'Bar', 1.5, 'Local lager, 330 ml glass', 2, [['Draft Beer', 0.33]]],
  ['Drinking Water', 'Beverage', 'Bar', 0.75, '500 ml bottle', 1, [['Drinking Water', 1]]],
  ['Khmer Lunch Set', 'Combo/Set', 'Hot', 7.5, 'Beef Lok Lak, small papaya salad and iced coffee', 18, [['Beef', 0.16], ['Jasmine Rice', 0.15], ['Eggs', 1], ['Green Papaya', 0.1], ['Coffee Beans', 0.02], ['Condensed Milk', 0.1]]],
];
const OPTION_SETS: Record<string, [string, string, number, boolean][]> = {
  rice: [['Size', 'Regular', 0, false], ['Size', 'Large', 1, false], ['Add-on', 'Extra egg', 0.5, true], ['Add-on', 'Extra meat', 1.5, true]],
  spicy: [['Spicy level', 'Not spicy', 0, false], ['Spicy level', 'Mild', 0, false], ['Spicy level', 'Very spicy', 0, false], ['Add-on', 'Extra rice', 0.5, true]],
  coffee: [['Size', 'Regular', 0, false], ['Size', 'Large', 0.75, false], ['Sugar', 'Normal sugar', 0, false], ['Sugar', 'Less sugar', 0, false], ['Sugar', 'No sugar', 0, false]],
};
const TABLES: [string, [string, number, string, number, number][]][] = [
  ['Ground Floor', [['T01', 4, 'Standard', 0, 0], ['T02', 2, 'Standard', 0, 0], ['T03', 4, 'Standard', 0, 0], ['T04', 4, 'Booth', 0, 0], ['T05', 6, 'Booth', 0, 0], ['T06', 2, 'Standard', 0, 0]]],
  ['Upper Floor', [['T07', 4, 'Standard', 0, 0], ['T08', 6, 'Standard', 0, 0], ['T09', 10, 'Round Table', 0, 0], ['T10', 10, 'Round Table', 0, 0]]],
  ['Garden', [['G01', 4, 'Standard', 0, 0], ['G02', 4, 'Standard', 0, 0], ['G03', 6, 'Standard', 0, 0]]],
  ['VIP Rooms', [['VIP1', 10, 'Private Room', 50, 10], ['VIP2', 12, 'Private Room', 80, 15]]],
];

/** Small deterministic generator so every demo database looks the same. */
function random(seedValue: number) {
  let s = seedValue;
  return () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
}

/** Sample restaurant with 30 days of history. Runs once: afterwards it leaves your data alone. */
async function seedDemo(db: Db) {
  if (await one(db, `SELECT 1 FROM staff LIMIT 1`)) return console.log('Demo data already present, nothing to do');
  const branch = (await one(db, 'SELECT min(branch_id) AS id FROM branch'))!.id;

  const staffIds: number[] = [];
  const userIds: Record<string, number> = {};
  for (const [i, [name, gender, phone, salary, position, username, password, pin, roles]] of STAFF.entries()) {
    const s = await one(db, `INSERT INTO staff (staff_code, staff_name, gender, phone, hire_date, base_salary, nssf_enrolled, branch_id) VALUES ($1,$2,$3,$4,current_date - 400,$5,true,$6) RETURNING staff_id`,
      [`ST${String(i + 1).padStart(2, '0')}`, name, gender, phone, salary, branch]);
    staffIds.push(s!.staff_id);
    await db.query('INSERT INTO staff_position VALUES ($1,$2)', [s!.staff_id, position]);
    if (!username) continue;
    const u = await one(db, 'INSERT INTO user_account (username, password_hash, pin_hash, staff_id) VALUES ($1,$2,$3,$4) RETURNING user_id', [username, await hashSecret(password!), await hashSecret(pin!), s!.staff_id]);
    userIds[username] = u!.user_id;
    for (const r of roles) await db.query('INSERT INTO user_role VALUES ($1,$2)', [u!.user_id, r]);
  }

  const customers: number[] = [];
  for (const [name, phone] of [['Dara', '012345678'], ['Sopheak', '098765432'], ['Sreyneang Pov', '077100200'], ['James Carter', '0961002003'], ['Vichet Oum', '089300400']]) {
    const c = await one(db, `INSERT INTO customer (customer_code, customer_name, phone, created_at) VALUES ($1,$2,$3, now() - interval '60 days') RETURNING customer_id`, [await nextNo(db, 'customer_code_seq', 'C', 3), name, phone]);
    customers.push(c!.customer_id);
  }
  const cu = await one(db, 'INSERT INTO user_account (username, password_hash, customer_id) VALUES ($1,$2,$3) RETURNING user_id', ['012345678', await hashSecret('Customer@2026'), customers[0]]);
  await db.query(`INSERT INTO user_role VALUES ($1,'Customer')`, [cu!.user_id]);

  for (const [zone, tables] of TABLES) {
    const z = await one(db, 'INSERT INTO zone (branch_id, zone_name) VALUES ($1,$2) RETURNING zone_id', [branch, zone]);
    for (const [no, capacity, type, min, room] of tables)
      await db.query('INSERT INTO dining_table (table_no, zone_id, capacity, table_type, min_spend, room_charge, qr_token) VALUES ($1,$2,$3,$4,$5,$6,$7)', [no, z!.zone_id, capacity, type, min, room, crypto.randomBytes(16).toString('hex')]);
  }

  const ingredientIds = new Map<string, number>();
  for (const [name, unit, min] of INGREDIENTS) ingredientIds.set(name, (await one(db, 'INSERT INTO ingredient (ingredient_name, unit, min_level) VALUES ($1,$2,$3) RETURNING ingredient_id', [name, unit, min]))!.ingredient_id);
  const categoryIds = new Map<string, number>();
  for (const [i, name] of ['Appetizer', 'Main Course', 'Soup', 'Dessert', 'Beverage', 'Coffee', 'Combo/Set'].entries())
    categoryIds.set(name, (await one(db, 'INSERT INTO menu_category (category_name, sort_order) VALUES ($1,$2) RETURNING category_id', [name, i + 1]))!.category_id);
  const items: { id: number; price: number; recipe: [string, number][] }[] = [];
  for (const [i, [name, category, station, price, description, prep, recipe, options]] of MENU.entries()) {
    const m = await one(db, 'INSERT INTO menu_item (item_code, item_name, category_id, station_name, unit_price, description, prep_minutes) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING menu_item_id',
      [`M${String(i + 1).padStart(3, '0')}`, name, categoryIds.get(category), station, price, description, prep]);
    for (const [ing, qty] of recipe) await db.query('INSERT INTO recipe VALUES ($1,$2,$3)', [m!.menu_item_id, ingredientIds.get(ing), qty]);
    for (const [group, option, delta, multi] of options ? OPTION_SETS[options]! : [])
      await db.query('INSERT INTO menu_option (menu_item_id, group_name, option_name, price_delta, is_multi) VALUES ($1,$2,$3,$4,$5)', [m!.menu_item_id, group, option, delta, multi]);
    items.push({ id: m!.menu_item_id, price, recipe });
  }
  // One seasonal dish, on sale only around Khmer New Year.
  const year = Number((await one(db, 'SELECT extract(year FROM current_date + 200)::int AS y'))!.y);
  await db.query(`INSERT INTO menu_item (item_code, item_name, category_id, station_name, unit_price, description, prep_minutes, status, season_start, season_end) VALUES ('M025','Khmer New Year Sweet Set',$1,'Cold',4.5,'Festive selection of traditional sweets',5,'Seasonal',$2,$3)`,
    [categoryIds.get('Dessert'), `${year}-04-10`, `${year}-04-20`]);

  const promo = (sql: string, params: unknown[] = []) => one(db, `INSERT INTO promotion (promotion_name, promo_type, value, coupon_code, min_spend, start_date, end_date, start_time, end_time, category_id, menu_item_id, method_name) VALUES (${sql}) RETURNING promotion_id`, params);
  await promo(`'Coffee Happy Hour 20%','Happy Hour',20,NULL,0,current_date,current_date + 365,'14:00','17:00',$1,NULL,NULL`, [categoryIds.get('Coffee')]);
  await promo(`'Drinks Happy Hour 20%','Happy Hour',20,NULL,0,current_date,current_date + 365,'14:00','17:00',$1,NULL,NULL`, [categoryIds.get('Beverage')]);
  await promo(`'Welcome coupon 10%','Percentage',10,'WELCOME10',15,current_date,current_date + 365,'00:00','23:59:59',NULL,NULL,NULL`);
  await promo(`'ABA Pay 5% off','Percentage',5,NULL,10,current_date,current_date + 365,'00:00','23:59:59',NULL,NULL,'ABA Pay'`);
  const bogo = await promo(`'Weekend: buy 1 get 1 Mango Sticky Rice','Buy 1 Get 1',0,NULL,0,current_date,current_date + 365,'00:00','23:59:59',NULL,$1,NULL`, [items[14]!.id]);
  for (const d of [0, 6]) await db.query('INSERT INTO promotion_day VALUES ($1,$2)', [bogo!.promotion_id, d]);

  const suppliers: number[] = [];
  for (const [name, phone, supplies] of [['Central Market Fresh Foods', '012 700 100', 'Meat, fish, vegetables, fruit'], ['Mekong Beverage Distribution', '023 700 200', 'Beer, soft drinks, water, ice'], ['Angkor Dry Goods', '012 700 300', 'Rice, noodles, oil, sauces, coffee']])
    suppliers.push((await one(db, 'INSERT INTO supplier (supplier_name, phone, supplies) VALUES ($1,$2,$3) RETURNING supplier_id', [name, phone, supplies]))!.supplier_id);

  // ---------- History ----------
  const rnd = random(2026);
  const pick = <T>(list: T[]) => list[Math.floor(rnd() * list.length)]!;
  const historyBatch = new Map<string, { id: number; used: number }>();
  for (const [name, , , , unitCost] of INGREDIENTS)
    historyBatch.set(name, { id: (await one(db, `INSERT INTO stock_batch (ingredient_id, qty_remaining, unit_cost, received_at) VALUES ($1, 0, $2, now() - interval '45 days') RETURNING batch_id`, [ingredientIds.get(name), unitCost]))!.batch_id, used: 0 });

  async function pastSale(at: string, o: { shift: number; type: string; table: string | null; customer: number | null; waiter: number; guests: number; lines: [number, number][]; method: string; tip: number }) {
    const order = (await one(db, `INSERT INTO orders (order_no, order_date, order_type, source, customer_id, table_no, staff_id, guest_count, order_status, tracking_code, closed_at)
      VALUES ($1,$2,$3,'POS',$4,$5,$6,$7,'Paid',$8,$2::timestamptz + interval '55 minutes') RETURNING order_id`, [await nextNo(db, 'order_no_seq', 'ORD', 5), at, o.type, o.customer, o.table, o.waiter, o.guests, crypto.randomBytes(9).toString('base64url')])) as Row;
    if (o.type === 'Delivery') await db.query(`INSERT INTO delivery VALUES ($1,'Vichet Oum','089300400','Street 310, Phnom Penh',1.5,$2,'Delivered',false)`, [order.order_id, staffIds[8]]);
    const lineIds: [number, number, number][] = [];
    for (const [index, qty] of o.lines) {
      const it = items[index]!;
      const d = await one(db, `INSERT INTO order_detail (order_id, menu_item_id, qty, list_price, unit_price, batch_no, status, added_at, sent_at, started_at, ready_at, served_at)
        VALUES ($1,$2,$3,$4,$4,1,'Served',$5,$5,$5::timestamptz + interval '3 minutes',$5::timestamptz + interval '14 minutes',$5::timestamptz + interval '16 minutes') RETURNING order_detail_id`, [order.order_id, it.id, qty, it.price, at]);
      lineIds.push([d!.order_detail_id, qty, round2(qty * it.price)]);
      for (const [ing, q] of it.recipe) {
        const b = historyBatch.get(ing)!;
        b.used += q * qty;
        await db.query(`INSERT INTO stock_movement (batch_id, order_detail_id, movement_type, qty, created_at) VALUES ($1,$2,'Sale',$3,$4)`, [b.id, d!.order_detail_id, -q * qty, at]);
      }
    }
    const subtotal = round2(lineIds.reduce((s, l) => s + l[2], 0));
    const fee = o.type === 'Delivery' ? 1.5 : 0;
    const serviceRate = o.type === 'Dine-in' ? 10 : 0;
    const b = computeBill({ subtotal, discount: 0, roomCharge: 0, deliveryFee: fee, serviceRate, vatRate: 10 });
    const inv = await one(db, `INSERT INTO invoice (invoice_no, order_id, subtotal, service_charge, delivery_fee, vat_rate, service_rate, vat, total, khr_per_usd, created_by, created_at) VALUES ($1,$2,$3,$4,$5,10,$6,$7,$8,4100,$9,$10::timestamptz + interval '50 minutes') RETURNING invoice_id`,
      [await nextNo(db, 'invoice_no_seq', 'INV', 6), order.order_id, subtotal, b.service, fee, serviceRate, b.vat, b.total, userIds.cashier, at]);
    for (const [id, qty, amount] of lineIds) await db.query('INSERT INTO invoice_line VALUES ($1,$2,$3,$4)', [inv!.invoice_id, id, qty, amount]);
    await db.query(`INSERT INTO payment (invoice_id, shift_id, method_name, currency, tendered, amount_usd, tip_usd, transaction_ref, status, created_by, created_at) VALUES ($1,$2,$3,'USD',$4,$5,$6,$7,'Successful',$8,$9::timestamptz + interval '55 minutes')`,
      [inv!.invoice_id, o.shift, o.method, round2(b.total + o.tip), b.total, o.tip, o.method === 'Cash' ? null : `DEMO${inv!.invoice_id}`, userIds.cashier, at]);
    await settle(db, inv!.invoice_id);
    await db.query(`UPDATE invoice SET paid_at = $2::timestamptz + interval '55 minutes' WHERE invoice_id = $1`, [inv!.invoice_id, at]);
    await db.query(`UPDATE orders SET closed_at = $2::timestamptz + interval '55 minutes' WHERE order_id = $1`, [order.order_id, at]);
  }
  const days: string[] = [];
  // The two sample orders from the normalization document, when that date is in the past.
  if ((await one(db, `SELECT date '2026-11-20' < current_date - 30 AS ok`))!.ok) days.push('2026-11-20');
  for (let i = 30; i >= 1; i--) days.push((await one(db, 'SELECT current_date - $1::int AS d', [i]))!.d);
  const hours = [7, 8, 8, 11, 11, 12, 12, 12, 13, 15, 17, 18, 18, 19, 19, 19, 20, 20];
  const methods = ['Cash', 'Cash', 'Cash', 'KHQR (Bakong)', 'ABA Pay', 'ABA Pay', 'ACLEDA Mobile', 'Wing', 'Credit/Debit Card'];
  const tableNos = ['T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'T07', 'T08', 'G01', 'G02', 'G03'];
  for (const day of days) {
    const shift = (await one(db, `INSERT INTO cash_shift (user_id, opened_at, opening_usd, opening_khr) VALUES ($1, $2::date + time '06:30', 100, 200000) RETURNING shift_id`, [userIds.cashier, day]))!.shift_id;
    if (day === '2026-11-20') {
      const base = { shift, type: 'Dine-in', guests: 2, tip: 0 };
      await pastSale(`${day} 12:00:00+07`, { ...base, table: 'T01', customer: customers[0]!, waiter: staffIds[0]!, lines: [[0, 2], [1, 1]], method: 'Cash' });
      await pastSale(`${day} 12:30:00+07`, { ...base, table: 'T02', customer: customers[1]!, waiter: staffIds[1]!, lines: [[2, 1], [3, 2]], method: 'KHQR (Bakong)' });
    } else {
      const weekend = [0, 6].includes(new Date(`${day}T12:00:00Z`).getUTCDay());
      const count = 7 + Math.floor(rnd() * 5) + (weekend ? 5 : 0);
      for (let n = 0; n < count; n++) {
        const r = rnd();
        const type = r < 0.72 ? 'Dine-in' : r < 0.88 ? 'Takeaway' : 'Delivery';
        const guests = type === 'Dine-in' ? 1 + Math.floor(rnd() * 4) : 1;
        const lines = new Map<number, number>();
        // Squaring the random number favours the first dishes, so the sample has clear best sellers.
        for (let k = 0; k < guests + 1; k++) lines.set(Math.floor(rnd() ** 1.6 * MENU.length), 1 + Math.floor(rnd() * 2));
        const at = `${day} ${String(pick(hours)).padStart(2, '0')}:${String(Math.floor(rnd() * 60)).padStart(2, '0')}:00+07`;
        await pastSale(at, { shift, type, guests, table: type === 'Dine-in' ? pick(tableNos) : null, customer: type === 'Delivery' ? customers[4]! : rnd() < 0.35 ? pick(customers) : null,
          waiter: pick(staffIds.slice(0, 2)), lines: [...lines], method: pick(methods), tip: rnd() < 0.2 ? 1 : 0 });
      }
    }
    const t = await shiftTotals(db, shift);
    await db.query(`UPDATE cash_shift SET closed_at = $2::date + time '22:30', counted_usd = $3, counted_khr = $4, expected_usd = $3, expected_khr = $4 WHERE shift_id = $1`, [shift, day, t.calc_usd, t.calc_khr]);
  }
  await db.query(`UPDATE dining_table SET table_status = 'Available'`);
  for (const b of historyBatch.values()) if (b.used > 0) await db.query(`INSERT INTO stock_movement (batch_id, movement_type, qty, note, created_at) VALUES ($1,'Receipt',$2,'Opening history', now() - interval '45 days')`, [b.id, Math.round(b.used * 10000) / 10000]);
  // Main lots get a long shelf life so the demo keeps working for months. Short-life items also get a small lot expiring soon, to show FEFO.
  for (const [name, , , qty, unitCost, life] of INGREDIENTS) {
    const soon = life <= 5;
    const lots = soon ? [[life, qty * 0.1], [365, qty * 0.9]] : [[Math.max(life, 365), qty]];
    for (const [days, amount] of lots) {
      const expiry = (await one(db, 'SELECT current_date + $1::int AS d', [days]))!.d;
      await receiveBatch(db, { ingredientId: ingredientIds.get(name)!, qty: round2(amount!), unitCost, expiry, note: 'Opening stock', user: userIds.manager! });
    }
  }
  const po = await one(db, 'INSERT INTO purchase_order (po_no, supplier_id, created_by) VALUES ($1,$2,$3) RETURNING po_id', [await nextNo(db, 'po_no_seq', 'PO', 5), suppliers[0], userIds.manager]);
  for (const [n, q, k] of [['Beef', 15, 9.4], ['Catfish Fillet', 10, 5.7], ['Prawns', 6, 10.8]] as const) await db.query('INSERT INTO purchase_order_line VALUES ($1,$2,$3,$4)', [po!.po_id, ingredientIds.get(n), q, k]);

  // Schedules and attendance: six working days a week.
  const shiftOf = ['Morning', 'Evening', 'Morning', 'Afternoon', 'Evening', 'Afternoon', 'Afternoon', 'Morning', 'Evening', 'Morning'];
  const startOf: Record<string, string> = { Morning: '06:00', Afternoon: '10:00', Evening: '14:00' };
  for (const [i, sid] of staffIds.entries())
    for (let d = -34; d <= 7; d++) {
      if ((d + 35 + i) % 7 === 0) continue;
      const shift = shiftOf[i]!;
      await db.query('INSERT INTO staff_schedule VALUES ($1, current_date + $2::int, $3)', [sid, d, shift]);
      if (d >= 0 || rnd() < 0.02) continue;
      const late = rnd() < 0.12 ? 12 + Math.floor(rnd() * 25) : -Math.floor(rnd() * 10);
      const extra = rnd() < 0.15 ? 60 : Math.floor(rnd() * 5);
      await db.query(`INSERT INTO attendance VALUES ($1, current_date + $2::int, (current_date + $2::int + $3::time)::timestamptz + $4 * interval '1 minute', (current_date + $2::int + $3::time)::timestamptz + interval '8 hours' + $5 * interval '1 minute')`, [sid, d, startOf[shift], late, extra]);
    }
  await db.query(`INSERT INTO leave_request (staff_id, leave_type, from_date, to_date, reason) VALUES ($1,'Annual',current_date + 5,current_date + 6,'Family visit')`, [staffIds[1]]);
  for (const [c, table, offset, guests, note] of [[2, 'T09', '1 day 18 hours 30 minutes', 8, 'Birthday party'], [3, 'VIP1', '2 days 19 hours', 9, 'Business dinner']] as const)
    await db.query(`INSERT INTO reservation (reservation_no, customer_id, table_no, starts_at, ends_at, guest_count, source, note, deposit, status) VALUES ($1,$2,$3,current_date + $4::interval,current_date + $4::interval + interval '2 hours',$5,'Phone',$6,$7,'Confirmed')`,
      [await nextNo(db, 'reservation_no_seq', 'RSV', 5), customers[c], table, offset, guests, note, table === 'VIP1' ? 20 : 0]);
  await refreshAll(db);
  await db.query('DELETE FROM notification');
  console.log('Demo data created');
}

export async function seed(demo = false) {
  await tx(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(727002)');
    await seedBase(db);
    if (demo) await seedDemo(db);
    const password = process.env.INITIAL_ADMIN_PASSWORD;
    if (!demo && password && !(await one(db, 'SELECT 1 FROM user_account LIMIT 1'))) {
      if (password.length < 10) throw new Error('INITIAL_ADMIN_PASSWORD must have at least 10 characters');
      const s = await one(db, `INSERT INTO staff (staff_code, staff_name, gender, phone, hire_date, base_salary, branch_id) SELECT 'ST01','Administrator','Other','000',current_date,0,min(branch_id) FROM branch RETURNING staff_id`);
      await db.query(`INSERT INTO staff_position VALUES ($1,'Admin')`, [s!.staff_id]);
      const u = await one(db, `INSERT INTO user_account (username, password_hash, staff_id) VALUES ('admin',$1,$2) RETURNING user_id`, [await hashSecret(password), s!.staff_id]);
      await db.query(`INSERT INTO user_role VALUES ($1,'Admin')`, [u!.user_id]);
      console.log('Administrator account created');
    }
  });
}
