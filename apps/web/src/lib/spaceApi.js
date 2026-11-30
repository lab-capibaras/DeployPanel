// spaceApi.js — llamadas a /api/space ("Mi espacio") y estilos comunes de sus pestañas

export async function spaceFetch(path, options = {}) {
  const res = await fetch(`/api/space${path}`, {
    ...options,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Error ${res.status}`), { status: res.status, body: data });
  return data;
}

export const GREEN = '#10b981', RED = '#ef4444', AMBER = '#f59e0b';
export const MONO = "'JetBrains Mono', ui-monospace, monospace";
export const glass = {
  background: 'var(--px-glass-bg)', border: '1px solid var(--px-glass-border)', borderRadius: 20, padding: 20,
  boxShadow: 'var(--px-glass-shadow)', backdropFilter: 'var(--px-glass-blur)', WebkitBackdropFilter: 'var(--px-glass-blur)',
};
export const muted = { color: 'var(--px-muted)', fontSize: 13 };
export const btn = (variant = 'default') => ({
  padding: '7px 14px', fontSize: 13, fontWeight: 600, borderRadius: 999, cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: 'inherit',
  border: `1px solid ${variant === 'danger' ? 'rgba(239,68,68,0.4)' : variant === 'primary' ? 'var(--px-accent)' : 'var(--px-glass-border)'}`,
  background: variant === 'primary' ? 'var(--px-accent)' : variant === 'danger' ? 'rgba(239,68,68,0.08)' : 'var(--px-glass-hover)',
  color: variant === 'primary' ? 'var(--px-accent-fg)' : variant === 'danger' ? RED : 'var(--px-white)',
});
export const input = {
  width: '100%', boxSizing: 'border-box', padding: '10px 14px', fontSize: 14, borderRadius: 12, outline: 'none', fontFamily: 'inherit',
  border: '1px solid var(--px-glass-border)', background: 'var(--px-glass-hover)', color: 'var(--px-white)', minWidth: 0,
};
export const stateColor = (s) => (s === 'running' ? GREEN : s === 'oom' || s === 'dead' ? RED : s === 'restarting' || s === 'building' ? AMBER : 'var(--px-muted)');

export function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), 4);
  return `${(n / 1024 ** i).toFixed(i > 1 ? 1 : 0)} ${u[i]}`;
}
