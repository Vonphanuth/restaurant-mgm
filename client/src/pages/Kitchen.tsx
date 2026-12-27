import { useState } from 'react';
import { api, useApi, useNow, type Row } from '../api';
import { useFeedback, useSession } from '../session';
import { Empty, Loading, Page, Tabs } from '../ui';

export function Kitchen() {
  const { data, error } = useApi<Row[]>('/api/kds', 'kds', 20);
  const now = useNow(10);
  const [station, setStation] = useState<'All' | 'Hot' | 'Cold' | 'Grill' | 'Bar'>('All');
  const { run } = useFeedback();
  const { can } = useSession();
  if (!data) return <Loading error={error} />;
  const lines = data.filter((l) => station === 'All' || l.station_name === station);
  const tickets = new Map<string, Row[]>();
  for (const l of lines) {
    if (l.status === 'Ready') continue;
    const k = `${l.order_id}-${l.batch_no}`;
    tickets.set(k, [...(tickets.get(k) ?? []), l]);
  }
  const ready = lines.filter((l) => l.status === 'Ready');
  const step = (l: Row, to: 'start' | 'ready') => run(() => api.post(`/api/order-lines/${l.order_detail_id}/${to}`));
  return (
    <Page title="Kitchen display" actions={<Tabs tabs={['All', 'Hot', 'Cold', 'Grill', 'Bar'] as const} value={station} onChange={setStation} />}>
      {error && <p className="alert bad" role="alert">{error}</p>}
      {tickets.size === 0 && <Empty>No orders are waiting. New orders appear here automatically.</Empty>}
      <div className="kds">
        {[...tickets.values()].map((t) => {
          const f = t[0]!;
          const waited = Math.max(0, Math.floor((now - new Date(f.sent_at).getTime()) / 60000));
          const limit = Math.max(...t.map((l) => l.prep_minutes));
          const level = waited >= limit ? 'late' : waited >= limit * 0.7 ? 'soon' : '';
          return (
            <article key={`${f.order_id}-${f.batch_no}`} className={`ticket ${level}`}>
              <header><strong>{f.table_no ? `Table ${f.table_no}` : f.order_type}</strong><span>{f.order_no}{f.batch_no > 1 && ` · added, batch ${f.batch_no}`}</span><b>{waited} min{level === 'late' && ' · LATE'}</b></header>
              <ul>
                {t.map((l) => (
                  <li key={l.order_detail_id}>
                    <div><strong>{l.qty} × {l.item_name}</strong>{l.options && <span>{l.options}</span>}{l.note && <em>Note: {l.note}</em>}{station === 'All' && <small>{l.station_name}</small>}</div>
                    {can('kds.update') && (l.status === 'Sent to Kitchen' ? <button onClick={() => void step(l, 'start')}>Start</button> : <button className="primary" onClick={() => void step(l, 'ready')}>Ready</button>)}
                  </li>
                ))}
              </ul>
            </article>
          );
        })}
      </div>
      {ready.length > 0 && <section><h2>Ready to serve</h2><div className="chips">{ready.map((l) => <span key={l.order_detail_id} className="badge good">{l.table_no ?? l.order_no}: {l.qty} × {l.item_name}</span>)}</div></section>}
    </Page>
  );
}
