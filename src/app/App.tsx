import { AuthGate } from '../auth/AuthGate';
import { AppShell } from './AppShell';
import { HouseholdProvider } from './HouseholdProvider';
import { AppProviders } from './providers';

export function App() {
  return (
    <AppProviders>
      <AuthGate>
        {(userId) => (
          <HouseholdProvider userId={userId}>
            <AppShell />
          </HouseholdProvider>
        )}
      </AuthGate>
    </AppProviders>
  );
}
