import { createContext, useContext } from 'react';

/** Colour themes; every theme is dark. Brass is the default. */
export type ThemeId = 'brass' | 'silver' | 'violet';

export const THEME_STORAGE_KEY = 'tipledger.theme';

export const DEFAULT_THEME: ThemeId = 'brass';

export const THEME_OPTIONS: ReadonlyArray<{ id: ThemeId; label: string }> = [
  { id: 'brass', label: 'Brass' },
  { id: 'silver', label: 'Silver service' },
  { id: 'violet', label: 'Evening Violet' },
];

/** Every theme paints a true-black page, so Safari's status bar matches. */
export const THEME_COLOR = '#000000';

type ThemeContextValue = {
  theme: ThemeId;
  setTheme: (theme: ThemeId) => void;
};

export const ThemeContext = createContext<ThemeContextValue | null>(null);

export function isThemeId(value: string | null | undefined): value is ThemeId {
  return value === 'brass' || value === 'silver' || value === 'violet';
}

export function readStoredTheme(): ThemeId {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (isThemeId(stored)) {
      return stored;
    }
  } catch {
    // Blocked storage falls through to the theme the boot script painted.
  }
  // index.html paints the saved or linked theme first; keep it when storage has none.
  const painted = document.documentElement.dataset.palette;
  return isThemeId(painted) ? painted : DEFAULT_THEME;
}

/** Home-screen and tab icons for a theme; index.html's boot script uses the same paths. */
export function themeIcons(theme: ThemeId): { appleTouch: string; favicon: string } {
  return {
    appleTouch: `/icons/${theme}/apple-touch-icon.png`,
    favicon: `/icons/${theme}/icon.svg`,
  };
}

/** The query parameter an install link sets; index.html's boot script reads it. */
export const THEME_LINK_PARAM = 'theme';

/**
 * A link that opens TipLedger in a theme. Safari keeps its own storage apart from
 * the Home Screen app, so opening this link there saves the theme before Add to
 * Home Screen, and the new icon matches it.
 */
export function themeInstallLink(theme: ThemeId, origin: string = window.location.origin): string {
  return `${origin}/?${THEME_LINK_PARAM}=${theme}`;
}

export function applyTheme(theme: ThemeId): void {
  const root = document.documentElement;
  root.dataset.palette = theme;
  root.style.colorScheme = 'dark';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLOR);
  // iOS reads the touch icon only when TipLedger is added to the Home Screen;
  // themeInstallLink gets a new icon to match the theme.
  const icons = themeIcons(theme);
  document.querySelectorAll('link[rel="apple-touch-icon"]').forEach((link) => link.setAttribute('href', icons.appleTouch));
  document.querySelector('link[rel="icon"]')?.setAttribute('href', icons.favicon);
}

export function persistTheme(theme: ThemeId): void {
  applyTheme(theme);
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Private browsing can block persistence; the live session still renders.
  }
}

export function useTheme(): ThemeContextValue {
  const value = useContext(ThemeContext);
  if (!value) {
    throw new Error('useTheme must be used within ThemeProvider');
  }
  return value;
}
