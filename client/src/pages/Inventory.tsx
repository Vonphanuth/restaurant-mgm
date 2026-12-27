import { useState } from 'react';
import { api, dateTime, day, today, usd, useApi, type Row } from '../api';
import { useFeedback, useSession } from '../session';
import { Badge, Dialog, Field, Loading, Page, Table, Tabs } from '../ui';

const TABS = ['Stock', 'Batches (FEFO)', 'Purchases', 'Suppliers', 'Movements'] as const;
const qty = (n: number) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 3 });

export function Inventory() {
  const [tab, setTab] = useState<(typeof TABS)[number]>('Stock');
  const { data, error } = useApi<{ stock: Row[]; batches: Row[]; movements: Row[] }>('/api/inventory', 'inventory menu');
  const { can } = useSession();
  const edit = can('inventory.edit');
  const [dialog, setDialog] = useState<{ kind: 'item' | 'loss' | 'count'; row?: Row } | null>(null);
  if (!data) return <Loading error={error} />;
  const low = data.stock.filter((s) => s.is_low).length;
  return (
    <Page title="Inventory" actions={edit && <><button onClick={() => setDialog({ kind: 'count' })}>Stock take</button><button onClick={() => setDialog({ kind: 'loss' })}>Record loss</button><button className="primary" onClick={() => setDialog({ kind: 'item' })}>Add ingredient</button></>}>
      <Tabs tabs={TABS} value={tab} onChange={setTab} />
      {tab === 'Stock' && <>
        <p>{data.stock.length} ingredients worth {usd(data.stock.reduce((s, x) => s + x.value, 0))}. {low > 0 ? `${low} at or below the minimum level.` : 'All above the minimum level.'}</p>
        <Table rows={data.stock} keyOf={(s) => s.ingredient_id} cols={[
          { label: 'Ingredient', cell: (s) => <strong>{s.ingredient_name}</strong> }, { label: 'On hand', num: true, cell: (s) => `${qty(s.on_hand)} ${s.unit}` }, { label: 'Minimum', num: true, cell: (s) => qty(s.min_level) }, { label: 'Average cost', num: true, cell: (s) => `$${Number(s.avg_cost).toFixed(3)}` },
          { label: 'Value', num: true, cell: (s) => usd(s.value) }, { label: 'Next expiry', cell: (s) => s.next_expiry && day(s.next_expiry) },
          { label: 'Alert', cell: (s) => <>{s.is_low && <span className="badge bad">Low stock</span>} {s.is_expiring && <span className="badge warn">{s.expired_qty > 0 ? `Expired: ${qty(s.expired_qty)}` : 'Expiring soon'}</span>}</> }, { label: '', cell: (s) => edit && <button onClick={() => setDialog({ kind: 'item', row: s })}>Edit</button> },
        ]} /></>}
      {tab === 'Batches (FEFO)' && <><p>Orders use the batch that expires first. Expired batches are never used.</p><Table rows={data.batches} keyOf={(b) => b.batch_id} cols={[
        { label: 'Ingredient', cell: (b) => b.ingredient_name }, { label: 'Batch', cell: (b) => `#${b.batch_id}` }, { label: 'Remaining', num: true, cell: (b) => `${qty(b.qty_remaining)} ${b.unit}` }, { label: 'Unit cost', num: true, cell: (b) => `$${Number(b.unit_cost).toFixed(3)}` }, { label: 'Received', cell: (b) => dateTime(b.received_at) },
        { label: 'Expiry', cell: (b) => (b.expiry_date ? <>{day(b.expiry_date)} {b.days_left < 0 ? <span className="badge bad">Expired</span> : b.days_left <= 3 && <span className="badge warn">{b.days_left} days left</span>}</> : 'No expiry') }]} /></>}
      {tab === 'Purchases' && <Purchases stock={data.stock} edit={edit} />}
      {tab === 'Suppliers' && <Suppliers edit={edit} />}
      {tab === 'Movements' && <Table rows={data.movements} keyOf={(m) => m.movement_id} cols={[
        { label: 'Time', cell: (m) => dateTime(m.created_at) }, { label: 'Ingredient', cell: (m) => m.ingredient_name }, { label: 'Type', cell: (m) => m.movement_type }, { label: 'Quantity', num: true, cell: (m) => `${m.qty > 0 ? '+' : ''}${qty(m.qty)} ${m.unit}` }, { label: 'Batch', cell: (m) => `#${m.batch_id}` }, { label: 'By', cell: (m) => m.username ?? 'System' }, { label: 'Note', cell: (m) => m.note }]} />}
      {dialog?.kind === 'item' && <IngredientForm s={dialog.row ?? {}} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'loss' && <LossForm stock={data.stock} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'count' && <CountForm stock={data.stock} onClose={() => setDialog(null)} />}
    </Page>
  );
}
function IngredientForm({ s, onClose }: { s: Row; onClose: () => void }) {
  const { run } = useFeedback();
  const [f, setF] = useState({ name: s.ingredient_name ?? '', unit: s.unit ?? 'kg', minLevel: String(s.min_level ?? '') });
  const b = { ...f, minLevel: Number(f.minLevel) };
  return (
    <Dialog title={s.ingredient_id ? 'Edit ingredient' : 'Add ingredient'} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (await run(() => (s.ingredient_id ? api.put(`/api/ingredients/${s.ingredient_id}`, b) : api.post('/api/ingredients', b)), 'Ingredient saved')) onClose(); }}>
        <Field label="Name"><input required autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Unit"><select value={f.unit} onChange={(e) => setF({ ...f, unit: e.target.value })}>{['kg', 'g', 'liter', 'ml', 'bottle', 'can', 'case', 'piece'].map((u) => <option key={u}>{u}</option>)}</select></Field>
        <Field label="Minimum level" hint="You are alerted when stock falls to this level"><input type="number" min={0} step="0.001" required value={f.minLevel} onChange={(e) => setF({ ...f, minLevel: e.target.value })} /></Field>
        <button className="primary">Save ingredient</button>
      </form>
    </Dialog>
  );
}
const StockOptions = ({ stock }: { stock: Row[] }) => stock.map((s) => <option key={s.ingredient_id} value={s.ingredient_id}>{s.ingredient_name} ({s.unit})</option>);
function LossForm({ stock, onClose }: { stock: Row[]; onClose: () => void }) {
  const { run } = useFeedback();
  const [f, setF] = useState({ ingredientId: stock[0]?.ingredient_id, qty: '', type: 'Damage', note: '' });
  return (
    <Dialog title="Record stock loss" onClose={onClose}>
      <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api.post('/api/inventory/adjust', { ...f, qty: Number(f.qty) }), 'Loss recorded')) onClose(); }}>
        <Field label="Ingredient"><select autoFocus value={f.ingredientId} onChange={(e) => setF({ ...f, ingredientId: Number(e.target.value) })}><StockOptions stock={stock} /></select></Field>
        <Field label="Quantity lost"><input type="number" min="0.001" step="0.001" required value={f.qty} onChange={(e) => setF({ ...f, qty: e.target.value })} /></Field>
        <Field label="Reason"><select value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })}>{['Damage', 'Expired', 'Theft'].map((t) => <option key={t}>{t}</option>)}</select></Field>
        <Field label="Note"><input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
        <button className="primary">Record loss</button>
      </form>
    </Dialog>
  );
}
function CountForm({ stock, onClose }: { stock: Row[]; onClose: () => void }) {
  const { run } = useFeedback();
  const [counts, setCounts] = useState<Record<number, string>>({});
  const [diffs, setDiffs] = useState<Row[] | null>(null);
  if (diffs) return (
    <Dialog title="Stock take result" onClose={onClose}>
      <Table rows={diffs} keyOf={(d) => d.ingredient} empty="Every counted item matches the system." cols={[{ label: 'Ingredient', cell: (d) => d.ingredient }, { label: 'System', num: true, cell: (d) => qty(d.system) }, { label: 'Counted', num: true, cell: (d) => qty(d.counted) }, { label: 'Difference', num: true, cell: (d) => qty(d.diff) }]} />
      <button className="primary" onClick={onClose}>Done</button>
    </Dialog>
  );
  return (
    <Dialog title="Stock take" onClose={onClose} wide>
      <form className="stack" onSubmit={(e) => {
        e.preventDefault();
        const list = Object.entries(counts).filter(([, v]) => v !== '').map(([id, v]) => ({ ingredientId: Number(id), counted: Number(v) }));
        void run(async () => { if (!list.length) throw new Error('Enter at least one count'); setDiffs((await api.post<{ diffs: Row[] }>('/api/inventory/count', { counts: list })).diffs); });
      }}>
        <p>Enter what is physically on the shelf. Leave items you did not count empty.</p>
        <div className="grid2">{[...stock].sort((a, b) => a.ingredient_name.localeCompare(b.ingredient_name)).map((s) => <Field key={s.ingredient_id} label={`${s.ingredient_name} (${s.unit})`}><input type="number" min={0} step="0.001" value={counts[s.ingredient_id] ?? ''} onChange={(e) => setCounts({ ...counts, [s.ingredient_id]: e.target.value })} /></Field>)}</div>
        <button className="primary big">Save counts</button>
      </form>
    </Dialog>
  );
}
function Suppliers({ edit }: { edit: boolean }) {
  const { data, error } = useApi<Row[]>('/api/suppliers', 'inventory');
  const { run } = useFeedback();
  const [f, setF] = useState({ name: '', phone: '', supplies: '' });
  if (!data) return <Loading error={error} />;
  return <>
    <Table rows={data} keyOf={(s) => s.supplier_id} cols={[{ label: 'Supplier', cell: (s) => s.supplier_name }, { label: 'Phone', cell: (s) => s.phone }, { label: 'Supplies', cell: (s) => s.supplies }, { label: '', cell: (s) => edit && <button onClick={() => setF({ name: s.supplier_name, phone: s.phone, supplies: s.supplies })}>Edit</button> }]} />
    {edit && <form className="row panel" onSubmit={(e) => { e.preventDefault(); void run(async () => { await api.post('/api/suppliers', f); setF({ name: '', phone: '', supplies: '' }); }, 'Supplier saved'); }}>
      <Field label="Supplier name"><input required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field><Field label="Phone"><input type="tel" required minLength={8} value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></Field><Field label="Supplies"><input value={f.supplies} onChange={(e) => setF({ ...f, supplies: e.target.value })} /></Field><button className="primary">Save supplier</button></form>}
  </>;
}
function Purchases({ stock, edit }: { stock: Row[]; edit: boolean }) {
  const { data, error } = useApi<Row[]>('/api/purchase-orders', 'inventory');
  const { run, confirm } = useFeedback();
  const [adding, setAdding] = useState(false);
  const [receiving, setReceiving] = useState<Row | null>(null);
  const [paying, setPaying] = useState<Row | null>(null);
  if (!data) return <Loading error={error} />;
  return <>
    {edit && <div className="row"><button className="primary" onClick={() => setAdding(true)}>New purchase order</button></div>}
    <Table rows={data} keyOf={(p) => p.po_id} empty="No purchase orders yet." cols={[
      { label: 'Order', cell: (p) => <><strong>{p.po_no}</strong><br /><small>{dateTime(p.created_at)}</small></> }, { label: 'Supplier', cell: (p) => p.supplier_name }, { label: 'Items', cell: (p) => (p.lines as Row[]).map((l) => `${qty(l.qty)} ${l.unit} ${l.name}`).join(', ') },
      { label: 'Total', num: true, cell: (p) => usd(p.total) }, { label: 'Still to pay', num: true, cell: (p) => usd(p.payable) }, { label: 'Status', cell: (p) => <Badge s={p.status} /> },
      { label: '', cell: (p) => edit && <div className="row">{p.status === 'Ordered' && <><button className="primary" onClick={() => setReceiving(p)}>Receive</button><button onClick={async () => { if (await confirm(`Cancel ${p.po_no}?`, 'The supplier is not told automatically.', 'Cancel purchase')) void run(() => api.post(`/api/purchase-orders/${p.po_id}/cancel`), 'Purchase cancelled'); }}>Cancel</button></>}{p.payable > 0 && <button onClick={() => setPaying(p)}>Pay</button>}</div> }]} />
    {adding && <NewPurchase stock={stock} onClose={() => setAdding(false)} />}
    {receiving && <Receive p={receiving} onClose={() => setReceiving(null)} />}
    {paying && <PaySupplier p={paying} onClose={() => setPaying(null)} />}
  </>;
}
function PaySupplier({ p, onClose }: { p: Row; onClose: () => void }) {
  const { run } = useFeedback();
  const [amount, setAmount] = useState(String(p.payable));
  return <Dialog title={`Pay ${p.supplier_name}`} onClose={onClose}><form className="stack" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api.post(`/api/purchase-orders/${p.po_id}/pay`, { amount: Number(amount) }), 'Payment recorded')) onClose(); }}><Field label={`Amount in USD (${usd(p.payable)} payable)`}><input type="number" min="0.01" max={p.payable} step="0.01" required autoFocus value={amount} onChange={(e) => setAmount(e.target.value)} /></Field><button className="primary">Record payment</button></form></Dialog>;
}
function Receive({ p, onClose }: { p: Row; onClose: () => void }) {
  const { run } = useFeedback();
  const [dates, setDates] = useState<Record<number, string>>({});
  return (
    <Dialog title={`Receive ${p.po_no}`} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api.post(`/api/purchase-orders/${p.po_id}/receive`, { expiry: (p.lines as Row[]).map((l) => ({ ingredientId: l.ingredient_id, date: dates[l.ingredient_id] || null })) }), 'Goods received into stock')) onClose(); }}>
        <p>Enter the expiry date printed on each item. Leave it empty if there is none.</p>
        {(p.lines as Row[]).map((l) => <Field key={l.ingredient_id} label={`${l.name}: ${qty(l.qty)} ${l.unit}`}><input type="date" min={today()} value={dates[l.ingredient_id] ?? ''} onChange={(e) => setDates({ ...dates, [l.ingredient_id]: e.target.value })} /></Field>)}
        <button className="primary big">Receive goods</button>
      </form>
    </Dialog>
  );
}
function NewPurchase({ stock, onClose }: { stock: Row[]; onClose: () => void }) {
  const { data: suppliers } = useApi<Row[]>('/api/suppliers');
  const { run } = useFeedback();
  const [supplier, setSupplier] = useState('');
  const [lines, setLines] = useState(() => {
    const low = stock.filter((s) => s.is_low);
    return (low.length ? low : stock.slice(0, 1)).map((s) => ({ ingredientId: s.ingredient_id as number, qty: s.is_low ? String(Math.max(1, Math.ceil(s.min_level * 2))) : '', unitCost: String(s.avg_cost ?? '') }));
  });
  const set = (i: number, c: object) => setLines(lines.map((l, k) => (k === i ? { ...l, ...c } : l)));
  return (
    <Dialog title="New purchase order" onClose={onClose} wide>
      <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api.post('/api/purchase-orders', { supplierId: Number(supplier), lines: lines.map((l) => ({ ingredientId: l.ingredientId, qty: Number(l.qty), unitCost: Number(l.unitCost) })) }), 'Purchase order created')) onClose(); }}>
        <Field label="Supplier"><select required autoFocus value={supplier} onChange={(e) => setSupplier(e.target.value)}><option value="">Choose supplier</option>{suppliers?.map((s) => <option key={s.supplier_id} value={s.supplier_id}>{s.supplier_name}</option>)}</select></Field>
        {lines.map((l, i) => <div key={i} className="row"><Field label="Ingredient"><select value={l.ingredientId} onChange={(e) => set(i, { ingredientId: Number(e.target.value) })}><StockOptions stock={stock} /></select></Field><Field label="Quantity"><input type="number" min="0.001" step="0.001" required value={l.qty} onChange={(e) => set(i, { qty: e.target.value })} /></Field><Field label="Unit cost (USD)"><input type="number" min={0} step="0.0001" required value={l.unitCost} onChange={(e) => set(i, { unitCost: e.target.value })} /></Field><button type="button" onClick={() => setLines(lines.filter((_, k) => k !== i))}>Remove</button></div>)}
        <button type="button" onClick={() => { const n = stock.find((s) => !lines.some((l) => l.ingredientId === s.ingredient_id)); if (n) setLines([...lines, { ingredientId: n.ingredient_id, qty: '', unitCost: String(n.avg_cost) }]); }}>Add line</button>
        <button className="primary big">Order for {usd(lines.reduce((s, l) => s + Number(l.qty) * Number(l.unitCost), 0))}</button>
      </form>
    </Dialog>
  );
}
