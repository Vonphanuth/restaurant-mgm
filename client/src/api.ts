import { useCallback, useEffect, useState } from 'react';

// API rows are plain JSON objects whose shape is defined by the server queries.
export type Row = Record<string, any>;

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const raw = body instanceof Blob;
  let r: Response;
  try {
    r = await fetch(url, {
      method,
      headers: body === undefined ? {} : { 'content-type': raw ? body.type : 'application/json' },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Check the network connection.');
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (r.status === 401 && !url.startsWith('/api/auth/')) window.dispatchEvent(new Event('signed-out'));
    throw new ApiError(r.status, data.error ?? 'Something went wrong. Please try again.');
  }
  return data as T;
}
export const api = {
  get: <T = Row>(url: string) => call<T>('GET', url),
  post: <T = Row>(url: string, body: unknown = {}) => call<T>('POST', url, body),
  put: <T = Row>(url: string, body: unknown = {}) => call<T>('PUT', url, body),
  patch: <T = Row>(url: string, body: unknown = {}) => call<T>('PATCH', url, body),
};

// ---------- Live updates ----------
type Listener = (topics: string[] | null) => void;
const listeners = new Set<Listener>();
let source: EventSource | null = null;
export function connectLive() {
  if (source) return;
  source = new EventSource('/api/events');
  source.onopen = () => listeners.forEach((l) => l(null)); // catch up on anything missed while offline
  source.onmessage = (e) => {
    const topics = JSON.parse(e.data) as string[];
    listeners.forEach((l) => l(topics));
  };
}
export function disconnectLive() {
  source?.close();
  source = null;
}

/** Load data, keep the last result on screen while refreshing, and reload when a live topic arrives. */
export function useApi<T = Row>(url: string | null, topics = '', pollSeconds = 60) {
  const [state, setState] = useState<{ data?: T; error?: string; url?: string }>({});
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!url) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      api
        .get<T>(url)
        .then((data) => live && setState({ data, url }))
        .catch((e: Error) => live && setState((s) => ({ data: s.url === url ? s.data : undefined, error: e.message, url })));
    void load();
    const wanted = topics.split(' ').filter(Boolean);
    const listener: Listener = (t) => {
      if (t && !t.some((x) => wanted.includes(x))) return;
      clearTimeout(timer);
      timer = setTimeout(load, 120);
    };
    if (wanted.length) listeners.add(listener);
    const poll = setInterval(load, pollSeconds * 1000);
    return () => {
      live = false;
      clearTimeout(timer);
      clearInterval(poll);
      listeners.delete(listener);
    };
  }, [url, topics, tick, pollSeconds]);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  return { data: state.data, error: state.error, stale: state.url !== url, reload };
}

// ---------- Formatting (always Phnom Penh time) ----------
const TZ = 'Asia/Phnom_Penh';
export const usd = (n: number | string) => {
  const v = Number(n);
  return `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
export const khr = (n: number) => `${Math.round(n).toLocaleString('en-US')} KHR`;
export const toKhr = (amount: number, rate: number) => khr(Math.round((amount * rate) / 100) * 100);
export const time = (d: string) => new Date(d).toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
export const dateTime = (d: string) => new Date(d).toLocaleString('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
export const today = (offset = 0) => new Date(Date.now() + offset * 86_400_000).toLocaleDateString('en-CA', { timeZone: TZ });
/** Value of a datetime-local input, read as Phnom Penh time (UTC+7, no daylight saving). */
export const localToIso = (v: string) => `${v}:00+07:00`;
export const nowLocal = (addMinutes = 0) => new Date(Date.now() + 7 * 3_600_000 + addMinutes * 60_000).toISOString().slice(0, 16);
export const day = (d: string) => new Date(`${d.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', ...(d.slice(0, 4) === today().slice(0, 4) ? {} : { year: 'numeric' }) });

export function useNow(seconds = 20) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), seconds * 1000);
    return () => clearInterval(t);
  }, [seconds]);
  return now;
}
