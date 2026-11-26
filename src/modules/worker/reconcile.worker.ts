import type { AppLogger } from '../../shared/log/logger.js';
import { verifyAndSettleDeposit, type DepositDeps } from '../deposits/deposit.service.js';
import { submitOrPollWithdrawal, type WithdrawalDeps, type WithdrawalRow } from '../withdrawals/withdrawal.service.js';

export type WorkerDeps = {
  depositDeps: DepositDeps;
  withdrawalDeps: WithdrawalDeps;
  logger: AppLogger;
  intervalMs: number;
};

export function startReconcileWorker(deps: WorkerDeps) {
  let stopped = false;
  let running = false;

  async function tick() {
    if (stopped || running) return;
    running = true;
    try {
      await pollDeposits(deps.depositDeps);
      await pollWithdrawals(deps.withdrawalDeps);
    } catch (error) {
      deps.logger.error('worker_tick_failed', 'Inquiry worker tick failed', {
        event: 'worker',
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => void tick(), deps.intervalMs);
  timer.unref();

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

async function pollDeposits(deps: DepositDeps) {
  const claimed = await deps.db.withTransaction(async client => {
    const res = await client.query<{ id: string }>(
      `SELECT id FROM deposits
       WHERE status IN ('AWAITING_PAYMENT', 'VERIFYING')
         AND (next_poll_at IS NULL OR next_poll_at <= now())
         AND (locked_until IS NULL OR locked_until <= now())
       ORDER BY next_poll_at ASC NULLS FIRST
       LIMIT 10
       FOR UPDATE SKIP LOCKED`,
    );
    if (res.rows.length === 0) return [];
    const ids = res.rows.map(r => r.id);
    await client.query(
      `UPDATE deposits SET locked_until = now() + interval '30 seconds' WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    return ids;
  });

  for (const id of claimed) {
    await verifyAndSettleDeposit(deps, id).catch(() => undefined);
  }
}

async function pollWithdrawals(deps: WithdrawalDeps) {
  const claimed = await deps.db.withTransaction(async client => {
    const res = await client.query<WithdrawalRow>(
      `SELECT id, user_id, currency, amount, destination, request_id, business_date, status, provider_ref, attempts
       FROM withdrawals
       WHERE status IN ('RESERVED', 'SUBMITTING', 'PENDING')
         AND (next_poll_at IS NULL OR next_poll_at <= now())
         AND (locked_until IS NULL OR locked_until <= now())
       ORDER BY next_poll_at ASC NULLS FIRST
       LIMIT 10
       FOR UPDATE SKIP LOCKED`,
    );
    if (res.rows.length === 0) return [];
    const ids = res.rows.map(r => r.id);
    await client.query(
      `UPDATE withdrawals SET locked_until = now() + interval '30 seconds' WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    return res.rows;
  });

  for (const wd of claimed) {
    await submitOrPollWithdrawal(deps, wd).catch(() => undefined);
  }
}
