export { AppError, type AppErrorOptions, type FieldIssue } from './app-error.js';
export { callExternal, withDb } from './boundaries.js';
export { defineErrors, DatabaseErrors, ExternalErrors, InternalErrors, RateLimitErrors, ResourceErrors, ValidationErrors } from './catalog.js';
export { CATEGORY_META, ERROR_CATEGORIES, inferCategoryFromStatus, type ErrorCategory } from './categories.js';
export { toAppError, type ErrorBoundary, type NormalizeOptions } from './normalize.js';
export { logAppError } from './report.js';
export { serializeError, type ErrorEnvelope, type SerializedError } from './serialize.js';
