import { z } from 'zod';

const EnvSchema = z.object({
  VITE_SUPABASE_URL: z.string().url(),
  VITE_SUPABASE_PUBLISHABLE_KEY: z.string().min(20),
});

export type ClientEnv = z.infer<typeof EnvSchema>;

const configurationMessages: Record<keyof ClientEnv, Record<string, string>> = {
  VITE_SUPABASE_URL: {
    invalid_format: 'VITE_SUPABASE_URL must be a valid URL.',
    invalid_type: 'VITE_SUPABASE_URL is required.',
  },
  VITE_SUPABASE_PUBLISHABLE_KEY: {
    too_small: 'VITE_SUPABASE_PUBLISHABLE_KEY must be at least 20 characters.',
    invalid_type: 'VITE_SUPABASE_PUBLISHABLE_KEY is required.',
  },
};

export function parseEnv(input: unknown): ClientEnv {
  const parsed = EnvSchema.safeParse(input);

  if (parsed.success) {
    return parsed.data;
  }

  const messages = parsed.error.issues.map((issue) => {
    const field = issue.path[0] as keyof ClientEnv | undefined;
    return field && configurationMessages[field]?.[issue.code]
      ? configurationMessages[field][issue.code]
      : `Invalid ${String(field ?? 'Supabase client configuration')}.`;
  });

  throw new Error(`Supabase client configuration is invalid: ${messages.join(' ')}`);
}

export const env = parseEnv(import.meta.env);
