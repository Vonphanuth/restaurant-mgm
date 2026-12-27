import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, time, usd, useApi, useNow, type Row } from '../api';
import { useFeedback, useSession } from '../session';
import { Badge, Dialog, Field, Loading, Page, tone } from '../ui';

const STATUSES = ['Available', 'Reserved', 'Occupied', 'Waiting for Bill', 'Cleaning', 'Out of Service'];
const mins = (d: string, now: number) => Math.max(0, Math.floor((now - new Date(d).getTime()) / 60000));

export function Floor() {
  const { data, error } = useApi<{ zones: Row[]; tables: Row[] }>('/api/tables', 'tables orders reservations', 30);
  const now = useNow();
  const [filter, setFilter] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<Row | null>(null);
  const [cards, setCards] = useState(false);
  const { can } = useSession();
  const navigate = useNavigate();
  if (!data) return <Loading error={error} />;
  const table = data.tables.find((t) => t.table_no === selected);
  const tap = (t: Row) => {
    const main = t.merged_into ? data.tables.find((x) => x.table_no === t.merged_into)! : t;
    if (main.order_id && !main.pending_lines) navigate(`/orders/${main.order_id}`);
    else setSelected(main.table_no);
  };
  return (
    <Page title="Tables" actions={<>
      <button onClick={() => setCards(true)}>Table QR cards</button>
      {can('tables.edit') && <button onClick={() => setEditing({})}>Add table</button>}
    </>}>
      <div className="chips" role="group" aria-label="Filter by status">
        <button aria-pressed={!filter} onClick={() => setFilter(null)}>All {data.tables.length}</button>
        {STATUSES.map((s) => <button key={s} aria-pressed={filter === s} className={tone(s)} onClick={() => setFilter(filter === s ? null : s)}>{s} {data.tables.filter((t) => t.table_status === s).length}</button>)}
      </div>
      {data.zones.map((z) => {
        const list = data.tables.filter((t) => t.zone_id === z.zone_id && (!filter || t.table_status === filter));
        return list.length > 0 && (
          <section key={z.zone_id}>
            <h2>{z.zone_name}</h2>
            <div className="floor">
              {list.map((t) => (
                <button key={t.table_no} className={`table-tile ${tone(t.table_status)}`} onClick={() => tap(t)}>
                  <span className="top"><strong>{t.table_no}</strong><small>{t.capacity} seats</small></span>
                  <span>{t.merged_into ? `Merged into ${t.merged_into}` : t.table_status}</span>
                  {t.order_id && <span className="fine">{t.guest_count} guests · {mins(t.order_date, now)} min · {usd(t.subtotal)}</span>}
                  {t.pending_lines > 0 && <b className="flag">Approve guest order</b>}
                  {t.ready_lines > 0 && <b className="flag good">{t.ready_lines} ready to serve</b>}
                  {!t.order_id && t.next_reservation && <span className="fine">{time(t.next_reservation.starts_at)} {t.next_reservation.name}, {t.next_reservation.guests} guests</span>}
                </button>
              ))}
            </div>
          </section>
        );
      })}
      {table && <TableDialog key={table.table_no} table={table} tables={data.tables} onClose={() => setSelected(null)} onEdit={() => { setEditing(table); setSelected(null); }} />}
      {editing && <TableEditor table={editing} zones={data.zones} onClose={() => setEditing(null)} />}
      {cards && <QrCards tables={data.tables} onClose={() => setCards(false)} />}
    </Page>
  );
}
function TableDialog({ table: t, tables, onClose, onEdit }: { table: Row; tables: Row[]; onClose: () => void; onEdit: () => void }) {
  const { run } = useFeedback();
  const { can } = useSession();
  const navigate = useNavigate();
  const [guests, setGuests] = useState(Math.min(2, t.capacity));
  const [others, setOthers] = useState<string[]>([]);
  const act = async (fn: () => Promise<unknown>, msg?: string) => { if (await run(fn, msg)) onClose(); };
  const setStatus = (status: string) => act(() => api.post(`/api/tables/${t.table_no}/status`, { status }));
  const merged = tables.filter((x) => x.merged_into === t.table_no);
  const mergeable = tables.filter((x) => x.table_no !== t.table_no && !x.merged_into && ['Available', 'Occupied'].includes(x.table_status));
  return (
    <Dialog title={`Table ${t.table_no}`} onClose={onClose}>
      <div className="stack">
        <p><Badge s={t.table_status} /> {t.zone_name}, {t.capacity} seats, {t.table_type}{t.min_spend > 0 && `, minimum spend ${usd(t.min_spend)}`}{t.room_charge > 0 && `, room charge ${usd(t.room_charge)}`}</p>
        {t.order_id && <button className="primary big" onClick={() => navigate(`/orders/${t.order_id}`)}>{t.pending_lines ? 'Review guest order' : 'Open order'}</button>}
        {t.table_status === 'Available' && can('orders.add') && (
          <form className="row" onSubmit={(e) => { e.preventDefault(); void run(async () => { const o = await api.post('/api/orders', { type: 'Dine-in', tableNo: t.table_no, guests }); navigate(`/orders/${o.order_id}`); }); }}>
            <Field label="Guests"><input type="number" min={1} max={200} required value={guests} onChange={(e) => setGuests(Number(e.target.value))} autoFocus /></Field>
            <button className="primary big">Seat guests</button>
          </form>
        )}
        {t.table_status === 'Reserved' && t.next_reservation && (
          <button className="primary big" onClick={() => void run(async () => { const o = await api.post(`/api/reservations/${t.next_reservation.id}/seat`); navigate(`/orders/${o.order_id}`); })}>Seat {t.next_reservation.name} ({time(t.next_reservation.starts_at)})</button>
        )}
        {t.table_status === 'Cleaning' && <button className="primary big" onClick={() => void setStatus('Available')}>Cleaning done, table is ready</button>}
        {merged.length > 0 && <button onClick={() => void act(() => api.post(`/api/tables/${t.table_no}/split`), 'Tables split')}>Split off {merged.map((m) => m.table_no).join(', ')}</button>}
        {['Available', 'Occupied'].includes(t.table_status) && mergeable.length > 0 && (
          <details>
            <summary>Merge other tables into {t.table_no}</summary>
            <div className="chips">{mergeable.map((m) => <button key={m.table_no} type="button" aria-pressed={others.includes(m.table_no)} onClick={() => setOthers(others.includes(m.table_no) ? others.filter((x) => x !== m.table_no) : [...others, m.table_no])}>{m.table_no}{m.order_id ? ' (has order)' : ''}</button>)}</div>
            <button disabled={!others.length} onClick={() => void act(() => api.post(`/api/tables/${t.table_no}/merge`, { others }), 'Tables merged')}>Merge {others.join(', ')}</button>
          </details>
        )}
        <div className="row">
          {t.table_status === 'Available' && <button onClick={() => void setStatus('Out of Service')}>Mark out of service</button>}
          {t.table_status === 'Out of Service' && <button onClick={() => void setStatus('Available')}>Return to service</button>}
          {can('tables.edit') && <button onClick={onEdit}>Edit table</button>}
        </div>
      </div>
    </Dialog>
  );
}

function TableEditor({ table: t, zones, onClose }: { table: Row; zones: Row[]; onClose: () => void }) {
  const { run } = useFeedback();
  const [f, setF] = useState({ no: t.table_no ?? '', zoneId: t.zone_id ?? zones[0]?.zone_id, capacity: t.capacity ?? 4, tableType: t.table_type ?? 'Standard', minSpend: t.min_spend ?? 0, roomCharge: t.room_charge ?? 0 });
  const [zone, setZone] = useState('');
  return (
    <Dialog title={t.table_no ? `Edit table ${t.table_no}` : 'Add table'} onClose={onClose}>
      <form className="grid2" onSubmit={async (e) => { e.preventDefault(); const { no, ...rest } = f; if (await run(() => api.put(`/api/tables/${encodeURIComponent(no)}`, rest), 'Table saved')) onClose(); }}>
        <Field label="Table number"><input required maxLength={8} disabled={Boolean(t.table_no)} value={f.no} onChange={(e) => setF({ ...f, no: e.target.value })} /></Field>
        <Field label="Zone"><select value={f.zoneId} onChange={(e) => setF({ ...f, zoneId: Number(e.target.value) })}>{zones.map((z) => <option key={z.zone_id} value={z.zone_id}>{z.zone_name}</option>)}</select></Field>
        <Field label="Seats"><input type="number" min={1} max={100} required value={f.capacity} onChange={(e) => setF({ ...f, capacity: Number(e.target.value) })} /></Field>
        <Field label="Type"><select value={f.tableType} onChange={(e) => setF({ ...f, tableType: e.target.value })}>{['Standard', 'Booth', 'Round Table', 'Private Room'].map((x) => <option key={x}>{x}</option>)}</select></Field>
        <Field label="Minimum spend (USD)"><input type="number" min={0} step="0.01" value={f.minSpend} onChange={(e) => setF({ ...f, minSpend: Number(e.target.value) })} /></Field>
        <Field label="Room charge (USD)"><input type="number" min={0} step="0.01" value={f.roomCharge} onChange={(e) => setF({ ...f, roomCharge: Number(e.target.value) })} /></Field>
        <button className="primary span">Save table</button>
      </form>
      <form className="row top-gap" onSubmit={(e) => { e.preventDefault(); void run(async () => { await api.post('/api/zones', { name: zone }); setZone(''); }, 'Zone added'); }}>
        <Field label="New zone name"><input required maxLength={60} value={zone} onChange={(e) => setZone(e.target.value)} /></Field><button>Add zone</button>
      </form>
    </Dialog>
  );
}

function QrCards({ tables, onClose }: { tables: Row[]; onClose: () => void }) {
  const [no, setNo] = useState(tables[0]?.table_no as string);
  const { data } = useApi(`/api/tables/${encodeURIComponent(no)}/qr?origin=${encodeURIComponent(location.origin)}`);
  const { restaurant } = useSession();
  return (
    <Dialog title="Table QR card" onClose={onClose}>
      <div className="stack">
        <Field label="Table"><select value={no} onChange={(e) => setNo(e.target.value)}>{tables.map((t) => <option key={t.table_no}>{t.table_no}</option>)}</select></Field>
        {data && <div className="qr-card print-area"><h3>{restaurant}</h3><img src={data.image} alt={`QR code for table ${data.tableNo}`} width={260} height={260} /><strong>Table {data.tableNo}</strong><p>Scan to see the menu and order</p></div>}
        {data && <p className="fine">Opens {data.url.split('/menu/')[0]}. Guests must be able to reach this address, so open this page using the restaurant network address before printing.</p>}
        <button className="primary" onClick={() => window.print()}>Print card</button>
      </div>
    </Dialog>
  );
}
