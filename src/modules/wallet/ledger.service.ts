import type { PoolClient } from 'pg';
import { DomainError } from '../../domain/error.js';
import type { Database } from '../../platform/database.js';

export type Currency = 'IRT' | 'USDT';
export type AccountPurpose =
  | 'AVAILABLE'
  | 'RESERVED'
  | 'PSP_CLEARING'
  | 'PAYOUT_CLEARING'
  | 'ADJUSTMENT_OFFSET'
  | 'FEE_REVENUE';

export type JournalLine = {
  owner: string;
  currency: Currency;
  purpose: AccountPurpose;
  amount: bigint;
};

export type PostJournalInput = {
  currency: Currency;
  operationType: string;
  operationId: string;
  postingKind: string;
  description?: string;
  metadata?: Record<string, unknown>;
  lines: JournalLine[];
};

type AccountRow = {
  id: string;
  owner: string;
  currency: Currency;
  purpose: AccountPurpose;
  balance: string;
};

function accountKey(owner: string, currency: Currency, purpose: AccountPurpose) {
  return `${owner}:${currency}:${purpose}`;
}

export async function ensureAndLockAccounts(
  client: PoolClient,
  specs: Array<{ owner: string; currency: Currency; purpose: AccountPurpose }>,
): Promise<Map<string, AccountRow>> {
  const unique = new Map<string, { owner: string; currency: Currency; purpose: AccountPurpose }>();
  for (const spec of specs) {
    unique.set(accountKey(spec.owner, spec.currency, spec.purpose), spec);
  }
  const ordered = [...unique.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, spec]) => spec);

  const locked = new Map<string, AccountRow>();
  for (const spec of ordered) {
    await client.query(
      `INSERT INTO accounts (owner, currency, purpose)
       VALUES ($1, $2, $3)
       ON CONFLICT (owner, currency, purpose) DO NOTHING`,
      [spec.owner, spec.currency, spec.purpose],
    );
    const res = await client.query<AccountRow>(
      `SELECT id, owner, currency, purpose, balance
       FROM accounts
       WHERE owner = $1 AND currency = $2 AND purpose = $3
       FOR UPDATE`,
      [spec.owner, spec.currency, spec.purpose],
    );
    const row = res.rows[0];
    if (!row) throw new Error(`Failed to lock account ${accountKey(spec.owner, spec.currency, spec.purpose)}`);
    locked.set(accountKey(spec.owner, spec.currency, spec.purpose), row);
  }
  return locked;
}

export async function postJournal(client: PoolClient, input: PostJournalInput): Promise<{ journalId: string; duplicate: boolean }> {
  if (input.lines.length < 2) {
    throw new Error('Journal must contain at least two lines');
  }
  let sum = 0n;
  for (const line of input.lines) {
    if (line.currency !== input.currency) {
      throw new Error('All journal lines must share the same currency');
    }
    if (line.amount === 0n) {
      throw new DomainError('INVALID_AMOUNT');
    }
    sum += line.amount;
  }
  if (sum !== 0n) {
    throw new Error(`Unbalanced journal: sum=${sum.toString()}`);
  }

  const accounts = await ensureAndLockAccounts(
    client,
    input.lines.map(l => ({ owner: l.owner, currency: l.currency, purpose: l.purpose })),
  );

  const insertedJournal = await client.query<{ id: string }>(
    `INSERT INTO journals (currency, operation_type, operation_id, posting_kind, description, metadata)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)
     ON CONFLICT (operation_type, operation_id, posting_kind) DO NOTHING
     RETURNING id`,
    [
      input.currency,
      input.operationType,
      input.operationId,
      input.postingKind,
      input.description ?? null,
      JSON.stringify(input.metadata ?? {}),
    ],
  );

  if (!insertedJournal.rows[0]) {
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM journals
       WHERE operation_type = $1 AND operation_id = $2 AND posting_kind = $3`,
      [input.operationType, input.operationId, input.postingKind],
    );
    return { journalId: existing.rows[0]!.id, duplicate: true };
  }

  const journalId = insertedJournal.rows[0].id;
  const deltas = new Map<string, bigint>();

  for (const line of input.lines) {
    const acc = accounts.get(accountKey(line.owner, line.currency, line.purpose))!;
    deltas.set(acc.id, (deltas.get(acc.id) ?? 0n) + line.amount);
    await client.query(
      `INSERT INTO entries (journal_id, account_id, amount)
       VALUES ($1, $2, $3)`,
      [journalId, acc.id, line.amount.toString()],
    );
  }

  for (const [accountId, delta] of deltas.entries()) {
    const acc = [...accounts.values()].find(a => a.id === accountId)!;
    const nextBalance = BigInt(acc.balance) + delta;
    if (acc.owner !== 'SYSTEM' && (acc.purpose === 'AVAILABLE' || acc.purpose === 'RESERVED') && nextBalance < 0n) {
      throw new DomainError('INSUFFICIENT_FUNDS');
    }
    await client.query(
      `UPDATE accounts SET balance = balance + $2 WHERE id = $1`,
      [accountId, delta.toString()],
    );
  }

  return { journalId, duplicate: false };
}

export async function getWalletBalances(db: Database, userId: string) {
  await db.withTransaction(async client => {
    await ensureAndLockAccounts(client, [{ owner: userId, currency: 'IRT', purpose: 'AVAILABLE' }]);
  });

  const res = await db.query<{ currency: Currency; purpose: AccountPurpose; balance: string }>(
    `SELECT currency, purpose, balance
     FROM accounts
     WHERE owner = $1 AND purpose IN ('AVAILABLE', 'RESERVED')`,
    [userId],
  );

  const byCurrency = new Map<Currency, { available: string; reserved: string }>();
  byCurrency.set('IRT', { available: '0', reserved: '0' });

  for (const row of res.rows) {
    const current = byCurrency.get(row.currency) ?? { available: '0', reserved: '0' };
    if (row.purpose === 'AVAILABLE') current.available = row.balance;
    if (row.purpose === 'RESERVED') current.reserved = row.balance;
    byCurrency.set(row.currency, current);
  }

  return {
    userId,
    balances: [...byCurrency.entries()].map(([currency, bal]) => ({
      currency,
      available: bal.available,
      reserved: bal.reserved,
    })),
  };
}

type CursorPayload = { createdAt: string; id: string };

function encodeCursor(cursor: CursorPayload): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): CursorPayload | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<CursorPayload>;
    if (typeof parsed.createdAt === 'string' && typeof parsed.id === 'string' && /^\d+$/.test(parsed.id)) {
      return { createdAt: parsed.createdAt, id: parsed.id };
    }
    return null;
  } catch {
    return null;
  }
}

export async function getLedgerHistory(
  db: Database,
  userId: string,
  options: { limit?: number; cursor?: string },
) {
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
  const decoded = options.cursor ? decodeCursor(options.cursor) : null;

  const params: unknown[] = [userId, limit + 1];
  let cursorClause = '';
  if (decoded) {
    params.push(decoded.createdAt, decoded.id);
    cursorClause = `AND (e.created_at, e.id) < ($3::timestamptz, $4::bigint)`;
  }

  const res = await db.query<{
    id: string;
    journal_id: string;
    purpose: AccountPurpose;
    currency: Currency;
    amount: string;
    operation_type: string;
    operation_id: string;
    posting_kind: string;
    description: string | null;
    created_at: Date;
  }>(
    `SELECT e.id::text AS id,
            e.journal_id,
            a.purpose,
            j.currency,
            e.amount::text AS amount,
            j.operation_type,
            j.operation_id,
            j.posting_kind,
            j.description,
            e.created_at
     FROM entries e
     JOIN accounts a ON a.id = e.account_id
     JOIN journals j ON j.id = e.journal_id
     WHERE a.owner = $1
       AND a.purpose = 'AVAILABLE'
       ${cursorClause}
     ORDER BY e.created_at DESC, e.id DESC
     LIMIT $2`,
    params,
  );

  const hasMore = res.rows.length > limit;
  const rows = hasMore ? res.rows.slice(0, limit) : res.rows;
  const last = rows[rows.length - 1];

  return {
    items: rows.map(r => ({
      id: r.id,
      journalId: r.journal_id,
      currency: r.currency,
      amount: r.amount,
      operationType: r.operation_type,
      operationId: r.operation_id,
      postingKind: r.posting_kind,
      description: r.description,
      createdAt: r.created_at.toISOString(),
    })),
    nextCursor: hasMore && last
      ? encodeCursor({ createdAt: last.created_at.toISOString(), id: last.id })
      : null,
  };
}
