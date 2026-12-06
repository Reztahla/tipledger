import { FormEvent, useState } from 'react';
import { createWageRate, type WageRate } from '../../db/settings';
import { formatMediumDate, formatMoney } from '../../ui/format';

type WageRatesProps = {
  householdId: string;
  rates: WageRate[];
  onCreated: () => Promise<unknown> | void;
};

function parseCadToCents(value: string): number | undefined {
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) {
    return undefined;
  }
  const dollars = Number(match[1]);
  const cents = Number((match[2] ?? '').padEnd(2, '0') || '0');
  const result = dollars * 100 + cents;
  return Number.isSafeInteger(result) && result > 0 ? result : undefined;
}

// A rate applies from its first day up to, but not including, its end date.
function effectivePeriod({ effectiveFrom, effectiveTo }: WageRate): string {
  const from = `From ${formatMediumDate(effectiveFrom)}`;
  return effectiveTo ? `${from} until ${formatMediumDate(effectiveTo)}` : from;
}

export function WageRates({ householdId, rates, onCreated }: WageRatesProps) {
  const [role, setRole] = useState<'normal' | 'supervisor'>('normal');
  const [rate, setRate] = useState('');
  const [effectiveFrom, setEffectiveFrom] = useState('');
  const [effectiveTo, setEffectiveTo] = useState('');
  const [message, setMessage] = useState<string>();
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const rateCentsPerHour = parseCadToCents(rate);
    if (!rateCentsPerHour || !effectiveFrom || (effectiveTo && effectiveTo <= effectiveFrom)) {
      setMessage('Enter a positive CAD rate and a valid future effective range.');
      return;
    }

    setSaving(true);
    setMessage(undefined);
    try {
      await createWageRate({
        householdId,
        role,
        rateCentsPerHour,
        effectiveFrom,
        effectiveTo: effectiveTo || null,
        idempotencyKey: crypto.randomUUID(),
      });
      setRate('');
      setEffectiveFrom('');
      setEffectiveTo('');
      await onCreated();
      setMessage('Wage rate saved.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Unable to save this wage rate.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="wage-rates-heading" className="settings-section wage-rates">
      <h2 id="wage-rates-heading">Wage rates</h2>
      <div aria-label="Wage rate schedule" className="table-scroll" role="region" tabIndex={0}>
        <table>
          <caption className="sr-only">Wage rate schedule</caption>
          <thead><tr><th scope="col">Role</th><th scope="col">Rate</th><th scope="col">Effective</th></tr></thead>
          <tbody>
            {rates.map((item) => (
              <tr key={item.id}>
                <td className="wage-rates__role">{item.role}</td>
                <td className="wage-rates__rate">{formatMoney(item.rateCentsPerHour)}/hr</td>
                <td>{effectivePeriod(item)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <form className="wage-rates__form" onSubmit={submit}>
        <h3>Add a rate</h3>
        <label className="field">
          <span className="field__label">Role</span>
          <select aria-label="Role" onChange={(event) => setRole(event.target.value as 'normal' | 'supervisor')} value={role}>
            <option value="normal">Normal</option>
            <option value="supervisor">Supervisor</option>
          </select>
        </label>
        <label className="field">
          <span className="field__label">Hourly rate</span>
          <input aria-label="Hourly rate" inputMode="decimal" onChange={(event) => setRate(event.target.value)} required value={rate} />
        </label>
        <label className="field">
          <span className="field__label">Effective from</span>
          <input aria-label="Effective from" onChange={(event) => setEffectiveFrom(event.target.value)} required type="date" value={effectiveFrom} />
        </label>
        <label className="field">
          <span className="field__label">Effective to</span>
          <input aria-label="Effective to" onChange={(event) => setEffectiveTo(event.target.value)} type="date" value={effectiveTo} />
        </label>
        {message ? <p role={message === 'Wage rate saved.' ? 'status' : 'alert'}>{message}</p> : null}
        <button className="button-primary" disabled={saving} type="submit">{saving ? 'Saving wage rate…' : 'Add wage rate'}</button>
      </form>
    </section>
  );
}
