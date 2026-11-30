// SpaceDomains.jsx — Mi espacio → Dominios: agregar, verificar por TXT y quitar dominios propios
import { useCallback, useEffect, useState } from 'react';
import { spaceFetch, glass, muted, btn, input, MONO, RED, GREEN, AMBER } from '../../lib/spaceApi';

const STATUS_COLOR = { pending: AMBER, verified: 'var(--px-accent)', active: GREEN };

function Record({ label, name, value }) {
  const copy = (v) => navigator.clipboard?.writeText(v).catch(() => {});
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr)', gap: 4, padding: '8px 10px', borderRadius: 12, background: 'var(--px-glass-hover)' }}>
      <span style={{ ...muted, fontSize: 11, fontWeight: 700 }}>{label}</span>
      {[name, value].map((v, i) => (
        <span key={i} style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <code style={{ fontFamily: MONO, fontSize: 12, color: 'var(--px-white)', wordBreak: 'break-all', flex: 1 }}>{v}</code>
          <button type="button" aria-label={`Copiar ${v}`} onClick={() => copy(v)}
            style={{ background: 'none', border: 'none', color: 'var(--px-muted)', cursor: 'pointer', fontSize: 12, flexShrink: 0 }}>⧉</button>
        </span>
      ))}
    </div>
  );
}

export default function SpaceDomains({ t, focus, suspended, onChange }) {
  const [data, setData] = useState(null);
  const [apps, setApps] = useState([]);
  const [domain, setDomain] = useState('');
  const [appId, setAppId] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const reload = useCallback(() => setReloadKey(k => k + 1), []);

  useEffect(() => {
    let alive = true;
    Promise.all([spaceFetch('/domains'), spaceFetch('/apps')])
      .then(([d, a]) => {
        if (!alive) return;
        setData(d);
        setApps(a.apps);
        // Al llegar desde el botón "Dominios" de una app, esa queda elegida
        setAppId(prev => prev || a.apps.find(x => x.subdomain === focus)?.containers[0].id || a.apps[0]?.containers[0].id || '');
      })
      .catch((e) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [reloadKey, focus]);

  async function add(e) {
    e.preventDefault();
    setBusy('add'); setError(''); setNotice('');
    try {
      await spaceFetch('/domains', { method: 'POST', body: JSON.stringify({ domain, appId }) });
      setDomain('');
      onChange?.();
    } catch (err) { setError(err.message); } finally { setBusy(''); reload(); }
  }

  async function verify(d) {
    setBusy(d.domain); setError(''); setNotice('');
    try {
      const r = await spaceFetch(`/domains/${encodeURIComponent(d.domain)}/verify`, { method: 'POST' });
      setNotice(r.warning || t.domain_verified(r.redeploying));
    } catch (err) { setError(err.message); } finally { setBusy(''); reload(); }
  }

  async function remove(d) {
    if (!confirm(`${t.act.remove} ${d.domain}?`)) return;
    setBusy(d.domain); setError(''); setNotice('');
    try {
      await spaceFetch(`/domains/${encodeURIComponent(d.domain)}`, { method: 'DELETE' });
      onChange?.();
    } catch (err) { setError(err.message); } finally { setBusy(''); reload(); }
  }

  if (!data) return error ? <p style={{ color: RED }}>{error}</p> : <p style={muted}>…</p>;
  const full = data.domains.length >= data.max;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <form onSubmit={add} style={{ ...glass, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <strong style={{ color: 'var(--px-white)', fontSize: 15, flex: '1 1 100%' }}>{t.domains_title} <span style={{ ...muted, fontWeight: 400 }}>· {t.domains_quota(data.domains.length, data.max)}</span></strong>
        <input value={domain} onChange={(e) => setDomain(e.target.value.trim().toLowerCase())} placeholder={t.domain_ph} aria-label={t.domain_ph}
          style={{ ...input, flex: '2 1 220px', fontFamily: MONO }} />
        <select value={appId} onChange={(e) => setAppId(e.target.value)} aria-label={t.domain_app} style={{ ...input, flex: '1 1 160px' }}>
          {apps.map(a => <option key={a.containers[0].id} value={a.containers[0].id} style={{ background: 'var(--px-bg)' }}>{a.subdomain}</option>)}
        </select>
        <button type="submit" style={btn('primary')} disabled={!domain || !appId || full || busy === 'add' || suspended}>{busy === 'add' ? '…' : t.domain_add}</button>
        <p style={{ ...muted, fontSize: 12, margin: 0, flex: '1 1 100%' }}>{t.domain_note}</p>
      </form>

      {error && <p style={{ color: RED, fontSize: 13, margin: 0 }}>{error}</p>}
      {notice && <div style={{ ...glass, padding: '10px 16px', color: GREEN, fontSize: 14 }}>{notice}</div>}
      {data.domains.length === 0 && <p style={{ ...muted, margin: 0 }}>{t.domains_empty}</p>}

      {data.domains.map(d => (
        <div key={d.domain} style={glass}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <span style={{ fontFamily: MONO, fontWeight: 700, color: 'var(--px-white)', wordBreak: 'break-all' }}>{d.domain}</span>
            <span style={{ ...muted, fontSize: 12 }}>→ {d.subdomain}</span>
            <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.05em', textTransform: 'uppercase', color: STATUS_COLOR[d.status] }}>● {t.domain_status[d.status]}</span>
            <span style={{ flex: 1 }} />
            {d.status === 'pending' && <button style={btn('primary')} disabled={busy === d.domain} onClick={() => verify(d)}>{busy === d.domain ? '…' : t.domain_verify}</button>}
            {d.status === 'verified' && <button style={btn()} disabled={busy === d.domain || suspended} onClick={() => verify(d)}>{busy === d.domain ? '…' : t.act.redeploy}</button>}
            <button style={btn('danger')} disabled={busy === d.domain} onClick={() => remove(d)}>{t.act.remove}</button>
          </div>
          {d.status !== 'active' && (
            <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <span style={{ ...muted, fontSize: 12 }}>{t.domain_steps}</span>
              <Record label={t.domain_txt} name={d.dns.txt.name} value={d.dns.txt.value} />
              <Record label={t.domain_cname} name={d.dns.target.name} value={d.dns.target.value} />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
