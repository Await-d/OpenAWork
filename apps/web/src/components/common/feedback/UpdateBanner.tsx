import { useState, useEffect } from 'react';
import { MEDIA } from '../../../styles/breakpoints.js';
import BuildCodeBadge from './build-code-badge.js';

export default function UpdateBanner() {
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [reg, setReg] = useState<ServiceWorkerRegistration | null>(null);
  const [compactViewport, setCompactViewport] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(MEDIA.mobile).matches : false,
  );

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    void navigator.serviceWorker.getRegistration().then((r) => {
      if (!r) return;
      setReg(r);
      r.addEventListener('updatefound', () => {
        const worker = r.installing;
        if (!worker) return;
        worker.addEventListener('statechange', () => {
          if (worker.state === 'installed' && navigator.serviceWorker.controller) {
            setUpdateAvailable(true);
          }
        });
      });
    });
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }

    const mediaQuery = window.matchMedia(MEDIA.mobile);
    const syncViewport = (event?: MediaQueryListEvent) => {
      setCompactViewport(event?.matches ?? mediaQuery.matches);
    };

    syncViewport();
    mediaQuery.addEventListener('change', syncViewport);
    return () => mediaQuery.removeEventListener('change', syncViewport);
  }, []);

  const handleReload = () => {
    if (reg?.waiting) {
      reg.waiting.postMessage({ type: 'SKIP_WAITING' });
    }
    window.location.reload();
  };

  if (!updateAvailable) {
    if (compactViewport) return null;
    return <BuildCodeBadge />;
  }

  return (
    <div
      style={{
        position: 'fixed',
        bottom: 16,
        left: '50%',
        transform: 'translateX(-50%)',
        background: 'var(--bg-overlay)',
        border: '1px solid var(--accent-muted)',
        borderRadius: 10,
        padding: '10px 18px',
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        zIndex: 9998,
        boxShadow: 'var(--shadow-md)',
        fontSize: 12,
        color: 'var(--fg-strong)',
      }}
    >
      <span>发现新版本</span>
      <button
        type="button"
        onClick={handleReload}
        style={{
          background: 'var(--accent)',
          color: 'var(--fg-on-accent)',
          border: 'none',
          borderRadius: 6,
          padding: '4px 12px',
          cursor: 'pointer',
          fontSize: 12,
          fontWeight: 600,
        }}
      >
        刷新
      </button>
    </div>
  );
}
