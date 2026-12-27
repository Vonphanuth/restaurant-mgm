import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { access, audit, checkCredential, COOKIE, cookieOptions, createSession, endSession, hashSecret, loadUser } from '../auth.js';
import { bad, conflict, fxRate, HttpError, need, one, pool, rows, settings, tx } from '../db.js';
import { publish, recentNotifications, subscribe } from '../events.js';
import { body, date, intParam, query, strParam, text } from './util.js';

const username = z.string().trim().toLowerCase().regex(/^[a-z0-9._-]{3,40}$/, 'Username: 3-40 letters, digits, dot, dash or underscore');
const password = z.string().min(8, 'Password must have at least 8 characters').max(200);
const pin = z.string().regex(/^\d{4,6}$/, 'PIN must be 4-6 digits');

export default async function (app: FastifyInstance) {
  app.get('/api/health', access('public'), async () => {
    await pool.query('SELECT 1');
    return { status: 'ok' };
  });
  /** Names shown on the PIN screen. Only staff who have a PIN appear. */
  app.get('/api/auth/pin-users', access('public', 60), () =>
    rows(pool, `SELECT u.username, s.staff_name AS name, (SELECT min(role_name) FROM user_role r WHERE r.user_id = u.user_id) AS role
      FROM user_account u JOIN staff s USING (staff_id) WHERE u.is_active AND u.pin_hash IS NOT NULL ORDER BY s.staff_id`),
  );
  app.post('/api/auth/login', access('public', 20), async (req, reply) => {
    const b = body(req, z.object({ username: z.string().min(1).max(80), secret: z.string().min(1).max(200), method: z.enum(['Password', 'PIN']) }));
    const id = await checkCredential(b.username, b.secret, b.method, req);
    reply.setCookie(COOKIE, await createSession(id), cookieOptions);
    return loadUser(pool, id);
  });
  app.post('/api/auth/logout', access('public'), async (req, reply) => {
    const t = req.cookies[COOKIE];
    if (t) await endSession(t);
    reply.clearCookie(COOKIE, cookieOptions);
    return { ok: true };
  });
  app.get('/api/auth/me', access('public'), async (req) => {
    const s = await settings(pool);
    return { user: req.user, restaurant: s.restaurant_name, idleMinutes: Number(s.session_idle_minutes), rate: await fxRate(pool), currentDate: (await one(pool, 'SELECT current_date AS d'))!.d };
  });
  app.post('/api/auth/change', access('signed-in', 10), async (req) => {
    const b = body(req, z.object({ current: z.string().max(200), password: password.optional(), pin: pin.optional() }));
    if (!b.password && !b.pin) throw bad('Enter a new password or PIN');
    if (b.pin && !req.user!.staffId) throw bad('PINs are for staff accounts');
    await checkCredential(req.user!.username, b.current, 'Password', req);
    if (b.password) await pool.query('UPDATE user_account SET password_hash = $2 WHERE user_id = $1', [req.user!.userId, await hashSecret(b.password)]);
    if (b.pin) await pool.query('UPDATE user_account SET pin_hash = $2 WHERE user_id = $1', [req.user!.userId, await hashSecret(b.pin)]);
    await audit(pool, req, 'Change own credentials', 'User', req.user!.userId, { password: Boolean(b.password), pin: Boolean(b.pin) });
    return { ok: true };
  });
  app.get('/api/events', access('staff'), (req, reply) => {
    reply.hijack();
    subscribe(reply.raw);
  });
  app.get('/api/notifications', access('staff'), async () => (await recentNotifications()).rows);

  // ---------- Users and roles ----------
  app.get('/api/users', access('users.view'), () =>
    rows(pool, `SELECT u.user_id, u.username, u.staff_id, u.is_active, u.failed_attempts, u.locked_until > now() AS locked, u.pin_hash IS NOT NULL AS has_pin,
        coalesce(s.staff_name, c.customer_name) AS name, u.customer_id,
        ARRAY(SELECT role_name FROM user_role r WHERE r.user_id = u.user_id ORDER BY 1) AS roles
      FROM user_account u LEFT JOIN staff s USING (staff_id) LEFT JOIN customer c USING (customer_id) ORDER BY u.user_id`),
  );
  const staffRoles = z.array(z.enum(['Admin', 'Manager', 'Cashier', 'Waiter', 'Chef'])).min(1, 'Choose at least one role');
  app.post('/api/users', access('users.edit'), async (req) => {
    const b = body(req, z.object({ username, password, pin: pin.optional(), staffId: z.number().int(), roles: staffRoles }));
    await tx(async (db) => {
      if (await one(db, 'SELECT 1 FROM user_account WHERE username = $1 OR staff_id = $2', [b.username, b.staffId])) throw conflict('That username or staff member already has an account');
      const u = await one(db, 'INSERT INTO user_account (username, password_hash, pin_hash, staff_id) VALUES ($1,$2,$3,$4) RETURNING user_id',
        [b.username, await hashSecret(b.password), b.pin ? await hashSecret(b.pin) : null, b.staffId]);
      for (const r of new Set(b.roles)) await db.query('INSERT INTO user_role VALUES ($1,$2)', [u!.user_id, r]);
      await audit(db, req, 'Create user', 'User', u!.user_id, { username: b.username, roles: b.roles });
    });
    return { ok: true };
  });
  app.patch('/api/users/:id', access('users.edit'), async (req) => {
    const id = intParam(req);
    const b = body(req, z.object({ isActive: z.boolean().optional(), unlock: z.boolean().optional(), password: password.optional(), pin: pin.optional(), roles: staffRoles.optional() }));
    await tx(async (db) => {
      const u = await need(db, 'User', 'SELECT * FROM user_account WHERE user_id = $1 FOR UPDATE', [id]);
      if (u.customer_id && (b.roles || b.pin)) throw bad('Customer accounts cannot have staff roles or PINs');
      if (id === req.user!.userId && (b.isActive === false || (b.roles && !b.roles.includes('Admin')))) throw conflict('You cannot remove your own administrator access');
      if (b.isActive !== undefined) await db.query('UPDATE user_account SET is_active = $2 WHERE user_id = $1', [id, b.isActive]);
      if (b.unlock) await db.query('UPDATE user_account SET failed_attempts = 0, locked_until = NULL WHERE user_id = $1', [id]);
      if (b.password) await db.query('UPDATE user_account SET password_hash = $2 WHERE user_id = $1', [id, await hashSecret(b.password)]);
      if (b.pin) await db.query('UPDATE user_account SET pin_hash = $2 WHERE user_id = $1', [id, await hashSecret(b.pin)]);
      if (b.roles) {
        await db.query('DELETE FROM user_role WHERE user_id = $1', [id]);
        for (const r of new Set(b.roles)) await db.query('INSERT INTO user_role VALUES ($1,$2)', [id, r]);
      }
      if (b.isActive === false || b.password || b.pin) await db.query('DELETE FROM user_session WHERE user_id = $1 AND user_id <> $2', [id, req.user!.userId]);
      await audit(db, req, 'Edit user', 'User', id, { isActive: b.isActive, unlock: b.unlock, passwordReset: Boolean(b.password), pinReset: Boolean(b.pin), roles: b.roles });
    });
    return { ok: true };
  });
  app.get('/api/permissions', access('users.view'), async () => ({
    roles: await rows(pool, `SELECT role_name, description, ARRAY(SELECT permission_code FROM role_permission p WHERE p.role_name = r.role_name) AS perms FROM role r WHERE role_name <> 'Customer'
      ORDER BY array_position(ARRAY['Admin','Manager','Cashier','Waiter','Chef'], role_name)`),
    permissions: await rows(pool, 'SELECT * FROM permission ORDER BY module, permission_code'),
  }));
  app.put('/api/permissions/:role', access('users.edit'), async (req) => {
    const role = strParam(req, 'role');
    if (!['Manager', 'Cashier', 'Waiter', 'Chef'].includes(role)) throw new HttpError(403, 'Administrator permissions cannot be changed');
    const b = body(req, z.object({ perms: z.array(z.string()).max(100) }));
    await tx(async (db) => {
      await db.query('DELETE FROM role_permission WHERE role_name = $1', [role]);
      await db.query('INSERT INTO role_permission SELECT $1, permission_code FROM permission WHERE permission_code = ANY($2)', [role, b.perms]);
      await audit(db, req, 'Change permissions', 'Role', role, { perms: b.perms });
    });
    return { ok: true };
  });

  // ---------- Logs ----------
  app.get('/api/audit', access('audit.view'), (req) => {
    const q = query(req, z.object({ search: z.string().max(60).default('') }));
    return rows(pool, `SELECT a.*, u.username, v.username AS approver FROM audit_log a LEFT JOIN user_account u USING (user_id) LEFT JOIN user_account v ON v.user_id = a.approved_by
      WHERE $1 = '' OR a.action ILIKE '%'||$1||'%' OR u.username ILIKE '%'||$1||'%' OR a.entity ILIKE '%'||$1||'%' OR a.detail::text ILIKE '%'||$1||'%' ORDER BY a.audit_id DESC LIMIT 200`, [q.search]);
  });
  app.get('/api/logins', access('audit.view'), () => rows(pool, 'SELECT * FROM login_history ORDER BY login_id DESC LIMIT 200'));

  // ---------- Settings ----------
  app.get('/api/settings', access('settings.view'), async () => ({
    settings: await rows(pool, 'SELECT * FROM app_setting ORDER BY key'),
    rates: await rows(pool, 'SELECT * FROM fx_rate ORDER BY rate_date DESC LIMIT 14'),
    branch: await one(pool, 'SELECT * FROM branch ORDER BY branch_id LIMIT 1'),
  }));
  const num = (min: number, max: number) => z.string().refine((v) => v.trim() !== '' && Number(v) >= min && Number(v) <= max, `Enter a number from ${min} to ${max}`);
  const bool = z.enum(['true', 'false']);
  const rules: Record<string, z.ZodType<string>> = {
    restaurant_name: text(60), merchant_city: text(15), bakong_account_id: z.string().trim().max(32).regex(/^$|^[\w.-]+@[\w.-]+$/, 'Bakong account looks like name@bank'),
    vat_enabled: bool, qr_order_approval: bool, vat_rate: num(0, 50), service_rate: num(0, 50), large_discount_pct: num(0, 100),
    reservation_hold_minutes: num(1, 240), reservation_duration_minutes: num(15, 600), session_idle_minutes: num(5, 720), points_per_usd: num(0, 100),
    point_value_usd: num(0.001, 10), delivery_fee: num(0, 100), expiry_alert_days: num(0, 60), overtime_multiplier: num(1, 5), late_grace_minutes: num(0, 120),
    nssf_employee_pct: num(0, 20), nssf_employer_pct: num(0, 20), nssf_min_wage_khr: num(0, 1e8), nssf_max_wage_khr: num(0, 1e8),
  };
  app.put('/api/settings', access('settings.edit'), async (req) => {
    const b = body(req, z.record(z.string(), z.string()));
    await tx(async (db) => {
      for (const [k, v] of Object.entries(b)) {
        const rule = Object.hasOwn(rules, k) ? rules[k] : undefined;
        if (!rule) throw bad(`Unknown setting: ${k}`);
        const r = rule.safeParse(v);
        if (!r.success) throw bad(`${k.replaceAll('_', ' ')}: ${r.error.issues[0]!.message}`);
        await db.query('UPDATE app_setting SET value = $2 WHERE key = $1', [k, r.data]);
      }
      await audit(db, req, 'Change settings', 'Settings', 'app', b);
    });
    publish('settings');
    return { ok: true };
  });
  app.put('/api/branch', access('settings.edit'), async (req) => {
    const b = body(req, z.object({ name: text(80), address: text(200), phone: text(40), vatTin: text(40) }));
    await pool.query('UPDATE branch SET name = $1, address = $2, phone = $3, vat_tin = $4 WHERE branch_id = (SELECT min(branch_id) FROM branch)', [b.name, b.address, b.phone, b.vatTin]);
    await audit(pool, req, 'Edit branch', 'Settings', 'branch', b);
    return { ok: true };
  });
  app.put('/api/fx-rate', access('settings.edit'), async (req) => {
    const b = body(req, z.object({ date, rate: z.number().int().min(1000).max(20000) }));
    await pool.query('INSERT INTO fx_rate VALUES ($1,$2) ON CONFLICT (rate_date) DO UPDATE SET khr_per_usd = $2', [b.date, b.rate]);
    await audit(pool, req, 'Set exchange rate', 'Settings', b.date, { rate: b.rate });
    publish('settings', 'menu');
    return { ok: true };
  });
}
