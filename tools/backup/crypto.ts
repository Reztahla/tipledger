import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, open, rm, stat, writeFile } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MAGIC = Buffer.from('TLBK1');
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** The smallest `.tlbk` file: header, nonce, one encrypted byte and the tag. */
export const MINIMUM_ENVELOPE_BYTES = MAGIC.length + NONCE_BYTES + 1 + TAG_BYTES;

/**
 * Checks the `.tlbk` framing of a whole encrypted backup without its key: the
 * `TLBK1` header, then room for the nonce, some ciphertext and the tag. The
 * key-holder's decryption remains the only proof of the contents.
 */
export function inspectBackupEnvelope(bytes: Buffer): { ciphertextBytes: number; ciphertextSha256: string } {
  if (bytes.length < MINIMUM_ENVELOPE_BYTES) throw new Error('encrypted backup is truncated');
  if (!bytes.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('encrypted backup has an invalid header');
  return { ciphertextBytes: bytes.length, ciphertextSha256: createHash('sha256').update(bytes).digest('hex') };
}

export interface BackupEncryptionManifest {
  algorithm: 'aes-256-gcm';
  plaintextBytes: number;
  plaintextSha256: string;
  ciphertextBytes: number;
  ciphertextSha256: string;
}

function requireKey(key: Buffer): void {
  if (key.length !== 32) throw new Error('backup encryption key must be exactly 32 bytes');
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export async function verifyCiphertextSha256(path: string, expected: string): Promise<void> {
  if (!/^[a-f0-9]{64}$/i.test(expected)) throw new Error('expected ciphertext SHA-256 must contain 64 hexadecimal characters');
  if (await sha256File(path) !== expected.toLowerCase()) throw new Error('encrypted backup ciphertext SHA-256 does not match the approved backup record');
}

export function parseBackupKey(value: string): Buffer {
  if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error('TIPLEDGER_BACKUP_KEY_HEX must contain 64 hexadecimal characters');
  return Buffer.from(value, 'hex');
}

export async function encryptBackup(sourcePath: string, destinationPath: string, key: Buffer): Promise<BackupEncryptionManifest> {
  requireKey(key);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const plaintextHash = createHash('sha256');
  let plaintextBytes = 0;
  const observer = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      plaintextHash.update(chunk);
      plaintextBytes += chunk.length;
      callback(null, chunk);
    },
  });

  await writeFile(destinationPath, Buffer.concat([MAGIC, nonce]), { mode: 0o600, flag: 'wx' });
  try {
    await pipeline(
      createReadStream(sourcePath),
      observer,
      cipher,
      createWriteStream(destinationPath, { flags: 'a', mode: 0o600 }),
    );
    await appendFile(destinationPath, cipher.getAuthTag(), { mode: 0o600 });
    const encryptedStat = await stat(destinationPath);
    return {
      algorithm: 'aes-256-gcm',
      plaintextBytes,
      plaintextSha256: plaintextHash.digest('hex'),
      ciphertextBytes: encryptedStat.size,
      ciphertextSha256: await sha256File(destinationPath),
    };
  } catch (error) {
    await rm(destinationPath, { force: true });
    throw error;
  }
}

export async function decryptBackup(sourcePath: string, destinationPath: string, key: Buffer): Promise<void> {
  requireKey(key);
  const sourceStat = await stat(sourcePath);
  const minimumBytes = MAGIC.length + NONCE_BYTES + TAG_BYTES;
  if (sourceStat.size <= minimumBytes) throw new Error('encrypted backup is truncated');

  const handle = await open(sourcePath, 'r');
  const header = Buffer.alloc(MAGIC.length + NONCE_BYTES);
  const tag = Buffer.alloc(TAG_BYTES);
  try {
    await handle.read(header, 0, header.length, 0);
    await handle.read(tag, 0, tag.length, sourceStat.size - TAG_BYTES);
  } finally {
    await handle.close();
  }
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('encrypted backup has an invalid header');

  const nonce = header.subarray(MAGIC.length);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  try {
    await pipeline(
      createReadStream(sourcePath, { start: header.length, end: sourceStat.size - TAG_BYTES - 1 }),
      decipher,
      createWriteStream(destinationPath, { flags: 'wx', mode: 0o600 }),
    );
  } catch (error) {
    await rm(destinationPath, { force: true });
    throw error;
  }
}
