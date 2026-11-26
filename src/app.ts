import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Module, type Provider, type Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { LogController, type FastifyInstance } from 'fastify';
import { HealthModule } from './modules/health/module.js';
import type { loadConfig } from './platform/config.js';
import { handleException } from './platform/errors.js';
import { installMetrics } from './platform/metrics.js';
import type { LogLevel } from './shared/log/logger.js';
import { createLogger, type AppLoggerBundle } from './shared/log/logger.js';

@Module({})
class AppModule {}

const quietRoutes = new Set(['/health/live', '/health/ready', '/metrics']);

export async function buildApp(
  config: ReturnType<typeof loadConfig>,
  checkDatabase: () => Promise<boolean>,
  controllers: Type[] = [],
  logger?: AppLoggerBundle,
  providers: Provider[] = [],
) {
  const logs = logger ?? createLogger({ level: config.level, service: config.service, destination: config.logDestination });
  const adapter = new FastifyAdapter({
    loggerInstance: logs.pino,
    genReqId: () => randomUUID(),
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 65536,
    requestTimeout: 30000,
  });
  const http: FastifyInstance = adapter.getInstance();

  let draining = false;
  const app = await NestFactory.create<NestFastifyApplication>({
    module: AppModule,
    imports: [HealthModule.register(async () => !draining && await checkDatabase())],
    controllers,
    providers,
  }, adapter, { logger: false, abortOnError: false, rawBody: true });

  http.get('/', async () => ({ service: config.service }));
  http.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
    request.appLog = logs.app.child({ requestId: request.id });
  });
  http.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions.url ?? 'unmatched';
    if (quietRoutes.has(route)) return;
    const statusCode = reply.statusCode;
    const level: LogLevel = statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info';
    (request.appLog ?? logs.app).logWithFields(
      level,
      `${request.method} ${route} ${statusCode}`,
      'HTTP request completed',
      {
        event: 'http_request',
        method: request.method,
        route,
        statusCode,
        durationMs: reply.elapsedTime,
        requestId: request.id,
      },
    );
  });
  app.useGlobalFilters({ catch: (error, host) => handleException(error, host, logs.app) });
  installMetrics(http);
  await app.init();
  return { app, http, beginDrain: () => { draining = true; } };
}
