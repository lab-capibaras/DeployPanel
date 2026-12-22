// StorageModal.jsx — rutas persistentes de un deploy (Dashboard) y borrado de un deploy con datos
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from '../i18n';
import { fmtBytes } from '../lib/spaceApi';
import { fetchVolumes, volumesUrl } from '../lib/storage';

const MONO = "'JetBrains Mono', ui-monospace, monospace";
const AMBER = '#f59e0b';
const btn = (kind) => ({
    fontFamily: "'Inter',sans-serif", fontWeight: 600, fontSize: 12, padding: '9px 16px', borderRadius: 999, cursor: 'pointer',
    border: `1px solid ${kind === 'primary' ? 'var(--px-accent)' : kind === 'danger' ? 'rgba(255,43,0,0.4)' : 'var(--px-border)'}`,
    background: kind === 'primary' ? 'var(--px-accent)' : 'transparent',
    color: kind === 'primary' ? 'var(--px-accent-fg)' : kind === 'danger' ? 'var(--px-red)' : 'var(--px-white)',
});
const field = {
    flex: 1, minWidth: 0, padding: '10px 14px', fontSize: 14, borderRadius: 12, outline: 'none', fontFamily: MONO,
    border: '1px solid var(--px-glass-border)', background: 'var(--px-glass-hover)', color: 'var(--px-white)',
};

function Shell({ title, sub, onClose, busy, children }) {
    return createPortal(
        <div onClick={busy ? undefined : onClose} style={{
            position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,0.5)',
            backdropFilter: 'blur(6px)', WebkitBackdropFilter: 'blur(6px)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
        }}>
            <div className="glass-menu" role="dialog" aria-modal="true" aria-label={title} onClick={e => e.stopPropagation()}
                style={{ width: '100%', maxWidth: 620, padding: 28, borderRadius: 24, maxHeight: '90vh', overflowY: 'auto', boxSizing: 'border-box' }}>
                <h2 style={{ fontWeight: 800, fontSize: 22, color: 'var(--px-white)', margin: '0 0 6px', letterSpacing: '-0.02em', wordBreak: 'break-all' }}>{title}</h2>
                {sub && <p style={{ margin: '0 0 18px', fontSize: 13, color: 'var(--px-muted)', lineHeight: 1.5 }}>{sub}</p>}
                {children}
            </div>
        </div>,
        document.body,
    );
}

/**
 * Editor de rutas persistentes. Props: deploy ({ subdomain }), onClose(), onSaved(paths), onRedeploy(deploy)
 */
export default function StorageModal({ deploy, onClose, onSaved, onRedeploy }) {
    const t = useTranslation().storage;
    const [data, setData] = useState(null);
    const [paths, setPaths] = useState([]);
    const [picked, setPicked] = useState({});     // sugerencia → marcada
    const [draft, setDraft] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [saved, setSaved] = useState(false);

    useEffect(() => {
        let alive = true;
        fetchVolumes(deploy.subdomain)
            .then((d) => {
                if (!alive) return;
                setData(d);
                setPaths(d.paths.map(p => p.path));
                setPicked(Object.fromEntries(d.suggested.map(s => [s.path, true])));   // marcadas por defecto
            })
            .catch((e) => { if (alive) setError(e.message); });
        return () => { alive = false; };
    }, [deploy.subdomain]);

    const sizeOf = (p) => data?.paths.find(x => x.path === p)?.sizeBytes;
    const add = () => {
        const p = draft.trim();
        if (!p) return;
        if (!paths.includes(p)) setPaths([...paths, p]);
        setDraft('');
    };

    async function save(redeploy) {
        setBusy(true);
        setError('');
        const chosen = [...paths, ...(data?.suggested || []).filter(s => picked[s.path] && !paths.includes(s.path)).map(s => s.path)];
        try {
            const r = await fetch(volumesUrl(deploy.subdomain), {
                method: 'PUT', credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ paths: chosen }),
            });
            const d = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(d.error || `Error ${r.status}`);
            onSaved?.(d.paths.map(p => p.path));
            if (redeploy) { onClose(); onRedeploy(deploy); return; }
            setData(d);
            setPaths(d.paths.map(p => p.path));
            setPicked({});
            setSaved(true);
        } catch (e) {
            setError(e.message);
        } finally {
            setBusy(false);
        }
    }

    const full = data && paths.length >= data.max;
    return (
        <Shell title={t.title(deploy.subdomain)} sub={t.help} onClose={onClose} busy={busy}>
            {!data && !error && <p style={{ color: 'var(--px-muted)', fontSize: 14 }}>{t.loading}</p>}
            {data && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {data.database && !data.database.fixedVolume && (
                        <p role="alert" style={{ margin: 0, padding: '10px 14px', borderRadius: 12, border: `1px solid ${AMBER}66`, color: AMBER, fontSize: 13, lineHeight: 1.5 }}>
                            {t.db_legacy}
                        </p>
                    )}
                    {paths.length === 0 && !data.suggested.length && (
                        <p style={{ margin: 0, padding: '10px 14px', borderRadius: 12, border: `1px solid ${AMBER}66`, color: AMBER, fontSize: 13 }}>{t.none}</p>
                    )}
                    {paths.map(p => (
                        <div key={p} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', borderRadius: 12, background: 'var(--px-glass-hover)' }}>
                            <code style={{ fontFamily: MONO, fontSize: 13, color: 'var(--px-white)', flex: 1, wordBreak: 'break-all' }}>{p}</code>
                            <span style={{ fontSize: 12, color: 'var(--px-muted)', whiteSpace: 'nowrap' }}>{sizeOf(p) == null ? '—' : fmtBytes(sizeOf(p))}</span>
                            <button type="button" style={{ ...btn('danger'), padding: '6px 12px' }} disabled={busy}
                                onClick={() => setPaths(paths.filter(x => x !== p))}>{t.remove}</button>
                        </div>
                    ))}
                    {data.suggested.length > 0 && (
                        <fieldset style={{ border: '1px solid var(--px-glass-border)', borderRadius: 12, padding: '10px 14px', margin: 0 }}>
                            <legend style={{ fontSize: 12, color: 'var(--px-muted)', padding: '0 6px' }}>{t.suggested}</legend>
                            {data.suggested.map(s => (
                                <label key={s.path} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '4px 0', cursor: 'pointer', fontSize: 13, color: 'var(--px-white)' }}>
                                    <input type="checkbox" checked={!!picked[s.path]} onChange={(e) => setPicked({ ...picked, [s.path]: e.target.checked })} />
                                    <code style={{ fontFamily: MONO }}>{s.path}</code>
                                    <span style={{ color: 'var(--px-muted)', fontSize: 12 }}>{s.source}</span>
                                </label>
                            ))}
                        </fieldset>
                    )}
                    <form onSubmit={(e) => { e.preventDefault(); add(); }} style={{ display: 'flex', gap: 8 }}>
                        <label htmlFor="storage-path" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>{t.path_label}</label>
                        <input id="storage-path" value={draft} onChange={(e) => setDraft(e.target.value.replace(/\s/g, ''))} placeholder="/datos" style={field} disabled={full} />
                        <button type="submit" style={{ ...btn(), opacity: !draft || full ? 0.5 : 1 }} disabled={!draft || full}>{t.add}</button>
                    </form>
                    <p style={{ margin: 0, fontSize: 12, color: 'var(--px-muted)' }}>{t.limits(data.max)}</p>
                    {data.database?.fixedVolume && (
                        <p style={{ margin: 0, fontSize: 12, color: 'var(--px-muted)' }}>{t.db_size(data.database.sizeBytes == null ? '—' : fmtBytes(data.database.sizeBytes))}</p>
                    )}
                    {(saved || data.pending) && <p style={{ margin: 0, fontSize: 13, color: AMBER }}>{t.pending}</p>}
                </div>
            )}
            {error && <p style={{ color: 'var(--px-red)', fontSize: 13, margin: '12px 0 0' }}>{error}</p>}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 20, flexWrap: 'wrap' }}>
                <button style={btn()} disabled={busy} onClick={onClose}>{t.close}</button>
                <button style={{ ...btn(), opacity: busy || !data ? 0.5 : 1 }} disabled={busy || !data} onClick={() => save(false)}>{busy ? t.saving : t.save}</button>
                {onRedeploy && data?.deployed && (
                    <button style={{ ...btn('primary'), opacity: busy || !data ? 0.5 : 1 }} disabled={busy || !data} onClick={() => save(true)}>{t.save_redeploy}</button>
                )}
            </div>
        </Shell>
    );
}

/**
 * Confirmación de borrado. Si el deploy tiene datos, pregunta si borrarlos; por defecto se conservan.
 * Props: subdomain, onCancel(), onConfirm(purgeData)
 */
export function DeleteDeployModal({ subdomain, onCancel, onConfirm }) {
    const t = useTranslation().storage;
    const [info, setInfo] = useState(null);
    const [purge, setPurge] = useState(false);

    useEffect(() => {
        let alive = true;
        fetchVolumes(subdomain).then((d) => { if (alive) setInfo(d); }).catch(() => { if (alive) setInfo({ paths: [], database: null, totalBytes: 0 }); });
        return () => { alive = false; };
    }, [subdomain]);

    const hasData = info && (info.paths.length > 0 || info.database?.fixedVolume);
    return (
        <Shell title={t.delete_title(subdomain)} onClose={onCancel}>
            {!info && <p style={{ color: 'var(--px-muted)', fontSize: 14 }}>{t.loading}</p>}
            {hasData && (
                <fieldset style={{ border: '1px solid var(--px-glass-border)', borderRadius: 12, padding: '12px 14px', margin: 0 }}>
                    <legend style={{ fontSize: 13, color: 'var(--px-white)', padding: '0 6px' }}>{t.delete_question(fmtBytes(info.totalBytes))}</legend>
                    {[[false, t.delete_keep], [true, t.delete_purge]].map(([value, label]) => (
                        <label key={String(value)} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 0', cursor: 'pointer', fontSize: 14, color: value ? 'var(--px-red)' : 'var(--px-white)' }}>
                            <input type="radio" name="purge" checked={purge === value} onChange={() => setPurge(value)} />
                            {label}
                        </label>
                    ))}
                </fieldset>
            )}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 20, flexWrap: 'wrap' }}>
                <button style={btn()} onClick={onCancel} autoFocus>{t.cancel}</button>
                <button style={{ ...btn('danger'), opacity: info ? 1 : 0.5 }} disabled={!info} onClick={() => onConfirm(!!hasData && purge)}>
                    {hasData && purge ? t.delete_with_data : t.delete}
                </button>
            </div>
        </Shell>
    );
}
