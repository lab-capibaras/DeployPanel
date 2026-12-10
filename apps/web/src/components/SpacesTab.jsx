// SpacesTab.jsx — Console → Espacios: habilitar a un usuario un espacio de servidor con tope de recursos
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { TotpRequired, adminFetch, useAdminData } from '../lib/adminApi';

/* ─── UI (mismos tokens que el resto de la Console) ─── */
const GREEN = '#10b981', RED = '#ef4444', AMBER = '#f59e0b';
const card = {
  background: 'var(--px-glass-bg)', border: '1px solid var(--px-glass-border)',
  borderRadius: 20, padding: 20, boxShadow: 'var(--px-glass-shadow)',
  backdropFilter: 'var(--px-glass-blur)', WebkitBackdropFilter: 'var(--px-glass-blur)',
};
const muted = { color: 'var(--px-muted)', fontSize: 13 };
const btn = (variant = 'default') => ({
  padding: '7px 14px', fontSize: 13, fontWeight: 600, borderRadius: 999, cursor: 'pointer', whiteSpace: 'nowrap', fontFamily: 'inherit',
  border: `1px solid ${variant === 'danger' ? 'rgba(239,68,68,0.4)' : variant === 'primary' ? 'var(--px-accent)' : 'var(--px-border)'}`,
  background: variant === 'primary' ? 'var(--px-accent)' : variant === 'danger' ? 'rgba(239,68,68,0.08)' : 'transparent',
  color: variant === 'primary' ? 'var(--px-accent-fg)' : variant === 'danger' ? RED : 'var(--px-white)',
});
const input = {
  width: '100%', boxSizing: 'border-box', padding: '10px 14px', fontSize: 14, borderRadius: 12, outline: 'none', fontFamily: 'inherit',
  border: '1px solid var(--px-glass-border)', background: 'var(--px-glass-hover)', color: 'var(--px-white)',
};
const th = { textAlign: 'left', padding: '10px 12px', fontSize: 12, fontWeight: 600, color: 'var(--px-muted)', whiteSpace: 'nowrap' };
const td = { padding: '12px', fontSize: 13, color: 'var(--px-white)', borderTop: '1px solid var(--px-glass-border)', verticalAlign: 'middle' };

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), 4);
  return `${(n / 1024 ** i).toFixed(i > 1 ? 1 : 0)} ${u[i]}`;
}
const MB = 1024 * 1024;

function Bar({ used, total, label }) {
  const pct = total ? Math.min(100, (used / total) * 100) : 0;
  return (
    <div style={{ minWidth: 120 }}>
      <div style={{ height: 6, borderRadius: 99, background: 'var(--px-border)', overflow: 'hidden' }}>
        <div style={{ width: `${used ? Math.max(2, pct) : 0}%`, height: '100%', background: pct > 85 ? RED : pct > 70 ? AMBER : GREEN }} />
      </div>
      <div style={{ ...muted, fontSize: 11, marginTop: 4, whiteSpace: 'nowrap' }}>{label}</div>
    </div>
  );
}

function Avatar({ src, name }) {
  return src
    ? <img src={src} alt="" width={28} height={28} style={{ borderRadius: '50%', flexShrink: 0 }} />
    : <span aria-hidden style={{ width: 28, height: 28, borderRadius: '50%', background: 'var(--px-glass-hover)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, fontWeight: 700, color: 'var(--px-muted)', flexShrink: 0 }}>{(name || '?')[0].toUpperCase()}</span>;
}

function Modal({ title, onClose, children, busy }) {
  return createPortal(
    <div onClick={busy ? undefined : onClose} style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
      <div role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}
        style={{ ...card, background: 'var(--px-surface)', width: '100%', maxWidth: 520, maxHeight: '90vh', overflowY: 'auto', padding: 24 }}>
        <h2 style={{ margin: '0 0 16px', fontSize: 20, fontWeight: 800, color: 'var(--px-white)' }}>{title}</h2>
        {children}
      </div>
    </div>,
    document.body,
  );
}

// Llamada que convierte "sesión de consola expirada" en volver a pedir el código
function useCall(onLocked) {
  return async (path, options) => {
    try {
      return await adminFetch(path, options);
    } catch (e) {
      if (e instanceof TotpRequired) { onLocked(); return null; }
      throw e;
    }
  };
}

/* ─── Campos de límites (crear y editar) ─── */
function LimitFields({ values, onChange, ranges }) {
  const field = (key, label, unit) => (
    <label style={{ display: 'block' }}>
      <span style={{ ...muted, display: 'block', marginBottom: 6 }}>{label}</span>
      <input type="number" inputMode="numeric" min={ranges[key][0]} max={ranges[key][1]} step={1}
        value={values[key]} onChange={(e) => onChange({ ...values, [key]: e.target.value })} style={input} aria-label={label} />
      <span style={{ ...muted, fontSize: 11 }}>{unit} · {ranges[key][0]}–{ranges[key][1]}</span>
    </label>
  );
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 12 }}>
        {field('ramMb', 'RAM máxima', 'MB en total')}
        {field('diskMb', 'Disco', 'MB')}
        {field('maxDeploys', 'Deploys', 'máximo')}
        {field('maxDomains', 'Dominios', 'propios')}
        {field('maxDbs', 'Bases de datos', 'propias')}
      </div>
      <label style={{ display: 'block' }}>
        <span style={{ ...muted, display: 'block', marginBottom: 6 }}>Nota (solo la ves tú)</span>
        <input value={values.note} maxLength={500} onChange={(e) => onChange({ ...values, note: e.target.value })} style={input} aria-label="Nota" />
      </label>
    </div>
  );
}

const toBody = (v) => ({ ramMb: Number(v.ramMb), diskMb: Number(v.diskMb), maxDeploys: Number(v.maxDeploys), maxDomains: Number(v.maxDomains), maxDbs: Number(v.maxDbs), note: v.note });

/* ─── Habilitar espacio ─── */
function CreateModal({ defaults, ranges, onClose, onCreated, onLocked }) {
  const call = useCall(onLocked);
  const [q, setQ] = useState('');
  const [results, setResults] = useState(null);       // { users, github, githubSearched }
  const [selected, setSelected] = useState(null);
  const [limits, setLimits] = useState({ ...defaults, note: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const seq = useRef(0);

  // Resultados en vivo desde el registro de usuarios
  useEffect(() => {
    const term = q.trim();
    if (!term || selected) return undefined;
    const mine = ++seq.current;
    const t = setTimeout(() => {
      call(`/spaces/search?q=${encodeURIComponent(term)}`)
        .then((d) => { if (d && mine === seq.current) setResults(d); })
        .catch((e) => { if (mine === seq.current) setError(e.message); });
    }, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, selected]);

  async function searchGithub() {
    setError('');
    setBusy(true);
    try {
      const d = await call(`/spaces/search?q=${encodeURIComponent(q.trim())}&github=1`);
      if (!d) return;
      setResults(d);
      if (!d.github) setError(`No existe un usuario de GitHub con el nickname "${q.trim()}"`);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    if (!selected) return;
    setBusy(true);
    setError('');
    try {
      // Del registro se manda su ID; de GitHub, el nickname (el backend obtiene el ID y lo registra)
      const identifier = selected.source === 'github' ? selected.login : selected.userId;
      const d = await call('/spaces', { method: 'POST', body: JSON.stringify({ identifier, ...toBody(limits) }) });
      if (d) onCreated(d.space);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }

  const term = q.trim();
  const looksLikeLogin = /^[A-Za-z0-9-]{1,39}$/.test(term);
  const options = [
    ...(results?.users || []).map(u => ({ ...u, source: 'registry' })),
    ...(results?.github && !(results.users || []).some(u => u.userId === results.github.userId) ? [{ ...results.github, source: 'github' }] : []),
  ];

  return (
    <Modal title="Habilitar espacio" onClose={onClose} busy={busy}>
      {!selected ? (
        <>
          <input autoFocus value={q} placeholder="Nickname, correo o nombre" aria-label="Buscar usuario" style={input}
            onChange={(e) => { setQ(e.target.value); setError(''); if (!e.target.value.trim()) setResults(null); }} />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 10, maxHeight: 280, overflowY: 'auto' }}>
            {options.map(u => (
              <button key={`${u.source}-${u.userId}`} disabled={u.hasSpace} onClick={() => setSelected(u)}
                style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', borderRadius: 12, border: '1px solid var(--px-glass-border)', background: 'var(--px-glass-hover)', cursor: u.hasSpace ? 'not-allowed' : 'pointer', opacity: u.hasSpace ? 0.5 : 1, textAlign: 'left', fontFamily: 'inherit' }}>
                <Avatar src={u.avatar} name={u.login || u.name} />
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: 'block', color: 'var(--px-white)', fontSize: 14, fontWeight: 600 }}>
                    {u.login ? `@${u.login}` : u.name}{u.source === 'github' ? ' · GitHub' : ''}
                  </span>
                  <span style={{ ...muted, fontSize: 12, display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {[u.name, u.email, u.provider === 'google' ? 'Google' : null, u.source === 'github' && !u.lastLogin ? 'nunca ha entrado' : null].filter(Boolean).join(' · ') || '—'}
                  </span>
                </span>
                {u.hasSpace && <span style={{ ...muted, fontSize: 11 }}>ya tiene espacio</span>}
              </button>
            ))}
            {results && term && options.length === 0 && <p style={{ ...muted, margin: '4px 0' }}>Nadie con ese texto ha entrado a StarDest.</p>}
          </div>
          {term && looksLikeLogin && !results?.githubSearched && (
            <button style={{ ...btn(), marginTop: 10 }} disabled={busy} onClick={searchGithub}>
              {busy ? 'Buscando…' : `Buscar en GitHub: ${term}`}
            </button>
          )}
        </>
      ) : (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
            <Avatar src={selected.avatar} name={selected.login || selected.name} />
            <span style={{ flex: 1, color: 'var(--px-white)', fontWeight: 700 }}>{selected.login ? `@${selected.login}` : selected.name}</span>
            <button style={btn()} disabled={busy} onClick={() => setSelected(null)}>Cambiar</button>
          </div>
          <LimitFields values={limits} onChange={setLimits} ranges={ranges} />
        </>
      )}
      {error && <p style={{ color: RED, fontSize: 13, margin: '12px 0 0' }}>{error}</p>}
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 20, flexWrap: 'wrap' }}>
        <button style={btn()} disabled={busy} onClick={onClose}>Cancelar</button>
        <button style={{ ...btn('primary'), opacity: selected && !busy ? 1 : 0.5 }} disabled={!selected || busy} onClick={submit}>
          {busy && selected ? 'Habilitando…' : 'Habilitar'}
        </button>
      </div>
    </Modal>
  );
}

/* ─── Editar límites ─── */
function EditModal({ space, ranges, onClose, onSaved, onLocked }) {
  const call = useCall(onLocked);
  const [limits, setLimits] = useState({ ramMb: space.ramMb, diskMb: space.diskMb, maxDeploys: space.maxDeploys, maxDomains: space.maxDomains, maxDbs: space.maxDbs, note: space.note || '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save() {
    setBusy(true);
    setError('');
    try {
      const d = await call(`/spaces/${space.userId}`, { method: 'PUT', body: JSON.stringify(toBody(limits)) });
      if (d) onSaved();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }

  return (
    <Modal title={`Límites de @${space.login || space.userId}`} onClose={onClose} busy={busy}>
      <LimitFields values={limits} onChange={setLimits} ranges={ranges} />
      <p style={{ ...muted, fontSize: 12, margin: '12px 0 0' }}>Bajar un límite no borra nada. Solo impide deploys o subidas nuevas hasta que vuelva a caber.</p>
      {error && <p style={{ color: RED, fontSize: 13, margin: '12px 0 0' }}>{error}</p>}
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 20 }}>
        <button style={btn()} disabled={busy} onClick={onClose}>Cancelar</button>
        <button style={btn('primary')} disabled={busy} onClick={save}>{busy ? 'Guardando…' : 'Guardar'}</button>
      </div>
    </Modal>
  );
}

/* ─── Quitar espacio ─── */
function RemoveModal({ space, onClose, onRemoved, onLocked }) {
  const call = useCall(onLocked);
  const [purge, setPurge] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function remove() {
    setBusy(true);
    setError('');
    try {
      const d = await call(`/spaces/${space.userId}?purge=${purge}`, { method: 'DELETE' });
      if (d) onRemoved(d);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  }

  return (
    <Modal title={`Quitar el espacio de @${space.login || space.userId}`} onClose={onClose} busy={busy}>
      <p style={{ ...muted, marginTop: 0 }}>
        Vuelve a los límites normales. Sus archivos y deploys se conservan; si tiene más de los que permite el plan normal, no se borran, solo no podrá crear más.
      </p>
      <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer', color: 'var(--px-white)', fontSize: 14 }}>
        <input type="checkbox" checked={purge} onChange={(e) => setPurge(e.target.checked)} style={{ marginTop: 3 }} />
        <span>Borrar también sus archivos y contenedores
          {purge && <span style={{ display: 'block', color: RED, fontSize: 12, marginTop: 4 }}>Se eliminan sus {space.usage.deploys} deploys, sus {space.usage.databases ?? 0} bases de datos propias con sus datos, sus dominios, su red privada y {fmtBytes(space.usage.diskBytes)} de archivos. No se puede deshacer.</span>}
        </span>
      </label>
      {error && <p style={{ color: RED, fontSize: 13, margin: '12px 0 0' }}>{error}</p>}
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 20 }}>
        <button style={btn()} disabled={busy} onClick={onClose}>Cancelar</button>
        <button style={btn('danger')} disabled={busy} onClick={remove}>{busy ? 'Quitando…' : 'Quitar espacio'}</button>
      </div>
    </Modal>
  );
}

/* ─── Pestaña ─── */
export default function SpacesTab({ onLocked }) {
  const { data, error, reload } = useAdminData('/spaces', onLocked, 15000);
  const call = useCall(onLocked);
  const [modal, setModal] = useState(null);     // { type: 'create' | 'edit' | 'remove', space? }
  const [notice, setNotice] = useState('');

  if (error) return <p style={{ color: RED }}>{error}</p>;
  if (!data) return <p style={muted}>Cargando...</p>;

  async function toggleSuspend(s) {
    if (!s.suspended && !confirm(`¿Suspender a @${s.login || s.userId}? Sus apps y sus bases de datos se detienen y no podrá desplegar.`)) return;
    try {
      const d = await call(`/spaces/${s.userId}/${s.suspended ? 'resume' : 'suspend'}`, { method: 'POST' });
      if (d) setNotice(s.suspended ? `@${s.login || s.userId} puede volver a desplegar` : `Espacio suspendido · ${d.stopped} contenedores detenidos`);
    } catch (e) {
      alert(e.message);
    }
    reload();
  }

  const close = () => setModal(null);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <span style={{ ...muted, flex: 1 }}>
          {data.spaces.length} espacio{data.spaces.length === 1 ? '' : 's'} · cada uno con su tope de RAM, disco y deploys
        </span>
        <button style={btn('primary')} onClick={() => { setNotice(''); setModal({ type: 'create' }); }}>Habilitar espacio</button>
      </div>
      {notice && <div style={{ ...card, padding: '10px 16px', color: GREEN, fontSize: 14 }}>{notice}</div>}

      <div style={{ ...card, padding: 0, overflowX: 'auto' }}>
        {data.spaces.length === 0 ? (
          <p style={{ ...muted, padding: 24, margin: 0, textAlign: 'center' }}>Nadie tiene un espacio todavía.</p>
        ) : (
          <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 1000 }}>
            <thead>
              <tr>
                <th style={th}>Usuario</th><th style={th}>Correo</th><th style={th}>RAM</th><th style={th}>Disco</th>
                <th style={th}>Deploys</th><th style={th}>Dominios</th><th style={th}>Bases</th><th style={th}>Estado</th><th style={th} />
              </tr>
            </thead>
            <tbody>
              {data.spaces.map(s => (
                <tr key={s.userId}>
                  <td style={td}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <Avatar src={s.avatar} name={s.login || s.name} />
                      <span>
                        <span style={{ display: 'block', fontWeight: 700 }}>{s.login ? `@${s.login}` : s.name || s.userId}</span>
                        {s.note && <span style={{ ...muted, fontSize: 11 }}>{s.note}</span>}
                        {!s.lastLogin && <span style={{ ...muted, fontSize: 11, display: 'block' }}>aún no entra</span>}
                      </span>
                    </span>
                  </td>
                  <td style={{ ...td, color: 'var(--px-muted)' }}>{s.email || '—'}</td>
                  <td style={td}>
                    <Bar used={s.usage.ramUsedBytes} total={s.ramMb * MB}
                      label={`${fmtBytes(s.usage.ramUsedBytes)} / ${s.ramMb} MB · ${s.usage.ramReservedMb} MB reservados`} />
                  </td>
                  <td style={td}><Bar used={s.usage.diskBytes} total={s.diskMb * MB} label={`${fmtBytes(s.usage.diskBytes)} / ${fmtBytes(s.diskMb * MB)}`} /></td>
                  <td style={{ ...td, whiteSpace: 'nowrap', color: s.usage.deploys > s.maxDeploys ? AMBER : 'var(--px-white)' }}>{s.usage.deploys} / {s.maxDeploys}</td>
                  <td style={{ ...td, whiteSpace: 'nowrap' }}>{s.usage.domains ?? 0} / {s.maxDomains}</td>
                  <td style={{ ...td, whiteSpace: 'nowrap' }}>{s.usage.databases ?? 0} / {s.maxDbs}</td>
                  <td style={td}>
                    <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.05em', textTransform: 'uppercase', color: s.suspended ? AMBER : GREEN }}>
                      ● {s.suspended ? 'Suspendido' : 'Activo'}
                    </span>
                  </td>
                  <td style={{ ...td, whiteSpace: 'nowrap', textAlign: 'right' }}>
                    <span style={{ display: 'inline-flex', gap: 6 }}>
                      <button style={btn()} onClick={() => setModal({ type: 'edit', space: s })}>Editar</button>
                      <button style={btn()} onClick={() => toggleSuspend(s)}>{s.suspended ? 'Reanudar' : 'Suspender'}</button>
                      <button style={btn('danger')} onClick={() => setModal({ type: 'remove', space: s })}>Quitar</button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {modal?.type === 'create' && (
        <CreateModal defaults={data.defaults} ranges={data.ranges} onClose={close} onLocked={onLocked}
          onCreated={(s) => { close(); setNotice(`Espacio habilitado para @${s.login || s.userId}`); reload(); }} />
      )}
      {modal?.type === 'edit' && (
        <EditModal space={modal.space} ranges={data.ranges} onClose={close} onLocked={onLocked}
          onSaved={() => { close(); setNotice('Límites actualizados'); reload(); }} />
      )}
      {modal?.type === 'remove' && (
        <RemoveModal space={modal.space} onClose={close} onLocked={onLocked}
          onRemoved={(d) => { close(); setNotice(d.purged ? `Espacio quitado. Se borraron ${d.removedContainers} contenedores y sus archivos.` : 'Espacio quitado. Se conservan sus archivos y deploys.'); reload(); }} />
      )}
    </div>
  );
}
