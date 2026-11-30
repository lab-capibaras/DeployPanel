// EnvEditor.jsx — pegar un .env, importar un archivo o escribir las variables a mano
import { useRef, useState } from 'react';
import { parseEnv } from '../lib/envParser';
import { isPublicVar, newRow } from '../lib/envRows';
import { useTranslation } from '../i18n';

const MONO = "'JetBrains Mono', ui-monospace, monospace";
const field = {
  padding: '9px 12px', fontSize: 13, borderRadius: 12, outline: 'none', minWidth: 0,
  border: '1px solid var(--px-glass-border)', background: 'var(--px-glass-hover)', color: 'var(--px-white)', fontFamily: MONO,
};
const ghost = {
  background: 'transparent', border: '1px solid var(--px-glass-border)', borderRadius: 999, padding: '6px 12px',
  fontSize: 12, fontWeight: 600, cursor: 'pointer', color: 'var(--px-white)', whiteSpace: 'nowrap', fontFamily: 'inherit', flexShrink: 0,
};
const RED = '#f87171';

const CSS = `
  .env-row { display: flex; gap: 6px; margin-bottom: 6px; align-items: center; }
  .env-key { flex: 0 0 34%; }
  @media (max-width: 560px) {
    .env-row { flex-wrap: wrap; padding-bottom: 8px; border-bottom: 1px solid var(--px-glass-border); margin-bottom: 8px; }
    .env-key { flex: 1 1 100%; }
  }
`;

/** rows: [{ id, key, value }] — onChange recibe la lista nueva completa */
export default function EnvEditor({ rows, onChange }) {
  const t = useTranslation().env;
  const [shown, setShown] = useState({});
  const [notice, setNotice] = useState('');
  const [over, setOver] = useState(false);
  const fileRef = useRef(null);

  const update = (id, patch) => onChange(rows.map(r => (r.id === id ? { ...r, ...patch } : r)));
  const remove = (id) => onChange(rows.filter(r => r.id !== id));
  const add = () => onChange([...rows, newRow()]);

  // Mezcla lo leído con las filas actuales: las claves repetidas se actualizan
  function importParsed(parsed) {
    const next = rows.filter(r => r.key.trim() || r.value);
    let added = 0, updated = 0;
    for (const { key, value } of parsed.vars) {
      const i = next.findIndex(r => r.key.trim() === key);
      if (i >= 0) { next[i] = { ...next[i], value }; updated++; }
      else { next.push(newRow(key, value)); added++; }
    }
    onChange(next);
    const parts = [];
    if (added) parts.push(t.added(added));
    if (updated) parts.push(t.updated(updated));
    if (parsed.errors.length) parts.push(t.ignored(parsed.errors.length, parsed.errors.slice(0, 3).map(e => t.line(e.line)).join(', ')));
    setNotice(parts.join(' · ') || t.none_found);
  }

  // Pegar un .env (o una línea CLAVE=valor) en un campo de nombre lo reparte en filas
  function onPasteKey(e) {
    const text = e.clipboardData.getData('text');
    if (/\n/.test(text) || /^\s*(export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=/.test(text)) {
      e.preventDefault();
      importParsed(parseEnv(text));
    }
  }

  async function readFile(file) {
    if (!file) return;
    if (file.size > 256 * 1024) { setNotice(t.too_big); return; }
    importParsed(parseEnv(await file.text()));
  }

  const keys = rows.map(r => r.key.trim()).filter(Boolean);
  const duplicated = new Set(keys.filter((k, i) => keys.indexOf(k) !== i));

  return (
    <div
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setOver(true); } }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { if (!e.dataTransfer.files?.length) return; e.preventDefault(); setOver(false); readFile(e.dataTransfer.files[0]); }}
      style={{
        border: `1px ${over ? 'solid' : 'dashed'} ${over ? 'var(--px-accent)' : 'var(--px-glass-border)'}`,
        borderRadius: 16, padding: 14, transition: 'border-color .15s ease',
      }}
    >
      <style>{CSS}</style>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
        <strong style={{ fontSize: 13, color: 'var(--px-white)', flex: 1 }}>{t.title}</strong>
        <button type="button" style={ghost} onClick={() => fileRef.current?.click()}>{t.import}</button>
        <button type="button" style={ghost} onClick={add}>{t.add}</button>
        <input ref={fileRef} type="file" hidden onChange={(e) => { readFile(e.target.files?.[0]); e.target.value = ''; }} />
      </div>
      <p style={{ margin: '0 0 12px', fontSize: 12, color: 'var(--px-muted)' }}>{t.hint}</p>

      {rows.map(r => (
        <div key={r.id} className="env-row">
          <input
            className="env-key"
            value={r.key}
            placeholder={t.key_ph}
            spellCheck={false}
            autoCapitalize="characters"
            aria-label={t.key_ph}
            onChange={(e) => update(r.id, { key: e.target.value.replace(/\s/g, '') })}
            onPaste={onPasteKey}
            style={{ ...field, borderColor: duplicated.has(r.key.trim()) ? RED : 'var(--px-glass-border)' }}
          />
          {r.value.includes('\n') ? (
            <textarea value={r.value} rows={3} spellCheck={false} aria-label={r.key || t.value_ph}
              onChange={(e) => update(r.id, { value: e.target.value })} style={{ ...field, flex: 1, resize: 'vertical' }} />
          ) : (
            <input
              value={r.value}
              placeholder={t.value_ph}
              spellCheck={false}
              type={shown[r.id] ? 'text' : 'password'}
              autoComplete="off"
              aria-label={r.key || t.value_ph}
              onChange={(e) => update(r.id, { value: e.target.value })}
              style={{ ...field, flex: 1 }}
            />
          )}
          {isPublicVar(r.key) && (
            <span title={t.public_tip} style={{ fontSize: 10, fontWeight: 700, color: '#fbbf24', border: '1px solid rgba(251,191,36,0.4)', borderRadius: 6, padding: '2px 6px', flexShrink: 0 }}>
              {t.public}
            </span>
          )}
          {!r.value.includes('\n') && (
            <button type="button" style={ghost} onClick={() => setShown(s => ({ ...s, [r.id]: !s[r.id] }))}>{shown[r.id] ? t.hide : t.show}</button>
          )}
          <button type="button" style={{ ...ghost, color: RED }} aria-label={t.remove} onClick={() => remove(r.id)}>✕</button>
        </div>
      ))}

      {duplicated.size > 0 && <p style={{ margin: '6px 0 0', fontSize: 12, color: RED }}>{t.duplicated([...duplicated].join(', '))}</p>}
      {notice && <p style={{ margin: '8px 0 0', fontSize: 12, color: 'var(--px-muted)' }}>{notice}</p>}
      <p style={{ margin: '8px 0 0', fontSize: 11, color: 'var(--px-muted)', opacity: 0.7 }}>{t.db_hint}</p>
    </div>
  );
}
