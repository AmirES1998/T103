import { AppError } from './app-error.js';
import { toAppError } from './normalize.js';

export async function callExternal<T>(service: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw toAppError(err, { boundary: 'external', service });
  }
}

export async function withDb<T>(operation: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw toAppError(err, { boundary: 'database', operation });
  }
}
