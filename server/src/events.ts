import type { ServerResponse } from 'node:http';
import { config } from './config.js';
import { pool, type Db } from './db.js';

/** Live updates: clients receive only topic names, then refetch through the permission-checked API. */
const clients = new Set<ServerResponse>();
export function subscribe(res: ServerResponse) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  res.write('retry: 3000\n\n');
  clients.add(res);
  res.on('close', () => clients.delete(res));
}
export function publish(...topics: string[]) {
  for (const c of clients) c.write(`data: ${JSON.stringify(topics)}\n\n`);
}
setInterval(() => clients.forEach((c) => c.write(': ping\n\n')), 25_000).unref();
export const closeClients = () => clients.forEach((c) => c.end());

export async function telegram(text: string) {
  if (!config.telegramToken || !config.telegramChatId) return;
  try {
    const r = await fetch(`https://api.telegram.org/bot${config.telegramToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: config.telegramChatId, text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) console.error('Telegram rejected the message:', r.status);
  } catch {
    console.error('Telegram is unreachable'); // never log the URL: it contains the bot token
  }
}

/** Store an in-app notification once per dedupe key; optionally mirror it to Telegram. */
export async function notify(db: Db, kind: string, message: string, dedupeKey: string | null = null, toTelegram = false) {
  const r = await db.query('INSERT INTO notification (kind, message, dedupe_key) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [kind, message, dedupeKey]);
  if (!r.rowCount) return;
  publish('notifications');
  if (toTelegram) void telegram(message);
}
export const recentNotifications = () =>
  pool.query(`SELECT notification_id, kind, message, created_at FROM notification WHERE created_at > now() - interval '2 days' ORDER BY notification_id DESC LIMIT 40`);
