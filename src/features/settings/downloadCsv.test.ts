import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadCsv } from './downloadCsv';

describe('downloadCsv', () => {
  const createObjectURL = vi.fn(() => 'blob:synthetic');
  const revokeObjectURL = vi.fn();
  let click: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }));
    click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  });
  afterEach(() => {
    click.mockRestore();
    vi.unstubAllGlobals();
  });

  it('saves the file through a temporary link and cleans up', () => {
    expect(downloadCsv('a,b\n1,2\n', 'synthetic.csv')).toBe(true);
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(click).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:synthetic');
    expect(document.querySelector('a[download]')).toBeNull();
  });

  it('saves when given a live signal', () => {
    expect(downloadCsv('a\n', 'synthetic.csv', { signal: new AbortController().signal })).toBe(true);
    expect(click).toHaveBeenCalledOnce();
  });

  it('saves nothing once the signal is aborted', () => {
    const controller = new AbortController();
    controller.abort();
    expect(downloadCsv('a\n', 'synthetic.csv', { signal: controller.signal })).toBe(false);
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });
});
