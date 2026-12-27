import { useState } from 'react';
import { usd, type Row } from '../api';
import { Dialog, Field } from '../ui';

export interface CartLine {
  menuItemId: number;
  name: string;
  qty: number;
  optionIds: number[];
  options: string;
  note: string;
  price: number;
}
export const lineTotal = (l: CartLine) => Math.round(l.price * 100) * l.qty / 100;

/** Choose size, spicy level, add-ons, quantity and a note for the kitchen. */
export function ItemDialog({ item, onClose, onAdd }: { item: Row; onClose: () => void; onAdd: (l: CartLine) => void }) {
  const options: Row[] = item.options;
  const groups = [...new Set(options.map((o) => o.group_name as string))];
  const [chosen, setChosen] = useState<number[]>(() => groups.flatMap((g) => options.filter((o) => o.group_name === g && !o.is_multi).slice(0, 1).map((o) => o.option_id)));
  const [qty, setQty] = useState(1);
  const [note, setNote] = useState('');
  const extra = options.filter((o) => chosen.includes(o.option_id)).reduce((s, o) => s + o.price_delta, 0);
  const price = Math.round((item.unit_price + extra) * (100 - (item.happy_pct ?? 0)) + 1e-7) / 100;
  const toggle = (o: Row) =>
    setChosen((c) => (o.is_multi ? (c.includes(o.option_id) ? c.filter((x) => x !== o.option_id) : [...c, o.option_id]) : [...c.filter((x) => options.find((y) => y.option_id === x)!.group_name !== o.group_name), o.option_id]));
  return (
    <Dialog title={item.item_name} onClose={onClose}>
      <form className="stack" onSubmit={(e) => {
        e.preventDefault();
        const picked = options.filter((o) => chosen.includes(o.option_id));
        onAdd({ menuItemId: item.menu_item_id, name: item.item_name, qty, optionIds: picked.map((o) => o.option_id), options: picked.map((o) => o.option_name).join(', '), note: note.trim(), price });
      }}>
        {item.description && <p>{item.description}</p>}
        {groups.map((g) => (
          <fieldset key={g}><legend>{g}</legend><div className="chips">
            {options.filter((o) => o.group_name === g).map((o) => <button key={o.option_id} type="button" aria-pressed={chosen.includes(o.option_id)} onClick={() => toggle(o)}>{o.option_name}{o.price_delta > 0 && ` +${usd(o.price_delta)}`}</button>)}
          </div></fieldset>
        ))}
        <Field label="Note for the kitchen"><input maxLength={200} placeholder="For example: no chili" value={note} onChange={(e) => setNote(e.target.value)} /></Field>
        <div className="row between">
          <span className="stepper"><button type="button" aria-label="One less" onClick={() => setQty(Math.max(1, qty - 1))}>−</button><b>{qty}</b><button type="button" aria-label="One more" onClick={() => setQty(Math.min(99, qty + 1))}>+</button></span>
          <button className="primary big">Add {usd(price * qty)}</button>
        </div>
      </form>
    </Dialog>
  );
}
