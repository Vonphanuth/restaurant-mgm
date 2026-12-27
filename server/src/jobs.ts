import { one, pool, rows, settings, tx } from './db.js';
import { notify, publish } from './events.js';
import { eodText } from './reports.js';
import { syncReservations } from './reservations.js';
import { refreshAll } from './stock.js';

let lastDaily = '';
async function tick() {
  await tx(syncReservations);
  const t = await one(pool, `SELECT current_date AS day, (current_date - 1)::text AS yesterday`);
  if (t!.day === lastDaily) return;
  // First run of the day: expired stock may have made items unavailable; report yesterday to the owner.
  await tx(async (db) => {
    await refreshAll(db);
    const s = await settings(db);
    const soon = await rows(db, `SELECT ingredient_id, ingredient_name, next_expiry FROM ingredient_stock WHERE next_expiry <= current_date + $1::int`, [Number(s.expiry_alert_days)]);
    for (const x of soon) await notify(db, 'Expiry', `${x.ingredient_name} has stock expiring on ${x.next_expiry}`, `expiry:${x.ingredient_id}:${x.next_expiry}`, true);
    await notify(db, 'End of Day', await eodText(db, t!.yesterday), `eod:${t!.yesterday}`, true);
  });
  publish('inventory', 'menu');
  lastDaily = t!.day;
}
export function startJobs() {
  const run = () => tick().catch((e: Error) => console.error('Scheduled job failed:', e.message));
  void run();
  return setInterval(run, 30_000);
}
