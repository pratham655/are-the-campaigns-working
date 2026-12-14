import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeComparisonPlans } from '../src/verifier.js';

const caseRow = {
  budget_usd: 155,
  question: 'Propose one follow-up A/B test on the rollout-ready creative.',
  secondary_metric: 'invalid_estimate_rate',
  secondary_operator: '<=',
  secondary_limit_pct: 8,
};
const bundle = { constraints: { test_slot_rules: { estimated_cost_usd: null } } };

test('proposed test cannot claim budget when rollout has consumed the entire budget', () => {
  const [result] = normalizeComparisonPlans(caseRow, bundle, [{
    status: 'proposed', estimated_cost_usd: 155, available_for_test_usd: 155, fits_budget: true,
  }], [{ allocation_usd: 155 }]);
  assert.equal(result.available_for_test_usd, 0);
  assert.equal(result.fits_budget, false);
});

test('proposed test availability is calculated after rollout allocations', () => {
  const [result] = normalizeComparisonPlans(caseRow, bundle, [{
    status: 'proposed', estimated_cost_usd: 54, available_for_test_usd: 999, fits_budget: true,
  }], [{ allocation_usd: 68 }]);
  assert.equal(result.available_for_test_usd, 87);
  assert.equal(result.fits_budget, true);
});

test('missing proposed comparison is synthesized from an awaiting-approval draft question', () => {
  const request = {
    ...caseRow,
    question: 'The draft creative question is ‘should retailer availability appear before the festive montage?’ The test is awaiting approval. Recommend a comparison.',
  };
  const [result] = normalizeComparisonPlans(request, bundle, [], [{ allocation_usd: 87 }]);
  assert.equal(result.status, 'proposed');
  assert.equal(result.comparison_id, null);
  assert.match(result.varied[0], /Position of retailer availability relative to the festive montage/i);
  assert.match(result.arms[1], /retailer availability before the festive montage/i);
  assert.equal(result.available_for_test_usd, 68);
  assert.match(result.decision_rule, /invalid_estimate_rate/);
});

test('existing analyzed comparisons are preserved and not treated as test spend', () => {
  const analyzed = { status: 'analyzed', comparison_id: 'ab-test_1', finding: 'Completed test.' };
  const result = normalizeComparisonPlans(caseRow, bundle, [analyzed], [{ allocation_usd: 155 }]);
  assert.deepEqual(result, [analyzed]);
});
