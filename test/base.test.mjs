import { Controller, Get } from '@nestjs/common';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../dist/src/app.js';
import { loadConfig } from '../dist/src/platform/config.js';
import { DomainError } from '../dist/src/domain/error.js';
import { parsePositiveToman, toRial } from '../dist/src/modules/wallet/money.js';

test('IRT preserves integers beyond Number precision and rejects ambiguous inputs', () => {
  assert.equal(toRial(parsePositiveToman('9007199254740993')), '90071992547409930');
  for (const invalid of [1, '', '0', '-3', '0.5', '1e6', ' 1', '1'.repeat(39)]) {
    assert.throws(() => parsePositiveToman(invalid), DomainError);
  }
});

const envDefaults = { LOG_LEVEL: 'silent', DATABASE_URL: 'postgresql://localhost/wallet' };

test('configuration fails before the server starts', () => {
  for (const env of [{ PORT: '0' }, { PORT: '65536' }, { LOG_LEVEL: 'all' }, { LOG_DESTINATION: 'paper' }, { HOST: ' ' }, { DATABASE_URL: '' }, { SERVICE_NAME: '../wallet' }]) {
    assert.throws(() => loadConfig({ ...envDefaults, ...env }));
  }
  const deposit = loadConfig(envDefaults, { service: 'deposit', port: '3002' });
  assert.equal(deposit.service, 'deposit');
  assert.equal(deposit.port, 3002);
  assert.equal(loadConfig({ ...envDefaults, SERVICE_NAME: 'transfer', PORT: '3004' }).service, 'transfer');
});

test('HTTP lifecycle, global errors, correlation and bounded metric labels', async t => {
  class Example {
    known() { throw new DomainError('INSUFFICIENT_FUNDS'); }
    failure() { throw new Error('private-provider-detail'); }
  }
  Controller()(Example);
  for (const [method, path] of [['known', 'example/:id'], ['failure', 'failure']]) {
    Get(path)(Example.prototype, method, Object.getOwnPropertyDescriptor(Example.prototype, method));
  }
  let dbReady = true;
  const { app, beginDrain } = await buildApp(loadConfig(envDefaults), async () => dbReady, [Example]);
  t.after(() => app.close());
  const live = await app.inject('/health/live');
  assert.equal(live.statusCode, 200);
  assert.ok(live.headers['x-request-id']);
  assert.equal((await app.inject('/health/ready')).statusCode, 200);
  const known = await app.inject('/example/sensitive-user');
  assert.equal(known.statusCode, 422);
  assert.equal(known.json().code, 'WALLET.INSUFFICIENT_FUNDS');
  assert.equal(known.json().error.category, 'BUSINESS_RULE');
  assert.equal(known.json().success, false);
  assert.equal((await app.inject('/unknown-private-url')).statusCode, 404);
  const failed = await app.inject('/failure');
  assert.equal(failed.statusCode, 500);
  assert.equal(failed.json().code, 'INTERNAL.UNEXPECTED');
  assert.equal(failed.json().error.category, 'INTERNAL');
  assert.equal(JSON.stringify(failed.json()).includes('private-provider-detail'), false);
  const metrics = await app.inject('/metrics');
  assert.match(metrics.body, /http_requests_total\{[^}]*route="\/example\/:id"[^}]*\} 1/);
  assert.match(metrics.body, /http_request_duration_seconds_bucket/);
  assert.doesNotMatch(metrics.body, /sensitive-user|unknown-private-url/);
  dbReady = false;
  assert.equal((await app.inject('/health/ready')).statusCode, 503);
  dbReady = true;
  beginDrain();
  assert.equal((await app.inject('/health/ready')).statusCode, 503);
  assert.equal((await app.inject('/health/live')).statusCode, 200);
});
