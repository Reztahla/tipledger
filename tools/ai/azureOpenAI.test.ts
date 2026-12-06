// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { AzureOpenAIError, DEFAULT_API_VERSION, createAzureOpenAIClient, readAzureOpenAIConfig } from './azureOpenAI';

// Synthetic values only; no real key or live endpoint is used in tests.
const FAKE_KEY = 'fake-key-for-tests-only-0000';
const ENV: Record<string, string> = {
  TIPLEDGER_AI_SANDBOX_ENABLED: 'true',
  AZURE_OPENAI_ENDPOINT: 'https://example-sandbox.openai.azure.com/',
  AZURE_OPENAI_API_KEY: FAKE_KEY,
  AZURE_OPENAI_CHAT_DEPLOYMENT: 'gpt-4.1-mini',
  AZURE_OPENAI_EMBED_DEPLOYMENT: 'text-embedding-3-small',
};

function envFrom(values: Record<string, string | undefined>) {
  return (name: string) => values[name];
}

function enabledConfig() {
  const result = readAzureOpenAIConfig(envFrom(ENV));
  if (!result.enabled) throw new Error('expected enabled');
  return result.config;
}

describe('readAzureOpenAIConfig', () => {
  it('is off when the flag is absent, even with every variable set', () => {
    expect(readAzureOpenAIConfig(envFrom({ ...ENV, TIPLEDGER_AI_SANDBOX_ENABLED: undefined }))).toEqual({ enabled: false, reason: 'flag_off' });
  });

  it.each(['false', '1', 'TRUE', 'yes', ''])('is off when the flag is %j', (flag) => {
    expect(readAzureOpenAIConfig(envFrom({ ...ENV, TIPLEDGER_AI_SANDBOX_ENABLED: flag })).enabled).toBe(false);
  });

  it('is off with an empty environment', () => {
    expect(readAzureOpenAIConfig(envFrom({}))).toEqual({ enabled: false, reason: 'flag_off' });
  });

  it('names missing variables without echoing any value', () => {
    const result = readAzureOpenAIConfig(envFrom({ ...ENV, AZURE_OPENAI_API_KEY: undefined, AZURE_OPENAI_EMBED_DEPLOYMENT: ' ' }));
    expect(result).toEqual({ enabled: false, reason: 'missing_env', detail: 'AZURE_OPENAI_API_KEY, AZURE_OPENAI_EMBED_DEPLOYMENT' });
  });

  it.each([
    'http://example-sandbox.openai.azure.com/',
    'https://example.com/',
    'https://user:pass@example-sandbox.openai.azure.com/',
    'not a url',
  ])('rejects endpoint %s', (endpoint) => {
    const result = readAzureOpenAIConfig(envFrom({ ...ENV, AZURE_OPENAI_ENDPOINT: endpoint }));
    expect(result).toMatchObject({ enabled: false, reason: 'invalid_env' });
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
  });

  it('rejects a deployment name with a path in it', () => {
    expect(readAzureOpenAIConfig(envFrom({ ...ENV, AZURE_OPENAI_CHAT_DEPLOYMENT: '../x' }))).toMatchObject({ reason: 'invalid_env' });
  });

  it('defaults the API version and normalizes the endpoint', () => {
    expect(readAzureOpenAIConfig(envFrom({ ...ENV, AZURE_OPENAI_ENDPOINT: 'https://example-sandbox.openai.azure.com' }))).toEqual({
      enabled: true,
      config: {
        endpoint: 'https://example-sandbox.openai.azure.com/',
        apiKey: FAKE_KEY,
        chatDeployment: 'gpt-4.1-mini',
        embedDeployment: 'text-embedding-3-small',
        apiVersion: DEFAULT_API_VERSION,
      },
    });
  });

  it('accepts an API version override and rejects a malformed one', () => {
    expect(readAzureOpenAIConfig(envFrom({ ...ENV, AZURE_OPENAI_API_VERSION: '2025-01-01-preview' }))).toMatchObject({ enabled: true, config: { apiVersion: '2025-01-01-preview' } });
    expect(readAzureOpenAIConfig(envFrom({ ...ENV, AZURE_OPENAI_API_VERSION: 'latest' }))).toMatchObject({ enabled: false, reason: 'invalid_env' });
  });
});

describe('createAzureOpenAIClient', () => {
  it('posts a JSON-schema chat request to the deployment with the key in the api-key header', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ choices: [{ message: { content: '{"ok":true}' } }] }));
    const client = createAzureOpenAIClient(enabledConfig(), fetchImpl);

    await expect(client.chatJson([{ role: 'user', content: 'synthetic' }], { name: 'x', schema: { type: 'object' } })).resolves.toEqual({ ok: true });

    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe(`https://example-sandbox.openai.azure.com/openai/deployments/gpt-4.1-mini/chat/completions?api-version=${DEFAULT_API_VERSION}`);
    expect(String(url)).not.toContain(FAKE_KEY);
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)['api-key']).toBe(FAKE_KEY);
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({
      temperature: 0,
      messages: [{ role: 'user', content: 'synthetic' }],
      response_format: { type: 'json_schema', json_schema: { name: 'x', strict: true, schema: { type: 'object' } } },
    });
    expect(String(init?.body)).not.toContain(FAKE_KEY);
  });

  it('reports HTTP failures by status without the key or response body', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(`bad key ${FAKE_KEY}`, { status: 401 }));
    const client = createAzureOpenAIClient(enabledConfig(), fetchImpl);
    const error = await client.chatJson([], { name: 'x', schema: {} }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AzureOpenAIError);
    expect(error).toMatchObject({ code: 'http_error', status: 401 });
    expect(String((error as Error).message)).not.toContain(FAKE_KEY);
  });

  it('turns network errors, refusals and non-JSON content into typed errors', async () => {
    const thrown = createAzureOpenAIClient(enabledConfig(), vi.fn<typeof fetch>(async () => { throw new TypeError(`fetch failed ${FAKE_KEY}`); }));
    await expect(thrown.chatJson([], { name: 'x', schema: {} })).rejects.toMatchObject({ code: 'request_failed', message: 'request_failed' });

    const refused = createAzureOpenAIClient(enabledConfig(), vi.fn<typeof fetch>(async () => Response.json({ choices: [{ message: { content: null, refusal: 'no' } }] })));
    await expect(refused.chatJson([], { name: 'x', schema: {} })).rejects.toMatchObject({ code: 'refused' });

    const prose = createAzureOpenAIClient(enabledConfig(), vi.fn<typeof fetch>(async () => Response.json({ choices: [{ message: { content: 'not json' } }] })));
    await expect(prose.chatJson([], { name: 'x', schema: {} })).rejects.toMatchObject({ code: 'bad_response' });

    const empty = createAzureOpenAIClient(enabledConfig(), vi.fn<typeof fetch>(async () => Response.json({})));
    await expect(empty.chatJson([], { name: 'x', schema: {} })).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('returns embeddings in input order from the embedding deployment', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ data: [
      { index: 1, embedding: [0.3, 0.4] },
      { index: 0, embedding: [0.1, 0.2] },
    ] }));
    const client = createAzureOpenAIClient(enabledConfig(), fetchImpl);

    await expect(client.embed(['a', 'b'])).resolves.toEqual([[0.1, 0.2], [0.3, 0.4]]);
    expect(String(fetchImpl.mock.calls[0][0])).toBe(`https://example-sandbox.openai.azure.com/openai/deployments/text-embedding-3-small/embeddings?api-version=${DEFAULT_API_VERSION}`);
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({ input: ['a', 'b'] });
  });

  it('rejects embeddings that do not match the inputs', async () => {
    const client = createAzureOpenAIClient(enabledConfig(), vi.fn<typeof fetch>(async () => Response.json({ data: [{ embedding: ['x'] }] })));
    await expect(client.embed(['a'])).rejects.toMatchObject({ code: 'bad_response' });
    await expect(client.embed(['a', 'b'])).rejects.toMatchObject({ code: 'bad_response' });
  });
});
