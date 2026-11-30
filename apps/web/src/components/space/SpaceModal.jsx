// SpaceModal.jsx — modal de "Mi espacio" (en <body>: .page-transition crea su propio contexto de apilamiento)
import { createPortal } from 'react-dom';
import { glass } from '../../lib/spaceApi';

export default function SpaceModal({ title, onClose, children, wide = false, actions = null }) {
  return createPortal(
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
      <div role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}
        style={{ ...glass, background: 'var(--px-surface)', width: '100%', maxWidth: wide ? 1000 : 540, maxHeight: '90vh', display: 'flex', flexDirection: 'column', padding: 0, overflow: 'hidden' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '14px 18px', borderBottom: '1px solid var(--px-glass-border)', flexWrap: 'wrap' }}>
          <h2 style={{ margin: 0, fontSize: 17, fontWeight: 800, color: 'var(--px-white)', flex: 1, minWidth: 0, wordBreak: 'break-all' }}>{title}</h2>
          {actions}
        </div>
        <div style={{ padding: 18, overflowY: 'auto' }}>{children}</div>
      </div>
    </div>,
    document.body,
  );
}
