import { CATEGORY_META, inferCategoryFromStatus, type ErrorCategory } from './categories.js';

export type FieldIssue = {
  field: string;
  message: string;
  rule?: string;
};

export type AppErrorOptions = {
  code: string;
  category?: ErrorCategory;
  statusCode?: number;
  message?: string;
  details?: Record<string, unknown>;
  fields?: FieldIssue[];
  cause?: unknown;
  retryable?: boolean;
  retryAfterSec?: number;
  expose?: boolean;
};

export class AppError extends Error {
  readonly code: string;
  readonly category: ErrorCategory;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;
  readonly fields?: FieldIssue[];
  readonly retryable: boolean;
  readonly retryAfterSec?: number;
  readonly expose: boolean;

  constructor(options: AppErrorOptions) {
    const category = options.category
      ?? (options.statusCode !== undefined ? inferCategoryFromStatus(options.statusCode) : 'INTERNAL');
    const meta = CATEGORY_META[category];
    const statusCode = options.statusCode ?? meta.defaultStatus;
    if (!Number.isInteger(statusCode) || statusCode < 400 || statusCode > 599) {
      throw new RangeError(`AppError statusCode must be 400..599 (got ${statusCode})`);
    }
    super(options.message || meta.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AppError';
    this.code = options.code;
    this.category = category;
    this.statusCode = statusCode;
    this.retryable = options.retryable ?? meta.defaultRetryable;
    this.expose = options.expose ?? (statusCode < 500 ? true : meta.defaultExpose);
    if (options.details !== undefined) this.details = options.details;
    if (options.fields !== undefined) this.fields = options.fields;
    if (options.retryAfterSec !== undefined) this.retryAfterSec = options.retryAfterSec;
  }
}
