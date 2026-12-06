import { expect, test } from '@playwright/test';

const authenticatedUserId = '00000000-0000-0000-0000-000000000001';
const householdId = '00000000-0000-0000-0000-000000000100';
const supabaseBaseUrl = process.env.E2E_SUPABASE_URL ?? 'http://127.0.0.1:54321';

const emptyHomeReport = {
  durationMinutes: 0,
  normalMinutes: 0,
  supervisorMinutes: 0,
  grossWageCents: 0,
  deductionCents: 0,
  netWageCents: 0,
  dueBackCents: 0,
  cashCents: 0,
  totalTipCents: 0,
  grossEarningsCents: 0,
  netRecordedEarningsCents: 0,
  shiftCount: 0,
  tipsPerHourCents: null,
  grossPerHourCents: null,
  outstandingBalanceCents: 0,
  recentShift: null,
  rollingEarnings: [],
};

const authoritativeShift = {
  id: '00000000-0000-0000-0000-000000000200',
  householdId,
  workDate: '2026-08-08',
  version: 1,
  status: 'active',
  note: null,
  segments: [{ id: '00000000-0000-0000-0000-000000000201', startMinute: 1020, endMinute: 1310, durationMinutes: 290, role: 'normal', rateCentsPerHour: 1000 }],
  dueBackCents: 1250,
  cashCents: 0,
  deductionCents: 0,
  deductionReason: null,
  durationMinutes: 290,
  grossWageCents: 4833,
  netWageCents: 4833,
  totalTipCents: 1250,
  grossEarningsCents: 6083,
  netRecordedEarningsCents: 6083,
  createdBy: authenticatedUserId,
  createdAt: '2026-08-08T21:50:00.000Z',
  updatedAt: '2026-08-08T21:50:00.000Z',
};

async function cachedUrls(page: import('@playwright/test').Page): Promise<string[]> {
  return page.evaluate(async () => {
    const cacheNames = await caches.keys();
    const requests = await Promise.all(cacheNames.map(async (cacheName) => {
      const cache = await caches.open(cacheName);
      return cache.keys();
    }));
    return requests.flat().map((request) => request.url);
  });
}

async function navigateToCachedShell(page: import('@playwright/test').Page): Promise<void> {
  await page.goto('/__offline-shell__', { waitUntil: 'commit' });
}

async function readDrafts(page: import('@playwright/test').Page): Promise<unknown[]> {
  return page.evaluate(async () => new Promise((resolve, reject) => {
    const request = indexedDB.open('tipledger-offline');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction('drafts', 'readonly');
      const read = transaction.objectStore('drafts').getAll();
      read.onerror = () => reject(read.error);
      read.onsuccess = () => resolve(
        (read.result as Array<{ key?: string }>).filter((record) => record?.key !== 'tipledger:draft-clock:v1'),
      );
    };
  }));
}

async function establishE2eSession(page: import('@playwright/test').Page): Promise<void> {
  await page.addInitScript(({ household, user }) => {
    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    const session = JSON.stringify({
      access_token: 'e2e-access-token',
      refresh_token: 'e2e-refresh-token',
      expires_at: expiresAt,
      expires_in: 3600,
      token_type: 'bearer',
      user: {
        id: user,
        aud: 'authenticated',
        role: 'authenticated',
        email: 'offline@example.test',
        app_metadata: {},
        user_metadata: {},
        created_at: '2026-08-08T00:00:00.000Z',
      },
      household,
    });
    // The old Task 15 mock used e2e.invalid. The local runner uses the real
    // public Supabase URL, whose official browser client derives `sb-127`.
    // Keep both test-only storage keys so these mocked offline tests remain
    // complementary to the live-auth workflows.
    localStorage.setItem('sb-e2e-auth-token', session);
    localStorage.setItem('sb-127-auth-token', session);
  }, { household: householdId, user: authenticatedUserId });

  await page.route(`${supabaseBaseUrl}/rest/v1/household_members*`, async (route) => {
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify([{ household_id: householdId, role: 'editor' }]) });
  });
  await page.route(`${supabaseBaseUrl}/rest/v1/rpc/get_home_report`, async (route) => {
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(emptyHomeReport) });
  });
}

test('keeps the cached shell reachable offline without retaining private API data or a false save state', async ({ context, page }, testInfo) => {
  test.skip(
    testInfo.project.name === 'webkit-mobile',
    'Playwright WebKit raises an internal error for service-worker offline navigation; Chromium covers the cached-shell contract.',
  );
  await page.goto('/');
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.reload();

  const initialCache = await cachedUrls(page);
  expect(initialCache.some((url) => /\/(?:auth|rest|rpc|storage|audit|imports|exports)(?:\/|$)|\.csv(?:$|\?)/i.test(url))).toBe(false);

  await context.setOffline(true);
  await navigateToCachedShell(page);

  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.getByText('Shift saved', { exact: false })).toHaveCount(0);
  const offlineCache = await cachedUrls(page);
  expect(offlineCache.some((url) => /\/(?:auth|rest|rpc|storage|audit|imports|exports)(?:\/|$)|\.csv(?:$|\?)/i.test(url))).toBe(false);

  await context.setOffline(false);
  await page.waitForTimeout(100);
  expect(await cachedUrls(page)).toEqual(offlineCache);
});

test('restores an offline shift draft but never replays its financial save when the connection returns', async ({ context, page }, testInfo) => {
  test.skip(
    testInfo.project.name === 'webkit-mobile',
    'Playwright WebKit raises an internal error for service-worker offline navigation; Chromium covers the draft restore contract.',
  );
  let saveRequests = 0;
  let simulateUnavailableSave = false;
  await establishE2eSession(page);
  await page.route(`${supabaseBaseUrl}/rest/v1/rpc/save_shift`, async (route) => {
    saveRequests += 1;
    if (simulateUnavailableSave) {
      await route.abort('internetdisconnected');
      return;
    }
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(authoritativeShift) });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Add shift' }).click();
  await page.getByLabel('Start time').fill('17:00');
  await page.getByLabel('End time').fill('21:50');
  await page.getByLabel('Due-back tips').fill('12.50');

  await expect.poll(async () => readDrafts(page)).toEqual([
    expect.objectContaining({
      draft: expect.objectContaining({ dueBack: '12.50' }),
      key: `tipledger:shift-draft:v1:${authenticatedUserId}:${householdId}:new`,
      version: 1,
    }),
  ]);

  await page.waitForFunction(async () => {
    await navigator.serviceWorker.ready;
    return navigator.serviceWorker.controller !== null;
  });
  await context.setOffline(true);
  await navigateToCachedShell(page);
  await page.getByRole('button', { name: 'Add shift' }).click();
  await expect(page.getByLabel('Due-back tips')).toHaveValue('12.50');
  await expect(page.locator('.draft-status')).toContainText('Not yet saved');

  simulateUnavailableSave = true;
  await page.getByRole('button', { name: 'Save shift' }).click();
  await expect(page.getByRole('alert')).toContainText('Unable to');
  expect(saveRequests).toBe(1);
  await expect.poll(async () => readDrafts(page)).toEqual([
    expect.objectContaining({ draft: expect.objectContaining({ dueBack: '12.50' }) }),
  ]);

  await context.setOffline(false);
  await page.waitForTimeout(400);
  expect(saveRequests).toBe(1);
  await expect(page.getByText('Shift saved', { exact: false })).toHaveCount(0);
});
