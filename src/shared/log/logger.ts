import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import pino, { type Logger } from 'pino';
import { errorRecord, redactDeep } from './redact.js';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';
export type LogFields = Record<string, unknown>;
type LogContext = LogFields | Error;

const REDACT_PATHS = [
  'password', 'token', 'authorization', 'cookie', 'secret', 'apiKey', 'api_key',
  'accessToken', 'access_token', 'refreshToken', 'refresh_token', 'cardNumber', 'cvv', 'pan', 'pin',
  '*.password', '*.token', '*.authorization', '*.secret', '*.apiKey', '*.cardNumber', '*.cvv',
  'req.headers.authorization', 'req.headers.cookie',
];

export type LoggerOptions = {
  level: string;
  service: string;
  destination: 'file' | 'stdout' | 'both';
  logFile?: string;
  sync?: boolean;
};

export class AppLogger {
  constructor(private readonly base: Logger) {}

  child(bindings: LogFields) {
    return new AppLogger(this.base.child(bindings));
  }

  trace(title: string, desc?: string | LogContext, metadata?: LogContext) { this.emit('trace', title, desc, metadata); }
  debug(title: string, desc?: string | LogContext, metadata?: LogContext) { this.emit('debug', title, desc, metadata); }
  info(title: string, desc?: string | LogContext, metadata?: LogContext) { this.emit('info', title, desc, metadata); }
  warn(title: string, desc?: string | LogContext, metadata?: LogContext) { this.emit('warn', title, desc, metadata); }
  error(title: string, desc?: string | LogContext, metadata?: LogContext) { this.emit('error', title, desc, metadata); }
  fatal(title: string, desc?: string | LogContext, metadata?: LogContext) { this.emit('fatal', title, desc, metadata); }

  logWithFields(level: LogLevel, title: string, desc: string, fields: LogFields, metadata?: LogContext) {
    this.emit(level, title, desc, metadata, fields);
  }

  private emit(level: LogLevel, title: string, descOrMeta?: string | LogContext, metadata?: LogContext, fields?: LogFields) {
    if (!this.base.isLevelEnabled(level)) return;
    let desc: string | undefined;
    let meta: unknown = metadata;
    let err: Error | undefined;
    if (descOrMeta instanceof Error) err = descOrMeta;
    else if (typeof descOrMeta === 'string') desc = descOrMeta;
    else if (descOrMeta !== undefined && meta === undefined) meta = descOrMeta;
    if (meta instanceof Error) {
      err = err ?? meta;
      meta = undefined;
    } else if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
      const record = meta as LogFields;
      const picked = record.err instanceof Error ? record.err : record.error instanceof Error ? record.error : undefined;
      if (picked) {
        err = err ?? picked;
        const rest = { ...record };
        delete rest.err;
        delete rest.error;
        meta = rest;
      }
    }
    const payload: LogFields = { title, ...fields };
    if (err) payload.err = err;
    if (meta !== undefined) payload.metadata = redactDeep(meta);
    this.base[level](payload, desc ?? title);
  }
}

export type AppLoggerBundle = {
  pino: Logger;
  app: AppLogger;
};

export function createLogger(options: LoggerOptions): AppLoggerBundle {
  const streams: pino.StreamEntry[] = [];
  if (options.destination !== 'stdout' && options.level !== 'silent') {
    const file = options.logFile ?? join(process.cwd(), 'logs', `${options.service}.log`);
    mkdirSync(dirname(file), { recursive: true });
    streams.push({ stream: pino.destination({ dest: file, mkdir: true, append: true, sync: options.sync ?? false }) });
  }
  if (options.destination !== 'file') streams.push({ stream: process.stdout });
  if (streams.length === 0) streams.push({ stream: process.stdout });
  const sink = streams.length === 1 ? streams[0]!.stream : pino.multistream(streams);
  const root = pino({
    level: options.level,
    redact: { paths: REDACT_PATHS, censor: '[Redacted]' },
    serializers: { err: (err: unknown) => err instanceof Error ? errorRecord(err) : err },
  }, sink);
  const bound = root.child({ service: options.service });
  return { pino: bound, app: new AppLogger(bound) };
}

declare module 'fastify' {
  interface FastifyRequest {
    appLog?: AppLogger;
  }
}
