import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { restoreFailureLine } from './restore';
import { drillExitCode, drillPin, runRestoreDrill, watchInterrupts } from './restore-drill';

function argument(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function optionalArgument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function count(name: string): number {
  const value = Number(argument(name));
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a nonnegative safe integer`);
  return value;
}

// After the terminal closes, writes to it fail. The drill must still clean up.
process.stdout.on('error', () => undefined);
process.stderr.on('error', () => undefined);

const interruption = new AbortController();
let folder: string | undefined;
let serverContainer: string | undefined;
watchInterrupts(process, interruption, {
  stopping: () => {
    process.stderr.write('Stopping once the current step ends, then cleaning up. Interrupting again after a moment leaves at once and removes the sacrificial container and folder.\n');
  },
  forced: () => {
    // Destroy the sacrificial container and private folder even on forced exit.
    try {
      if (serverContainer) {
        try {
          execFileSync('docker', ['rm', '--force', '--volumes', serverContainer], { stdio: 'ignore' });
        } catch {
          // Best-effort cleanup on forced exit; the runbook documents manual removal.
        }
      }
      if (folder) rmSync(folder, { recursive: true, force: true });
    } finally {
      process.exit(130);
    }
  },
});

async function main(): Promise<void> {
  const counts = await runRestoreDrill({
    configPath: argument('--config'),
    ...drillPin(process.env, optionalArgument('--ciphertext-sha256')),
    counts: {
      sourceDocuments: count('--source-documents'),
      sourceEntries: count('--source-entries'),
      shifts: count('--active-shifts'),
      importRuns: count('--import-runs'),
    },
    signal: interruption.signal,
    onFolder: (current) => {
      folder = current;
    },
    onServerContainer: (current) => {
      serverContainer = current;
    },
    warn: (line) => {
      process.stderr.write(`${line}\n`);
    },
  });
  process.stdout.write(`${JSON.stringify({ state: 'verified', counts })}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${restoreFailureLine(error)}\n`);
  process.exitCode = drillExitCode(error);
});
