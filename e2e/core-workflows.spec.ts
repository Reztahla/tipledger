import { expect, test } from '@playwright/test';
import { E2E_USERS, expectSegment, formatCalendarDate, saveShift, setFixedDate, signInWithLocalOtp } from './support/localAuth';

test('uses an invite-only OTP session for normal, supervisor, split, revision, payout, calendar, analytics, CSV, and realtime workflows', async ({ browser }, testInfo) => {
  test.skip(
    testInfo.project.name.endsWith('-mobile'),
    'The full financial journey mutates the shared local ledger once in desktop Chromium. Mobile projects cannot restart the opening-balance flow on the same database.',
  );
  const dates = {
    first: '2026-08-04',
    second: '2026-08-05',
    split: '2026-08-06',
    realtime: '2026-08-07',
  };
  const ownerContext = await browser.newContext();
  const owner = await ownerContext.newPage();
  await setFixedDate(owner);
  await signInWithLocalOtp(owner, E2E_USERS.owner);

  await saveShift(owner, { date: dates.first, start: '17:00', end: '21:50', dueBack: '12.50' });
  const supervisorShiftRates = await saveShift(owner, { date: dates.second, start: '18:00', end: '22:00', cash: '8.25', role: 'supervisor' }, { readRates: true });
  const splitShiftRates = await saveShift(owner, {
    date: dates.split,
    start: '16:00',
    end: '19:00',
    dueBack: '10.00',
    split: { start: '19:00', end: '21:00', role: 'supervisor' },
  }, { readRates: true });
  if (!supervisorShiftRates || !splitShiftRates?.second) {
    throw new Error('saveShift did not return the rates it was asked to read');
  }

  await owner.getByRole('link', { name: 'Calendar' }).click();
  await owner.getByRole('button', { name: new RegExp(`View shift on ${formatCalendarDate(dates.first)}`) }).click();
  await expect(owner.getByRole('heading', { name: 'Shift details' })).toBeVisible();
  await expect(owner.locator('.detail-list > div').filter({ hasText: 'Due back' }).getByText('$12.50', { exact: true })).toBeVisible();
  await owner.getByRole('button', { name: 'Edit shift' }).click();
  await owner.getByLabel('Due-back tips').fill('13.50');
  await owner.getByRole('button', { name: 'Save shift' }).click();
  await expect(owner.locator('.detail-list > div').filter({ hasText: 'Due back' }).getByText('$13.50', { exact: true })).toBeVisible();

  // The supervisor and split shifts keep the role chosen for each segment's
  // times, and each segment is paid the rate its role option showed.
  const details = owner.getByRole('region', { name: 'Shift details' });
  const segmentLines = details.locator('.segment-list li');
  await owner.getByRole('button', { name: 'Back to calendar' }).click();
  await owner.getByRole('button', { name: new RegExp(`View shift on ${formatCalendarDate(dates.second)}`) }).click();
  await expect(details.locator('.role-tag')).toHaveText('Supervisor');
  await expect(segmentLines).toHaveCount(1);
  await expectSegment(details, { times: '18:00–22:00', role: 'Supervisor', cents: supervisorShiftRates.first.supervisor });
  await owner.getByRole('button', { name: 'Back to calendar' }).click();
  await owner.getByRole('button', { name: new RegExp(`View shift on ${formatCalendarDate(dates.split)}`) }).click();
  await expect(details.locator('.role-tag')).toHaveText('Split');
  await expect(segmentLines).toHaveCount(2);
  await expectSegment(details, { times: '16:00–19:00', role: 'Normal', cents: splitShiftRates.first.normal });
  await expectSegment(details, { times: '19:00–21:00', role: 'Supervisor', cents: splitShiftRates.second.supervisor });

  await owner.getByRole('link', { name: 'Payouts' }).click();
  await owner.getByLabel('Date', { exact: true }).fill('2026-08-01');
  await owner.getByLabel('Opening balance', { exact: true }).fill('0.00');
  await owner.getByRole('button', { name: 'Save opening balance' }).click();
  await expect(owner.getByRole('heading', { name: 'Record payout', exact: true })).toBeVisible();
  await expect(owner.getByRole('region', { name: 'Ledger activity' }).getByText('Opening balance')).toBeVisible();
  await owner.getByLabel('Amount', { exact: true }).fill('30.00');
  await owner.getByRole('button', { name: 'Record payout', exact: true }).click();
  await expect(owner.getByRole('region', { name: 'Ledger activity' }).getByText('Payout received')).toBeVisible();
  await owner.getByLabel('Type', { exact: true }).selectOption('adjustment');
  await owner.getByLabel('Amount', { exact: true }).fill('25.00');
  await owner.getByLabel('Reason', { exact: true }).fill('E2E credit check');
  await owner.getByRole('button', { name: 'Record adjustment' }).click();
  await expect(owner.getByTestId('balance-card').getByText('Credit', { exact: true })).toBeVisible();

  await owner.getByRole('link', { name: 'Analytics' }).click();
  await owner.getByRole('button', { name: 'All time' }).click();
  await owner.getByRole('button', { name: /View August 2026 shifts/ }).click();
  const contributingShifts = owner.getByRole('region', { name: 'August 2026 contributing shifts' });
  await expect(contributingShifts).toBeVisible();
  await expect(contributingShifts.getByText(new RegExp(`^${dates.first}`))).toBeVisible();

  await owner.getByRole('link', { name: 'More' }).click();
  const download = owner.waitForEvent('download');
  await owner.getByRole('button', { name: 'Download CSV' }).click();
  const csv = await download;
  expect(csv.suggestedFilename()).toBe('tip-ledger-export.csv');
  // More shows other status lines while its sections load, so match this one by its text.
  await expect(owner.getByRole('status').filter({ hasText: 'CSV downloaded' })).toBeVisible();

  const editorContext = await browser.newContext();
  const editor = await editorContext.newPage();
  await setFixedDate(editor);
  await signInWithLocalOtp(editor, E2E_USERS.editor);
  await expect(editor.getByRole('region', { name: 'Recent shift' })).toBeVisible();

  await owner.getByRole('link', { name: 'Home' }).click();
  await saveShift(owner, { date: dates.realtime, start: '17:00', end: '20:00', dueBack: '4.00' });
  await expect(editor.getByRole('region', { name: 'Recent shift' }).getByText(formatCalendarDate(dates.realtime), { exact: true })).toBeVisible({ timeout: 15_000 });

  await editorContext.close();
  await ownerContext.close();
});
