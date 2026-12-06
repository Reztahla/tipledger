import { describe, expect, it } from 'vitest';
import { parseEnv } from './env';

describe('parseEnv', () => {
  it('reports the missing public Supabase configuration deterministically', () => {
    expect(() => parseEnv({})).toThrow(
      'Supabase client configuration is invalid: VITE_SUPABASE_URL is required. VITE_SUPABASE_PUBLISHABLE_KEY is required.',
    );
  });

  it('accepts only the public URL and publishable key', () => {
    expect(
      parseEnv({
        VITE_SUPABASE_URL: 'http://127.0.0.1:54321',
        VITE_SUPABASE_PUBLISHABLE_KEY: 'local-publishable-key-12345',
      }),
    ).toEqual({
      VITE_SUPABASE_URL: 'http://127.0.0.1:54321',
      VITE_SUPABASE_PUBLISHABLE_KEY: 'local-publishable-key-12345',
    });
  });
});
