import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { access, audit } from '../auth.js';
import { bad, HttpError, pool } from '../db.js';
import { tablePdf, toCsv } from '../pdf.js';
import { dashboard, REPORTS, runReport } from '../reports.js';
import { date, query, strParam } from './util.js';

export default async function (app: FastifyInstance) {
  app.get('/api/dashboard', access('reports.view'), () => dashboard(pool));
  app.get('/api/reports', access('reports.view'), async () => Object.entries(REPORTS).map(([id, r]) => ({ id, title: r.title })));
  const load = async (req: Parameters<typeof strParam>[0]) => {
    const name = strParam(req, 'name');
    const report = Object.hasOwn(REPORTS, name) ? REPORTS[name] : undefined;
    if (!report) throw new HttpError(404, 'Report not found');
    const q = query(req, z.object({ from: date, to: date }));
    if (q.to < q.from) throw bad('The end date must not be before the start date');
    if (Date.parse(q.to) - Date.parse(q.from) > 400 * 86_400_000) throw bad('Choose a period of 400 days or less');
    return { name, report, ...q, data: await runReport(pool, report, q.from, q.to) };
  };
  app.get('/api/reports/:name', access('reports.view'), async (req) => {
    const r = await load(req);
    return { title: r.report.title, columns: r.report.columns, rows: r.data };
  });
  for (const format of ['csv', 'pdf'] as const)
    app.get(`/api/reports/:name/${format}`, access('reports.export'), async (req, reply) => {
      const r = await load(req);
      await audit(pool, req, 'Export report', 'Report', r.name, { from: r.from, to: r.to, format });
      reply.header('content-disposition', `attachment; filename="${r.name}-${r.from}-to-${r.to}.${format}"`);
      if (format === 'csv') return reply.type('text/csv; charset=utf-8').send(toCsv(r.report.columns, r.data));
      return reply.type('application/pdf').send(await tablePdf(r.report.title, `${r.from} to ${r.to}`, r.report.columns, r.data));
    });
}
