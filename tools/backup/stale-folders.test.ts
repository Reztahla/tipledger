import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ABANDONED_FOLDER_MS, bootTime, markFolderOwner, removeStaleFolders, STALE_FOLDER_MS } from './stale-folders';

const OLD = () => new Date(Date.now() - STALE_FOLDER_MS - 60_000);

describe('stale working folder cleanup', () => {
  it('removes the folders of drills that are gone, and keeps running drills\' folders', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-stale-'));
    const elsewhere = await mkdtemp(join(tmpdir(), 'tipledger-stale-target-'));
    const alive = new Set([4242]);

    for (const name of ['.restore-killed', '.restore-running', '.restore-unmarked-old', '.restore-unmarked-new', '.run-old']) {
      await mkdir(join(root, name));
    }
    await writeFile(join(root, '.restore-killed', 'database.dump'), 'PGDMP fixture');
    await markFolderOwner(join(root, '.restore-killed'), 1717);
    await markFolderOwner(join(root, '.restore-running'), 4242);
    await writeFile(join(root, '.restore-file'), 'not a folder');
    await symlink(elsewhere, join(root, '.restore-link'));
    for (const name of ['.restore-killed', '.restore-running', '.restore-unmarked-old', '.run-old', '.restore-file']) {
      await utimes(join(root, name), OLD(), OLD());
    }

    await expect(removeStaleFolders(root, '.restore-', { isAlive: (pid) => alive.has(pid) })).resolves.toBe(2);
    expect((await readdir(root)).sort()).toEqual(['.restore-file', '.restore-link', '.restore-running', '.restore-unmarked-new', '.run-old']);
    await expect(readdir(elsewhere)).resolves.toEqual([]);
  });

  it('tells a live drill from a finished one by its process', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-stale-pids-'));
    const finished = spawnSync(process.execPath, ['-e', '']).pid;
    await mkdir(join(root, '.restore-this-process'));
    await mkdir(join(root, '.restore-finished-process'));
    await markFolderOwner(join(root, '.restore-this-process'));
    await markFolderOwner(join(root, '.restore-finished-process'), finished);

    await expect(removeStaleFolders(root, '.restore-')).resolves.toBe(1);
    expect(await readdir(root)).toEqual(['.restore-this-process']);
    expect(await readFile(join(root, '.restore-this-process', 'owner.pid'), 'utf8')).toMatch(new RegExp(`^${process.pid} \\d+\\n$`));
  });

  it('removes a marked folder over a day old even if a process now has its ID', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-stale-reused-'));
    for (const [name, age] of [['.restore-abandoned', ABANDONED_FOLDER_MS + 60_000], ['.restore-slow', 2 * 60 * 60 * 1000]] as const) {
      await mkdir(join(root, name));
      await markFolderOwner(join(root, name), 4242);
      const modified = new Date(Date.now() - age);
      await utimes(join(root, name), modified, modified);
    }

    await expect(removeStaleFolders(root, '.restore-', { isAlive: () => true })).resolves.toBe(1);
    expect(await readdir(root)).toEqual(['.restore-slow']);
  });

  it('removes a folder marked before the machine last started, whatever now has its ID', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-stale-reboot-'));
    const boot = bootTime();
    await mkdir(join(root, '.restore-before-restart'));
    await mkdir(join(root, '.restore-this-boot'));
    await markFolderOwner(join(root, '.restore-before-restart'), 4242, boot - 3600);
    await markFolderOwner(join(root, '.restore-this-boot'), 4242, boot);

    await expect(removeStaleFolders(root, '.restore-', { boot, isAlive: () => true })).resolves.toBe(1);
    expect(await readdir(root)).toEqual(['.restore-this-boot']);
  });

  it('skips a folder that another drill removes while the sweep runs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-stale-race-'));
    for (const name of ['.restore-vanished', '.restore-killed']) {
      await mkdir(join(root, name));
      await utimes(join(root, name), OLD(), OLD());
    }

    // `.restore-vanished` behaves as if another drill removed it between the listing and the stat.
    const racingStat = async (path: string) => {
      if (path.endsWith('.restore-vanished')) throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
      return stat(path);
    };

    await expect(removeStaleFolders(root, '.restore-', { stat: racingStat })).resolves.toBe(1);
    expect(await readdir(root)).toEqual(['.restore-vanished']);
  });

  it('skips a stale folder it cannot remove, rather than stopping the drill', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-stale-stuck-'));
    for (const name of ['.restore-stuck', '.restore-killed']) {
      await mkdir(join(root, name));
      await utimes(join(root, name), OLD(), OLD());
    }
    const remove = async (path: string) => {
      if (path.endsWith('.restore-stuck')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      await rm(path, { recursive: true, force: true });
    };

    await expect(removeStaleFolders(root, '.restore-', { remove })).resolves.toBe(1);
    expect(await readdir(root)).toEqual(['.restore-stuck']);
  });

  it('sweeps only the folders of its own kind of run', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-stale-prefix-'));
    const finished = spawnSync(process.execPath, ['-e', '']).pid;
    for (const name of ['.run-killed', '.restore-killed']) {
      await mkdir(join(root, name));
      await markFolderOwner(join(root, name), finished);
    }

    await expect(removeStaleFolders(root, '.run-')).resolves.toBe(1);
    expect(await readdir(root)).toEqual(['.restore-killed']);
    await expect(removeStaleFolders(root, '.restore-')).resolves.toBe(1);
    expect(await readdir(root)).toEqual([]);
  });

  it('removes nothing from an empty working directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-stale-empty-'));
    await expect(removeStaleFolders(root, '.restore-')).resolves.toBe(0);
  });
});
