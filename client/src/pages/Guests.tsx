import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, dateTime, localToIso, nowLocal, time, today, usd, useApi, type Row } from '../api';
import { useFeedback, useSession } from '../session';
import { Badge, Dialog, Field, Loading, Page, Table } from '../ui';

export function Reservations() {
  const [date, setDate] = useState('');
  const { data, error } = useApi<Row[]>(`/api/reservations${date ? `?date=${date}` : ''}`, 'reservations');
  const [adding, setAdding] = useState(false);
  const { run } = useFeedback();
  const { can } = useSession();
  const navigate = useNavigate();
  const set = (r: Row, status: string) => run(() => api.post(`/api/reservations/${r.reservation_id}/status`, { status }), `Reservation ${status.toLowerCase()}`);
  const edit = can('reservations.edit');
  return (
    <Page title="Reservations" actions={<>
      <button aria-pressed={!date} onClick={() => setDate('')}>Upcoming</button><button aria-pressed={date === today()} onClick={() => setDate(today())}>Today</button>
      <input type="date" aria-label="Show date" value={date} onChange={(e) => setDate(e.target.value)} />{edit && <button className="primary" onClick={() => setAdding(true)}>New reservation</button>}</>}>
      {!data ? <Loading error={error} /> : <Table rows={data} keyOf={(r) => r.reservation_id} empty="No reservations for this period." cols={[
        { label: 'Time', cell: (r) => <><strong>{dateTime(r.starts_at)}</strong><br /><small>until {time(r.ends_at)}</small></> }, { label: 'Name', cell: (r) => <>{r.customer_name}<br /><small>{r.phone}</small></> },
        { label: 'Table', cell: (r) => r.table_no }, { label: 'Guests', num: true, cell: (r) => r.guest_count }, { label: 'Source', cell: (r) => r.source }, { label: 'Note', cell: (r) => <>{r.note}{r.deposit > 0 && <small> Deposit {usd(r.deposit)}</small>}</> }, { label: 'Status', cell: (r) => <Badge s={r.status} /> },
        { label: '', cell: (r) => edit && ['Pending', 'Confirmed'].includes(r.status) && <div className="row">
          {r.status === 'Pending' && <button className="primary" onClick={() => void set(r, 'Confirmed')}>Confirm</button>}
          {r.status === 'Confirmed' && <button className="primary" onClick={() => void run(async () => { const o = await api.post(`/api/reservations/${r.reservation_id}/seat`); if (can('orders.view')) navigate(`/orders/${o.order_id}`); }, 'Guests seated')}>Seat</button>}
          <button onClick={() => void set(r, 'Cancelled')}>Cancel</button></div> },
      ]} />}
      {adding && <NewReservation onClose={() => setAdding(false)} />}
    </Page>
  );
}
function NewReservation({ onClose }: { onClose: () => void }) {
  const { run } = useFeedback();
  const [f, setF] = useState({ name: '', phone: '', at: nowLocal(120).slice(0, 14) + '00', guests: 2, tableNo: '', source: 'Phone', note: '', deposit: '' });
  const { data: free } = useApi<Row[]>(f.at && f.guests ? `/api/reservations/free?at=${encodeURIComponent(localToIso(f.at))}&guests=${f.guests}` : null, 'reservations');
  return (
    <Dialog title="New reservation" onClose={onClose}>
      <form className="grid2" onSubmit={async (e) => {
        e.preventDefault();
        if (await run(() => api.post('/api/reservations', { name: f.name, phone: f.phone, startsAt: localToIso(f.at), guests: f.guests, tableNo: f.tableNo || null, source: f.source, note: f.note, deposit: Number(f.deposit) || 0 }), 'Reservation confirmed')) onClose();
      }}>
        <Field label="Name"><input required autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Phone"><input type="tel" required value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></Field>
        <Field label="Date and time"><input type="datetime-local" required min={nowLocal()} value={f.at} onChange={(e) => setF({ ...f, at: e.target.value, tableNo: '' })} /></Field>
        <Field label="Guests"><input type="number" required min={1} max={100} value={f.guests} onChange={(e) => setF({ ...f, guests: Number(e.target.value), tableNo: '' })} /></Field>
        <Field label="Table" hint={free ? `${free.length} free at this time` : undefined}><select value={f.tableNo} onChange={(e) => setF({ ...f, tableNo: e.target.value })}><option value="">Best available</option>{free?.map((t) => <option key={t.table_no} value={t.table_no}>{t.table_no}, {t.capacity} seats, {t.zone_name}</option>)}</select></Field>
        <Field label="Source"><select value={f.source} onChange={(e) => setF({ ...f, source: e.target.value })}>{['Phone', 'Walk-in', 'Telegram', 'Facebook', 'Website'].map((s) => <option key={s}>{s}</option>)}</select></Field>
        <Field label="Deposit (USD)"><input type="number" min={0} step="0.01" value={f.deposit} onChange={(e) => setF({ ...f, deposit: e.target.value })} /></Field>
        <Field label="Special requests"><input placeholder="Birthday, child seat, window" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
        <button className="primary big span">Confirm reservation</button>
      </form>
    </Dialog>
  );
}

export function Customers() {
  const [search, setSearch] = useState('');
  const { data, error, reload } = useApi<Row[]>(`/api/customers?search=${encodeURIComponent(search)}`);
  const [open, setOpen] = useState<number | null>(null);
  const [editing, setEditing] = useState<Row | null>(null);
  const { can } = useSession();
  return (
    <Page title="Customers" actions={<><input type="search" aria-label="Search by name or phone" placeholder="Name or phone" value={search} onChange={(e) => setSearch(e.target.value)} />{can('customers.edit') && <button className="primary" onClick={() => setEditing({})}>Add customer</button>}</>}>
      {!data ? <Loading error={error} /> : <Table rows={data} keyOf={(c) => c.customer_id} empty="No customers match." cols={[
        { label: 'Customer', cell: (c) => <><button className="link" onClick={() => setOpen(c.customer_id)}>{c.customer_name}</button><br /><small>{c.customer_code}</small></> }, { label: 'Phone', cell: (c) => c.phone }, { label: 'Tier', cell: (c) => c.tier_name },
        { label: 'Points', num: true, cell: (c) => c.points }, { label: 'Orders', num: true, cell: (c) => c.order_count }, { label: 'Total spent', num: true, cell: (c) => usd(c.total_spent) }, { label: '', cell: (c) => can('customers.edit') && <button onClick={() => setEditing(c)}>Edit</button> },
      ]} />}
      {open && <CustomerDialog id={open} onClose={() => setOpen(null)} />}
      {editing && <CustomerForm c={editing} onClose={() => { setEditing(null); reload(); }} />}
    </Page>
  );
}
function CustomerDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const { data, error } = useApi(`/api/customers/${id}`);
  return (
    <Dialog title={data?.customer_name ?? 'Customer'} onClose={onClose} wide>
      {!data ? <Loading error={error} /> : <div className="stack">
        <p>{data.tier_name} member with {data.discount_pct}% discount, {data.points} points, {usd(data.total_spent)} spent. {data.telegram && `Telegram ${data.telegram}. `}{data.email}</p>
        <h3>Favourite dishes</h3><p>{(data.favourites as Row[]).map((x) => `${x.item_name} (${x.qty})`).join(', ') || 'No orders yet'}</p>
        <h3>Order history</h3><Table rows={data.orders} keyOf={(o) => o.order_id} cols={[{ label: 'Order', cell: (o) => o.order_no }, { label: 'Date', cell: (o) => dateTime(o.order_date) }, { label: 'Type', cell: (o) => o.order_type }, { label: 'Status', cell: (o) => <Badge s={o.order_status} /> }, { label: 'Items total', num: true, cell: (o) => usd(o.subtotal) }]} />
      </div>}
    </Dialog>
  );
}
function CustomerForm({ c, onClose }: { c: Row; onClose: () => void }) {
  const { run } = useFeedback();
  const [f, setF] = useState({ name: c.customer_name ?? '', phone: c.phone ?? '', telegram: c.telegram ?? '', email: c.email ?? '', birthDate: c.birth_date ?? '' });
  return (
    <Dialog title={c.customer_id ? 'Edit customer' : 'Add customer'} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (await run(() => (c.customer_id ? api.put(`/api/customers/${c.customer_id}`, f) : api.post('/api/customers', f)), 'Customer saved')) onClose(); }}>
        <Field label="Name"><input required autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Phone"><input type="tel" required value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></Field>
        <Field label="Telegram"><input value={f.telegram} onChange={(e) => setF({ ...f, telegram: e.target.value })} /></Field>
        <Field label="Email"><input type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></Field>
        <Field label="Date of birth"><input type="date" value={f.birthDate} onChange={(e) => setF({ ...f, birthDate: e.target.value })} /></Field>
        <button className="primary">Save customer</button>
      </form>
    </Dialog>
  );
}
