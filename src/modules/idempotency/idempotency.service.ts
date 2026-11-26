import { createHash } from 'node:crypto';
import { DomainError } from '../../domain/error.js';
import type { Database } from '../../platform/database.js';

export type IdempotencyResult<T> = {
  statusCode: number;
  body: T;
  replayed: boolean;
};

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

export function hashRequestPayload(payload: unknown): string {
  return createHash('sha256').update(stableStringify(payload)).digest('hex');
}

export function requireIdempotencyKey(headerValue: unknown): string {
  if (typeof headerValue !== 'string' || headerValue.trim().length === 0 || headerValue.length > 128) {
    throw new DomainError('IDEMPOTENCY_KEY_REQUIRED');
  }
  return headerValue.trim();
}

export async function withIdempotency<T>(
  db: Database,
  endpoint: string,
  key: string,
  payload: unknown,
  handler: () => Promise<{ statusCode: number; body: T }>,
): Promise<IdempotencyResult<T>> {
  const requestHash = hashRequestPayload(payload);

  const existing = await db.withTransaction(async client => {
    const inserted = await client.query<{ endpoint: string }>(
      `INSERT INTO idempotency_keys (endpoint, key, request_hash, status)
       VALUES ($1, $2, $3, 'IN_PROGRESS')
       ON CONFLICT (endpoint, key) DO NOTHING
       RETURNING endpoint`,
      [endpoint, key, requestHash],
    );
    if (inserted.rowCount && inserted.rowCount > 0) return null;

    const found = await client.query<{
      request_hash: string;
      status: 'IN_PROGRESS' | 'COMPLETED';
      response_status: number | null;
      response_body: T | null;
    }>(
      `SELECT request_hash, status, response_status, response_body
       FROM idempotency_keys
       WHERE endpoint = $1 AND key = $2`,
      [endpoint, key],
    );
    return found.rows[0] ?? null;
  });

  if (existing) {
    if (existing.request_hash !== requestHash) {
      throw new DomainError('IDEMPOTENCY_KEY_REUSED');
    }
    if (existing.status === 'IN_PROGRESS') {
      throw new DomainError('IDEMPOTENCY_IN_PROGRESS');
    }
    return {
      statusCode: existing.response_status ?? 200,
      body: existing.response_body as T,
      replayed: true,
    };
  }

  try {
    const result = await handler();
    await db.query(
      `UPDATE idempotency_keys
       SET status = 'COMPLETED',
           response_status = $3,
           response_body = $4::jsonb,
           updated_at = now()
       WHERE endpoint = $1 AND key = $2`,
      [endpoint, key, result.statusCode, JSON.stringify(result.body)],
    );
    return { ...result, replayed: false };
  } catch (error) {
    await db.query(
      `DELETE FROM idempotency_keys
       WHERE endpoint = $1 AND key = $2 AND status = 'IN_PROGRESS'`,
      [endpoint, key],
    ).catch(() => undefined);
    throw error;
  }
}
