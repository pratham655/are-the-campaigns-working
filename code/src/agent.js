import { CONFIG } from './config.js';
import {
  buildCaseEvidenceBundle,
  computeDeterministicOptimalAllocations,
  verifyAndNormalizePlan,
} from './verifier.js';

const AGENT_SYSTEM_PROMPT = `You are a Principal Marketing Strategy & Performance Optimization Agent for an agency managing 30 client campaigns.
Your job is to produce a rigorous, evidence-backed campaign allocation plan and creative/testing recommendation as a single valid JSON object matching the output contract.

CRITICAL RULES:
1. STRICT TEMPORAL CUTOFF (as_of): Only use evidence reported_on <= as_of and ad_limits with effective_on <= as_of. Never use future reports or future limits.
2. AUTHORITATIVE RECONCILIATION: Signed reconciliations replace earlier cumulative snapshots. Operational dashboard exports or incomplete exports do NOT override signed reconciliations.
3. ELIGIBILITY & LIMITS:
   - Only allocate budget to scopes where eligible === 1.
   - Check the secondary metric against secondary_limit_pct using secondary_operator (<= or >=). Pending (null) or unavailable secondary metrics CANNOT be funded unless the prompt explicitly specifies a worst-case adjudication check (and the worst-case passes).
   - Enforce minimum confirmed outcomes gates if stated in the prompt (e.g. "Require at least N confirmed outcomes before funding an unproven option").
   - Enforce scope max_spend_usd, active ad_limits max_spend_usd, shared caps across ads, indivisible block rules, and full-budget reservation rules.
   - CREATIVE ELIGIBILITY & PLACEMENT APPROVALS: Inspect VLM creative analyses carefully! If a prompt states a placement rule (e.g. required SKU/visual, soundless opening text, correct parlour address, or top-76% crop lock), disqualify any ad that violates it (list ad_variant_id, scope_id, source_id, and reason in "creative_disqualified_ads") and explain why. Every exclusion must cite an ad, delivery, report, segment, or signed-limit source ID retrieved for that candidate. IMPORTANT: When multiple ads share the same media_path (image or video), any media-level violation or crop clearance applies to ALL ads sharing that asset! The verifier propagates asset-level exclusions to every candidate reusing that media path. If an image shows the wrong store address and NO crop is allowed, disqualify ALL ads using that image and leave budget unallocated; if an approved crop (e.g. top 76%) removes the offending bottom address, ALL ads using it remain eligible, so fund the best-performing compliant ad.
   - QUANTITATIVE OPTIMALITY: When multiple ads are creative-eligible in a scope, always follow the highest-efficiency quantitative winner (matching quantitative_baseline_allocation unless a specific creative rule, worst-case audit, or fixed bundle constraint requires otherwise). Ensure allocations_json matches your rationale 100%!
4. OBJECTIVES:
   - cost_per_outcome: minimize spend_usd / qualifying_outcomes among eligible passing options.
   - max_confirmed_outcomes: for continuous budgets, maximize outcomes per dollar; for fixed indivisible booking blocks, project floor(block_budget / hist_spend * hist_outcomes) and pick at most one block.
   - net_value: for continuous budgets, maximize net contribution per dollar spent; for full-budget reservation alternatives, project floor(res_price * hist_outcomes / hist_spend) * (signed_contrib - incentive) - res_price, pick at most one positive option or leave unallocated if <= 0.
5. A/B COMPARISONS & CREATIVE RECOMMENDATIONS:
   - For completed A/B tests in the evidence, output an entry with status="analyzed", exact comparison_id, arms (e.g. ["arm_01", "arm_02"]), varied (array of strings), held_fixed (array of strings), and finding (citing spend, outcomes, primary & secondary rates, pooled if multi-delivery, and whether the comparison actually isolates the claimed edit).
   - If pooling_status is "unresolved", do NOT calculate pooled lift, select a winner, or use the comparison to justify funding. Mark the comparison unresolved, explain the blocker, and list excluded_delivery_ids. Arm metrics are intentionally null because the available subset is not a valid full-arm estimate.
   - For proposed A/B tests (when requested or useful), output status="proposed", comparison_id=null, short arm names, varied, held_fixed, decision_rule. If the request or ad_limits specify test costs or review deadlines, include estimated_cost_usd, available_for_test_usd (budget remaining after rollout), fits_budget (boolean), and fits_deadline (boolean, ONLY when a test result deadline is given).
   - Note: unallocated_budget_usd is computed from rollout allocations ONLY (never subtract proposed test costs from unallocated_budget_usd).
   - For creative_recommendations_json, include ad_variant_id (or null for a brand-new creative brief), element, reference (exact timestamp like "00:03–00:04", image detail, or line of copy), proposed_change, reason, and source_id.
6. EVIDENCE REFS & RATIONALE:
   - Cite exact source_ids (case_id, scope_id, delivery_id, outcome-report_id, secondary-report_id, ad-limit_id, ab-test_id, video-segment_id, ad_id) — include the outcome-report_* and secondary-report_* IDs that support your primary and secondary figures.
   - Start rationale with a direct, unambiguous answer to the client's question (e.g., "Yes/No...", which ad gets funded and why) and include every requested calculation (claims per $100, percentage-point cushion, worst-case rates, benchmark usability, or creative brief details).`;

const SINGLE_SCHEMA_HINT = `OUTPUT JSON SCHEMA:
{
  "case_id": "case_xx",
  "creative_disqualified_ads": [{"ad_variant_id": "ad_x", "scope_id": "scope_y", "reason": "..."}],
  "allocations_json": [{"ad_variant_id": "ad_x", "scope": {"scope_id": "scope_y"}, "allocation_usd": 100}],
  "unallocated_budget_usd": 0,
  "creative_recommendations_json": [
    {"ad_variant_id": "ad_x", "element": "...", "reference": "...", "proposed_change": "...", "reason": "...", "source_id": "..."}
  ],
  "comparisons_json": [
    {
      "status": "analyzed" | "proposed",
      "comparison_id": "ab-test_xx" | null,
      "arms": ["..."],
      "varied": ["..."],
      "held_fixed": ["..."],
      "finding": "for analyzed only",
      "decision_rule": "for proposed only",
      "estimated_cost_usd": 50,
      "available_for_test_usd": 60,
      "fits_budget": true,
      "fits_deadline": true
    }
  ],
  "evidence_refs_json": [{"source_id": "...", "detail": "..."}],
  "rationale": "concise plain-text summary answering the request completely"
}`;

function compactCaseEvidence(bundle) {
  const compactCandidates = bundle.candidate_metrics.map((c) => ({
    ad_variant_id: c.ad_variant_id,
    scope_id: c.scope_id,
    region: c.region,
    spend_usd: c.spend_usd,
    qualifying_outcomes: c.qualifying_outcomes,
    primary: c.primary,
    secondary: c.secondary,
    extra_checks: c.extra_checks,
    passes_min_outcomes: c.passes_min_outcomes,
    effective_cap_usd: c.effective_cap_usd,
    indivisible_block_usd: c.indivisible_block_usd,
    unit_contribution_after_incentive_usd: c.unit_contribution_after_incentive_usd,
    eligible_to_fund_quantitatively: c.eligible_to_fund,
    active_ad_limit: c.active_ad_limit
      ? {
          limit_id: c.active_ad_limit.limit_id,
          max_spend_usd: c.active_ad_limit.max_spend_usd,
          effective_on: c.active_ad_limit.effective_on,
          reason: c.active_ad_limit.reason,
        }
      : null,
    deliveries: c.deliveries.map((d) => ({
      delivery_id: d.delivery.delivery_id,
      delivery_date: d.delivery.delivery_date,
      impressions: d.delivery.impressions,
      clicks: d.delivery.clicks,
      interactions: d.delivery.interactions,
      video_starts: d.delivery.video_starts,
      spend_usd: d.delivery.spend_usd,
      authoritative_outcome: d.authoritative_outcome
        ? {
            report_id: d.authoritative_outcome.report_id,
            count: d.authoritative_outcome.count,
            reported_on: d.authoritative_outcome.reported_on,
            settles_on: d.authoritative_outcome.settles_on,
            measurement_definition: d.authoritative_outcome.measurement_definition,
          }
        : null,
      other_outcome_reports: d.all_outcome_reports
        .filter((o) => !d.authoritative_outcome || o.report_id !== d.authoritative_outcome.report_id)
        .map((o) => ({
          report_id: o.report_id,
          stage: o.stage,
          event: o.event,
          count: o.count,
          reported_on: o.reported_on,
          measurement_definition: o.measurement_definition,
        })),
      all_secondary_reports: d.all_secondary_reports.map((s) => ({
        report_id: s.report_id,
        metric: s.metric,
        numerator: s.numerator,
        denominator: s.denominator,
        window_days: s.window_days,
        reported_on: s.reported_on,
        settles_on: s.settles_on,
      })),
      video_segments: d.video_segments.map((v) => ({
        segment_report_id: v.segment_report_id,
        start_sec: v.start_sec,
        end_sec: v.end_sec,
        playbacks_at_start: v.playbacks_at_start,
        playbacks_at_end: v.playbacks_at_end,
        cta_clicks: v.cta_clicks,
        cta_per_100_starts: v.cta_per_100_starts,
      })),
    })),
  }));

  return {
    request: bundle.case_row,
    eligible_scopes: bundle.scopes.eligible,
    ineligible_scopes: bundle.scopes.ineligible.map((s) => ({
      scope_id: s.scope_id,
      region: s.region,
      country: s.country,
      audience: s.audience,
      eligible: s.eligible,
      max_spend_usd: s.max_spend_usd,
    })),
    future_limits_after_cutoff: bundle.future_limits.map((l) => ({
      limit_id: l.limit_id,
      scope_id: l.scope_id,
      ad_id: l.ad_id,
      max_spend_usd: l.max_spend_usd,
      effective_on: l.effective_on,
      reason: l.reason,
    })),
    constraints: bundle.constraints,
    candidate_metrics: compactCandidates,
    quantitative_baseline_allocation: computeDeterministicOptimalAllocations(bundle),
    ab_tests: bundle.ab_tests,
    reference_extracts: bundle.reference_extracts,
  };
}

export class CampaignAgent {
  constructor(toolbox, mediaAnalyzer, geminiClient, traceLogger = null) {
    this.toolbox = toolbox;
    this.mediaAnalyzer = mediaAnalyzer;
    this.gemini = geminiClient;
    this.traceLogger = traceLogger;
  }

  async _getCreativeCatalog(campaignIds, bundles) {
    const relevantAdIds = new Set();
    for (const cid of campaignIds) {
      for (const a of this.toolbox.getAdsForCampaign(cid)) relevantAdIds.add(a.ad_id);
    }
    for (const b of bundles) {
      for (const c of b.candidate_metrics) relevantAdIds.add(c.ad_variant_id);
      for (const d of b.ineligible_deliveries) relevantAdIds.add(d.delivery.ad_id);
      for (const r of b.reference_extracts) if (r.ad) relevantAdIds.add(r.ad.ad_id);
      for (const p of b.peer_deliveries) if (p.ad) relevantAdIds.add(p.ad.ad_id);
    }

    const creativeMap = new Map();
    for (const adId of relevantAdIds) {
      const ad = this.toolbox.getAd(adId);
      if (!ad) continue;
      const vlm = await this.mediaAnalyzer.analyzeAd(ad);
      creativeMap.set(adId, {
        ad_id: ad.ad_id,
        campaign_id: ad.campaign_id,
        ad_source: ad.ad_source,
        brand: ad.brand,
        ad_copy: ad.ad_copy,
        cta: ad.cta,
        media_path: ad.media_path,
        vlm_analysis: vlm,
      });
    }
    return creativeMap;
  }

  async _repairSingleCase(caseRow, bundle, creativeMap, previousErrors) {
    const brief = bundle.brief ? bundle.brief.text : null;
    const payload = {
      campaign_brief: brief,
      creative_vlm_analyses: Object.fromEntries(creativeMap.entries()),
      case_evidence: compactCaseEvidence(bundle),
    };
    const repairPrompt = `${SINGLE_SCHEMA_HINT}\n\nEVIDENCE BUNDLE:\n${JSON.stringify(payload)}\n\nPREVIOUS VERIFICATION ERRORS TO FIX:\n${previousErrors.join('\n')}\n\nReturn ONLY the corrected JSON object for ${caseRow.case_id}.`;

    const res = await this.gemini.generateJson({
      model: CONFIG.reasoningModel,
      fallbackModels: CONFIG.reasoningFallbackModels,
      phase: 'agent_repair',
      systemInstruction: AGENT_SYSTEM_PROMPT,
      contents: repairPrompt,
      temperature: 0.0,
    });
    return res.json;
  }

  async solveBatch(caseRows) {
    const startTime = Date.now();
    const bundles = caseRows.map((r) => buildCaseEvidenceBundle(r, this.toolbox));
    const campaignIds = [...new Set(caseRows.map((r) => r.campaign_id))];
    const creativeMap = await this._getCreativeCatalog(campaignIds, bundles);

    const briefs = {};
    for (const cid of campaignIds) {
      const b = this.toolbox.getCampaignBrief(cid);
      if (b) briefs[cid] = b.text;
    }

    const peerDeliveriesByCampaign = {};
    for (let i = 0; i < caseRows.length; i++) {
      const cid = caseRows[i].campaign_id;
      if (!peerDeliveriesByCampaign[cid] && bundles[i].peer_deliveries.length) {
        peerDeliveriesByCampaign[cid] = bundles[i].peer_deliveries;
      }
    }

    const batchPayload = {
      shared_campaign_briefs: briefs,
      shared_creative_vlm_analyses: Object.fromEntries(creativeMap.entries()),
      shared_peer_deliveries: peerDeliveriesByCampaign,
      cases: bundles.map((b) => compactCaseEvidence(b)),
    };

    const batchPrompt = `Analyze ALL ${caseRows.length} marketing requests in the batch below and return a JSON object with a single key "plans" containing an array of exactly ${caseRows.length} plan objects (one per case_id in the same order).

Each item inside "plans" MUST follow this schema:
${SINGLE_SCHEMA_HINT}

BATCH EVIDENCE PAYLOAD:
${JSON.stringify(batchPayload)}`;

    let rawPlansById = new Map();
    let batchModelUsed = CONFIG.reasoningModel;
    try {
      const res = await this.gemini.generateJson({
        model: CONFIG.reasoningModel,
        fallbackModels: CONFIG.reasoningFallbackModels,
        phase: 'agent_reasoning_batch',
        systemInstruction: AGENT_SYSTEM_PROMPT,
        contents: batchPrompt,
        temperature: 0.1,
      });
      batchModelUsed = res.model;
      const arr = Array.isArray(res.json?.plans) ? res.json.plans : Array.isArray(res.json) ? res.json : [];
      for (const p of arr) {
        if (p?.case_id) rawPlansById.set(p.case_id, p);
      }
    } catch (err) {
      console.warn(`Batch call failed (${err.message}); falling back to individual calls for this batch.`);
    }

    const outputs = [];
    for (let i = 0; i < caseRows.length; i++) {
      const caseRow = caseRows[i];
      const bundle = bundles[i];
      let rawPlan = rawPlansById.get(caseRow.case_id) || null;
      let attempts = rawPlan ? 1 : 0;

      if (!rawPlan) {
        attempts++;
        rawPlan = await this._repairSingleCase(caseRow, bundle, creativeMap, [
          'Case was missing from batch response; generate full plan for this case.',
        ]);
      }

      let verification = verifyAndNormalizePlan(caseRow, bundle, rawPlan);
      if (!verification.valid) {
        attempts++;
        try {
          rawPlan = await this._repairSingleCase(caseRow, bundle, creativeMap, verification.errors);
          verification = verifyAndNormalizePlan(caseRow, bundle, rawPlan);
        } catch (err) {
          // Keep going to deterministic fallback below
        }
      }

      let fallbackApplied = false;
      if (!verification.valid) {
        fallbackApplied = true;
        const blocked = new Set();
        if (Array.isArray(rawPlan?.creative_disqualified_ads)) {
          for (const b of rawPlan.creative_disqualified_ads) {
            if (b?.ad_variant_id && b?.scope_id) blocked.add(`${b.ad_variant_id}::${b.scope_id}`);
            else if (b?.ad_variant_id) blocked.add(b.ad_variant_id);
          }
        }
        const safeOpt = computeDeterministicOptimalAllocations(bundle, blocked);
        rawPlan = rawPlan || {};
        rawPlan.allocations_json = safeOpt.allocations;
        rawPlan.unallocated_budget_usd = safeOpt.unallocated;
        if (!rawPlan.rationale) {
          rawPlan.rationale = `Allocated budget across eligible scopes within secondary limits and caps; unallocated $${safeOpt.unallocated}.`;
        }
        verification = verifyAndNormalizePlan(caseRow, bundle, rawPlan);
      }

      const trace = {
        case_id: caseRow.case_id,
        campaign_id: caseRow.campaign_id,
        as_of: caseRow.as_of,
        model_used: batchModelUsed,
        batch_size: caseRows.length,
        duration_ms: Date.now() - startTime,
        attempts,
        fallback_applied: fallbackApplied,
        tools_invoked: [
          'getCampaignBrief',
          'getCaseScopes',
          'getAdLimits',
          'getDeliveriesAndReports',
          'getAbTestsForDeliveries',
          'getVideoSegments',
          'mediaAnalyzer.analyzeAd',
          'verifyAndNormalizePlan',
        ],
        ads_inspected: Array.from(creativeMap.keys()),
        verifier_valid: verification.valid,
        verifier_errors: verification.errors,
        verifier_warnings: verification.warnings,
        final_allocations: verification.normalizedPlan.allocations_json,
        unallocated_budget_usd: verification.normalizedPlan.unallocated_budget_usd,
      };

      if (this.traceLogger) {
        this.traceLogger.logCase(trace);
      }
      outputs.push({ plan: verification.normalizedPlan, trace, bundle });
    }

    return outputs;
  }

  async solveCase(caseRow) {
    const res = await this.solveBatch([caseRow]);
    return res[0];
  }
}
