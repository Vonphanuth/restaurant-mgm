import fs from 'node:fs';
import path from 'node:path';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyError } from 'fastify';
import { ZodError } from 'zod';
import { registerAuth } from './auth.js';
import { config } from './config.js';
import { HttpError, pool } from './db.js';
import { closeClients } from './events.js';
import { startJobs } from './jobs.js';
import { migrate } from './migrate.js';
import billing from './routes/billing.js';
import inventory from './routes/inventory.js';
import menu from './routes/menu.js';
import orders from './routes/orders.js';
import publicRoutes from './routes/public.js';
import reports from './routes/reports.js';
import reservations from './routes/reservations.js';
import session from './routes/session.js';
import staff from './routes/staff.js';
import { seed } from './seed.js';

const PG_ERRORS: Record<string, [number, string]> = {
  '23505': [409, 'This record already exists'],
  '23P01': [409, 'That table is already booked for this time'],
  '23503': [409, 'A linked record is missing or still in use'],
  '23514': [400, 'A value is outside the allowed range'],
  '22P02': [400, 'Invalid value'],
  '22003': [400, 'Number is too large'],
  '40P01': [409, 'Someone else is updating this. Please try again.'],
};

export async function buildApp() {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'warn' }, bodyLimit: 256 * 1024 });
  app.setErrorHandler((err: FastifyError & { code?: string }, req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message });
    if (err instanceof ZodError) {
      const i = err.issues[0]!;
      const field = i.path.filter((p) => typeof p === 'string').at(-1);
      return reply.code(400).send({ error: field ? `${String(field)}: ${i.message}` : i.message });
    }
    if (err.code === '23505' && 'constraint' in err && err.constraint === 'unique_transaction_ref')
      return reply.code(409).send({ error: 'This transaction reference was already used for another payment' });
    const pgError = err.code ? PG_ERRORS[err.code] : undefined;
    if (pgError) return reply.code(pgError[0]).send({ error: pgError[1] });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.statusCode === 429 ? 'Too many requests. Please wait a minute.' : err.message });
    req.log.error(err);
    return reply.code(500).send({ error: 'Something went wrong. Please try again.' });
  });
  app.addHook('onSend', async (req, reply) => {
    reply.headers({
      'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin',
      'content-security-policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
    });
    if (req.url.startsWith('/api')) reply.header('cache-control', 'no-store');
  });
  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  registerAuth(app);
  for (const r of [session, menu, orders, reservations, billing, inventory, staff, reports, publicRoutes]) await app.register(r);

  fs.mkdirSync(config.uploadDir, { recursive: true });
  await app.register(fastifyStatic, { root: config.uploadDir, prefix: '/uploads/', decorateReply: false, index: false });
  const hasClient = fs.existsSync(path.join(config.clientDir, 'index.html'));
  if (hasClient) await app.register(fastifyStatic, { root: config.clientDir, wildcard: false });
  app.setNotFoundHandler((req, reply) => {
    if (hasClient && req.method === 'GET' && !/^\/(api|uploads|assets)\//.test(req.url)) return reply.header('cache-control', 'no-cache').sendFile('index.html');
    return reply.code(404).send({ error: 'Not found' });
  });
  return app;
}

if (!config.databaseUrl) throw new Error('DATABASE_URL is not set');
const app = await buildApp();
await migrate();
await seed(process.env.SEED_DEMO === 'true');
const jobs = startJobs();
await app.listen({ port: config.port, host: config.host });
console.log(`Restaurant MGM is listening on port ${config.port}`);

for (const sig of ['SIGTERM', 'SIGINT'] as const)
  process.on(sig, () => {
    clearInterval(jobs);
    closeClients();
    void app.close().then(() => pool.end()).then(() => process.exit(0));
  });
