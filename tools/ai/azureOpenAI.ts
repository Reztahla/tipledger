/**
 * Optional Azure OpenAI provider for developer tools. It runs only in Node on a
 * developer's computer: nothing in src/ imports it, so it never reaches the
 * browser bundle, and nothing in supabase/functions or api/ calls it, so a merge
 * to main deploys nothing.
 *
 * DATA RULE: the configured resource is a US-region (northcentralus) sandbox.
 * Send it synthetic fixtures only. Never send it real shift notes, tips, pay,
 * names or anything read from the production database.
 */

/** The flag that turns the provider on. Anything other than "true" leaves it off. */
export const AI_FLAG = 'TIPLEDGER_AI_SANDBOX_ENABLED';
/** Azure OpenAI GA REST version with structured outputs. Override with AZURE_OPENAI_API_VERSION. */
export const DEFAULT_API_VERSION = '2024-10-21';

const REQUIRED = [
  'AZURE_OPENAI_ENDPOINT',
  'AZURE_OPENAI_API_KEY',
  'AZURE_OPENAI_CHAT_DEPLOYMENT',
  'AZURE_OPENAI_EMBED_DEPLOYMENT',
] as const;

const DEPLOYMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const API_VERSION_PATTERN = /^\d{4}-\d{2}-\d{2}(?:-preview)?$/;
const REQUEST_TIMEOUT_MS = 20_000;

export type AzureOpenAIConfig = {
  endpoint: string;
  apiKey: string;
  chatDeployment: string;
  embedDeployment: string;
  apiVersion: string;
};

export type AzureOpenAIConfigResult =
  | { enabled: false; reason: 'flag_off' | 'missing_env' | 'invalid_env'; detail?: string }
  | { enabled: true; config: AzureOpenAIConfig };

type GetEnv = (name: string) => string | undefined;

function normalizeEndpoint(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.openai.azure.com') || url.username || url.password) {
    return null;
  }
  return `${url.origin}/`;
}

/**
 * Reads the provider's config. It's off unless the flag is exactly "true" and
 * every variable is set and well formed. Messages name variables, never values.
 */
export function readAzureOpenAIConfig(getEnv: GetEnv): AzureOpenAIConfigResult {
  if (getEnv(AI_FLAG)?.trim() !== 'true') {
    return { enabled: false, reason: 'flag_off' };
  }

  const missing = REQUIRED.filter((name) => !getEnv(name)?.trim());
  if (missing.length > 0) {
    return { enabled: false, reason: 'missing_env', detail: missing.join(', ') };
  }

  const endpoint = normalizeEndpoint(getEnv('AZURE_OPENAI_ENDPOINT')!.trim());
  if (!endpoint) {
    return { enabled: false, reason: 'invalid_env', detail: 'AZURE_OPENAI_ENDPOINT must be https://<resource>.openai.azure.com/' };
  }
  const chatDeployment = getEnv('AZURE_OPENAI_CHAT_DEPLOYMENT')!.trim();
  const embedDeployment = getEnv('AZURE_OPENAI_EMBED_DEPLOYMENT')!.trim();
  if (!DEPLOYMENT_PATTERN.test(chatDeployment) || !DEPLOYMENT_PATTERN.test(embedDeployment)) {
    return { enabled: false, reason: 'invalid_env', detail: 'AZURE_OPENAI_CHAT_DEPLOYMENT and AZURE_OPENAI_EMBED_DEPLOYMENT must be deployment names' };
  }
  const apiVersion = getEnv('AZURE_OPENAI_API_VERSION')?.trim() || DEFAULT_API_VERSION;
  if (!API_VERSION_PATTERN.test(apiVersion)) {
    return { enabled: false, reason: 'invalid_env', detail: 'AZURE_OPENAI_API_VERSION must look like 2024-10-21' };
  }

  return {
    enabled: true,
    config: {
      endpoint,
      apiKey: getEnv('AZURE_OPENAI_API_KEY')!.trim(),
      chatDeployment,
      embedDeployment,
      apiVersion,
    },
  };
}

/** A failed call. The message carries the HTTP status or a code, never the key or the response body. */
export class AzureOpenAIError extends Error {
  constructor(public readonly code: 'http_error' | 'bad_response' | 'refused' | 'request_failed', public readonly status?: number) {
    super(status ? `${code} (${status})` : code);
    this.name = 'AzureOpenAIError';
  }
}

export type ChatMessage = { role: 'system' | 'user'; content: string };

export type JsonSchemaFormat = {
  name: string;
  schema: Record<string, unknown>;
};

export type AzureOpenAIClient = {
  /** Chat completion constrained to a JSON schema; returns the parsed JSON for the caller to validate. */
  chatJson(messages: ChatMessage[], format: JsonSchemaFormat): Promise<unknown>;
  /** One embedding vector per input string. */
  embed(inputs: string[]): Promise<number[][]>;
};

export function createAzureOpenAIClient(config: AzureOpenAIConfig, fetchImpl: typeof fetch): AzureOpenAIClient {
  function deploymentUrl(deployment: string, operation: 'chat/completions' | 'embeddings'): string {
    const url = new URL(`openai/deployments/${encodeURIComponent(deployment)}/${operation}`, config.endpoint);
    url.searchParams.set('api-version', config.apiVersion);
    return url.toString();
  }

  async function post(url: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'api-key': config.apiKey },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new AzureOpenAIError('request_failed');
    }
    if (!response.ok) {
      throw new AzureOpenAIError('http_error', response.status);
    }
    try {
      const parsed: unknown = await response.json();
      if (typeof parsed !== 'object' || parsed === null) throw new Error('not an object');
      return parsed as Record<string, unknown>;
    } catch {
      throw new AzureOpenAIError('bad_response');
    }
  }

  return {
    async chatJson(messages, format) {
      const body = await post(deploymentUrl(config.chatDeployment, 'chat/completions'), {
        messages,
        temperature: 0,
        max_tokens: 400,
        response_format: {
          type: 'json_schema',
          json_schema: { name: format.name, strict: true, schema: format.schema },
        },
      });
      const choices = body.choices;
      const message = Array.isArray(choices) ? (choices[0] as { message?: { content?: unknown; refusal?: unknown } })?.message : undefined;
      if (message?.refusal) {
        throw new AzureOpenAIError('refused');
      }
      if (typeof message?.content !== 'string') {
        throw new AzureOpenAIError('bad_response');
      }
      try {
        return JSON.parse(message.content) as unknown;
      } catch {
        throw new AzureOpenAIError('bad_response');
      }
    },

    async embed(inputs) {
      const body = await post(deploymentUrl(config.embedDeployment, 'embeddings'), { input: inputs });
      const data = body.data;
      if (!Array.isArray(data) || data.length !== inputs.length) {
        throw new AzureOpenAIError('bad_response');
      }
      const ordered = [...data].sort((a: { index?: unknown }, b: { index?: unknown }) => (
        typeof a?.index === 'number' && typeof b?.index === 'number' ? a.index - b.index : 0
      ));
      return ordered.map((item: { embedding?: unknown }) => {
        if (!Array.isArray(item?.embedding) || !item.embedding.every((value) => typeof value === 'number')) {
          throw new AzureOpenAIError('bad_response');
        }
        return item.embedding as number[];
      });
    },
  };
}
