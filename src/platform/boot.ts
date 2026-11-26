import { buildApp } from '../app.js';
import { DepositController, DEPOSIT_DEPS } from '../modules/deposits/deposit.controller.js';
import { createSimulatorClient } from '../modules/providers/simulator.client.js';
import { DATABASE, WalletController } from '../modules/wallet/wallet.controller.js';
import { WEBHOOK_SECRET, WITHDRAWAL_DEPS, WithdrawalController } from '../modules/withdrawals/withdrawal.controller.js';
import { startReconcileWorker } from '../modules/worker/reconcile.worker.js';
import { toAppError } from '../shared/errors/index.js';
import { logAppError } from '../shared/errors/report.js';
import { createLogger } from '../shared/log/logger.js';
import { loadConfig, type ServiceDefaults } from './config.js';
import { openDatabase } from './database.js';

export async function boot(defaults: ServiceDefaults) {
  let logger: ReturnType<typeof createLogger> | undefined;
  let database: ReturnType<typeof openDatabase> | undefined;
  let server: { close: () => Promise<unknown> } | undefined;
  let worker: { stop: () => void } | undefined;
  try {
    const config = loadConfig(process.env, defaults);
    logger = createLogger({ level: config.level, service: config.service, destination: config.logDestination });
    database = openDatabase(config.databaseUrl, () => {
      logger?.app.error('database_pool_error', 'Idle PostgreSQL connection failed', { event: 'database' });
    });
    const opened = database;
    await opened.migrate();

    const provider = createSimulatorClient(config.simulatorUrl);
    const depositDeps = {
      db: opened,
      provider,
      publicBaseUrl: config.publicBaseUrl,
      pspAmountUnit: config.pspAmountUnit,
    };
    const withdrawalDeps = {
      db: opened,
      provider,
    };

    const { app, beginDrain } = await buildApp(
      config,
      opened.ready,
      [WalletController, DepositController, WithdrawalController],
      logger,
      [
        { provide: DATABASE, useValue: opened },
        { provide: DEPOSIT_DEPS, useValue: depositDeps },
        { provide: WITHDRAWAL_DEPS, useValue: withdrawalDeps },
        { provide: WEBHOOK_SECRET, useValue: config.webhookSecret },
      ],
    );
    server = app;

    if (config.workerEnabled) {
      worker = startReconcileWorker({
        depositDeps,
        withdrawalDeps,
        logger: logger.app,
        intervalMs: config.workerIntervalMs,
      });
    }

    let closing = false;
    async function shutdown() {
      if (closing) return;
      closing = true;
      beginDrain();
      worker?.stop();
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
    worker?.stop();
    await server?.close().catch(() => undefined);
    await database?.close().catch(() => undefined);
    process.exitCode = 1;
  }
}
