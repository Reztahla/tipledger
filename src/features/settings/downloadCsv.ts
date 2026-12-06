/**
 * Saves a CSV to this device through a temporary link; nothing is uploaded.
 * Returns false, saving nothing, when `signal` has been aborted.
 */
export function downloadCsv(csv: string, filename: string, options: { signal?: AbortSignal } = {}): boolean {
  if (options.signal?.aborted) {
    return false;
  }
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(objectUrl);
  return true;
}
