import { spawnSync } from 'node:child_process';

type SupabaseStatus = Record<string, unknown>;

function localPublicKey(): string {
  const status = spawnSync('npx', ['supabase', 'status', '--output', 'json'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (status.status !== 0) {
    throw new Error('Local Supabase must be running before E2E tests can start.');
  }

  let parsed: SupabaseStatus;
  try {
    parsed = JSON.parse(status.stdout) as SupabaseStatus;
  } catch {
    throw new Error('Local Supabase status did not contain valid JSON.');
  }

  const key = parsed.PUBLISHABLE_KEY ?? parsed.publishable_key ?? parsed['Publishable key'] ?? parsed.ANON_KEY ?? parsed.anon_key;
  if (typeof key !== 'string' || key.length < 20) {
    throw new Error('Local Supabase did not provide a public client key.');
  }
  return key;
}

const publicKey = localPublicKey();
const playwright = spawnSync('npx', ['playwright', 'test', ...process.argv.slice(2)], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    E2E_INBUCKET_URL: process.env.E2E_INBUCKET_URL ?? 'http://127.0.0.1:54324',
    E2E_SUPABASE_URL: process.env.E2E_SUPABASE_URL ?? 'http://127.0.0.1:54321',
    VITE_SUPABASE_PUBLISHABLE_KEY: publicKey,
    VITE_SUPABASE_URL: process.env.E2E_SUPABASE_URL ?? 'http://127.0.0.1:54321',
  },
  stdio: 'inherit',
});

if (playwright.error) {
  throw playwright.error;
}
process.exit(playwright.status ?? 1);
