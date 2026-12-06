import { expect, test, type Locator } from '@playwright/test';
import {
  E2E_USERS,
  chooseWorkDate,
  expectSegment,
  formatCalendarDate,
  roleOption,
  saveShift,
  setFixedDate,
  shownRates,
  signInWithLocalOtp,
} from './support/localAuth';

// Checks that a table's box scrolls sideways and stays inside its card's
// content area, and the card inside the viewport, so a table too wide for its
// card can be scrolled to its last column instead of spilling. (A box that
// stopped scrolling would grow to fit its table, so both box checks matter.)
async function expectScrollsInsideItsCard(box: Locator): Promise<void> {
  await expect.poll(() => box.evaluate((element) => {
    const card = element.closest('.card, .settings-section')!;
    const cardStyle = getComputedStyle(card);
    const cardBounds = card.getBoundingClientRect();
    const cardContentRight = cardBounds.right - Number.parseFloat(cardStyle.paddingRight) - Number.parseFloat(cardStyle.borderRightWidth);
    return {
      scrollable: ['auto', 'scroll'].includes(getComputedStyle(element).overflowX),
      boxInCard: element.getBoundingClientRect().right <= cardContentRight + 1,
      cardInViewport: cardBounds.right <= window.innerWidth + 1,
    };
  })).toEqual({ scrollable: true, boxInCard: true, cardInViewport: true });
}

test('keeps each private route within the viewport at mobile and desktop widths', async ({ page }, testInfo) => {
  await setFixedDate(page);
  await signInWithLocalOtp(page, E2E_USERS.owner);
  await page.evaluate(() => {
    document.documentElement.style.setProperty('--safe-top', '47px');
    document.documentElement.style.setProperty('--safe-bottom', '22px');
  });

  const safeAreaPadding = await page.evaluate(() => ({
    shellTop: Number.parseFloat(getComputedStyle(document.querySelector('.app-shell')!).paddingTop),
    mainBottom: Number.parseFloat(getComputedStyle(document.querySelector('.app-shell main')!).paddingBottom),
    navBottom: Number.parseFloat(getComputedStyle(document.querySelector('.bottom-nav')!).paddingBottom),
  }));
  expect(safeAreaPadding.shellTop).toBeGreaterThanOrEqual(47);
  expect(safeAreaPadding.navBottom).toBeGreaterThanOrEqual(30);
  expect(safeAreaPadding.mainBottom).toBeGreaterThanOrEqual(118);

  for (const navigationLabel of ['Home', 'Calendar', 'Analytics', 'Payouts', 'More']) {
    await page.getByRole('link', { name: navigationLabel, exact: true }).click();
    await expect(page.getByRole('main')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }

  // WebKit rejects full-page screenshots whose device-pixel size exceeds 32767px.
  await page.screenshot({
    path: testInfo.outputPath(`${testInfo.project.name}-route-layout.png`),
    fullPage: testInfo.project.name !== 'webkit-mobile',
  });
});

test('keeps Analytics headings and primary periods inside the viewport at 200% text scale', async ({ page }) => {
  await setFixedDate(page);
  await signInWithLocalOtp(page, E2E_USERS.owner);
  await page.getByRole('link', { name: 'Analytics', exact: true }).click();
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '200%';
  });

  const targets = [
    page.getByRole('heading', { name: 'Analytics' }),
    page.getByRole('button', { name: 'This week' }),
    page.getByRole('button', { name: 'This month' }),
    page.getByRole('button', { name: 'This year' }),
    page.getByRole('button', { name: 'All time' }),
  ];
  for (const target of targets) {
    await expect(target).toBeVisible();
    const bounds = await target.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(await page.evaluate(() => window.innerWidth));
    expect(await target.evaluate((element) => (
      element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight
    ))).toBe(true);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('keeps calendar day controls at least 44px wide at a true 320px viewport', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.endsWith('-mobile'), 'The mobile device profiles have a fixed 390px CSS viewport; Chromium verifies the required 320px boundary.');
  await page.setViewportSize({ width: 320, height: 800 });
  expect(await page.evaluate(() => window.innerWidth)).toBe(320);
  await setFixedDate(page);
  await signInWithLocalOtp(page, E2E_USERS.owner);
  await saveShift(page, { date: '2026-08-08', start: '17:00', end: '18:00', dueBack: '16.50' });
  await page.getByRole('link', { name: 'Calendar', exact: true }).click();

  const day = page.getByRole('grid', { name: 'Calendar month grid' }).getByRole('button', { name: /August 8, 2026/ });
  await expect(day).toBeVisible();
  const bounds = await day.boundingBox();
  expect(bounds?.width).toBeGreaterThanOrEqual(44);
  const amount = day.locator('.month-day-amount');
  await expect(amount).toHaveText('$16.50');
  expect(await amount.evaluate((element) => (
    getComputedStyle(element).whiteSpace === 'nowrap' && element.scrollWidth <= element.clientWidth
  ))).toBe(true);
});

test('keeps all five navigation labels contained and identifies the active route at 320px', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.endsWith('-mobile'), 'The mobile device profiles have a fixed 390px CSS viewport; Chromium verifies the required 320px boundary.');
  await page.setViewportSize({ width: 320, height: 844 });
  await setFixedDate(page);
  await signInWithLocalOtp(page, E2E_USERS.owner);

  const navigation = page.getByRole('navigation', { name: 'Primary' });
  const links = navigation.getByRole('link');
  await expect(links).toHaveCount(5);

  for (const link of await links.all()) {
    expect(await link.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  }

  await page.getByRole('link', { name: 'Analytics', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Analytics', exact: true })).toHaveAttribute('aria-current', 'page');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('keeps More theme and wage-rate controls and the version inside a 320px viewport', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.endsWith('-mobile'), 'The mobile device profiles have a fixed 390px CSS viewport; Chromium verifies the required 320px boundary.');
  await page.setViewportSize({ width: 320, height: 844 });
  await setFixedDate(page);
  await signInWithLocalOtp(page, E2E_USERS.owner);
  await page.getByRole('link', { name: 'More', exact: true }).click();

  const viewportWidth = await page.evaluate(() => window.innerWidth);
  expect(viewportWidth).toBe(320);

  const contained = [
    page.getByRole('button', { name: /Brass/ }),
    page.getByRole('button', { name: /Silver service/ }),
    page.getByRole('button', { name: /Evening Violet/ }),
    page.getByText(/\/\?theme=brass$/),
    page.getByRole('button', { name: 'Copy link' }),
    page.getByLabel('Effective from'),
    page.getByLabel('Effective to', { exact: true }),
    page.getByRole('button', { name: 'Add wage rate' }),
    // A real build resolves its commit, so this is never the 'dev' fallback.
    page.getByText(/^Version [0-9a-f]{7,} · Built /),
  ];
  for (const target of contained) {
    await expect(target).toBeVisible();
    const bounds = await target.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewportWidth);
  }

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('fits the Wage rates table inside its card on a phone, with every word whole', async ({ page }, testInfo) => {
  const phone = testInfo.project.name.endsWith('-mobile');
  if (!phone) {
    await page.setViewportSize({ width: 390, height: 844 });
  }
  await setFixedDate(page);
  await signInWithLocalOtp(page, E2E_USERS.owner);
  await page.getByRole('link', { name: 'More', exact: true }).click();

  // The seeded Supervisor rate has the table's longest role.
  const schedule = page.getByRole('region', { name: 'Wage rate schedule' });
  await expect(schedule.getByRole('cell', { name: /^supervisor$/i })).toBeVisible();
  await expect(schedule.getByRole('cell', { name: /^From / }).first()).toBeVisible();

  // Lists each cell whose text breaks onto a new line anywhere but a space,
  // marked with "|". Digits are masked, so a failure never prints a rate.
  const splitWords = () => schedule.evaluate((box) => {
    const split: string[] = [];
    const range = document.createRange();
    for (const cell of box.querySelectorAll('th, td')) {
      const text = cell.textContent ?? '';
      const tops: number[] = [];
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        for (let index = 0; index < (node.textContent ?? '').length; index += 1) {
          range.setStart(node, index);
          range.setEnd(node, index + 1);
          tops.push(range.getBoundingClientRect().top);
        }
      }
      tops.forEach((top, index) => {
        if (index > 0 && top > tops[index - 1] + 1 && !/\s/.test(text[index - 1] + text[index])) {
          split.push(`${text.slice(0, index)}|${text.slice(index)}`.replaceAll(/\d/g, '#'));
        }
      });
    }
    return split;
  });

  await expect.poll(splitWords).toEqual([]);
  await expect.poll(() => schedule.evaluate((box) => box.scrollWidth <= box.clientWidth)).toBe(true);

  if (!phone) {
    // It still fits at the narrowest supported width, with no sideways scroll.
    await page.setViewportSize({ width: 320, height: 844 });
    expect(await page.evaluate(() => window.innerWidth)).toBe(320);
    await expect.poll(splitWords).toEqual([]);
    await expect.poll(() => schedule.evaluate((box) => box.scrollWidth <= box.clientWidth)).toBe(true);
  }
});

test('contains the work-date sheet and Advanced dates control at 320px', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name.endsWith('-mobile'), 'The mobile device profiles have a fixed 390px CSS viewport; Chromium verifies the required 320px boundary.');
  await page.setViewportSize({ width: 320, height: 844 });
  await setFixedDate(page);
  await signInWithLocalOtp(page, E2E_USERS.owner);

  await page.getByRole('button', { name: 'Add shift' }).click();
  await page.getByRole('button', { name: 'Open work date calendar' }).click();
  const dialog = page.getByRole('dialog', { name: 'Choose work date' });
  await expect(dialog).toBeVisible();
  const dialogBounds = await dialog.boundingBox();
  expect(dialogBounds).not.toBeNull();
  expect(dialogBounds!.x).toBeGreaterThanOrEqual(0);
  expect(dialogBounds!.x + dialogBounds!.width).toBeLessThanOrEqual(320);
  const day = dialog.getByRole('button', { name: /August 8, 2026/ });
  await expect(day).toBeVisible();
  const dayBounds = await day.boundingBox();
  expect(dayBounds?.height).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole('button', { name: 'Cancel date selection' }).click();

  await page.getByRole('link', { name: 'Analytics', exact: true }).click();
  const advanced = page.getByText('Advanced dates');
  await expect(advanced).toBeVisible();
  const summaryBounds = await advanced.boundingBox();
  expect(summaryBounds).not.toBeNull();
  expect(summaryBounds!.height).toBeGreaterThanOrEqual(44);
  expect(summaryBounds!.x).toBeGreaterThanOrEqual(0);
  expect(summaryBounds!.x + summaryBounds!.width).toBeLessThanOrEqual(320);
});

test('honours reduced motion while retaining labelled non-colour chart data', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await setFixedDate(page);
  await signInWithLocalOtp(page, E2E_USERS.owner);
  await saveShift(page, { date: '2026-08-08', start: '17:00', end: '18:00', dueBack: '1.00' });
  await page.getByRole('link', { name: 'Analytics', exact: true }).click();
  await page.getByRole('button', { name: 'All time' }).click();

  await expect(page.getByRole('heading', { name: 'Monthly earnings mix' })).toBeVisible();
  await expect(page.getByRole('table', { name: 'Monthly earnings data' })).toBeVisible();
  const transitionDuration = await page.getByRole('region', { name: 'Monthly earnings mix' }).evaluate((element) => getComputedStyle(element).transitionDuration);
  const transitionDurationMs = transitionDuration.endsWith('ms')
    ? Number.parseFloat(transitionDuration)
    : Number.parseFloat(transitionDuration) * 1_000;
  expect(transitionDurationMs).toBeLessThanOrEqual(0.01);
});

test('saves a tapped Supervisor role at the rate its option shows', async ({ page }, testInfo) => {
  // Each project saves on a date no other test uses.
  const workDates: Record<string, string> = {
    chromium: '2026-08-01',
    'chromium-mobile': '2026-08-02',
    'webkit-mobile': '2026-08-03',
  };
  const workDate = workDates[testInfo.project.name];
  if (!workDate) {
    throw new Error(`No work date for the ${testInfo.project.name} project`);
  }
  // History rows for that date, by the shift each row describes, so this
  // run's shift can be told apart from any an earlier run left behind.
  const dateRows = page.getByRole('button', { name: `View shift on ${formatCalendarDate(workDate)}`, exact: true });
  const rowIds = () => dateRows.evaluateAll((rows) => rows.map((row) => row.getAttribute('aria-describedby') ?? ''));
  await setFixedDate(page);
  await signInWithLocalOtp(page, E2E_USERS.owner);
  await page.getByRole('link', { name: 'Calendar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Shift history', exact: true })).toBeVisible();
  const earlierRows = await rowIds();
  await page.getByRole('link', { name: 'Home', exact: true }).click();
  await page.getByRole('button', { name: 'Add shift' }).click();
  await chooseWorkDate(page, workDate);

  // Tap the option the way a finger does on a phone, rather than setting the radio directly.
  const supervisor = await roleOption(page, /^Supervisor\b/);
  if (testInfo.project.name.endsWith('-mobile')) {
    await supervisor.tap();
  } else {
    await supervisor.click();
  }
  await expect(supervisor).toBeChecked();

  await page.getByLabel('Start time').fill('17:00');
  await page.getByLabel('End time').fill('23:30');
  await page.getByLabel('Due-back tips').fill('20.00');
  await expect(supervisor).toBeChecked();
  await expect(await roleOption(page, /^Normal\b/)).not.toBeChecked();

  const shown = await shownRates(page);
  expect(shown.supervisor !== shown.normal, 'expected the Supervisor and Normal options to show different rates').toBe(true);
  await page.getByRole('button', { name: 'Save shift' }).click();
  await expect(page.getByRole('region', { name: 'Add shift' })).toBeHidden();

  await page.getByRole('link', { name: 'Calendar', exact: true }).click();
  await expect(dateRows).toHaveCount(earlierRows.length + 1);
  const newRows = (await rowIds()).filter((id) => !earlierRows.includes(id));
  expect(newRows, 'expected the date to gain exactly one shift').toHaveLength(1);
  await page.locator(`button[aria-describedby="${newRows[0]}"]`).click();
  const details = page.getByRole('region', { name: 'Shift details' });
  await expect(details.locator('.role-tag')).toHaveText('Supervisor');
  await expectSegment(details, { role: 'Supervisor', cents: shown.supervisor });
});

test('fits the two- and three-column Analytics tables inside their cards', async ({ page }, testInfo) => {
  // The analytics tables once had a 26rem minimum width and one-line titles
  // and links, which pushed these tables past their cards on a phone. The
  // phone profiles are 390px wide; desktop Chromium checks the narrowest
  // supported width, 320px, where only the two-column table has to fit.
  const phone = testInfo.project.name.endsWith('-mobile');
  if (!phone) {
    await page.setViewportSize({ width: 320, height: 844 });
  }
  await setFixedDate(page);
  await signInWithLocalOtp(page, E2E_USERS.owner);
  await saveShift(page, { date: '2026-08-08', start: '17:00', end: '18:00', dueBack: '1.00' });
  await page.getByRole('link', { name: 'Analytics', exact: true }).click();
  await page.getByRole('button', { name: 'All time' }).click();
  await expect(page.getByRole('button', { name: 'All time' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('status').filter({ hasText: /^Loading/ })).toHaveCount(0, { timeout: 15_000 });

  if (!phone) {
    expect(await page.evaluate(() => window.innerWidth)).toBe(320);
  }

  const tables = phone ? ['Cumulative earnings data table', 'Hours by role data table'] : ['Cumulative earnings data table'];
  for (const name of tables) {
    const table = page.getByRole('region', { name });
    await expect(table).toBeVisible();
    await expect.poll(() => table.evaluate((element) => element.scrollWidth <= element.clientWidth), { message: name }).toBe(true);
  }

  // Wider tables keep one-line titles and links, and scroll inside their box
  // instead of stacking them.
  const wide = page.getByRole('table', { name: 'Monthly earnings data' });
  for (const cell of [wide.locator('thead th').first(), wide.locator('.table-action').first()]) {
    expect(await cell.evaluate((element) => getComputedStyle(element).whiteSpace)).toBe('nowrap');
  }

  // Every table on the page, fitting or not, scrolls inside its card. The
  // saved shift fills four; Payout status has a table only once the ledger
  // has started, which depends on the tests that ran before.
  const boxes = page.getByRole('region', { name: / data table$/ });
  expect(await boxes.count()).toBeGreaterThanOrEqual(4);
  for (const box of await boxes.all()) {
    await expectScrollsInsideItsCard(box);
  }
});
