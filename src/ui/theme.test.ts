import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  THEME_COLOR,
  THEME_STORAGE_KEY,
  applyTheme,
  persistTheme,
  readStoredTheme,
  themeIcons,
  themeInstallLink,
} from './theme';

function stubLocalStorage() {
  const store = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
  };
  vi.stubGlobal('localStorage', localStorage);
  Object.defineProperty(window, 'localStorage', { configurable: true, value: localStorage });
}

function addHead(html: string) {
  const template = document.createElement('template');
  template.innerHTML = html;
  const nodes = [...template.content.children];
  document.head.append(...nodes);
  return nodes;
}

describe('theme persistence', () => {
  let added: Element[] = [];

  beforeEach(() => {
    stubLocalStorage();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    added.forEach((node) => node.remove());
    added = [];
    document.documentElement.removeAttribute('data-palette');
    document.documentElement.style.colorScheme = '';
  });

  it('defaults to Brass when nothing, or an old appearance value, is stored', () => {
    expect(readStoredTheme()).toBe('brass');
    window.localStorage.setItem(THEME_STORAGE_KEY, 'light');
    expect(readStoredTheme()).toBe('brass');
  });

  it('keeps the theme the boot script painted when storage is blocked', () => {
    vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new Error('Storage is blocked');
    });
    document.documentElement.dataset.palette = 'silver';

    expect(readStoredTheme()).toBe('silver');
  });

  it('applies the palette, keeps the status bar black and points the icons at the theme', () => {
    added = addHead(`
      <meta name="theme-color" content="#17151e">
      <link rel="apple-touch-icon" href="/apple-touch-icon.png">
      <link rel="icon" href="/icons/icon.svg">
    `);

    applyTheme('silver');
    expect(document.documentElement.dataset.palette).toBe('silver');
    expect(document.documentElement.style.colorScheme).toBe('dark');
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(THEME_COLOR);
    expect(document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute('href')).toBe(themeIcons('silver').appleTouch);
    expect(document.querySelector('link[rel="icon"]')?.getAttribute('href')).toBe('/icons/silver/icon.svg');

    persistTheme('violet');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('violet');
    expect(readStoredTheme()).toBe('violet');
    expect(document.documentElement.dataset.palette).toBe('violet');
    expect(document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute('href')).toBe('/icons/violet/apple-touch-icon.png');
  });

  it('builds an install link that opens TipLedger in a theme', () => {
    expect(themeInstallLink('silver', 'https://tipledger.vercel.app')).toBe('https://tipledger.vercel.app/?theme=silver');
    expect(themeInstallLink('brass')).toBe(`${window.location.origin}/?theme=brass`);
  });
});
