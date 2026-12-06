import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import { join } from 'node:path';

/**
 * How old a working folder without an owner file must be before a later run
 * removes it. A run writes its owner file as soon as it creates its folder, so
 * this covers only a run killed in between, or one from before owner files.
 */
export const STALE_FOLDER_MS = 15 * 60 * 1000;

/**
 * How old a folder with an owner file may get before a later run removes it
 * even though a process with that ID runs. A drill or backup takes minutes, so
 * after a day the ID must belong to another process, as after a reboot.
 */
export const ABANDONED_FOLDER_MS = 24 * 60 * 60 * 1000;

const OWNER_FILE = 'owner.pid';

/** How far two readings of the boot time may differ and still be the same boot. */
const SAME_BOOT_S = 120;

/** When this machine last started, in seconds since the epoch. */
export function bootTime(): number {
  return Math.round(Date.now() / 1000 - uptime());
}

/**
 * Marks a run's folder with the run's process ID and the machine's boot time,
 * so a later sweep can tell whether the run still goes on. After a restart the
 * ID may belong to another process; the boot time shows it can't be the run.
 */
export async function markFolderOwner(folder: string, pid = process.pid, boot = bootTime()): Promise<void> {
  await writeFile(join(folder, OWNER_FILE), `${pid} ${boot}\n`, { mode: 0o600, flag: 'wx' });
}

/** Whether a process with this ID runs as this user, as the run that wrote it would. */
function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // ESRCH: no such process. EPERM: another user's process, so not this tool.
    return false;
  }
}

async function ownerOf(folder: string): Promise<{ pid: number; boot?: number } | undefined> {
  try {
    const [pidText, bootText] = (await readFile(join(folder, OWNER_FILE), 'utf8')).trim().split(/\s+/);
    const pid = Number(pidText);
    const boot = Number(bootText);
    if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
    return { pid, boot: Number.isSafeInteger(boot) ? boot : undefined };
  } catch {
    return undefined;
  }
}

export interface SweepOptions {
  now?: number;
  boot?: number;
  stat?: (path: string) => Promise<{ mtimeMs: number }>;
  isAlive?: (pid: number) => boolean;
  remove?: (path: string) => Promise<void>;
}

/**
 * Removes the folders whose names start with `prefix` (`.restore-` for drills,
 * `.run-` for backups) that killed runs left in the working directory, and
 * returns how many. A folder whose run is still going on stays, however long
 * that run takes or sleeps.
 */
export async function removeStaleFolders(workingDirectory: string, prefix: string, options: SweepOptions = {}): Promise<number> {
  const now = options.now ?? Date.now();
  const boot = options.boot ?? bootTime();
  const statFolder = options.stat ?? stat;
  const isAlive = options.isAlive ?? processIsAlive;
  const remove = options.remove ?? ((path: string) => rm(path, { recursive: true, force: true }));
  let removed = 0;
  for (const entry of await readdir(workingDirectory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const path = join(workingDirectory, entry.name);
    let modified: number;
    try {
      modified = (await statFolder(path)).mtimeMs;
    } catch (error) {
      // Another run removed its own folder after the listing.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const owner = await ownerOf(path);
    const stale = owner === undefined
      ? now - modified >= STALE_FOLDER_MS
      : (owner.boot !== undefined && Math.abs(owner.boot - boot) > SAME_BOOT_S)
        || !isAlive(owner.pid)
        || now - modified >= ABANDONED_FOLDER_MS;
    if (!stale) continue;
    try {
      await remove(path);
    } catch {
      // Left for the runbook's leftover check rather than stopping this run.
      continue;
    }
    removed += 1;
  }
  return removed;
}
