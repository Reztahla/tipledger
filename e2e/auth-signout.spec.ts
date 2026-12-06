import { expect, test, type Page } from '@playwright/test';
import { E2E_USERS, signInWithLocalOtp } from './support/localAuth';

async function readDrafts(page: Page): Promise<unknown[]> {
  return page.evaluate(async () => new Promise((resolve, reject) => {
    const request = indexedDB.open('tipledger-offline');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains('drafts')) {
        database.close();
        resolve([]);
        return;
      }
      const transaction = database.transaction('drafts', 'readonly');
      const read = transaction.objectStore('drafts').getAll();
      read.onerror = () => {
        database.close();
        reject(read.error);
      };
      read.onsuccess = () => {
        database.close();
        resolve(read.result);
      };
    };
  }));
}

test('normalizes OTP request for an uninvited email without exposing account status', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Email address').fill('uninvited@tipledger.test');
  await page.getByRole('button', { name: 'Send sign-in code' }).click();

  await expect(page.getByLabel('Six-digit code')).toBeVisible();
  await expect(
    page.getByText('If uninvited@tipledger.test is invited, a six-digit sign-in code was sent.'),
  ).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: /Resend sign-in code in \d+ seconds?/ }),
  ).toBeDisabled();
});

test('signs out from More, clears offline drafts, and does not restore the session on reload', async ({ page }) => {
  await signInWithLocalOtp(page, E2E_USERS.owner);

  await page.getByRole('button', { name: 'Add shift' }).click();
  await page.getByLabel('Start time').fill('17:00');
  await page.getByLabel('End time').fill('21:30');
  await page.getByLabel('Due-back tips').fill('15.00');

  await expect.poll(async () => (await readDrafts(page)).length).toBeGreaterThan(0);

  await page.getByRole('link', { name: 'More', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'More', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();

  await expect.poll(async () => readDrafts(page)).toEqual([]);

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toHaveCount(0);
});

const FOREIGN_USER_ID = '00000000-0000-0000-0000-0000000000aa';
const FOREIGN_HOUSEHOLD_ID = '00000000-0000-0000-0000-0000000000ab';
const FOREIGN_DRAFT_KEY = `tipledger:shift-draft:v1:${FOREIGN_USER_ID}:${FOREIGN_HOUSEHOLD_ID}:new`;
const SIGN_IN = { name: 'Sign in', exact: true } as const;
const CLEANUP_FAILED = 'Unable to clear drafts saved on this device.';

/** Writes a synthetic draft for an account that is not signed in, as a prior user would have left it. */
async function seedForeignDraft(page: Page): Promise<void> {
  await page.evaluate(async (key) => new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('tipledger-offline');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction('drafts', 'readwrite');
      transaction.objectStore('drafts').put({
        key,
        version: 1,
        updatedAt: 0,
        draft: {
          workDate: '2026-08-08',
          segments: [{ start: '17:00', end: '21:30', role: 'normal' }],
          dueBack: '15.00',
          cash: '',
          deduction: '',
          deductionReason: '',
          note: '',
        },
      });
      transaction.oncomplete = () => {
        database.close();
        resolve();
      };
      transaction.onerror = () => {
        database.close();
        reject(transaction.error);
      };
    };
  }), FOREIGN_DRAFT_KEY);
}

async function draftKeys(page: Page): Promise<string[]> {
  return (await readDrafts(page) as Array<{ key: string }>).map((record) => record.key);
}

/** While the flag is set, the browser refuses to erase drafts in every way the app tries. */
async function refuseDraftErasureWhileFlagged(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const flagged = () => localStorage.getItem('e2e.refuseDraftErasure') === '1';
    const refuse = <T extends (...args: never[]) => unknown>(original: T) => function (this: unknown, ...args: Parameters<T>) {
      if (flagged()) {
        throw new DOMException('refused', 'UnknownError');
      }
      return original.apply(this, args);
    };
    IDBObjectStore.prototype.clear = refuse(IDBObjectStore.prototype.clear) as IDBObjectStore['clear'];
    IDBObjectStore.prototype.delete = refuse(IDBObjectStore.prototype.delete) as IDBObjectStore['delete'];
    IDBFactory.prototype.deleteDatabase = refuse(IDBFactory.prototype.deleteDatabase) as IDBFactory['deleteDatabase'];
  });
}

test('keeps sign-in blocked across reloads until a failed sign-out cleanup has erased the drafts', async ({ page }) => {
  await refuseDraftErasureWhileFlagged(page);
  await signInWithLocalOtp(page, E2E_USERS.owner);

  await page.getByRole('button', { name: 'Add shift' }).click();
  await page.getByLabel('Start time').fill('17:00');
  await page.getByLabel('End time').fill('21:30');
  await page.getByLabel('Due-back tips').fill('15.00');
  await expect.poll(async () => (await readDrafts(page)).length).toBeGreaterThan(0);

  await page.getByRole('link', { name: 'More', exact: true }).click();
  await page.evaluate(() => localStorage.setItem('e2e.refuseDraftErasure', '1'));
  await page.getByRole('button', { name: 'Sign out' }).click();

  await expect(page.getByRole('alert')).toHaveText(CLEANUP_FAILED);
  await expect(page.getByRole('heading', SIGN_IN)).toHaveCount(0);
  await expect(page.getByLabel('Email address')).toHaveCount(0);
  expect((await readDrafts(page)).length).toBeGreaterThan(0);

  await page.reload();
  await expect(page.getByRole('alert')).toHaveText(CLEANUP_FAILED);
  await expect(page.getByRole('heading', SIGN_IN)).toHaveCount(0);
  await expect(page.getByLabel('Email address')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toHaveCount(0);
  expect((await readDrafts(page)).length).toBeGreaterThan(0);

  await page.evaluate(() => localStorage.removeItem('e2e.refuseDraftErasure'));
  await page.reload();
  await expect(page.getByRole('heading', SIGN_IN)).toBeVisible();
  expect(await readDrafts(page)).toEqual([]);
});

test('erases a prior user\'s residual draft on a signed-out cold boot before showing sign-in', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', SIGN_IN)).toBeVisible();
  await seedForeignDraft(page);
  expect(await draftKeys(page)).toEqual([FOREIGN_DRAFT_KEY]);

  await page.reload();
  await expect(page.getByRole('heading', SIGN_IN)).toBeVisible();
  // Read once, with no polling: the draft is already gone when sign-in is offered.
  expect(await readDrafts(page)).toEqual([]);
});

test('purges another account\'s residual draft on a signed-in cold boot and keeps the user\'s own', async ({ page }) => {
  await signInWithLocalOtp(page, E2E_USERS.owner);

  await page.getByRole('button', { name: 'Add shift' }).click();
  await page.getByLabel('Start time').fill('17:00');
  await page.getByLabel('End time').fill('21:30');
  await page.getByLabel('Due-back tips').fill('15.00');
  await expect.poll(async () => (await readDrafts(page)).length).toBeGreaterThan(0);
  const ownKeys = await draftKeys(page);

  await seedForeignDraft(page);
  expect(await draftKeys(page)).toContain(FOREIGN_DRAFT_KEY);

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
  // Read once, with no polling: the foreign draft is already gone when the app renders.
  expect(await draftKeys(page)).toEqual(ownKeys);
});
