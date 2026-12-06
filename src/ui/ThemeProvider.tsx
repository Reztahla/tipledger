import { type ReactNode, useCallback, useLayoutEffect, useMemo, useState } from 'react';
import {
  DEFAULT_THEME,
  ThemeContext,
  applyTheme,
  persistTheme,
  readStoredTheme,
  type ThemeId,
} from './theme';

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemeId>(() => (
    typeof window === 'undefined' ? DEFAULT_THEME : readStoredTheme()
  ));

  useLayoutEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const setTheme = useCallback((next: ThemeId) => {
    persistTheme(next);
    setThemeState(next);
  }, []);

  const value = useMemo(() => ({ theme, setTheme }), [theme, setTheme]);

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}
