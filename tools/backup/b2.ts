import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, rm } from 'node:fs/promises';
// Read only inside functions: freshness.ts imports this module too.
import { MAX_CIPHERTEXT_BYTES } from './freshness';

export interface B2Config {
  keyId: string;
  applicationKey: string;
  bucketName: string;
}

interface Authorization {
  accountId: string;
  authorizationToken: string;
  apiUrl: string;
  downloadUrl: string;
}

export interface B2Object {
  fileId: string;
  fileName: string;
  uploadTimestamp: number;
  contentLength: number;
  contentSha1: string;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`Backblaze response is missing ${label}`);
  return value;
}

async function json(response: Response): Promise<Record<string, unknown>> {
  if (!response.ok) throw new Error(`Backblaze request failed with HTTP ${response.status}`);
  const value: unknown = await response.json();
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Backblaze returned a malformed response');
  return value as Record<string, unknown>;
}

/** The most a signed backup manifest may hold. */
export const MAX_MANIFEST_BYTES = 4096;

const TOO_LARGE = 'Backblaze download exceeds the download size limit';

/**
 * Passes each chunk of a response body to `consume` and returns the byte
 * count. A declared length over `maxBytes` is refused before any body byte is
 * read; a body that passes `maxBytes`, declared or not, is cancelled at the
 * chunk that crosses it, before that chunk is consumed.
 */
async function readCapped(response: Response, maxBytes: number, consume: (chunk: Uint8Array) => void | Promise<void>): Promise<number> {
  const declared = response.headers.get('Content-Length');
  if (declared !== null && !(Number(declared) <= maxBytes)) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(TOO_LARGE);
  }
  if (!response.body) return 0;
  let total = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return total;
      total += value.byteLength;
      if (total > maxBytes) throw new Error(TOO_LARGE);
      await consume(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
}

/** Reads a response body into memory, never more than `maxBytes` of it. */
async function cappedBody(response: Response, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const total = await readCapped(response, maxBytes, (chunk) => {
    chunks.push(Buffer.from(chunk));
  });
  return Buffer.concat(chunks, total);
}

export class B2Client {
  constructor(private readonly config: B2Config, private readonly fetcher: typeof fetch = fetch) {}

  private async authorize(): Promise<Authorization> {
    const response = await this.fetcher('https://api.backblazeb2.com/b2api/v4/b2_authorize_account', {
      headers: { Authorization: `Basic ${Buffer.from(`${this.config.keyId}:${this.config.applicationKey}`).toString('base64')}` },
    });
    const value = await json(response);
    const apiInfo = value.apiInfo as Record<string, unknown> | undefined;
    const storageApi = apiInfo?.storageApi as Record<string, unknown> | undefined;
    return {
      accountId: requiredString(value.accountId, 'accountId'),
      authorizationToken: requiredString(value.authorizationToken, 'authorizationToken'),
      apiUrl: requiredString(storageApi?.apiUrl, 'storage API URL'),
      downloadUrl: requiredString(storageApi?.downloadUrl, 'storage download URL'),
    };
  }

  private async privateBucket(auth: Authorization): Promise<{ bucketId: string }> {
    const response = await this.fetcher(`${auth.apiUrl}/b2api/v4/b2_list_buckets`, {
      method: 'POST',
      headers: { Authorization: auth.authorizationToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: auth.accountId, bucketName: this.config.bucketName }),
    });
    const value = await json(response);
    if (!Array.isArray(value.buckets) || value.buckets.length !== 1) throw new Error('Backblaze private backup bucket was not found');
    const bucket = value.buckets[0] as Record<string, unknown>;
    if (bucket.bucketType !== 'allPrivate') throw new Error('Backblaze backup bucket must be private');
    return { bucketId: requiredString(bucket.bucketId, 'bucketId') };
  }

  async list(prefix = ''): Promise<B2Object[]> {
    const auth = await this.authorize();
    const bucket = await this.privateBucket(auth);
    const response = await this.fetcher(`${auth.apiUrl}/b2api/v4/b2_list_file_names`, {
      method: 'POST',
      headers: { Authorization: auth.authorizationToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bucketId: bucket.bucketId, prefix, maxFileCount: 10000 }),
    });
    const value = await json(response);
    if (!Array.isArray(value.files)) throw new Error('Backblaze response is missing files');
    return value.files.map((file) => {
      const item = file as Record<string, unknown>;
      if (!Number.isSafeInteger(item.uploadTimestamp) || (item.uploadTimestamp as number) < 0) {
        throw new Error('Backblaze response has an invalid uploadTimestamp');
      }
      if (!Number.isSafeInteger(item.contentLength) || (item.contentLength as number) < 0) {
        throw new Error('Backblaze response has an invalid contentLength');
      }
      const contentSha1 = requiredString(item.contentSha1, 'contentSha1');
      if (!/^[a-f0-9]{40}$/.test(contentSha1)) throw new Error('Backblaze response has an invalid contentSha1');
      return {
        fileId: requiredString(item.fileId, 'fileId'),
        fileName: requiredString(item.fileName, 'fileName'),
        uploadTimestamp: item.uploadTimestamp as number,
        contentLength: item.contentLength as number,
        contentSha1,
      };
    });
  }

  async remove(object: B2Object): Promise<void> {
    const auth = await this.authorize();
    const response = await this.fetcher(`${auth.apiUrl}/b2api/v4/b2_delete_file_version`, {
      method: 'POST',
      headers: { Authorization: auth.authorizationToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: object.fileName, fileId: object.fileId }),
    });
    const value = await json(response);
    if (value.fileId !== object.fileId || value.fileName !== object.fileName) throw new Error('Backblaze deletion verification failed');
  }

  private async openDownload(auth: Authorization, object: Pick<B2Object, 'fileId' | 'fileName'>): Promise<Response> {
    const response = await this.fetcher(`${auth.downloadUrl}/b2api/v4/b2_download_file_by_id?fileId=${encodeURIComponent(object.fileId)}`, {
      headers: { Authorization: auth.authorizationToken },
    });
    if (!response.ok || response.headers.get('X-Bz-File-Id') !== object.fileId) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(response.ok ? 'Backblaze download verification failed' : `Backblaze download failed with HTTP ${response.status}`);
    }
    return response;
  }

  private async downloadAuthorized(auth: Authorization, object: Pick<B2Object, 'fileId' | 'fileName'>, maxBytes: number): Promise<Buffer> {
    const response = await this.openDownload(auth, object);
    const bytes = await cappedBody(response, maxBytes);
    const expectedSha1 = response.headers.get('X-Bz-Content-Sha1');
    const actualSha1 = createHash('sha1').update(bytes).digest('hex');
    if (!expectedSha1 || expectedSha1 !== actualSha1) throw new Error('Backblaze download hash verification failed');
    return bytes;
  }

  /**
   * Reads an object into memory, never more than `maxBytes` of it: refuses an
   * object listed or served as larger before reading it, stops reading at the
   * cap, and requires the listed size and SHA-1 to match what arrived.
   */
  async download(object: B2Object, options: { maxBytes?: number } = {}): Promise<Buffer> {
    const { maxBytes = MAX_CIPHERTEXT_BYTES } = options;
    if (object.contentLength > maxBytes) throw new Error('Backblaze object exceeds the download size limit');
    const bytes = await this.downloadAuthorized(await this.authorize(), object, maxBytes);
    if (bytes.length !== object.contentLength || createHash('sha1').update(bytes).digest('hex') !== object.contentSha1) {
      throw new Error('Backblaze download does not match its listing');
    }
    return bytes;
  }

  /**
   * Streams an object into a new private file and returns its size and
   * SHA-256, holding one chunk in memory at a time. The file must not exist,
   * and a symlink in its place is not followed. An object listed or served as
   * larger than `maxBytes` is refused before its body is read, and a body
   * that passes the cap or its listed size is cancelled at once. The listed
   * size and SHA-1 must match what arrived. On any failure the partial file
   * is removed.
   */
  async downloadToFile(object: B2Object, destinationPath: string, options: { maxBytes?: number } = {}): Promise<{ bytes: number; sha256: string }> {
    const { maxBytes = MAX_CIPHERTEXT_BYTES } = options;
    if (object.contentLength > maxBytes) throw new Error('Backblaze object exceeds the download size limit');
    const response = await this.openDownload(await this.authorize(), object);
    const sha1 = createHash('sha1');
    const sha256 = createHash('sha256');
    let handle;
    try {
      handle = await open(destinationPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    } catch (error) {
      // Nothing was created here, so whatever holds the path is left alone.
      await response.body?.cancel().catch(() => undefined);
      throw error;
    }
    try {
      const file = handle;
      const bytes = await readCapped(response, Math.min(maxBytes, object.contentLength), async (chunk) => {
        sha1.update(chunk);
        sha256.update(chunk);
        for (let written = 0; written < chunk.byteLength;) {
          written += (await file.write(chunk, written, chunk.byteLength - written)).bytesWritten;
        }
      });
      const actualSha1 = sha1.digest('hex');
      if (response.headers.get('X-Bz-Content-Sha1') !== actualSha1) throw new Error('Backblaze download hash verification failed');
      if (bytes !== object.contentLength || actualSha1 !== object.contentSha1) throw new Error('Backblaze download does not match its listing');
      await handle.close();
      return { bytes, sha256: sha256.digest('hex') };
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(destinationPath, { force: true });
      throw error;
    }
  }

  async upload(fileName: string, bytes: Buffer): Promise<void> {
    if (!fileName.endsWith('.tlbk')) throw new Error('only encrypted .tlbk backups may be uploaded');
    await this.put(fileName, bytes, 'application/octet-stream');
  }

  /** Stores the small signed manifest of an uploaded backup, which holds hashes and no archive bytes. */
  async uploadManifest(fileName: string, bytes: Buffer): Promise<void> {
    if (!fileName.endsWith('.tlbk.manifest.json') || bytes.length > MAX_MANIFEST_BYTES) {
      throw new Error('only a small .tlbk.manifest.json manifest may be uploaded');
    }
    await this.put(fileName, bytes, 'application/json');
  }

  private async put(fileName: string, bytes: Buffer, contentType: string): Promise<void> {
    const auth = await this.authorize();
    const bucket = await this.privateBucket(auth);
    const uploadResponse = await this.fetcher(`${auth.apiUrl}/b2api/v4/b2_get_upload_url`, {
      method: 'POST',
      headers: { Authorization: auth.authorizationToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bucketId: bucket.bucketId }),
    });
    const upload = await json(uploadResponse);
    const sha1 = createHash('sha1').update(bytes).digest('hex');
    const response = await this.fetcher(requiredString(upload.uploadUrl, 'uploadUrl'), {
      method: 'POST',
      headers: {
        Authorization: requiredString(upload.authorizationToken, 'upload authorizationToken'),
        'Content-Type': contentType,
        'Content-Length': String(bytes.length),
        'X-Bz-Content-Sha1': sha1,
        'X-Bz-File-Name': fileName.split('/').map(encodeURIComponent).join('/'),
      },
      body: new Blob([new Uint8Array(bytes)]),
    });
    const result = await json(response);
    if (result.contentSha1 !== sha1 || result.fileName !== fileName) throw new Error('Backblaze upload verification failed');
    const readback = await this.downloadAuthorized(auth, {
      fileId: requiredString(result.fileId, 'fileId'),
      fileName,
    }, bytes.length);
    if (!readback.equals(bytes)) throw new Error('Backblaze remote readback verification failed');
  }
}
