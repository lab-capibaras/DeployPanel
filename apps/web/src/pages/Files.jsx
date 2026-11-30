// Files.jsx — Archivos del servidor (solo admin, sin TOTP). El gestor está en components/FileManager.
import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import VideoBackground from '../components/VideoBackground';
import FileManager from '../components/FileManager';

export default function Files() {
  const { user, loading } = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    if (!loading && !user?.isAdmin) navigate('/');
  }, [user, loading, navigate]);

  if (loading || !user?.isAdmin) return null;

  return (
    <div className="page-transition" style={{ maxWidth: 1100, margin: '0 auto', padding: '48px 24px 120px' }}>
      <VideoBackground veil="strong" />
      <FileManager
        base="/admin/files"
        heading={(
          <div>
            <span className="px-badge" style={{ display: 'inline-block', marginBottom: 14 }}>Admin</span>
            <h1 style={{ fontSize: 'clamp(32px, 5vw, 52px)', fontWeight: 800, letterSpacing: '-0.035em', margin: 0, color: 'var(--px-white)' }}>Archivos</h1>
            <p style={{ color: 'var(--px-muted)', fontSize: 13, margin: '6px 0 0' }}>Almacenamiento del servidor</p>
          </div>
        )}
      />
    </div>
  );
}
