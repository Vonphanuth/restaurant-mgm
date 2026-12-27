import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useApi, type Row } from './api';
import { FeedbackContext, type Approval, type FeedbackApi } from './session';

/** Native modal: the browser handles focus containment, Esc and returning focus. */
export function Dialog({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const d = ref.current!;
    if (!d.open) d.showModal();
    return () => d.close();
  }, []);
  return (
    <dialog ref={ref} aria-labelledby={id} className={wide ? 'wide' : ''} onCancel={(e) => { if (e.target === ref.current) { e.preventDefault(); onClose(); } }}>
      <header className="dialog-head">
        <h2 id={id}>{title}</h2>
        <button type="button" className="icon" onClick={onClose} aria-label="Close">✕</button>
      </header>
      {children}
    </dialog>
  );
}

export function Field({ label, hint, children, className }: { label: string; hint?: string; children: ReactNode; className?: string }) {
  return (
    <label className={`field ${className ?? ''}`}>
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

const TONES: Record<string, string> = {
  Available: 'good', Ready: 'good', Paid: 'good', Successful: 'good', Confirmed: 'good', Received: 'good', Approved: 'good', Delivered: 'good', Finalized: 'good', Completed: 'good', Active: 'good',
  Occupied: 'info', Preparing: 'info', Seated: 'info', 'On the Way': 'info', 'Sent to Kitchen': 'info', Ordered: 'info', Served: 'info',
  Reserved: 'violet', Seasonal: 'violet', 'Out of Season': 'violet',
  'Waiting for Bill': 'warn', 'Pending Approval': 'warn', Pending: 'warn', Open: 'warn', Cleaning: 'warn', Draft: 'warn', New: 'warn',
  'Sold Out': 'bad', Cancelled: 'bad', 'No-show': 'bad', Failed: 'bad', Refunded: 'bad', Void: 'bad', Rejected: 'bad', Locked: 'bad', 'Out of Service': 'mute', Inactive: 'mute',
};
export const tone = (status: string) => TONES[status] ?? 'mute';
export const Badge = ({ s }: { s: string }) => <span className={`badge ${tone(s)}`}>{s}</span>;

export function Page({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <>
      <header className="page-head">
        <h1>{title}</h1>
        <div className="actions">{actions}</div>
      </header>
      {children}
    </>
  );
}
export const Empty = ({ children }: { children: ReactNode }) => <p className="empty">{children}</p>;
export function Loading({ error }: { error?: string }) {
  return error ? <p className="alert bad" role="alert">{error}</p> : <p className="empty" role="status">Loading…</p>;
}

export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: readonly T[]; value: T; onChange: (t: T) => void }) {
  return (
    <div className="tabs" role="group">
      {tabs.map((t) => (
        <button key={t} type="button" aria-pressed={t === value} onClick={() => onChange(t)}>{t}</button>
      ))}
    </div>
  );
}

export interface Col {
  label: string;
  cell: (r: Row) => ReactNode;
  num?: boolean;
}
export function Table({ cols, rows, keyOf, empty = 'Nothing to show yet.' }: { cols: Col[]; rows: Row[]; keyOf: (r: Row) => string | number; empty?: string }) {
  if (!rows.length) return <Empty>{empty}</Empty>;
  return (
    <div className="table-wrap">
      <table>
        <thead><tr>{cols.map((c) => <th key={c.label} className={c.num ? 'num' : ''}>{c.label}</th>)}</tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={keyOf(r)}>{cols.map((c) => <td key={c.label} data-label={c.label} className={c.num ? 'num' : ''}>{c.cell(r)}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Numeric keypad for touch screens. The input also accepts a keyboard and paste. */
export function PinPad({ value, onChange, autoFocus }: { value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  const set = (v: string) => onChange(v.replace(/\D/g, '').slice(0, 6));
  return (
    <div className="pinpad">
      <input type="password" inputMode="numeric" autoComplete="off" aria-label="PIN, 4 to 6 digits" placeholder="PIN" required pattern="\d{4,6}" title="4 to 6 digits" value={value} autoFocus={autoFocus} onChange={(e) => set(e.target.value)} />
      <div className="keys">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9', 'Clear', '0', '⌫'].map((k) => (
          <button key={k} type="button" aria-label={k === '⌫' ? 'Delete last digit' : k} onClick={() => set(k === 'Clear' ? '' : k === '⌫' ? value.slice(0, -1) : value + k)}>{k}</button>
        ))}
      </div>
    </div>
  );
}

interface ApprovalRequest {
  title: string;
  action: (reason: string, approval: Approval) => Promise<unknown>;
  success?: string;
  needReason: boolean;
}
function ApprovalDialog({ req, onClose, toast }: { req: ApprovalRequest; onClose: () => void; toast: FeedbackApi['toast'] }) {
  const { data } = useApi<Row[]>('/api/approvers');
  const [user, setUser] = useState('');
  const [reason, setReason] = useState('');
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await req.action(reason, { username: user || data?.[0]?.username, pin });
      if (req.success) toast(req.success);
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setPin('');
      setBusy(false);
    }
  };
  return (
    <Dialog title={req.title} onClose={onClose}>
      <form onSubmit={submit} className="stack">
        {req.needReason && <Field label="Reason"><input required minLength={3} maxLength={200} autoFocus value={reason} onChange={(e) => setReason(e.target.value)} /></Field>}
        <Field label="Approving manager">
          <select value={user} onChange={(e) => setUser(e.target.value)}>{data?.map((a) => <option key={a.username} value={a.username}>{a.name}</option>)}</select>
        </Field>
        <PinPad value={pin} onChange={setPin} />
        {error && <p className="alert bad" role="alert">{error}</p>}
        <button className="primary big" disabled={busy}>Approve with PIN</button>
      </form>
    </Dialog>
  );
}

export function Feedback({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<{ id: number; message: string; kind: string }[]>([]);
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);
  const [question, setQuestion] = useState<{ title: string; message: string; yes: string; done: (v: boolean) => void } | null>(null);
  const next = useRef(1);
  const toast = useCallback((message: string, kind: 'ok' | 'error' = 'ok') => {
    const id = next.current++;
    setToasts((t) => [...t.slice(-2), { id, message, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 7000 : 3500);
  }, []);
  const value = useMemo<FeedbackApi>(
    () => ({
      toast,
      run: async (action, success) => {
        try {
          await action();
          if (success) toast(success);
          return true;
        } catch (e) {
          toast((e as Error).message, 'error');
          return false;
        }
      },
      approve: (title, action, success, needReason = true) => setApproval({ title, action, success, needReason }),
      confirm: (title, message, yes) => new Promise((done) => setQuestion({ title, message, yes, done })),
    }),
    [toast],
  );
  const answer = (v: boolean) => {
    question?.done(v);
    setQuestion(null);
  };
  return (
    <FeedbackContext.Provider value={value}>
      {children}
      {approval && <ApprovalDialog req={approval} onClose={() => setApproval(null)} toast={toast} />}
      {question && (
        <Dialog title={question.title} onClose={() => answer(false)}>
          <p>{question.message}</p>
          <div className="row end">
            <button type="button" autoFocus onClick={() => answer(false)}>Keep</button>
            <button type="button" className="danger" onClick={() => answer(true)}>{question.yes}</button>
          </div>
        </Dialog>
      )}
      <ToastHost toasts={toasts} />
    </FeedbackContext.Provider>
  );
}
/** A popover sits in the top layer, so messages stay visible above open dialogs. */
function ToastHost({ toasts }: { toasts: { id: number; message: string; kind: string }[] }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current!;
    if (el.matches(':popover-open')) el.hidePopover();
    if (toasts.length) el.showPopover();
  }, [toasts]);
  return (
    <div ref={ref} popover="manual" className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => <div key={t.id} className={`toast ${t.kind}`}>{t.kind === 'error' ? '⚠ ' : '✓ '}{t.message}</div>)}
    </div>
  );
}
