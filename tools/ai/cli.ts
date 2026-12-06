/// <reference types="node" />
/**
 * Developer-only sandbox CLI: npm run ai:suggest-shift -- --fixture simple
 * Synthetic fixtures only.
 */
import { readFile } from 'node:fs/promises';
import { runSuggestShift } from './suggestShiftCommand';

runSuggestShift({
  argv: process.argv,
  getEnv: (name) => process.env[name],
  fetch,
  readFixtures: () => readFile(new URL('./fixtures/shift-notes.json', import.meta.url), 'utf8'),
  write: (text) => process.stdout.write(text),
}).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'failed'}\n`);
  process.exitCode = 1;
});
