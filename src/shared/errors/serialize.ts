import { redactDeep } from '../log/redact.js';
import { AppError, type FieldIssue } from './app-error.js';
import { CATEGORY_META, type ErrorCategory } from './categories.js';
import { toAppError } from './normalize.js';

export type SerializedError = {
  code: string;
  category: ErrorCategory;
  status: number;
  message: string;
  details?: Record<string, unknown>;
  fields?: FieldIssue[];
  retryable: boolean;
  retryAfterSec?: number;
  requestId?: string;
  timestamp: string;
};

export type ErrorEnvelope = {
  state: false;
  success: false;
  data: null;
  code: string;
  message: string;
  details?: Record<string, unknown>;
  error: SerializedError;
};

export type SerializedErrorResult = {
  statusCode: number;
  headers: Record<string, string>;
  body: ErrorEnvelope;
  appError: AppError;
  logLevel: 'warn' | 'error';
};

export function serializeError(raw: unknown, requestId?: string): SerializedErrorResult {
  const appError = toAppError(raw);
  const meta = CATEGORY_META[appError.category];
  const message = appError.expose ? appError.message : meta.message;
  const details = redactDeep(appError.details);
  const safeDetails = details && typeof details === 'object' && !Array.isArray(details)
    ? details as Record<string, unknown>
    : undefined;
  const headers: Record<string, string> = {};
  if (appError.retryAfterSec !== undefined && appError.retryAfterSec > 0) {
    headers['retry-after'] = String(Math.ceil(appError.retryAfterSec));
  }
  if (requestId) headers['x-request-id'] = requestId;
  const error: SerializedError = {
    code: appError.code,
    category: appError.category,
    status: appError.statusCode,
    message,
    retryable: appError.retryable,
    timestamp: new Date().toISOString(),
  };
  if (safeDetails && Object.keys(safeDetails).length > 0) error.details = safeDetails;
  if (appError.fields?.length) error.fields = appError.fields;
  if (appError.retryAfterSec !== undefined) error.retryAfterSec = appError.retryAfterSec;
  if (requestId) error.requestId = requestId;
  return {
    statusCode: appError.statusCode,
    headers,
    body: {
      state: false,
      success: false,
      data: null,
      code: appError.code,
      message,
      ...(safeDetails && Object.keys(safeDetails).length > 0 ? { details: safeDetails } : {}),
      error,
    },
    appError,
    logLevel: meta.logLevel,
  };
}
