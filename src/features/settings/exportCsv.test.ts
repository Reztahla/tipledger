import { describe, expect, it } from 'vitest';
import { exportCanonicalCsv, type CanonicalExportDataset } from './exportCsv';

const householdId = '00000000-0000-0000-0000-000000000100';

function dataset(overrides: Partial<CanonicalExportDataset> = {}): CanonicalExportDataset {
  return {
    householdId,
    shifts: [{
      id: '00000000-0000-0000-0000-000000000401',
      workDate: '2026-08-06',
      status: 'active',
      createdBy: '00000000-0000-0000-0000-000000000001',
      createdAt: '2026-08-06T22:00:00.000Z',
      durationMinutes: 290,
      dueBackCents: 15_144,
      cashCents: 2_000,
      deductionCents: 125,
      grossWageCents: 4_833,
      netRecordedEarningsCents: 21_852,
      segments: [{
        id: '00000000-0000-0000-0000-000000000402',
        startMinute: 1020,
        endMinute: 1310,
        durationMinutes: 290,
        role: 'normal',
        rateCentsPerHour: 1_000,
        createdAt: '2026-08-06T22:00:00.000Z',
      }],
    }],
    ledgerTransactions: [{
      id: '00000000-0000-0000-0000-000000000501',
      effectiveDate: '2026-08-07',
      kind: 'payout',
      signedAmountCents: -3_000,
      status: 'active',
      createdBy: '00000000-0000-0000-0000-000000000002',
      createdAt: '2026-08-07T20:00:00.000Z',
    }],
    ...overrides,
  };
}

describe('exportCanonicalCsv', () => {
  it('uses the canonical column order and creates separate shift, segment, and payout rows', () => {
    const csv = exportCanonicalCsv(dataset());

    expect(csv).toBe([
      'record_type,id,work_date,start_time,end_time,role,rate_cad,hours,due_back_cad,cash_cad,deduction_cad,gross_wage_cad,net_recorded_earnings_cad,ledger_amount_cad,status,created_by,created_at',
      'shift,00000000-0000-0000-0000-000000000401,2026-08-06,,,normal,,4:50,151.44,20.00,1.25,48.33,218.52,,active,00000000-0000-0000-0000-000000000001,2026-08-06T22:00:00.000Z',
      'segment,00000000-0000-0000-0000-000000000402,2026-08-06,17:00,21:50,normal,10.00,4:50,,,,,,,active,00000000-0000-0000-0000-000000000001,2026-08-06T22:00:00.000Z',
      'payout,00000000-0000-0000-0000-000000000501,2026-08-07,,,,,,,,,,,-30.00,active,00000000-0000-0000-0000-000000000002,2026-08-07T20:00:00.000Z',
      '',
    ].join('\r\n'));
  });

  it('orders records deterministically and formats integer cents without floating-point drift', () => {
    const csv = exportCanonicalCsv(dataset({
      shifts: [
        {
          ...dataset().shifts[0],
          id: '00000000-0000-0000-0000-000000000499',
          workDate: '2026-08-08',
          cashCents: 1,
          dueBackCents: 0,
          deductionCents: 0,
          grossWageCents: 1,
          netRecordedEarningsCents: 2,
          segments: [],
        },
        {
          ...dataset().shifts[0],
          id: '00000000-0000-0000-0000-000000000400',
          workDate: '2026-08-06',
          createdAt: '2026-08-06T20:00:00.000Z',
          segments: [],
        },
      ],
      ledgerTransactions: [
        {
          ...dataset().ledgerTransactions[0],
          id: '00000000-0000-0000-0000-000000000500',
          kind: 'opening',
          signedAmountCents: 1,
          effectiveDate: '2026-08-01',
        },
        {
          ...dataset().ledgerTransactions[0],
          id: '00000000-0000-0000-0000-000000000502',
          kind: 'adjustment',
          signedAmountCents: -1,
          effectiveDate: '2026-08-08',
        },
      ],
    }));

    const rows = csv.trimEnd().split('\r\n');
    expect(rows.slice(1).map((row) => row.split(',').slice(0, 3))).toEqual([
      ['opening', '00000000-0000-0000-0000-000000000500', '2026-08-01'],
      ['shift', '00000000-0000-0000-0000-000000000400', '2026-08-06'],
      ['shift', '00000000-0000-0000-0000-000000000499', '2026-08-08'],
      ['adjustment', '00000000-0000-0000-0000-000000000502', '2026-08-08'],
    ]);
    expect(rows[2]).toContain(',151.44,20.00,1.25,48.33,218.52,');
    expect(rows[3]).toContain(',0.00,0.01,0.00,0.01,0.02,');
    expect(rows[1]).toContain(',0.01,');
    expect(rows[4]).toContain(',-0.01,');
  });

  it('uses RFC 4180 escaping and neutralizes formula-looking user text in every textual cell', () => {
    const csv = exportCanonicalCsv(dataset({
      shifts: [{
        ...dataset().shifts[0],
        id: ' \t=HYPERLINK("https://bad.example", "id")\n🍁',
        workDate: '\r\n@date',
        status: ' \t- deleted',
        createdBy: '\u0001=actor',
        createdAt: '\n+created',
        segments: [{
          ...dataset().shifts[0].segments[0],
          id: '\t=segment',
          role: ' \t@role' as 'normal',
          createdAt: '\r=segment-created',
        }],
      }],
      ledgerTransactions: [{
        ...dataset().ledgerTransactions[0],
        id: '\n=ledger',
        effectiveDate: ' \t+effective',
        status: '\r@voided',
        createdBy: '\t=ledger-actor',
        createdAt: '\u0002-transaction-created',
      }],
    }));

    expect(csv).toContain('"\' \t=HYPERLINK(""https://bad.example"", ""id"")\n🍁"');
    expect(csv).toContain('"\'\r\n@date"');
    expect(csv).toContain("' \t- deleted");
    expect(csv).toContain("'\u0001=actor");
    expect(csv).toContain("'\n+created");
    expect(csv).toContain("'\t=segment");
    expect(csv).toContain("' \t@role");
    expect(csv).toContain("'\r=segment-created");
    expect(csv).toContain("'\n=ledger");
    expect(csv).toContain("' \t+effective");
    expect(csv).toContain("'\r@voided");
    expect(csv).toContain("'\t=ledger-actor");
    expect(csv).toContain("'\u0002-transaction-created");
    expect(csv).toContain('10.00');
    expect(csv).toContain('-30.00');
    expect(csv).not.toContain("'10.00");
    expect(csv).not.toContain("'-30.00");
    expect(csv.endsWith('\r\n')).toBe(true);
  });
});
