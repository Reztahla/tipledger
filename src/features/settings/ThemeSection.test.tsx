import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '../../ui/ThemeProvider';
import { THEME_STORAGE_KEY } from '../../ui/theme';
import { ThemeSection } from './ThemeSection';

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

describe('ThemeSection', () => {
  beforeEach(() => {
    stubLocalStorage();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.documentElement.removeAttribute('data-palette');
  });

  it('switches between the three dark themes on this device', async () => {
    const user = userEvent.setup();
    render(
      <ThemeProvider>
        <ThemeSection />
      </ThemeProvider>,
    );

    expect(screen.getByRole('heading', { name: 'Theme on this phone' })).toBeVisible();
    expect(screen.getByRole('button', { name: /Brass/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /Silver service/ })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: /Evening Violet/ })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('button', { name: /Light/ })).toBeNull();

    await user.click(screen.getByRole('button', { name: /Silver service/ }));

    expect(screen.getByRole('button', { name: /Silver service/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /Brass/ })).toHaveAttribute('aria-pressed', 'false');
    expect(document.documentElement.dataset.palette).toBe('silver');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('silver');
  });

  it('gives the install link and steps for the chosen theme, and copies the link', async () => {
    const user = userEvent.setup();
    render(
      <ThemeProvider>
        <ThemeSection />
      </ThemeProvider>,
    );

    expect(screen.getByRole('heading', { name: 'Home Screen icon' })).toBeVisible();
    expect(screen.getByText(`${window.location.origin}/?theme=brass`)).toBeVisible();

    await user.click(screen.getByRole('button', { name: /Evening Violet/ }));

    const link = `${window.location.origin}/?theme=violet`;
    expect(screen.getByText(link)).toBeVisible();
    expect(screen.getByText('Open the new icon, sign in and choose Evening Violet.')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Copy link' }));

    await expect(navigator.clipboard.readText()).resolves.toBe(link);
    expect(screen.getByRole('button', { name: 'Copied' })).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('Link copied');

    await user.click(screen.getByRole('button', { name: /Brass/ }));
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeVisible();
  });

  it('says how to copy the link by hand when the clipboard is unavailable', async () => {
    const user = userEvent.setup();
    render(
      <ThemeProvider>
        <ThemeSection />
      </ThemeProvider>,
    );
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('Not allowed'));

    await user.click(screen.getByRole('button', { name: 'Copy link' }));

    expect(screen.getByRole('alert')).toHaveTextContent('Press and hold the link to copy it instead.');
    writeText.mockRestore();
  });
});
