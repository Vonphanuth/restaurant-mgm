import { useState } from 'react';
import { Link } from 'react-router-dom';
import { khr, today, toKhr, usd, useApi, type Row } from '../api';
import { RankChart, ShareChart, TimeChart } from '../charts';
import { useSession } from '../session';
import { Field, Loading, Page, Table } from '../ui';

const int = (n: number) => String(Math.round(n * 10) / 10);
function Delta({ now, then, label }: { now: number; then: number; label: string }) {
  if (!then) return <li>{label}: no sales to compare</li>;
  const p = Math.round(((now - then) / then) * 100);
  return <li>{p >= 0 ? '▲' : '▼'} {Math.abs(p)}% against {label}</li>;
}
export function Dashboard() {
  const { data: d, error } = useApi('/api/dashboard', 'dashboard orders billing', 30);
  const { rate } = useSession();
  if (!d) return <Loading error={error} />;
  const tables = (s: string) => (d.tables as Row[]).find((t) => t.status === s)?.n ?? 0;
  const chart = (rows: Row[], k: string, v: string) => rows.map((r) => ({ label: String(r[k]), value: Number(r[v]) }));
  return (
    <Page title="Today" actions={<Link className="button" to="/reports">Open reports</Link>}>
      <div className="stats">
        <section className="stat hero"><h2>Revenue</h2><strong>{usd(d.today)}</strong><p>{toKhr(d.today, rate)}</p><ul><Delta now={d.today} then={d.yesterday} label="yesterday at this time" /><Delta now={d.today} then={d.last_week} label="last week" /><Delta now={d.today} then={d.last_month} label="last month" /></ul></section>
        <section className="stat"><h2>Orders</h2><strong>{d.orders}</strong><p>{d.guests} guests</p></section>
        <section className="stat"><h2>Tables in use</h2><strong>{tables('Occupied') + tables('Waiting for Bill')}</strong><p>{tables('Available')} available, {tables('Reserved')} reserved, {tables('Cleaning')} cleaning</p></section>
        <section className="stat"><h2>Table turnover</h2><strong>{int(d.turnover ?? 0)}×</strong><p>{d.peakHour === null ? 'No peak hour yet' : `Busiest hour is ${d.peakHour}:00`}</p></section>
      </div>
      <div className="charts">
        <section className="panel"><h2>Revenue, last 14 days</h2><TimeChart kind="line" name="Revenue by day" fmt={usd} data={(d.daily as Row[]).map((x) => ({ label: x.day.slice(5), value: x.total }))} /></section>
        <section className="panel"><h2>Orders by hour, today</h2><TimeChart kind="bar" name="Orders by hour" fmt={int} data={(d.hourly as Row[]).map((x) => ({ label: `${x.hour}:00`, value: x.orders }))} /></section>
        <section className="panel"><h2>Best sellers, last 7 days</h2><RankChart fmt={int} data={chart(d.top, 'item_name', 'qty')} /></section>
        <section className="panel"><h2>Slow sellers, last 7 days</h2><RankChart fmt={int} data={chart(d.slow, 'item_name', 'qty')} /></section>
        <section className="panel"><h2>Payments, last 7 days</h2><ShareChart fmt={usd} order={['Cash', 'KHQR and mobile', 'Card and other']} data={chart(d.payments, 'name', 'total')} /></section>
        <section className="panel"><h2>Order types, last 7 days</h2><ShareChart fmt={int} order={['Dine-in', 'Takeaway', 'Delivery']} data={chart(d.types, 'name', 'total')} /></section>
      </div>
      <section className="panel"><h2>Stock needing attention</h2><Table rows={d.low} keyOf={(x) => x.ingredient_name} empty="Stock levels are fine." cols={[{ label: 'Ingredient', cell: (x) => x.ingredient_name }, { label: 'On hand', num: true, cell: (x) => `${x.on_hand} ${x.unit}` }, { label: 'Minimum', num: true, cell: (x) => x.min_level }, { label: 'Next expiry', cell: (x) => x.next_expiry }]} /></section>
    </Page>
  );
}

export function Reports() {
  const { data: list, error } = useApi<Row[]>('/api/reports');
  const { can } = useSession();
  const [id, setId] = useState('sales');
  const [f, setF] = useState({ from: today(-29), to: today() });
  const q = `from=${f.from}&to=${f.to}`;
  const { data, error: failed, stale } = useApi<{ title: string; columns: Row[]; rows: Row[] }>(`/api/reports/${id}?${q}`);
  if (!list) return <Loading error={error} />;
  const monthStart = today().slice(0, 8) + '01';
  const lastEnd = new Date(Date.parse(`${monthStart}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const presets: [string, string, string][] = [['Today', today(), today()], ['Last 7 days', today(-6), today()], ['Last 30 days', today(-29), today()], ['This month', monthStart, today()], ['Last month', lastEnd.slice(0, 8) + '01', lastEnd]];
  const show = (v: unknown, kind?: string) => (v === null || v === undefined ? '' : kind === 'usd' ? usd(Number(v)) : kind === 'khr' ? khr(Number(v)) : kind === 'pct' ? `${v}%` : String(v));
  return (
    <Page title="Reports" actions={can('reports.export') && <><a className="button" href={`/api/reports/${id}/csv?${q}`}>Export CSV for Excel</a><a className="button" href={`/api/reports/${id}/pdf?${q}`}>Export PDF</a></>}>
      <div className="row">
        <Field label="Report"><select value={id} onChange={(e) => setId(e.target.value)}>{list.map((r) => <option key={r.id} value={r.id}>{r.title}</option>)}</select></Field>
        <Field label="From"><input type="date" value={f.from} onChange={(e) => e.target.value && setF({ ...f, from: e.target.value })} /></Field><Field label="To"><input type="date" value={f.to} onChange={(e) => e.target.value && setF({ ...f, to: e.target.value })} /></Field>
        <div className="chips">{presets.map(([n, from, to]) => <button key={n} aria-pressed={f.from === from && f.to === to} onClick={() => setF({ from, to })}>{n}</button>)}</div>
      </div>
      {failed && <p className="alert bad" role="alert">{failed}</p>}
      {data ? <div className={stale ? 'stale' : ''}><h2>{data.title}</h2>
        {data.title === 'Daily Sales' && data.rows.length > 1 && !stale && <TimeChart kind="line" name="Total by day" fmt={usd} data={data.rows.map((r) => ({ label: String(r.day).slice(5), value: Number(r.total) }))} />}
        <Table rows={data.rows.map((r, i) => ({ ...r, _i: i }))} keyOf={(r) => r._i} empty="No data for this period." cols={data.columns.map((c) => ({ label: c.label, num: Boolean(c.kind), cell: (r: Row) => show(r[c.key], c.kind) }))} />
        {data.title.startsWith('Monthly VAT') && <p className="fine">Output VAT only. Check the figures with your accountant before filing with the General Department of Taxation.</p>}</div> : <Loading />}
    </Page>
  );
}
