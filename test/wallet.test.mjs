import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import test from 'node:test';
import { DomainError } from '../dist/src/domain/error.js';
import { verifyHmacSignature } from '../dist/src/modules/providers/simulator.client.js';
import { tehranBusinessDate, validateIban } from '../dist/src/modules/wallet/money.js';
import { buildApp } from '../dist/src/app.js';
import { loadConfig } from '../dist/src/platform/config.js';
import { openDatabase } from '../dist/src/platform/database.js';
import { DepositController, DEPOSIT_DEPS } from '../dist/src/modules/deposits/deposit.controller.js';
import { DATABASE, WalletController } from '../dist/src/modules/wallet/wallet.controller.js';
import { WEBHOOK_SECRET, WITHDRAWAL_DEPS, WithdrawalController } from '../dist/src/modules/withdrawals/withdrawal.controller.js';

test('IBAN validation, Tehran date, and HMAC signature verification', () => {
  assert.equal(validateIban('ir120120000000001234567890'), 'IR120120000000001234567890');
  assert.throws(() => validateIban('IR123'), DomainError);
  assert.match(tehranBusinessDate(new Date('2026-11-24T21:00:00Z')), /^\d{4}-\d{2}-\d{2}$/);

  const body = Buffer.from('{"requestId":"wd_123","status":"SUCCEEDED"}', 'utf8');
  const secret = 'hamtapay-sim-secret';
  const sig = createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifyHmacSignature(body, sig, secret), true);
  assert.equal(verifyHmacSignature(body, '0'.repeat(64), secret), false);
  assert.equal(verifyHmacSignature(body, undefined, secret), false);
});

const testDbUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;

test('integration & concurrency: deposit, idempotency, rules, webhooks, ledger pagination, 100 concurrent withdrawals', { skip: !testDbUrl }, async t => {
  const db = openDatabase(testDbUrl, () => {});
  t.after(() => db.close());
  await db.migrate();

  const pspOrders = new Map();
  const fakeProvider = {
    async createPspPayment(input) {
      const token = `tok_${randomUUID()}`;
      pspOrders.set(token, { amount: input.amount, orderId: input.orderId });
      return { token, paymentUrl: `http://simulator:8080/psp/pay/${token}` };
    },
    async verifyPspPayment(token) {
      const ord = pspOrders.get(token);
      return { code: 100, status: 'SUCCEEDED', amount: ord.amount, refId: `ref_${token}` };
    },
    async getPspPayment(token) {
      const ord = pspOrders.get(token);
      return { status: 'SUCCEEDED', amount: ord?.amount };
    },
    async submitPayout(input) {
      return { requestId: input.requestId, status: 'PENDING' };
    },
    async getPayout(requestId) {
      return { requestId, status: 'PENDING' };
    },
  };

  const webhookSecret = 'test-secret';
  const config = loadConfig({ LOG_LEVEL: 'silent', DATABASE_URL: testDbUrl });
  const depositDeps = { db, provider: fakeProvider, publicBaseUrl: 'http://127.0.0.1:3000', pspAmountUnit: 'IRR' };
  const withdrawalDeps = { db, provider: fakeProvider };
  const { app } = await buildApp(
    config,
    db.ready,
    [WalletController, DepositController, WithdrawalController],
    undefined,
    [
      { provide: DATABASE, useValue: db },
      { provide: DEPOSIT_DEPS, useValue: depositDeps },
      { provide: WITHDRAWAL_DEPS, useValue: withdrawalDeps },
      { provide: WEBHOOK_SECRET, useValue: webhookSecret },
    ],
  );
  t.after(() => app.close());

  const userId = `user_${randomUUID()}`;
  const richUser = `rich_${randomUUID()}`;
  const iban = 'IR120120000000001234567890';
  t.after(async () => {
    await db.query(`DELETE FROM withdrawals WHERE user_id IN ($1, $2)`, [userId, richUser]).catch(() => undefined);
    await db.query(`DELETE FROM deposits WHERE user_id IN ($1, $2)`, [userId, richUser]).catch(() => undefined);
    await db.query(`DELETE FROM daily_usage WHERE user_id IN ($1, $2)`, [userId, richUser]).catch(() => undefined);
  });

  // Non-UUID lookup returns 404 cleanly
  assert.equal((await app.inject({ method: 'GET', url: '/deposits/not-a-uuid' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/withdrawals/not-a-uuid' })).statusCode, 404);

  // 1. Deposit 1,000,000 IRT + Idempotency replay & key-reuse
  const depKey = `dep_${userId}`;
  const depRes = await app.inject({
    method: 'POST',
    url: '/deposits',
    headers: { 'idempotency-key': depKey },
    payload: { userId, amount: '1000000' },
  });
  assert.equal(depRes.statusCode, 201);
  const { depositId, paymentUrl } = depRes.json();

  const depReplay = await app.inject({
    method: 'POST',
    url: '/deposits',
    headers: { 'idempotency-key': depKey },
    payload: { userId, amount: '1000000' },
  });
  assert.equal(depReplay.statusCode, 201);
  assert.equal(depReplay.json().depositId, depositId);

  const depMismatch = await app.inject({
    method: 'POST',
    url: '/deposits',
    headers: { 'idempotency-key': depKey },
    payload: { userId, amount: '2000000' },
  });
  assert.equal(depMismatch.statusCode, 422);
  assert.equal(depMismatch.json().code, 'IDEMPOTENCY_KEY_REUSED');

  const token = paymentUrl.split('/').pop();
  const cbRes = await app.inject({
    method: 'POST',
    url: '/webhooks/psp',
    payload: { token, orderId: depositId, status: 'SUCCEEDED' },
  });
  assert.equal(cbRes.statusCode, 200);
  assert.equal(cbRes.json().status, 'SUCCEEDED');

  // Business rules: invalid IBAN & below minimum
  const badIban = await app.inject({
    method: 'POST',
    url: '/withdrawals',
    headers: { 'idempotency-key': `bad_iban_${userId}` },
    payload: { userId, currency: 'IRT', amount: '100000', destination: 'IR999' },
  });
  assert.equal(badIban.statusCode, 400);
  assert.equal(badIban.json().code, 'INVALID_DESTINATION');

  const belowMin = await app.inject({
    method: 'POST',
    url: '/withdrawals',
    headers: { 'idempotency-key': `below_min_${userId}` },
    payload: { userId, currency: 'IRT', amount: '50000', destination: iban },
  });
  assert.equal(belowMin.statusCode, 422);
  assert.equal(belowMin.json().code, 'BELOW_MINIMUM');

  // 2. Fire 100 concurrent withdrawals of 100,000 IRT each (balance 1,000,000 -> 10 succeed, 90 rejected)
  const results = await Promise.all(
    Array.from({ length: 100 }, (_, i) =>
      app.inject({
        method: 'POST',
        url: '/withdrawals',
        headers: { 'idempotency-key': `wd_${userId}_${i}` },
        payload: { userId, currency: 'IRT', amount: '100000', destination: iban },
      }),
    ),
  );

  const succeeded = results.filter(r => r.statusCode === 201);
  const rejected = results.filter(r => r.statusCode === 422 && r.json().code === 'INSUFFICIENT_FUNDS');
  assert.equal(succeeded.length, 10);
  assert.equal(rejected.length, 90);

  const wallet = await app.inject({ method: 'GET', url: `/wallets/${userId}` });
  assert.equal(wallet.statusCode, 200);
  assert.equal(wallet.json().balances[0].available, '0');
  assert.equal(wallet.json().balances[0].reserved, '1000000');

  // 3. Payout webhook HMAC verification + settle & release
  const firstWdId = succeeded[0].json().withdrawalId;
  const secondWdId = succeeded[1].json().withdrawalId;
  const reqIdsRes = await db.query(
    'SELECT id, request_id FROM withdrawals WHERE id = ANY($1::uuid[])',
    [[firstWdId, secondWdId]],
  );
  const reqIdByWd = new Map(reqIdsRes.rows.map(r => [r.id, r.request_id]));

  const badSigRes = await app.inject({
    method: 'POST',
    url: '/webhooks/payout',
    headers: { 'content-type': 'application/json', 'x-signature': '0'.repeat(64) },
    payload: JSON.stringify({ requestId: reqIdByWd.get(firstWdId), status: 'SUCCEEDED' }),
  });
  assert.equal(badSigRes.statusCode, 401);

  const settlePayload = JSON.stringify({ requestId: reqIdByWd.get(firstWdId), status: 'SUCCEEDED', refId: 'bank_1' });
  const settleSig = createHmac('sha256', webhookSecret).update(settlePayload).digest('hex');
  const settleRes = await app.inject({
    method: 'POST',
    url: '/webhooks/payout',
    headers: { 'content-type': 'application/json', 'x-signature': settleSig },
    payload: settlePayload,
  });
  assert.equal(settleRes.statusCode, 200);
  assert.equal(settleRes.json().status, 'SUCCEEDED');

  const releasePayload = JSON.stringify({ requestId: reqIdByWd.get(secondWdId), status: 'FAILED', refId: 'bank_2' });
  const releaseSig = createHmac('sha256', webhookSecret).update(releasePayload).digest('hex');
  const releaseRes = await app.inject({
    method: 'POST',
    url: '/webhooks/payout',
    headers: { 'content-type': 'application/json', 'x-signature': releaseSig },
    payload: releasePayload,
  });
  assert.equal(releaseRes.statusCode, 200);
  assert.equal(releaseRes.json().status, 'FAILED');

  // 4. Daily limit check on a rich user (200M limit)
  const adjRes = await app.inject({
    method: 'POST',
    url: '/internal/adjustments',
    headers: { 'idempotency-key': `adj_${richUser}` },
    payload: { userId: richUser, currency: 'IRT', amount: '300000000', reason: 'test funding' },
  });
  assert.equal(adjRes.statusCode, 201);

  const wd1 = await app.inject({
    method: 'POST',
    url: '/withdrawals',
    headers: { 'idempotency-key': `r_wd1_${richUser}` },
    payload: { userId: richUser, currency: 'IRT', amount: '200000000', destination: iban },
  });
  assert.equal(wd1.statusCode, 201);

  const wdOver = await app.inject({
    method: 'POST',
    url: '/withdrawals',
    headers: { 'idempotency-key': `r_wd2_${richUser}` },
    payload: { userId: richUser, currency: 'IRT', amount: '100000', destination: iban },
  });
  assert.equal(wdOver.statusCode, 422);
  assert.equal(wdOver.json().code, 'DAILY_LIMIT_EXCEEDED');

  // 5. Ledger cursor pagination
  const page1 = await app.inject({ method: 'GET', url: `/wallets/${userId}/ledger?limit=5` });
  assert.equal(page1.statusCode, 200);
  assert.equal(page1.json().items.length, 5);
  assert.ok(page1.json().nextCursor);
  const page2 = await app.inject({
    method: 'GET',
    url: `/wallets/${userId}/ledger?limit=5&cursor=${encodeURIComponent(page1.json().nextCursor)}`,
  });
  assert.equal(page2.statusCode, 200);
  assert.ok(page2.json().items.length >= 1);
});
