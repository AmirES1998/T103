import { buildApp } from '../app.js';
import { toAppError } from '../shared/errors/index.js';
import { logAppError } from '../shared/errors/report.js';
import { createLogger } from '../shared/log/logger.js';
import { loadConfig, type ServiceDefaults } from './config.js';
import { openDatabase } from './database.js';

export async function boot(defaults: ServiceDefaults) {
  let logger: ReturnType<typeof createLogger> | undefined;
  let database: ReturnType<typeof openDatabase> | undefined;
  let server: { close: () => Promise<unknown> } | undefined;
  try {
    const config = loadConfig(process.env, defaults);
    logger = createLogger({ level: config.level, service: config.service, destination: config.logDestination });
    database = openDatabase(config.databaseUrl, () => {
      logger?.app.error('database_pool_error', 'Idle PostgreSQL connection failed', { event: 'database' });
    });
    const opened = database;
    const { app, beginDrain } = await buildApp(config, opened.ready, [], logger);
    server = app;
    let closing = false;
    async function shutdown() {
      if (closing) return;
      closing = true;
      beginDrain();
      logger?.app.info('shutdown', 'Draining HTTP server');
      const deadline = setTimeout(() => {
        logger?.app.fatal('shutdown_timeout', 'Shutdown deadline exceeded');
        process.exit(1);
      }, config.shutdownTimeoutMs);
      deadline.unref();
      try {
        await app.close();
        await opened.close();
      } catch (error) {
        logAppError(logger!.app, toAppError(error), { event: 'shutdown' });
        process.exitCode = 1;
      } finally {
        clearTimeout(deadline);
      }
    }
    await app.listen({ host: config.host, port: config.port });
    logger.app.info('service_started', 'HTTP server listening', { host: config.host, port: config.port });
    process.on('SIGTERM', () => void shutdown());
    process.on('SIGINT', () => void shutdown());
    process.on('unhandledRejection', reason => logAppError(logger!.app, toAppError(reason), { event: 'unhandled_rejection' }));
    process.on('uncaughtException', error => {
      logAppError(logger!.app, toAppError(error), { event: 'uncaught_exception' });
      process.exit(1);
    });
  } catch (error) {
    const appError = toAppError(error);
    if (logger) logAppError(logger.app, appError, { event: 'startup' });
    else console.error(JSON.stringify({ level: 'fatal', code: appError.code, category: appError.category, msg: 'Startup failed' }));
    await server?.close().catch(() => undefined);
    await database?.close().catch(() => undefined);
    process.exitCode = 1;
  }
}
