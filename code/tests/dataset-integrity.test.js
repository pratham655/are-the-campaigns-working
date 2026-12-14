import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCSV } from '../src/csv_utils.js';
import { CampaignDataToolbox } from '../src/db_tools.js';
import { buildCaseEvidenceBundle, computeDeterministicOptimalAllocations } from '../src/verifier.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const datasetDir = process.env.CHALLENGE_DATASET || path.resolve(here, '../../../dataset');

test('all 500 scored cases use only matching client-campaign ads as funding candidates', { skip: !fs.existsSync(path.join(datasetDir, 'marketing_requests.csv')) }, () => {
  const requests = parseCSV(fs.readFileSync(path.join(datasetDir, 'marketing_requests.csv'), 'utf8'));
  const toolbox = new CampaignDataToolbox(datasetDir);
  try {
    for (const request of requests) {
      const bundle = buildCaseEvidenceBundle(request, toolbox);
      for (const c of bundle.candidate_metrics) {
        if (c.eligible_to_fund) {
          assert.ok(c.qualifying_outcomes !== null, `${request.case_id} cannot fund unconfirmed outcomes`);
          assert.equal(c.secondary.status, 'confirmed', `${request.case_id} cannot fund an unsettled secondary guardrail`);
          assert.equal(c.secondary.meets_limit, true, `${request.case_id} must pass its secondary limit`);
        }
        const ad = toolbox.getAd(c.ad_variant_id);
        assert.ok(ad, `candidate ${c.ad_variant_id} must exist in the ad catalog`);
        assert.equal(ad.campaign_id, request.campaign_id, `${request.case_id} must not use another campaign's ad`);
        assert.notEqual(ad.ad_source, 'peer', `${request.case_id} must not fund peer ads`);
      }
    }
  } finally {
    toolbox.close();
  }
});


test('fixed multi-market booking alternatives are resolved from request text and case scopes', { skip: !fs.existsSync(path.join(datasetDir, 'marketing_requests.csv')) }, () => {
  const requests = parseCSV(fs.readFileSync(path.join(datasetDir, 'marketing_requests.csv'), 'utf8'));
  const toolbox = new CampaignDataToolbox(datasetDir);
  try {
    for (const caseId of ['case_293', 'case_442']) {
      const request = requests.find((r) => r.case_id === caseId);
      assert.ok(request, `request ${caseId} should exist`);
      const bundle = buildCaseEvidenceBundle(request, toolbox);
      const plan = computeDeterministicOptimalAllocations(bundle);
      assert.deepEqual(
        plan.allocations.map((a) => [a.ad_variant_id, a.scope.scope_id, a.allocation_usd]).sort(),
        [
          ['ad_12', caseId === 'case_293' ? 'scope_292' : 'scope_294', 58],
          ['ad_13', caseId === 'case_293' ? 'scope_291' : 'scope_293', 42],
        ].sort()
      );
      assert.equal(plan.unallocated, 20);
    }
  } finally {
    toolbox.close();
  }
});


test('separate zero-rate requirements are resolved from available secondary metrics', { skip: !fs.existsSync(path.join(datasetDir, 'marketing_requests.csv')) }, () => {
  const requests = parseCSV(fs.readFileSync(path.join(datasetDir, 'marketing_requests.csv'), 'utf8'));
  const toolbox = new CampaignDataToolbox(datasetDir);
  try {
    const request = requests.find((r) => r.case_id === 'case_382');
    assert.ok(request);
    const bundle = buildCaseEvidenceBundle(request, toolbox);
    assert.ok(bundle.candidate_metrics.length > 0);
    for (const candidate of bundle.candidate_metrics) {
      assert.equal(candidate.extra_checks[0]?.metric, 'live_mode_misrouting_rate');
      assert.equal(candidate.extra_checks[0]?.required, '=== 0');
    }
  } finally {
    toolbox.close();
  }
});

test('non-comparable completed A/B populations remain unresolved', { skip: !fs.existsSync(path.join(datasetDir, 'marketing_requests.csv')) }, () => {
  const requests = parseCSV(fs.readFileSync(path.join(datasetDir, 'marketing_requests.csv'), 'utf8'));
  const toolbox = new CampaignDataToolbox(datasetDir);
  try {
    const unresolved = new Set();
    for (const request of requests) {
      const bundle = buildCaseEvidenceBundle(request, toolbox);
      for (const comparison of bundle.ab_tests) {
        if (comparison.pooling_status === 'unresolved') {
          assert.ok(comparison.excluded_delivery_ids.length > 0 || comparison.pooling_blocker);
          for (const arm of comparison.arms) {
            assert.equal(arm.spend_usd, null, `${comparison.comparison_id} must not expose partial pooled spend`);
            assert.equal(arm.qualifying_outcomes, null, `${comparison.comparison_id} must not expose partial pooled outcomes`);
            assert.equal(arm.cost_per_outcome, null, `${comparison.comparison_id} must not expose partial pooled cost`);
            assert.equal(arm.secondary_rate_pct, null, `${comparison.comparison_id} must not expose partial pooled guardrails`);
            assert.equal(arm.primary_status, 'unresolved');
          }
          unresolved.add(comparison.comparison_id);
        }
      }
    }
    assert.equal(unresolved.size, 4);
  } finally {
    toolbox.close();
  }
});
