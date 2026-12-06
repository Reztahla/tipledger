import { ReactNode, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter } from 'react-router-dom';
import { ThemeProvider } from '../ui/ThemeProvider';
import { PressBeadRoot } from '../ui/PressBeadRoot';

export function AppProviders({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );

  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <PressBeadRoot>
          <BrowserRouter>{children}</BrowserRouter>
        </PressBeadRoot>
      </ThemeProvider>
    </QueryClientProvider>
  );
}
