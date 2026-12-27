import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, useApi, type Row } from '../api';
import { useSession } from '../session';
import { Field, PinPad, Tabs } from '../ui';

export function Login() {
  const { restaurant, refresh } = useSession();
  const { data: users } = useApi<Row[]>('/api/auth/pin-users');
  const [mode, setMode] = useState<'PIN' | 'Password'>('PIN');
  const [username, setUsername] = useState('');
  const [secret, setSecret] = useState('');
  const [show, setShow] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.post('/api/auth/login', { username, secret, method: mode });
      await refresh();
    } catch (err) {
      setError((err as Error).message);
      setSecret('');
    } finally {
      setBusy(false);
    }
  };
  const picked = users?.find((u) => u.username === username);
  return (
    <main className="login">
      <section>
        <h1>{restaurant}</h1>
        <p>Sign in to start your shift.</p>
        <Tabs tabs={['PIN', 'Password'] as const} value={mode} onChange={(m) => { setMode(m); setSecret(''); setError(''); setUsername(''); }} />
        <form onSubmit={submit} className="stack">
          {mode === 'PIN' ? (
            picked ? (
              <>
                <div className="picked"><span><strong>{picked.name}</strong> {picked.role}</span><button type="button" onClick={() => { setUsername(''); setSecret(''); setError(''); }}>Change</button></div>
                <PinPad value={secret} onChange={setSecret} autoFocus />
              </>
            ) : (
              <div className="people">{users?.map((u) => <button key={u.username} type="button" onClick={() => setUsername(u.username)}><strong>{u.name}</strong><span>{u.role}</span></button>)}</div>
            )
          ) : (
            <>
              <Field label="Username"><input autoComplete="username" autoCapitalize="none" required autoFocus value={username} onChange={(e) => setUsername(e.target.value)} /></Field>
              <Field label="Password"><input type={show ? 'text' : 'password'} autoComplete="current-password" required value={secret} onChange={(e) => setSecret(e.target.value)} /></Field>
              <button type="button" className="link" aria-pressed={show} onClick={() => setShow(!show)}>{show ? 'Hide password' : 'Show password'}</button>
            </>
          )}
          {error && <p className="alert bad" role="alert">{error}</p>}
          {(mode === 'Password' || picked) && <button className="primary big" disabled={busy}>Sign in</button>}
        </form>
      </section>
      <footer><Link to="/order-online">Order online</Link><Link to="/reserve">Book a table</Link><Link to="/account">Customer account</Link></footer>
    </main>
  );
}
