import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { B2Object } from './b2';
import { MAX_CIPHERTEXT_BYTES } from './freshness';
import { PINNED_POSTGRES_IMAGE, UnsafeWorkingDirectoryError, type BackupConfig } from './config';
import { RestoreInterruptedError, restoreFailureLine, RestoreVerificationError, type verifyIsolatedRestore } from './restore';
import { assertIsolatedServerNetwork, assertUnpublishedServerPorts, bootstrapRolesSql, drillExitCode, drillPin, runRestoreDrill, sacrificialServerImage, watchInterrupts, type DrillDependencies, type DrillOptions } from './restore-drill';

const COUNTS = { sourceDocuments: 3, sourceEntries: 48, shifts: 72, importRuns: 2 };
const VERIFIED = {
  ...COUNTS,
  migrationVersions: ['202608070001', '202608100001'],
  unprotectedPublicTables: 0,
  exposedPublicFunctions: 0,
  schemaAccessViolations: 0,
};
// What a restore whose ledgers reconcile reports.
const RECONCILED = { ...VERIFIED, ledgerHouseholds: 2, moneyReconciled: true as const };

const CIPHERTEXT = Buffer.from('ciphertext');
const CIPHERTEXT_SHA256 = createHash('sha256').update(CIPHERTEXT).digest('hex');

function object(fileId: string, uploadTimestamp: number): B2Object {
  return { fileId, fileName: `production/daily/2026-08-0${uploadTimestamp}T030000Z.tlbk`, uploadTimestamp, contentLength: CIPHERTEXT.length, contentSha1: 'a'.repeat(40) };
}

async function drillFixture(workingDirectory?: (root: string) => Promise<string>) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'tipledger-restore-drill-')));
  const work = workingDirectory ? await workingDirectory(root) : join(root, 'work');
  const config = {
    environment: 'production',
    workingDirectory: work,
    encryptionKey: Buffer.alloc(32, 1),
    b2: { keyId: 'key-id', applicationKey: 'application-key', bucketName: 'tipledger-private-backups' },
    dockerImage: `postgres:17.6-alpine@sha256:${'a'.repeat(64)}`,
  } as BackupConfig;
  const calls: string[] = [];
  const dockerCalls: string[][] = [];
  const dockerOptions: ({ shielded?: boolean; input?: string } | undefined)[] = [];
  const serverPasswordFiles: { mode: number; content: string }[] = [];
  const pgpassFiles: { mode: number; content: string }[] = [];
  const restores: Parameters<typeof verifyIsolatedRestore>[0][] = [];
  const dependencies: DrillDependencies = {
    readConfig: async () => config,
    storage: () => ({
      list: async () => [object('older', 1), object('newest', 3), object('middle', 2)],
      downloadToFile: async (latest, destination) => {
        calls.push(`download ${latest.fileId}`);
        await writeFile(destination, CIPHERTEXT, { mode: 0o600, flag: 'wx' });
        return { bytes: CIPHERTEXT.length, sha256: CIPHERTEXT_SHA256 };
      },
    }),
    verifyCiphertextSha256: async () => {
      calls.push('check hash');
    },
    decryptBackup: async (_source, destination) => {
      calls.push('decrypt');
      await writeFile(destination, 'PGDMP fixture');
    },
    verifyIsolatedRestore: async (options) => {
      const owner = join(dirname(options.archivePath), 'owner.pid');
      calls.push(existsSync(owner) && (await readFile(owner, 'utf8')).startsWith(`${process.pid} `) ? 'restore, folder marked as ours' : 'restore, folder unmarked');
      restores.push(options);
      return RECONCILED;
    },
    removeStaleRestoreFolders: async () => 0,
    migrationVersions: async () => VERIFIED.migrationVersions,
    runDocker: async (args, options) => {
      dockerCalls.push(args);
      dockerOptions.push(options);
      const mountedPassword = args.find((arg) => arg.endsWith(',target=/run/secrets/pgpassword,readonly'))?.match(/"source=(.+)",target=/)?.[1];
      if (mountedPassword) serverPasswordFiles.push({ mode: statSync(mountedPassword).mode & 0o777, content: await readFile(mountedPassword, 'utf8') });
      const mountedPgpass = args.find((arg) => arg.endsWith(',target=/run/secrets/pgpass,readonly'))?.match(/"source=(.+)",target=/)?.[1];
      if (mountedPgpass) pgpassFiles.push({ mode: statSync(mountedPgpass).mode & 0o777, content: await readFile(mountedPgpass, 'utf8') });
      if (args[0] === 'run' && args.includes('--detach')) calls.push('start sacrificial server');
      if (args.includes('pg_isready')) calls.push('wait ready');
      if (args.includes('psql') && options?.input !== undefined) calls.push('bootstrap roles');
      if (args[0] === 'rm') calls.push('remove sacrificial server');
      if (args.some((arg) => arg.includes('NetworkSettings.Ports'))) {
        return JSON.stringify({ '5432/tcp': null });
      }
      if (args.some((arg) => arg.includes('HostConfig.NetworkMode'))) return JSON.stringify('none');
      return '';
    },
    sleep: async () => undefined,
    repositoryRoot: join(root, 'checkout'),
  };
  return { root, work, calls, dockerCalls, dockerOptions, serverPasswordFiles, pgpassFiles, restores, dependencies };
}

function drillOptions(signal: AbortSignal, extra: Partial<DrillOptions> = {}): DrillOptions {
  return {
    configPath: '/private/config.json',
    ciphertextSha256: CIPHERTEXT_SHA256,
    counts: COUNTS,
    signal,
    ...extra,
  };
}

describe('restore drill', () => {
  it('verifies the newest daily backup inside a sacrificial server, and removes its container and folder', async () => {
    const { work, calls, dockerCalls, dockerOptions, restores, dependencies } = await drillFixture();
    const interruption = new AbortController();
    const folders: (string | undefined)[] = [];
    const containers: (string | undefined)[] = [];

    await expect(runRestoreDrill(drillOptions(interruption.signal, {
      onFolder: (folder) => folders.push(folder),
      onServerContainer: (container) => containers.push(container),
    }), dependencies)).resolves.toEqual(RECONCILED);

    expect(calls).toEqual([
      'download newest',
      'check hash',
      'decrypt',
      'start sacrificial server',
      'wait ready',
      'bootstrap roles',
      'restore, folder marked as ours',
      'remove sacrificial server',
    ]);
    const serverContainer = restores[0].target.networkContainer;
    expect(serverContainer).toMatch(/^tipledger_restore_server_[a-f0-9]{16}$/);
    expect(containers).toEqual([serverContainer, undefined]);
    expect(restores[0]).toMatchObject({
      warn: undefined,
      expected: VERIFIED,
      target: {
        archiveOwner: 'postgres',
        host: '127.0.0.1',
        networkContainer: serverContainer,
        port: 5432,
      },
      signal: interruption.signal,
    });
    expect(restores[0].target.user).toMatch(/^tipledger_restore_operator_[a-f0-9]{16}$/);
    expect(restores[0].target.password).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(restores[0].target.password).not.toBe('postgres');
    expect(dockerCalls.flat().join(' ')).not.toContain('supabase_db_tip-ledger');
    expect(dockerCalls[0]).toEqual(expect.arrayContaining([
      'run', '--detach', '--pull=never',
      '--name', serverContainer,
      '--network=none',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--read-only',
      '--tmpfs', '/var/lib/postgresql/data:rw,noexec,nosuid,nodev,size=512m',
      '--tmpfs', '/var/run/postgresql:rw,noexec,nosuid,nodev,size=64m',
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=128m',
      '-e', `POSTGRES_USER=${restores[0].target.user}`,
      '-e', 'POSTGRES_PASSWORD_FILE=/run/secrets/pgpassword',
      '-e', 'POSTGRES_DB=postgres',
      '-c', 'listen_addresses=127.0.0.1',
    ]));
    expect(dockerCalls[1]).toEqual(['inspect', '--format={{json .NetworkSettings.Ports}}', serverContainer]);
    expect(dockerCalls[2]).toEqual(['inspect', '--format={{json .HostConfig.NetworkMode}}', serverContainer]);
    expect(dockerCalls[3]).toEqual(expect.arrayContaining([
      'run', '--rm', '--pull=never', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      `--network=container:${serverContainer}`,
      'pg_isready', '--host=127.0.0.1', '--port=5432', `--username=${restores[0].target.user}`, '--dbname=postgres', '--quiet',
    ]));
    expect(dockerCalls[4]).toEqual(expect.arrayContaining([
      'run', '--rm', '--interactive', '--pull=never', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      `--network=container:${serverContainer}`,
      '-e', 'PGPASSFILE=/run/secrets/pgpass',
      'psql', '--host=127.0.0.1', '--port=5432', `--username=${restores[0].target.user}`, '--dbname=postgres', '--no-password',
    ]));
    expect(dockerCalls[5]).toEqual(['rm', '--force', '--volumes', serverContainer]);
    expect(dockerOptions[5]).toEqual({ shielded: true });
    expect(restores[0].databaseName).toMatch(/^tipledger_restore_\d+_[0-9a-f]{8}$/);
    expect(folders).toEqual([expect.stringContaining(join(work, '.restore-')), undefined]);
    expect(restores[0].archivePath.startsWith(folders[0] as string)).toBe(true);
    expect(await readdir(work)).toEqual([]);
  });

  it('keeps the temporary password out of every process argument and bootstraps roles over stdin', async () => {
    const { work, calls, dockerCalls, dockerOptions, serverPasswordFiles, pgpassFiles, restores, dependencies } = await drillFixture();

    await runRestoreDrill(drillOptions(new AbortController().signal), dependencies);

    const { user, password } = restores[0].target;
    expect(dockerCalls).toHaveLength(6);
    for (const args of dockerCalls) {
      expect(args.join(' ')).not.toContain(password);
      expect(args.join(' ')).not.toMatch(/\b(?:PGPASSWORD|POSTGRES_PASSWORD)=|password '/i);
    }
    expect(serverPasswordFiles).toEqual([{ mode: 0o600, content: `${password}\n` }]);
    expect(pgpassFiles).toEqual([{ mode: 0o600, content: `127.0.0.1:5432:*:${user}:${password}\n` }]);
    expect(dockerOptions[4]?.input).toBe(bootstrapRolesSql());
    // The sacrificial server starts only once the archive is decrypted.
    expect(calls.indexOf('start sacrificial server')).toBe(calls.indexOf('decrypt') + 1);
    expect(await readdir(work)).toEqual([]);
  });

  it('starts no server when the drill stops before the restore, and removes a server whose bootstrap failed', async () => {
    const early = await drillFixture();
    await expect(runRestoreDrill(drillOptions(new AbortController().signal), {
      ...early.dependencies,
      decryptBackup: async () => {
        throw new Error('decryption failed');
      },
    })).rejects.toThrow('decryption failed');
    expect(early.dockerCalls).toEqual([]);

    const failing = await drillFixture();
    const runDocker = failing.dependencies.runDocker;
    await expect(runRestoreDrill(drillOptions(new AbortController().signal), {
      ...failing.dependencies,
      runDocker: async (args, options) => {
        const output = await runDocker(args, options);
        if (options?.input !== undefined) throw new Error('role bootstrap failed');
        return output;
      },
    })).rejects.toThrow('role bootstrap failed');
    expect(failing.dockerCalls.at(-1)).toEqual(['rm', '--force', '--volumes', expect.stringMatching(/^tipledger_restore_server_[a-f0-9]{16}$/)]);
    expect(failing.restores).toEqual([]);
    expect(await readdir(failing.work)).toEqual([]);
  });

  it('refuses published ports or non-isolated network mode on the sacrificial server and still removes it', async () => {
    const published = await drillFixture();
    const runPublished = published.dependencies.runDocker;
    await expect(runRestoreDrill(drillOptions(new AbortController().signal), {
      ...published.dependencies,
      runDocker: async (args, options) => {
        const output = await runPublished(args, options);
        if (args.some((arg) => arg.includes('NetworkSettings.Ports'))) {
          return JSON.stringify({ '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '54322' }] });
        }
        return output;
      },
    })).rejects.toThrow('sacrificial database must not publish host ports');
    expect(published.dockerCalls.at(-1)?.slice(0, 3)).toEqual(['rm', '--force', '--volumes']);
    expect(published.restores).toEqual([]);

    const networked = await drillFixture();
    const runNetworked = networked.dependencies.runDocker;
    await expect(runRestoreDrill(drillOptions(new AbortController().signal), {
      ...networked.dependencies,
      runDocker: async (args, options) => {
        const output = await runNetworked(args, options);
        if (args.some((arg) => arg.includes('HostConfig.NetworkMode'))) return JSON.stringify('bridge');
        return output;
      },
    })).rejects.toThrow('sacrificial database must use the none network mode');
    expect(networked.dockerCalls.at(-1)?.slice(0, 3)).toEqual(['rm', '--force', '--volumes']);
    expect(networked.restores).toEqual([]);
  });

  it('retries pg_isready until the sacrificial server accepts connections, and fails cleanly on timeout', async () => {
    const retrying = await drillFixture();
    let readyAttempts = 0;
    const runRetrying = retrying.dependencies.runDocker;
    await expect(runRestoreDrill(drillOptions(new AbortController().signal), {
      ...retrying.dependencies,
      runDocker: async (args, options) => {
        if (args.includes('pg_isready')) {
          readyAttempts += 1;
          if (readyAttempts < 3) throw new Error('still starting');
        }
        return runRetrying(args, options);
      },
    })).resolves.toEqual(RECONCILED);
    expect(readyAttempts).toBe(3);

    const timedOut = await drillFixture();
    const runTimedOut = timedOut.dependencies.runDocker;
    await expect(runRestoreDrill(drillOptions(new AbortController().signal), {
      ...timedOut.dependencies,
      runDocker: async (args, options) => {
        if (args.includes('pg_isready')) throw new Error('not ready');
        return runTimedOut(args, options);
      },
    })).rejects.toThrow('sacrificial database server did not become ready in time');
    expect(timedOut.dockerCalls.at(-1)?.slice(0, 3)).toEqual(['rm', '--force', '--volumes']);
    expect(await readdir(timedOut.work)).toEqual([]);
  });

  it('fails if the sacrificial server container cannot be removed after verifying, and warns when another error occurred', async () => {
    const verified = await drillFixture();
    const runVerified = verified.dependencies.runDocker;
    await expect(runRestoreDrill(drillOptions(new AbortController().signal), {
      ...verified.dependencies,
      runDocker: async (args, options) => {
        if (args[0] === 'rm') throw new Error('docker daemon busy');
        return runVerified(args, options);
      },
    })).rejects.toThrow('sacrificial database container could not be removed');
    expect(await readdir(verified.work)).toEqual([]);

    const warned: string[] = [];
    const errored = await drillFixture();
    const runErrored = errored.dependencies.runDocker;
    await expect(runRestoreDrill(drillOptions(new AbortController().signal, { warn: (line) => warned.push(line) }), {
      ...errored.dependencies,
      verifyIsolatedRestore: async () => {
        throw new RestoreVerificationError('restored representative counts do not match the approved backup record');
      },
      runDocker: async (args, options) => {
        if (args[0] === 'rm') throw new Error('docker daemon busy');
        return runErrored(args, options);
      },
    })).rejects.toThrow('restored representative counts do not match the approved backup record');
    expect(warned).toEqual(['The sacrificial database container could not be removed; remove it as the runbook describes.']);
    expect(await readdir(errored.work)).toEqual([]);
  });

  it('gives the restore the SHA-256 of the archive it decrypted', async () => {
    const { restores, dependencies } = await drillFixture();
    await runRestoreDrill(drillOptions(new AbortController().signal), dependencies);
    expect(restores[0].archiveSha256).toBe(createHash('sha256').update('PGDMP fixture').digest('hex'));
  });

  it('restores the newest encrypted archive, not a newer manifest beside it', async () => {
    const { calls, dependencies } = await drillFixture();
    const storage = dependencies.storage({ keyId: 'key-id', applicationKey: 'application-key', bucketName: 'tipledger-private-backups' });
    dependencies.storage = () => ({
      ...storage,
      list: async () => [object('newest', 3), { ...object('manifest', 4), fileName: 'production/daily/newest.tlbk.manifest.json' }],
    });
    await runRestoreDrill(drillOptions(new AbortController().signal), dependencies);
    expect(calls[0]).toBe('download newest');
  });

  it('refuses a backup listed 1 byte above the size limit without reading its body', async () => {
    const { work, calls, dependencies } = await drillFixture();
    const storage = dependencies.storage;
    const drill = runRestoreDrill(drillOptions(new AbortController().signal), {
      ...dependencies,
      storage: (b2) => ({
        ...storage(b2),
        list: async () => [object('older', 1), { ...object('oversized', 3), contentLength: MAX_CIPHERTEXT_BYTES + 1 }],
      }),
    });

    await expect(drill).rejects.toThrow('encrypted backup is listed as larger than the size limit');
    expect(calls).toEqual([]);
    expect(await readdir(work)).toEqual([]);
  });

  it('with a pinned key, ignores a newer unrelated backup beside it', async () => {
    const { calls, dependencies } = await drillFixture();
    const storage = dependencies.storage;
    const trusted = object('trusted', 2);
    const pinned = (extra: Partial<DrillOptions>, list = [trusted, object('planted', 5), { ...object('huge', 6), contentLength: MAX_CIPHERTEXT_BYTES + 1 }]) => runRestoreDrill(
      drillOptions(new AbortController().signal, extra),
      { ...dependencies, storage: (b2) => ({ ...storage(b2), list: async () => list }) },
    );

    await expect(pinned({ pinnedKey: trusted.fileName, pinnedBytes: CIPHERTEXT.length })).resolves.toEqual(RECONCILED);
    expect(calls.filter((call) => call.startsWith('download'))).toEqual(['download trusted']);

    calls.length = 0;
    // Nothing else stands in for a pinned key that is missing, mis-sized or not a daily key.
    await expect(pinned({ pinnedKey: trusted.fileName }, [object('planted', 5)])).rejects.toThrow('pinned backup was not found exactly once');
    await expect(pinned({ pinnedKey: trusted.fileName, pinnedBytes: CIPHERTEXT.length + 1 })).rejects.toThrow('size does not match the approved backup record');
    await expect(pinned({ pinnedKey: 'production/daily/planted.tlbk' })).rejects.toThrow('pinned backup key is not a daily backup key');
    // Unpinned, a planted non-canonical key is never chosen either.
    await expect(pinned({}, [{ ...object('planted', 5), fileName: 'production/daily/planted.tlbk' }])).rejects.toThrow('no encrypted daily backup exists');
    expect(calls).toEqual([]);
  });

  it('checks the streamed size and SHA-256 before decrypting', async () => {
    for (const [served, message] of [
      [{ bytes: CIPHERTEXT.length, sha256: 'c'.repeat(64) }, 'ciphertext SHA-256 does not match the approved backup record'],
      [{ bytes: CIPHERTEXT.length - 1, sha256: CIPHERTEXT_SHA256 }, 'size does not match the approved backup record'],
    ] as const) {
      const { work, calls, dependencies } = await drillFixture();
      const storage = dependencies.storage;
      const drill = runRestoreDrill(drillOptions(new AbortController().signal), {
        ...dependencies,
        storage: (b2) => ({
          ...storage(b2),
          downloadToFile: async (latest, destination, limits) => {
            expect(limits).toEqual({ maxBytes: MAX_CIPHERTEXT_BYTES });
            await storage(b2).downloadToFile(latest, destination, limits);
            return served;
          },
        }),
      });

      await expect(drill).rejects.toThrow(message);
      expect(restoreFailureLine(await drill.catch((reason: unknown) => reason))).toContain(message);
      expect(calls).toEqual(['download newest']);
      expect(await readdir(work)).toEqual([]);
    }

    const { calls, dependencies } = await drillFixture();
    await expect(runRestoreDrill(drillOptions(new AbortController().signal, { ciphertextSha256: 'not-a-hash' }), dependencies))
      .rejects.toThrow('expected ciphertext SHA-256 must contain 64 hexadecimal characters');
    expect(calls).toEqual([]);
  });

  it('reads the pin from the environment, with the command-line hash first', () => {
    const env = {
      TIPLEDGER_RESTORE_DRILL_SHA256: 'd'.repeat(64),
      TIPLEDGER_RESTORE_DRILL_KEY: 'production/daily/2026-08-02T030000Z.tlbk',
      TIPLEDGER_RESTORE_DRILL_BYTES: '4096',
    };
    expect(drillPin(env)).toEqual({ ciphertextSha256: 'd'.repeat(64), pinnedKey: env.TIPLEDGER_RESTORE_DRILL_KEY, pinnedBytes: 4096 });
    expect(drillPin(env, 'e'.repeat(64)).ciphertextSha256).toBe('e'.repeat(64));
    // Unset workflow inputs arrive as empty strings.
    expect(drillPin({ TIPLEDGER_RESTORE_DRILL_KEY: '', TIPLEDGER_RESTORE_DRILL_BYTES: '' }, 'e'.repeat(64)))
      .toEqual({ ciphertextSha256: 'e'.repeat(64), pinnedKey: undefined, pinnedBytes: undefined });
    expect(() => drillPin({})).toThrow('--ciphertext-sha256 or TIPLEDGER_RESTORE_DRILL_SHA256 is required');
    for (const bytes of ['0', '-1', '1.5', '1e3', ' 12']) {
      expect(() => drillPin({ ...env, TIPLEDGER_RESTORE_DRILL_BYTES: bytes })).toThrow('positive whole number of bytes');
    }
  });

  it('refuses a working directory that group or others can write, or that sits under one', async () => {
    const shared = async (root: string) => {
      await mkdir(join(root, 'shared'), { mode: 0o700 });
      await chmod(join(root, 'shared'), 0o777);
      return join(root, 'shared');
    };
    const underShared = async (root: string) => join(await shared(root), 'work');
    for (const unsafe of [shared, underShared]) {
      const { calls, dependencies } = await drillFixture(unsafe);
      const error = await runRestoreDrill(drillOptions(new AbortController().signal), dependencies).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(UnsafeWorkingDirectoryError);
      expect(restoreFailureLine(error)).toContain('workingDirectory must be a real directory owned by the current user');
      expect(calls).toEqual([]);
    }
  });

  it('refuses an unsafe working directory with its fixed message', async () => {
    const otherClone = async (root: string) => {
      await mkdir(join(root, 'other-clone', '.git'), { recursive: true });
      return join(root, 'other-clone', 'work');
    };
    for (const unsafe of [async () => 'relative/work', async (root: string) => join(root, 'checkout', 'work'), otherClone]) {
      const { calls, dependencies } = await drillFixture(unsafe);

      const drill = runRestoreDrill(drillOptions(new AbortController().signal), dependencies);
      await expect(drill).rejects.toBeInstanceOf(UnsafeWorkingDirectoryError);
      const error = await drill.catch((reason: unknown) => reason);
      expect(restoreFailureLine(error))
        .toBe('TipLedger isolated restore verification failed: workingDirectory must be an absolute path outside any Git checkout.');
      expect(drillExitCode(error)).toBe(1);
      expect(calls).toEqual([]);
    }
  });

  it('first removes folders that a killed drill left, and says so', async () => {
    const { work, dependencies } = await drillFixture();
    const swept: string[] = [];
    const warnings: string[] = [];

    await runRestoreDrill(drillOptions(new AbortController().signal, { warn: (line) => warnings.push(line) }), {
      ...dependencies,
      removeStaleRestoreFolders: async (directory) => {
        swept.push(directory);
        return 2;
      },
    });

    expect(swept).toEqual([work]);
    expect(warnings).toEqual(['Removed 2 restore folder(s) left by an earlier drill that was killed.']);
  });

  it('stops before decrypting when interrupted during the download, and removes its folder', async () => {
    const { work, calls, dependencies } = await drillFixture();
    const interruption = new AbortController();
    const storage = dependencies.storage;

    const drill = runRestoreDrill(drillOptions(interruption.signal), {
      ...dependencies,
      storage: (b2) => ({
        list: storage(b2).list,
        downloadToFile: async (latest, destination, limits) => {
          interruption.abort();
          return storage(b2).downloadToFile(latest, destination, limits);
        },
      }),
    });

    await expect(drill).rejects.toBeInstanceOf(RestoreInterruptedError);
    const error = await drill.catch((reason: unknown) => reason);
    expect(drillExitCode(error)).toBe(130);
    expect(restoreFailureLine(error)).toBe('TipLedger isolated restore drill was interrupted.');
    expect(calls).toEqual(['download newest']);
    expect(await readdir(work)).toEqual([]);
  });

  it('downloads nothing when interrupted during the listing', async () => {
    const { calls, dependencies } = await drillFixture();
    const interruption = new AbortController();
    const storage = dependencies.storage;

    await expect(runRestoreDrill(drillOptions(interruption.signal), {
      ...dependencies,
      storage: (b2) => ({
        list: async (prefix) => {
          interruption.abort();
          return storage(b2).list(prefix);
        },
        downloadToFile: storage(b2).downloadToFile,
      }),
    })).rejects.toBeInstanceOf(RestoreInterruptedError);
    expect(calls).toEqual([]);
  });

  it('stops before decrypting when interrupted during the hash check', async () => {
    const { calls, dependencies } = await drillFixture();
    const interruption = new AbortController();

    await expect(runRestoreDrill(drillOptions(interruption.signal), {
      ...dependencies,
      verifyCiphertextSha256: async () => {
        calls.push('check hash');
        interruption.abort();
      },
    })).rejects.toBeInstanceOf(RestoreInterruptedError);
    expect(calls).toEqual(['download newest', 'check hash']);
  });

  it('removes the sacrificial container and decrypted files when interrupted during verification', async () => {
    const { work, dockerCalls, dockerOptions, dependencies } = await drillFixture();
    const interruption = new AbortController();
    const drill = runRestoreDrill(drillOptions(interruption.signal), {
      ...dependencies,
      verifyIsolatedRestore: async ({ archivePath }) => {
        expect(await readFile(archivePath, 'utf8')).toBe('PGDMP fixture');
        interruption.abort();
        throw new RestoreInterruptedError();
      },
    });

    await expect(drill).rejects.toBeInstanceOf(RestoreInterruptedError);
    expect(dockerCalls.at(-1)).toEqual([
      'rm', '--force', '--volumes', expect.stringMatching(/^tipledger_restore_server_[a-f0-9]{16}$/),
    ]);
    expect(dockerOptions.at(-1)).toEqual({ shielded: true });
    expect(await readdir(work)).toEqual([]);
  });

  it('fails a drill whose restored ledger money does not reconcile, and removes its server and folder', async () => {
    const { work, dockerCalls, dependencies } = await drillFixture();

    const drill = runRestoreDrill(drillOptions(new AbortController().signal), {
      ...dependencies,
      verifyIsolatedRestore: async () => {
        throw new RestoreVerificationError('restored ledger money does not reconcile');
      },
    });

    const error = await drill.catch((reason: unknown) => reason);
    expect(restoreFailureLine(error)).toBe('TipLedger isolated restore verification failed: restored ledger money does not reconcile.');
    expect(drillExitCode(error)).toBe(1);
    expect(dockerCalls.at(-1)).toEqual([
      'rm', '--force', '--volumes', expect.stringMatching(/^tipledger_restore_server_[a-f0-9]{16}$/),
    ]);
    expect(await readdir(work)).toEqual([]);
  });

  it('keeps a failed check that arrives with an interrupt, and removes its folder', async () => {
    const { work, dependencies } = await drillFixture();
    const interruption = new AbortController();

    const drill = runRestoreDrill(drillOptions(interruption.signal), {
      ...dependencies,
      verifyIsolatedRestore: async () => {
        interruption.abort();
        throw new RestoreVerificationError('restored representative counts do not match the approved backup record');
      },
    });

    await expect(drill).rejects.toThrow('restored representative counts do not match the approved backup record');
    const error = await drill.catch((reason: unknown) => reason);
    expect(error).not.toBeInstanceOf(RestoreInterruptedError);
    expect(drillExitCode(error)).toBe(1);
    expect(await readdir(work)).toEqual([]);
  });
});

describe('sacrificial database server isolation', () => {
  it('accepts only unpublished container ports', () => {
    for (const ports of [
      {},
      { '5432/tcp': null },
      { '5432/tcp': [] },
    ]) {
      expect(() => assertUnpublishedServerPorts(JSON.stringify(ports))).not.toThrow();
    }
  });

  it('rejects any host port binding or unverifiable port inspection', () => {
    for (const ports of [
      { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '54322' }] },
      { '5432/tcp': [{ HostIp: '0.0.0.0', HostPort: '54322' }] },
      { '5432/tcp': [{ HostIp: '::', HostPort: '54322' }] },
      { '5432/tcp': [{ HostPort: '54322' }] },
    ]) {
      expect(() => assertUnpublishedServerPorts(JSON.stringify(ports))).toThrow(RestoreVerificationError);
    }
    expect(() => assertUnpublishedServerPorts('not json')).toThrow(RestoreVerificationError);
    expect(() => assertUnpublishedServerPorts('[]')).toThrow(RestoreVerificationError);
  });

  it('accepts only the none network mode', () => {
    expect(() => assertIsolatedServerNetwork(JSON.stringify('none'))).not.toThrow();
    for (const mode of ['supabase_network_tip-ledger', 'host', 'bridge', 'tip-ledger_default', null]) {
      expect(() => assertIsolatedServerNetwork(JSON.stringify(mode))).toThrow(RestoreVerificationError);
    }
    expect(() => assertIsolatedServerNetwork('not json')).toThrow(RestoreVerificationError);
  });

  it('bootstraps non-login Supabase compatibility roles idempotently', () => {
    const sql = bootstrapRolesSql();
    for (const role of ['anon', 'authenticated', 'service_role', 'postgres', 'supabase_admin', 'supabase_auth_admin']) {
      expect(sql).toContain(`create role ${role} nologin;`);
    }
    expect(sql).not.toMatch(/\bsuperuser\b/i);
  });

  it('uses PINNED_POSTGRES_IMAGE for the sacrificial server when config uses the Supabase Postgres image', async () => {
    const supabaseImage = `public.ecr.aws/supabase/postgres:17.6.1.167@sha256:${'b'.repeat(64)}`;
    const stockImage = `postgres:17.6-alpine@sha256:${'c'.repeat(64)}`;
    expect(sacrificialServerImage(stockImage)).toBe(stockImage);
    expect(sacrificialServerImage(supabaseImage)).toBe(PINNED_POSTGRES_IMAGE);
    expect(() => sacrificialServerImage('postgres:17.6-alpine')).toThrow('immutable PostgreSQL image digest');

    const { dockerCalls, restores, dependencies } = await drillFixture();
    const baseConfig = await dependencies.readConfig('/private/config.json');
    await expect(runRestoreDrill(drillOptions(new AbortController().signal), {
      ...dependencies,
      readConfig: async () => ({ ...baseConfig, dockerImage: supabaseImage }),
    })).resolves.toEqual(RECONCILED);

    expect(dockerCalls[0]).toContain(PINNED_POSTGRES_IMAGE);
    expect(dockerCalls[0]).not.toContain(supabaseImage);
    expect(dockerCalls[3]).toContain(supabaseImage);
    expect(dockerCalls[4]).toContain(supabaseImage);
    expect(restores[0].target.dockerImage).toBe(supabaseImage);
  });
});

describe('drill interrupts', () => {
  it('stops after the current step on the first signal and leaves at once on a later one', () => {
    const target = new EventEmitter();
    const interruption = new AbortController();
    const events: string[] = [];
    let clock = 0;

    watchInterrupts(target, interruption, {
      stopping: () => events.push('stopping'),
      forced: () => events.push('forced'),
    }, () => clock);

    target.emit('SIGINT');
    expect(interruption.signal.aborted).toBe(true);
    expect(events).toEqual(['stopping']);

    clock = 5_000;
    target.emit('SIGTERM');
    expect(events).toEqual(['stopping', 'forced']);
  });

  it('counts a signal repeated within a second as the same interrupt', () => {
    const target = new EventEmitter();
    const interruption = new AbortController();
    const events: string[] = [];
    let clock = 10_000;

    watchInterrupts(target, interruption, {
      stopping: () => events.push('stopping'),
      forced: () => events.push('forced'),
    }, () => clock);

    target.emit('SIGINT');
    clock += 30;
    target.emit('SIGINT');
    clock += 900;
    target.emit('SIGHUP');
    expect(events).toEqual(['stopping']);

    clock += 100;
    target.emit('SIGINT');
    expect(events).toEqual(['stopping', 'forced']);
  });

  it('treats the terminal closing like an interrupt', () => {
    const target = new EventEmitter();
    const interruption = new AbortController();
    const events: string[] = [];

    watchInterrupts(target, interruption, {
      stopping: () => events.push('stopping'),
      forced: () => events.push('forced'),
    });

    target.emit('SIGHUP');
    expect(interruption.signal.aborted).toBe(true);
    expect(events).toEqual(['stopping']);
  });

  it('exits 130 only for an interrupt', () => {
    expect(drillExitCode(new RestoreInterruptedError())).toBe(130);
    expect(drillExitCode(new RestoreVerificationError('restoring the archive privileges failed'))).toBe(1);
    expect(drillExitCode(new Error('no encrypted daily backup exists'))).toBe(1);
  });
});