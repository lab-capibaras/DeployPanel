// RootDirPicker.jsx — qué carpeta del repo se despliega (Directorio raíz, como en Vercel)
import { useTranslation } from '../i18n';

const MONO = "'JetBrains Mono', ui-monospace, monospace";
const field = {
  width: '100%', padding: '12px 16px', fontSize: 14, borderRadius: 12, outline: 'none', minWidth: 0, boxSizing: 'border-box',
  border: '1px solid var(--px-glass-border)', background: 'var(--px-glass-hover)', color: 'var(--px-white)', fontFamily: MONO,
};
const RED = '#f87171';

/**
 * value: ruta elegida ('' = sin elegir) · onChange(ruta)
 * candidates: null = sin detectar todavía · [] = no se encontró nada · [{ path, kind, hint }]
 * loading, onDetect(), canDetect: botón "Detectar carpetas" · error: texto bajo el campo
 */
export default function RootDirPicker({ value, onChange, candidates, loading, onDetect, canDetect, error }) {
  const t = useTranslation().deploy.root;
  const several = candidates?.length > 1;
  const selected = candidates?.some(c => c.path === value) ? value : '';
  const label = (c) => `${c.path === '.' ? t.root_name : c.path} — ${t.kinds[c.kind] || t.kinds.unknown}${c.hint ? ` · ${c.hint}` : ''}`;

  return (
    <div>
      <label htmlFor="root-dir" style={{ display: 'block', fontSize: 13, fontWeight: 600, color: 'var(--px-white)', marginBottom: 8 }}>
        {t.label}
      </label>
      <div className="flex flex-col sm:flex-row gap-2">
        <input
          id="root-dir"
          value={value}
          placeholder={several ? t.placeholder_many : t.placeholder}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          onChange={(e) => onChange(e.target.value.replace(/\s/g, ''))}
          style={{ ...field, flex: 1, borderColor: error ? RED : 'var(--px-glass-border)' }}
        />
        <button
          type="button"
          onClick={onDetect}
          disabled={!canDetect || loading}
          style={{
            padding: '12px 18px', borderRadius: 12, whiteSpace: 'nowrap', fontWeight: 600, fontSize: 14, fontFamily: 'inherit',
            border: '1px solid var(--px-glass-border)', background: 'transparent', color: 'var(--px-white)',
            cursor: !canDetect || loading ? 'not-allowed' : 'pointer', opacity: !canDetect || loading ? 0.5 : 1,
          }}
        >
          {loading ? t.detecting : t.detect}
        </button>
      </div>

      {candidates?.length > 0 && (
        <select
          aria-label={t.label}
          value={selected}
          onChange={(e) => onChange(e.target.value)}
          style={{ ...field, marginTop: 8, borderColor: several && !value ? RED : 'var(--px-glass-border)' }}
        >
          {/* Con varias apps no se preselecciona ninguna: el usuario decide cuál */}
          {(several || !selected) && <option value="" style={{ background: 'var(--px-bg)' }}>{t.choose}</option>}
          {candidates.map(c => <option key={c.path} value={c.path} style={{ background: 'var(--px-bg)' }}>{label(c)}</option>)}
        </select>
      )}

      {error
        ? <p style={{ margin: '6px 0 0', fontSize: 13, color: RED }}>{error}</p>
        : candidates && (
          <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--px-muted)' }}>
            {candidates.length ? t.found(candidates.length) : t.none}
          </p>
        )}
      <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--px-muted)' }}>{t.help}</p>
    </div>
  );
}
