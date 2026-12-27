/**
 * End-to-end API checks against a running system with demo data.
 * It creates real orders, so use a throwaway database (see README), not the live one.
 * Usage: node scripts/smoke.mjs [http://localhost:8080]
 */
const BASE = process.argv[2] ?? 'http://localhost:8080';
let passed = 0;
const failures = [];
const check = (name, ok, detail = '') => {
  if (ok) passed++;
  else failures.push(name);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${JSON.stringify(detail)}`}`);
};
class Client {
  cookie = '';
  async call(method, path, body, headers = {}) {
    const r = await fetch(BASE + path, {
      method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), cookie: this.cookie, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = r.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0];
    const type = r.headers.get('content-type') ?? '';
    return { status: r.status, type, headers: r.headers, data: type.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()) };
  }
  get = (p) => this.call('GET', p);
  post = (p, b = {}) => this.call('POST', p, b);
  put = (p, b) => this.call('PUT', p, b);
  patch = (p, b) => this.call('PATCH', p, b);
}
const login = async (username, secret, method = 'Password') => {
  const c = new Client();
  const r = await c.post('/api/auth/login', { username, secret, method });
  if (r.status !== 200) throw new Error(`Cannot sign in as ${username}: ${JSON.stringify(r.data)}`);
  return c;
};
const approval = { username: 'manager', pin: '2580' };
const anon = new Client();

// ---------- Platform and security ----------
check('health endpoint', (await anon.get('/api/health')).data.status === 'ok');
const home = await anon.get('/');
check('web app is served', home.status === 200 && home.data.toString().includes('Restaurant MGM'));
check('security headers', home.headers.get('content-security-policy')?.includes("default-src 'self'"));
check('anonymous user is refused', (await anon.get('/api/orders')).status === 401);
const [admin, manager, cashier, waiter, chef, customer] = await Promise.all([
  login('admin', 'Admin@2026'), login('manager', 'Manager@2026'), login('cashier', '3690', 'PIN'), login('waiter', '1470', 'PIN'), login('chef', '4560', 'PIN'), login('012345678', 'Customer@2026'),
]);
check('password and PIN sign-in', true);
check('waiter cannot see revenue', (await waiter.get('/api/dashboard')).status === 403);
check('waiter cannot edit the menu', (await waiter.post('/api/menu', {})).status === 403);
check('chef cannot take payments', (await chef.post('/api/shifts/open', { usd: 0, khr: 0 })).status === 403);
check('customer cannot use staff API', (await customer.get('/api/tables')).status === 403);
check('cross-site request is blocked', (await waiter.call('POST', '/api/attendance/clock', {}, { origin: 'https://evil.example' })).status === 403);
const guesses = await Promise.all(Array.from({ length: 5 }, () => new Client().post('/api/auth/login', { username: 'bar', secret: '0000', method: 'PIN' })));
check('wrong PINs are refused', guesses.every((g) => [401, 423].includes(g.status)));
check('account locks after 5 failures', (await new Client().post('/api/auth/login', { username: 'bar', secret: '7410', method: 'PIN' })).status === 423);
const users = (await admin.get('/api/users')).data;
const bar = users.find((u) => u.username === 'bar');
check('lock is visible to the administrator', bar.locked === true);
await admin.patch(`/api/users/${bar.user_id}`, { unlock: true });
check('administrator can unlock', (await new Client().post('/api/auth/login', { username: 'bar', secret: '7410', method: 'PIN' })).status === 200);

// ---------- Order, kitchen, stock ----------
const menu = (await waiter.get('/api/pos/menu')).data;
const item = (n) => menu.find((m) => m.item_name === n);
const rice = item('Fried Rice'), lokLak = item('Beef Lok Lak');
const opt = (m, n) => m.options.find((o) => o.option_name === n).option_id;
const stock = async (n) => (await manager.get('/api/inventory')).data.stock.find((s) => s.ingredient_name === n);
const beefBefore = (await stock('Beef')).on_hand;
const newOrder = async (tableNo, items, guests = 2) => {
  const o = await waiter.post('/api/orders', { type: 'Dine-in', tableNo, guests });
  if (o.status !== 200) throw new Error(JSON.stringify(o.data));
  const r = await waiter.post(`/api/orders/${o.data.order_id}/items`, { items, send: true });
  if (r.status !== 200) throw new Error(JSON.stringify(r.data));
  return o.data.order_id;
};
const o1 = await newOrder('T01', [{ menuItemId: rice.menu_item_id, qty: 2, optionIds: [opt(rice, 'Large')], note: 'No chili' }, { menuItemId: lokLak.menu_item_id, qty: 1 }]);
check('one active order per table', (await waiter.post('/api/orders', { type: 'Dine-in', tableNo: 'T01' })).status === 409);
check('sending to the kitchen deducts stock', Math.abs(beefBefore - (await stock('Beef')).on_hand - 0.18) < 1e-6);
let order = (await waiter.get(`/api/orders/${o1}`)).data;
check('options change the price', order.lines[0].unit_price === 5 && order.lines[0].amount === 10, order.lines[0]);
const [l1, l2] = order.lines;
check('kitchen display shows the order', (await chef.get('/api/kds')).data.filter((l) => l.order_id === o1).length === 2);
check('waiter cannot mark food ready', (await waiter.post(`/api/order-lines/${l1.order_detail_id}/ready`)).status === 403);
check('removing a sent item needs a PIN', (await waiter.post(`/api/order-lines/${l2.order_detail_id}/remove`, { reason: 'Guest changed mind' })).status === 403);
check('a waiter PIN cannot approve', (await waiter.post(`/api/order-lines/${l2.order_detail_id}/remove`, { reason: 'Guest changed mind', approval: { username: 'waiter', pin: '1470' } })).status === 403);
check('manager PIN approves removal', (await waiter.post(`/api/order-lines/${l2.order_detail_id}/remove`, { reason: 'Guest changed mind', approval })).status === 200);
check('uncooked item returns to stock', Math.abs(beefBefore - (await stock('Beef')).on_hand) < 1e-6);
const log = (await manager.get('/api/audit?search=Remove')).data[0];
check('audit log names the approver', log?.approver === 'manager' && log?.username === 'waiter', log);
await chef.post(`/api/order-lines/${l1.order_detail_id}/start`);
check('order becomes Preparing', (await waiter.get(`/api/orders/${o1}`)).data.order_status === 'Preparing');
await chef.post(`/api/order-lines/${l1.order_detail_id}/ready`);
check('order becomes Ready', (await waiter.get(`/api/orders/${o1}`)).data.order_status === 'Ready');
await waiter.post(`/api/order-lines/${l1.order_detail_id}/serve`);
await waiter.post(`/api/orders/${o1}/items`, { items: [{ menuItemId: lokLak.menu_item_id, qty: 1 }], send: true });
order = (await waiter.get(`/api/orders/${o1}`)).data;
check('later items form a new kitchen batch', Math.max(...order.lines.map((l) => l.batch_no)) === 2);

// ---------- Tables ----------
check('transfer keeps the order', (await waiter.post(`/api/orders/${o1}/transfer`, { tableNo: 'T03' })).status === 200 && (await waiter.get(`/api/orders/${o1}`)).data.table_no === 'T03');
const table = async (no) => (await waiter.get('/api/tables')).data.tables.find((t) => t.table_no === no);
check('old table needs cleaning', (await table('T01')).table_status === 'Cleaning');
await waiter.post('/api/tables/T01/status', { status: 'Available' });
const o2 = await newOrder('T04', [{ menuItemId: rice.menu_item_id, qty: 1 }]);
check('merge joins two orders', (await waiter.post('/api/tables/T03/merge', { others: ['T04', 'T05'] })).status === 200 && (await waiter.get(`/api/orders/${o2}`)).data.order_status === 'Cancelled' && (await waiter.get(`/api/orders/${o1}`)).data.subtotal === 20);
check('split frees the tables', (await waiter.post('/api/tables/T03/split')).status === 200 && (await table('T04')).table_status === 'Available');

// ---------- Billing ----------
check('payment needs an open shift', (await cashier.get('/api/shifts/current')).data.shift === null);
await cashier.post('/api/shifts/open', { usd: 50, khr: 100000 });
const big = { split: { mode: 'equal', parts: 2 }, manual: { type: 'Percentage', value: 20, reason: 'Long wait' } };
check('large discount needs approval', (await cashier.post(`/api/orders/${o1}/bill`, big)).status === 403);
const bills = (await cashier.post(`/api/orders/${o1}/bill`, { ...big, approval })).data;
// 20.00 - 4.00 = 16.00; service 1.60; VAT 1.76; total 19.36
check('split bills add up exactly', bills.length === 2 && Math.round((bills[0].total + bills[1].total) * 100) === 1936, bills);
check('billed order cannot change', (await waiter.post(`/api/orders/${o1}/items`, { items: [{ menuItemId: rice.menu_item_id, qty: 1 }] })).status === 409);
const cash = (await cashier.post(`/api/invoices/${bills[0].invoice_id}/payments`, { method: 'Cash', currency: 'USD', tendered: 20 })).data;
const p1 = cash.invoice.payments[0];
check('USD cash gives change in USD and KHR', cash.invoice.status === 'Paid' && p1.change_usd === 10 && p1.change_khr === 1300, p1);
check('order waits for the second bill', (await waiter.get(`/api/orders/${o1}`)).data.order_status !== 'Paid');
const mixed = `/api/invoices/${bills[1].invoice_id}/payments`;
await cashier.post(mixed, { method: 'Cash', currency: 'KHR', tendered: 20500 });
const pend = (await cashier.post(mixed, { method: 'KHQR (Bakong)', tendered: 4.68, pending: true })).data;
const qr = (await cashier.get(`/api/payments/${pend.paymentId}/khqr`)).data;
check('KHQR code is generated and marked as demo', qr.payload.startsWith('000201') && qr.configured === false);
check('pending payment does not close the bill', pend.invoice.status === 'Open');
const done = (await cashier.post(`/api/payments/${pend.paymentId}/resolve`, { success: true, transactionRef: `SMOKE-${Date.now()}` })).data;
check('mixed payment settles the bill', done.status === 'Paid', done);
check('order is Paid and table needs cleaning', (await waiter.get(`/api/orders/${o1}`)).data.order_status === 'Paid' && (await table('T03')).table_status === 'Cleaning');
for (const w of [58, 80]) {
  const pdf = await cashier.get(`/api/invoices/${bills[0].invoice_id}/pdf?width=${w}`);
  check(`${w} mm receipt PDF`, pdf.type === 'application/pdf' && pdf.data.subarray(0, 4).toString() === '%PDF');
}
check('refund needs approval', (await cashier.post(`/api/invoices/${bills[0].invoice_id}/refund`, { reason: 'Wrong dish' })).status === 403);
const refund = (await cashier.post(`/api/invoices/${bills[0].invoice_id}/refund`, { reason: 'Wrong dish', approval })).data;
check('refund creates its own transaction', refund.status === 'Refunded' && refund.payments.some((p) => p.payment_type === 'Refund' && p.tendered === -9.68), refund.payments);

// Split by item, coupon, payment-method promotion, duplicate reference, void
const o3 = await newOrder('T06', [{ menuItemId: lokLak.menu_item_id, qty: 3 }]);
const l3 = (await waiter.get(`/api/orders/${o3}`)).data.lines[0].order_detail_id;
const coupon = (await cashier.post(`/api/orders/${o3}/bill/preview`, { coupon: 'WELCOME10' })).data;
check('coupon applies', coupon.discount === 1.8, coupon);
check('unknown coupon is refused', (await cashier.post(`/api/orders/${o3}/bill/preview`, { coupon: 'NOPE' })).status === 400);
const items = (await cashier.post(`/api/orders/${o3}/bill`, { split: { mode: 'items', parts: [{ lines: [{ id: l3, qty: 1 }] }, { lines: [{ id: l3, qty: 2 }] }] } })).data;
check('split by item', items[0].subtotal === 6 && items[1].subtotal === 12, items);
check('void needs approval and then works', (await cashier.post(`/api/orders/${o3}/bill/void`, { reason: 'Wrong split' })).status === 403 && (await cashier.post(`/api/orders/${o3}/bill/void`, { reason: 'Wrong split', approval })).status === 200);
const aba = (await cashier.post(`/api/orders/${o3}/bill`, { method: 'ABA Pay' })).data[0];
check('ABA Pay promotion locks the method', aba.discount === 0.9 && (await cashier.post(`/api/invoices/${aba.invoice_id}/payments`, { method: 'Cash', tendered: 50 })).status === 409, aba);
const ref = `ABA-${Date.now()}`;
check('ABA payment', (await cashier.post(`/api/invoices/${aba.invoice_id}/payments`, { method: 'ABA Pay', tendered: aba.total, transactionRef: ref })).data.invoice.status === 'Paid');
const o4 = await newOrder('T02', [{ menuItemId: rice.menu_item_id, qty: 1 }]);
const b4 = (await cashier.post(`/api/orders/${o4}/bill`, {})).data[0];
check('a bank reference cannot be reused', (await cashier.post(`/api/invoices/${b4.invoice_id}/payments`, { method: 'ABA Pay', tendered: b4.total, transactionRef: ref })).status === 409);
// Two cashiers' clicks at once must not take the money twice.
const twice = await Promise.all([1, 2].map(() => cashier.post(`/api/invoices/${b4.invoice_id}/payments`, { method: 'Cash', tendered: 5, tip: 0.16 })));
check('double click pays only once', twice.filter((r) => r.status === 200).length === 1, twice.map((r) => r.status));

// ---------- Guests ----------
const card = (await waiter.get('/api/tables/G01/qr?origin=http://localhost')).data;
const token = card.url.split('/').pop();
const pub = (await anon.get('/api/public/menu')).data;
check('guest menu hides cost and unavailable items', pub.items.length > 20 && !('food_cost' in pub.items[0]) && !pub.items.some((i) => i.item_name.startsWith('Khmer New Year')));
check('guest can order by QR', (await anon.post(`/api/public/table/${token}/order`, { items: [{ menuItemId: rice.menu_item_id, qty: 1 }] })).data.needsApproval === true);
const g = await table('G01');
check('guest items wait for staff', g.pending_lines === 1 && !(await chef.get('/api/kds')).data.some((l) => l.order_id === g.order_id));
await waiter.post(`/api/orders/${g.order_id}/review`, { approve: true });
check('approved items reach the kitchen', (await chef.get('/api/kds')).data.some((l) => l.order_id === g.order_id));
const web = (await anon.post('/api/public/orders', { type: 'Delivery', name: 'Smoke Test', phone: '011222333', address: 'Street 1, Phnom Penh', items: [{ menuItemId: rice.menu_item_id, qty: 1 }] })).data;
check('website delivery order can be tracked', (await anon.get(`/api/public/track/${web.code}`)).data.waiting === true, web);
const at = new Date(Date.now() + 30 * 3600_000).toISOString();
const bookings = await Promise.all([1, 2].map(() => waiter.post('/api/reservations', { name: 'Smoke Test', phone: '011222333', startsAt: at, guests: 2, tableNo: 'T07', source: 'Phone' })));
check('double booking is impossible', bookings.map((b) => b.status).sort().join() === '200,409', bookings.map((b) => b.data));
const past = await anon.post('/api/public/reservations', { name: 'Smoke Test', phone: '011222333', startsAt: '2020-01-01T10:00:00Z', guests: 2 });
check('past reservation is refused', past.status === 400);
check('customer sees own history', (await customer.get('/api/my')).data.profile.customer_name === 'Dara');

// ---------- Inventory ----------
const batches = (await manager.get('/api/inventory')).data.batches.filter((b) => b.ingredient_name === 'Prawns');
await manager.post('/api/inventory/adjust', { ingredientId: batches[0].ingredient_id, qty: 0.5, type: 'Damage' });
const after = (await manager.get('/api/inventory')).data.batches.find((b) => b.batch_id === batches[0].batch_id);
check('FEFO uses the earliest expiry first', Math.abs(batches[0].qty_remaining - after.qty_remaining - 0.5) < 1e-6);
const coconut = await stock('Coconut');
await manager.post('/api/inventory/count', { counts: [{ ingredientId: coconut.ingredient_id, counted: 0 }] });
check('item becomes Sold Out automatically', (await waiter.get('/api/pos/menu')).data.find((m) => m.item_name === 'Fresh Coconut').effective_status === 'Sold Out');
const suppliers = (await manager.get('/api/suppliers')).data;
await manager.post('/api/purchase-orders', { supplierId: suppliers[0].supplier_id, lines: [{ ingredientId: coconut.ingredient_id, qty: 40, unitCost: 0.6 }] });
const po = (await manager.get('/api/purchase-orders')).data[0];
await manager.post(`/api/purchase-orders/${po.po_id}/receive`, { expiry: [] });
check('receiving goods puts it back on sale', (await waiter.get('/api/pos/menu')).data.find((m) => m.item_name === 'Fresh Coconut').effective_status === 'Available');
check('supplier balance', (await manager.get('/api/purchase-orders')).data[0].payable === 24 && (await manager.post(`/api/purchase-orders/${po.po_id}/pay`, { amount: 25 })).status === 400);
check('food cost is calculated', (await manager.get('/api/menu')).data.items.find((m) => m.item_name === 'Beef Lok Lak').food_cost_pct > 20);

// ---------- Staff and payroll ----------
check('clock in', (await waiter.post('/api/attendance/clock')).data.action === 'Check in');
check('clock out', (await waiter.post('/api/attendance/clock')).data.action === 'Check out');
const month = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 7);
check('manager cannot run payroll', (await manager.post('/api/payroll/generate', { month })).status === 403);
await admin.post('/api/payroll/generate', { month });
const pay = (await admin.get(`/api/payroll?month=${month}`)).data.slips;
const net = (p) => p.base_salary + p.overtime_pay + p.bonus + p.tip - p.late_deduction - p.absence_deduction - p.nssf_employee - p.other_deduction;
check('net salary formula', pay.length === 10 && pay.every((p) => Math.abs(net(p) - p.net_salary) < 0.005));
check('payslip PDF', (await admin.get(`/api/payroll/${month}/${pay[0].staff_id}/pdf`)).data.subarray(0, 4).toString() === '%PDF');

// ---------- Reports ----------
const today = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
const range = `from=${today.slice(0, 8)}01&to=${today}`;
const dash = (await manager.get('/api/dashboard')).data;
check('dashboard has 14 days of sales', dash.daily.length === 14 && dash.today > 0);
const reports = (await manager.get('/api/reports')).data;
const results = await Promise.all(reports.flatMap((r) => ['', '/csv', '/pdf'].map(async (f) => [r.id + f, (await manager.get(`/api/reports/${r.id}${f}?${range}`)).status])));
check(`all ${reports.length} reports open and export as CSV and PDF`, results.every(([, s]) => s === 200), results.filter(([, s]) => s !== 200));
const get = async (id) => (await manager.get(`/api/reports/${id}?from=${today}&to=${today}`)).data.rows;
const sum = (rows, k) => Math.round(rows.reduce((s, r) => s + Number(r[k]), 0) * 100);
const [sales, vat, vatInv, pays, eod] = await Promise.all(['sales', 'vat-summary', 'vat-invoices', 'payments', 'eod'].map(get));
check('sales, VAT, payments and End of Day agree', new Set([sum(sales, 'total'), sum(vatInv, 'total'), sum(pays, 'net'), Math.round(eod.find((r) => r.line === 'Net total').amount * 100)]).size === 1 && sum(sales, 'vat') === sum(vat, 'vat'), { sales, pays, eod });

// ---------- Close the drawer ----------
const shift = (await cashier.get('/api/shifts/current')).data.shift;
// 50 + 20 - 10 change - 9.68 refund + 5 = 55.32; 100000 - 1300 + 20500 = 119200, less riel change of the last sale
check('drawer total in USD', shift.calc_usd === 55.32, shift);
const closed = (await cashier.post('/api/shifts/close', { usd: shift.calc_usd, khr: shift.calc_khr - 1000 })).data;
check('closing the shift reports the difference', closed.diffUsd === 0 && closed.diffKhr === -1000, closed);

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exitCode = 1;
