/**
 * The ai:suggest-shift command. It reads a synthetic note from
 * tools/ai/fixtures/shift-notes.json by id and prints a suggestion. It takes no
 * free text, so a real note can't be sent to the US-region sandbox by accident,
 * and with the flag off or env missing it exits before any network call.
 */
import { edmontonToday } from '../../src/domain/edmontonTime';
import { AI_FLAG, createAzureOpenAIClient, readAzureOpenAIConfig } from './azureOpenAI';
import { suggestShiftFromNote } from './shiftNoteSuggestion';

type FixtureFile = { synthetic?: unknown; notes?: Array<{ id: string; today?: string; note: string }> };

export type SuggestShiftDeps = {
  argv: string[];
  getEnv: (name: string) => string | undefined;
  fetch: typeof fetch;
  readFixtures: () => Promise<string>;
  write: (text: string) => void;
  now?: () => Date;
};

export async function runSuggestShift(deps: SuggestShiftDeps): Promise<void> {
  if (deps.getEnv('VERCEL') || deps.getEnv('CI')) {
    throw new Error('The Azure OpenAI sandbox command runs only on a developer computer.');
  }
  const index = deps.argv.indexOf('--fixture');
  const id = index >= 0 ? deps.argv[index + 1] : undefined;
  if (!id) {
    throw new Error('--fixture <id> is required; ids are in tools/ai/fixtures/shift-notes.json');
  }

  const result = readAzureOpenAIConfig(deps.getEnv);
  if (!result.enabled) {
    deps.write(`Azure OpenAI is off (${result.reason}${result.detail ? `: ${result.detail}` : ''}). Set ${AI_FLAG}=true and the AZURE_OPENAI_* variables in .env.local.\n`);
    return;
  }

  const fixtures = JSON.parse(await deps.readFixtures()) as FixtureFile;
  if (fixtures.synthetic !== true || !Array.isArray(fixtures.notes)) {
    throw new Error('The fixture file must be marked synthetic.');
  }
  const fixture = fixtures.notes.find((item) => item.id === id);
  if (!fixture) {
    throw new Error(`No fixture with id ${id}.`);
  }

  const client = createAzureOpenAIClient(result.config, deps.fetch);
  const today = fixture.today ?? edmontonToday(deps.now?.());
  const suggestion = await suggestShiftFromNote(client, { note: fixture.note, today });
  deps.write(`${JSON.stringify({ fixture: fixture.id, note: fixture.note, suggestion }, null, 2)}\n`);
}
