import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, DATASET_DIR, REPO_ROOT, EVAL_DIR, TRACES_DIR } from '../src/config.js';
import { parseCSV } from '../src/csv_utils.js';
import { CampaignDataToolbox } from '../src/db_tools.js';
import { GeminiClient, UsageTracker } from '../src/gemini_client.js';
import { buildCaseEvidenceBundle, verifyAndNormalizePlan } from '../src/verifier.js';

const JUDGE_SYSTEM_PROMPT = `You are a strict QA Auditor evaluating a batch of AI marketing agent outputs against retrieved evidence.
For EACH case in the batch, evaluate three pillars:
1. Evidence: Did the agent cite relevant IDs (case_id, scopes, reports, limits, creatives) and respect the as_of cutoff?
2. Reasoning: Do creative recommendations, A/B comparison findings/proposals, and arithmetic claims follow from the retrieved evidence?
3. Decision: Does the allocation and rationale directly answer the client's question, optimize the primary objective, and respect all limits?

Return ONLY a JSON object:
{
  "verdicts": [
    {
      "case_id": "case_xx",
      "verdict": "PASS" | "WARN" | "FAIL",
      "evidence_ok": true | false,
      "reasoning_ok": true | false,
      "decision_ok": true | false,
      "reason": "1-2 sentence audit explanation referencing concrete checks"
    }
  ]
}`;

async function main() {
  const args = process.argv.slice(2);
  const useLlmJudge = !args.includes('--deterministic-only');
  const inputPath = path.join(DATASET_DIR, 'marketing_requests.csv');
  const outputPath = path.join(REPO_ROOT, 'output.csv');
  const tracesPath = path.join(TRACES_DIR, 'agent_traces.jsonl');
  const evalMdPath = path.join(EVAL_DIR, 'evaluation.md');

  if (!fs.existsSync(outputPath)) {
    throw new Error(`Missing output.csv at ${outputPath}. Run "node main.js" first.`);
  }

  const reqs = parseCSV(fs.readFileSync(inputPath, 'utf8'));
  const outs = parseCSV(fs.readFileSync(outputPath, 'utf8'));
  const outMap = new Map(outs.map((o) => [o.case_id, o]));

  const tracesMap = new Map();
  if (fs.existsSync(tracesPath)) {
    for (const line of fs.readFileSync(tracesPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const t = JSON.parse(line);
      tracesMap.set(t.case_id, t);
    }
  }

  const toolbox = new CampaignDataToolbox(DATASET_DIR);
  const tracker = new UsageTracker();
  const gemini = useLlmJudge && CONFIG.apiKey ? new GeminiClient(CONFIG.apiKey, tracker) : null;

  const evalRows = [];
  for (const req of reqs) {
    const out = outMap.get(req.case_id);
    if (!out) {
      evalRows.push({
        case_id: req.case_id,
        verdict: 'FAIL',
        evidence_ok: false,
        reasoning_ok: false,
        decision_ok: false,
        reason: 'Missing row in output.csv.',
        steps: 'csv_coverage',
      });
      continue;
    }

    const bundle = buildCaseEvidenceBundle(req, toolbox);
    let parsedPlan;
    try {
      parsedPlan = {
        case_id: out.case_id,
        allocations_json: JSON.parse(out.allocations_json),
        unallocated_budget_usd: Number(out.unallocated_budget_usd),
        decision_metrics_json: JSON.parse(out.decision_metrics_json),
        creative_recommendations_json: JSON.parse(out.creative_recommendations_json),
        comparisons_json: JSON.parse(out.comparisons_json),
        evidence_refs_json: JSON.parse(out.evidence_refs_json),
        rationale: out.rationale,
      };
    } catch (e) {
      evalRows.push({
        case_id: req.case_id,
        verdict: 'FAIL',
        evidence_ok: false,
        reasoning_ok: false,
        decision_ok: false,
        reason: `Malformed JSON cell: ${e.message}`,
        steps: 'json_parse',
      });
      continue;
    }

    const check = verifyAndNormalizePlan(req, bundle, parsedPlan);
    const trace = tracesMap.get(req.case_id);
    const hasRefs = Array.isArray(parsedPlan.evidence_refs_json) && parsedPlan.evidence_refs_json.length >= 2;
    const needsComparison = bundle.ab_tests.length > 0 || /\b(?:A\/B|comparison|compare|propose a\b.*\btest|follow-up\b.*\btest)\b/i.test(req.question);
    const hasComparison = parsedPlan.comparisons_json.length > 0;

    let detVerdict = 'PASS';
    const notes = [];
    if (!check.valid) {
      detVerdict = 'FAIL';
      notes.push(check.errors.join('; '));
    }
    if (!hasRefs) {
      detVerdict = detVerdict === 'FAIL' ? 'FAIL' : 'WARN';
      notes.push('Sparse evidence_refs_json');
    }
    if (needsComparison && !hasComparison) {
      detVerdict = detVerdict === 'FAIL' ? 'FAIL' : 'WARN';
      notes.push('Expected comparison entry in comparisons_json');
    }

    evalRows.push({
      case_id: req.case_id,
      req,
      parsedPlan,
      trace,
      detVerdict,
      verdict: detVerdict,
      evidence_ok: hasRefs && check.valid,
      reasoning_ok: check.valid && (!needsComparison || hasComparison),
      decision_ok: check.valid,
      reason: notes.length ? notes.join(' | ') : 'Verified scope eligibility, as_of cutoff, budget reconciliation, and secondary limit compliance.',
      steps: trace ? trace.tools_invoked.join(', ') : 'evidence_retrieval, constraint_verification',
    });
  }

  // Batched LLM-as-Judge audit (10 cases per call -> ~50 calls total)
  if (gemini) {
    const judgeBatchSize = 10;
    const batches = [];
    for (let i = 0; i < evalRows.length; i += judgeBatchSize) {
      batches.push(evalRows.slice(i, i + judgeBatchSize));
    }
    console.log(`Running batched LLM-as-Judge audit (${CONFIG.evalModel}) across ${evalRows.length} cases in ${batches.length} batches...`);

    let nextIdx = 0;
    let done = 0;
    const rowById = new Map(evalRows.map((r) => [r.case_id, r]));
    const workers = Array.from({ length: Math.min(3, batches.length) }, async () => {
      while (nextIdx < batches.length) {
        const batch = batches[nextIdx++];
        const payload = batch
          .filter((r) => r.req)
          .map((row) => ({
            case_id: row.req.case_id,
            question: row.req.question,
            as_of: row.req.as_of,
            budget_usd: row.req.budget_usd,
            objective: row.req.objective,
            secondary_metric: row.req.secondary_metric,
            secondary_operator: row.req.secondary_operator,
            secondary_limit_pct: row.req.secondary_limit_pct,
            deterministic_verdict: row.detVerdict,
            output: {
              allocations_json: row.parsedPlan.allocations_json,
              unallocated_budget_usd: row.parsedPlan.unallocated_budget_usd,
              creative_recommendations_json: row.parsedPlan.creative_recommendations_json,
              comparisons_json: row.parsedPlan.comparisons_json,
              evidence_refs_count: row.parsedPlan.evidence_refs_json.length,
              rationale: row.parsedPlan.rationale,
            },
          }));
        try {
          const { json } = await gemini.generateJson({
            model: CONFIG.evalModel,
            fallbackModels: CONFIG.evalFallbackModels,
            phase: 'evaluation_judge',
            systemInstruction: JUDGE_SYSTEM_PROMPT,
            contents: JSON.stringify({ cases: payload }),
            temperature: 0.0,
          });
          const verdicts = Array.isArray(json?.verdicts) ? json.verdicts : [];
          for (const v of verdicts) {
            const target = rowById.get(v.case_id);
            if (!target) continue;
            target.verdict = target.detVerdict === 'FAIL' ? 'FAIL' : (v.verdict || target.detVerdict);
            target.evidence_ok = Boolean(v.evidence_ok) && target.evidence_ok;
            target.reasoning_ok = Boolean(v.reasoning_ok) && target.reasoning_ok;
            target.decision_ok = Boolean(v.decision_ok) && target.decision_ok;
            target.reason = `${v.reason} [Deterministic: ${target.detVerdict}]`;
          }
        } catch (err) {
          console.warn(`Judge batch error: ${err.message}`);
        }
        done += batch.length;
        if (done % 50 === 0 || done === evalRows.length) {
          console.log(`Evaluated ${done}/${evalRows.length} cases...`);
        }
      }
    });
    await Promise.all(workers);
  }

  const passCount = evalRows.filter((r) => r.verdict === 'PASS').length;
  const warnCount = evalRows.filter((r) => r.verdict === 'WARN').length;
  const failCount = evalRows.filter((r) => r.verdict === 'FAIL').length;
  const evalUsage = tracker.summary(evalRows.length);

  const lines = [
    '# Agent Evaluation Report',
    '',
    `- **Total scored cases evaluated**: ${evalRows.length}`,
    `- **PASS**: ${passCount}`,
    `- **WARN**: ${warnCount}`,
    `- **FAIL**: ${failCount}`,
    `- **Pass Rate**: ${((passCount / evalRows.length) * 100).toFixed(2)}%`,
    `- **Evaluator**: ${gemini ? `\`${CONFIG.evalModel}\` (with fallback) + Deterministic Constraint Verifier` : 'Deterministic Constraint Verifier'}`,
    ...(gemini ? [`- **Evaluator Judge Usage**: ${evalUsage.totalCalls} calls, ${evalUsage.totalTokens.toLocaleString('en-US')} tokens ($${evalUsage.totalCostUsd.toFixed(4)} est.)`] : []),
    '',
    '## Per-Case Verdicts',
    '',
    '| case_id | Verdict | Evidence | Reasoning | Decision | Relevant Steps | Reason |',
    '| --- | --- | :---: | :---: | :---: | --- | --- |',
  ];

  for (const r of evalRows) {
    const safeReason = String(r.reason).replace(/\|/g, '/').replace(/\r?\n+/g, ' ');
    const safeSteps = String(r.steps || '').replace(/\|/g, '/');
    lines.push(
      `| ${r.case_id} | **${r.verdict}** | ${r.evidence_ok ? 'PASS' : 'FAIL'} | ${r.reasoning_ok ? 'PASS' : 'FAIL'} | ${r.decision_ok ? 'PASS' : 'FAIL'} | ${safeSteps} | ${safeReason} |`
    );
  }
  lines.push('');

  fs.mkdirSync(EVAL_DIR, { recursive: true });
  fs.writeFileSync(evalMdPath, lines.join('\n'), 'utf8');
  console.log(`Wrote evaluation report (${passCount} PASS, ${warnCount} WARN, ${failCount} FAIL) to ${evalMdPath}.`);
  toolbox.close();
}

main().catch((err) => {
  console.error('Evaluation failed:', err);
  process.exit(1);
});
