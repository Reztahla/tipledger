import { PostgresDumpError } from './dump';
import { UnsafeWorkingDirectoryError } from './config';
import { backupFailureReport, safeBackupFailure } from './failure';
import { BackupStageError } from './runner';

describe('safe backup failure reporting', () => {
  it('reports only a safe stage and reason code', () => {
    const failure = safeBackupFailure(new BackupStageError(
      'database-dump',
      new PostgresDumpError('authentication'),
    ));

    expect(failure).toEqual({ state: 'failed', stage: 'database-dump', reason: 'authentication' });
    expect(JSON.stringify(failure)).not.toMatch(/password|private|host|user/i);
  });

  it('does not serialize unknown error details', () => {
    const failure = safeBackupFailure(new BackupStageError(
      'storage-upload-readback',
      new Error('private storage credential appeared here'),
    ));

    expect(failure).toEqual({ state: 'failed', stage: 'storage-upload-readback', reason: 'operation-failed' });
    expect(JSON.stringify(failure)).not.toContain('private storage credential');
  });

  it('says why when the working directory is unsafe', () => {
    const report = backupFailureReport(new UnsafeWorkingDirectoryError('workingDirectory must be an absolute path outside any Git checkout'));

    expect(report.notification).toBe('TipLedger backup did not start: its working directory is unsafe.');
    expect(report.lines).toEqual([
      JSON.stringify({ state: 'failed', stage: 'startup', reason: 'operation-failed' }),
      'TipLedger backup command failed: workingDirectory must be an absolute path outside any Git checkout.',
    ]);
  });

  it('prints no details of any other error', () => {
    const report = backupFailureReport(new Error('private storage credential appeared here'));

    expect(report.notification).toBe('Production backup failed. Open the private backup status file.');
    expect(report.lines).toEqual([
      JSON.stringify({ state: 'failed', stage: 'startup', reason: 'operation-failed' }),
      'TipLedger backup command failed; private details were not printed.',
    ]);
    expect(JSON.stringify(report)).not.toContain('private storage credential');
  });
});
