import { BottomNav } from './BottomNav';
import { ConnectionBanner } from '../offline/ConnectionBanner';
import { AppRoutes } from './routes';

export function AppShell() {
  return (
    <div className="app-shell">
      <ConnectionBanner />
      <AppRoutes />
      <BottomNav />
    </div>
  );
}
