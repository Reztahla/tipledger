import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUNDLED_DATABASE_ROOT_CERT_PATH } from './config';
import { classifyPostgresDumpFailure, createPostgresDump, type CommandRunner } from './dump';

const ROOT_CA_SHA256 = '80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA';

describe('logical database dump', () => {
  it('keeps the password out of process arguments and removes its private pgpass file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-dump-'));
    const destination = join(root, 'database.dump');
    let observedArgs: string[] = [];
    const runner: CommandRunner = async (_command, args) => {
      observedArgs = args;
      await writeFile(destination, Buffer.from('PGDMP fixture'), { mode: 0o600 });
    };

    await createPostgresDump({
      host: 'db.example.test',
      port: 5432,
      user: 'postgres',
      name: 'postgres',
      password: 'never-in-process-arguments',
      sslRootCertPath: BUNDLED_DATABASE_ROOT_CERT_PATH,
    }, `postgres:17.6-alpine@sha256:${'a'.repeat(64)}`, destination, runner);

    expect(observedArgs.join(' ')).not.toContain('never-in-process-arguments');
    expect(observedArgs).toContain('--user');
    expect(observedArgs).toContain(`${process.getuid?.()}:${process.getgid?.()}`);
    expect(observedArgs).toContain('PGPASSFILE=/run/secrets/pgpass');
    expect(observedArgs).toContain('--schema=public');
    expect(observedArgs).toContain('--schema=auth');
    expect(observedArgs).toContain('--schema=supabase_migrations');
    expect(observedArgs.join(' ')).not.toContain('--schema=realtime');
    expect(observedArgs).toContain('--no-owner');
    expect(observedArgs).not.toContain('--no-privileges');
    expect((await readdir(root)).sort()).toEqual(['database.dump']);
  });

  it('mounts with --mount, never -v, which would create a missing source, and keeps an odd path one value', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger dump, "odd" '));
    const destination = join(root, 'database.dump');
    let observedArgs: string[] = [];
    const runner: CommandRunner = async (_command, args) => {
      observedArgs = args;
      await writeFile(destination, Buffer.from('PGDMP fixture'), { mode: 0o600 });
    };

    await createPostgresDump({
      host: 'db.example.test',
      port: 5432,
      user: 'postgres',
      name: 'postgres',
      password: 'synthetic-password',
      sslRootCertPath: BUNDLED_DATABASE_ROOT_CERT_PATH,
    }, `postgres:17.6-alpine@sha256:${'a'.repeat(64)}`, destination, runner);

    const quoted = root.replace(/"/g, '""');
    expect(observedArgs).not.toContain('-v');
    expect(observedArgs.filter((arg) => arg === '--mount')).toHaveLength(3);
    expect(observedArgs).toContain(`type=bind,"source=${quoted}/.pgpass",target=/run/secrets/pgpass,readonly`);
    expect(observedArgs).toContain(`type=bind,"source=${quoted}",target=/backup`);
  });

  it('verifies the server certificate and host name against the read-only CA, with no weaker mode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-dump-tls-'));
    const destination = join(root, 'database.dump');
    let observedArgs: string[] = [];
    const runner: CommandRunner = async (_command, args) => {
      observedArgs = args;
      await writeFile(destination, Buffer.from('PGDMP fixture'), { mode: 0o600 });
    };

    await createPostgresDump({
      host: 'db.example.test',
      port: 5432,
      user: 'postgres',
      name: 'postgres',
      password: 'synthetic-password',
      sslRootCertPath: BUNDLED_DATABASE_ROOT_CERT_PATH,
    }, `postgres:17.6-alpine@sha256:${'a'.repeat(64)}`, destination, runner);

    const environment = observedArgs.flatMap((arg, index) => (arg === '-e' ? [observedArgs[index + 1]] : []));
    expect(environment).toEqual([
      'PGPASSFILE=/run/secrets/pgpass',
      'PGSSLMODE=verify-full',
      'PGSSLROOTCERT=/run/secrets/pg-root.crt',
    ]);
    expect(observedArgs).toContain(`type=bind,"source=${BUNDLED_DATABASE_ROOT_CERT_PATH}",target=/run/secrets/pg-root.crt,readonly`);
    expect(observedArgs.join(' ')).not.toMatch(/sslmode|PGSSLMODE=(?!verify-full)/);
  });

  it('bundles the Supabase Root 2021 CA with its pinned SHA-256 fingerprint', async () => {
    const pem = await readFile(BUNDLED_DATABASE_ROOT_CERT_PATH, 'utf8');
    const certificate = new X509Certificate(pem);
    const fingerprint = createHash('sha256').update(certificate.raw).digest('hex').toUpperCase().match(/../g)?.join(':');

    expect(pem.match(/-----BEGIN CERTIFICATE-----/g)).toHaveLength(1);
    expect(fingerprint).toBe(ROOT_CA_SHA256);
    expect(certificate.fingerprint256).toBe(ROOT_CA_SHA256);
    expect(certificate.subject).toContain('CN=Supabase Root 2021 CA');
    expect(certificate.issuer).toBe(certificate.subject);
    expect(certificate.ca).toBe(true);
    expect(new Date(certificate.validFrom).getUTCFullYear()).toBe(2021);
    expect(new Date(certificate.validTo).getUTCFullYear()).toBe(2031);
  });

  it('classifies command failures without retaining raw private details', async () => {
    const privateMessage = 'password authentication failed for private-user using private-password';
    expect(classifyPostgresDumpFailure({ stderr: privateMessage })).toBe('authentication');
    expect(classifyPostgresDumpFailure({
      stderr: 'pg_dump: error: could not open output file "/backup/database.dump": Permission denied',
    })).toBe('filesystem-permission');
    for (const stderr of [
      'pg_dump: error: connection to server failed: SSL error: certificate verify failed',
      'pg_dump: error: server certificate for "other.example.test" does not match host name "db.example.test"',
      'pg_dump: error: root certificate file "/run/secrets/pg-root.crt" does not exist',
      'pg_dump: error: server does not support SSL, but SSL was required',
    ]) {
      expect(classifyPostgresDumpFailure({ stderr })).toBe('tls-verification');
    }

    const root = await mkdtemp(join(tmpdir(), 'tipledger-dump-failure-'));
    const destination = join(root, 'database.dump');
    const runner: CommandRunner = async () => { throw { stderr: privateMessage }; };
    const promise = createPostgresDump({
      host: 'db.example.test',
      port: 5432,
      user: 'postgres',
      name: 'postgres',
      password: 'private-password',
      sslRootCertPath: BUNDLED_DATABASE_ROOT_CERT_PATH,
    }, `postgres:17.6-alpine@sha256:${'a'.repeat(64)}`, destination, runner);

    await expect(promise).rejects.toEqual(expect.objectContaining({
      code: 'authentication',
      message: 'pg_dump failed (authentication)',
    }));
    await expect(promise).rejects.not.toThrow(/private-user|private-password/);
    expect((await readdir(root)).sort()).toEqual([]);
  });
});
