import { randomUUID } from 'node:crypto';
import { DomainError } from '../../domain/error.js';
import type { Database } from '../../platform/database.js';
import type { ProviderClient } from '../providers/simulator.client.js';
import { ensureAndLockAccounts, postJournal } from '../wallet/ledger.service.js';
import {
  DAILY_IRT_WITHDRAWAL_LIMIT,
  MIN_IRT_WITHDRAWAL,
  parsePositiveToman,
  tehranBusinessDate,
  toRial,
  validateIban,
} from '../wallet/money.js';

export type WithdrawalDeps = {
  db: Database;
  provider: ProviderClient;
};

export type WithdrawalRow = {
  id: string;
  user_id: string;
  currency: 'IRT' | 'USDT';
  amount: string;
  destination: string;
  request_id: string;
  business_date: string | Date;
  status: 'RESERVED' | 'SUBMITTING' | 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'NEEDS_REVIEW';
  provider_ref: string | null;
  attempts: number;
};

function normalizePayoutStatus(raw: string | undefined): 'SUCCEEDED' | 'FAILED' | 'PENDING' {
  const s = (raw ?? '').trim().toUpperCase();
  if (s === 'SUCCEEDED' || s === 'SUCCESS' || s === 'DONE' || s === 'COMPLETED' || s === 'PAID') return 'SUCCEEDED';
  if (s === 'FAILED' || s === 'FAIL' || s === 'REJECTED' || s === 'RETURNED' || s === 'CANCELED') return 'FAILED';
  return 'PENDING';
}

function formatDate(d: string | Date): string {
  return d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
}

export async function createWithdrawal(
  deps: WithdrawalDeps,
  input: { userId: string; currency: unknown; amount: unknown; destination: unknown },
) {
  if (input.currency !== 'IRT') throw new DomainError('UNSUPPORTED_CURRENCY');
  const destination = validateIban(input.destination);
  const amount = parsePositiveToman(input.amount);
  if (amount < MIN_IRT_WITHDRAWAL) throw new DomainError('BELOW_MINIMUM');

  const businessDate = tehranBusinessDate();
  const withdrawalId = randomUUID();
  const requestId = `wd_${withdrawalId.replace(/-/g, '')}`;

  await deps.db.withTransaction(async client => {
    const accounts = await ensureAndLockAccounts(client, [
      { owner: input.userId, currency: 'IRT', purpose: 'AVAILABLE' },
      { owner: input.userId, currency: 'IRT', purpose: 'RESERVED' },
    ]);
    const available = BigInt(accounts.get(`${input.userId}:IRT:AVAILABLE`)!.balance);
    if (available < amount) {
      throw new DomainError('INSUFFICIENT_FUNDS');
    }

    await client.query(
      `INSERT INTO daily_usage (user_id, business_date, currency, total_amount)
       VALUES ($1, $2::date, 'IRT', 0)
       ON CONFLICT (user_id, business_date, currency) DO NOTHING`,
      [input.userId, businessDate],
    );

    const usageRes = await client.query<{ total_amount: string }>(
      `SELECT total_amount FROM daily_usage
       WHERE user_id = $1 AND business_date = $2::date AND currency = 'IRT'
       FOR UPDATE`,
      [input.userId, businessDate],
    );
    const usedToday = BigInt(usageRes.rows[0]!.total_amount);
    if (usedToday + amount > DAILY_IRT_WITHDRAWAL_LIMIT) {
      throw new DomainError('DAILY_LIMIT_EXCEEDED');
    }

    await client.query(
      `UPDATE daily_usage
       SET total_amount = total_amount + $3
       WHERE user_id = $1 AND business_date = $2::date AND currency = 'IRT'`,
      [input.userId, businessDate, amount.toString()],
    );

    await postJournal(client, {
      currency: 'IRT',
      operationType: 'WITHDRAWAL',
      operationId: withdrawalId,
      postingKind: 'RESERVE',
      description: `Withdrawal reserve to ${destination}`,
      metadata: { withdrawalId, requestId, destination },
      lines: [
        { owner: input.userId, currency: 'IRT', purpose: 'AVAILABLE', amount: -amount },
        { owner: input.userId, currency: 'IRT', purpose: 'RESERVED', amount },
      ],
    });

    await client.query(
      `INSERT INTO withdrawals (id, user_id, currency, amount, destination, request_id, business_date, status, next_poll_at)
       VALUES ($1, $2, 'IRT', $3, $4, $5, $6::date, 'RESERVED', now() + interval '10 seconds')`,
      [withdrawalId, input.userId, amount.toString(), destination, requestId, businessDate],
    );
  }, { lockTimeoutMs: 5000, statementTimeoutMs: 10000 });

  const status = await submitOrPollWithdrawal(deps, {
    id: withdrawalId,
    user_id: input.userId,
    currency: 'IRT',
    amount: amount.toString(),
    destination,
    request_id: requestId,
    business_date: businessDate,
    status: 'RESERVED',
    provider_ref: null,
    attempts: 0,
  });

  return { withdrawalId, status };
}

export async function submitOrPollWithdrawal(deps: WithdrawalDeps, wd: WithdrawalRow): Promise<string> {
  try {
    let result;
    if (wd.status === 'RESERVED' || wd.status === 'SUBMITTING') {
      try {
        result = await deps.provider.submitPayout({
          requestId: wd.request_id,
          type: 'IBAN',
          destination: wd.destination,
          amount: toRial(BigInt(wd.amount)),
          currency: 'IRR',
        });
      } catch {
        result = await deps.provider.getPayout(wd.request_id);
      }
    } else {
      result = await deps.provider.getPayout(wd.request_id);
    }

    const outcome = normalizePayoutStatus(result.status);
    if (outcome === 'SUCCEEDED' || outcome === 'FAILED') {
      const applied = await applyPayoutOutcome(deps.db, wd.request_id, outcome, result.refId ?? result.trackingId);
      return applied.status;
    }

    await deps.db.query(
      `UPDATE withdrawals
       SET status = 'PENDING',
           attempts = attempts + 1,
           next_poll_at = now() + interval '10 seconds',
           locked_until = NULL,
           updated_at = now()
       WHERE id = $1 AND status IN ('RESERVED', 'SUBMITTING', 'PENDING')`,
      [wd.id],
    );
    return 'PENDING';
  } catch {
    await deps.db.query(
      `UPDATE withdrawals
       SET attempts = attempts + 1,
           next_poll_at = now() + (interval '10 seconds' * LEAST(attempts + 1, 12)),
           locked_until = NULL,
           updated_at = now()
       WHERE id = $1 AND status IN ('RESERVED', 'SUBMITTING', 'PENDING')`,
      [wd.id],
    ).catch(() => undefined);
    return wd.status;
  }
}

export async function applyPayoutOutcome(
  db: Database,
  requestId: string,
  outcome: 'SUCCEEDED' | 'FAILED',
  providerRef?: string,
) {
  return db.withTransaction(async client => {
    const res = await client.query<WithdrawalRow>(
      `SELECT id, user_id, currency, amount, destination, request_id, business_date, status, provider_ref, attempts
       FROM withdrawals
       WHERE request_id = $1
       FOR UPDATE`,
      [requestId],
    );
    const wd = res.rows[0];
    if (!wd) throw new DomainError('NOT_FOUND');

    if (wd.status === 'SUCCEEDED' || wd.status === 'FAILED' || wd.status === 'NEEDS_REVIEW') {
      return { withdrawalId: wd.id, status: wd.status };
    }

    const amount = BigInt(wd.amount);
    if (outcome === 'SUCCEEDED') {
      await postJournal(client, {
        currency: 'IRT',
        operationType: 'WITHDRAWAL',
        operationId: wd.id,
        postingKind: 'SETTLE',
        description: `Withdrawal settled (${providerRef ?? wd.request_id})`,
        metadata: { withdrawalId: wd.id, requestId: wd.request_id, providerRef: providerRef ?? null },
        lines: [
          { owner: wd.user_id, currency: 'IRT', purpose: 'RESERVED', amount: -amount },
          { owner: 'SYSTEM', currency: 'IRT', purpose: 'PAYOUT_CLEARING', amount },
        ],
      });

      await client.query(
        `UPDATE withdrawals
         SET status = 'SUCCEEDED',
             provider_ref = $2,
             next_poll_at = NULL,
             locked_until = NULL,
             updated_at = now()
         WHERE id = $1`,
        [wd.id, providerRef ?? null],
      );
      return { withdrawalId: wd.id, status: 'SUCCEEDED' };
    }

    await postJournal(client, {
      currency: 'IRT',
      operationType: 'WITHDRAWAL',
      operationId: wd.id,
      postingKind: 'RELEASE',
      description: `Withdrawal failed and released (${wd.request_id})`,
      metadata: { withdrawalId: wd.id, requestId: wd.request_id },
      lines: [
        { owner: wd.user_id, currency: 'IRT', purpose: 'RESERVED', amount: -amount },
        { owner: wd.user_id, currency: 'IRT', purpose: 'AVAILABLE', amount },
      ],
    });

    await client.query(
      `UPDATE daily_usage
       SET total_amount = GREATEST(0, total_amount - $3)
       WHERE user_id = $1 AND business_date = $2::date AND currency = 'IRT'`,
      [wd.user_id, formatDate(wd.business_date), amount.toString()],
    );

    await client.query(
      `UPDATE withdrawals
       SET status = 'FAILED',
           provider_ref = $2,
           failure_reason = 'PAYOUT_FAILED',
           next_poll_at = NULL,
           locked_until = NULL,
           updated_at = now()
       WHERE id = $1`,
      [wd.id, providerRef ?? null],
    );
    return { withdrawalId: wd.id, status: 'FAILED' };
  });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function getWithdrawalStatus(db: Database, withdrawalId: string) {
  if (!UUID_RE.test(withdrawalId)) throw new DomainError('NOT_FOUND');
  const res = await db.query<{ id: string; status: string }>(
    `SELECT id, status FROM withdrawals WHERE id = $1`,
    [withdrawalId],
  );
  if (!res.rows[0]) throw new DomainError('NOT_FOUND');
  return {
    withdrawalId: res.rows[0].id,
    status: res.rows[0].status,
  };
}
