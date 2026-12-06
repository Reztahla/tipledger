import { expect, test } from '@playwright/test';

test('publishes an installable standalone TipLedger manifest and activates the service worker', async ({ page }) => {
  await page.goto('/');

  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute('content', /viewport-fit=cover/);
  await expect(page.locator('meta[name="mobile-web-app-capable"]')).toHaveAttribute('content', 'yes');
  await expect(page.locator('meta[name="apple-mobile-web-app-capable"]')).toHaveAttribute('content', 'yes');
  await expect(page.locator('meta[name="apple-mobile-web-app-status-bar-style"]')).toHaveAttribute('content', 'black-translucent');
  await expect(page.locator('meta[name="apple-mobile-web-app-title"]')).toHaveAttribute('content', 'TipLedger');
  // A fresh install gets the default Brass icon; each theme points the link at its own icon.
  await expect(page.locator('link[rel="apple-touch-icon"][sizes="180x180"]')).toHaveAttribute('href', '/icons/brass/apple-touch-icon.png');
  for (const theme of ['brass', 'silver', 'violet']) {
    const themeIcon = await page.request.get(new URL(`/icons/${theme}/apple-touch-icon.png`, page.url()).toString());
    expect(themeIcon.ok()).toBe(true);
    expect(themeIcon.headers()['content-type']).toMatch(/image\/png/);
  }

  const rootAppleIcon = await page.request.get(new URL('/apple-touch-icon.png', page.url()).toString());
  expect(rootAppleIcon.ok()).toBe(true);
  expect(rootAppleIcon.headers()['content-type']).toMatch(/image\/png/);

  const precomposed = await page.request.get(new URL('/apple-touch-icon-precomposed.png', page.url()).toString());
  expect(precomposed.ok()).toBe(true);
  expect(precomposed.headers()['content-type']).toMatch(/image\/png/);

  const iconsAppleIcon = await page.request.get(new URL('/icons/apple-touch-icon.png', page.url()).toString());
  expect(iconsAppleIcon.ok()).toBe(true);
  expect(iconsAppleIcon.headers()['content-type']).toMatch(/image\/png/);

  const manifestHref = await page.locator('link[rel="manifest"]').getAttribute('href');
  expect(manifestHref).toBeTruthy();

  const response = await page.request.get(new URL(manifestHref!, page.url()).toString());
  expect(response.ok()).toBe(true);
  const manifest = await response.json() as {
    display: string;
    icons: Array<{ purpose?: string; sizes: string; src: string }>;
    id: string;
    name: string;
    short_name: string;
  };

  expect(manifest).toMatchObject({
    id: '/',
    name: 'TipLedger',
    short_name: 'TipLedger',
    display: 'standalone',
  });
  expect(manifest.icons).toEqual(expect.arrayContaining([
    expect.objectContaining({ src: '/icons/icon.svg', type: 'image/svg+xml' }),
    expect.objectContaining({ src: '/icons/icon-192.png', sizes: '192x192' }),
    expect.objectContaining({ src: '/icons/icon-512.png', sizes: '512x512' }),
    expect.objectContaining({ src: '/icons/maskable-512.png', sizes: '512x512', purpose: 'maskable' }),
  ]));

  const serviceWorkerUrl = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    return registration.active?.scriptURL;
  });
  expect(serviceWorkerUrl).toMatch(/\/sw\.js$/);
});

test('saves the theme an install link names, so Add to Home Screen takes its icon', async ({ page }) => {
  await page.goto('/?theme=silver&from=link#top');

  await expect(page.locator('html')).toHaveAttribute('data-palette', 'silver');
  await expect(page.locator('link[rel="apple-touch-icon"][sizes="180x180"]')).toHaveAttribute('href', '/icons/silver/apple-touch-icon.png');
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute('href', '/icons/silver/icon.svg');
  expect(await page.evaluate(() => localStorage.getItem('tipledger.theme'))).toBe('silver');
  // Once saved, the theme leaves the address; anything else in it stays.
  const address = new URL(page.url());
  expect(address.pathname).toBe('/');
  expect(address.search).toBe('?from=link');
  expect(address.hash).toBe('#top');

  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-palette', 'silver');

  await page.goto('/?theme=neon');
  await expect(page.locator('html')).toHaveAttribute('data-palette', 'silver');
  await expect(page.locator('link[rel="apple-touch-icon"][sizes="180x180"]')).toHaveAttribute('href', '/icons/silver/apple-touch-icon.png');
  expect(new URL(page.url()).search).toBe('');
});
