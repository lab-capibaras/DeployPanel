// adminApi.js — llamadas a /api/admin de la Console (sesión de StarDest + sesión TOTP de consola)
import { useCallback, useEffect, useState } from 'react';

/* ─── API ─── */
// La sesión de StarDest va en la cookie httpOnly auth_token (credentials: 'include');
// la sesión de consola (TOTP) va aparte en el header X-Admin-Token.
export class TotpRequired extends Error {}

export async function adminFetch(path, options = {}) {
  const res = await fetch(`/api/admin${path}`, {
    ...options,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Token': sessionStorage.getItem('admin_token') || '',
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.code === 'TOTP_REQUIRED') {
    sessionStorage.removeItem('admin_token');
    throw new TotpRequired();
  }
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

export async function adminAction(path, options, onLocked) {
  try {
    return await adminFetch(path, options);
  } catch (e) {
    if (e instanceof TotpRequired) onLocked();
    else alert(e.message);
    return null;
  }
}

export function useAdminData(path, onLocked, intervalMs = 0) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const run = () => adminFetch(path)
      .then((next) => {
        if (cancelled) return;
        setData(next);
        setError('');
      })
      .catch((e) => {
        if (cancelled) return;
        if (e instanceof TotpRequired) onLocked();
        else setError(e.message);
      });
    run();
    const t = intervalMs ? setInterval(run, intervalMs) : null;
    return () => {
      cancelled = true;
      if (t) clearInterval(t);
    };
  }, [path, onLocked, intervalMs, reloadKey]);
  const reload = useCallback(() => setReloadKey(k => k + 1), []);
  return { data, error, reload };
}
