// MySpace.jsx — "Mi espacio": consumo del plan y pestañas Apps | Archivos | Dominios | Bases de datos
import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { useTranslation } from '../i18n';
import VideoBackground from '../components/VideoBackground';
import FileManager from '../components/FileManager';
import SpaceApps from '../components/space/SpaceApps';
import SpaceDomains from '../components/space/SpaceDomains';
import SpaceDatabases from '../components/space/SpaceDatabases';

const TABS = ['apps', 'files', 'domains', 'databases'];

const GREEN = '#10b981', RED = '#ef4444', AMBER = '#f59e0b';
const MB = 1024 * 1024;
const glass = {
  background: 'var(--px-glass-bg)', border: '1px solid var(--px-glass-border)', borderRadius: 20, padding: 20,
  boxShadow: 'var(--px-glass-shadow)', backdropFilter: 'var(--px-glass-blur)', WebkitBackdropFilter: 'var(--px-glass-blur)',
};
const muted = { color: 'var(--px-muted)', fontSize: 13 };

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), 4);
  return `${(n / 1024 ** i).toFixed(i > 1 ? 1 : 0)} ${u[i]}`;
}

function Meter({ label, pct, value, detail }) {
  const p = Math.max(0, Math.min(100, pct || 0));
  return (
    <div style={glass}>
      <div style={muted}>{label}</div>
      <div style={{ fontSize: 26, fontWeight: 800, margin: '6px 0 10px', color: 'var(--px-white)' }}>{value}</div>
      <div style={{ height: 6, borderRadius: 99, background: 'var(--px-border)', overflow: 'hidden' }}>
        <div style={{ width: `${pct ? Math.max(2, p) : 0}%`, height: '100%', background: p > 85 ? RED : p > 70 ? AMBER : GREEN, transition: 'width .4s ease' }} />
      </div>
      <div style={{ ...muted, fontSize: 12, marginTop: 8 }}>{detail}</div>
    </div>
  );
}

export default function MySpace() {
  const { user, loading } = useAuth();
  const navigate = useNavigate();
  const t = useTranslation().space;
  const [data, setData] = useState(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('apps');
  const [domainFocus, setDomainFocus] = useState(null);   // app elegida al pulsar "Dominios" en su tarjeta
  const [reloadKey, setReloadKey] = useState(0);
  const reload = useCallback(() => setReloadKey(k => k + 1), []);

  useEffect(() => {
    if (!loading && !user) navigate('/login');
  }, [user, loading, navigate]);

  // Se refresca cada 15 s: la RAM en uso cambia sola
  useEffect(() => {
    if (!user) return undefined;
    let alive = true;
    const load = () => fetch('/api/space', { credentials: 'include' })
      .then(async (r) => {
        if (!alive) return;
        if (r.status === 404) { setMissing(true); return; }
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || `Error ${r.status}`);
        setData(d);
        setError('');
      })
      .catch((e) => { if (alive) setError(e.message); });
    load();
    const id = setInterval(load, 15000);
    return () => { alive = false; clearInterval(id); };
  }, [user, reloadKey]);

  if (loading || !user) return null;

  const page = (children) => (
    <div className="page-transition" style={{ maxWidth: 1100, margin: '0 auto', padding: '48px 24px 120px' }}>
      <VideoBackground veil="strong" />
      {children}
    </div>
  );

  if (missing) {
    return page(
      <div style={{ ...glass, maxWidth: 480, margin: '10vh auto 0', textAlign: 'center', padding: 32 }}>
        <p style={{ color: 'var(--px-white)', fontSize: 16, margin: '0 0 20px' }}>{t.none}</p>
        <Link to="/dashboard" className="px-btn" style={{ textDecoration: 'none', display: 'inline-block' }}>{t.back}</Link>
      </div>,
    );
  }
  if (!data) return page(<p style={error ? { color: RED } : muted}>{error || t.loading}</p>);

  const { space, usage } = data;
  const ramPct = (usage.ramUsedBytes / (space.ramMb * MB)) * 100;
  const diskPct = (usage.diskBytes / (space.diskMb * MB)) * 100;

  return page(
    <>
      <div style={{ marginBottom: 24 }}>
        <span className="px-badge" style={{ display: 'inline-block', marginBottom: 14 }}>{t.badge}</span>
        <h1 style={{ fontSize: 'clamp(32px, 5vw, 52px)', fontWeight: 800, letterSpacing: '-0.035em', margin: 0, color: 'var(--px-white)' }}>{t.title}</h1>
        <p style={{ ...muted, margin: '6px 0 0' }}>{t.sub}</p>
      </div>

      {space.suspended && (
        <div style={{ ...glass, borderColor: 'rgba(245,158,11,0.4)', color: AMBER, fontSize: 14, marginBottom: 16 }}>{t.suspended}</div>
      )}
      {error && <p style={{ color: RED, fontSize: 13 }}>{error}</p>}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 12, marginBottom: 24 }}>
        <Meter label={t.ram} pct={ramPct} value={`${Math.round(ramPct)}%`}
          detail={t.ram_detail(fmtBytes(usage.ramUsedBytes), space.ramMb, usage.ramReservedMb)} />
        <Meter label={t.disk} pct={diskPct} value={`${Math.round(diskPct)}%`}
          detail={t.disk_detail(fmtBytes(usage.diskBytes), fmtBytes(space.diskMb * MB))} />
        <Meter label={t.deploys} pct={(usage.deploys / space.maxDeploys) * 100} value={`${usage.deploys} / ${space.maxDeploys}`}
          detail={`${t.domains_quota(usage.domains ?? 0, space.maxDomains)} · ${t.db_quota(usage.databases ?? 0, space.maxDbs)}`} />
      </div>

      <div role="tablist" className="glass" style={{ display: 'flex', gap: 4, padding: 4, borderRadius: 999, marginBottom: 20, width: 'fit-content', maxWidth: '100%', overflowX: 'auto' }}>
        {TABS.map(id => (
          <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)} style={{
            padding: '8px 18px', fontSize: 14, fontWeight: 600, borderRadius: 999, border: 'none', cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: 'inherit',
            background: tab === id ? 'var(--px-accent)' : 'transparent',
            color: tab === id ? 'var(--px-accent-fg)' : 'var(--px-muted)',
          }}>
            {t.tabs[id]}
          </button>
        ))}
      </div>

      {tab === 'apps' && (
        <SpaceApps t={t} suspended={space.suspended} onChange={reload}
          onGoDomains={(sub) => { setDomainFocus(sub); setTab('domains'); }} />
      )}
      {tab === 'domains' && <SpaceDomains t={t} focus={domainFocus} suspended={space.suspended} onChange={reload} />}
      {tab === 'databases' && <SpaceDatabases t={t} suspended={space.suspended} onChange={reload} />}
      {tab === 'files' && (
      <FileManager
        base="/space/files"
        rootLabel={t.files_title}
        heading={(
          <div>
            <h2 style={{ fontSize: 24, fontWeight: 800, margin: 0, color: 'var(--px-white)' }}>{t.files_title}</h2>
            <p style={{ ...muted, margin: '4px 0 0' }}>{t.files_hint}</p>
          </div>
        )}
      />
      )}
    </>,
  );
}
