// SpaceApps.jsx — Mi espacio → Apps: iniciar, detener, reiniciar, logs, variables, dominios, redesplegar y borrar
import { useCallback, useEffect, useRef, useState } from 'react';
import { spaceFetch, glass, muted, btn, input, MONO, RED, GREEN, stateColor } from '../../lib/spaceApi';
import SpaceModal from './SpaceModal';
import EnvModal from '../EnvModal';

// Estado de la app (todos sus contenedores juntos)
function appState(app) {
  if (app.building) return 'building';
  if (app.containers.some(c => c.oomKilled)) return 'oom';
  if (app.containers.every(c => c.state === 'running')) return 'running';
  return app.containers.find(c => c.state !== 'running')?.state || 'exited';
}

/* ─── Logs: últimas líneas y luego en vivo (SSE) ─── */
function LogsModal({ app, t, onClose }) {
  const [containerId, setContainerId] = useState(app.containers[0].id);
  const [lines, setLines] = useState(null);
  const [live, setLive] = useState(true);
  const [error, setError] = useState('');
  const box = useRef(null);

  useEffect(() => {
    let alive = true;
    let es = null;
    spaceFetch(`/apps/${containerId}/logs?tail=300`)
      .then((d) => {
        if (!alive) return;
        setLines(d.logs ? d.logs.split('\n') : []);
        setError('');
        if (!live) return;
        // El stream ya trae las últimas 100: se parte de cero para no duplicarlas
        es = new EventSource(`/api/space/apps/${containerId}/logs/stream`, { withCredentials: true });
        let first = true;
        es.onmessage = (ev) => {
          let line = '';
          try { line = JSON.parse(ev.data); } catch { return; }
          setLines((prev) => {
            const base = first ? [] : (prev || []);
            first = false;
            const next = [...base, line];
            return next.length > 2000 ? next.slice(-2000) : next;
          });
        };
        es.addEventListener('end', () => es.close());
        es.onerror = () => es.close();
      })
      .catch((e) => { if (alive) setError(e.message); });
    return () => { alive = false; es?.close(); };
  }, [containerId, live]);

  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines]);

  return (
    <SpaceModal wide title={t.logs_title(app.subdomain)} onClose={onClose} actions={(
      <>
        {app.containers.length > 1 && (
          <select aria-label={t.component} value={containerId} onChange={(e) => { setLines(null); setContainerId(e.target.value); }}
            style={{ ...input, width: 'auto', padding: '6px 10px', fontSize: 13 }}>
            {app.containers.map(c => <option key={c.id} value={c.id} style={{ background: 'var(--px-bg)' }}>{c.role}</option>)}
          </select>
        )}
        <button style={btn(live ? 'primary' : 'default')} onClick={() => setLive(v => !v)}>● {live ? t.logs_live : t.logs_paused}</button>
        <button style={btn()} onClick={onClose}>{t.act.close}</button>
      </>
    )}>
      <pre ref={box} style={{ margin: 0, height: '60vh', overflow: 'auto', fontSize: 12, lineHeight: 1.6, fontFamily: MONO, color: 'var(--px-white)', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
        {error ? `Error: ${error}` : lines === null ? '…' : (lines.join('\n') || t.logs_empty)}
      </pre>
    </SpaceModal>
  );
}

export default function SpaceApps({ t, suspended, onChange, onGoDomains }) {
  const [apps, setApps] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState({});          // subdominio → acción en curso
  const [notice, setNotice] = useState('');
  const [logsFor, setLogsFor] = useState(null);
  const [envFor, setEnvFor] = useState(null);
  const [reloadKey, setReloadKey] = useState(0);
  const reload = useCallback(() => setReloadKey(k => k + 1), []);
  const building = apps?.some(a => a.building);

  // Se refresca solo (más seguido mientras algo se construye)
  useEffect(() => {
    let alive = true;
    const load = () => spaceFetch('/apps')
      .then((d) => { if (alive) { setApps(d.apps); setError(''); } })
      .catch((e) => { if (alive) setError(e.message); });
    load();
    const id = setInterval(load, building ? 3000 : 10000);
    return () => { alive = false; clearInterval(id); };
  }, [reloadKey, building]);

  async function act(app, action) {
    if (action === 'stop' && !confirm(t.confirm_stop(app.subdomain))) return;
    if (action === 'remove' && !confirm(t.confirm_remove(app.subdomain))) return;
    setBusy(b => ({ ...b, [app.subdomain]: action }));
    setNotice('');
    try {
      if (action === 'remove') await spaceFetch(`/apps/${app.containers[0].id}`, { method: 'DELETE' });
      else if (action === 'redeploy') {
        await spaceFetch(`/apps/${app.containers[0].id}/redeploy`, { method: 'POST' });
        setNotice(t.redeploy_started(app.subdomain));
      } else {
        // Una app en modo doble son dos contenedores: la acción va a los dos
        for (const c of app.containers) await spaceFetch(`/apps/${c.id}/${action}`, { method: 'POST' });
      }
      onChange?.();
    } catch (e) {
      alert(e.message);
    } finally {
      setBusy(b => { const n = { ...b }; delete n[app.subdomain]; return n; });
      reload();
    }
  }

  if (error && !apps) return <p style={{ color: RED }}>{error}</p>;
  if (!apps) return <p style={muted}>…</p>;
  if (!apps.length) return <div style={glass}><p style={{ ...muted, margin: 0 }}>{t.apps_empty}</p></div>;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {notice && <div style={{ ...glass, padding: '10px 16px', color: GREEN, fontSize: 14 }}>{notice}</div>}
      {apps.map((app) => {
        const state = appState(app);
        const doing = busy[app.subdomain];
        const running = state === 'running';
        const label = state === 'oom' ? t.oom(app.memoryMb) : t.states[state] || state;
        return (
          <div key={app.subdomain} style={glass}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 10 }}>
              <a href={`https://${app.subdomain}.stardest.com`} target="_blank" rel="noreferrer"
                style={{ fontSize: 17, fontWeight: 800, color: 'var(--px-white)', textDecoration: 'none', wordBreak: 'break-all' }}>{app.subdomain}</a>
              <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.05em', textTransform: 'uppercase', color: stateColor(state) }}>● {label}</span>
              <span style={{ ...muted, fontSize: 12 }}>{app.limited ? t.memory(app.memoryMb) : t.unlimited}</span>
              {app.domains.length > 0 && <span style={{ ...muted, fontSize: 12, wordBreak: 'break-all' }}>{app.domains.join(' · ')}</span>}
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {!running && <button style={btn('primary')} disabled={!!doing || suspended || app.building} onClick={() => act(app, 'start')}>{doing === 'start' ? '…' : t.act.start}</button>}
              {running && <button style={btn()} disabled={!!doing} onClick={() => act(app, 'stop')}>{doing === 'stop' ? '…' : t.act.stop}</button>}
              <button style={btn()} disabled={!!doing || suspended || app.building} onClick={() => act(app, 'restart')}>{doing === 'restart' ? '…' : t.act.restart}</button>
              <button style={btn()} onClick={() => setLogsFor(app)}>{t.act.logs}</button>
              <button style={btn()} onClick={() => setEnvFor(app)}>{t.act.env}{app.envCount ? ` (${app.envCount})` : ''}</button>
              <button style={btn()} onClick={() => onGoDomains?.(app.subdomain)}>{t.act.domains}</button>
              <button style={btn()} disabled={!!doing || suspended || app.building || !app.repo} onClick={() => act(app, 'redeploy')}>{doing === 'redeploy' ? '…' : t.act.redeploy}</button>
              <button style={btn('danger')} disabled={!!doing} onClick={() => act(app, 'remove')}>{doing === 'remove' ? '…' : t.act.remove}</button>
            </div>
          </div>
        );
      })}
      {logsFor && <LogsModal app={logsFor} t={t} onClose={() => setLogsFor(null)} />}
      {envFor && (
        <EnvModal
          deploy={{ subdomain: envFor.subdomain }}
          onClose={() => setEnvFor(null)}
          onSaved={() => reload()}
          onRedeploy={suspended ? undefined : () => act(envFor, 'redeploy')}
        />
      )}
    </div>
  );
}
