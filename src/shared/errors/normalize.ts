import { DomainError, type DomainErrorCode } from '../../domain/error.js';
import { AppError, type FieldIssue } from './app-error.js';
import { DatabaseErrors, ExternalErrors, InternalErrors, RateLimitErrors, ResourceErrors, ValidationErrors } from './catalog.js';
import { inferCategoryFromStatus, type ErrorCategory } from './categories.js';

export type ErrorBoundary = 'external' | 'database';

export type NormalizeOptions = {
  boundary?: ErrorBoundary;
  service?: string;
  operation?: string;
};

type RecordError = Record<string, unknown> & { message?: unknown; name?: unknown; code?: unknown };

const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'ECONNABORTED', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const DOWN_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE']);

const domainFailures = {
  INVALID_AMOUNT: [400, 'VALIDATION', 'مبلغ نامعتبر است'],
  INVALID_DESTINATION: [400, 'VALIDATION', 'مقصد نامعتبر است'],
  INSUFFICIENT_FUNDS: [422, 'BUSINESS_RULE', 'موجودی قابل برداشت کافی نیست'],
  DAILY_LIMIT_EXCEEDED: [422, 'BUSINESS_RULE', 'سقف برداشت روزانه تمام شده است'],
  BELOW_MINIMUM: [422, 'BUSINESS_RULE', 'مبلغ از حداقل مجاز کمتر است'],
  IDEMPOTENCY_KEY_REUSED: [422, 'BUSINESS_RULE', 'این کلید قبلاً برای درخواست دیگری استفاده شده است'],
  IDEMPOTENCY_IN_PROGRESS: [409, 'CONFLICT', 'این درخواست در حال پردازش است'],
  IDEMPOTENCY_KEY_REQUIRED: [400, 'VALIDATION', 'هدر Idempotency-Key الزامی است'],
  UNSUPPORTED_CURRENCY: [400, 'VALIDATION', 'ارز پشتیبانی نمی‌شود'],
  INVALID_REASON: [400, 'VALIDATION', 'دلیل عملیات الزامی است'],
  INVALID_SIGNATURE: [401, 'AUTHENTICATION', 'امضای درخواست نامعتبر است'],
  NOT_FOUND: [404, 'NOT_FOUND', 'مورد درخواستی یافت نشد'],
} as const satisfies Record<DomainErrorCode, readonly [number, ErrorCategory, string]>;

function isRecord(value: unknown): value is RecordError {
  return typeof value === 'object' && value !== null;
}

function context(options?: NormalizeOptions): Record<string, unknown> | undefined {
  const details: Record<string, unknown> = {};
  if (options?.service !== undefined) details.service = options.service;
  if (options?.operation !== undefined) details.operation = options.operation;
  return Object.keys(details).length ? details : undefined;
}

function withContext(factory: (overrides?: { details?: Record<string, unknown>; cause?: unknown; fields?: FieldIssue[] }) => AppError, err: unknown, options?: NormalizeOptions, fields?: FieldIssue[]) {
  const details = context(options);
  return factory({
    ...(details ? { details } : {}),
    ...(fields ? { fields } : {}),
    cause: err,
  });
}

// shortcut: no mongoose/jwt/axios/joi branches, add one when that client is introduced
export function toAppError(err: unknown, options?: NormalizeOptions): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof DomainError) {
    const [statusCode, category, message] = domainFailures[err.code];
    return new AppError({ code: err.code, category, statusCode, message, cause: err, expose: true });
  }
  if (!isRecord(err)) return fallback(err, options);

  if (typeof err.getStatus === 'function' && typeof err.getResponse === 'function') {
    const status = Number(err.getStatus());
    if (status >= 400 && status <= 599) return fromStatus(status, err, responseFields(err.getResponse()));
  }
  if (Array.isArray(err.validation) && err.validation.length > 0) {
    return ValidationErrors.FAILED({ fields: validationFields(err.validation), cause: err });
  }
  if (isPostgres(err)) return fromPostgres(err, options);
  if (typeof err.code === 'string' && (TIMEOUT_CODES.has(err.code) || DOWN_CODES.has(err.code) || err.name === 'AbortError')) {
    return fromNetwork(err, options);
  }
  if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || err.statusCode === 413) {
    return ValidationErrors.PAYLOAD_TOO_LARGE({ cause: err });
  }
  if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode <= 599) {
    return fromStatus(err.statusCode, err);
  }
  return fallback(err, options);
}

function fallback(err: unknown, options?: NormalizeOptions) {
  if (options?.boundary === 'external') return withContext(ExternalErrors.UNAVAILABLE, err, options);
  if (options?.boundary === 'database') return withContext(DatabaseErrors.QUERY_FAILED, err, options);
  return InternalErrors.UNEXPECTED({ cause: err });
}

function fromStatus(status: number, err: unknown, fields?: FieldIssue[]) {
  if (fields?.length) return ValidationErrors.FAILED({ statusCode: status, fields, cause: err });
  if (status === 404) return ResourceErrors.NOT_FOUND({ cause: err });
  if (status === 409) return ResourceErrors.STATE_CONFLICT({ cause: err });
  if (status === 413) return ValidationErrors.PAYLOAD_TOO_LARGE({ cause: err });
  if (status === 429) return RateLimitErrors.EXCEEDED({ cause: err });
  const category = inferCategoryFromStatus(status);
  if (category === 'VALIDATION') return ValidationErrors.FAILED({ statusCode: status, cause: err });
  if (category === 'EXTERNAL_SERVICE') {
    return status === 504
      ? ExternalErrors.TIMEOUT({ cause: err })
      : ExternalErrors.UNAVAILABLE({ statusCode: status, cause: err });
  }
  if (category === 'DATABASE') return DatabaseErrors.UNAVAILABLE({ statusCode: status, cause: err });
  if (category === 'INTERNAL') return InternalErrors.UNEXPECTED({ cause: err });
  return new AppError({ code: `${category}.HTTP_${status}`, category, statusCode: status, cause: err, expose: status < 500 });
}

function isPostgres(err: RecordError) {
  return typeof err.code === 'string'
    && /^[0-9A-Z]{5}$/.test(err.code)
    && ('severity' in err || 'routine' in err || 'table' in err || 'schema' in err);
}

function fromPostgres(err: RecordError, options?: NormalizeOptions) {
  const code = String(err.code);
  const constraint = typeof err.constraint === 'string' ? { constraint: err.constraint } : undefined;
  if (code === '23505') return ResourceErrors.ALREADY_EXISTS({ ...(constraint ? { details: constraint } : {}), cause: err });
  if (code === '23503') return ValidationErrors.REFERENCE_INVALID({ cause: err });
  if (code === '40001' || code === '40P01') return withContext(DatabaseErrors.TRANSACTION_CONFLICT, err, options);
  if (code === '57014') return withContext(DatabaseErrors.TIMEOUT, err, options);
  if (code.startsWith('08') || code.startsWith('57P') || code === '53300') return withContext(DatabaseErrors.UNAVAILABLE, err, options);
  return withContext(DatabaseErrors.QUERY_FAILED, err, options);
}

function fromNetwork(err: RecordError, options?: NormalizeOptions) {
  const timeout = err.name === 'AbortError' || (typeof err.code === 'string' && TIMEOUT_CODES.has(err.code));
  if (options?.boundary === 'database') {
    return withContext(timeout ? DatabaseErrors.TIMEOUT : DatabaseErrors.UNAVAILABLE, err, options);
  }
  return withContext(timeout ? ExternalErrors.TIMEOUT : ExternalErrors.UNAVAILABLE, err, options);
}

function validationFields(validation: unknown[]): FieldIssue[] {
  return validation.map(item => {
    const issue = isRecord(item) ? item : {};
    const params = isRecord(issue.params) ? issue.params : {};
    const field = String(issue.instancePath || params.missingProperty || '').replace(/^\//, '');
    const rule = typeof issue.keyword === 'string' ? issue.keyword : undefined;
    return rule ? { field, message: String(issue.message ?? 'Invalid value'), rule } : { field, message: String(issue.message ?? 'Invalid value') };
  });
}

function responseFields(response: unknown): FieldIssue[] | undefined {
  if (!isRecord(response) || !Array.isArray(response.message)) return undefined;
  return response.message.map(message => ({ field: '', message: String(message) }));
}
