import { AppLogger, type LogFields } from '../log/logger.js';
import { AppError } from './app-error.js';
import { CATEGORY_META } from './categories.js';

export function logAppError(logger: AppLogger, error: AppError, fields: LogFields = {}) {
  const level = CATEGORY_META[error.category].logLevel;
  const metadata: LogFields = { err: error };
  if (error.details !== undefined) metadata.details = error.details;
  logger.logWithFields(level, error.code, error.message, {
    event: 'app_error',
    code: error.code,
    category: error.category,
    status: error.statusCode,
    retryable: error.retryable,
    ...fields,
  }, metadata);
}
