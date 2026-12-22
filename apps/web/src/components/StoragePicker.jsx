// StoragePicker.jsx — rutas persistentes en el formulario de deploy (las detectadas en el repo van marcadas)
import { useState } from 'react';
import { useTranslation } from '../i18n';
import { chosenPaths } from '../lib/storage';

const MONO = "'JetBrains Mono', ui-monospace, monospace";
const field = {
  flex: 1, minWidth: 0, padding: '12px 16px', fontSize: 14, borderRadius: 12, outline: 'none', boxSizing: 'border-box',
  border: '1px solid var(--px-glass-border)', background: 'var(--px-glass-hover)', color: 'var(--px-white)', fontFamily: MONO,
};
const small = {
  padding: '6px 12px', fontSize: 12, fontWeight: 600, borderRadius: 999, cursor: 'pointer', fontFamily: 'inherit',
  border: '1px solid var(--px-glass-border)', background: 'transparent', color: 'var(--px-white)',
};

/**
 * suggestions: [{ path, source }] de /deploy/inspect · manual: rutas escritas a mano · unchecked: sugeridas desmarcadas
 */
export default function StoragePicker({ suggestions = [], manual, onManualChange, unchecked, onUncheckedChange, max = 5 }) {
  const t = useTranslation().storage;
  const [draft, setDraft] = useState('');
  const total = chosenPaths(suggestions, manual, unchecked).length;

  const add = () => {
    const p = draft.trim();
    if (!p) return;
    if (!manual.includes(p) && !suggestions.some(s => s.path === p)) onManualChange([...manual, p]);
    if (unchecked.includes(p)) onUncheckedChange(unchecked.filter(x => x !== p));
    setDraft('');
  };

  return (
    <div>
      <label htmlFor="storage-new" style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--px-white)', marginBottom: 8 }}>
        {t.form_title}
      </label>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 8 }}>
        {suggestions.map(s => (
          <label key={s.path} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: 'var(--px-white)', cursor: 'pointer' }}>
            <input type="checkbox" checked={!unchecked.includes(s.path)}
              onChange={(e) => onUncheckedChange(e.target.checked ? unchecked.filter(x => x !== s.path) : [...unchecked, s.path])} />
            <code style={{ fontFamily: MONO }}>{s.path}</code>
            <span style={{ color: 'var(--px-muted)', fontSize: 12 }}>{s.source}</span>
          </label>
        ))}
        {manual.map(p => (
          <div key={p} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: 'var(--px-white)' }}>
            <code style={{ fontFamily: MONO, flex: 1, wordBreak: 'break-all' }}>{p}</code>
            <button type="button" style={small} onClick={() => onManualChange(manual.filter(x => x !== p))}>{t.remove}</button>
          </div>
        ))}
      </div>
      <div className="flex flex-col sm:flex-row gap-2">
        <input id="storage-new" value={draft} placeholder="/datos" spellCheck={false} autoCapitalize="off" autoComplete="off"
          onChange={(e) => setDraft(e.target.value.replace(/\s/g, ''))}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }}
          disabled={total >= max} style={field} />
        <button type="button" onClick={add} disabled={!draft || total >= max}
          style={{ ...small, padding: '12px 18px', fontSize: 13, opacity: !draft || total >= max ? 0.5 : 1 }}>{t.add}</button>
      </div>
      <p style={{ margin: '8px 0 0', fontSize: 12, color: 'var(--px-muted)', lineHeight: 1.5 }}>{t.help}</p>
    </div>
  );
}
