import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { E2E_USERS, setFixedDate, signInWithLocalOtp } from './support/localAuth';

const navigationDestinations = [
  { label: 'Home', heading: 'Home', path: '/' },
  { label: 'Calendar', heading: 'Calendar', path: '/calendar' },
  { label: 'Analytics', heading: 'Analytics', path: '/analytics' },
  { label: 'Payouts', heading: 'Payouts', path: '/payouts' },
  { label: 'More', heading: 'More', path: '/more' },
] as const;

async function focusByTab(page: import('@playwright/test').Page, label: string): Promise<import('@playwright/test').Locator> {
  const link = page.getByRole('link', { name: label, exact: true });
  for (let tabPresses = 0; tabPresses < 40; tabPresses += 1) {
    await page.keyboard.press('Tab');
    if (await link.evaluate((element) => document.activeElement === element)) {
      return link;
    }
  }
  throw new Error(`Keyboard Tab did not reach the ${label} navigation link.`);
}

test('has no serious or critical axe violations across every private route', async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name === 'chromium-mobile',
    'Desktop Chromium and WebKit mobile run the complete five-route axe suite; Chromium mobile shares the same Chromium engine.',
  );
  // Each scan waits for its route to finish rendering, charts included. Five
  // such scans can take longer than the default 30s on WebKit mobile.
  test.slow(testInfo.project.name === 'webkit-mobile', 'Five axe scans, each after its route finishes rendering, can take longer than 30s on WebKit mobile.');
  await setFixedDate(page);
  await signInWithLocalOtp(page, E2E_USERS.owner);

  for (const destination of navigationDestinations) {
      await test.step(`opens ${destination.label}`, async () => {
      await page.getByRole('link', { name: destination.label, exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`${destination.path === '/' ? '/$' : `${destination.path}$`}`));
      await expect(page.getByRole('heading', { name: destination.heading, exact: true })).toBeVisible();
      await expect(page.getByRole('main')).toBeVisible();
      // Scan the finished page, so the result doesn't depend on timing: the
      // route has loaded its data, and every chart is drawn or shows its
      // fallback. ECharts sets role="img" on a chart's container once it draws it.
      await expect(page.getByRole('status').filter({ hasText: /^Loading/ })).toHaveCount(0, { timeout: 15_000 });
      await expect(page.locator(
        'section.analytics-chart:not(:has(.analytics-chart__interactive[role="img"])):not(:has-text("Interactive chart unavailable"))',
      )).toHaveCount(0, { timeout: 15_000 });
      const results = await new AxeBuilder({ page }).analyze();
      expect(results.violations.filter((violation) => ['serious', 'critical'].includes(violation.impact ?? ''))).toEqual([]);
    });
  }
});

test('keeps keyboard focus visible and reaches every primary navigation destination', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'chromium-mobile', 'Desktop runs the complete keyboard suite; mobile is covered by the responsive project.');
  await setFixedDate(page);
  await signInWithLocalOtp(page, E2E_USERS.owner);

  for (const destination of navigationDestinations) {
    const link = await focusByTab(page, destination.label);
    await expect(link).toBeFocused();
    await expect(link).toHaveCSS('outline-style', 'solid');
    await link.press('Enter');
    await expect(page).toHaveURL(new RegExp(`${destination.path === '/' ? '/$' : `${destination.path}$`}`));
    await expect(page.getByRole('heading', { name: destination.heading, exact: true })).toBeVisible();
    await expect(page.getByRole('main')).toBeVisible();
  }
});
