import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { api, connectLive, dateTime, disconnectLive, khr, useApi, type Row } from './api';
import { SessionContext, useFeedback, useSession, type Session } from './session';
import { Dialog, Empty, Field, Loading } from './ui';
import { Login } from './pages/Login';

const page = <K extends string>(load: () => Promise<Record<K, React.ComponentType>>, name: K) => lazy(async () => ({ default: (await load())[name] }));
const Dashboard = page(() => import('./pages/Reports'), 'Dashboard');
const Reports = page(() => import('./pages/Reports'), 'Reports');
const Floor = page(() => import('./pages/Floor'), 'Floor');
const Orders = page(() => import('./pages/Orders'), 'Orders');
const OrderScreen = page(() => import('./pages/Orders'), 'OrderScreen');
const Delivery = page(() => import('./pages/Orders'), 'Delivery');
const Kitchen = page(() => import('./pages/Kitchen'), 'Kitchen');
const Billing = page(() => import('./pages/Billing'), 'Billing');
const Reservations = page(() => import('./pages/Guests'), 'Reservations');
const Customers = page(() => import('./pages/Guests'), 'Customers');
const Menu = page(() => import('./pages/Menu'), 'Menu');
const Promotions = page(() => import('./pages/Menu'), 'Promotions');
const Inventory = page(() => import('./pages/Inventory'), 'Inventory');
const Staff = page(() => import('./pages/Staff'), 'Staff');
const MyWork = page(() => import('./pages/Staff'), 'MyWork');
const Security = page(() => import('./pages/Admin'), 'Security');
const Settings = page(() => import('./pages/Admin'), 'Settings');
const GuestMenu = page(() => import('./pages/Public'), 'GuestMenu');
const Reserve = page(() => import('./pages/Public'), 'Reserve');
const Track = page(() => import('./pages/Public'), 'Track');
const Account = page(() => import('./pages/Public'), 'Account');

const NAV: [string, string, string, React.ComponentType][] = [
  ['/dashboard', 'Dashboard', 'reports.view', Dashboard], ['/tables', 'Tables', 'tables.view', Floor], ['/orders', 'Orders', 'orders.view', Orders], ['/kitchen', 'Kitchen', 'kds.view', Kitchen],
  ['/billing', 'Billing', 'billing.view', Billing], ['/reservations', 'Reservations', 'reservations.view', Reservations], ['/delivery', 'Delivery', 'delivery.view', Delivery],
  ['/customers', 'Customers', 'customers.view', Customers], ['/menu-admin', 'Menu', 'menu.view', Menu], ['/promotions', 'Promotions', 'promotions.view', Promotions], ['/inventory', 'Inventory', 'inventory.view', Inventory],
  ['/staff', 'Staff', 'staff.view', Staff], ['/reports', 'Reports', 'reports.view', Reports], ['/security', 'Security', 'audit.view', Security], ['/settings', 'Settings', 'settings.view', Settings],
];
const HOME: Record<string, string> = { Admin: '/dashboard', Manager: '/dashboard', Cashier: '/billing', Waiter: '/tables', Chef: '/kitchen' };

function Bell() {
  const { data } = useApi<Row[]>('/api/notifications', 'notifications');
  const [open, setOpen] = useState(false);
  const [seen, setSeen] = useState(() => Number(localStorage.getItem('rmgm-seen') ?? 0));
  const { toast } = useFeedback();
  const { user } = useSession();
  const last = useRef<number | null>(null);
  const newest = data?.[0]?.notification_id ?? 0;
  useEffect(() => {
    if (!data) return;
    const relevant = user!.roles.includes('Chef') ? ['Sold Out'] : ['Ready', 'QR Order', 'Website Order'];
    if (last.current !== null) data.filter((n) => n.notification_id > last.current! && relevant.includes(n.kind)).slice(0, 2).forEach((n) => toast(n.message));
    last.current = newest;
  }, [data, newest, toast, user]);
  const unread = data?.filter((n) => n.notification_id > seen).length ?? 0;
  const show = () => {
    setOpen(true);
    setSeen(newest);
    localStorage.setItem('rmgm-seen', String(newest));
  };
  return (
    <>
      <button type="button" onClick={show}>Alerts{unread > 0 && <b className="count">{unread}</b>}</button>
      {open && (
        <Dialog title="Alerts" onClose={() => setOpen(false)}>
          {data?.length ? <ul className="list">{data.map((n) => <li key={n.notification_id}><div><strong>{n.kind}</strong><p className="pre">{n.message}</p></div><small>{dateTime(n.created_at)}</small></li>)}</ul> : <Empty>No alerts in the last two days.</Empty>}
        </Dialog>
      )}
    </>
  );
}

function ChangeCredentials({ onClose }: { onClose: () => void }) {
  const { run } = useFeedback();
  const [f, setF] = useState({ current: '', password: '', pin: '' });
  return (
    <Dialog title="Change password or PIN" onClose={onClose}>
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault();
        if (await run(() => api.post('/api/auth/change', { current: f.current, password: f.password || undefined, pin: f.pin || undefined }), 'Saved')) onClose();
      }}>
        <Field label="Current password"><input type="password" autoComplete="current-password" required autoFocus value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} /></Field>
        <Field label="New password" hint="Leave empty to keep it. At least 8 characters."><input type="password" autoComplete="new-password" minLength={8} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></Field>
        <Field label="New PIN" hint="Leave empty to keep it. 4 to 6 digits."><input type="password" autoComplete="off" inputMode="numeric" pattern="\d{4,6}" value={f.pin} onChange={(e) => setF({ ...f, pin: e.target.value })} /></Field>
        <button className="primary">Save</button>
      </form>
    </Dialog>
  );
}

function StaffShell() {
  const s = useSession();
  const { pathname } = useLocation();
  const [menuPath, setMenuPath] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const { logout, idleMinutes } = s;
  useEffect(() => {
    connectLive();
    return disconnectLive;
  }, []);
  // Automatic sign-out. The kitchen screen stays on because chefs rarely touch it.
  useEffect(() => {
    if (pathname === '/kitchen') return;
    let last = Date.now();
    const touch = () => { last = Date.now(); };
    const events = ['pointerdown', 'keydown', 'scroll'];
    events.forEach((e) => window.addEventListener(e, touch, { passive: true }));
    const t = setInterval(() => { if (Date.now() - last > idleMinutes * 60_000) void logout(); }, 15_000);
    return () => { clearInterval(t); events.forEach((e) => window.removeEventListener(e, touch)); };
  }, [pathname, idleMinutes, logout]);
  const nav = NAV.filter(([, , perm]) => s.can(perm));
  const home = s.user!.roles.map((r) => HOME[r]).find((h) => h && nav.some(([p]) => p === h)) ?? nav[0]?.[0] ?? '/me';
  const open = menuPath === pathname;
  return (
    <div className="shell">
      <a className="skip" href="#main">Skip to content</a>
      <header className="topbar">
        <button type="button" className="menu-toggle" aria-expanded={open} aria-controls="nav" onClick={() => setMenuPath(open ? null : pathname)}>Menu</button>
        <strong className="brand">{s.restaurant}</strong>
        <span className="rate">1 USD = {khr(s.rate)}</span>
        <Bell />
      </header>
      <nav id="nav" className={open ? 'open' : ''} aria-label="Main">
        {nav.map(([to, label]) => <NavLink key={to} to={to}>{label}</NavLink>)}
        <div className="me">
          <NavLink to="/me">My work</NavLink>
          <p><strong>{s.user!.name}</strong><br />{s.user!.roles.join(', ')}</p>
          <button type="button" onClick={() => setChanging(true)}>Password and PIN</button>
          <button type="button" onClick={() => void logout()}>Sign out</button>
        </div>
      </nav>
      <main id="main" tabIndex={-1}>
        <Suspense fallback={<Loading />}>
          <Routes>
            {nav.map(([to, , , C]) => <Route key={to} path={to} element={<C />} />)}
            {s.can('orders.view') && <Route path="/orders/:id" element={<OrderScreen />} />}
            <Route path="/me" element={<MyWork />} />
            <Route path="*" element={<Navigate to={home} replace />} />
          </Routes>
        </Suspense>
      </main>
      {changing && <ChangeCredentials onClose={() => setChanging(false)} />}
    </div>
  );
}

export function App() {
  const [me, setMe] = useState<Omit<Session, 'refresh' | 'logout'> | null>(null);
  const [error, setError] = useState('');
  const refresh = useCallback(async () => {
    try {
      setMe(await api.get('/api/auth/me'));
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  const logout = useCallback(async () => {
    await api.post('/api/auth/logout').catch(() => undefined);
    await refresh();
  }, [refresh]);
  useEffect(() => {
    let live = true;
    api.get('/api/auth/me').then((d) => live && setMe(d as never)).catch((e: Error) => live && setError(e.message));
    const out = () => void refresh();
    window.addEventListener('signed-out', out);
    return () => { live = false; window.removeEventListener('signed-out', out); };
  }, [refresh]);
  const session = useMemo(() => me && { ...me, refresh, logout }, [me, refresh, logout]);
  if (!session) return <div className="center"><Loading error={error} />{error && <button onClick={() => void refresh()}>Try again</button>}</div>;
  return (
    <SessionContext.Provider value={session}>
      <Suspense fallback={<Loading />}>
        <Routes>
          <Route path="/menu/:token" element={<GuestMenu />} />
          <Route path="/order-online" element={<GuestMenu />} />
          <Route path="/reserve" element={<Reserve />} />
          <Route path="/track/:code" element={<Track />} />
          <Route path="/account" element={<Account />} />
          <Route path="*" element={!session.user ? <Login /> : session.user.staffId ? <StaffShell /> : <Navigate to="/account" replace />} />
        </Routes>
      </Suspense>
    </SessionContext.Provider>
  );
}
