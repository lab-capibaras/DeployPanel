// SpaceDatabases.jsx — Mi espacio → Bases de datos: crear, credenciales, respaldo, vincular, iniciar/detener y borrar
import { useCallback, useEffect, useState } from 'react';
import { spaceFetch, glass, muted, btn, input, MONO, RED, GREEN, stateColor, fmtBytes } from '../../lib/spaceApi';
import SpaceModal from './SpaceModal';

function CredentialsModal({ db, t, onClose }) {
  const [cred, setCred] = useState(null);
  const [show, setShow] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    spaceFetch(`/databases/${db.name}/credentials`).then((d) => { if (alive) setCred(d); }).catch((e) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [db.name]);
  const hidden = (v) => (show ? v : '•'.repeat(16));
  const rows = cred ? [
    ['Host', cred.host], ['Alias', cred.alias], ['Puerto', String(cred.port)], ['Usuario', cred.user],
    ['Contraseña', hidden(cred.password)], ['Base', cred.database], ['DATABASE_URL', show ? cred.url : cred.url.replace(cred.password, hidden(cred.password))],
  ] : [];
  return (
    <SpaceModal title={`${t.db_credentials} · ${db.name}`} onClose={onClose} actions={(
      <>
        <button style={btn()} onClick={() => setShow(s => !s)} disabled={!cred}>{show ? t.db_hide : t.db_show}</button>
        <button style={btn()} onClick={onClose}>{t.act.close}</button>
      </>
    )}>
      {error && <p style={{ color: RED }}>{error}</p>}
      {!cred && !error && <p style={muted}>…</p>}
      {rows.map(([k, v]) => (
        <div key={k} style={{ display: 'grid', gridTemplateColumns: '120px minmax(0,1fr)', gap: 8, padding: '6px 0', borderBottom: '1px solid var(--px-glass-border)' }}>
          <span style={{ ...muted, fontSize: 12 }}>{k}</span>
          <code style={{ fontFamily: MONO, fontSize: 12, color: 'var(--px-white)', wordBreak: 'break-all' }}>{v}</code>
        </div>
      ))}
      <p style={{ ...muted, fontSize: 12, marginBottom: 0 }}>{t.db_internal}</p>
    </SpaceModal>
  );
}

function LinkModal({ db, apps, t, onClose, onLinked }) {
  const [appId, setAppId] = useState(apps[0]?.containers[0].id || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function link(overwrite = false) {
    setBusy(true); setError('');
    try {
      const r = await spaceFetch(`/databases/${db.name}/link`, { method: 'POST', body: JSON.stringify({ appId, overwrite }) });
      onLinked(r.subdomain);
    } catch (e) {
      // Ya tiene alguna de esas variables: no se pisan sin preguntar
      if (e.status === 409 && e.body?.conflicts && confirm(t.db_overwrite(e.body.conflicts.join(', ')))) return link(true);
      setError(e.message);
      setBusy(false);
    }
  }

  return (
    <SpaceModal title={`${t.db_link} · ${db.name}`} onClose={onClose}>
      <label style={{ display: 'block' }}>
        <span style={{ ...muted, display: 'block', marginBottom: 6 }}>{t.db_link_pick}</span>
        <select value={appId} onChange={(e) => setAppId(e.target.value)} style={input}>
          {apps.map(a => <option key={a.containers[0].id} value={a.containers[0].id} style={{ background: 'var(--px-bg)' }}>{a.subdomain}</option>)}
        </select>
      </label>
      <p style={{ ...muted, fontSize: 12 }}>DATABASE_URL, DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME</p>
      {error && <p style={{ color: RED, fontSize: 13 }}>{error}</p>}
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button style={btn()} disabled={busy} onClick={onClose}>{t.act.cancel}</button>
        <button style={btn('primary')} disabled={busy || !appId} onClick={() => link(false)}>{busy ? '…' : t.db_link}</button>
      </div>
    </SpaceModal>
  );
}

export default function SpaceDatabases({ t, suspended, onChange }) {
  const [data, setData] = useState(null);
  const [apps, setApps] = useState([]);
  const [form, setForm] = useState({ name: '', engine: 'postgres', memoryMb: '256' });
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [modal, setModal] = useState(null);    // { type: 'credentials' | 'link', db }
  const [reloadKey, setReloadKey] = useState(0);
  const reload = useCallback(() => setReloadKey(k => k + 1), []);

  useEffect(() => {
    let alive = true;
    const load = () => Promise.all([spaceFetch('/databases'), spaceFetch('/apps')])
      .then(([d, a]) => { if (alive) { setData(d); setApps(a.apps); } })
      .catch((e) => { if (alive) setError(e.message); });
    load();
    const id = setInterval(load, 15000);
    return () => { alive = false; clearInterval(id); };
  }, [reloadKey]);

  const run = async (key, fn) => {
    setBusy(key); setError(''); setNotice('');
    try { await fn(); onChange?.(); } catch (e) { setError(e.message); } finally { setBusy(''); reload(); }
  };

  const create = (e) => {
    e.preventDefault();
    run('create', async () => {
      await spaceFetch('/databases', { method: 'POST', body: JSON.stringify({ name: form.name, engine: form.engine, memoryMb: Number(form.memoryMb) }) });
      setForm(f => ({ ...f, name: '' }));
    });
  };

  const remove = (db) => {
    const typed = prompt(t.db_remove_prompt(db.name));
    if (typed !== db.name) return;
    run(db.name, () => spaceFetch(`/databases/${db.name}?confirm=${encodeURIComponent(typed)}`, { method: 'DELETE' }));
  };

  if (!data) return error ? <p style={{ color: RED }}>{error}</p> : <p style={muted}>…</p>;
  const engine = data.engines[form.engine];
  const full = data.databases.length >= data.max;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <form onSubmit={create} style={{ ...glass, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <strong style={{ color: 'var(--px-white)', fontSize: 15, flex: '1 1 100%' }}>{t.db_title} <span style={{ ...muted, fontWeight: 400 }}>· {t.db_quota(data.databases.length, data.max)}</span></strong>
        <label style={{ flex: '2 1 160px' }}>
          <span style={{ ...muted, fontSize: 12, display: 'block', marginBottom: 4 }}>{t.db_name}</span>
          <input value={form.name} placeholder={t.db_name_ph} onChange={(e) => setForm(f => ({ ...f, name: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '') }))} style={{ ...input, fontFamily: MONO }} />
        </label>
        <label style={{ flex: '1 1 160px' }}>
          <span style={{ ...muted, fontSize: 12, display: 'block', marginBottom: 4 }}>{t.db_engine}</span>
          <select value={form.engine} onChange={(e) => setForm(f => ({ ...f, engine: e.target.value, memoryMb: String(Math.max(Number(f.memoryMb) || 0, data.engines[e.target.value].minMb)) }))} style={input}>
            {Object.entries(data.engines).map(([k, v]) => <option key={k} value={k} style={{ background: 'var(--px-bg)' }}>{v.label}</option>)}
          </select>
        </label>
        <label style={{ flex: '1 1 110px' }}>
          <span style={{ ...muted, fontSize: 12, display: 'block', marginBottom: 4 }}>{t.db_memory}</span>
          <input type="number" min={engine.minMb} step={64} value={form.memoryMb} onChange={(e) => setForm(f => ({ ...f, memoryMb: e.target.value }))} style={input} />
        </label>
        <button type="submit" style={btn('primary')} disabled={!form.name || full || busy === 'create' || suspended}>{busy === 'create' ? t.db_creating : t.db_create}</button>
        <span style={{ ...muted, fontSize: 12, flex: '1 1 100%' }}>{t.db_ram_left(data.ramLeftMb)} · {engine.label}: ≥ {engine.minMb} MB</span>
      </form>

      {error && <p style={{ color: RED, fontSize: 13, margin: 0 }}>{error}</p>}
      {notice && <div style={{ ...glass, padding: '10px 16px', color: GREEN, fontSize: 14 }}>{notice}</div>}
      {data.databases.length === 0 && <p style={{ ...muted, margin: 0 }}>{t.dbs_empty}</p>}

      {data.databases.map(db => {
        const running = db.state === 'running';
        return (
          <div key={db.name} style={glass}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 6 }}>
              <span style={{ fontSize: 17, fontWeight: 800, color: 'var(--px-white)' }}>{db.name}</span>
              <span style={{ ...muted, fontSize: 12 }}>{db.engineLabel}</span>
              <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.05em', textTransform: 'uppercase', color: stateColor(db.state) }}>● {t.states[db.state] || db.state}</span>
            </div>
            <div style={{ ...muted, fontSize: 12, marginBottom: 12, wordBreak: 'break-all' }}>
              {t.db_size}: {fmtBytes(db.sizeBytes)} · RAM: {db.memoryMb} MB · <code style={{ fontFamily: MONO }}>{db.host}:{db.port}</code>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button style={btn()} onClick={() => setModal({ type: 'credentials', db })}>{t.db_credentials}</button>
              <a href={`/api/space/databases/${db.name}/backup`} download
                style={{ ...btn(), textDecoration: 'none', opacity: running ? 1 : 0.5, pointerEvents: running ? 'auto' : 'none' }}>{t.db_backup}</a>
              <button style={btn()} disabled={!apps.length} onClick={() => setModal({ type: 'link', db })}>{t.db_link}</button>
              {running
                ? <button style={btn()} disabled={!!busy} onClick={() => run(db.name, () => spaceFetch(`/databases/${db.name}/stop`, { method: 'POST' }))}>{t.act.stop}</button>
                : <button style={btn('primary')} disabled={!!busy || suspended} onClick={() => run(db.name, () => spaceFetch(`/databases/${db.name}/start`, { method: 'POST' }))}>{t.act.start}</button>}
              <button style={btn('danger')} disabled={!!busy} onClick={() => remove(db)}>{t.act.remove}</button>
            </div>
          </div>
        );
      })}

      {modal?.type === 'credentials' && <CredentialsModal db={modal.db} t={t} onClose={() => setModal(null)} />}
      {modal?.type === 'link' && (
        <LinkModal db={modal.db} apps={apps} t={t} onClose={() => setModal(null)}
          onLinked={(sub) => { setModal(null); setNotice(t.db_linked(sub)); reload(); }} />
      )}
    </div>
  );
}
