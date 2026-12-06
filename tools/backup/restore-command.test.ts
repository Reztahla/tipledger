// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { runRestoreCommand } from './restore';

it('runs cleanup in its own process group, away from terminal interrupts', async () => {
  const group = (pid: string) => execFileSync('/bin/ps', ['-o', 'pgid=', '-p', pid], { encoding: 'utf8' }).trim();
  const script = "console.log(process.pid); console.log(require('node:child_process').execFileSync('/bin/ps', ['-o','pgid=','-p',String(process.pid)], {encoding:'utf8'}).trim())";

  const ordinary = (await runRestoreCommand(process.execPath, ['-e', script])).trim().split('\n');
  const [pid, cleanupGroup] = (await runRestoreCommand(process.execPath, ['-e', script], { shielded: true })).trim().split('\n');

  expect(ordinary[1]).toBe(group(String(process.pid)));
  expect(cleanupGroup).toBe(pid);
});
