import { Controller, Get, Inject, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';

export const readiness = Symbol('readiness');

@Controller('health')
export class HealthController {
  constructor(@Inject(readiness) private readonly check: () => Promise<boolean>) {}

  @Get('live')
  live() { return { status: 'ok' }; }

  @Get('ready')
  async ready(@Res() reply: FastifyReply) {
    const ready = await this.check();
    return reply.code(ready ? 200 : 503).send({ status: ready ? 'ready' : 'unavailable' });
  }
}
