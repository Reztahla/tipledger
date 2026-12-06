import { useEffect, useState } from 'react';

function isOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

export function ConnectionBanner() {
  const [online, setOnline] = useState(isOnline);

  useEffect(() => {
    const markOnline = () => setOnline(true);
    const markOffline = () => setOnline(false);
    window.addEventListener('online', markOnline);
    window.addEventListener('offline', markOffline);
    return () => {
      window.removeEventListener('online', markOnline);
      window.removeEventListener('offline', markOffline);
    };
  }, []);

  if (online) {
    return null;
  }

  return (
    <aside aria-live="polite" className="connection-banner" role="status">
      You’re offline. Changes remain local drafts and are not yet saved to TipLedger.
    </aside>
  );
}
