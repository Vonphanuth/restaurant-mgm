import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, dateTime, localToIso, nowLocal, toKhr, usd, useApi, type Row } from '../api';
import { useFeedback, useSession } from '../session';
import { Badge, Dialog, Empty, Field, Loading, Table, Tabs } from '../ui';
import { ItemDialog, lineTotal, type CartLine } from './cart';

function GuestPage({ title, children }: { title: string; children: ReactNode }) {
  const { restaurant } = useSession();
  return (
    <div className="guest">
      <header><strong>{restaurant}</strong><nav aria-label="Guest"><Link to="/order-online">Order</Link><Link to="/reserve">Book a table</Link><Link to="/account">Account</Link></nav></header>
      <main><h1>{title}</h1>{children}</main>
    </div>
  );
}

/** Used for the table QR menu (/menu/:token) and for website orders (/order-online). */
export function GuestMenu() {
  const { token } = useParams();
  const { data: menu, error } = useApi<Row & { items: Row[] }>('/api/public/menu');
  const { data: table, error: tableError, reload } = useApi(token ? `/api/public/table/${encodeURIComponent(token)}` : null, '', 10);
  const [cart, setCart] = useState<CartLine[]>([]);
  const [picking, setPicking] = useState<Row | null>(null);
  const [review, setReview] = useState(false);
  const { run, toast } = useFeedback();
  const navigate = useNavigate();
  const [f, setF] = useState({ type: 'Takeaway' as 'Takeaway' | 'Delivery', name: '', phone: '', address: '', note: '' });
  if (tableError && !table) return <GuestPage title="Menu"><p className="alert bad">{tableError}. Please scan the QR code on your table again.</p></GuestPage>;
  if (!menu || (token && !table)) return <GuestPage title="Menu"><Loading error={error} /></GuestPage>;
  const total = cart.reduce((s, l) => s + lineTotal(l), 0);
  const items = () => cart.map(({ menuItemId, qty, optionIds, note }) => ({ menuItemId, qty, optionIds, note }));
  const add = (l: CartLine) => { setCart((c) => [...c, l]); setPicking(null); toast(`${l.name} added`); };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    await run(async () => {
      if (token) {
        const r = await api.post(`/api/public/table/${encodeURIComponent(token)}/order`, { items: items() });
        toast(r.needsApproval ? 'Order received. Our staff will confirm it shortly.' : 'Order sent to the kitchen.');
        reload();
      } else {
        const r = await api.post('/api/public/orders', { ...f, items: items() });
        navigate(`/track/${r.code}`);
      }
      setCart([]);
      setReview(false);
    });
  };
  const categories = [...new Set(menu.items.map((m) => m.category_name as string))];
  const extra = [menu.service > 0 && token && `${menu.service}% service charge`, menu.vat > 0 && `${menu.vat}% VAT`].filter(Boolean).join(' and ');
  return (
    <GuestPage title={token ? `Table ${table!.tableNo}` : 'Order online'}>
      {table?.order && <section className="panel"><header className="row between"><h2>Your order</h2><Badge s={table.order.status} /></header>
        <ul className="lines compact">{(table.order.lines as Row[]).map((l) => <li key={l.order_detail_id}><div>{l.qty} × {l.item_name}{l.options && <small>{l.options}</small>}</div><Badge s={l.status} /></li>)}</ul><p>{usd(table.order.subtotal)} so far</p></section>}
      <nav className="chips" aria-label="Menu categories">{categories.map((c) => <a key={c} className="button" href={`#${c.replace(/\W/g, '-')}`}>{c}</a>)}</nav>
      {categories.map((c) => <section key={c} id={c.replace(/\W/g, '-')}><h2>{c}</h2><div className="dishes">{menu.items.filter((m) => m.category_name === c).map((m) => (
        <button key={m.menu_item_id} onClick={() => setPicking(m)}>{m.photo_url && <img src={m.photo_url} alt="" loading="lazy" />}<span><strong>{m.item_name}</strong><small>{m.description}</small></span><b>{usd(m.current_price)}{m.happy_name && <s>{usd(m.unit_price)}</s>}<small>{toKhr(m.current_price, menu.rate)}</small></b></button>))}</div></section>)}
      {extra && <p className="fine">Prices do not include {extra}.</p>}
      {cart.length > 0 && <div className="cart-bar"><button className="primary big" onClick={() => setReview(true)}>Review order: {cart.reduce((s, l) => s + l.qty, 0)} items, {usd(total)}</button></div>}
      {picking && <ItemDialog item={picking} onClose={() => setPicking(null)} onAdd={add} />}
      {review && <Dialog title="Your order" onClose={() => setReview(false)}>
        <form className="stack" onSubmit={submit}>
          <ul className="lines compact">{cart.map((l, i) => <li key={i}><div>{l.qty} × {l.name}{l.options && <small>{l.options}</small>}{l.note && <small>Note: {l.note}</small>}</div><div className="right"><span>{usd(lineTotal(l))}</span><button type="button" className="danger-text" aria-label={`Remove ${l.name}`} onClick={() => { const next = cart.filter((_, k) => k !== i); setCart(next); if (!next.length) setReview(false); }}>Remove</button></div></li>)}</ul>
          {!token && <>
            <Tabs tabs={['Takeaway', 'Delivery'] as const} value={f.type} onChange={(type) => setF({ ...f, type })} />
            <Field label="Name"><input required autoComplete="name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
            <Field label="Phone"><input type="tel" required autoComplete="tel" placeholder="012 345 678" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></Field>
            {f.type === 'Delivery' && <Field label="Delivery address"><textarea required minLength={5} rows={2} autoComplete="street-address" value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} /></Field>}
            <Field label="Note (optional)"><input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
            {f.type === 'Delivery' && <p>Delivery fee {usd(menu.deliveryFee)}. Pay the rider when the food arrives.</p>}
          </>}
          <button className="primary big">Send order, {usd(total)}{extra && ' before tax'}</button>
        </form></Dialog>}
    </GuestPage>
  );
}

export function Track() {
  const { code } = useParams();
  const { data: o, error } = useApi(`/api/public/track/${encodeURIComponent(code!)}`, '', 10);
  return <GuestPage title="Your order">{!o ? <Loading error={error} /> : <section className="panel"><header className="row between"><h2>{o.order_no}</h2><Badge s={o.waiting ? 'Pending Approval' : o.delivery_status && o.delivery_status !== 'Preparing' ? o.delivery_status : o.order_status} /></header>
    <p>{o.waiting ? 'We received your order and will confirm it shortly.' : o.order_status === 'Cancelled' ? 'Sorry, we could not accept this order. Please call us.' : `${o.order_type} order placed ${dateTime(o.order_date)}.`}</p>
    <ul className="lines compact">{(o.lines as Row[]).map((l) => <li key={l.order_detail_id}><div>{l.qty} × {l.item_name}{l.options && <small>{l.options}</small>}</div><span>{usd(l.amount)}</span></li>)}</ul><p className="fine">Keep this page open. It updates by itself.</p></section>}</GuestPage>;
}

export function Reserve() {
  const { run } = useFeedback();
  const [f, setF] = useState({ name: '', phone: '', at: nowLocal(180).slice(0, 14) + '00', guests: 2, zoneId: '', note: '' });
  const [done, setDone] = useState<Row | null>(null);
  const { data: free, error } = useApi(f.at && f.guests > 0 ? `/api/public/availability?at=${encodeURIComponent(localToIso(f.at))}&guests=${f.guests}` : null);
  if (done) return <GuestPage title="Reservation received"><section className="panel"><h2>{done.reservationNo}</h2><p>Table {done.tableNo}, {dateTime(done.startsAt)}. We will call you to confirm.</p><p>We hold the table for 15 minutes after your booking time.</p></section></GuestPage>;
  return (
    <GuestPage title="Book a table">
      <form className="stack panel" onSubmit={(e) => { e.preventDefault(); void run(async () => setDone(await api.post('/api/public/reservations', { name: f.name, phone: f.phone, startsAt: localToIso(f.at), guests: f.guests, zoneId: Number(f.zoneId) || null, note: f.note }))); }}>
        <Field label="Date and time"><input type="datetime-local" required min={nowLocal()} value={f.at} onChange={(e) => setF({ ...f, at: e.target.value })} /></Field>
        <Field label="Guests"><input type="number" required min={1} max={50} value={f.guests} onChange={(e) => setF({ ...f, guests: Number(e.target.value) })} /></Field>
        {free && <p className={`alert ${free.available ? 'good' : 'warn'}`} role="status">{free.available ? 'Tables are available at this time.' : 'No table is free at this time. Please try another time.'}</p>}{error && <p className="alert bad">{error}</p>}
        <Field label="Preferred area"><select value={f.zoneId} onChange={(e) => setF({ ...f, zoneId: e.target.value })}><option value="">Any area</option>{(free?.zones as Row[] | undefined)?.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}</select></Field>
        <Field label="Name"><input required autoComplete="name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Phone"><input type="tel" required autoComplete="tel" placeholder="012 345 678" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></Field>
        <Field label="Special requests (optional)"><input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
        <button className="primary big">Request reservation</button>
      </form>
    </GuestPage>
  );
}

export function Account() {
  const { user, logout } = useSession();
  if (!user) return <GuestPage title="Customer account"><CustomerSignIn /></GuestPage>;
  if (!user.customerId) return <GuestPage title="Customer account"><p>You are signed in as staff.</p><Link className="button" to="/">Back to work</Link></GuestPage>;
  return <GuestPage title={`Hello, ${user.name}`}><MyAccount /><button onClick={() => void logout()}>Sign out</button></GuestPage>;
}
function CustomerSignIn() {
  const { refresh } = useSession();
  const { run } = useFeedback();
  const [mode, setMode] = useState<'Sign in' | 'Create account'>('Sign in');
  const [f, setF] = useState({ name: '', phone: '', password: '' });
  const create = mode === 'Create account';
  return (
    <form className="stack panel" onSubmit={(e) => { e.preventDefault(); void run(async () => { if (create) await api.post('/api/public/register', f); else await api.post('/api/auth/login', { username: f.phone.replace(/\s/g, ''), secret: f.password, method: 'Password' }); await refresh(); }); }}>
      <Tabs tabs={['Sign in', 'Create account'] as const} value={mode} onChange={setMode} />
      {create && <Field label="Name"><input required autoComplete="name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>}
      <Field label="Phone"><input type="tel" required autoComplete="username" placeholder="012 345 678" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></Field>
      <Field label="Password" hint={create ? 'At least 8 characters' : undefined}><input type="password" required minLength={create ? 8 : 1} autoComplete={create ? 'new-password' : 'current-password'} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></Field>
      <button className="primary big">{mode}</button>
    </form>
  );
}
function MyAccount() {
  const { data, error } = useApi('/api/my');
  if (!data) return <Loading error={error} />;
  const p = data.profile;
  return <>
    <section className="panel"><h2>{p.tier_name} member</h2><p>{p.points} points, {p.discount_pct}% member discount, {p.order_count} orders, {usd(p.total_spent)} spent.</p></section>
    <h2>Reservations</h2>{data.reservations.length ? <Table rows={data.reservations} keyOf={(r) => r.reservation_no} cols={[{ label: 'Number', cell: (r) => r.reservation_no }, { label: 'Time', cell: (r) => dateTime(r.starts_at) }, { label: 'Guests', num: true, cell: (r) => r.guest_count }, { label: 'Status', cell: (r) => <Badge s={r.status} /> }]} /> : <Empty>No reservations yet.</Empty>}
    <h2>Order history</h2><Table rows={data.orders} keyOf={(o) => o.order_no} empty="No orders yet." cols={[{ label: 'Order', cell: (o) => o.order_no }, { label: 'Date', cell: (o) => dateTime(o.order_date) }, { label: 'Items', cell: (o) => o.items }, { label: 'Status', cell: (o) => <Badge s={o.order_status} /> }, { label: 'Paid', num: true, cell: (o) => usd(o.total) }]} />
  </>;
}
