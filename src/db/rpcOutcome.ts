function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isStaleShiftRpcCode(code: unknown): boolean {
  return code === '40001' || code === 'PT409';
}

export function isOutdatedClientRpcCode(code: unknown): boolean {
  return code === 'PT426';
}

/** Only a recognized API/database rejection settles the outcome of a write. */
export function isDefinitiveRpcRejection(result: unknown): boolean {
  if (!isRecord(result) || !isRecord(result.error)) return false;
  const { code } = result.error;
  const status = result.status ?? result.error.status;
  // PostgREST maps PostgreSQL serialization/version conflicts (40001) to HTTP 500.
  if (status === 500 && code === '40001') return true;
  if (status === 409 && code === 'PT409') return true;
  if (status === 426 && code === 'PT426') return true;
  // The SDK uses status 0 and an empty code when fetch fails. A gateway
  // timeout can also arrive after the database committed the command.
  if (typeof status === 'number' && (status < 400 || status >= 500 || status === 408 || status === 429)) {
    return false;
  }
  return typeof code === 'string' && /^(?:[0-9A-Z]{5}|PGRST[0-9A-Z]{3})$/.test(code);
}
