import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { B2Client } from './b2';
import { MAX_CIPHERTEXT_BYTES } from './freshness';

describe('Backblaze B2 client', () => {
  it('uploads only encrypted bytes with a content hash and lists the private bucket', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const body = Buffer.from('TLBK1 encrypted fixture');
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      requests.push({ url, init });
      if (url.endsWith('/b2_authorize_account')) {
        return Response.json({
          accountId: 'account',
          authorizationToken: 'account-token',
          apiInfo: { storageApi: { apiUrl: 'https://api.example', downloadUrl: 'https://download.example' } },
        });
      }
      if (url.endsWith('/b2_list_buckets')) {
        return Response.json({ buckets: [{ bucketId: 'bucket-id', bucketName: 'tipledger-private', bucketType: 'allPrivate' }] });
      }
      if (url.endsWith('/b2_get_upload_url')) {
        return Response.json({ uploadUrl: 'https://upload.example', authorizationToken: 'upload-token' });
      }
      if (url.endsWith('/b2_list_file_names')) {
        return Response.json({ files: [{ fileId: 'old-file', fileName: 'production/daily/old.tlbk', uploadTimestamp: 1, contentLength: body.length, contentSha1: createHash('sha1').update(body).digest('hex') }] });
      }
      if (url.endsWith('/b2_delete_file_version')) {
        return Response.json({ fileId: 'old-file', fileName: 'production/daily/old.tlbk' });
      }
      if (url.includes('/b2_download_file_by_id')) {
        return new Response(body, { status: 200, headers: {
          'X-Bz-File-Id': new URL(url).searchParams.get('fileId') ?? '',
          'X-Bz-Content-Sha1': createHash('sha1').update(body).digest('hex'),
        } });
      }
      return Response.json({ fileId: 'file-id', fileName: 'production/daily/test.tlbk', contentSha1: createHash('sha1').update(body).digest('hex') });
    };

    const client = new B2Client({ keyId: 'key-id', applicationKey: 'application-key', bucketName: 'tipledger-private' }, fetcher);
    await client.upload('production/daily/test.tlbk', body);

    const upload = requests.find((request) => request.url === 'https://upload.example');
    expect(upload?.url).toBe('https://upload.example');
    expect(Buffer.from(await (upload?.init?.body as Blob).arrayBuffer())).toEqual(body);
    expect(new Headers(upload?.init?.headers).get('X-Bz-Content-Sha1')).toBe(createHash('sha1').update(body).digest('hex'));
    expect(new Headers(upload?.init?.headers).get('X-Bz-File-Name')).toBe('production/daily/test.tlbk');
    expect(requests.some((request) => request.url.includes('/b2_download_file_by_id?fileId=file-id'))).toBe(true);

    const oldObject = { fileId: 'old-file', fileName: 'production/daily/old.tlbk', uploadTimestamp: 1, contentLength: body.length, contentSha1: createHash('sha1').update(body).digest('hex') };
    expect(await client.list()).toEqual([oldObject]);
    await client.remove(oldObject);
    expect(requests.some((request) => request.url.endsWith('/b2_delete_file_version'))).toBe(true);
    expect(await client.download(oldObject)).toEqual(body);
  });

  it('rejects an upload whose remote readback bytes differ', async () => {
    const body = Buffer.from('TLBK1 encrypted fixture');
    const changed = Buffer.from('TLBK1 changed fixture');
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/b2_authorize_account')) {
        return Response.json({ accountId: 'account', authorizationToken: 'token', apiInfo: { storageApi: { apiUrl: 'https://api.example', downloadUrl: 'https://download.example' } } });
      }
      if (url.endsWith('/b2_list_buckets')) return Response.json({ buckets: [{ bucketId: 'bucket-id', bucketType: 'allPrivate' }] });
      if (url.endsWith('/b2_get_upload_url')) return Response.json({ uploadUrl: 'https://upload.example', authorizationToken: 'upload-token' });
      if (url.includes('/b2_download_file_by_id')) {
        return new Response(changed, { headers: {
          'X-Bz-File-Id': 'file-id',
          'X-Bz-Content-Sha1': createHash('sha1').update(changed).digest('hex'),
        } });
      }
      return Response.json({ fileId: 'file-id', fileName: 'production/daily/test.tlbk', contentSha1: createHash('sha1').update(body).digest('hex') });
    };
    const client = new B2Client({ keyId: 'key-id', applicationKey: 'application-key', bucketName: 'tipledger-private' }, fetcher);
    await expect(client.upload('production/daily/test.tlbk', body)).rejects.toThrow('remote readback');
  });

  it('refuses a public bucket', async () => {
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/b2_authorize_account')) {
        return Response.json({
          accountId: 'account',
          authorizationToken: 'token',
          apiInfo: { storageApi: { apiUrl: 'https://api.example', downloadUrl: 'https://download.example' } },
        });
      }
      return Response.json({ buckets: [{ bucketId: 'bucket-id', bucketName: 'tipledger-private', bucketType: 'allPublic' }] });
    };
    const client = new B2Client({ keyId: 'key-id', applicationKey: 'application-key', bucketName: 'tipledger-private' }, fetcher);
    await expect(client.list()).rejects.toThrow('private');
  });

  it('refuses downloaded bytes that do not match the provider hash', async () => {
    const body = Buffer.from('encrypted fixture');
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/b2_authorize_account')) {
        return Response.json({ accountId: 'account', authorizationToken: 'token', apiInfo: { storageApi: { apiUrl: 'https://api.example', downloadUrl: 'https://download.example' } } });
      }
      return new Response(body, { headers: { 'X-Bz-File-Id': 'file-id', 'X-Bz-Content-Sha1': '0'.repeat(40) } });
    };
    const client = new B2Client({ keyId: 'key-id', applicationKey: 'application-key', bucketName: 'tipledger-private' }, fetcher);
    await expect(client.download({ fileId: 'file-id', fileName: 'production/daily/test.tlbk', uploadTimestamp: 1, contentLength: body.length, contentSha1: '0'.repeat(40) })).rejects.toThrow('hash');
  });

  function downloadClient(response: () => Response): B2Client {
    const fetcher: typeof fetch = async (input) => {
      if (String(input).endsWith('/b2_authorize_account')) {
        return Response.json({ accountId: 'account', authorizationToken: 'token', apiInfo: { storageApi: { apiUrl: 'https://api.example', downloadUrl: 'https://download.example' } } });
      }
      return response();
    };
    return new B2Client({ keyId: 'key-id', applicationKey: 'application-key', bucketName: 'tipledger-private' }, fetcher);
  }

  it('caps a download by its listing, its declared length and the bytes that arrive', async () => {
    const body = Buffer.from('encrypted fixture');
    const sha1 = createHash('sha1').update(body).digest('hex');
    const object = { fileId: 'file-id', fileName: 'production/daily/test.tlbk', uploadTimestamp: 1, contentLength: body.length, contentSha1: sha1 };
    const headers = { 'X-Bz-File-Id': 'file-id', 'X-Bz-Content-Sha1': sha1 };
    let requests = 0;
    const served = (bytes: Buffer, extra: Record<string, string> = {}) => downloadClient(() => {
      requests += 1;
      return new Response(new Uint8Array(bytes), { headers: { ...headers, ...extra } });
    });

    await expect(served(body).download(object, { maxBytes: body.length })).resolves.toEqual(body);
    // Listed as too large: refused before any request.
    requests = 0;
    await expect(served(body).download(object, { maxBytes: body.length - 1 })).rejects.toThrow('size limit');
    expect(requests).toBe(0);
    // Served as larger than listed, with and without a declared length.
    const larger = Buffer.concat([body, Buffer.alloc(64)]);
    const largerSha1 = { 'X-Bz-Content-Sha1': createHash('sha1').update(larger).digest('hex') };
    await expect(served(larger, { ...largerSha1, 'Content-Length': String(larger.length) }).download(object, { maxBytes: body.length })).rejects.toThrow('size limit');
    await expect(served(larger, largerSha1).download(object, { maxBytes: body.length })).rejects.toThrow('size limit');
    // Within the cap, but not the bytes that were listed.
    await expect(served(larger, largerSha1).download(object, { maxBytes: larger.length })).rejects.toThrow('does not match its listing');
  });

  describe('streaming download to a file', () => {
    const body = Buffer.from('TLBK1 encrypted fixture, streamed in pieces');
    const sha1 = createHash('sha1').update(body).digest('hex');
    const listed = { fileId: 'file-id', fileName: 'production/daily/2026-08-02T030000Z.tlbk', uploadTimestamp: 1, contentLength: body.length, contentSha1: sha1 };
    const headers = { 'X-Bz-File-Id': 'file-id', 'X-Bz-Content-Sha1': sha1 };
    const destination = async () => join(await mkdtemp(join(tmpdir(), 'tipledger-b2-')), 'database.dump.tlbk');

    /** A chunked body with no Content-Length; counts the chunks the reader pulled and notes a cancel. */
    function chunked(chunks: Uint8Array[]) {
      const state = { pulled: 0, cancelled: false };
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (state.pulled === chunks.length) controller.close();
          else controller.enqueue(chunks[state.pulled++]);
        },
        cancel() {
          state.cancelled = true;
        },
      }, { highWaterMark: 0 });
      return { state, stream };
    }

    it('writes a new private file and returns the SHA-256 of the streamed bytes', async () => {
      const path = await destination();
      const { stream } = chunked([body.subarray(0, 7), body.subarray(7)]);
      const result = await downloadClient(() => new Response(stream, { headers })).downloadToFile(listed, path);

      expect(result).toEqual({ bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') });
      expect(await readFile(path)).toEqual(body);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    });

    it('refuses an object listed 1 byte above the cap without any request', async () => {
      const path = await destination();
      let requests = 0;
      const client = downloadClient(() => {
        requests += 1;
        return new Response(body, { headers });
      });

      await expect(client.downloadToFile({ ...listed, contentLength: MAX_CIPHERTEXT_BYTES + 1 }, path)).rejects.toThrow('size limit');
      await expect(client.download({ ...listed, contentLength: MAX_CIPHERTEXT_BYTES + 1 })).rejects.toThrow('size limit');
      await expect(client.downloadToFile(listed, path, { maxBytes: body.length - 1 })).rejects.toThrow('size limit');
      expect(requests).toBe(0);
      expect(existsSync(path)).toBe(false);
    });

    it('refuses a declared length above the cap before reading the body', async () => {
      const path = await destination();
      const { state, stream } = chunked([body]);
      const response = () => new Response(stream, { headers: { ...headers, 'Content-Length': String(body.length + 1) } });

      await expect(downloadClient(response).downloadToFile(listed, path)).rejects.toThrow('size limit');
      expect(state).toEqual({ pulled: 0, cancelled: true });
      expect(existsSync(path)).toBe(false);
    });

    it('aborts a chunked response without Content-Length at the cap and removes the partial file', async () => {
      const path = await destination();
      const piece = new Uint8Array(16).fill(7);
      // Endless as far as the reader can tell: far more than the cap allows.
      const { state, stream } = chunked(Array.from({ length: 1000 }, () => piece));
      const unlisted = { ...listed, contentLength: 40 };
      const response = new Response(stream, { headers });
      expect(response.headers.has('Content-Length')).toBe(false);

      await expect(downloadClient(() => response).downloadToFile(unlisted, path, { maxBytes: 40 })).rejects.toThrow('size limit');
      // 16 + 16 fit; the third chunk crosses 40 bytes and nothing after it is read.
      expect(state).toEqual({ pulled: 3, cancelled: true });
      expect(existsSync(path)).toBe(false);

      // The in-memory download stops at the same chunk.
      const second = chunked(Array.from({ length: 1000 }, () => piece));
      await expect(downloadClient(() => new Response(second.stream, { headers })).download(unlisted, { maxBytes: 40 })).rejects.toThrow('size limit');
      expect(second.state).toEqual({ pulled: 3, cancelled: true });
    });

    it('stops a body that passes its listed size, though under the cap', async () => {
      const path = await destination();
      const { state, stream } = chunked([body, new Uint8Array(1), new Uint8Array(1)]);

      await expect(downloadClient(() => new Response(stream, { headers })).downloadToFile(listed, path)).rejects.toThrow('size limit');
      expect(state).toEqual({ pulled: 2, cancelled: true });
      expect(existsSync(path)).toBe(false);
    });

    it('removes the file when the bytes do not match the provider hash or the listing', async () => {
      const path = await destination();
      const other = Buffer.from(body).fill(1, 0, 4);
      const otherSha1 = createHash('sha1').update(other).digest('hex');

      await expect(downloadClient(() => new Response(other, { headers })).downloadToFile(listed, path)).rejects.toThrow('hash verification failed');
      expect(existsSync(path)).toBe(false);
      await expect(downloadClient(() => new Response(other, { headers: { ...headers, 'X-Bz-Content-Sha1': otherSha1 } })).downloadToFile(listed, path))
        .rejects.toThrow('does not match its listing');
      expect(existsSync(path)).toBe(false);
      await expect(downloadClient(() => new Response(body.subarray(0, 10), { headers })).downloadToFile(listed, path)).rejects.toThrow();
      expect(existsSync(path)).toBe(false);
    });

    it('never writes over an existing file or through a symlink, and leaves both in place', async () => {
      const path = await destination();
      await writeFile(path, 'already here');
      await expect(downloadClient(() => new Response(body, { headers })).downloadToFile(listed, path)).rejects.toThrow('EEXIST');
      expect(await readFile(path, 'utf8')).toBe('already here');

      const link = `${path}.link`;
      const target = `${path}.target`;
      await symlink(target, link);
      await expect(downloadClient(() => new Response(body, { headers })).downloadToFile(listed, link)).rejects.toThrow();
      expect(existsSync(target)).toBe(false);
    });
  });

  it('uploads a signed manifest only under a manifest name and a small size', async () => {
    const client = downloadClient(() => { throw new Error('no request expected'); });
    await expect(client.uploadManifest('production/daily/2026-08-02T030000Z.tlbk', Buffer.from('{}'))).rejects.toThrow('manifest');
    await expect(client.uploadManifest('production/daily/2026-08-02T030000Z.json', Buffer.from('{}'))).rejects.toThrow('manifest');
    await expect(client.uploadManifest('production/daily/2026-08-02T030000Z.tlbk.manifest.json', Buffer.alloc(4097))).rejects.toThrow('manifest');
    await expect(client.upload('production/daily/2026-08-02T030000Z.tlbk.manifest.json', Buffer.from('{}'))).rejects.toThrow('only encrypted .tlbk');
  });
});
