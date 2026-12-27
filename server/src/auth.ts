import crypto from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from './config.js';
import { HttpError, one, pool, rows, settings, type Db } from './db.js';

const scrypt = promisify(crypto.scrypt) as (s: string, salt: Buffer, len: number) => Promise<Buffer>;
export const COOKIE = 'rmgm_session';
const MAX_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

export async function hashSecret(secret: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${(await scrypt(secret, salt, 32)).toString('base64')}`;
}
export async function verifySecret(secret: string, stored: string | null): Promise<boolean> {
  const [, salt, hash] = (stored ?? 'scrypt$AAAA$AAAA').split('$');
  const actual = await scrypt(secret, Buffer.from(salt!, 'base64'), 32);
  const expected = Buffer.from(hash!, 'base64');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export interface User {
  userId: number;
  username: string;
  name: string;
  staffId: number | null;
  customerId: number | null;
  roles: string[];
  perms: string[];
}
declare module 'fastify' {
  interface FastifyRequest {
    user: User | null;
  }
  interface FastifyContextConfig {
    /** 'public', 'staff', 'signed-in', 'customer' or a permission code. Every /api route must set it. */
    access?: string;
  }
}
/** Route option helper: declares who may call the route. */
export const access = (rule: string, rateMax?: number) => ({
  config: { access: rule, ...(rateMax ? { rateLimit: { max: rateMax, timeWindow: '1 minute' } } : {}) },
});

export async function loadUser(db: Db, userId: number): Promise<User | null> {
  const u = await one(
    db,
    `SELECT u.user_id, u.username, u.staff_id, u.customer_id, coalesce(s.staff_name, c.customer_name) AS name,
       ARRAY(SELECT role_name FROM user_role r WHERE r.user_id = u.user_id ORDER BY 1) AS roles,
       ARRAY(SELECT DISTINCT permission_code FROM user_role r JOIN role_permission p USING (role_name)
             WHERE r.user_id = u.user_id ORDER BY 1) AS perms
     FROM user_account u LEFT JOIN staff s USING (staff_id) LEFT JOIN customer c USING (customer_id)
     WHERE u.user_id = $1 AND u.is_active`,
    [userId],
  );
  if (!u) return null;
  return {
    userId: u.user_id, username: u.username, name: u.name, staffId: u.staff_id, customerId: u.customer_id,
    roles: u.roles, perms: u.perms,
  };
}

/**
 * Check a password or PIN with lockout. The attempt is counted *before* the slow hash check, so
 * parallel guesses cannot slip past the limit. Runs outside any transaction so failures always persist.
 */
export async function checkCredential(username: string, secret: string, method: 'Password' | 'PIN', req: FastifyRequest) {
  const name = username.trim().toLowerCase();
  const attempt = await one(
    pool,
    `UPDATE user_account SET
       failed_attempts = CASE WHEN locked_until IS NOT NULL THEN 1 ELSE failed_attempts + 1 END,
       locked_until = CASE WHEN locked_until IS NULL AND failed_attempts + 1 >= ${MAX_ATTEMPTS}
         THEN now() + interval '${LOCK_MINUTES} minutes' END
     WHERE username = $1 AND is_active AND (locked_until IS NULL OR locked_until <= now())
     RETURNING user_id, password_hash, pin_hash, failed_attempts`,
    [name],
  );
  const stored = (method === 'PIN' ? attempt?.pin_hash : attempt?.password_hash) ?? null;
  const ok = (await verifySecret(secret, stored)) && stored !== null;
  await pool.query(
    'INSERT INTO login_history (username, user_id, method, success, ip_address, device) VALUES ($1,$2,$3,$4,$5,$6)',
    [name.slice(0, 80), attempt?.user_id ?? null, method, ok, req.ip, String(req.headers['user-agent'] ?? 'unknown').slice(0, 200)],
  );
  if (ok) {
    await pool.query('UPDATE user_account SET failed_attempts = 0, locked_until = NULL WHERE user_id = $1', [attempt!.user_id]);
    return attempt!.user_id as number;
  }
  if (!attempt && (await one(pool, 'SELECT 1 FROM user_account WHERE username = $1 AND locked_until > now()', [name])))
    throw new HttpError(423, `Account locked after ${MAX_ATTEMPTS} failed attempts. Wait ${LOCK_MINUTES} minutes or ask an administrator.`);
  if (attempt && attempt.failed_attempts >= MAX_ATTEMPTS)
    throw new HttpError(423, `Account locked after ${MAX_ATTEMPTS} failed attempts. Wait ${LOCK_MINUTES} minutes or ask an administrator.`);
  throw new HttpError(401, method === 'PIN' ? 'Incorrect user or PIN' : 'Incorrect username or password');
}

export async function createSession(userId: number) {
  const token = crypto.randomBytes(32).toString('base64url');
  const idle = Number((await settings(pool)).session_idle_minutes);
  await pool.query(`DELETE FROM user_session WHERE expires_at < now()`);
  await pool.query(`INSERT INTO user_session (token_hash, user_id, expires_at) VALUES ($1, $2, now() + $3 * interval '1 minute')`, [
    sha256(token), userId, idle,
  ]);
  return token;
}
export const endSession = (token: string) => pool.query('DELETE FROM user_session WHERE token_hash = $1', [sha256(token)]);

export const cookieOptions = { path: '/', httpOnly: true, sameSite: 'strict' as const, secure: config.cookieSecure };

/** Sensitive actions carry the approving manager's username and PIN. */
export const approvalSchema = z.object({ username: z.string().min(1), pin: z.string().regex(/^\d{4,6}$/, 'PIN must be 4-6 digits') });
export async function requireApproval(req: FastifyRequest, approval: z.infer<typeof approvalSchema> | undefined): Promise<number> {
  if (!approval) throw new HttpError(403, 'Manager PIN approval is required');
  const id = await checkCredential(approval.username, approval.pin, 'PIN', req);
  const user = await loadUser(pool, id);
  if (!user?.perms.includes('approvals.grant')) throw new HttpError(403, 'This user cannot approve sensitive actions');
  return id;
}

export async function audit(db: Db, req: FastifyRequest | null, action: string, entity: string, id: unknown, detail: object = {}, approvedBy: number | null = null) {
  await db.query(
    'INSERT INTO audit_log (user_id, approved_by, action, entity, entity_id, detail, ip_address) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [req?.user?.userId ?? null, approvedBy, action, entity, String(id), JSON.stringify(detail), req?.ip ?? null],
  );
}

export function registerAuth(app: FastifyInstance) {
  app.decorateRequest('user', null);
  // Fail closed: a route without an access rule stops the server from starting.
  app.addHook('onRoute', (route) => {
    if (route.url.startsWith('/api') && !route.config?.access) throw new Error(`Route ${route.url} has no access rule`);
  });
  app.addHook('onRequest', async (req) => {
    const rule = req.routeOptions.config.access;
    if (!rule) return;
    if (!['GET', 'HEAD'].includes(req.method)) {
      const origin = req.headers.origin;
      let sameSite: boolean;
      try {
        sameSite = !origin || new URL(origin).host === req.headers.host;
      } catch {
        sameSite = false;
      }
      if (!sameSite || req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'Cross-site request blocked');
    }
    const token = req.cookies[COOKIE];
    if (token) {
      const s = await one(
        pool,
        `UPDATE user_session SET expires_at = now() + (SELECT value::int FROM app_setting WHERE key = 'session_idle_minutes') * interval '1 minute'
         WHERE token_hash = $1 AND expires_at > now() RETURNING user_id`,
        [sha256(token)],
      );
      if (s) req.user = await loadUser(pool, s.user_id);
    }
    if (rule === 'public') return;
    if (!req.user) throw new HttpError(401, 'Please sign in');
    if (rule === 'signed-in') return;
    if (rule === 'customer' ? req.user.customerId !== null : rule === 'staff' ? req.user.staffId !== null : req.user.perms.includes(rule)) return;
    throw new HttpError(403, 'You do not have permission for this action');
  });
}

export const approvers = (db: Db) =>
  rows(
    db,
    `SELECT DISTINCT u.username, s.staff_name AS name FROM user_account u JOIN staff s USING (staff_id) JOIN user_role USING (user_id)
     JOIN role_permission p USING (role_name) WHERE p.permission_code = 'approvals.grant' AND u.is_active AND u.pin_hash IS NOT NULL ORDER BY 2`,
  );
