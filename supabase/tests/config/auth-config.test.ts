import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const config = readFileSync(resolve(process.cwd(), 'supabase/config.toml'), 'utf8');

// Table and array-of-tables headers, quoted or spaced keys, dotted keys and
// inline tables.
const REMOTES_DECLARATION = /^\s*\[{0,2}\s*["']?remotes["']?\s*[.\]=]/m;

function booleanSetting(section: string, key: string) {
  const sectionStart = config.indexOf(`[${section}]`);
  const sectionEnd = config.indexOf('\n[', sectionStart + 1);
  const sectionContents = config.slice(sectionStart, sectionEnd === -1 ? undefined : sectionEnd);
  return sectionContents.match(new RegExp(`^\\s*${key}\\s*=\\s*(true|false)\\s*$`, 'm'))?.[1];
}

describe('Supabase configuration', () => {
  it('blocks public signup while keeping invited email OTP login enabled', () => {
    expect({
      auth: booleanSetting('auth', 'enable_signup'),
      email: booleanSetting('auth.email', 'enable_signup'),
    }).toEqual({ auth: 'false', email: 'true' });
  });

  it('declares no remote project, so merges never push these local settings to production', () => {
    expect(config).not.toMatch(REMOTES_DECLARATION);
  });

  it.each([
    '[remotes.production]',
    '[[remotes]]',
    '[ "remotes".production ]',
    "['remotes'.production]",
    'remotes.production.project_id = "x"',
    'remotes = { production = { project_id = "x" } }',
  ])('recognizes %s as a remotes declaration', (line) => {
    expect(`project_id = "x"\n${line}\n`).toMatch(REMOTES_DECLARATION);
  });

  it('does not mistake a comment or a similar key for a remotes declaration', () => {
    expect("# Don't declare a remotes block\nremotes_note = true\n").not.toMatch(REMOTES_DECLARATION);
  });
});
