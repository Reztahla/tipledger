import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { IosInstallHint } from './IosInstallHint';
import { isIosBrowserNotStandalone } from './iosStandalone';

describe('isIosBrowserNotStandalone', () => {
  it('is false for desktop browsers', () => {
    expect(isIosBrowserNotStandalone({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }, false)).toBe(false);
  });

  it('is true for iPhone Safari that is not installed', () => {
    expect(isIosBrowserNotStandalone({
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      standalone: false,
    }, false)).toBe(true);
  });

  it('is false for iPad Safari because the hint is iPhone-specific', () => {
    expect(isIosBrowserNotStandalone({
      userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      standalone: false,
    }, false)).toBe(false);
  });

  it('is false once the Home Screen web app is standalone', () => {
    expect(isIosBrowserNotStandalone({
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
      standalone: true,
    }, false)).toBe(false);

    expect(isIosBrowserNotStandalone({
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
      standalone: false,
    }, true)).toBe(false);
  });
});

describe('IosInstallHint', () => {
  it('stays hidden in jsdom desktop tests', () => {
    render(<IosInstallHint />);
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });
});
