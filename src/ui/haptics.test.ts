import { afterEach, describe, expect, it, vi } from 'vitest';
import { hapticTap } from './haptics';

describe('hapticTap', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is a no-op when the user prefers reduced motion', () => {
    const vibrate = vi.fn();
    vi.stubGlobal('navigator', { vibrate });
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion: reduce'),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    hapticTap();
    expect(vibrate).not.toHaveBeenCalled();
  });

  it('asks the device for a short vibration when motion is allowed', () => {
    const vibrate = vi.fn();
    vi.stubGlobal('navigator', { vibrate });
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    hapticTap();
    expect(vibrate).toHaveBeenCalledWith(12);
  });
});
