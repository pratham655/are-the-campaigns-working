import test from 'node:test';
import assert from 'node:assert/strict';
import { isSettledByCutoff } from '../src/db_tools.js';
import { checkLimit, roundHalfEven, computeDeterministicOptimalAllocations } from '../src/verifier.js';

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


test('indivisible placements are either funded at the complete block price or skipped', () => {
  const makeBundle = (budget) => ({
    constraints: {
      budget_usd: budget,
      is_fixed_bundle_plan: false,
      is_full_budget_reservation_case: false,
      is_indivisible_block_case: false,
      shared_cap: null,
    },
    scopes: { eligible: [{ scope_id: 'scope_1', max_spend_usd: null }] },
    candidate_metrics: [
      {
        ad_variant_id: 'ad_block',
        scope_id: 'scope_1',
        eligible_to_fund: true,
        rank_score: 10,
        indivisible_block_usd: 120,
        effective_cap_usd: 120,
        active_ad_limit: { max_spend_usd: 120 },
      },
      {
        ad_variant_id: 'ad_continuous',
        scope_id: 'scope_1',
        eligible_to_fund: true,
        rank_score: 5,
        indivisible_block_usd: null,
        effective_cap_usd: null,
        active_ad_limit: null,
      },
    ],
  });

  const underfunded = computeDeterministicOptimalAllocations(makeBundle(100));
  assert.deepEqual(underfunded.allocations, [
    { ad_variant_id: 'ad_continuous', scope: { scope_id: 'scope_1' }, allocation_usd: 100 },
  ]);
  assert.equal(underfunded.unallocated, 0);

  const funded = computeDeterministicOptimalAllocations(makeBundle(150));
  assert.deepEqual(funded.allocations, [
    { ad_variant_id: 'ad_block', scope: { scope_id: 'scope_1' }, allocation_usd: 120 },
    { ad_variant_id: 'ad_continuous', scope: { scope_id: 'scope_1' }, allocation_usd: 30 },
  ]);
  assert.equal(funded.unallocated, 0);
});
