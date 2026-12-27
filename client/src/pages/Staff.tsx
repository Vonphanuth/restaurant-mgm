import { useState } from 'react';
import { api, day, time, today, usd, useApi, type Row } from '../api';
import { useFeedback, useSession } from '../session';
import { Badge, Dialog, Field, Loading, Page, Table, Tabs } from '../ui';

const POSITIONS = ['Admin', 'Manager', 'Cashier', 'Waiter', 'Chef', 'Kitchen Helper', 'Bartender', 'Cleaner', 'Delivery'];
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const monday = (d: string) => addDays(d, -((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7));

export function Staff() {
  const { can } = useSession();
  const tabs = ['Profiles', 'Schedule', 'Attendance', 'Leave', ...(can('payroll.view') ? ['Payroll'] : [])];
  const [tab, setTab] = useState('Profiles');
  return <Page title="Staff" actions={<Tabs tabs={tabs} value={tab} onChange={setTab} />}>{tab === 'Profiles' ? <Profiles /> : tab === 'Schedule' ? <Schedule /> : tab === 'Attendance' ? <Attendance /> : tab === 'Leave' ? <Leave /> : <Payroll />}</Page>;
}
function Profiles() {
  const { data, error, reload } = useApi<Row[]>('/api/staff');
  const { can } = useSession();
  const [editing, setEditing] = useState<Row | null>(null);
  if (!data) return <Loading error={error} />;
  return <>
    {can('staff.edit') && <div className="row"><button className="primary" onClick={() => setEditing({})}>Add staff member</button></div>}
    <Table rows={data} keyOf={(s) => s.staff_id} cols={[
      { label: 'Name', cell: (s) => <><strong>{s.staff_name}</strong><br /><small>{s.staff_code}{s.username && `, signs in as ${s.username}`}</small></> }, { label: 'Position', cell: (s) => s.positions.join(', ') }, { label: 'Phone', cell: (s) => s.phone }, { label: 'Hired', cell: (s) => s.hire_date },
      ...(can('payroll.view') ? [{ label: 'Base salary', num: true, cell: (s: Row) => usd(s.base_salary) }] : []), { label: 'NSSF', cell: (s) => (s.nssf_enrolled ? s.nssf_number || 'Enrolled' : 'No') }, { label: 'Status', cell: (s) => <Badge s={s.is_active ? 'Active' : 'Inactive'} /> }, { label: '', cell: (s) => can('staff.edit') && <button onClick={() => setEditing(s)}>Edit</button> }]} />
    {editing && <StaffForm s={editing} onClose={() => { setEditing(null); reload(); }} />}
  </>;
}
function StaffForm({ s, onClose }: { s: Row; onClose: () => void }) {
  const { run } = useFeedback();
  const { can } = useSession();
  const [f, setF] = useState({ name: s.staff_name ?? '', gender: s.gender ?? 'Female', phone: s.phone ?? '', address: s.address ?? '', hireDate: s.hire_date ?? today(), baseSalary: String(s.base_salary ?? ''), nssfEnrolled: s.nssf_enrolled ?? true, nssfNumber: s.nssf_number ?? '', active: s.is_active ?? true, positions: (s.positions ?? ['Waiter']) as string[] });
  const pay = can('payroll.edit');
  return (
    <Dialog title={s.staff_id ? 'Edit staff member' : 'Add staff member'} onClose={onClose} wide>
      <form className="grid2" onSubmit={async (e) => { e.preventDefault(); const b = { ...f, baseSalary: pay ? Number(f.baseSalary) : undefined, nssfNumber: f.nssfNumber || null }; if (await run(() => (s.staff_id ? api.put(`/api/staff/${s.staff_id}`, b) : api.post('/api/staff', b)), 'Staff member saved')) onClose(); }}>
        <Field label="Full name"><input required autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Gender"><select value={f.gender} onChange={(e) => setF({ ...f, gender: e.target.value })}>{['Female', 'Male', 'Other'].map((g) => <option key={g}>{g}</option>)}</select></Field>
        <Field label="Phone"><input type="tel" required minLength={8} value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></Field>
        <Field label="Hire date"><input type="date" required value={f.hireDate} onChange={(e) => setF({ ...f, hireDate: e.target.value })} /></Field>
        <Field label="Address" className="span"><input value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} /></Field>
        {pay && <Field label="Base salary per month (USD)"><input type="number" min={0} step="0.01" required value={f.baseSalary} onChange={(e) => setF({ ...f, baseSalary: e.target.value })} /></Field>}
        <Field label="NSSF number"><input value={f.nssfNumber} onChange={(e) => setF({ ...f, nssfNumber: e.target.value })} /></Field>
        <fieldset className="span"><legend>Positions</legend><div className="chips">{POSITIONS.map((p) => <button key={p} type="button" aria-pressed={f.positions.includes(p)} onClick={() => setF({ ...f, positions: f.positions.includes(p) ? f.positions.filter((x) => x !== p) : [...f.positions, p] })}>{p}</button>)}</div></fieldset>
        <label className="check"><input type="checkbox" checked={f.nssfEnrolled} onChange={(e) => setF({ ...f, nssfEnrolled: e.target.checked })} /> Enrolled in NSSF</label>
        <label className="check"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> Currently employed</label>
        <button className="primary big span">Save staff member</button>
      </form>
    </Dialog>
  );
}
function Schedule() {
  const [from, setFrom] = useState(monday(today()));
  const { data: staff, error } = useApi<Row[]>('/api/staff');
  const { data, reload } = useApi<Row[]>(`/api/schedule?from=${from}`, 'staff');
  const { run } = useFeedback();
  const { can } = useSession();
  if (!staff || !data) return <Loading error={error} />;
  const days = Array.from({ length: 7 }, (_, i) => addDays(from, i));
  return <>
    <div className="row"><button onClick={() => setFrom(addDays(from, -7))}>Previous week</button><strong>{day(from)} to {day(days[6]!)}</strong><button onClick={() => setFrom(addDays(from, 7))}>Next week</button></div>
    <Table rows={staff.filter((s) => s.is_active)} keyOf={(s) => s.staff_id} cols={[{ label: 'Name', cell: (s) => s.staff_name }, ...days.map((d) => ({ label: day(d), cell: (s: Row) => { const v = data.find((x) => x.staff_id === s.staff_id && x.work_date === d)?.shift_name ?? ''; return can('staff.edit') ? <select aria-label={`${s.staff_name}, ${day(d)}`} value={v} onChange={(e) => void run(() => api.put('/api/schedule', { staffId: s.staff_id, date: d, shift: e.target.value || null })).then(reload)}><option value="">Off</option><option>Morning</option><option>Afternoon</option><option>Evening</option></select> : v || 'Off'; } }))]} />
    <p className="fine">Morning 06:00 to 14:00, Afternoon 10:00 to 18:00, Evening 14:00 to 22:00.</p>
  </>;
}
const AttendanceTable = ({ rows }: { rows: Row[] }) => <Table rows={rows} keyOf={(a) => `${a.staff_id}-${a.work_date}`} cols={[{ label: 'Date', cell: (a) => day(a.work_date) }, { label: 'Name', cell: (a) => a.staff_name }, { label: 'Shift', cell: (a) => a.shift_name ?? 'Unscheduled' }, { label: 'In', cell: (a) => time(a.check_in) }, { label: 'Out', cell: (a) => (a.check_out ? time(a.check_out) : 'Working') }, { label: 'Late', num: true, cell: (a) => a.late_minutes > 0 && `${a.late_minutes} min` }, { label: 'Overtime', num: true, cell: (a) => a.overtime_minutes > 0 && `${a.overtime_minutes} min` }]} />;
function Attendance() {
  const [f, setF] = useState({ from: today(-7), to: today() });
  const { data, error } = useApi<Row[]>(`/api/attendance?from=${f.from}&to=${f.to}`, 'staff');
  return <><div className="row"><Field label="From"><input type="date" required value={f.from} onChange={(e) => e.target.value && setF({ ...f, from: e.target.value })} /></Field><Field label="To"><input type="date" required value={f.to} onChange={(e) => e.target.value && setF({ ...f, to: e.target.value })} /></Field></div>{data ? <AttendanceTable rows={data} /> : <Loading error={error} />}</>;
}
function Leave() {
  const { data, error, reload } = useApi<Row[]>('/api/leave', 'staff');
  const { can } = useSession();
  const { run } = useFeedback();
  if (!data) return <Loading error={error} />;
  const decide = (l: Row, approve: boolean) => void run(() => api.post(`/api/leave/${l.leave_id}/decide`, { approve }), approve ? 'Leave approved' : 'Leave rejected').then(reload);
  return <Table rows={data} keyOf={(l) => l.leave_id} empty="No leave requests." cols={[{ label: 'Name', cell: (l) => l.staff_name }, { label: 'Type', cell: (l) => l.leave_type }, { label: 'Dates', cell: (l) => `${day(l.from_date)} to ${day(l.to_date)}` }, { label: 'Reason', cell: (l) => l.reason }, { label: 'Status', cell: (l) => <Badge s={l.status} /> }, { label: '', cell: (l) => l.status === 'Pending' && can('staff.edit') && <div className="row"><button className="primary" onClick={() => decide(l, true)}>Approve</button><button onClick={() => decide(l, false)}>Reject</button></div> }]} />;
}
function Payroll() {
  const [month, setMonth] = useState(today().slice(0, 7));
  const { data, error, reload } = useApi<{ run: Row | null; slips: Row[] }>(`/api/payroll?month=${month}`);
  const { can } = useSession();
  const { run, confirm } = useFeedback();
  const [editing, setEditing] = useState<Row | null>(null);
  if (!data) return <Loading error={error} />;
  const edit = can('payroll.edit') && data.run?.status !== 'Finalized';
  const total = data.slips.reduce((s, p) => s + p.net_salary, 0);
  return <>
    <div className="row"><Field label="Month"><input type="month" required value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} /></Field>{data.run && <Badge s={data.run.status} />}
      {edit && <button className="primary" onClick={() => void run(() => api.post('/api/payroll/generate', { month }), 'Payroll calculated').then(reload)}>{data.run ? 'Recalculate from attendance' : 'Calculate payroll'}</button>}
      {edit && data.run && <button onClick={async () => { if (await confirm('Finalize this payroll?', 'Payslips can no longer be changed.', 'Finalize')) void run(() => api.post('/api/payroll/finalize', { month }), 'Payroll finalized').then(reload); }}>Finalize</button>}</div>
    <Table rows={data.slips} keyOf={(p) => p.staff_id} empty="No payroll for this month yet." cols={[
      { label: 'Name', cell: (p) => <><strong>{p.staff_name}</strong><br /><small>{p.positions}</small></> }, { label: 'Base', num: true, cell: (p) => usd(p.base_salary) }, { label: 'Overtime', num: true, cell: (p) => <>{usd(p.overtime_pay)}<br /><small>{p.overtime_hours} h</small></> }, { label: 'Bonus', num: true, cell: (p) => usd(p.bonus) }, { label: 'Tips', num: true, cell: (p) => usd(p.tip) },
      { label: 'Late, absent', num: true, cell: (p) => usd(p.late_deduction + p.absence_deduction) }, { label: 'NSSF', num: true, cell: (p) => <>{usd(p.nssf_employee)}<br /><small>employer {usd(p.nssf_employer)}</small></> }, { label: 'Other', num: true, cell: (p) => usd(p.other_deduction) }, { label: 'Net salary', num: true, cell: (p) => <strong>{usd(p.net_salary)}</strong> },
      { label: '', cell: (p) => <div className="row">{edit && <button onClick={() => setEditing(p)}>Adjust</button>}<a className="button" href={`/api/payroll/${month}/${p.staff_id}/pdf`} target="_blank" rel="noreferrer">Payslip</a></div> }]} />
    {data.slips.length > 0 && <p>Total net pay {usd(total)}. Net salary = base + overtime + bonus + tips − deductions. Salary tax is not included.</p>}
    {editing && <Adjust p={editing} month={month} onClose={() => { setEditing(null); reload(); }} />}
  </>;
}
function Adjust({ p, month, onClose }: { p: Row; month: string; onClose: () => void }) {
  const { run } = useFeedback();
  const [f, setF] = useState({ bonus: String(p.bonus), other: String(p.other_deduction) });
  return <Dialog title={`Adjust pay for ${p.staff_name}`} onClose={onClose}><form className="stack" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api.patch(`/api/payroll/${month}/${p.staff_id}`, { bonus: Number(f.bonus), otherDeduction: Number(f.other) }), 'Payslip updated')) onClose(); }}><Field label="Bonus or commission (USD)"><input type="number" min={0} step="0.01" required autoFocus value={f.bonus} onChange={(e) => setF({ ...f, bonus: e.target.value })} /></Field><Field label="Other deduction (USD)"><input type="number" min={0} step="0.01" required value={f.other} onChange={(e) => setF({ ...f, other: e.target.value })} /></Field><button className="primary">Save</button></form></Dialog>;
}

export function MyWork() {
  const { user } = useSession();
  const { data: me, reload } = useApi<{ record: Row | null }>('/api/attendance/me', 'staff');
  const { data: schedule } = useApi<Row[]>(`/api/schedule?from=${today()}`, 'staff');
  const { data: leave, reload: reloadLeave } = useApi<Row[]>('/api/leave', 'staff');
  const { run, toast } = useFeedback();
  const [f, setF] = useState({ type: 'Annual', from: today(1), to: today(1), reason: '' });
  const r = me?.record;
  const done = Boolean(r?.check_out);
  return (
    <Page title="My work">
      <section className="panel">
        <h2>{r ? (done ? 'You finished today' : 'You are checked in') : 'You have not checked in today'}</h2>
        {r && <p>In at {time(r.check_in)}{r.check_out && `, out at ${time(r.check_out)}`}{r.late_minutes > 0 && `, ${r.late_minutes} minutes late`}</p>}
        {!done && <button className="primary big" onClick={() => void run(async () => { const a = await api.post('/api/attendance/clock'); toast(`${a.action} recorded`); reload(); })}>{r ? 'Check out' : 'Check in'}</button>}
      </section>
      <h2>My next 7 days</h2>
      <Table rows={(schedule ?? []).filter((s) => s.staff_id === user!.staffId).sort((a, b) => a.work_date.localeCompare(b.work_date))} keyOf={(s) => s.work_date} empty="No shifts scheduled." cols={[{ label: 'Date', cell: (s) => day(s.work_date) }, { label: 'Shift', cell: (s) => s.shift_name }]} />
      <h2>Request leave</h2>
      <form className="row panel" onSubmit={(e) => { e.preventDefault(); void run(() => api.post('/api/leave', f), 'Leave requested').then(reloadLeave); }}>
        <Field label="Type"><select value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })}>{['Annual', 'Sick', 'Special', 'Unpaid'].map((t) => <option key={t}>{t}</option>)}</select></Field>
        <Field label="From"><input type="date" required value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} /></Field><Field label="To"><input type="date" required min={f.from} value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} /></Field>
        <Field label="Reason"><input value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></Field><button className="primary">Send request</button>
      </form>
      <Table rows={(leave ?? []).filter((l) => l.staff_id === user!.staffId)} keyOf={(l) => l.leave_id} empty="You have no leave requests." cols={[{ label: 'Type', cell: (l) => l.leave_type }, { label: 'Dates', cell: (l) => `${day(l.from_date)} to ${day(l.to_date)}` }, { label: 'Status', cell: (l) => <Badge s={l.status} /> }]} />
    </Page>
  );
}
