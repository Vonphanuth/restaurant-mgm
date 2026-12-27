import { useState } from 'react';

interface Datum {
  label: string;
  value: number;
}
type Fmt = (n: number) => string;
const nice = (max: number) => {
  if (max <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(max));
  return ([1, 2, 2.5, 5, 10].find((m) => m * p >= max) ?? 10) * p;
};
function DataTable({ data, fmt, name }: { data: Datum[]; fmt: Fmt; name: string }) {
  return (
    <details className="chart-table">
      <summary>Show as table</summary>
      <table><thead><tr><th>{name}</th><th className="num">Value</th></tr></thead><tbody>{data.map((d) => <tr key={d.label}><td>{d.label}</td><td className="num">{fmt(d.value)}</td></tr>)}</tbody></table>
    </details>
  );
}

/** Line or column chart for one series over time. Hover or use arrow keys to read values. */
export function TimeChart({ data, fmt, kind, name }: { data: Datum[]; fmt: Fmt; kind: 'line' | 'bar'; name: string }) {
  const [at, setAt] = useState<number | null>(null);
  const W = 640, H = 220, L = 52, B = 26, T = 12;
  const max = nice(Math.max(...data.map((d) => d.value), 0));
  const step = (W - L - 8) / data.length;
  const x = (i: number) => L + step * (i + 0.5);
  const y = (v: number) => T + (H - T - B) * (1 - Math.max(v, 0) / max);
  const every = Math.ceil(data.length / 7);
  const cur = at === null ? null : data[at];
  const bw = Math.min(24, step - 2);
  return (
    <figure className="chart">
      <div className="plot">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${name}. Use the left and right arrow keys to read values.`} tabIndex={0}
          onPointerMove={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            const i = Math.floor((((e.clientX - r.left) / r.width) * W - L) / step);
            setAt(i >= 0 && i < data.length ? i : null);
          }}
          onPointerLeave={() => setAt(null)} onBlur={() => setAt(null)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight') setAt((v) => Math.min(data.length - 1, (v ?? -1) + 1));
            if (e.key === 'ArrowLeft') setAt((v) => Math.max(0, (v ?? data.length) - 1));
          }}>
          {[0, 0.5, 1].map((f) => (
            <g key={f}><line x1={L} x2={W - 8} y1={y(max * f)} y2={y(max * f)} className="grid" /><text x={L - 8} y={y(max * f) + 4} textAnchor="end">{fmt(max * f).replace('.00', '')}</text></g>
          ))}
          {data.map((d, i) => i % every === 0 && <text key={d.label} x={x(i)} y={H - 6} textAnchor="middle">{d.label}</text>)}
          {kind === 'line' ? (
            <>
              {at !== null && <line x1={x(at)} x2={x(at)} y1={T} y2={H - B} className="cross" />}
              <polyline points={data.map((d, i) => `${x(i)},${y(d.value)}`).join(' ')} className="line" />
              {at !== null && <circle cx={x(at)} cy={y(cur!.value)} r={5} className="dot" />}
            </>
          ) : (
            data.map((d, i) => {
              const h = H - B - y(d.value);
              const r = Math.min(4, h);
              return h > 0 && <path key={d.label} className={at === i ? 'bar on' : 'bar'} d={`M${x(i) - bw / 2},${H - B}v${-(h - r)}q0,${-r} ${r},${-r}h${bw - 2 * r}q${r},0 ${r},${r}v${h - r}z`} />;
            })
          )}
        </svg>
        {cur && <div className="tip" style={{ left: `${(x(at!) / W) * 100}%` }} role="status"><strong>{fmt(cur.value)}</strong><span>{cur.label}</span></div>}
      </div>
      <DataTable data={data} fmt={fmt} name={name} />
    </figure>
  );
}

/** Ranked horizontal bars with every value labelled. */
export function RankChart({ data, fmt }: { data: Datum[]; fmt: Fmt }) {
  const max = Math.max(...data.map((d) => d.value), 1);
  if (!data.length) return <p className="empty">No data yet.</p>;
  return (
    <ul className="rank">
      {data.map((d) => (
        <li key={d.label}><span>{d.label}</span><div><i style={{ inlineSize: `${(Math.max(d.value, 0) / max) * 100}%` }} /></div><strong>{fmt(d.value)}</strong></li>
      ))}
    </ul>
  );
}

const SLOTS = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)'];
/** Share of a total. Colors are fixed per name, so a category keeps its color when others disappear. */
export function ShareChart({ data, order, fmt }: { data: Datum[]; order: string[]; fmt: Fmt }) {
  const total = data.reduce((s, d) => s + Math.max(d.value, 0), 0);
  if (!total) return <p className="empty">No data yet.</p>;
  const R = 60, C = 2 * Math.PI * R;
  const parts = order.map((name) => ({ name, value: Math.max(data.find((d) => d.label === name)?.value ?? 0, 0) }));
  return (
    <div className="share">
      <svg viewBox="0 0 160 160" role="img" aria-label={parts.map((p) => `${p.name}: ${Math.round((p.value / total) * 100)}%`).join(', ')}>
        {parts.map((p, i) => {
          const before = parts.slice(0, i).reduce((s, q) => s + q.value, 0) / total;
          const len = (p.value / total) * C;
          return len > 0 && <circle key={p.name} cx="80" cy="80" r={R} fill="none" stroke={SLOTS[i]} strokeWidth="26" strokeDasharray={`${Math.max(len - 2, 0.5)} ${C}`} strokeDashoffset={-before * C} transform="rotate(-90 80 80)"><title>{`${p.name}: ${fmt(p.value)}`}</title></circle>;
        })}
      </svg>
      <ul>{parts.map((p, i) => <li key={p.name}><i style={{ background: SLOTS[i] }} /><span>{p.name}</span><strong>{fmt(p.value)}</strong><small>{Math.round((p.value / total) * 100)}%</small></li>)}</ul>
    </div>
  );
}
