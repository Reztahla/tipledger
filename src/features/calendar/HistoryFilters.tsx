import type { Role } from '../../domain/types';
import type { ShiftPayoutState, ShiftProvenance, ShiftStatusState } from '../../db/shiftQueries';
import { PROVENANCE_LABELS } from './provenance';

export type HistoryFilterValue = {
  startDate: string;
  endDate: string;
  roles: Role[];
  payoutState: ShiftPayoutState;
  provenance: ShiftProvenance;
  status: ShiftStatusState;
};

type HistoryFiltersProps = {
  value: HistoryFilterValue;
  onChange: (value: HistoryFilterValue) => void;
};

function toggleRole(roles: Role[], role: Role): Role[] {
  return roles.includes(role) ? roles.filter((value) => value !== role) : [...roles, role];
}

export function HistoryFilters({ value, onChange }: HistoryFiltersProps) {
  return (
    <fieldset className="history-filters">
      <legend className="sr-only">History filters</legend>
      <div className="field-pair">
        <label className="field">
          <span className="field__label">Start date</span>
          <input
            onChange={(event) => onChange({ ...value, startDate: event.target.value })}
            type="date"
            value={value.startDate}
          />
        </label>
        <label className="field">
          <span className="field__label">End date</span>
          <input
            onChange={(event) => onChange({ ...value, endDate: event.target.value })}
            type="date"
            value={value.endDate}
          />
        </label>
      </div>
      <div className="chip-group">
        <span className="field__label">Role</span>
        <div className="chip-row">
          <label className="chip">
            <input
              checked={value.roles.includes('normal')}
              onChange={() => onChange({ ...value, roles: toggleRole(value.roles, 'normal') })}
              type="checkbox"
            />
            Normal
          </label>
          <label className="chip">
            <input
              checked={value.roles.includes('supervisor')}
              onChange={() => onChange({ ...value, roles: toggleRole(value.roles, 'supervisor') })}
              type="checkbox"
            />
            Supervisor
          </label>
        </div>
      </div>
      <label className="field">
        <span className="field__label">Due-back state</span>
        <select
          onChange={(event) => onChange({ ...value, payoutState: event.target.value as ShiftPayoutState })}
          value={value.payoutState}
        >
          <option value="all">All due-back states</option>
          <option value="outstanding">Outstanding due back</option>
          <option value="settled">Settled due back</option>
        </select>
      </label>
      <label className="field">
        <span className="field__label">Source state</span>
        <select
          onChange={(event) => onChange({ ...value, provenance: event.target.value as ShiftProvenance })}
          value={value.provenance}
        >
          <option value="all">All sources</option>
          <option value="imported">{PROVENANCE_LABELS.imported}</option>
          <option value="corrected">{PROVENANCE_LABELS.corrected}</option>
          <option value="manual">{PROVENANCE_LABELS.manual}</option>
        </select>
      </label>
      <label className="field">
        <span className="field__label">Shift status</span>
        <select
          onChange={(event) => onChange({ ...value, status: event.target.value as ShiftStatusState })}
          value={value.status}
        >
          <option value="active">Active shifts</option>
          <option value="deleted">Deleted shifts</option>
          <option value="all">All shifts</option>
        </select>
      </label>
    </fieldset>
  );
}
