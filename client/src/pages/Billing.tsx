import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, dateTime, khr, usd, useApi, type Row } from '../api';
import { useFeedback, useSession } from '../session';
import { Badge, Dialog, Empty, Field, Loading, Page, Table, Tabs } from '../ui';

export function Billing() {
  const [tab, setTab] = useState<'To pay' | 'Invoices' | 'Cashier shifts'>('To pay');
  const { can } = useSession();
  const { data: shift, reload } = useApi<{ shift: Row | null }>('/api/shifts/current', 'billing');
  const [drawer, setDrawer] = useState(false);
  const tabs = can('reports.view') ? (['To pay', 'Invoices', 'Cashier shifts'] as const) : (['To pay', 'Invoices'] as const);
  return (
    <Page title="Billing" actions={<><Tabs tabs={tabs} value={tab} onChange={(t) => setTab(t as typeof tab)} />
      {shift && can('billing.add') && <button className={shift.shift ? '' : 'primary'} onClick={() => setDrawer(true)}>{shift.shift ? 'Close shift' : 'Open shift'}</button>}</>}>
      {shift && !shift.shift && tab === 'To pay' && <p className="alert warn">Your shift is not open. Count the cash drawer and open a shift before taking payments.</p>}
      {tab === 'To pay' && <ToPay />}
      {tab === 'Invoices' && <Invoices />}
      {tab === 'Cashier shifts' && <Shifts />}
      {drawer && shift && <DrawerDialog shift={shift.shift} onClose={() => { setDrawer(false); reload(); }} />}
    </Page>
  );
}

function DrawerDialog({ shift, onClose }: { shift: Row | null; onClose: () => void }) {
  const { run } = useFeedback();
  const [f, setF] = useState({ usd: '', khr: '', note: '' });
  const [result, setResult] = useState<Row | null>(null);
  if (result) {
    const exact = result.diffUsd === 0 && result.diffKhr === 0;
    return (
      <Dialog title="Shift closed" onClose={onClose}>
        <dl className="pairs"><dt>Expected USD</dt><dd>{usd(result.expectedUsd)}</dd><dt>Expected KHR</dt><dd>{khr(result.expectedKhr)}</dd><dt>Difference USD</dt><dd>{usd(result.diffUsd)}</dd><dt>Difference KHR</dt><dd>{khr(result.diffKhr)}</dd></dl>
        <p className={`alert ${exact ? 'good' : 'warn'}`}>{exact ? 'The drawer matches the system.' : 'The drawer does not match. The difference was recorded for the manager.'}</p>
        <button className="primary" onClick={onClose}>Done</button>
      </Dialog>
    );
  }
  return (
    <Dialog title={shift ? 'Close shift' : 'Open shift'} onClose={onClose}>
      <form className="stack" onSubmit={(e) => {
        e.preventDefault();
        const b = { usd: Number(f.usd), khr: Number(f.khr), note: f.note };
        void run(async () => { if (shift) setResult(await api.post('/api/shifts/close', b)); else { await api.post('/api/shifts/open', b); onClose(); } }, shift ? undefined : 'Shift opened');
      }}>
        <p>{shift ? 'Count all cash in the drawer. The system then compares it with the expected amount.' : 'Count the starting cash in the drawer.'}</p>
        <Field label="Cash in USD"><input type="number" min={0} step="0.01" required autoFocus value={f.usd} onChange={(e) => setF({ ...f, usd: e.target.value })} /></Field>
        <Field label="Cash in KHR"><input type="number" min={0} step={1} required value={f.khr} onChange={(e) => setF({ ...f, khr: e.target.value })} /></Field>
        <Field label="Note (optional)"><input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
        <button className="primary big">{shift ? 'Close shift' : 'Open shift'}</button>
      </form>
    </Dialog>
  );
}

function ToPay() {
  const { data, error, reload } = useApi<Row[]>('/api/billing/queue', 'orders billing tables');
  const [params, setParams] = useSearchParams();
  const selected = Number(params.get('order')) || null;
  if (!data) return <Loading error={error} />;
  return (
    <div className="split">
      <ul className="pick-list" aria-label="Orders to pay">
        {data.map((o) => (
          <li key={o.order_id}><button aria-pressed={selected === o.order_id} onClick={() => setParams({ order: String(o.order_id) })}>
            <strong>{o.table_no ? `Table ${[o.table_no, ...o.merged_tables].join(' + ')}` : `${o.order_type}`}</strong><span>{usd(o.subtotal)}</span><small>{o.order_no}{o.customer_name && `, ${o.customer_name}`}</small><Badge s={o.has_open_bill ? 'Waiting for Bill' : o.order_status} />
          </button></li>
        ))}
        {!data.length && <Empty>No orders to pay.</Empty>}
      </ul>
      {selected ? <BillPanel key={selected} orderId={selected} onChange={reload} /> : <Empty>Choose an order to prepare its bill.</Empty>}
    </div>
  );
}

function BillPanel({ orderId, onChange }: { orderId: number; onChange: () => void }) {
  const { data: invoices, error, reload } = useApi<Row[]>(`/api/orders/${orderId}/invoices`, 'billing orders');
  const { approve } = useFeedback();
  const [paying, setPaying] = useState<number | null>(null);
  if (!invoices) return <Loading error={error} />;
  const refresh = () => { reload(); onChange(); };
  if (!invoices.length) return <PrepareBill orderId={orderId} onDone={refresh} />;
  const open = invoices.find((i) => i.invoice_id === paying) ?? invoices.find((i) => i.status === 'Open') ?? invoices[0]!;
  return (
    <section className="panel">
      {invoices.length > 1 && <div className="chips">{invoices.map((i) => <button key={i.invoice_id} aria-pressed={i === open} onClick={() => setPaying(i.invoice_id)}>{i.label}: {usd(i.total)} {i.status === 'Paid' && '✓'}</button>)}</div>}
      <InvoiceView inv={open} />
      {open.status === 'Open' && <PayForm key={open.invoice_id} inv={open} onDone={refresh} />}
      {invoices.every((i) => i.status === 'Open') && <button className="danger-text" onClick={() => approve('Void this bill', async (reason, approval) => { await api.post(`/api/orders/${orderId}/bill/void`, { reason, approval }); refresh(); }, 'Bill voided')}>Void bill</button>}
    </section>
  );
}

function InvoiceView({ inv }: { inv: Row }) {
  return (
    <>
      <header className="row between"><h2>{inv.invoice_no}</h2><Badge s={inv.status} /></header>
      <p className="fine">{inv.order_no}, {inv.table_no ? `table ${inv.table_no}` : inv.order_type}, {dateTime(inv.created_at)}</p>
      <ul className="lines compact">{(inv.lines as Row[]).map((l, i) => <li key={i}><div>{Number(l.qty)} × {l.item_name}{l.options && <small>{l.options}</small>}</div><span>{usd(l.amount)}</span></li>)}</ul>
      <Totals t={{ subtotal: inv.subtotal, discounts: inv.discounts, service: inv.service_charge, serviceRate: inv.service_rate, room: inv.room_charge, delivery: inv.delivery_fee, vat: inv.vat, vatRate: inv.vat_rate, total: inv.total, totalKhr: inv.total_khr, rate: inv.khr_per_usd }} />
      {inv.payments.length > 0 && <ul className="lines compact">{(inv.payments as Row[]).map((p) => <li key={p.payment_id}><div>{p.payment_type === 'Refund' ? 'Refund, ' : ''}{p.method_name} <Badge s={p.status} />{p.transaction_ref && <small>Ref {p.transaction_ref}</small>}{(p.change_usd > 0 || p.change_khr > 0) && <small>Change {usd(p.change_usd)} + {khr(p.change_khr)}</small>}</div><span>{p.currency === 'USD' ? usd(p.tendered) : khr(p.tendered)}</span></li>)}</ul>}
      <div className="row"><a className="button" href={`/api/invoices/${inv.invoice_id}/pdf?width=80`} target="_blank" rel="noreferrer">Print 80 mm</a><a className="button" href={`/api/invoices/${inv.invoice_id}/pdf?width=58`} target="_blank" rel="noreferrer">Print 58 mm</a></div>
    </>
  );
}
function Totals({ t }: { t: Row }) {
  return (
    <dl className="pairs totals">
      <dt>Subtotal</dt><dd>{usd(t.subtotal)}</dd>
      {(t.discounts as Row[]).map((d, i) => <div key={i} className="contents"><dt>{d.description}</dt><dd>−{usd(d.amount)}</dd></div>)}
      {t.service > 0 && <><dt>Service charge {t.serviceRate}%</dt><dd>{usd(t.service)}</dd></>}
      {t.room > 0 && <><dt>Room charge or minimum spend</dt><dd>{usd(t.room)}</dd></>}
      {t.delivery > 0 && <><dt>Delivery fee</dt><dd>{usd(t.delivery)}</dd></>}
      {t.vatRate > 0 && <><dt>VAT {t.vatRate}%</dt><dd>{usd(t.vat)}</dd></>}
      <dt className="grand">Total</dt><dd className="grand">{usd(t.total)}</dd><dt>In riel at {khr(t.rate)}</dt><dd>{khr(t.totalKhr)}</dd>
    </dl>
  );
}

function PrepareBill({ orderId, onDone }: { orderId: number; onDone: () => void }) {
  const { data: order, error } = useApi(`/api/orders/${orderId}`, 'orders');
  const { data: methods } = useApi<Row[]>('/api/payment-methods');
  const { data: customers } = useApi<Row[]>('/api/customers');
  const { run, approve } = useFeedback();
  const [f, setF] = useState({ coupon: '', method: '', points: '', kind: 'Percentage', value: '', reason: '', split: 'No split', parts: 2 });
  const [assigned, setAssigned] = useState<Record<string, number>>({});
  const [preview, setPreview] = useState<Row | null>(null);
  if (!order) return <Loading error={error} />;
  const lines = (order.lines as Row[]).filter((l) => l.status !== 'Cancelled');
  const units = lines.flatMap((l) => Array.from({ length: l.qty }, (_, i) => ({ key: `${l.order_detail_id}-${i}`, line: l })));
  const change = (c: Partial<typeof f>) => { setF({ ...f, ...c }); setPreview(null); };
  const buildSplit = () => {
    if (f.split === 'Equal parts') return { mode: 'equal', parts: f.parts };
    if (f.split === 'By item') {
      const parts = Array.from({ length: f.parts }, (_, p) => {
        const m = new Map<number, number>();
        for (const u of units) if ((assigned[u.key] ?? 0) === p) m.set(u.line.order_detail_id, (m.get(u.line.order_detail_id) ?? 0) + 1);
        return { lines: [...m].map(([id, qty]) => ({ id, qty })) };
      });
      if (parts.some((p) => !p.lines.length)) throw new Error('Give every guest at least one item');
      return { mode: 'items', parts };
    }
    return { mode: 'none' };
  };
  const body = () => ({
    coupon: f.coupon.trim() || undefined, method: f.method || undefined, points: Number(f.points) || 0,
    manual: Number(f.value) > 0 ? { type: f.kind, value: Number(f.value), reason: f.reason } : undefined, split: buildSplit(),
  });
  const issue = () => {
    if (preview?.needsApproval) approve('Approve this discount', async (_reason, approval) => { await api.post(`/api/orders/${orderId}/bill`, { ...body(), approval }); onDone(); }, 'Bill issued', false);
    else void run(async () => { await api.post(`/api/orders/${orderId}/bill`, body()); onDone(); }, 'Bill issued');
  };
  return (
    <section className="panel">
      <header className="row between"><h2>Bill for {order.table_no ? `table ${order.table_no}` : order.order_no}</h2><Link to={`/orders/${orderId}`}>Open order</Link></header>
      {order.deposit > 0 && <p className="alert info">Reservation deposit paid: {usd(order.deposit)}. Use “Reservation Deposit” as a payment method to deduct it.</p>}
      <ul className="lines compact">{lines.map((l) => <li key={l.order_detail_id}><div>{l.qty} × {l.item_name}{l.options && <small>{l.options}</small>}</div><span>{usd(l.amount)}</span></li>)}</ul>
      <form onSubmit={(e) => { e.preventDefault(); void run(async () => setPreview(await api.post(`/api/orders/${orderId}/bill/preview`, body()))); }}>
        <div className="grid2">
          <Field label="Member"><select value={order.customer_id ?? ''} onChange={(e) => { setPreview(null); void run(() => api.patch(`/api/orders/${orderId}`, { customerId: Number(e.target.value) || null })); }}><option value="">Guest</option>{customers?.map((c) => <option key={c.customer_id} value={c.customer_id}>{c.customer_name}, {c.tier_name}, {c.points} pts</option>)}</select></Field>
          <Field label="Redeem points"><input type="number" min={0} disabled={!order.customer_id} value={f.points} onChange={(e) => change({ points: e.target.value })} /></Field>
          <Field label="Coupon code"><input value={f.coupon} onChange={(e) => change({ coupon: e.target.value })} /></Field>
          <Field label="Paying with" hint="Needed only for payment-method promotions"><select value={f.method} onChange={(e) => change({ method: e.target.value })}><option value="">Any method</option>{methods?.map((m) => <option key={m.method_name}>{m.method_name}</option>)}</select></Field>
          <Field label="Extra discount"><span className="joined"><input type="number" min={0} step="0.01" value={f.value} onChange={(e) => change({ value: e.target.value })} /><select aria-label="Discount type" value={f.kind} onChange={(e) => change({ kind: e.target.value })}><option value="Percentage">%</option><option value="Amount">USD</option></select></span></Field>
          <Field label="Discount reason"><input required={Number(f.value) > 0} minLength={3} value={f.reason} onChange={(e) => change({ reason: e.target.value })} /></Field>
        </div>
        <div className="row"><Tabs tabs={['No split', 'Equal parts', 'By item'] as const} value={f.split as 'No split'} onChange={(split) => change({ split })} />
          {f.split !== 'No split' && <Field label="Number of bills"><input type="number" min={2} max={20} value={f.parts} onChange={(e) => change({ parts: Math.min(20, Math.max(2, Number(e.target.value))) })} /></Field>}</div>
        {f.split === 'By item' && <ul className="lines compact">{units.map((u) => <li key={u.key}><div>{u.line.item_name} {usd(u.line.unit_price)}</div><select aria-label={`Bill for ${u.line.item_name}`} value={assigned[u.key] ?? 0} onChange={(e) => { setAssigned({ ...assigned, [u.key]: Number(e.target.value) }); setPreview(null); }}>{Array.from({ length: f.parts }, (_, i) => <option key={i} value={i}>Bill {i + 1}</option>)}</select></li>)}</ul>}
        <button className={preview ? '' : 'primary big'}>Calculate bill</button>
      </form>
      {preview && <>
        <Totals t={{ subtotal: preview.subtotal, discounts: sumDiscounts(preview.invoices), service: sum(preview.invoices, 'service'), serviceRate: preview.serviceRate, room: sum(preview.invoices, 'room'), delivery: sum(preview.invoices, 'delivery'), vat: sum(preview.invoices, 'vat'), vatRate: preview.vatRate, total: preview.total, totalKhr: preview.totalKhr, rate: preview.rate }} />
        {preview.invoices.length > 1 && <ul className="lines compact">{(preview.invoices as Row[]).map((i, k) => <li key={k}><div>{i.label}</div><strong>{usd(i.total)}</strong></li>)}</ul>}
        {preview.method && <p className="alert info">This discount requires payment by {preview.method}.</p>}
        <button className="primary big" onClick={issue}>{preview.needsApproval ? 'Get approval and issue bill' : 'Issue bill'}</button>
      </>}
    </section>
  );
}
const sum = (list: Row[], k: string) => Math.round(list.reduce((s, i) => s + i[k] * 100, 0)) / 100;
function sumDiscounts(list: Row[]) {
  const m = new Map<string, number>();
  for (const i of list) for (const d of i.discounts) m.set(d.description, Math.round(((m.get(d.description) ?? 0) + d.amount) * 100) / 100);
  return [...m].map(([description, amount]) => ({ description, amount }));
}

function PayForm({ inv, onDone }: { inv: Row; onDone: () => void }) {
  const { data: methods } = useApi<Row[]>('/api/payment-methods');
  const { run, toast } = useFeedback();
  const [method, setMethod] = useState<string>(inv.method_name ?? 'Cash');
  const [currency, setCurrency] = useState<'USD' | 'KHR'>('USD');
  const [amount, setAmount] = useState('');
  const [tip, setTip] = useState('');
  const [ref, setRef] = useState('');
  const [change, setChange] = useState<'Mixed' | 'KHR'>('Mixed');
  const m = methods?.find((x) => x.method_name === method);
  const pending = (inv.payments as Row[]).find((p) => p.status === 'Pending');
  if (pending) return <PendingPayment p={pending} onDone={onDone} />;
  const isUsd = currency === 'USD';
  const dueWithTip = inv.due + (Number(tip) || 0);
  const full = isUsd ? dueWithTip.toFixed(2) : String(Math.round((dueWithTip * inv.khr_per_usd) / 100) * 100);
  const quick = isUsd ? [5, 10, 20, 50, 100].filter((n) => n > dueWithTip) : [10000, 20000, 50000, 100000].filter((n) => n > Number(full));
  const pay = (isPending: boolean) => run(async () => {
    const r = await api.post(`/api/invoices/${inv.invoice_id}/payments`, { method, currency, tendered: Number(amount || full), tip: Number(tip) || 0, change, transactionRef: ref || undefined, pending: isPending });
    const p = (r.invoice.payments as Row[]).find((x) => x.payment_id === r.paymentId)!;
    if (p.change_usd > 0 || p.change_khr > 0) toast(`Give change: ${[p.change_usd > 0 && usd(p.change_usd), p.change_khr > 0 && khr(p.change_khr)].filter(Boolean).join(' + ')}`);
    else toast(isPending ? 'Show the QR code to the guest' : 'Payment recorded');
    setAmount(''); setTip(''); setRef('');
    onDone();
  });
  return (
    <form className="pay" onSubmit={(e) => { e.preventDefault(); void pay(false); }}>
      <p className="total"><span>Due</span><strong>{usd(inv.due)}</strong><small>{khr(inv.due_khr)}</small></p>
      <div className="chips" role="group" aria-label="Payment method">{methods?.filter((x) => x.method_name !== 'Reservation Deposit' || inv.deposit > 0).map((x) => <button key={x.method_name} type="button" disabled={Boolean(inv.method_name && inv.method_name !== x.method_name)} aria-pressed={method === x.method_name} onClick={() => setMethod(x.method_name)}>{x.method_name}</button>)}</div>
      <div className="grid2">
        <Field label="Currency"><select value={currency} onChange={(e) => { setCurrency(e.target.value as 'USD'); setAmount(''); }}><option>USD</option><option>KHR</option></select></Field>
        <Field label={m?.is_cash ? 'Cash received' : 'Amount'}><input type="number" min={0} step={isUsd ? '0.01' : 1} placeholder={full} value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
        <Field label="Tip (USD)"><input type="number" min={0} step="0.01" value={tip} onChange={(e) => setTip(e.target.value)} /></Field>
        {m?.is_cash ? (isUsd && <Field label="Give change in"><select value={change} onChange={(e) => setChange(e.target.value as 'KHR')}><option value="Mixed">Dollars, then riel</option><option value="KHR">Riel only</option></select></Field>)
          : method !== 'Reservation Deposit' && <Field label="Transaction reference" hint="From the merchant bank app or card slip"><input maxLength={60} value={ref} onChange={(e) => setRef(e.target.value)} /></Field>}
      </div>
      {m?.is_cash && <div className="chips"><button type="button" onClick={() => setAmount(full)}>Exact</button>{quick.map((n) => <button key={n} type="button" onClick={() => setAmount(String(n))}>{isUsd ? `$${n}` : khr(n)}</button>)}</div>}
      {m?.shows_khqr && <button type="button" className="big" onClick={() => void pay(true)}>Show QR code</button>}
      <button className="primary big">Record {isUsd ? usd(amount || full) : khr(Number(amount || full))} by {method}</button>
    </form>
  );
}

function PendingPayment({ p, onDone }: { p: Row; onDone: () => void }) {
  const { data, error } = useApi(`/api/payments/${p.payment_id}/khqr`);
  const { run } = useFeedback();
  const [ref, setRef] = useState('');
  const resolve = async (success: boolean) => { await run(() => api.post(`/api/payments/${p.payment_id}/resolve`, { success, transactionRef: ref }), success ? 'Payment confirmed' : 'Payment marked as failed'); onDone(); };
  return (
    <form className="pay" onSubmit={(e) => { e.preventDefault(); void resolve(true); }}>
      <h3>Waiting for {p.method_name}: {p.currency === 'USD' ? usd(p.tendered) : khr(p.tendered)}</h3>
      {error && <p className="alert warn">{error}</p>}
      {data && <div className="qr-card"><img src={data.image} width={240} height={240} alt="KHQR payment code" />{!data.configured && <p className="alert warn">Demo code. It cannot receive money. Add the restaurant’s Bakong account in Settings.</p>}</div>}
      <p>Check that the money arrived in the restaurant’s own bank app. Do not rely on the guest’s screen.</p>
      <Field label="Transaction reference"><input required maxLength={60} value={ref} onChange={(e) => setRef(e.target.value)} /></Field>
      <div className="row"><button className="primary big">Money received</button><button type="button" onClick={() => void resolve(false)}>Not received</button></div>
    </form>
  );
}

function Invoices() {
  const [search, setSearch] = useState('');
  const { data, error } = useApi<Row[]>(`/api/invoices?search=${encodeURIComponent(search)}`, 'billing');
  const [open, setOpen] = useState<number | null>(null);
  return (
    <>
      <Field label="Find invoice, order or table"><input type="search" value={search} onChange={(e) => setSearch(e.target.value)} /></Field>
      {!data ? <Loading error={error} /> : <Table rows={data} keyOf={(i) => i.invoice_id} cols={[
        { label: 'Invoice', cell: (i) => <button className="link" onClick={() => setOpen(i.invoice_id)}>{i.invoice_no}</button> }, { label: 'Order', cell: (i) => i.order_no }, { label: 'Where', cell: (i) => i.table_no ? `Table ${i.table_no}` : i.order_type },
        { label: 'Bill', cell: (i) => i.label }, { label: 'Time', cell: (i) => dateTime(i.paid_at ?? i.created_at) }, { label: 'Status', cell: (i) => <Badge s={i.status} /> }, { label: 'Total', num: true, cell: (i) => usd(i.total) },
      ]} />}
      {open && <InvoiceDialog id={open} onClose={() => setOpen(null)} />}
    </>
  );
}
function InvoiceDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const { data, error, reload } = useApi(`/api/invoices/${id}`, 'billing');
  const { approve } = useFeedback();
  const { can } = useSession();
  const [currency, setCurrency] = useState('USD');
  const cash = (data?.payments as Row[] | undefined)?.some((p) => p.method_name === 'Cash');
  return (
    <Dialog title="Invoice" onClose={onClose}>
      {!data ? <Loading error={error} /> : <div className="stack"><InvoiceView inv={data} />
        {data.status === 'Paid' && can('billing.add') && <div className="row">
          {cash && <Field label="Refund cash in"><select value={currency} onChange={(e) => setCurrency(e.target.value)}><option>USD</option><option>KHR</option></select></Field>}
          <button className="danger" onClick={() => approve(`Refund ${data.invoice_no}: ${usd(data.total)}`, async (reason, approval) => { await api.post(`/api/invoices/${id}/refund`, { reason, approval, cashCurrency: currency }); reload(); }, 'Refund recorded')}>Refund {usd(data.total)}</button></div>}
      </div>}
    </Dialog>
  );
}

function Shifts() {
  const { data, error } = useApi<Row[]>('/api/shifts', 'billing');
  if (!data) return <Loading error={error} />;
  return <Table rows={data} keyOf={(s) => s.shift_id} cols={[
    { label: 'Cashier', cell: (s) => s.staff_name }, { label: 'Opened', cell: (s) => dateTime(s.opened_at) }, { label: 'Closed', cell: (s) => (s.closed_at ? dateTime(s.closed_at) : <Badge s="Open" />) },
    { label: 'Expected', num: true, cell: (s) => s.closed_at && <>{usd(s.expected_usd)}<br /><small>{khr(s.expected_khr)}</small></> }, { label: 'Counted', num: true, cell: (s) => s.closed_at && <>{usd(s.counted_usd)}<br /><small>{khr(s.counted_khr)}</small></> },
    { label: 'Difference', num: true, cell: (s) => s.closed_at && <>{usd(s.diff_usd)}<br /><small>{khr(s.diff_khr)}</small></> }, { label: 'Note', cell: (s) => s.note },
  ]} />;
}
