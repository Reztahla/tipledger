import { UnsafeWorkingDirectoryError } from './config';
import { PostgresDumpError } from './dump';
import { BackupStageError, type BackupStage } from './runner';

export interface SafeBackupFailure {
  state: 'failed';
  stage: BackupStage | 'startup';
  reason:
    | 'authentication'
    | 'connection'
    | 'database-permission'
    | 'filesystem-permission'
    | 'pooler-routing'
    | 'pooler-circuit-breaker'
    | 'tls-verification'
    | 'version-mismatch'
    | 'container'
    | 'unknown'
    | 'operation-failed';
}

export function safeBackupFailure(error: unknown): SafeBackupFailure {
  if (error instanceof BackupStageError) {
    return {
      state: 'failed',
      stage: error.stage,
      reason: error.detail instanceof PostgresDumpError ? error.detail.code : 'operation-failed',
    };
  }
  return { state: 'failed', stage: 'startup', reason: 'operation-failed' };
}

/** What a failed backup command shows: a notification and stderr lines that hold no private details. */
export function backupFailureReport(error: unknown): { notification: string; lines: string[] } {
  const failure = JSON.stringify(safeBackupFailure(error));
  if (error instanceof UnsafeWorkingDirectoryError) {
    return {
      notification: 'TipLedger backup did not start: its working directory is unsafe.',
      lines: [failure, `TipLedger backup command failed: ${error.message}.`],
    };
  }
  return {
    notification: 'Production backup failed. Open the private backup status file.',
    lines: [failure, 'TipLedger backup command failed; private details were not printed.'],
  };
}
