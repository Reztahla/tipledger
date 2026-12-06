import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  clearReconciledDraftNotice,
  findPendingNewShift,
  forgetPendingShift,
  readPendingShift,
  readPendingShiftDraftRevision,
  readReconciledDraftNotice,
  rememberPendingShift,
  rememberReconciledDraftNotice,
  updatePendingShiftDraftRevision,
  type ReconciledDraftNotice,
} from '../../auth/pendingShiftStorage';
import { currentAuthGeneration, currentAuthSessionId, currentAuthUserId } from '../../auth/sessionGeneration';
import { readShiftEditReview, readShiftEditReviewOwner, storeShiftEditReview, updateShiftEditReviewDraftRevision, type ShiftConflictField, type ShiftEditBaseline, type ShiftEditReview } from '../../auth/shiftEditReviewStorage';
import { calculateShift } from '../../domain/calculateShift';
import { durationMinutes } from '../../domain/time';
import type { Role, ShiftTotals } from '../../domain/types';
import { applyEffectiveRates } from '../../domain/wageRates';
import { SHIFT_WRITE_CONTRACT_VERSION, SaveShiftError, lookupCompletedShiftSave, saveShift, type SavedShift, type SaveShiftCommand } from '../../db/shifts';
import { getShift } from '../../db/shiftQueries';
import { edmontonShiftDate } from '../analytics/range';
import {
  clearDraftWithStatus,
  createDraftKey,
  inspectDraft,
  recordAcceptedShiftVersion,
  saveDraftWithStatus,
  type DraftInspection,
  type DraftRevision,
  type ShiftDraft,
} from '../../offline/shiftDraft';
import { Glyph } from '../../ui/Icons';
import { formatMediumDate, formatMoney } from '../../ui/format';
import { describeLastShift } from './lastShift';
import { SegmentFields } from './SegmentFields';
import { ShiftDatePicker } from './ShiftDatePicker';
import { ShiftPreview } from './ShiftPreview';
import { TipFields } from './TipFields';
import { useLastShift } from './useLastShift';
import { useWageRates } from './useWageRates';
import {
  minutesToTimeInput,
  parseCadCents,
  shiftFormEditBlocker,
  timeInputToMinutes,
  validateShiftForm,
  type FormSegment,
  type ShiftFormEditBlocker,
  type ShiftFormValues,
} from './shiftFormSchema';

/** Starting values for a new shift from a planned shift in 7shifts. */
export type ShiftPrefill = {
  /** The planned shift; its entry keeps its own draft, apart from Add shift's. */
  plannedShiftId: string;
  workDate: string;
  start: string;
  end: string;
};

function businessMinute(clockMinute: number): number {
  return clockMinute < 360 ? clockMinute + 1440 : clockMinute;
}

function overlapsPlannedShift(command: SaveShiftCommand, prefill: ShiftPrefill): boolean {
  if (command.workDate !== prefill.workDate) return false;
  const start = timeInputToMinutes(prefill.start);
  const end = timeInputToMinutes(prefill.end);
  if (start === undefined || (end === undefined && prefill.end !== '')) return false;
  const plannedStart = businessMinute(start);
  const plannedEnd = plannedStart + (end === undefined ? 1 : durationMinutes(start, end));
  return command.segments.some(({ startMinute, endMinute }) => {
    const segmentStart = businessMinute(startMinute);
    return segmentStart < plannedEnd && plannedStart < segmentStart + durationMinutes(startMinute, endMinute);
  });
}

type ShiftFormProps = {
  authenticatedUserId?: string;
  householdId: string;
  initialShift?: SavedShift;
  prefill?: ShiftPrefill;
  onEditExisting?: (shiftId: string) => void | Promise<void>;
  onReloadShift?: (shiftId: string) => Promise<SavedShift>;
  onSaved: (shift: SavedShift) => void;
};

type PendingAttempt = {
  fingerprint: string;
  key: string;
};

type PreviewState = {
  totals?: ShiftTotals;
  error?: string;
  /** Why the wage can't be previewed yet; the other totals still show. */
  wageUnavailable?: string;
};

type DraftStatus = 'idle' | 'saving' | 'stored' | 'unavailable';

const DRAFT_DEBOUNCE_MS = 350;

const EDIT_FIELD_LABELS = {
  workDate: 'Date',
  segments: 'Segments',
  dueBack: 'Due-back tips',
  cash: 'Cash tips',
  deduction: 'Deduction',
  note: 'Note',
} satisfies Record<ShiftConflictField, string>;

type EditField = keyof typeof EDIT_FIELD_LABELS;
const EDIT_FIELDS = Object.keys(EDIT_FIELD_LABELS) as EditField[];

function fieldValue(values: ShiftFormValues, field: EditField) {
  switch (field) {
    case 'segments':
      return JSON.stringify(values.segments.map(({ start, end, role }) => [start, end, role]));
    case 'dueBack':
    case 'cash': {
      const parsed = parseCadCents(values[field]);
      return 'cents' in parsed ? parsed.cents : values[field];
    }
    case 'deduction': {
      const parsed = parseCadCents(values.deduction);
      const amount = 'cents' in parsed ? parsed.cents : values.deduction;
      return JSON.stringify([amount, amount === 0 ? '' : values.deductionReason.trim()]);
    }
    default:
      return values[field].trim();
  }
}

function isBlankOrZeroAmount(amount: string) {
  if (!amount.trim()) return true;
  const parsed = parseCadCents(amount);
  return 'cents' in parsed && parsed.cents === 0;
}

function hasUnfinishedDeductionReason(values: ShiftFormValues) {
  return Boolean(values.deductionReason.trim()) && isBlankOrZeroAmount(values.deduction);
}

function mergeShiftEdit(base: ShiftFormValues | undefined, local: ShiftFormValues, saved: ShiftFormValues, remaining: EditField[]) {
  const merged = { ...local };
  const conflicts = [...remaining];
  function mergeField<K extends EditField>(field: K) {
    if (remaining.includes(field)) return;
    const localValue = fieldValue(local, field);
    const savedValue = fieldValue(saved, field);
    if (localValue === savedValue) return;
    const baseValue = base && fieldValue(base, field);
    if (localValue === baseValue) {
      merged[field] = saved[field];
      if (field === 'deduction') merged.deductionReason = saved.deductionReason;
    } else if (savedValue !== baseValue) conflicts.push(field);
  }
  EDIT_FIELDS.forEach(mergeField);
  return { merged, conflicts };
}

function initialValues(initialShift?: ShiftEditBaseline | SaveShiftCommand, prefill?: ShiftPrefill, lastUsedRole?: Role): ShiftFormValues {
  if (!initialShift) {
    return {
      workDate: prefill?.workDate ?? edmontonShiftDate(),
      segments: [{ start: prefill?.start ?? '', end: prefill?.end ?? '', role: prefill ? (lastUsedRole ?? 'normal') : 'normal' }],
      dueBack: '',
      cash: '',
      deduction: '',
      deductionReason: '',
      note: '',
    };
  }

  return {
    workDate: initialShift.workDate,
    segments: initialShift.segments.slice(0, 2).map((segment) => ({
      start: minutesToTimeInput(segment.startMinute),
      end: minutesToTimeInput(segment.endMinute),
      role: segment.role,
    })),
    dueBack: initialShift.dueBackCents ? (initialShift.dueBackCents / 100).toFixed(2) : '',
    cash: initialShift.cashCents ? (initialShift.cashCents / 100).toFixed(2) : '',
    deduction: initialShift.deductionCents ? (initialShift.deductionCents / 100).toFixed(2) : '',
    deductionReason: initialShift.deductionReason ?? '',
    note: initialShift.note ?? '',
  };
}

function reviewLatestShift(rejectedVersion: number, base: ShiftEditBaseline | undefined, values: ShiftFormValues, latest: SavedShift, remaining: EditField[] = []): ShiftEditReview {
  if (latest.status !== 'active' || shiftFormEditBlocker(latest.segments) !== null) {
    return { rejectedVersion, baseline: latest, remaining, values };
  }
  const { merged, conflicts } = mergeShiftEdit(base ? initialValues(base) : undefined, values, initialValues(latest), remaining);
  return { rejectedVersion, baseline: latest, remaining: conflicts, values: merged };
}

function createIdempotencyKey(): string {
  return globalThis.crypto.randomUUID();
}

function toShiftDraft(values: ShiftFormValues): ShiftDraft {
  return {
    workDate: values.workDate,
    segments: values.segments.map((segment) => ({ ...segment })),
    dueBack: values.dueBack,
    cash: values.cash,
    deduction: values.deduction,
    deductionReason: values.deductionReason,
    note: values.note,
  };
}

function draftStatusMessage(status: DraftStatus): string | undefined {
  if (status === 'saving') {
    return 'Saving a local draft. Not yet saved to TipLedger.';
  }
  if (status === 'stored') {
    return 'Draft saved on this device. Not yet saved to TipLedger.';
  }
  if (status === 'unavailable') {
    return 'Not yet saved. This browser cannot keep a local draft.';
  }
  return undefined;
}

function editBlockerMessage(blocker: ShiftFormEditBlocker): string {
  switch (blocker) {
    case 'too-many-segments':
      return 'This shift has more than two segments and cannot be edited in this form.';
    case 'full-day-segment':
      return 'A 00:00–24:00 segment cannot be edited in this form.';
    default: {
      const unhandled: never = blocker;
      return unhandled;
    }
  }
}

export function ShiftForm(props: ShiftFormProps) {
  const formIdentity = [
    props.authenticatedUserId ?? 'no-authenticated-user',
    props.householdId,
    props.initialShift?.id ?? 'new-shift',
    props.initialShift || !props.prefill ? 'no-prefill' : `planned-${props.prefill.plannedShiftId}`,
  ].join(':');

  return <ShiftFormSession key={formIdentity} {...props} />;
}

function ShiftFormSession(props: ShiftFormProps) {
  const [editBlocker] = useState(() => props.initialShift ? shiftFormEditBlocker(props.initialShift.segments) : null);
  if (editBlocker !== null) {
    return (
      <section className="shift-form" role="alert">
        {editBlockerMessage(editBlocker)}
      </section>
    );
  }

  return <EditableShiftForm {...props} />;
}

function EditableShiftForm({ authenticatedUserId, householdId, initialShift, prefill, onEditExisting, onReloadShift, onSaved }: ShiftFormProps) {
  const isNewShift = !initialShift;
  const isFastEntry = isNewShift && !prefill;
  const { data: lastShiftData } = useLastShift(householdId, isNewShift);
  const lastShift = isFastEntry ? lastShiftData : undefined;
  const lastUsedRole: Role = lastShiftData?.segments[0]?.role ?? 'normal';
  const plannedShiftId = initialShift ? undefined : prefill?.plannedShiftId;
  const draftKey = useMemo(
    () => (authenticatedUserId
      ? createDraftKey({ authenticatedUserId, householdId, shiftId: initialShift?.id, plannedShiftId })
      : undefined),
    [authenticatedUserId, householdId, initialShift?.id, plannedShiftId],
  );
  function readRetry(key: string): { draftKey: string; command: SaveShiftCommand; draftRevision?: DraftRevision } | undefined {
    const command = readPendingShift(key, householdId, initialShift?.id);
    if (command) {
      return {
        draftKey: key,
        command,
        draftRevision: readPendingShiftDraftRevision(key, command),
      };
    }
    if (isFastEntry) return findPendingNewShift(householdId);
    if (prefill && !initialShift && authenticatedUserId) {
      const genericKey = createDraftKey({ authenticatedUserId, householdId });
      const generic = genericKey && readPendingShift(genericKey, householdId);
      if (genericKey && generic && overlapsPlannedShift(generic, prefill)) {
        return {
          draftKey: genericKey,
          command: generic,
          draftRevision: readPendingShiftDraftRevision(genericKey, generic),
        };
      }
    }
  }
  const [retryAttempt, setRetryAttempt] = useState(() => authenticatedUserId === currentAuthUserId() && draftKey
    ? readRetry(draftKey)
    : undefined);
  const retryCommand = retryAttempt?.command;
  const [restoredReview] = useState(() => {
    if (authenticatedUserId !== currentAuthUserId() || !draftKey || !initialShift) return;
    const stored = readShiftEditReview(draftKey, householdId, initialShift.id);
    if (!stored) return;
    const reviewedVersion = stored.baseline?.version ?? stored.rejectedVersion;
    const rebased = !retryCommand && initialShift.version > reviewedVersion
      ? { ...reviewLatestShift(reviewedVersion, stored.baseline, stored.values, initialShift, stored.remaining), draftRevision: stored.draftRevision, editedInSession: stored.editedInSession }
      : stored;
    return { stored, rebased };
  });
  // False once a newer draft from another tab replaced the restored review, so edits autosave again.
  const restoredReviewAuthoritativeRef = useRef(Boolean(restoredReview));
  // Set as soon as the user types or picks a value in the review, before a pending draft load can replace it.
  const reviewInteractedRef = useRef(false);
  // A stored draft made against a newer version than the cached shift that was opened.
  const [newerDraftBase, setNewerDraftBase] = useState<{ version: number; baseVersion: number; unresolvedConflict: boolean }>();
  const [review, setReview] = useState(restoredReview?.rebased);
  const [values, setValues] = useState<ShiftFormValues>(() => !retryCommand && review ? review.values : initialValues(retryCommand ?? initialShift, prefill, lastUsedRole));
  const [showDeduction, setShowDeduction] = useState(Boolean(values.deduction || values.deductionReason || review?.remaining.includes('deduction')));
  const [showNote, setShowNote] = useState(Boolean(values.note || review?.remaining.includes('note')));
  const [pending, setPending] = useState(false);
  const [requestError, setRequestError] = useState<string>();
  const [savedShift, setSavedShift] = useState<SavedShift>();
  const [draftDirty, setDraftDirty] = useState(false);
  const [draftStatus, setDraftStatus] = useState<DraftStatus>('idle');
  const formRef = useRef<HTMLFormElement>(null);
  const attemptRef = useRef<PendingAttempt | undefined>(undefined);
  const pendingRef = useRef(false);
  const mountedRef = useRef(true);
  const onSavedRef = useRef(onSaved);
  const draftDirtyRef = useRef(false);
  const draftLoadedRef = useRef(false);
  const draftGenerationRef = useRef(0);
  const authoritativeSaveRef = useRef(false);
  const submitAttemptedRef = useRef(false);
  const draftRevisionRef = useRef<DraftRevision | undefined>(undefined);
  const emptyDraftClearedAtRef = useRef<number | undefined>(undefined);
  const draftWriteRef = useRef<Promise<'saved' | 'unavailable'> | undefined>(undefined);
  const flushDraftRef = useRef<((submittedIdempotencyKey?: string, immediate?: boolean) => void) | undefined>(undefined);
  const pendingSubmitBindingRef = useRef<{ generation: number; idempotencyKey: string } | undefined>(undefined);
  const [legacyEditExpectedVersion, setLegacyEditExpectedVersion] = useState<number>();
  const confirmedMissLegacyRef = useRef<{ storageKey: string; command: SaveShiftCommand } | undefined>(undefined);
  const [reconciledNotice, setReconciledNotice] = useState<ReconciledDraftNotice>();
  const restoredAttemptRef = useRef(retryAttempt);
  const draftLoadRef = useRef<{ key: string; promise: Promise<DraftInspection> } | undefined>(undefined);
  const formAuthGenerationRef = useRef(currentAuthGeneration());
  const reviewOwnerIdRef = useRef(
    (restoredReview && draftKey ? readShiftEditReviewOwner(draftKey) : undefined) ?? createIdempotencyKey(),
  );
  const initialEditBaseRef = useRef(initialShift);
  const [initialEditVersion] = useState(initialShift?.version);
  const conflict = review?.baseline && review.baseline.version > review.rejectedVersion ? review.baseline : undefined;
  const failedRefreshVersion = conflict ? undefined : review?.rejectedVersion;
  const conflictingFields = review?.remaining ?? [];
  const editBaseVersion = initialShift ? Math.max(conflict?.version ?? initialEditVersion ?? 0, newerDraftBase?.version ?? 0) : undefined;
  // Stored with the draft so another tab reviews it again until every conflict is resolved.
  const draftHasUnresolvedConflict = conflict
    ? conflictingFields.length > 0
    : Boolean(newerDraftBase?.unresolvedConflict);
  // An unresolved draft keeps the older rejected version as its base, so a build that does not
  // read the unresolved flag still reviews it, and records the version under review beside it.
  const draftBaseVersion = draftHasUnresolvedConflict
    ? (conflict && review ? review.rejectedVersion : newerDraftBase?.baseVersion) ?? editBaseVersion
    : editBaseVersion;
  const initialShiftId = initialShift?.id;

  useLayoutEffect(() => {
    mountedRef.current = true;
    function visibilityChanged() {
      if (document.visibilityState === 'hidden') flushDraftRef.current?.(undefined, true);
    }
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      mountedRef.current = false;
      document.removeEventListener('visibilitychange', visibilityChanged);
      flushDraftRef.current?.(undefined, true);
    };
  }, []);

  useLayoutEffect(() => {
    onSavedRef.current = onSaved;
  }, [onSaved]);

  useLayoutEffect(() => {
    if (draftKey && restoredReview && restoredReview.rebased !== restoredReview.stored) {
      reviewOwnerIdRef.current = createIdempotencyKey();
      storeShiftEditReview(draftKey, formAuthGenerationRef.current, restoredReview.rebased, reviewOwnerIdRef.current);
    }
  }, [draftKey, restoredReview]);

  useEffect(() => {
    let active = true;
    draftDirtyRef.current = false;
    draftLoadedRef.current = false;
    authoritativeSaveRef.current = false;
    submitAttemptedRef.current = false;
    draftRevisionRef.current = undefined;
    emptyDraftClearedAtRef.current = undefined;
    pendingSubmitBindingRef.current = undefined;
    draftGenerationRef.current += 1;

    const key = restoredAttemptRef.current?.draftKey ?? draftKey;
    if (!key) {
      return () => {
        active = false;
      };
    }

    const promise = inspectDraft(key);
    draftLoadRef.current = { key, promise };
    void promise.then((inspected) => {
      if (key === draftKey && draftRevisionRef.current === undefined) {
        if (inspected.status === 'missing') {
          emptyDraftClearedAtRef.current = inspected.clearedAt;
        } else if (inspected.status === 'unavailable') {
          // Fail closed: never allow a create-if-absent write without observing
          // the key's clear-generation tombstone after an inspection error.
          emptyDraftClearedAtRef.current = -1;
        }
      }
      if (!active || currentAuthGeneration() !== formAuthGenerationRef.current || authoritativeSaveRef.current || pendingRef.current || submitAttemptedRef.current) return;
      if (inspected.status !== 'found') {
        if (active && !draftDirtyRef.current) {
          setDraftStatus(inspected.status === 'unavailable' ? 'unavailable' : 'idle');
        }
        return;
      }
      const loaded = inspected.draft;

      // A newer version of this shift was already saved from this browser.
      // An unresolved draft is kept: its unreviewed values are reviewed against the opened version below.
      const draftVersion = loaded.reviewedVersion ?? loaded.baseVersion;
      if (draftVersion !== undefined && loaded.acceptedVersion !== undefined && draftVersion < loaded.acceptedVersion && !loaded.unresolvedConflict) {
        const authGeneration = formAuthGenerationRef.current;
        const previousWrite = draftWriteRef.current;
        const clear = (async (): Promise<'saved' | 'unavailable'> => {
          if (previousWrite) await previousWrite;
          return clearDraftWithStatus(key, {
            expectedRevision: loaded.revision,
            rejectUnresolved: true,
            onClearedAt: (clearedAt) => {
              if (key === draftKey && draftRevisionRef.current === undefined) {
                emptyDraftClearedAtRef.current = clearedAt;
              }
            },
            shouldProceed: () => currentAuthGeneration() === authGeneration,
          });
        })();
        draftWriteRef.current = clear;
        void clear.then(() => {
          if (draftWriteRef.current === clear) draftWriteRef.current = undefined;
        });
        if (!draftDirtyRef.current) {
          setDraftStatus('idle');
        }
        return;
      }

      // A draft another tab wrote after this review was stored replaces the review, unless the user already worked in it.
      const newerThanReview = restoredReview?.stored.draftRevision !== undefined && !restoredReview.stored.editedInSession && !reviewInteractedRef.current && loaded.revision > restoredReview.stored.draftRevision;
      if (restoredReview && (!newerThanReview || restoredAttemptRef.current || key !== draftKey)) return;

      if (draftDirtyRef.current) {
        return;
      }

      const restored = restoredAttemptRef.current;
      if (restored) {
        // Retry cleanup is bound strictly to the exact revision recorded for
        // the originating attempt, never adopted by value equality.
        if (key === draftKey && restored.draftRevision !== undefined && loaded.revision === restored.draftRevision) {
          draftRevisionRef.current = loaded.revision;
        }
        return;
      }

      if (key === draftKey) {
        draftRevisionRef.current = loaded.revision;
        const notice = !initialEditBaseRef.current ? readReconciledDraftNotice(key, loaded.revision) : undefined;
        setReconciledNotice(notice);
      }

      const showReview = (next?: ShiftEditReview) => {
        if (next) reviewOwnerIdRef.current = createIdempotencyKey();
        if (authenticatedUserId === currentAuthUserId()) storeShiftEditReview(key, formAuthGenerationRef.current, next, reviewOwnerIdRef.current);
        restoredReviewAuthoritativeRef.current = false;
        setReview(next);
      };
      const showDraft = (draft: ShiftFormValues, remaining: EditField[] = []) => {
        draftLoadedRef.current = true;
        setValues(draft);
        setShowDeduction(Boolean(draft.deduction || draft.deductionReason || remaining.includes('deduction')));
        setShowNote(Boolean(draft.note || remaining.includes('note')));
        setDraftStatus('stored');
      };

      // Saving a draft as-is passes the version check, so one that was made
      // against an older version, has no known version, or was left with
      // unresolved conflicts must be reviewed against the opened version first.
      const opened = initialEditBaseRef.current;
      // The opened shift is an older cached copy whenever the draft's reviewed/base version or
      // the browser's accepted shift version is newer than `opened.version`: preserve the draft
      // without equality-based deletion and defer comparison until the shift is refreshed.
      const comparisonFloor = Math.max(
        draftVersion ?? -1,
        loaded.baseVersion ?? -1,
        loaded.acceptedVersion ?? -1,
      );
      if (!restored && key === draftKey && opened && comparisonFloor > opened.version) {
        setNewerDraftBase({
          version: comparisonFloor,
          baseVersion: loaded.baseVersion ?? Math.max(0, opened.version - 1),
          unresolvedConflict: Boolean(loaded.unresolvedConflict) || loaded.baseVersion === undefined || (loaded.acceptedVersion !== undefined && (draftVersion ?? -1) < loaded.acceptedVersion),
        });
        if (newerThanReview) showReview(undefined);
        showDraft(loaded.draft);
        return;
      }
      if (!restored && key === draftKey && opened && (loaded.baseVersion === undefined || loaded.baseVersion < opened.version || loaded.unresolvedConflict)) {
        const saved = initialValues(opened);
        // A reason typed before its amount is not part of what gets saved, but is still the user's work.
        const unfinishedReason = hasUnfinishedDeductionReason(loaded.draft) && isBlankOrZeroAmount(saved.deduction);
        const comparable = unfinishedReason ? { ...loaded.draft, deduction: saved.deduction, deductionReason: saved.deductionReason } : loaded.draft;
        if (EDIT_FIELDS.every((field) => fieldValue(comparable, field) === fieldValue(saved, field))) {
          if (newerThanReview) showReview(undefined);
          if (unfinishedReason) {
            showDraft(loaded.draft);
            return;
          }
          const authGeneration = formAuthGenerationRef.current;
          draftRevisionRef.current = undefined;
          const previousWrite = draftWriteRef.current;
          const clear = (async (): Promise<'saved' | 'unavailable'> => {
            if (previousWrite) await previousWrite;
            return clearDraftWithStatus(key, {
              expectedRevision: loaded.revision,
              maxAcceptedVersion: opened.version,
              rejectUnresolved: !loaded.unresolvedConflict,
              onClearedAt: (clearedAt) => {
                if (key === draftKey && draftRevisionRef.current === undefined) {
                  emptyDraftClearedAtRef.current = clearedAt;
                }
              },
              shouldProceed: () => currentAuthGeneration() === authGeneration,
            });
          })();
          draftWriteRef.current = clear;
          void clear.then(() => {
            if (draftWriteRef.current === clear) draftWriteRef.current = undefined;
          });
          if (newerThanReview) setValues(saved);
          setDraftStatus('idle');
          return;
        }
        const rejectedVersion = loaded.baseVersion !== undefined && loaded.baseVersion < opened.version ? loaded.baseVersion : Math.max(0, opened.version - 1);
        const reviewed = reviewLatestShift(rejectedVersion, undefined, comparable, opened);
        const next = {
          ...reviewed,
          values: unfinishedReason ? { ...reviewed.values, deduction: loaded.draft.deduction, deductionReason: loaded.draft.deductionReason } : reviewed.values,
          draftRevision: loaded.revision,
        };
        showReview(next);
        showDraft(next.values, next.remaining);
        return;
      }

      if (newerThanReview) showReview(undefined);
      showDraft(loaded.draft);
    });

    return () => {
      active = false;
    };
  }, [authenticatedUserId, draftKey, restoredReview]);

  useEffect(() => {
    if (initialShift || !prefill || !lastShiftData || restoredAttemptRef.current || draftDirtyRef.current || draftLoadedRef.current) {
      return;
    }
    const role = lastShiftData.segments[0]?.role ?? 'normal';
    setValues((current) => {
      if (current.segments.length !== 1 || current.segments[0].role === role) {
        return current;
      }
      return {
        ...current,
        segments: [{ ...current.segments[0], role }],
      };
    });
  }, [initialShift, prefill, lastShiftData]);

  useEffect(() => {
    if (initialShift || !prefill) {
      return;
    }
    const dueBackInput = formRef.current?.querySelector<HTMLInputElement>('.tip-fields input[inputmode="decimal"]');
    dueBackInput?.focus({ preventScroll: true });
  }, [initialShift, prefill]);

  useLayoutEffect(() => {
    if (!draftKey || !draftDirty || authoritativeSaveRef.current) {
      return;
    }

    const generation = draftGenerationRef.current;
    const authGeneration = formAuthGenerationRef.current;
    function flush(submittedIdempotencyKey?: string, immediate = false) {
      window.clearTimeout(timeout);
      flushDraftRef.current = undefined;
      if (!draftKey || generation !== draftGenerationRef.current || authoritativeSaveRef.current || currentAuthGeneration() !== authGeneration) {
        return;
      }

      const previousWrite = draftWriteRef.current;
      const write = (async (): Promise<'saved' | 'unavailable'> => {
        if (previousWrite) {
          await previousWrite;
        }
        if (!immediate && draftLoadRef.current?.key === draftKey && draftRevisionRef.current === undefined && emptyDraftClearedAtRef.current === undefined) {
          const inspected = await draftLoadRef.current.promise;
          if (draftRevisionRef.current === undefined) {
            if (inspected.status === 'missing') {
              emptyDraftClearedAtRef.current = inspected.clearedAt;
            } else if (inspected.status === 'unavailable') {
              emptyDraftClearedAtRef.current = -1;
            }
          }
        }
        if (!draftKey || generation !== draftGenerationRef.current || authoritativeSaveRef.current || currentAuthGeneration() !== authGeneration) {
          return 'unavailable';
        }
        return saveDraftWithStatus(draftKey, toShiftDraft(values), {
          baseVersion: draftBaseVersion,
          unresolvedConflict: draftHasUnresolvedConflict,
          reviewedVersion: draftHasUnresolvedConflict ? editBaseVersion : undefined,
          // Every draft key (new, planned, and edit) enforces atomic CAS: replace
          // only the exact revision owned by this form, or create-if-absent (`null`)
          // matching the observed clear-generation tombstone (defaulting to 0 for a
          // never-cleared key and -1 if initial inspection failed), so a stale tab
          // can never overwrite or resurrect another tab's draft.
          expectedRevision: draftRevisionRef.current ?? null,
          expectedClearedAt: draftRevisionRef.current === undefined ? (emptyDraftClearedAtRef.current ?? 0) : undefined,
          onSavedRevision: (revision) => {
            draftRevisionRef.current = revision;
            emptyDraftClearedAtRef.current = undefined;
            if (initialShiftId) {
              updateShiftEditReviewDraftRevision(draftKey, authGeneration, householdId, initialShiftId, revision, reviewOwnerIdRef.current);
            }
            const boundKey = submittedIdempotencyKey
              ?? (pendingSubmitBindingRef.current?.generation === generation ? pendingSubmitBindingRef.current.idempotencyKey : undefined);
            if (boundKey && currentAuthGeneration() === authGeneration) {
              updatePendingShiftDraftRevision(draftKey, boundKey, revision);
            }
          },
          shouldProceed: () => currentAuthGeneration() === authGeneration,
        });
      })();
      draftWriteRef.current = write;
      void write.then((status) => {
        if (draftWriteRef.current === write) {
          draftWriteRef.current = undefined;
        }
        if (mountedRef.current && generation === draftGenerationRef.current && !authoritativeSaveRef.current && currentAuthGeneration() === authGeneration) {
          setDraftStatus(status === 'saved' ? 'stored' : 'unavailable');
        }
      });
    }
    const timeout = window.setTimeout(flush, DRAFT_DEBOUNCE_MS);
    flushDraftRef.current = flush;

    return () => {
      window.clearTimeout(timeout);
      if (flushDraftRef.current === flush) flushDraftRef.current = undefined;
    };
  }, [draftBaseVersion, draftDirty, draftHasUnresolvedConflict, draftKey, editBaseVersion, householdId, initialShiftId, values]);

  const validation = useMemo(() => validateShiftForm(values), [values]);
  const { data: wageRates, isPending: wageRatesPending, fetchStatus: wageRatesFetchStatus } = useWageRates(householdId);
  const isBlankNewShift = isFastEntry
    && values.segments.length === 1
    && values.segments[0].start === ''
    && values.segments[0].end === '';
  const preview = useMemo<PreviewState>(() => {
    if (!validation.value) {
      return {};
    }
    const { segments, workDate, dueBackCents, cashCents, deductionCents } = validation.value;
    const rated = wageRatesPending ? undefined : applyEffectiveRates(segments, wageRates ?? [], workDate);

    try {
      // Without a rate in effect the preview still runs, at a zero rate, so the
      // hours, tips and overflow check keep working offline or while rates load.
      // Only the wage is shown as unavailable.
      const totals = calculateShift({
        segments: rated ?? segments.map((segment) => ({ ...segment, rateCentsPerHour: 0 })),
        dueBackCents,
        cashCents,
        deductionCents,
      });
      if (rated) {
        return { totals };
      }
      if (!wageRatesPending) {
        return { totals, wageUnavailable: 'Wage rate unavailable for this date' };
      }
      return { totals, wageUnavailable: wageRatesFetchStatus === 'paused' ? 'Shows once you’re back online' : 'Loading wage rates…' };
    } catch {
      return { error: 'These shift amounts are too large to calculate safely.' };
    }
  }, [validation.value, wageRates, wageRatesPending, wageRatesFetchStatus]);

  const isLocked = pending || Boolean(savedShift) || Boolean(retryCommand);
  const conflictBlocksSave = failedRefreshVersion !== undefined
    || (conflict && (conflict.status !== 'active' || shiftFormEditBlocker(conflict.segments) !== null));
  const saveDisabled = pending || Boolean(savedShift) || (!retryCommand && (Boolean(reconciledNotice) || conflictBlocksSave || conflictingFields.length > 0 || !validation.value || Boolean(preview.error)));

  function markDraftEdited() {
    draftDirtyRef.current = true;
    authoritativeSaveRef.current = false;
    draftGenerationRef.current += 1;
    attemptRef.current = undefined;
    setRequestError(undefined);
    if (reconciledNotice && draftKey) {
      clearReconciledDraftNotice(draftKey);
      setReconciledNotice(undefined);
    }
    const canWriteDraft = Boolean(draftKey) && !restoredReviewAuthoritativeRef.current;
    setDraftDirty(canWriteDraft);
    if (canWriteDraft) {
      setDraftStatus('saving');
    }
  }

  function edit(mutator: (current: ShiftFormValues) => ShiftFormValues) {
    if (isLocked) return;
    const next = mutator(values);
    markDraftEdited();
    setValues(next);
    if (review) {
      reviewInteractedRef.current = true;
      updateReview({ ...review, values: next, editedInSession: true });
    }
  }

  function updateReview(update: ShiftEditReview) {
    const next = { ...update, draftRevision: draftRevisionRef.current ?? update.draftRevision ?? review?.draftRevision };
    reviewOwnerIdRef.current = createIdempotencyKey();
    if (draftKey && initialShift && authenticatedUserId === currentAuthUserId()) {
      storeShiftEditReview(draftKey, formAuthGenerationRef.current, next, reviewOwnerIdRef.current);
    }
    setReview(next);
  }

  function resolveConflict(field: EditField, useSaved: boolean) {
    if (isLocked || !review || !conflict) return;
    let next = values;
    if (useSaved) {
      const saved = initialValues(conflict);
      next = field === 'deduction'
        ? { ...values, deduction: saved.deduction, deductionReason: saved.deductionReason }
        : { ...values, [field]: saved[field] };
      markDraftEdited();
      setValues(next);
    }
    reviewInteractedRef.current = true;
    const nextRemaining = review.remaining.filter((key) => key !== field);
    if (!useSaved && nextRemaining.length === 0 && !restoredReviewAuthoritativeRef.current) {
      markDraftEdited();
    }
    updateReview({ ...review, values: next, remaining: nextRemaining, editedInSession: true });
  }

  // Copies the last shift's times and roles; the work date and tip fields keep what is entered.
  function copyLastShift() {
    if (!lastShift) {
      return;
    }
    edit((current) => ({ ...current, segments: lastShift.segments.map((segment) => ({ ...segment })) }));
  }

  function changeSegment(index: 0 | 1, segment: FormSegment) {
    edit((current) => ({
      ...current,
      segments: current.segments.map((existing, existingIndex) => (
        existingIndex === index ? segment : existing
      )),
    }));
  }

  function splitFirstSegment(segments: [FormSegment, FormSegment]) {
    edit((current) => ({
      ...current,
      segments,
    }));
  }

  async function reloadConflictingShift(shiftId: string, rejectedVersion: number, isCurrent: () => boolean, submittedValues: ShiftFormValues = values) {
    const previous = review?.baseline ?? initialEditBaseRef.current;
    // A draft made against a newer version than the cached shift was never an edit of that shift,
    // so without a reviewed baseline every field that differs from the latest version is a conflict.
    const base = previous?.version === rejectedVersion && (review?.baseline || !newerDraftBase) ? previous : undefined;
    // A refresh keeps the mark that the user worked in this review, so a draft from another tab cannot replace it on reopen.
    const editedInSession = review?.editedInSession;
    const failedReview = { rejectedVersion, baseline: base, remaining: [], values: submittedValues, editedInSession };
    try {
      const latest = await (onReloadShift ?? getShift)(shiftId);
      if (!isCurrent()) return;
      if (latest.id !== shiftId || latest.householdId !== householdId || latest.version <= rejectedVersion) {
        updateReview(failedReview);
        setValues(submittedValues);
        return;
      }
      const next = { ...reviewLatestShift(rejectedVersion, base, submittedValues, latest), editedInSession };
      updateReview(next);
      if (next.values.deductionReason !== submittedValues.deductionReason || EDIT_FIELDS.some((field) => next.values[field] !== submittedValues[field])) {
        markDraftEdited();
      }
      // Commit displayed values alongside the review baseline and conflict list so no late draft load can diverge from what the next save submits.
      setValues(next.values);
      if (next.values.deduction || next.values.deductionReason || next.remaining.includes('deduction')) setShowDeduction(true);
      if (next.values.note || next.remaining.includes('note')) setShowNote(true);
    } catch {
      if (isCurrent()) {
        updateReview(failedReview);
        setValues(submittedValues);
      }
    }
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pendingRef.current || savedShift || currentAuthGeneration() !== formAuthGenerationRef.current) {
      return;
    }
    const canPersist = authenticatedUserId === currentAuthUserId() && currentAuthSessionId();
    const stored = canPersist && draftKey ? readRetry(draftKey) : undefined;
    if (!retryAttempt && stored && stored.command.idempotencyKey !== confirmedMissLegacyRef.current?.command.idempotencyKey) {
      const restored = initialValues(stored.command);
      restoredAttemptRef.current = stored;
      draftGenerationRef.current += 1;
      draftRevisionRef.current = undefined;
      setDraftDirty(false);
      setValues(restored);
      setShowDeduction(Boolean(restored.deduction));
      setShowNote(Boolean(restored.note));
      setRetryAttempt(stored);
      return;
    }
    const submittedDraftKey = retryAttempt?.draftKey ?? draftKey;
    const storageKey = canPersist ? submittedDraftKey : undefined;
    const retry = retryCommand;
    if (!retry && (conflictBlocksSave || conflictingFields.length > 0 || !validation.value || preview.error)) {
      attemptRef.current = undefined;
      return;
    }

    const command = validation.value && {
      householdId,
      ...(initialShift ? { shiftId: initialShift.id } : {}),
      workDate: validation.value.workDate,
      expectedVersion: conflict?.version ?? legacyEditExpectedVersion ?? initialEditBaseRef.current?.version ?? 0,
      clientContractVersion: SHIFT_WRITE_CONTRACT_VERSION,
      segments: validation.value.segments,
      dueBackCents: validation.value.dueBackCents,
      cashCents: validation.value.cashCents,
      deductionCents: validation.value.deductionCents,
      deductionReason: validation.value.deductionReason,
      note: validation.value.note,
    };
    let commandToSave = retry;
    if (!commandToSave) {
      if (!command) return;
      const fingerprint = JSON.stringify(command);
      const key = attemptRef.current?.fingerprint === fingerprint
        ? attemptRef.current.key
        : createIdempotencyKey();
      attemptRef.current = { fingerprint, key };
      commandToSave = { ...command, idempotencyKey: key };
    }
    const startAuthGeneration = currentAuthGeneration();
    const submittedReviewOwnerId = reviewOwnerIdRef.current;
    const isSameAuthSession = () => currentAuthGeneration() === startAuthGeneration;
    const submittedValues = values;
    const isCurrentSubmission = () => mountedRef.current && isSameAuthSession();
    const resolveRetryRevision = () => (submittedDraftKey
      ? readPendingShiftDraftRevision(submittedDraftKey, commandToSave) ?? retryAttempt?.draftRevision
      : undefined);
    pendingSubmitBindingRef.current = { generation: draftGenerationRef.current, idempotencyKey: commandToSave.idempotencyKey };
    flushDraftRef.current?.(commandToSave.idempotencyKey);
    const attemptRevision = retry
      ? resolveRetryRevision()
      : (submittedDraftKey === draftKey ? draftRevisionRef.current ?? review?.draftRevision : undefined);
    if (storageKey) {
      const priorLegacy = confirmedMissLegacyRef.current;
      const replaceEntry = priorLegacy && priorLegacy.storageKey !== storageKey && priorLegacy.command.idempotencyKey !== commandToSave.idempotencyKey
        ? { key: priorLegacy.storageKey, idempotencyKey: priorLegacy.command.idempotencyKey }
        : undefined;
      const storedPending = rememberPendingShift(storageKey, commandToSave, attemptRevision, replaceEntry);
      if (replaceEntry) {
        if (!storedPending) {
          attemptRef.current = undefined;
          setRequestError('Unable to update local recovery storage before saving. Free browser storage or save from Add shift and try again.');
          return;
        }
        confirmedMissLegacyRef.current = undefined;
      }
    }
    submitAttemptedRef.current = true;
    pendingRef.current = true;
    setPending(true);
    setRequestError(undefined);

    const isLegacyRetry = Boolean(retry && commandToSave.clientContractVersion !== SHIFT_WRITE_CONTRACT_VERSION);

    try {
      let saved: SavedShift;
      if (isLegacyRetry) {
        // Reconcile a pending save queued by an older build read-only.
        // The server returns a committed SavedShift on hit, raises 55000 before
        // cutoff/drain (preserving retry state), and returns null ONLY once
        // cutoff (min_client_contract_version >= 2) has drained and blocked
        // further old writes.
        const reconciled = await lookupCompletedShiftSave(commandToSave);
        if (!reconciled) {
          if (!isCurrentSubmission()) {
            return;
          }
          attemptRef.current = undefined;
          // Persist the recovered values durably in IndexedDB before forgetting
          // the legacy pending command so closing before saving cannot lose the
          // only durable copy. If IndexedDB cannot accept it (unavailable or
          // competing draft), keep the sessionStorage backup until a fresh v2
          // save replaces it.
          if (draftKey && draftRevisionRef.current === undefined) {
            if (draftLoadRef.current?.key === draftKey && emptyDraftClearedAtRef.current === undefined) {
              const inspected = await draftLoadRef.current.promise;
              if (draftRevisionRef.current === undefined) {
                if (inspected.status === 'missing') {
                  emptyDraftClearedAtRef.current = inspected.clearedAt;
                } else if (inspected.status === 'unavailable') {
                  emptyDraftClearedAtRef.current = -1;
                }
              }
            }
            if (!isCurrentSubmission()) {
              return;
            }
            const persistedStatus = await saveDraftWithStatus(draftKey, toShiftDraft(submittedValues), {
              baseVersion: commandToSave.shiftId ? commandToSave.expectedVersion : undefined,
              expectedRevision: null,
              expectedClearedAt: emptyDraftClearedAtRef.current ?? 0,
              onSavedRevision: (revision) => {
                draftRevisionRef.current = revision;
                emptyDraftClearedAtRef.current = undefined;
              },
              shouldProceed: isSameAuthSession,
            });
            if (persistedStatus === 'saved' && isCurrentSubmission()) {
              setDraftStatus('stored');
            }
          }
          if (!isCurrentSubmission()) {
            return;
          }
          if (storageKey && isSameAuthSession() && draftRevisionRef.current !== undefined) {
            forgetPendingShift(storageKey, commandToSave);
            confirmedMissLegacyRef.current = undefined;
          } else if (storageKey) {
            confirmedMissLegacyRef.current = { storageKey, command: commandToSave };
          }
          setRetryAttempt(undefined);
          if (commandToSave.shiftId && initialShift && initialShift.version > commandToSave.expectedVersion) {
            const next = reviewLatestShift(commandToSave.expectedVersion, undefined, submittedValues, initialShift);
            setLegacyEditExpectedVersion(undefined);
            updateReview(next);
            markDraftEdited();
            setValues(next.values);
            if (next.values.deduction || next.values.deductionReason || next.remaining.includes('deduction')) setShowDeduction(true);
            if (next.values.note || next.remaining.includes('note')) setShowNote(true);
            setRequestError('The earlier save did not complete before cutover, and this shift was updated elsewhere. Review the changes before saving.');
            return;
          }
          if (commandToSave.shiftId) {
            setLegacyEditExpectedVersion(commandToSave.expectedVersion);
          }
          setRequestError('The earlier save did not complete before cutover. Review your shift details and save again.');
          return;
        }
        saved = reconciled;
      } else {
        saved = await saveShift(commandToSave);
      }
      if (!isSameAuthSession()) {
        return;
      }
      attemptRef.current = undefined;
      if (mountedRef.current) {
        setLegacyEditExpectedVersion(undefined);
      }
      if (confirmedMissLegacyRef.current && isSameAuthSession()) {
        forgetPendingShift(confirmedMissLegacyRef.current.storageKey, confirmedMissLegacyRef.current.command);
      }
      confirmedMissLegacyRef.current = undefined;
      authoritativeSaveRef.current = true;
      draftGenerationRef.current += 1;
      draftDirtyRef.current = false;
      if (mountedRef.current) {
        setDraftDirty(false);
      }
      if (submittedDraftKey && initialShift && commandToSave.shiftId) {
        // Before anything else, so a draft write still in flight from a closed editor cannot land.
        // Preserve any competing or unread draft revision this editor did not own so reopen reviews it.
        const ownedRevision = retry ? resolveRetryRevision() : (submittedDraftKey === draftKey ? draftRevisionRef.current ?? review?.draftRevision : undefined);
        await recordAcceptedShiftVersion(submittedDraftKey, saved.version, {
          preserveOtherRevision: true,
          expectedRevision: ownedRevision,
          shouldProceed: isSameAuthSession,
        });
        if (!isSameAuthSession()) {
          return;
        }
      }
      if (draftWriteRef.current) {
        await draftWriteRef.current;
        if (!isSameAuthSession()) {
          return;
        }
      }
      // Cleanup requires an explicitly owned draft revision (written by this form
      // or bound to the pending command in sessionStorage), never value equality.
      const expectedRevision = retry
        ? resolveRetryRevision()
        : (submittedDraftKey === draftKey ? draftRevisionRef.current ?? review?.draftRevision : undefined);
      let draftSettled = true;
      if (submittedDraftKey && expectedRevision !== undefined) {
        // Clear only this exact owned revision, preserving any newer revision
        // written by a reopened form, another browser tab, or a newer session.
        let preservedDifferentRevision = false;
        const status = await clearDraftWithStatus(submittedDraftKey, {
          expectedRevision,
          onPreserved: () => {
            preservedDifferentRevision = true;
          },
          shouldProceed: isSameAuthSession,
        });
        if (status !== 'saved' && storageKey && isSameAuthSession()) {
          if (preservedDifferentRevision) {
            draftSettled = true;
          } else {
            const inspected = await inspectDraft(submittedDraftKey);
            draftSettled = inspected.status === 'missing'
              || (inspected.status === 'found' && inspected.draft.revision !== expectedRevision);
          }
        }
        if (draftRevisionRef.current === expectedRevision) {
          draftRevisionRef.current = undefined;
        }
      } else if (isLegacyRetry && submittedDraftKey && !commandToSave.shiftId && isSameAuthSession()) {
        // Legacy 19d9c91 pending creates carry no bound draft revision. Never
        // delete an unowned draft blindly (another tab may have written it);
        // if the on-disk draft matches the reconciled shift's values, tag that
        // exact revision so reopening Add shift cannot silently double-submit,
        // and retain the pending command if persisting the notice fails.
        const inspected = await inspectDraft(submittedDraftKey);
        if (inspected.status === 'unavailable') {
          draftSettled = false;
        } else if (inspected.status === 'found') {
          const parsedDraft = validateShiftForm(inspected.draft.draft).value;
          const matchesReconciled = Boolean(
            parsedDraft
            && parsedDraft.workDate === commandToSave.workDate
            && parsedDraft.dueBackCents === commandToSave.dueBackCents
            && parsedDraft.cashCents === commandToSave.cashCents
            && parsedDraft.deductionCents === commandToSave.deductionCents
            && parsedDraft.deductionReason === commandToSave.deductionReason
            && parsedDraft.note === commandToSave.note
            && JSON.stringify(parsedDraft.segments) === JSON.stringify(commandToSave.segments),
          );
          if (matchesReconciled) {
            if (!rememberReconciledDraftNotice(submittedDraftKey, inspected.draft.revision, saved)) {
              draftSettled = false;
            }
          }
        }
      }
      if (draftSettled && storageKey && isSameAuthSession()) forgetPendingShift(storageKey, commandToSave);
      if (review && storageKey && isSameAuthSession()) storeShiftEditReview(storageKey, startAuthGeneration, undefined, submittedReviewOwnerId);
      if (!isCurrentSubmission()) {
        return;
      }
      setSavedShift(saved);
      onSavedRef.current(saved);
    } catch (error) {
      if (!isLegacyRetry && error instanceof SaveShiftError && error.kind !== 'unknown') {
        attemptRef.current = undefined;
        if (storageKey && isSameAuthSession()) forgetPendingShift(storageKey, commandToSave);
        if (isCurrentSubmission()) setRetryAttempt(undefined);
      } else if (storageKey && isCurrentSubmission()) {
        setRetryAttempt({
          draftKey: storageKey,
          command: commandToSave,
          // Never attach a restored review's draftRevision to an unbound retry.
          draftRevision: retry
            ? resolveRetryRevision()
            : (submittedDraftKey === draftKey ? draftRevisionRef.current ?? review?.draftRevision : undefined),
        });
      }
      if (isCurrentSubmission()) {
        if (draftKey) {
          setDraftStatus((status) => (status === 'unavailable' || status === 'saving' || (status === 'idle' && draftRevisionRef.current === undefined) ? status : 'stored'));
        }
        if (error instanceof SaveShiftError && error.kind === 'stale-version' && commandToSave.shiftId) {
          setLegacyEditExpectedVersion(undefined);
          await reloadConflictingShift(commandToSave.shiftId, commandToSave.expectedVersion, isCurrentSubmission, submittedValues);
        } else {
          setRequestError(
            error instanceof SaveShiftError
              ? error.message
              : 'Unable to confirm that this shift was saved. Please retry.',
          );
        }
      }
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) {
        setPending(false);
      }
    }
  }

  return (
    <form className="shift-form" noValidate onSubmit={submit} ref={formRef}>
      <h1 className="shift-form__title">{initialShift ? 'Edit shift' : 'Add shift'}</h1>

      <div className="field work-date">
        <span className="field__label">Work date</span>
        <ShiftDatePicker
          describedBy={validation.errors.workDate ? 'work-date-error' : undefined}
          disabled={isLocked}
          householdId={householdId}
          invalid={Boolean(validation.errors.workDate)}
          onChange={(workDate) => edit((current) => ({ ...current, workDate }))}
          onEditExisting={onEditExisting ?? (() => undefined)}
          value={values.workDate}
        />
      </div>
      {validation.errors.workDate ? <p className="field-error" id="work-date-error">{validation.errors.workDate}</p> : null}

      {lastShift ? (
        <div className="last-shift">
          <div className="chip-row">
            {isBlankNewShift ? (
              <button
                aria-describedby="last-shift-detail"
                className="chip"
                disabled={isLocked}
                onClick={copyLastShift}
                type="button"
              >
                Last times
              </button>
            ) : null}
            <button
              aria-describedby="last-shift-detail"
              className="quiet-button"
              disabled={isLocked}
              onClick={copyLastShift}
              type="button"
            >
              <Glyph name="copy" size={16} />
              Same as last shift
            </button>
          </div>
          <p className="last-shift__detail" id="last-shift-detail">{describeLastShift(lastShift)}</p>
        </div>
      ) : null}

      <SegmentFields
        disabled={isLocked}
        errors={validation.errors}
        index={0}
        onChange={(segment) => changeSegment(0, segment)}
        onSplit={!values.segments[1] ? splitFirstSegment : undefined}
        segment={values.segments[0]}
        wageRates={wageRates}
        workDate={values.workDate}
      />
      {values.segments[1] ? (
        <>
          <SegmentFields
            disabled={isLocked}
            errors={validation.errors}
            index={1}
            onChange={(segment) => changeSegment(1, segment)}
            segment={values.segments[1]}
            wageRates={wageRates}
            workDate={values.workDate}
          />
          <button
            className="quiet-button quiet-button--danger"
            disabled={isLocked}
            onClick={() => edit((current) => ({ ...current, segments: [current.segments[0]] }))}
            type="button"
          >
            Remove second segment
          </button>
        </>
      ) : (
        <button
          className="quiet-button"
          disabled={isLocked}
          onClick={() => edit((current) => ({
            ...current,
            segments: [...current.segments, { start: current.segments[0].end, end: '', role: 'normal' }],
          }))}
          type="button"
        >
          <Glyph name="plus" size={16} />
          Add segment
        </button>
      )}
      {validation.errors.segments ? <p className="field-error" id="segments-error">{validation.errors.segments}</p> : null}

      <TipFields
        disabled={isLocked}
        errors={validation.errors}
        onChange={(field, value) => edit((current) => ({ ...current, [field]: value }))}
        onRevealDeduction={() => setShowDeduction(true)}
        onRevealNote={() => setShowNote(true)}
        showDeduction={showDeduction}
        showNote={showNote}
        values={values}
      />

      <ShiftPreview
        dueBackCents={validation.value?.dueBackCents}
        savedShift={savedShift}
        totals={preview.totals}
        wageUnavailable={preview.wageUnavailable}
      />
      {!savedShift && draftStatusMessage(draftStatus) ? (
        <p className="draft-status" role="status">{draftStatusMessage(draftStatus)}</p>
      ) : null}
      {preview.error ? <p className="form-alert" id="calculation-error" role="alert">{preview.error}</p> : null}
      {failedRefreshVersion !== undefined && initialShift ? (
        <div className="form-alert">
          <p role="alert">This shift changed. Unable to load the latest version.</p>
          <button className="quiet-button" disabled={pending} onClick={async () => {
            if (pendingRef.current) return;
            const generation = currentAuthGeneration();
            const isCurrent = () => mountedRef.current && currentAuthGeneration() === generation;
            submitAttemptedRef.current = true;
            pendingRef.current = true;
            setPending(true);
            try {
              await reloadConflictingShift(initialShift.id, failedRefreshVersion, isCurrent, values);
            } finally {
              pendingRef.current = false;
              if (isCurrent()) setPending(false);
            }
          }} type="button">Retry refresh</button>
        </div>
      ) : conflict ? (
        <div className="form-alert">
          <p role="alert">{conflictBlocksSave
            ? `Saved version ${conflict.version} cannot be edited here. Your edits have been kept.`
            : `This shift changed. Review saved version ${conflict.version} before saving your edits.`}</p>
          <p>{formatMediumDate(conflict.workDate)} · {conflict.segments.map((segment) => (
            `${minutesToTimeInput(segment.startMinute)}–${minutesToTimeInput(segment.endMinute)} (${segment.role})`
          )).join(', ')}</p>
          <dl>
            <div><dt>Due back</dt><dd>{formatMoney(conflict.dueBackCents)}</dd></div>
            <div><dt>Cash tips</dt><dd>{formatMoney(conflict.cashCents)}</dd></div>
            {conflict.deductionCents ? <div><dt>Deduction</dt><dd>{formatMoney(conflict.deductionCents)}: {conflict.deductionReason}</dd></div> : null}
            {conflict.note ? <div><dt>Note</dt><dd>{conflict.note}</dd></div> : null}
          </dl>
          {!conflictBlocksSave && conflictingFields.length > 0 ? (
            <ul>
              {conflictingFields.map((field) => (
                <li key={field}>
                  {EDIT_FIELD_LABELS[field]} conflict{' '}
                  <button aria-label={`Keep my edit for ${EDIT_FIELD_LABELS[field]}`} className="quiet-button" disabled={isLocked} onClick={() => resolveConflict(field, false)} type="button">Keep mine</button>
                  <button aria-label={`Use saved value for ${EDIT_FIELD_LABELS[field]}`} className="quiet-button" disabled={isLocked} onClick={() => resolveConflict(field, true)} type="button">Use saved</button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {reconciledNotice && draftKey ? (
        <div className="form-alert">
          <p role="alert">
            A shift matching this draft was already saved ({formatMoney(reconciledNotice.dueBackCents)} due back on {formatMediumDate(reconciledNotice.workDate)}). Discard this draft to start fresh, or keep it to save a separate shift.
          </p>
          <div className="chip-row">
            <button
              className="quiet-button"
              disabled={pending}
              onClick={async () => {
                const targetRevision = reconciledNotice.revision;
                const authGeneration = formAuthGenerationRef.current;
                let preservedDifferentRevision = false;
                let committedClearedAt: number | undefined;
                const clearStatus = await clearDraftWithStatus(draftKey, {
                  expectedRevision: targetRevision,
                  onPreserved: () => {
                    preservedDifferentRevision = true;
                  },
                  onClearedAt: (clearedAt) => {
                    committedClearedAt = clearedAt;
                  },
                  shouldProceed: () => currentAuthGeneration() === authGeneration,
                });
                if (!mountedRef.current || currentAuthGeneration() !== authGeneration) return;
                if (clearStatus === 'saved') {
                  clearReconciledDraftNotice(draftKey);
                  if (draftRevisionRef.current === targetRevision) {
                    draftRevisionRef.current = undefined;
                  }
                  if (committedClearedAt !== undefined) {
                    emptyDraftClearedAtRef.current = committedClearedAt;
                  }
                  setReconciledNotice(undefined);
                  draftDirtyRef.current = false;
                  setDraftDirty(false);
                  setDraftStatus('idle');
                  setValues(initialValues(initialShift, prefill, lastUsedRole));
                  setShowDeduction(false);
                  setShowNote(false);
                  return;
                }
                const nextInspected = await inspectDraft(draftKey);
                if (!mountedRef.current || currentAuthGeneration() !== authGeneration) return;
                const revisionRemoved = preservedDifferentRevision
                  || nextInspected.status === 'missing'
                  || (nextInspected.status === 'found' && nextInspected.draft.revision !== targetRevision);
                if (!revisionRemoved) {
                  setRequestError('Unable to discard the saved draft from this browser. Try again before saving a new shift.');
                  return;
                }
                clearReconciledDraftNotice(draftKey);
                if (draftRevisionRef.current === targetRevision) {
                  draftRevisionRef.current = undefined;
                }
                if (nextInspected.status === 'missing') {
                  emptyDraftClearedAtRef.current = nextInspected.clearedAt;
                } else if (nextInspected.status === 'found') {
                  draftRevisionRef.current = nextInspected.draft.revision;
                  setReconciledNotice(undefined);
                  setValues(nextInspected.draft.draft);
                  setShowDeduction(Boolean(nextInspected.draft.draft.deduction || nextInspected.draft.draft.deductionReason));
                  setShowNote(Boolean(nextInspected.draft.draft.note));
                  draftDirtyRef.current = false;
                  setDraftDirty(false);
                  setDraftStatus('stored');
                  return;
                }
                setReconciledNotice(undefined);
                draftDirtyRef.current = false;
                setDraftDirty(false);
                setDraftStatus('idle');
                setValues(initialValues(initialShift, prefill, lastUsedRole));
                setShowDeduction(false);
                setShowNote(false);
              }}
              type="button"
            >
              Discard draft
            </button>
            <button
              className="quiet-button"
              disabled={pending}
              onClick={() => {
                clearReconciledDraftNotice(draftKey);
                setReconciledNotice(undefined);
              }}
              type="button"
            >
              Keep as new shift
            </button>
          </div>
        </div>
      ) : null}
      {requestError || retryCommand ? (
        <p className="form-alert" role="alert">{requestError ?? 'Unable to confirm that this shift was saved. Please retry.'}</p>
      ) : null}
      <button aria-describedby={preview.error ? 'calculation-error' : undefined} className="save-shift" disabled={saveDisabled} type="submit">
        {pending ? 'Saving shift…' : retryCommand ? 'Retry shift save' : 'Save shift'}
      </button>
    </form>
  );
}
