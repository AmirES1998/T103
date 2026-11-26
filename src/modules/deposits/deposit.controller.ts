import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { DomainError } from '../../domain/error.js';
import { requireIdempotencyKey, withIdempotency } from '../idempotency/idempotency.service.js';
import { createDeposit, getDepositStatus, handlePspCallback, type DepositDeps } from './deposit.service.js';

export const DEPOSIT_DEPS = Symbol('DEPOSIT_DEPS');

@Controller()
export class DepositController {
  constructor(@Inject(DEPOSIT_DEPS) private readonly deps: DepositDeps) { }

  @Post('deposits')
  async create(
    @Headers('idempotency-key') idempotencyKeyHeader: string | undefined,
    @Body() body: { userId?: unknown; amount?: unknown },
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const key = requireIdempotencyKey(idempotencyKeyHeader);
    const userId = typeof body?.userId === 'string' ? body.userId.trim() : '';
    if (!userId) throw new DomainError('INVALID_DESTINATION');

    const result = await withIdempotency(
      this.deps.db,
      'POST /deposits',
      key,
      { userId, amount: body?.amount },
      async () => {
        const created = await createDeposit(this.deps, userId, body?.amount);
        return { statusCode: 201, body: created };
      },
    );

    reply.code(result.statusCode);
    return result.body;
  }

  @Get('deposits/:id')
  async getById(@Param('id') id: string) {
    return getDepositStatus(this.deps.db, id);
  }

  @Post('webhooks/psp')
  @HttpCode(200)
  async pspCallback(@Body() body: { token?: string; orderId?: string }) {
    const input: { token?: string; orderId?: string } = {};
    if (body?.token !== undefined) input.token = body.token;
    if (body?.orderId !== undefined) input.orderId = body.orderId;
    return handlePspCallback(this.deps, input);
  }
}
