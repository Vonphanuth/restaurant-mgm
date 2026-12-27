import { useState } from 'react';
import { api, day, today, toKhr, usd, useApi, type Row } from '../api';
import { useFeedback, useSession } from '../session';
import { Badge, Dialog, Field, Loading, Page, Table } from '../ui';

export function Menu() {
  const { data, error } = useApi<{ categories: Row[]; items: Row[] }>('/api/menu', 'menu inventory');
  const { can, rate } = useSession();
  const { run } = useFeedback();
  const [editing, setEditing] = useState<Row | null>(null);
  const [category, setCategory] = useState('All');
  const [newCategory, setNewCategory] = useState('');
  if (!data) return <Loading error={error} />;
  const items = data.items.filter((m) => category === 'All' || m.category_name === category);
  return (
    <Page title="Menu" actions={can('menu.edit') && <button className="primary" onClick={() => setEditing({})}>Add menu item</button>}>
      <div className="chips">{['All', ...data.categories.map((c) => c.category_name as string)].map((c) => <button key={c} aria-pressed={c === category} onClick={() => setCategory(c)}>{c}</button>)}
        {can('menu.edit') && <form className="joined" onSubmit={(e) => { e.preventDefault(); void run(async () => { await api.post('/api/menu/categories', { name: newCategory }); setNewCategory(''); }, 'Category added'); }}><input aria-label="New category name" placeholder="New category" required value={newCategory} onChange={(e) => setNewCategory(e.target.value)} /><button>Add</button></form>}
      </div>
      <Table rows={items} keyOf={(m) => m.menu_item_id} cols={[
        { label: 'Item', cell: (m) => <div className="with-photo">{m.photo_url && <img src={m.photo_url} alt="" loading="lazy" />}<div><strong>{m.item_name}</strong><br /><small>{m.item_code}, {m.category_name}, {m.station_name}, {m.prep_minutes} min</small></div></div> },
        { label: 'Price', num: true, cell: (m) => <>{usd(m.unit_price)}<br /><small>{toKhr(m.unit_price, rate)}</small></> }, { label: 'Food cost', num: true, cell: (m) => (m.recipe.length ? usd(m.food_cost) : 'No recipe') },
        { label: 'Food cost %', num: true, cell: (m) => m.recipe.length > 0 && <span className={m.food_cost_pct > 40 ? 'bad-text' : ''}>{m.food_cost_pct}%{m.food_cost_pct > 40 && ' high'}</span> },
        { label: 'Status', cell: (m) => <><Badge s={m.effective_status} />{m.out_of_stock && <small> Out of ingredients</small>}{m.status === 'Seasonal' && <small> {day(m.season_start)} to {day(m.season_end)}</small>}</> },
        { label: '', cell: (m) => can('menu.edit') && <button onClick={() => setEditing(m)}>Edit</button> },
      ]} />
      {editing && <ItemEditor item={editing} categories={data.categories} onClose={() => setEditing(null)} />}
    </Page>
  );
}

function ItemEditor({ item: m, categories, onClose }: { item: Row; categories: Row[]; onClose: () => void }) {
  const { data: inventory } = useApi<{ stock: Row[] }>('/api/inventory');
  const { run } = useFeedback();
  const [f, setF] = useState({ name: m.item_name ?? '', categoryId: m.category_id ?? categories[0]?.category_id, station: m.station_name ?? 'Hot', price: String(m.unit_price ?? ''), description: m.description ?? '', prepMinutes: m.prep_minutes ?? 10, status: m.status ?? 'Available', seasonStart: m.season_start ?? '', seasonEnd: m.season_end ?? '' });
  const [recipe, setRecipe] = useState<{ ingredientId: number; qty: string }[]>(() => (m.recipe ?? []).map((r: Row) => ({ ingredientId: r.ingredient_id, qty: String(r.qty) })));
  const [options, setOptions] = useState<{ group: string; name: string; price: string; multi: boolean }[]>(() => (m.options ?? []).map((o: Row) => ({ group: o.group_name, name: o.option_name, price: String(o.price_delta), multi: o.is_multi })));
  const [photo, setPhoto] = useState<File | null>(null);
  const stock = inventory?.stock ?? [];
  const cost = recipe.reduce((s, r) => s + (stock.find((x) => x.ingredient_id === r.ingredientId)?.avg_cost ?? 0) * Number(r.qty), 0);
  const save = async () => {
    const b = { ...f, price: Number(f.price), prepMinutes: Number(f.prepMinutes), seasonStart: f.seasonStart || null, seasonEnd: f.seasonEnd || null, recipe: recipe.map((r) => ({ ...r, qty: Number(r.qty) })), options: options.map((o) => ({ ...o, price: Number(o.price) || 0 })) };
    const { id } = m.menu_item_id ? await api.put(`/api/menu/${m.menu_item_id}`, b) : await api.post('/api/menu', b);
    if (photo) await api.put(`/api/menu/${id}/photo`, photo);
  };
  return (
    <Dialog title={m.menu_item_id ? `Edit ${m.item_name}` : 'Add menu item'} onClose={onClose} wide>
      <form className="grid2" onSubmit={async (e) => { e.preventDefault(); if (await run(save, 'Menu item saved')) onClose(); }}>
        <Field label="Name"><input required maxLength={80} autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Price (USD)"><input type="number" min="0.01" step="0.01" required value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} /></Field>
        <Field label="Category"><select value={f.categoryId} onChange={(e) => setF({ ...f, categoryId: Number(e.target.value) })}>{categories.map((c) => <option key={c.category_id} value={c.category_id}>{c.category_name}</option>)}</select></Field>
        <Field label="Kitchen station"><select value={f.station} onChange={(e) => setF({ ...f, station: e.target.value })}>{['Hot', 'Cold', 'Grill', 'Bar'].map((s) => <option key={s}>{s}</option>)}</select></Field>
        <Field label="Preparation time (minutes)"><input type="number" min={1} max={240} required value={f.prepMinutes} onChange={(e) => setF({ ...f, prepMinutes: e.target.value })} /></Field>
        <Field label="Status"><select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>{['Available', 'Sold Out', 'Seasonal', 'Inactive'].map((s) => <option key={s}>{s}</option>)}</select></Field>
        {f.status === 'Seasonal' && <><Field label="On sale from"><input type="date" required value={f.seasonStart} onChange={(e) => setF({ ...f, seasonStart: e.target.value })} /></Field><Field label="On sale until"><input type="date" required value={f.seasonEnd} onChange={(e) => setF({ ...f, seasonEnd: e.target.value })} /></Field></>}
        <Field label="Description" className="span"><textarea rows={2} maxLength={400} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
        <Field label="Photo" hint="JPEG, PNG or WebP up to 3 MB" className="span"><input type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => setPhoto(e.target.files?.[0] ?? null)} /></Field>
        <fieldset className="span"><legend>Recipe for one portion{cost > 0 && `, costs ${usd(cost)}${Number(f.price) > 0 ? ` (${((cost / Number(f.price)) * 100).toFixed(1)}%)` : ''}`}</legend>
          {recipe.map((r, i) => <div key={i} className="row">
            <select aria-label="Ingredient" value={r.ingredientId} onChange={(e) => setRecipe(recipe.map((x, k) => (k === i ? { ...x, ingredientId: Number(e.target.value) } : x)))}>{stock.map((s) => <option key={s.ingredient_id} value={s.ingredient_id}>{s.ingredient_name} ({s.unit})</option>)}</select>
            <input aria-label="Quantity" type="number" min="0.0001" step="0.0001" required value={r.qty} onChange={(e) => setRecipe(recipe.map((x, k) => (k === i ? { ...x, qty: e.target.value } : x)))} /><button type="button" onClick={() => setRecipe(recipe.filter((_, k) => k !== i))}>Remove</button></div>)}
          <button type="button" onClick={() => { const next = stock.find((s) => !recipe.some((r) => r.ingredientId === s.ingredient_id)); if (next) setRecipe([...recipe, { ingredientId: next.ingredient_id, qty: '' }]); }}>Add ingredient</button>
        </fieldset>
        <fieldset className="span"><legend>Options</legend>
          {options.map((o, i) => { const set = (c: Partial<typeof o>) => setOptions(options.map((x, k) => (k === i ? { ...x, ...c } : x))); return <div key={i} className="row">
            <input aria-label="Group" placeholder="Group, e.g. Size" required value={o.group} onChange={(e) => set({ group: e.target.value })} /><input aria-label="Option" placeholder="Option, e.g. Large" required value={o.name} onChange={(e) => set({ name: e.target.value })} />
            <input aria-label="Extra price in USD" type="number" min={0} step="0.01" value={o.price} onChange={(e) => set({ price: e.target.value })} /><label className="check"><input type="checkbox" checked={o.multi} onChange={(e) => set({ multi: e.target.checked })} /> Add-on</label><button type="button" onClick={() => setOptions(options.filter((_, k) => k !== i))}>Remove</button></div>; })}
          <button type="button" onClick={() => setOptions([...options, { group: options.at(-1)?.group ?? '', name: '', price: '0', multi: options.at(-1)?.multi ?? false }])}>Add option</button>
        </fieldset>
        <button className="primary big span">Save menu item</button>
      </form>
    </Dialog>
  );
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export function Promotions() {
  const { data, error } = useApi<Row[]>('/api/promotions', 'promotions');
  const [editing, setEditing] = useState<Row | null>(null);
  const { can } = useSession();
  if (!data) return <Loading error={error} />;
  const now = today();
  return (
    <Page title="Promotions" actions={can('promotions.edit') && <button className="primary" onClick={() => setEditing({})}>Add promotion</button>}>
      <Table rows={data} keyOf={(p) => p.promotion_id} empty="No promotions yet." cols={[
        { label: 'Promotion', cell: (p) => <><strong>{p.promotion_name}</strong>{p.coupon_code && <><br /><small>Code {p.coupon_code}</small></>}</> }, { label: 'Type', cell: (p) => p.promo_type }, { label: 'Value', num: true, cell: (p) => p.promo_type === 'Buy 1 Get 1' ? '' : p.promo_type === 'Amount' ? usd(p.value) : `${p.value}%` },
        { label: 'Applies to', cell: (p) => [p.item_name ?? p.category_name ?? 'Whole menu', p.method_name && `paying with ${p.method_name}`, p.min_spend > 0 && `from ${usd(p.min_spend)}`].filter(Boolean).join(', ') },
        { label: 'When', cell: (p) => <>{day(p.start_date)} to {day(p.end_date)}<br /><small>{p.start_time.slice(0, 5)} to {p.end_time.slice(0, 5)}{p.weekdays.length > 0 && `, ${p.weekdays.map((d: number) => DAYS[d]).join(' ')}`}</small></> },
        { label: 'Status', cell: (p) => <Badge s={!p.is_active || p.end_date < now ? 'Inactive' : 'Active'} /> }, { label: '', cell: (p) => can('promotions.edit') && <button onClick={() => setEditing(p)}>Edit</button> },
      ]} />
      <p className="fine">Promotions do not stack. The guest gets the best single promotion or member discount, plus any promotion marked as stackable.</p>
      {editing && <PromotionEditor p={editing} onClose={() => setEditing(null)} />}
    </Page>
  );
}
function PromotionEditor({ p, onClose }: { p: Row; onClose: () => void }) {
  const { data: menu } = useApi<{ categories: Row[]; items: Row[] }>('/api/menu');
  const { data: methods } = useApi<Row[]>('/api/payment-methods');
  const { run } = useFeedback();
  const [f, setF] = useState({ name: p.promotion_name ?? '', type: p.promo_type ?? 'Percentage', value: String(p.value ?? ''), coupon: p.coupon_code ?? '', minSpend: String(p.min_spend ?? 0), startDate: p.start_date ?? today(), endDate: p.end_date ?? today(30), startTime: (p.start_time ?? '00:00').slice(0, 5), endTime: (p.end_time ?? '23:59').slice(0, 5), categoryId: p.category_id ?? '', menuItemId: p.menu_item_id ?? '', method: p.method_name ?? '', stackable: p.is_stackable ?? false, active: p.is_active ?? true, weekdays: (p.weekdays ?? []) as number[] });
  const happy = f.type === 'Happy Hour';
  const save = () => {
    const b = { ...f, value: Number(f.value) || 0, minSpend: happy ? 0 : Number(f.minSpend) || 0, coupon: happy ? null : f.coupon || null, method: happy ? null : f.method || null, categoryId: Number(f.categoryId) || null, menuItemId: Number(f.menuItemId) || null, endTime: f.endTime === '23:59' ? '23:59:59' : f.endTime };
    return p.promotion_id ? api.put(`/api/promotions/${p.promotion_id}`, b) : api.post('/api/promotions', b);
  };
  return (
    <Dialog title={p.promotion_id ? 'Edit promotion' : 'Add promotion'} onClose={onClose} wide>
      <form className="grid2" onSubmit={async (e) => { e.preventDefault(); if (await run(save, 'Promotion saved')) onClose(); }}>
        <Field label="Name"><input required autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Type"><select value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })}>{['Percentage', 'Amount', 'Buy 1 Get 1', 'Happy Hour'].map((t) => <option key={t}>{t}</option>)}</select></Field>
        {f.type !== 'Buy 1 Get 1' && <Field label={f.type === 'Amount' ? 'Amount off (USD)' : 'Percent off'}><input type="number" min="0.01" step="0.01" required value={f.value} onChange={(e) => setF({ ...f, value: e.target.value })} /></Field>}
        <Field label="Category"><select value={f.categoryId} onChange={(e) => setF({ ...f, categoryId: e.target.value })}><option value="">All categories</option>{menu?.categories.map((c) => <option key={c.category_id} value={c.category_id}>{c.category_name}</option>)}</select></Field>
        <Field label="Menu item"><select value={f.menuItemId} onChange={(e) => setF({ ...f, menuItemId: e.target.value })}><option value="">All items</option>{menu?.items.map((m) => <option key={m.menu_item_id} value={m.menu_item_id}>{m.item_name}</option>)}</select></Field>
        {!happy && <><Field label="Coupon code" hint="Leave empty to apply automatically"><input value={f.coupon} onChange={(e) => setF({ ...f, coupon: e.target.value })} /></Field>
          <Field label="Minimum spend (USD)"><input type="number" min={0} step="0.01" value={f.minSpend} onChange={(e) => setF({ ...f, minSpend: e.target.value })} /></Field>
          <Field label="Only when paying with"><select value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })}><option value="">Any method</option>{methods?.filter((m) => m.method_name !== 'Reservation Deposit').map((m) => <option key={m.method_name}>{m.method_name}</option>)}</select></Field></>}
        <Field label="Start date"><input type="date" required value={f.startDate} onChange={(e) => setF({ ...f, startDate: e.target.value })} /></Field><Field label="End date"><input type="date" required value={f.endDate} onChange={(e) => setF({ ...f, endDate: e.target.value })} /></Field>
        <Field label="From time"><input type="time" required value={f.startTime} onChange={(e) => setF({ ...f, startTime: e.target.value })} /></Field><Field label="To time"><input type="time" required value={f.endTime} onChange={(e) => setF({ ...f, endTime: e.target.value })} /></Field>
        <fieldset className="span"><legend>Weekdays (none selected means every day)</legend><div className="chips">{DAYS.map((d, i) => <button key={d} type="button" aria-pressed={f.weekdays.includes(i)} onClick={() => setF({ ...f, weekdays: f.weekdays.includes(i) ? f.weekdays.filter((x) => x !== i) : [...f.weekdays, i] })}>{d}</button>)}</div></fieldset>
        {!happy && <label className="check"><input type="checkbox" checked={f.stackable} onChange={(e) => setF({ ...f, stackable: e.target.checked })} /> Can be combined with other promotions</label>}
        <label className="check"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> Active</label>
        <button className="primary big span">Save promotion</button>
      </form>
    </Dialog>
  );
}
