import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError } from '../../domain/error.js';
import { requireIdempotencyKey, withIdempotency } from '../idempotency/idempotency.service.js';
import { verifyHmacSignature } from '../providers/simulator.client.js';
import {
  applyPayoutOutcome,
  createWithdrawal,
  getWithdrawalStatus,
  type WithdrawalDeps,
} from './withdrawal.service.js';

export const WITHDRAWAL_DEPS = Symbol('WITHDRAWAL_DEPS');
export const WEBHOOK_SECRET = Symbol('WEBHOOK_SECRET');

@Controller()
export class WithdrawalController {
  constructor(
    @Inject(WITHDRAWAL_DEPS) private readonly deps: WithdrawalDeps,
    @Inject(WEBHOOK_SECRET) private readonly webhookSecret: string,
  ) { }

  @Post('withdrawals')
  async create(
    @Headers('idempotency-key') idempotencyKeyHeader: string | undefined,
    @Body() body: { userId?: unknown; currency?: unknown; amount?: unknown; destination?: unknown },
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const key = requireIdempotencyKey(idempotencyKeyHeader);
    const userId = typeof body?.userId === 'string' ? body.userId.trim() : '';
    if (!userId) throw new DomainError('INVALID_DESTINATION');

    const result = await withIdempotency(
      this.deps.db,
      'POST /withdrawals',
      key,
      {
        userId,
        currency: body?.currency,
        amount: body?.amount,
        destination: body?.destination,
      },
      async () => {
        const created = await createWithdrawal(this.deps, {
          userId,
          currency: body?.currency,
          amount: body?.amount,
          destination: body?.destination,
        });
        return { statusCode: 201, body: created };
      },
    );

    reply.code(result.statusCode);
    return result.body;
  }

  @Get('withdrawals/:id')
  async getById(@Param('id') id: string) {
    return getWithdrawalStatus(this.deps.db, id);
  }

  @Post('webhooks/payout')
  @HttpCode(200)
  async payoutWebhook(
    @Req() request: FastifyRequest & { rawBody?: Buffer },
    @Headers('x-signature') signature: string | undefined,
    @Body() body: { requestId?: string; status?: string; refId?: string; trackingId?: string },
  ) {
    const rawBody = request.rawBody ?? Buffer.from(JSON.stringify(body ?? {}), 'utf8');
    if (!verifyHmacSignature(rawBody, signature, this.webhookSecret)) {
      throw new DomainError('INVALID_SIGNATURE');
    }
    if (!body?.requestId) throw new DomainError('INVALID_DESTINATION');

    const normalized = (body.status ?? '').trim().toUpperCase();
    const ref = body.refId ?? body.trackingId;
    if (normalized === 'SUCCEEDED' || normalized === 'SUCCESS' || normalized === 'DONE' || normalized === 'COMPLETED') {
      return applyPayoutOutcome(this.deps.db, body.requestId, 'SUCCEEDED', ref);
    }
    if (normalized === 'FAILED' || normalized === 'FAIL' || normalized === 'REJECTED' || normalized === 'RETURNED') {
      return applyPayoutOutcome(this.deps.db, body.requestId, 'FAILED', ref);
    }
    return { requestId: body.requestId, status: 'IGNORED' };
  }
}
