import { useState } from 'react';
import { api, dateTime, khr, today, useApi, type Row } from '../api';
import { useFeedback, useSession } from '../session';
import { Badge, Dialog, Field, Loading, Page, Table, Tabs } from '../ui';

const ROLES = ['Admin', 'Manager', 'Cashier', 'Waiter', 'Chef'];
export function Security() {
  const { can } = useSession();
  const tabs = [...(can('users.view') ? ['Users', 'Permissions'] : []), 'Audit log', 'Login history'];
  const [tab, setTab] = useState(tabs[0]!);
  return <Page title="Security" actions={<Tabs tabs={tabs} value={tab} onChange={setTab} />}>{tab === 'Users' ? <Users /> : tab === 'Permissions' ? <Permissions /> : tab === 'Audit log' ? <Audit /> : <Logins />}</Page>;
}
function Users() {
  const { data, error, reload } = useApi<Row[]>('/api/users');
  const { run } = useFeedback();
  const { can } = useSession();
  const [editing, setEditing] = useState<Row | null>(null);
  if (!data) return <Loading error={error} />;
  const patch = (u: Row, b: object, msg: string) => void run(() => api.patch(`/api/users/${u.user_id}`, b), msg).then(reload);
  return <>
    {can('users.edit') && <div className="row"><button className="primary" onClick={() => setEditing({})}>Add user</button></div>}
    <Table rows={data} keyOf={(u) => u.user_id} cols={[{ label: 'User', cell: (u) => <><strong>{u.username}</strong><br /><small>{u.name}</small></> }, { label: 'Roles', cell: (u) => u.roles.join(', ') }, { label: 'PIN', cell: (u) => (u.has_pin ? 'Set' : 'None') }, { label: 'Status', cell: (u) => <Badge s={u.locked ? 'Locked' : u.is_active ? 'Active' : 'Inactive'} /> },
      { label: '', cell: (u) => can('users.edit') && <div className="row">{u.locked && <button className="primary" onClick={() => patch(u, { unlock: true }, 'Account unlocked')}>Unlock</button>}<button onClick={() => setEditing(u)}>Edit</button><button onClick={() => patch(u, { isActive: !u.is_active }, u.is_active ? 'Account disabled' : 'Account enabled')}>{u.is_active ? 'Disable' : 'Enable'}</button></div> }]} />
    {editing && <UserForm u={editing} onClose={() => { setEditing(null); reload(); }} />}
  </>;
}
function UserForm({ u, onClose }: { u: Row; onClose: () => void }) {
  const { data: staff } = useApi<Row[]>('/api/staff');
  const { run } = useFeedback();
  const isNew = !u.user_id;
  const customer = Boolean(u.customer_id);
  const [f, setF] = useState({ username: '', password: '', pin: '', staffId: '', roles: (u.roles ?? ['Waiter']) as string[] });
  const save = () => {
    const common = { password: f.password || undefined, pin: f.pin || undefined };
    return isNew ? api.post('/api/users', { ...common, username: f.username, staffId: Number(f.staffId), roles: f.roles }) : api.patch(`/api/users/${u.user_id}`, customer ? common : { ...common, roles: f.roles });
  };
  return (
    <Dialog title={isNew ? 'Add user' : `Edit ${u.username}`} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (await run(save, 'User saved')) onClose(); }}>
        {isNew && <><Field label="Staff member"><select required autoFocus value={f.staffId} onChange={(e) => setF({ ...f, staffId: e.target.value })}><option value="">Choose</option>{staff?.filter((s) => !s.username && s.is_active).map((s) => <option key={s.staff_id} value={s.staff_id}>{s.staff_name}</option>)}</select></Field>
          <Field label="Username"><input required autoCapitalize="none" autoComplete="off" value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} /></Field></>}
        <Field label={isNew ? 'Password' : 'New password'} hint={isNew ? 'At least 8 characters' : 'Leave empty to keep it'}><input type="password" autoComplete="new-password" minLength={8} required={isNew} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></Field>
        {!customer && <><Field label={isNew ? 'PIN' : 'New PIN'} hint="4 to 6 digits"><input type="password" autoComplete="off" inputMode="numeric" pattern="\d{4,6}" value={f.pin} onChange={(e) => setF({ ...f, pin: e.target.value })} /></Field>
          <fieldset><legend>Roles</legend><div className="chips">{ROLES.map((r) => <button key={r} type="button" aria-pressed={f.roles.includes(r)} onClick={() => setF({ ...f, roles: f.roles.includes(r) ? f.roles.filter((x) => x !== r) : [...f.roles, r] })}>{r}</button>)}</div></fieldset></>}
        <button className="primary">Save user</button>
      </form>
    </Dialog>
  );
}
function Permissions() {
  const { data, error, reload } = useApi<{ roles: Row[]; permissions: Row[] }>('/api/permissions');
  const { run } = useFeedback();
  const { can } = useSession();
  if (!data) return <Loading error={error} />;
  const toggle = (r: Row, code: string) => void run(() => api.put(`/api/permissions/${r.role_name}`, { perms: r.perms.includes(code) ? r.perms.filter((p: string) => p !== code) : [...r.perms, code] }), `${r.role_name} updated`).then(reload);
  return <><p>Changes apply immediately. The Admin role always has full access.</p>
    <div className="table-wrap"><table className="matrix"><thead><tr><th>Permission</th>{data.roles.map((r) => <th key={r.role_name}>{r.role_name}</th>)}</tr></thead><tbody>{data.permissions.map((p) => <tr key={p.permission_code}><td data-label="Permission"><strong>{p.module}</strong> {p.description}</td>{data.roles.map((r) => <td key={r.role_name} data-label={r.role_name}><input type="checkbox" aria-label={`${r.role_name}: ${p.description}`} checked={r.perms.includes(p.permission_code)} disabled={r.role_name === 'Admin' || !can('users.edit')} onChange={() => toggle(r, p.permission_code)} /></td>)}</tr>)}</tbody></table></div></>;
}
function Audit() {
  const [search, setSearch] = useState('');
  const { data, error } = useApi<Row[]>(`/api/audit?search=${encodeURIComponent(search)}`, 'orders billing', 30);
  return <><Field label="Search the log"><input type="search" value={search} onChange={(e) => setSearch(e.target.value)} /></Field>
    {data ? <Table rows={data} keyOf={(a) => a.audit_id} empty="No matching entries." cols={[{ label: 'Time', cell: (a) => dateTime(a.created_at) }, { label: 'User', cell: (a) => a.username ?? 'Guest' }, { label: 'Action', cell: (a) => <strong>{a.action}</strong> }, { label: 'Record', cell: (a) => `${a.entity} ${a.entity_id}` }, { label: 'Approved by', cell: (a) => a.approver }, { label: 'Details', cell: (a) => <code>{JSON.stringify(a.detail).slice(0, 220)}</code> }, { label: 'IP address', cell: (a) => a.ip_address }]} /> : <Loading error={error} />}</>;
}
function Logins() {
  const { data, error } = useApi<Row[]>('/api/logins');
  return data ? <Table rows={data} keyOf={(l) => l.login_id} cols={[{ label: 'Time', cell: (l) => dateTime(l.created_at) }, { label: 'Username', cell: (l) => l.username }, { label: 'Method', cell: (l) => l.method }, { label: 'Result', cell: (l) => <span className={`badge ${l.success ? 'good' : 'bad'}`}>{l.success ? 'Success' : 'Failed'}</span> }, { label: 'IP address', cell: (l) => l.ip_address }, { label: 'Device', cell: (l) => <small>{l.device.slice(0, 80)}</small> }]} /> : <Loading error={error} />;
}

export function Settings() {
  const { data, error, reload } = useApi<{ settings: Row[]; rates: Row[]; branch: Row }>('/api/settings');
  return data ? <SettingsForm key={JSON.stringify(data)} data={data} reload={reload} /> : <Loading error={error} />;
}
function SettingsForm({ data, reload }: { data: { settings: Row[]; rates: Row[]; branch: Row }; reload: () => void }) {
  const { can, refresh } = useSession();
  const { run } = useFeedback();
  const edit = can('settings.edit');
  const [rate, setRate] = useState({ date: today(), rate: String(data.rates[0]?.khr_per_usd ?? 4100) });
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(data.settings.map((s) => [s.key, s.value])));
  const [b, setB] = useState({ name: data.branch.name, address: data.branch.address, phone: data.branch.phone, vatTin: data.branch.vat_tin });
  const after = async () => { await refresh(); reload(); };
  return (
    <Page title="Settings">
      {!edit && <p className="alert info">Only an administrator can change settings.</p>}
      <fieldset disabled={!edit} className="plain">
        <section className="panel"><h2>Daily exchange rate</h2>
          <form className="row" onSubmit={(e) => { e.preventDefault(); void run(async () => { await api.put('/api/fx-rate', { date: rate.date, rate: Number(rate.rate) }); await after(); }, 'Exchange rate saved'); }}>
            <Field label="Date"><input type="date" required value={rate.date} onChange={(e) => setRate({ ...rate, date: e.target.value })} /></Field><Field label="KHR for 1 USD"><input type="number" min={1000} max={20000} step={1} required value={rate.rate} onChange={(e) => setRate({ ...rate, rate: e.target.value })} /></Field><button className="primary">Save rate</button></form>
          <p className="fine">Recent: {data.rates.slice(0, 5).map((r) => `${r.rate_date} ${khr(r.khr_per_usd)}`).join('; ')}. Bills keep the rate from the moment they were issued.</p></section>
        <section className="panel"><h2>Receipt details</h2>
          <form className="grid2" onSubmit={(e) => { e.preventDefault(); void run(async () => { await api.put('/api/branch', b); reload(); }, 'Receipt details saved'); }}>
            <Field label="Branch name"><input required value={b.name} onChange={(e) => setB({ ...b, name: e.target.value })} /></Field><Field label="Phone"><input required value={b.phone} onChange={(e) => setB({ ...b, phone: e.target.value })} /></Field><Field label="Address"><input required value={b.address} onChange={(e) => setB({ ...b, address: e.target.value })} /></Field><Field label="VAT TIN"><input required value={b.vatTin} onChange={(e) => setB({ ...b, vatTin: e.target.value })} /></Field><button className="primary span">Save receipt details</button></form></section>
        <section className="panel"><h2>Rules and rates</h2>
          <form className="grid2" onSubmit={(e) => { e.preventDefault(); void run(async () => { await api.put('/api/settings', values); await after(); }, 'Settings saved'); }}>
            {data.settings.map((s) => <Field key={s.key} label={label(s.key)} hint={s.description}>{['true', 'false'].includes(s.value) ? <select value={values[s.key]} onChange={(e) => setValues({ ...values, [s.key]: e.target.value })}><option value="true">Yes</option><option value="false">No</option></select> : <input value={values[s.key]} onChange={(e) => setValues({ ...values, [s.key]: e.target.value })} />}</Field>)}
            <button className="primary big span">Save settings</button></form></section>
      </fieldset>
    </Page>
  );
}
const label = (k: string) => {
  const s = k.replaceAll('_', ' ').replace(/\b(vat|nssf|qr|usd|khr)\b/g, (x) => x.toUpperCase()).replace(' pct', ' %');
  return s[0]!.toUpperCase() + s.slice(1);
};
