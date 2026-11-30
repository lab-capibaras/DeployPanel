// EnvModal.jsx — ver y editar las variables de entorno de un deploy desde el Dashboard
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import EnvEditor from './EnvEditor';
import { toRows, toPayload } from '../lib/envRows';
import { useTranslation } from '../i18n';

const btn = (primary) => ({
    fontFamily: "'Inter',sans-serif", fontWeight: 600, fontSize: 12, padding: '9px 16px', borderRadius: 999, cursor: 'pointer',
    border: `1px solid ${primary ? 'var(--px-accent)' : 'var(--px-border)'}`,
    background: primary ? 'var(--px-accent)' : 'transparent',
    color: primary ? 'var(--px-accent-fg)' : 'var(--px-white)',
});

/**
 * Props: deploy ({ subdomain }), onClose(), onSaved(count), onRedeploy(deploy) — la misma función del botón Redeploy
 */
export default function EnvModal({ deploy, onClose, onSaved, onRedeploy }) {
    const t = useTranslation().env;
    const [rows, setRows] = useState(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [loadError, setLoadError] = useState(false);

    useEffect(() => {
        let alive = true;
        fetch(`/api/deploys/${encodeURIComponent(deploy.subdomain)}/env`, { credentials: 'include' })
            .then(r => (r.ok ? r.json() : Promise.reject(new Error())))
            .then(d => { if (alive) setRows(toRows(d.vars)); })
            .catch(() => { if (alive) setLoadError(true); });
        return () => { alive = false; };
    }, [deploy.subdomain]);

    async function save(redeploy) {
        setBusy(true);
        setError('');
        try {
            const vars = toPayload(rows);
            const r = await fetch(`/api/deploys/${encodeURIComponent(deploy.subdomain)}/env`, {
                method: 'PUT', credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ vars }),
            });
            const d = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(d.error || t.save_error);
            onSaved?.(d.saved ?? vars.length);
            onClose();
            // El redeploy tarda lo que tarde el build: la card ya muestra su estado, no hace falta esperarlo aquí
            if (redeploy) onRedeploy(deploy);
        } catch (e) {
            setError(e.message);
            setBusy(false);
        }
    }

    return createPortal(
        <div onClick={busy ? undefined : onClose} style={{
            position: 'fixed', inset: 0, zIndex: 1000,
            background: 'rgba(0,0,0,0.5)',
            backdropFilter: 'blur(6px)', WebkitBackdropFilter: 'blur(6px)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: 16,
        }}>
            <div
                className="glass-menu"
                role="dialog"
                aria-modal="true"
                aria-label={t.modal_title(deploy.subdomain)}
                onClick={e => e.stopPropagation()}
                style={{ width: '100%', maxWidth: 760, padding: 28, borderRadius: 24, maxHeight: '90vh', overflowY: 'auto' }}
            >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 18, gap: 12 }}>
                    <div style={{ minWidth: 0 }}>
                        <h2 style={{ fontWeight: 800, fontSize: 22, color: 'var(--px-white)', margin: '0 0 6px', letterSpacing: '-0.02em', wordBreak: 'break-all' }}>
                            {t.modal_title(deploy.subdomain)}
                        </h2>
                        <p style={{ margin: 0, fontSize: 13, color: 'var(--px-muted)' }}>{t.modal_sub}</p>
                    </div>
                    <button onClick={onClose} disabled={busy} aria-label={t.cancel}
                        style={{ background: 'none', border: 'none', color: 'var(--px-muted)', cursor: 'pointer', fontSize: 22, lineHeight: 1, padding: 4 }}>
                        ✕
                    </button>
                </div>

                {rows
                    ? <EnvEditor rows={rows} onChange={setRows} />
                    : <p style={{ color: loadError ? 'var(--px-red)' : 'var(--px-muted)', fontSize: 14 }}>{loadError ? t.load_error : t.loading}</p>}
                {error && <p style={{ color: 'var(--px-red)', fontSize: 13, margin: '12px 0 0' }}>{error}</p>}

                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 20, flexWrap: 'wrap' }}>
                    <button style={btn(false)} disabled={busy} onClick={onClose}>{t.cancel}</button>
                    <button style={{ ...btn(false), opacity: busy || !rows ? 0.5 : 1 }} disabled={busy || !rows} onClick={() => save(false)}>
                        {busy ? t.saving : t.save}
                    </button>
                    {onRedeploy && (
                        <button style={{ ...btn(true), opacity: busy || !rows ? 0.5 : 1 }} disabled={busy || !rows} onClick={() => save(true)}>
                            {t.save_redeploy}
                        </button>
                    )}
                </div>
            </div>
        </div>,
        document.body,
    );
}
