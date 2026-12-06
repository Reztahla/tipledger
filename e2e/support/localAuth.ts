import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';

export const E2E_USERS = {
  owner: 'owner@tipledger.test',
  editor: 'editor@tipledger.test',
} as const;

const INBUCKET_URL = process.env.E2E_INBUCKET_URL ?? 'http://127.0.0.1:54324';

type InbucketMessage = {
  ID?: string;
  To?: unknown;
};

function extractCode(value: unknown): string | undefined {
  const match = JSON.stringify(value).match(/\b(\d{6})\b/);
  return match?.[1];
}

async function getOtpCode(request: APIRequestContext, email: string): Promise<string | undefined> {
  const messagesResponse = await request.get(`${INBUCKET_URL}/api/v1/messages`);
  if (!messagesResponse.ok()) {
    return undefined;
  }

  const listing = await messagesResponse.json() as { messages?: InbucketMessage[] };
  for (const message of listing.messages ?? []) {
    if (!message.ID || !JSON.stringify(message.To).toLowerCase().includes(email.toLowerCase())) {
      continue;
    }
    const endpoint = `${INBUCKET_URL}/api/v1/message/${encodeURIComponent(message.ID)}`;
    const response = await request.get(endpoint);
    if (response.ok()) {
      const code = extractCode(await response.json());
      if (code) {
        return code;
      }
    }
  }

  return undefined;
}

export async function signInWithLocalOtp(page: Page, email: string): Promise<void> {
  await page.goto('/');
  await page.getByLabel('Email address').fill(email);
  await page.getByRole('button', { name: 'Send sign-in code' }).click();
  await expect(page.getByLabel('Six-digit code')).toBeVisible();

  let verifiedCode: string | undefined;
  await expect.poll(async () => {
    verifiedCode = await getOtpCode(page.request, email);
    return verifiedCode ?? '';
  }, { timeout: 15_000 }).toMatch(/^\d{6}$/);
  if (!verifiedCode) {
    throw new Error('The local Inbucket mailbox did not contain an OTP.');
  }

  await page.getByLabel('Six-digit code').fill(verifiedCode);
  await page.getByRole('button', { name: 'Verify sign-in code' }).click();
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
}

export async function setFixedDate(page: Page): Promise<void> {
  await page.clock.install({ time: new Date('2026-08-08T18:00:00.000Z') });
}

// Reads an hourly rate from page text, such as a role option or a saved
// segment line, as integer cents. Tests compare rates this way instead of
// writing amounts into Git, and a failure never prints one.
export function hourlyRateCents(text: string): number {
  const match = /\$([\d,]+)(?:\.(\d{2}))?\/hr/.exec(text);
  if (!match) {
    throw new Error(`No hourly rate in "${text.replace(/\d/g, '#')}"`);
  }
  return Number(match[1].replace(/,/g, '')) * 100 + Number(match[2] ?? '0');
}

// A role option in the open shift form. It waits for the option, then
// requires exactly one, so a strict-mode error can't print the rate in the
// option's name.
export async function roleOption(page: Page, name: RegExp): Promise<Locator> {
  const option = page.getByRole('radio', { name });
  await option.first().waitFor();
  await expect(option).toHaveCount(1);
  return option;
}

export type ShownRates = { normal: number; supervisor: number };

// The hourly rate each option in one segment's role group shows. It waits
// until an option's label shows an amount in the form hourlyRateCents reads,
// so labels that load later still work.
export async function shownRates(page: Page, segment: 'first' | 'second' = 'first'): Promise<ShownRates> {
  const names = segment === 'first'
    ? { normal: 'Normal', supervisor: 'Supervisor' }
    : { normal: 'Second segment normal', supervisor: 'Second segment supervisor' };
  const rateOf = async (name: string) => {
    const option = await roleOption(page, new RegExp(`^${name}\\b.*\\$[\\d,]+(?:\\.\\d{2})?/hr`));
    return hourlyRateCents(await option.evaluate((input) => (input as HTMLInputElement).labels?.[0]?.textContent ?? ''));
  };
  return { normal: await rateOf(names.normal), supervisor: await rateOf(names.supervisor) };
}

// Checks one saved segment in the open shift details: its role, and that it
// was paid the rate its role option showed. With times, it picks the segment
// by its times; without, the shift must have exactly one segment. The line is
// counted before it's read, and no failure message names an amount.
export async function expectSegment(
  details: Locator,
  expected: { times?: string; role: 'Normal' | 'Supervisor'; cents: number },
): Promise<void> {
  const lines = details.locator('.segment-list li');
  const line = (expected.times
    ? lines.filter({ has: details.page().locator('.segment-list__time', { hasText: expected.times }) })
    : lines
  ).locator('.segment-list__rate');
  await expect(line).toHaveCount(1);
  const text = await line.innerText();
  const segment = expected.times ? `the ${expected.times} segment` : 'the segment';
  expect(text.startsWith(`${expected.role} at `), `expected ${segment} to be ${expected.role}`).toBe(true);
  expect(hourlyRateCents(text) === expected.cents, `expected ${segment} to be paid the rate its ${expected.role} option showed`).toBe(true);
}

export function formatCalendarDate(isoDate: string): string {
  const [year, month, day] = isoDate.split('-').map(Number);
  const monthName = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ][month - 1];
  return `${monthName} ${day}, ${year}`;
}

// Picks the work date in the open shift form, choosing "Add another shift"
// when that date already has one. The date must be in the month the date
// dialog opens on, which is the month of the form's current work date.
export async function chooseWorkDate(page: Page, isoDate: string): Promise<void> {
  const workDateLabel = formatCalendarDate(isoDate);
  await page.getByRole('button', { name: 'Open work date calendar' }).click();
  const day = page.getByRole('button', { name: new RegExp(`^${workDateLabel},`) });
  // Day buttons stay disabled until the month's saved shifts load. A trial
  // click waits for that as long as a real click would, so the saved-shift
  // count in the label is final when it's read.
  await day.click({ trial: true });
  const hasShifts = /, \d+ saved shifts?$/.test(await day.getAttribute('aria-label') ?? '');
  await day.click();
  if (hasShifts) {
    await page.getByRole('button', { name: `Add another shift on ${workDateLabel}` }).click();
  }
}

// The rates each segment's role options showed before a save.
export type SavedShiftRates = { first: ShownRates; second?: ShownRates };

// Saves a shift through the form. With readRates, it returns the rates each
// segment's role options showed, so only tests that check rates depend on them.
export async function saveShift(
  page: Page,
  values: { date: string; start: string; end: string; dueBack?: string; cash?: string; role?: 'normal' | 'supervisor'; split?: { start: string; end: string; role: 'normal' | 'supervisor' } },
  options: { readRates?: boolean } = {},
): Promise<SavedShiftRates | undefined> {
  await page.getByRole('button', { name: 'Add shift' }).click();
  await chooseWorkDate(page, values.date);
  await page.getByLabel('Start time').fill(values.start);
  await page.getByLabel('End time').fill(values.end);
  if (values.role === 'supervisor') {
    await (await roleOption(page, /^Supervisor\b/)).check();
  }
  if (values.split) {
    await page.getByRole('button', { name: 'Add segment' }).click();
    await page.getByLabel('Second segment start time').fill(values.split.start);
    await page.getByLabel('Second segment end time').fill(values.split.end);
    if (values.split.role === 'supervisor') {
      await (await roleOption(page, /^Second segment supervisor\b/)).check();
    }
  }
  if (values.dueBack) {
    await page.getByLabel('Due-back tips').fill(values.dueBack);
  }
  if (values.cash) {
    await page.getByLabel('Cash tips').fill(values.cash);
  }
  const rates = options.readRates
    ? { first: await shownRates(page), second: values.split ? await shownRates(page, 'second') : undefined }
    : undefined;
  await page.getByRole('button', { name: 'Save shift' }).click();
  // The Home heading remains visible while the inline form is saving, so it
  // cannot prove that the persisted shift is ready for the next workflow.
  await expect(page.getByRole('region', { name: 'Add shift' })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Add shift' })).toBeEnabled();
  return rates;
}
