import test from 'node:test';
import assert from 'node:assert/strict';
import { isConnectRefusedError, withConnectRetry } from '../server/db/pg.ts';

/**
 * Supabase session-pooler exhaustion (EMAXCONNSESSION, live
 * 2026-12-19): connect-refused errors happen before any statement
 * executes, so retrying them with backoff is safe even for writes.
 * Mid-query failures must NOT be retried (unknown outcome).
 * Synthetic errors only — no real database involved.
 */

test('isConnectRefusedError: pooler refusal shapes', () => {
  assert.equal(
    isConnectRefusedError(
      new Error('(EMAXCONNSESSION) max clients reached in session mode - max clients are limited to pool_size: 15')
    ),
    true
  );
  assert.equal(
    isConnectRefusedError(Object.assign(new Error('too many clients'), { code: '53300' })),
    true
  );
  assert.equal(
    isConnectRefusedError(new Error('timeout expired when trying to connect')),
    true
  );
  assert.equal(isConnectRefusedError(new Error('duplicate key value violates unique constraint')), false);
  assert.equal(
    isConnectRefusedError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })),
    false
  );
  assert.equal(isConnectRefusedError(null), false);
});

test('withConnectRetry: succeeds after transient refusals', async () => {
  let calls = 0;
  const result = await withConnectRetry(async () => {
    calls++;
    if (calls < 3) throw new Error('(EMAXCONNSESSION) max clients reached in session mode');
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.equal(calls, 3);
});

test('withConnectRetry: non-transient errors are not retried', async () => {
  let calls = 0;
  await assert.rejects(
    withConnectRetry(async () => {
      calls++;
      throw new Error('syntax error at or near "SELEC"');
    }),
    /syntax error/
  );
  assert.equal(calls, 1);
});

test('withConnectRetry: gives up after bounded attempts', async () => {
  let calls = 0;
  await assert.rejects(
    withConnectRetry(async () => {
      calls++;
      throw new Error('(EMAXCONNSESSION) max clients reached in session mode');
    }),
    /EMAXCONNSESSION/
  );
  assert.equal(calls, 5); // initial + 4 backoff retries
});
