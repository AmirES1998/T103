import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, Headers, Inject, Param, Post, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { DomainError } from '../../domain/error.js';
import type { Database } from '../../platform/database.js';
import { requireIdempotencyKey, withIdempotency } from '../idempotency/idempotency.service.js';
import { getLedgerHistory, getWalletBalances, postJournal } from './ledger.service.js';
import { parsePositiveToman } from './money.js';

export const DATABASE = Symbol('DATABASE');

@Controller()
export class WalletController {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  @Get('wallets/:userId')
  async getWallet(@Param('userId') userId: string) {
    if (!userId || userId.trim().length === 0) throw new DomainError('INVALID_DESTINATION');
    return getWalletBalances(this.db, userId.trim());
  }

  @Get('wallets/:userId/ledger')
  async getLedger(
    @Param('userId') userId: string,
    @Query('limit') limitRaw?: string,
    @Query('cursor') cursor?: string,
  ) {
    const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
    const options: { limit?: number; cursor?: string } = {};
    if (limit !== undefined && Number.isFinite(limit)) options.limit = limit;
    if (cursor !== undefined && cursor.length > 0) options.cursor = cursor;
    return getLedgerHistory(this.db, userId.trim(), options);
  }

  @Post('internal/adjustments')
  async createAdjustment(
    @Headers('idempotency-key') idempotencyKeyHeader: string | undefined,
    @Body() body: { userId?: unknown; currency?: unknown; amount?: unknown; reason?: unknown },
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const key = requireIdempotencyKey(idempotencyKeyHeader);
    const userId = typeof body?.userId === 'string' ? body.userId.trim() : '';
    if (!userId) throw new DomainError('INVALID_DESTINATION');
    if (body?.currency !== 'IRT') throw new DomainError('UNSUPPORTED_CURRENCY');
    const amount = parsePositiveToman(body?.amount);
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if (!reason) throw new DomainError('INVALID_REASON');

    const result = await withIdempotency(
      this.db,
      'POST /internal/adjustments',
      key,
      { userId, currency: 'IRT', amount: amount.toString(), reason },
      async () => {
        const adjustmentId = randomUUID();
        const posted = await this.db.withTransaction(client =>
          postJournal(client, {
            currency: 'IRT',
            operationType: 'ADJUSTMENT',
            operationId: adjustmentId,
            postingKind: 'CREDIT',
            description: reason,
            metadata: { userId, reason },
            lines: [
              { owner: 'SYSTEM', currency: 'IRT', purpose: 'ADJUSTMENT_OFFSET', amount: -amount },
              { owner: userId, currency: 'IRT', purpose: 'AVAILABLE', amount },
            ],
          }),
        );
        return {
          statusCode: 201,
          body: {
            adjustmentId,
            journalId: posted.journalId,
            userId,
            currency: 'IRT',
            amount: amount.toString(),
            reason,
          },
        };
      },
    );

    reply.code(result.statusCode);
    return result.body;
  }
}
