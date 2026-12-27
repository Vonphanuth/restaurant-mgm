import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, dateTime, toKhr, usd, useApi, type Row } from '../api';
import { useFeedback, useSession } from '../session';
import { Badge, Dialog, Empty, Field, Loading, Page, Table, Tabs } from '../ui';
import { ItemDialog, lineTotal, type CartLine } from './cart';

export function Orders() {
  const [scope, setScope] = useState<'Active' | 'Closed'>('Active');
  const { data, error } = useApi<Row[]>(`/api/orders?scope=${scope.toLowerCase()}`, 'orders');
  const [creating, setCreating] = useState(false);
  const { can } = useSession();
  return (
    <Page title="Orders" actions={<><Tabs tabs={['Active', 'Closed'] as const} value={scope} onChange={setScope} />{can('orders.add') && <button className="primary" onClick={() => setCreating(true)}>New takeaway or delivery</button>}</>}>
      {!data ? <Loading error={error} /> : (
        <Table rows={data} keyOf={(o) => o.order_id} empty={scope === 'Active' ? 'No active orders. Seat guests from the Tables page to start one.' : 'No closed orders yet.'} cols={[
          { label: 'Order', cell: (o) => <Link to={`/orders/${o.order_id}`}>{o.order_no}</Link> },
          { label: 'Where', cell: (o) => o.table_no ? `Table ${[o.table_no, ...o.merged_tables].join(' + ')}` : o.order_type },
          { label: 'Source', cell: (o) => o.source }, { label: 'Customer', cell: (o) => o.customer_name ?? 'Guest' }, { label: 'Waiter', cell: (o) => o.staff_name ?? '' },
          { label: 'Time', cell: (o) => dateTime(o.order_date) }, { label: 'Status', cell: (o) => <Badge s={o.pending_lines ? 'Pending Approval' : o.order_status} /> }, { label: 'Items total', num: true, cell: (o) => usd(o.subtotal) },
        ]} />
      )}
      {creating && <NewOrder onClose={() => setCreating(false)} />}
    </Page>
  );
}

function NewOrder({ onClose }: { onClose: () => void }) {
  const { run } = useFeedback();
  const navigate = useNavigate();
  const [f, setF] = useState({ type: 'Takeaway' as 'Takeaway' | 'Delivery', source: 'POS', customerName: '', phone: '', address: '', deliveryFee: '1.50', isCod: true, externalRef: '' });
  const delivery = f.type === 'Delivery';
  return (
    <Dialog title="New order" onClose={onClose}>
      <form className="stack" onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          const o = await api.post('/api/orders', { type: f.type, source: f.source, customerName: f.customerName || undefined, phone: f.phone || undefined, address: f.address || undefined, deliveryFee: delivery ? Number(f.deliveryFee) : 0, isCod: f.isCod, externalRef: f.externalRef || undefined });
          navigate(`/orders/${o.order_id}`);
        });
      }}>
        <Tabs tabs={['Takeaway', 'Delivery'] as const} value={f.type} onChange={(type) => setF({ ...f, type })} />
        <Field label="Received from"><select value={f.source} onChange={(e) => setF({ ...f, source: e.target.value })}>{['POS', 'Telegram', 'Facebook', 'Grab', 'Nham24'].map((s) => <option key={s}>{s}</option>)}</select></Field>
        <Field label={delivery ? 'Customer name' : 'Customer name (optional)'}><input required={delivery} value={f.customerName} onChange={(e) => setF({ ...f, customerName: e.target.value })} /></Field>
        <Field label={delivery ? 'Phone' : 'Phone (optional)'}><input type="tel" required={delivery} value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></Field>
        {delivery && <>
          <Field label="Delivery address"><textarea required rows={2} value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} /></Field>
          <Field label="Delivery fee (USD)"><input type="number" min={0} step="0.01" required value={f.deliveryFee} onChange={(e) => setF({ ...f, deliveryFee: e.target.value })} /></Field>
          <Field label="Platform reference (optional)"><input value={f.externalRef} onChange={(e) => setF({ ...f, externalRef: e.target.value })} /></Field>
          <label className="check"><input type="checkbox" checked={f.isCod} onChange={(e) => setF({ ...f, isCod: e.target.checked })} /> Cash on delivery</label>
        </>}
        <button className="primary big">Start order</button>
      </form>
    </Dialog>
  );
}

export function OrderScreen() {
  const id = Number(useParams().id);
  return <OrderView key={id} id={id} />;
}

function OrderView({ id }: { id: number }) {
  const { data: order, error, reload } = useApi(`/api/orders/${id}`, 'orders kds');
  const { data: menu } = useApi<Row[]>('/api/pos/menu', 'menu');
  const { rate, can } = useSession();
  const { run, approve, confirm } = useFeedback();
  const navigate = useNavigate();
  const [cart, setCart] = useState<CartLine[]>([]);
  const [category, setCategory] = useState('All');
  const [search, setSearch] = useState('');
  const [picking, setPicking] = useState<Row | null>(null);
  const [moving, setMoving] = useState(false);
  const [customer, setCustomer] = useState(false);
  const [busy, setBusy] = useState(false);
  const searchBox = useRef<HTMLInputElement>(null);
  const sendRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement).matches('input, textarea, select');
      if (document.querySelector('dialog[open]')) return;
      if (e.key === '/' && !typing) { e.preventDefault(); searchBox.current?.focus(); }
      if (e.key === 'Enter' && e.ctrlKey) sendRef.current?.click();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  if (!order) return <Loading error={error} />;

  const closed = ['Paid', 'Cancelled'].includes(order.order_status);
  const editable = !closed && !order.has_open_bill && can('orders.add');
  const categories = ['All', ...new Set((menu ?? []).map((m) => m.category_name as string))];
  const found = (menu ?? []).filter((m) => (category === 'All' || m.category_name === category) && m.item_name.toLowerCase().includes(search.trim().toLowerCase()));
  const add = (l: CartLine) => {
    setCart((c) => {
      const i = c.findIndex((x) => x.menuItemId === l.menuItemId && x.note === l.note && x.optionIds.join() === l.optionIds.join());
      return i < 0 ? [...c, l] : c.map((x, k) => (k === i ? { ...x, qty: Math.min(99, x.qty + l.qty) } : x));
    });
  };
  const pick = (m: Row) => (m.options.length ? setPicking(m) : add({ menuItemId: m.menu_item_id, name: m.item_name, qty: 1, optionIds: [], options: '', note: '', price: m.current_price }));
  const lines: Row[] = order.lines;
  const unsent = lines.some((l) => l.status === 'New');
  const pending = lines.filter((l) => l.status === 'Pending Approval');
  const cartTotal = cart.reduce((s, l) => s + lineTotal(l), 0);
  const send = async () => {
    setBusy(true);
    const ok = await run(() => (cart.length ? api.post(`/api/orders/${id}/items`, { items: cart.map(({ menuItemId, qty, optionIds, note }) => ({ menuItemId, qty, optionIds, note })), send: true }) : api.post(`/api/orders/${id}/send`)), 'Sent to the kitchen');
    if (ok) setCart([]);
    reload();
    setBusy(false);
  };
  const remove = (l: Row) => {
    if (['New', 'Pending Approval'].includes(l.status)) void run(() => api.post(`/api/order-lines/${l.order_detail_id}/remove`)).then(reload);
    else approve(`Remove ${l.qty} × ${l.item_name}`, async (reason, approval) => { await api.post(`/api/order-lines/${l.order_detail_id}/remove`, { reason, approval }); reload(); }, 'Item removed');
  };
  const cancel = async () => {
    const sent = lines.some((l) => !['New', 'Pending Approval', 'Cancelled'].includes(l.status));
    if (sent) approve(`Cancel order ${order.order_no}`, async (reason, approval) => { await api.post(`/api/orders/${id}/cancel`, { reason, approval }); navigate('/tables'); }, 'Order cancelled');
    else if (await confirm('Cancel this order?', 'Nothing has been sent to the kitchen yet.', 'Cancel order')) if (await run(() => api.post(`/api/orders/${id}/cancel`), 'Order cancelled')) navigate('/tables');
  };
  return (
    <div className="pos">
      {editable && (
        <section className="pos-menu" aria-label="Menu">
          <input ref={searchBox} type="search" aria-label="Search the menu" placeholder="Search the menu ( / )" value={search} onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => { const first = found.find((m) => m.effective_status === 'Available'); if (e.key === 'Enter' && !e.ctrlKey && !e.nativeEvent.isComposing && first) { e.preventDefault(); pick(first); setSearch(''); } }} />
          <div className="chips" role="group" aria-label="Categories">{categories.map((c) => <button key={c} aria-pressed={c === category} onClick={() => setCategory(c)}>{c}</button>)}</div>
          <div className="items">
            {found.map((m) => {
              const off = m.effective_status !== 'Available';
              return (
                <button key={m.menu_item_id} disabled={off} onClick={() => pick(m)}>
                  <strong>{m.item_name}</strong>
                  <span>{off ? m.effective_status : <>{usd(m.current_price)} {m.happy_id && <s>{usd(m.unit_price)}</s>}</>}</span>
                  <small>{off ? '' : toKhr(m.current_price, rate)}</small>
                </button>
              );
            })}
          </div>
        </section>
      )}
      <section className="pos-ticket" aria-label="Order">
        <header>
          <div><h1>{order.table_no ? `Table ${[order.table_no, ...order.merged_tables].join(' + ')}` : order.order_type}</h1><p>{order.order_no} · {order.guest_count} guest{order.guest_count > 1 && 's'}{order.staff_name && ` · ${order.staff_name}`}</p></div>
          <Badge s={order.order_status} />
        </header>
        {!closed && <div className="row">
          <button onClick={() => setCustomer(true)}>{order.customer_name ?? 'Add customer'}</button>
          {order.table_no && can('tables.operate') && <button onClick={() => setMoving(true)}>Move table</button>}
          {!order.has_open_bill && can('orders.edit') && <button className="danger-text" onClick={() => void cancel()}>Cancel order</button>}
        </div>}
        {order.note && <p className="alert info">{order.note}</p>}
        {order.delivery && <p className="alert info">Deliver to {order.delivery.recipient_name}, {order.delivery.phone}, {order.delivery.address}</p>}
        {order.has_open_bill && <p className="alert warn">A bill has been issued. Void it in Billing to change this order.</p>}
        {pending.length > 0 && !closed && (
          <div className="alert warn"><strong>The guest ordered {pending.length} item{pending.length > 1 && 's'}. Send to the kitchen?</strong>
            <div className="row"><button className="primary" onClick={() => void run(() => api.post(`/api/orders/${id}/review`, { approve: true }), 'Approved and sent').then(reload)}>Approve and send</button><button onClick={() => void run(() => api.post(`/api/orders/${id}/review`, { approve: false }), 'Rejected').then(reload)}>Reject</button></div>
          </div>
        )}
        <ul className="lines">
          {lines.map((l) => (
            <li key={l.order_detail_id} className={l.status === 'Cancelled' ? 'void' : ''}>
              <div><strong>{l.qty} × {l.item_name}</strong>{l.options && <small>{l.options}</small>}{l.note && <small>Note: {l.note}</small>}{l.promotion_name && <small>{l.promotion_name}</small>}<Badge s={l.status} /></div>
              <div className="right"><span>{usd(l.amount)}</span>
                {l.status === 'Ready' && can('orders.edit') && <button className="primary" onClick={() => void run(() => api.post(`/api/order-lines/${l.order_detail_id}/serve`)).then(reload)}>Served</button>}
                {editable && l.status !== 'Cancelled' && <button className="danger-text" aria-label={`Remove ${l.item_name}`} onClick={() => remove(l)}>Remove</button>}
              </div>
            </li>
          ))}
          {cart.map((l, i) => (
            <li key={`cart-${i}`} className="new">
              <div><strong>{l.name}</strong>{l.options && <small>{l.options}</small>}{l.note && <small>Note: {l.note}</small>}</div>
              <div className="right"><span>{usd(lineTotal(l))}</span>
                <span className="stepper"><button aria-label={`One less ${l.name}`} onClick={() => setCart(cart.flatMap((x, k) => (k !== i ? [x] : x.qty > 1 ? [{ ...x, qty: x.qty - 1 }] : [])))}>−</button><b>{l.qty}</b><button aria-label={`One more ${l.name}`} onClick={() => setCart(cart.map((x, k) => (k === i ? { ...x, qty: Math.min(99, x.qty + 1) } : x)))}>+</button></span>
              </div>
            </li>
          ))}
        </ul>
        {!lines.length && !cart.length && <Empty>Tap menu items to add them.</Empty>}
        <footer>
          <p className="total"><span>Items total</span><strong>{usd(order.subtotal + cartTotal)}</strong><small>{toKhr(order.subtotal + cartTotal, rate)} · before service charge and VAT</small></p>
          {editable && (cart.length > 0 || unsent) && <button ref={sendRef} className="primary big" disabled={busy} onClick={() => void send()} title="Ctrl + Enter">Send to kitchen</button>}
          {!closed && !cart.length && !unsent && order.subtotal > 0 && (can('billing.add') ? <button className="primary big" onClick={() => navigate(`/billing?order=${id}`)}>Go to bill</button> : order.table_no && <button className="big" onClick={() => void run(() => api.post(`/api/orders/${id}/request-bill`), 'The cashier has been told')}>Ask for the bill</button>)}
          <details><summary>History ({order.log.length})</summary><ul className="list">{(order.log as Row[]).map((g) => <li key={g.audit_id}><div>{g.action}{g.detail.item && `: ${g.detail.qty} × ${g.detail.item}`}{g.detail.reason && `, "${g.detail.reason}"`}{g.approver && `, approved by ${g.approver}`}</div><small>{g.username ?? 'Guest'}, {dateTime(g.created_at)}</small></li>)}</ul></details>
        </footer>
      </section>
      {picking && <ItemDialog item={picking} onClose={() => setPicking(null)} onAdd={(l) => { add(l); setPicking(null); }} />}
      {moving && <MoveTable orderId={id} from={order.table_no} onClose={() => { setMoving(false); reload(); }} />}
      {customer && <PickCustomer orderId={id} canSearch={can('customers.view')} onClose={() => { setCustomer(false); reload(); }} />}
    </div>
  );
}

function MoveTable({ orderId, from, onClose }: { orderId: number; from: string; onClose: () => void }) {
  const { data } = useApi<{ tables: Row[] }>('/api/tables', 'tables');
  const { run } = useFeedback();
  const free = data?.tables.filter((t) => t.table_status === 'Available' && !t.merged_into) ?? [];
  return (
    <Dialog title={`Move from table ${from}`} onClose={onClose}>
      {data && !free.length ? <Empty>No table is available.</Empty> : <div className="floor">{free.map((t) => <button key={t.table_no} className="table-tile good" onClick={async () => { if (await run(() => api.post(`/api/orders/${orderId}/transfer`, { tableNo: t.table_no }), `Moved to ${t.table_no}`)) onClose(); }}><span className="top"><strong>{t.table_no}</strong><small>{t.capacity} seats</small></span><span>{t.zone_name}</span></button>)}</div>}
    </Dialog>
  );
}

function PickCustomer({ orderId, canSearch, onClose }: { orderId: number; canSearch: boolean; onClose: () => void }) {
  const [search, setSearch] = useState('');
  const { data } = useApi<Row[]>(canSearch ? `/api/customers?search=${encodeURIComponent(search)}` : null);
  const { run } = useFeedback();
  const set = async (customerId: number | null) => { if (await run(() => api.patch(`/api/orders/${orderId}`, { customerId }), 'Customer updated')) onClose(); };
  return (
    <Dialog title="Customer for this order" onClose={onClose}>
      {!canSearch ? <p>Ask the cashier to link a member to this order when paying.</p> : <div className="stack">
        <Field label="Name or phone"><input type="search" autoFocus value={search} onChange={(e) => setSearch(e.target.value)} /></Field>
        <ul className="list">{data?.slice(0, 8).map((c) => <li key={c.customer_id}><div><strong>{c.customer_name}</strong> {c.phone}<br /><small>{c.tier_name}, {c.points} points</small></div><button onClick={() => void set(c.customer_id)}>Choose</button></li>)}</ul>
        <button onClick={() => void set(null)}>No customer</button>
      </div>}
    </Dialog>
  );
}

export function Delivery() {
  const { data, error } = useApi<Row[]>('/api/deliveries', 'delivery orders');
  const { data: riders } = useApi<Row[]>('/api/riders');
  const { can } = useSession();
  const { run } = useFeedback();
  if (!data) return <Loading error={error} />;
  const save = (d: Row, change: object) => run(() => api.patch(`/api/deliveries/${d.order_id}`, { riderId: d.rider_id, status: d.delivery_status, ...change }), 'Delivery updated');
  const next: Record<string, string> = { Preparing: 'On the Way', 'On the Way': 'Delivered' };
  return (
    <Page title="Delivery">
      <Table rows={data} keyOf={(d) => d.order_id} empty="No deliveries in progress. Start one from Orders." cols={[
        { label: 'Order', cell: (d) => <><Link to={`/orders/${d.order_id}`}>{d.order_no}</Link><br /><small>{d.source}{d.external_ref && ` ${d.external_ref}`}</small></> },
        { label: 'Deliver to', cell: (d) => <>{d.recipient_name}, {d.phone}<br /><small>{d.address}</small></> },
        { label: 'Kitchen', cell: (d) => <Badge s={d.order_status} /> },
        { label: 'Rider', cell: (d) => can('delivery.update') && d.delivery_status !== 'Delivered' ? <select aria-label={`Rider for ${d.order_no}`} value={d.rider_id ?? ''} onChange={(e) => void save(d, { riderId: Number(e.target.value) || null })}><option value="">Choose rider</option>{riders?.map((r) => <option key={r.staff_id} value={r.staff_id}>{r.staff_name}</option>)}</select> : d.rider_name },
        { label: 'Delivery', cell: (d) => <Badge s={d.delivery_status} /> },
        { label: 'Collect', num: true, cell: (d) => d.order_status === 'Paid' ? 'Paid' : d.bill_total > 0 ? `${usd(d.bill_total)}${d.is_cod ? ' COD' : ''}` : 'Bill not issued' },
        { label: '', cell: (d) => can('delivery.update') && next[d.delivery_status] && <button onClick={() => void save(d, { status: next[d.delivery_status] })}>{next[d.delivery_status]}</button> },
      ]} />
    </Page>
  );
}
