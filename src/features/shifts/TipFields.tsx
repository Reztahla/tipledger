import { Glyph } from '../../ui/Icons';
import type { ShiftFormErrors } from './shiftFormSchema';

type TipFieldsProps = {
  values: {
    dueBack: string;
    cash: string;
    deduction: string;
    deductionReason: string;
    note: string;
  };
  errors: ShiftFormErrors;
  showDeduction: boolean;
  showNote: boolean;
  disabled?: boolean;
  onChange: (field: keyof TipFieldsProps['values'], value: string) => void;
  onRevealDeduction: () => void;
  onRevealNote: () => void;
};

function FieldError({ id, message }: { id: string; message?: string }) {
  return message ? <p className="field-error" id={id}>{message}</p> : null;
}

export function TipFields({
  values,
  errors,
  showDeduction,
  showNote,
  disabled = false,
  onChange,
  onRevealDeduction,
  onRevealNote,
}: TipFieldsProps) {
  return (
    <section aria-labelledby="tips-heading" className="form-group tip-fields">
      <h2 id="tips-heading">Tips and adjustments</h2>
      <div className="money-fields">
        <div className="money-fields__field">
          <label className="field">
            <span className="field__label">Due-back tips</span>
            <span className="money-input">
              <input
                aria-describedby={errors.dueBack ? 'due-back-error' : undefined}
                aria-invalid={Boolean(errors.dueBack)}
                disabled={disabled}
                inputMode="decimal"
                onChange={(event) => onChange('dueBack', event.target.value)}
                placeholder="0.00"
                type="text"
                value={values.dueBack}
              />
            </span>
          </label>
          <FieldError id="due-back-error" message={errors.dueBack} />
        </div>
        <div className="money-fields__field">
          <label className="field">
            <span className="field__label">Cash tips</span>
            <span className="money-input">
              <input
                aria-describedby={errors.cash ? 'cash-error' : undefined}
                aria-invalid={Boolean(errors.cash)}
                disabled={disabled}
                inputMode="decimal"
                onChange={(event) => onChange('cash', event.target.value)}
                placeholder="0.00"
                type="text"
                value={values.cash}
              />
            </span>
          </label>
          <FieldError id="cash-error" message={errors.cash} />
        </div>
      </div>

      {showDeduction ? (
        <div className="optional-fields">
          <label className="field">
            <span className="field__label">Deduction</span>
            <span className="money-input">
              <input
                aria-describedby={errors.deduction ? 'deduction-error' : undefined}
                aria-invalid={Boolean(errors.deduction)}
                disabled={disabled}
                inputMode="decimal"
                onChange={(event) => onChange('deduction', event.target.value)}
                placeholder="0.00"
                type="text"
                value={values.deduction}
              />
            </span>
          </label>
          <FieldError id="deduction-error" message={errors.deduction} />
          <label className="field">
            <span className="field__label">Deduction reason</span>
            <input
              aria-describedby={errors.deductionReason ? 'deduction-reason-error' : undefined}
              aria-invalid={Boolean(errors.deductionReason)}
              disabled={disabled}
              onChange={(event) => onChange('deductionReason', event.target.value)}
              type="text"
              value={values.deductionReason}
            />
          </label>
          <FieldError id="deduction-reason-error" message={errors.deductionReason} />
        </div>
      ) : null}

      {showNote ? (
        <label className="field note-field">
          <span className="field__label">Note</span>
          <textarea
            aria-describedby={errors.note ? 'note-error' : undefined}
            aria-invalid={Boolean(errors.note)}
            disabled={disabled}
            onChange={(event) => onChange('note', event.target.value)}
            value={values.note}
          />
        </label>
      ) : null}
      <FieldError id="note-error" message={errors.note} />

      {!showDeduction || !showNote ? (
        <div className="reveal-row">
          {showDeduction ? null : (
            <button className="quiet-button" disabled={disabled} onClick={onRevealDeduction} type="button">
              <Glyph name="plus" size={16} />
              Add deduction
            </button>
          )}
          {showNote ? null : (
            <button className="quiet-button" disabled={disabled} onClick={onRevealNote} type="button">
              <Glyph name="plus" size={16} />
              Add note
            </button>
          )}
        </div>
      ) : null}
    </section>
  );
}
