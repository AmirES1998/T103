import { randomUUID } from 'node:crypto';
import { DomainError } from '../../domain/error.js';
import type { Database } from '../../platform/database.js';
import type { ProviderClient } from '../providers/simulator.client.js';
import { postJournal } from '../wallet/ledger.service.js';
import { parsePositiveToman, toRial } from '../wallet/money.js';

export type DepositDeps = {
  db: Database;
  provider: ProviderClient;
  publicBaseUrl: string;
  pspAmountUnit: 'IRR' | 'IRT';
};

export type DepositRow = {
  id: string;
  user_id: string;
  amount: string;
  status: 'CREATED' | 'AWAITING_PAYMENT' | 'VERIFYING' | 'SUCCEEDED' | 'FAILED' | 'NEEDS_REVIEW';
  psp_token: string | null;
  payment_url: string | null;
  psp_ref_id: string | null;
  attempts: number;
};

function toPspAmount(toman: bigint, unit: 'IRR' | 'IRT'): string {
  return unit === 'IRR' ? toRial(toman) : toman.toString();
}

function normalizePspStatus(raw: string | undefined): 'SUCCEEDED' | 'FAILED' | 'PENDING' {
  const s = (raw ?? '').trim().toUpperCase();
  if (s === 'SUCCEEDED' || s === 'SUCCESS' || s === 'PAID' || s === 'VERIFIED' || s === 'ALREADY_VERIFIED') {
    return 'SUCCEEDED';
  }
  if (s === 'FAILED' || s === 'FAIL' || s === 'CANCELED' || s === 'CANCELLED' || s === 'EXPIRED') return 'FAILED';
  return 'PENDING';
}

export async function createDeposit(deps: DepositDeps, userId: string, rawAmount: unknown) {
  const amount = parsePositiveToman(rawAmount);
  const depositId = randomUUID();

  await deps.db.query(
    `INSERT INTO deposits (id, user_id, amount, status)
     VALUES ($1, $2, $3, 'CREATED')`,
    [depositId, userId, amount.toString()],
  );

  try {
    const psp = await deps.provider.createPspPayment({
      amount: toPspAmount(amount, deps.pspAmountUnit),
      callbackUrl: `${deps.publicBaseUrl}/webhooks/psp`,
      orderId: depositId,
    });

    await deps.db.query(
      `UPDATE deposits
       SET status = 'AWAITING_PAYMENT',
           psp_token = $2,
           payment_url = $3,
           next_poll_at = now() + interval '15 seconds',
           updated_at = now()
       WHERE id = $1`,
      [depositId, psp.token, psp.paymentUrl],
    );

    return {
      depositId,
      status: 'AWAITING_PAYMENT' as const,
      paymentUrl: psp.paymentUrl,
    };
  } catch (error) {
    await deps.db.query(
      `UPDATE deposits
       SET status = 'FAILED',
           failure_reason = 'PSP_CREATE_FAILED',
           updated_at = now()
       WHERE id = $1 AND status = 'CREATED'`,
      [depositId],
    ).catch(() => undefined);
    throw error;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function getDepositStatus(db: Database, depositId: string) {
  if (!UUID_RE.test(depositId)) throw new DomainError('NOT_FOUND');
  const res = await db.query<{ id: string; status: string }>(
    `SELECT id, status FROM deposits WHERE id = $1`,
    [depositId],
  );
  if (!res.rows[0]) throw new DomainError('NOT_FOUND');
  return {
    depositId: res.rows[0].id,
    status: res.rows[0].status,
  };
}

export async function verifyAndSettleDeposit(deps: DepositDeps, depositId: string) {
  const current = await deps.db.query<DepositRow>(
    `SELECT id, user_id, amount, status, psp_token, payment_url, psp_ref_id, attempts
     FROM deposits WHERE id = $1`,
    [depositId],
  );
  const dep = current.rows[0];
  if (!dep) throw new DomainError('NOT_FOUND');
  if (dep.status === 'SUCCEEDED' || dep.status === 'FAILED' || dep.status === 'NEEDS_REVIEW') {
    return { depositId: dep.id, status: dep.status };
  }
  if (!dep.psp_token) {
    return { depositId: dep.id, status: dep.status };
  }

  let verified: Awaited<ReturnType<ProviderClient['verifyPspPayment']>>;
  try {
    verified = await deps.provider.verifyPspPayment(dep.psp_token);
  } catch {
    await deps.db.query(
      `UPDATE deposits
       SET status = 'VERIFYING',
           attempts = attempts + 1,
           next_poll_at = now() + interval '10 seconds',
           locked_until = NULL,
           updated_at = now()
       WHERE id = $1 AND status IN ('AWAITING_PAYMENT', 'VERIFYING')`,
      [dep.id],
    );
    return { depositId: dep.id, status: 'VERIFYING' };
  }

  const outcome = normalizePspStatus(verified.status);

  return deps.db.withTransaction(async client => {
    const lockedRes = await client.query<DepositRow>(
      `SELECT id, user_id, amount, status, psp_token, payment_url, psp_ref_id, attempts
       FROM deposits WHERE id = $1 FOR UPDATE`,
      [dep.id],
    );
    const locked = lockedRes.rows[0]!;
    if (locked.status === 'SUCCEEDED' || locked.status === 'FAILED' || locked.status === 'NEEDS_REVIEW') {
      return { depositId: locked.id, status: locked.status };
    }

    if (outcome === 'SUCCEEDED') {
      const expectedPspAmount = toPspAmount(BigInt(locked.amount), deps.pspAmountUnit);
      const actualPspAmount = String(verified.amount ?? '').trim();
      if (actualPspAmount !== expectedPspAmount) {
        await client.query(
          `UPDATE deposits
           SET status = 'NEEDS_REVIEW',
               failure_reason = $2,
               psp_ref_id = $3,
               locked_until = NULL,
               updated_at = now()
           WHERE id = $1`,
          [locked.id, `AMOUNT_MISMATCH: expected=${expectedPspAmount}, actual=${actualPspAmount}`, verified.refId ?? null],
        );
        return { depositId: locked.id, status: 'NEEDS_REVIEW' };
      }

      const creditAmount = BigInt(locked.amount);
      await postJournal(client, {
        currency: 'IRT',
        operationType: 'DEPOSIT',
        operationId: locked.id,
        postingKind: 'CREDIT',
        description: `Deposit via PSP (${verified.refId ?? locked.psp_token ?? locked.id})`,
        metadata: { depositId: locked.id, pspToken: locked.psp_token, refId: verified.refId ?? null },
        lines: [
          { owner: 'SYSTEM', currency: 'IRT', purpose: 'PSP_CLEARING', amount: -creditAmount },
          { owner: locked.user_id, currency: 'IRT', purpose: 'AVAILABLE', amount: creditAmount },
        ],
      });

      await client.query(
        `UPDATE deposits
         SET status = 'SUCCEEDED',
             psp_ref_id = $2,
             next_poll_at = NULL,
             locked_until = NULL,
             updated_at = now()
         WHERE id = $1`,
        [locked.id, verified.refId ?? null],
      );
      return { depositId: locked.id, status: 'SUCCEEDED' };
    }

    if (outcome === 'FAILED') {
      await client.query(
        `UPDATE deposits
         SET status = 'FAILED',
             failure_reason = 'PSP_FAILED',
             next_poll_at = NULL,
             locked_until = NULL,
             updated_at = now()
         WHERE id = $1`,
        [locked.id],
      );
      return { depositId: locked.id, status: 'FAILED' };
    }

    await client.query(
      `UPDATE deposits
       SET status = 'AWAITING_PAYMENT',
           attempts = attempts + 1,
           next_poll_at = now() + interval '15 seconds',
           locked_until = NULL,
           updated_at = now()
       WHERE id = $1`,
      [locked.id],
    );
    return { depositId: locked.id, status: 'AWAITING_PAYMENT' };
  });
}

export async function handlePspCallback(deps: DepositDeps, input: { token?: string; orderId?: string }) {
  let depositId = input.orderId;
  if (!depositId && input.token) {
    const res = await deps.db.query<{ id: string }>(
      `SELECT id FROM deposits WHERE psp_token = $1`,
      [input.token],
    );
    depositId = res.rows[0]?.id;
  }
  if (!depositId) throw new DomainError('NOT_FOUND');
  return verifyAndSettleDeposit(deps, depositId);
}
