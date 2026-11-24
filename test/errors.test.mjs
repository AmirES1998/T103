import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DomainError } from '../dist/src/domain/error.js';
import { AppError, callExternal, serializeError, toAppError, withDb } from '../dist/src/shared/errors/index.js';
import { logAppError } from '../dist/src/shared/errors/report.js';
import { createLogger } from '../dist/src/shared/log/logger.js';

test('domain, database, external and runtime errors keep a stable code', async () => {
  const business = toAppError(new DomainError('INSUFFICIENT_FUNDS'));
  assert.equal(business.code, 'WALLET.INSUFFICIENT_FUNDS');
  assert.equal(business.category, 'BUSINESS_RULE');
  assert.equal(business.statusCode, 422);

  const duplicate = toAppError(Object.assign(new Error('duplicate key'), {
    code: '23505',
    severity: 'ERROR',
    constraint: 'accounts_pkey',
    detail: 'Key (owner)=(secret-owner) already exists.',
  }));
  assert.equal(duplicate.code, 'RESOURCE.ALREADY_EXISTS');
  assert.equal(duplicate.category, 'CONFLICT');
  assert.equal(JSON.stringify(serializeError(duplicate).body).includes('secret-owner'), false);

  const query = await rejection(withDb('select', async () => { throw new Error('relation missing'); }));
  assert.equal(query.code, 'DATABASE.QUERY_FAILED');
  assert.equal(JSON.stringify(serializeError(query).body).includes('relation missing'), false);

  const conflict = await rejection(withDb('post_journal', async () => {
    throw Object.assign(new Error('could not serialize'), { code: '40001', severity: 'ERROR' });
  }));
  assert.equal(conflict.code, 'DATABASE.TRANSACTION_CONFLICT');
  assert.equal(conflict.details.operation, 'post_journal');

  const down = await rejection(callExternal('psp', async () => {
    throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  }));
  assert.equal(down.code, 'EXTERNAL.UNAVAILABLE');
  assert.equal(down.category, 'EXTERNAL_SERVICE');
  assert.equal(down.details.service, 'psp');

  const timeout = toAppError(Object.assign(new Error('socket hang up'), { code: 'ETIMEDOUT' }), { boundary: 'external', service: 'psp' });
  assert.equal(timeout.code, 'EXTERNAL.TIMEOUT');

  const dbDown = toAppError(Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }), { boundary: 'database', operation: 'ready' });
  assert.equal(dbDown.code, 'DATABASE.UNAVAILABLE');

  const runtime = serializeError(new Error('private-provider-detail'));
  assert.equal(runtime.body.code, 'INTERNAL.UNEXPECTED');
  assert.equal(runtime.body.error.category, 'INTERNAL');
  assert.equal(JSON.stringify(runtime.body).includes('private-provider-detail'), false);

  const kept = new AppError({ code: 'WALLET.INVALID_AMOUNT', category: 'VALIDATION', statusCode: 400, message: 'مبلغ نامعتبر است' });
  await assert.rejects(callExternal('psp', async () => { throw kept; }), error => error === kept);
});

test('handled errors are one JSON line with category, cause and redacted secrets', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'hamta-log-')), 'wallet.log');
  const logger = createLogger({ level: 'info', service: 'wallet', destination: 'file', logFile: file, sync: true });
  const error = new AppError({
    code: 'EXTERNAL.BAD_RESPONSE',
    category: 'EXTERNAL_SERVICE',
    statusCode: 502,
    message: 'پاسخ نامعتبری از سرویس بیرونی دریافت شد',
    details: { service: 'psp', token: 'super-secret' },
    cause: Object.assign(new Error('upstream 500'), { code: 'ERR_BAD_RESPONSE' }),
  });
  logAppError(logger.app, error, { requestId: 'req-1' });
  const line = JSON.parse(readFileSync(file, 'utf8').trim());
  assert.equal(line.service, 'wallet');
  assert.equal(line.code, 'EXTERNAL.BAD_RESPONSE');
  assert.equal(line.category, 'EXTERNAL_SERVICE');
  assert.equal(line.requestId, 'req-1');
  assert.equal(line.event, 'app_error');
  assert.equal(line.err.cause.message, 'upstream 500');
  assert.equal(line.err.cause.driverCode, 'ERR_BAD_RESPONSE');
  assert.equal(line.metadata.details.token, '[Redacted]');
  assert.equal(JSON.stringify(line).includes('super-secret'), false);
  const body = serializeError(error, 'req-1').body;
  assert.equal(body.error.details.token, '[Redacted]');
  assert.equal(body.error.requestId, 'req-1');
});

function rejection(promise) {
  return promise.then(() => { throw new Error('expected rejection'); }, error => error);
}
