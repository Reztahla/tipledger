import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { decryptBackup, encryptBackup, verifyCiphertextSha256 } from './crypto';

describe('backup encryption', () => {
  it('round-trips a logical dump and refuses a modified ciphertext', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tipledger-backup-'));
    const source = join(directory, 'source.dump');
    const encrypted = join(directory, 'source.dump.tlbk');
    const restored = join(directory, 'restored.dump');
    const key = randomBytes(32);
    const original = Buffer.from('private logical backup fixture\n'.repeat(64));

    await writeFile(source, original, { mode: 0o600 });
    const manifest = await encryptBackup(source, encrypted, key);

    expect(manifest.algorithm).toBe('aes-256-gcm');
    expect(manifest.plaintextSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.ciphertextSha256).toMatch(/^[a-f0-9]{64}$/);
    await decryptBackup(encrypted, restored, key);
    expect(await readFile(restored)).toEqual(original);

    const tampered = await readFile(encrypted);
    tampered[tampered.length - 1] ^= 1;
    await writeFile(encrypted, tampered, { mode: 0o600 });
    await expect(decryptBackup(encrypted, restored, key)).rejects.toThrow();
  });

  it('binds restore input to the independently recorded ciphertext SHA-256', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tipledger-backup-hash-'));
    const source = join(directory, 'source.dump');
    const encrypted = join(directory, 'source.dump.tlbk');
    const key = randomBytes(32);
    await writeFile(source, Buffer.from('PGDMP private hash fixture'), { mode: 0o600 });
    const manifest = await encryptBackup(source, encrypted, key);

    await expect(verifyCiphertextSha256(encrypted, manifest.ciphertextSha256)).resolves.toBeUndefined();
    await expect(verifyCiphertextSha256(encrypted, '0'.repeat(64))).rejects.toThrow('ciphertext SHA-256');
    await expect(verifyCiphertextSha256(encrypted, 'not-a-hash')).rejects.toThrow('64 hexadecimal');
  });
});
