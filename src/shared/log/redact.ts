export const SENSITIVE_KEYS = new Set([
  'password',
  'token',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'authorization',
  'cookie',
  'set-cookie',
  'secret',
  'apikey',
  'api_key',
  'cardnumber',
  'cvv',
  'pan',
  'pin',
]);

const MAX_DEPTH = 6;

export function errorRecord(err: Error, depth = 0): Record<string, unknown> {
  if (depth > 4) return { message: '[MaxDepth]' };
  const cause = (err as { cause?: unknown }).cause;
  const driver = err as {
    code?: unknown;
    constraint?: unknown;
    table?: unknown;
    schema?: unknown;
    routine?: unknown;
    severity?: unknown;
  };
  const record: Record<string, unknown> = {
    type: err.name,
    message: err.message,
    stack: err.stack,
  };
  if ('code' in err && typeof (err as { code?: unknown }).code === 'string' && (err as { code: string }).code.includes('.')) {
    record.code = (err as { code: string }).code;
  }
  if ('category' in err && typeof (err as { category?: unknown }).category === 'string') {
    record.category = (err as { category: string }).category;
  }
  if ('statusCode' in err && typeof (err as { statusCode?: unknown }).statusCode === 'number') {
    record.status = (err as { statusCode: number }).statusCode;
  }
  if (typeof driver.code === 'string' && !driver.code.includes('.')) record.driverCode = driver.code;
  if (typeof driver.constraint === 'string') record.constraint = driver.constraint;
  if (typeof driver.table === 'string') record.table = driver.table;
  if (typeof driver.schema === 'string') record.schema = driver.schema;
  if (typeof driver.routine === 'string') record.routine = driver.routine;
  if (typeof driver.severity === 'string') record.severity = driver.severity;
  if (cause instanceof Error) record.cause = errorRecord(cause, depth + 1);
  else if (cause !== undefined) record.cause = redactDeep(cause, depth + 1);
  return record;
}

export function redactDeep(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value instanceof Error) return errorRecord(value, depth);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `[Buffer ${value.length} bytes]`;
  if (seen.has(value)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '[MaxDepth]';
  seen.add(value);
  const out = Array.isArray(value)
    ? value.map(item => redactDeep(item, depth + 1, seen))
    : Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      SENSITIVE_KEYS.has(key.toLowerCase()) ? '[Redacted]' : redactDeep(item, depth + 1, seen),
    ]));
  seen.delete(value);
  return out;
}
