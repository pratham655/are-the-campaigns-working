import test from 'node:test';
import assert from 'node:assert/strict';
import { isSettledByCutoff } from '../src/db_tools.js';
import { checkLimit, roundHalfEven } from '../src/verifier.js';

test('published report with a future settlement date is not settled at the cutoff', () => {
  assert.equal(isSettledByCutoff({ count: 12, reported_on: '2026-12-10', settles_on: '2026-12-16' }, '2026-12-14'), false);
});

test('report is settled on its settlement date', () => {
  assert.equal(isSettledByCutoff({ count: 12, reported_on: '2026-12-10', settles_on: '2026-12-14' }, '2026-12-14'), true);
});

test('reports without separate settlement dates remain usable when values exist', () => {
  assert.equal(isSettledByCutoff({ count: 0, reported_on: '2026-12-10', settles_on: null }, '2026-12-14'), true);
});

test('secondary report settlement requires both numerator and denominator', () => {
  assert.equal(isSettledByCutoff({ numerator: null, denominator: 20, settles_on: null }, '2026-12-14'), false);
  assert.equal(isSettledByCutoff({ numerator: 2, denominator: 20, settles_on: null }, '2026-12-14'), true);
});

test('strict comparison operators remain strict', () => {
  assert.equal(checkLimit(10, '<', 10), false);
  assert.equal(checkLimit(10, '<=', 10), true);
  assert.equal(checkLimit(10, '>', 10), false);
  assert.equal(checkLimit(10, '>=', 10), true);
});

test('money rounding uses half-even at ties', () => {
  assert.equal(roundHalfEven(1.225, 2), 1.22);
  assert.equal(roundHalfEven(1.235, 2), 1.24);
});
