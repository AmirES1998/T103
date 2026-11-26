const levels = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
const destinations = ['file', 'stdout', 'both'] as const;

export type ServiceDefaults = { service: string; port: string };

function integer(value: string, name: string, max: number) {
  const result = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(result) || result < 1 || result > max) {
    throw new Error(`Invalid ${name}`);
  }
  return result;
}

export function loadConfig(env: NodeJS.ProcessEnv, defaults?: Partial<ServiceDefaults>) {
  const level = levels.find(level => level === (env.LOG_LEVEL ?? 'info'));
  if (!level) throw new Error('Invalid LOG_LEVEL');
  const requestedDestination = (env.LOG_DESTINATION ?? '').trim().toLowerCase();
  const logDestination = destinations.find(destination => destination === (requestedDestination || 'stdout'));
  if (!logDestination) throw new Error('Invalid LOG_DESTINATION');
  const service = (env.SERVICE_NAME ?? '').trim() || defaults?.service || 'wallet';
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(service)) throw new Error('Invalid SERVICE_NAME');
  const host = (env.HOST ?? '127.0.0.1').trim();
  if (!host) throw new Error('Invalid HOST');
  const databaseUrl = env.DATABASE_URL;
  try {
    if (!databaseUrl || !['postgres:', 'postgresql:'].includes(new URL(databaseUrl).protocol)) {
      throw new Error();
    }
  } catch {
    throw new Error('Invalid DATABASE_URL');
  }
  return {
    databaseUrl,
    host,
    port: integer(env.PORT ?? defaults?.port ?? '3000', 'PORT', 65535),
    level,
    service,
    logDestination,
    shutdownTimeoutMs: integer(env.SHUTDOWN_TIMEOUT_MS ?? '10000', 'SHUTDOWN_TIMEOUT_MS', 120000),
    simulatorUrl: (env.SIMULATOR_URL ?? 'http://127.0.0.1:8080').replace(/\/+$/, ''),
    publicBaseUrl: (env.PUBLIC_BASE_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    webhookSecret: env.WEBHOOK_SECRET ?? 'hamtapay-sim-secret',
    pspAmountUnit: (env.PSP_AMOUNT_UNIT ?? 'IRR').toUpperCase() === 'IRT' ? 'IRT' as const : 'IRR' as const,
    workerEnabled: (env.WORKER_ENABLED ?? 'true').toLowerCase() !== 'false',
    workerIntervalMs: integer(env.WORKER_INTERVAL_MS ?? '2000', 'WORKER_INTERVAL_MS', 60000),
  };
}
