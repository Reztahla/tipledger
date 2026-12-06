import { bindMount } from './mounts';

describe('bind mounts', () => {
  it('quote the source, so a path with spaces, commas or quotes stays one value', () => {
    expect(bindMount('/Users/owner/Library/Application Support/a,b"c/.restore-x', '/restore', 'readonly')).toEqual([
      '--mount', 'type=bind,"source=/Users/owner/Library/Application Support/a,b""c/.restore-x",target=/restore,readonly',
    ]);
  });

  it('are writable only when asked', () => {
    expect(bindMount('/private/work/.run-x', '/backup', 'writable')).toEqual([
      '--mount', 'type=bind,"source=/private/work/.run-x",target=/backup',
    ]);
  });
});
