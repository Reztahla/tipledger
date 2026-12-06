// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import fixtureText from './fixtures/shift-notes.json?raw';
import { runSuggestShift, type SuggestShiftDeps } from './suggestShiftCommand';

const ENABLED: Record<string, string> = {
  TIPLEDGER_AI_SANDBOX_ENABLED: 'true',
  AZURE_OPENAI_ENDPOINT: 'https://example-sandbox.openai.azure.com/',
  AZURE_OPENAI_API_KEY: 'fake-key-for-tests-only-0000',
  AZURE_OPENAI_CHAT_DEPLOYMENT: 'gpt-4.1-mini',
  AZURE_OPENAI_EMBED_DEPLOYMENT: 'text-embedding-3-small',
};

function setup(
  env: Record<string, string | undefined>,
  argv = ['node', 'cli.ts', '--fixture', 'simple'],
  fixtures = fixtureText,
  now?: () => Date,
) {
  const output: string[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ choices: [{ message: { content: JSON.stringify({
    workDate: '2026-03-09', start: '17:00', end: '23:30', role: null, segments: null, dueBack: '212.40', cash: '35', deduction: null,
  }) } }] }));
  const readFixtures = vi.fn(async () => fixtures);
  const deps: SuggestShiftDeps = {
    argv,
    getEnv: (name) => env[name],
    fetch: fetchImpl,
    readFixtures,
    write: (text) => output.push(text),
    now,
  };
  return { deps, output, fetchImpl, readFixtures };
}

describe('runSuggestShift', () => {
  it('with the flag off, says so and makes no network call', async () => {
    const { deps, output, fetchImpl, readFixtures } = setup({ ...ENABLED, TIPLEDGER_AI_SANDBOX_ENABLED: undefined });
    await runSuggestShift(deps);
    expect(output.join('')).toContain('Azure OpenAI is off (flag_off)');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(readFixtures).not.toHaveBeenCalled();
  });

  it('with env missing, names the variables and makes no network call', async () => {
    const { deps, output, fetchImpl } = setup({ TIPLEDGER_AI_SANDBOX_ENABLED: 'true' });
    await runSuggestShift(deps);
    expect(output.join('')).toContain('missing_env: AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_KEY');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['CI', 'VERCEL'])('refuses to run when %s is set', async (name) => {
    const { deps, fetchImpl } = setup({ ...ENABLED, [name]: '1' });
    await expect(runSuggestShift(deps)).rejects.toThrow('developer computer');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('requires a fixture id and accepts only ids in the fixture file', async () => {
    await expect(runSuggestShift(setup(ENABLED, ['node', 'cli.ts']).deps)).rejects.toThrow('--fixture');
    const unknown = setup(ENABLED, ['node', 'cli.ts', '--fixture', 'Worked 5-11 owed 200']);
    await expect(runSuggestShift(unknown.deps)).rejects.toThrow('No fixture');
    expect(unknown.fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a fixture file that is not marked synthetic', async () => {
    const { deps, fetchImpl } = setup(ENABLED, undefined, JSON.stringify({ notes: [{ id: 'simple', today: '2026-03-10', note: 'n' }] }));
    await expect(runSuggestShift(deps)).rejects.toThrow('synthetic');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('prints the suggestion for a synthetic fixture', async () => {
    const { deps, output, fetchImpl } = setup(ENABLED);
    await runSuggestShift(deps);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const printed = JSON.parse(output.join(''));
    expect(printed).toMatchObject({ fixture: 'simple', suggestion: { kind: 'suggestion', fields: { dueBack: '212.40', cash: '35' } } });
  });

  it('defaults today via edmontonToday when a fixture omits an explicit date', async () => {
    // 2026-11-15 05:30 UTC is 2026-11-14 23:30 in Alberta's fixed UTC-6 zone.
    const beforeMidnight = setup(
      ENABLED,
      ['node', 'cli.ts', '--fixture', 'relative-no-date'],
      fixtureText,
      () => new Date('2026-11-15T05:30:00.000Z'),
    );
    await runSuggestShift(beforeMidnight.deps);
    const firstBody = JSON.parse(String(beforeMidnight.fetchImpl.mock.calls[0][1]?.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(firstBody.messages[1].content).toContain('Today is 2026-11-14.');

    // 2026-11-15 06:30 UTC is 2026-11-15 00:30 in Alberta's fixed UTC-6 zone.
    const afterMidnight = setup(
      ENABLED,
      ['node', 'cli.ts', '--fixture', 'relative-no-date'],
      fixtureText,
      () => new Date('2026-11-15T06:30:00.000Z'),
    );
    await runSuggestShift(afterMidnight.deps);
    const secondBody = JSON.parse(String(afterMidnight.fetchImpl.mock.calls[0][1]?.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(secondBody.messages[1].content).toContain('Today is 2026-11-15.');
  });
});
