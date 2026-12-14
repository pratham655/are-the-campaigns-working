import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, DATASET_DIR, REPO_ROOT, EVAL_DIR, CACHE_DIR } from './src/config.js';
import { parseCSV, OUTPUT_COLUMNS, formatOutputRow } from './src/csv_utils.js';
import { CampaignDataToolbox } from './src/db_tools.js';
import { GeminiClient, UsageTracker } from './src/gemini_client.js';
import { MediaAnalyzer } from './src/media_analyzer.js';
import { TraceLogger } from './src/trace_logger.js';
import { CampaignAgent } from './src/agent.js';

function parseArgs(argv) {
  const args = {
    sample: false,
    limit: null,
    concurrency: CONFIG.concurrency,
    batchSize: CONFIG.batchSize,
    fresh: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--sample') args.sample = true;
    else if (a === '--fresh') args.fresh = true;
    else if (a === '--limit' && argv[i + 1]) args.limit = Number(argv[++i]);
    else if (a === '--concurrency' && argv[i + 1]) args.concurrency = Number(argv[++i]);
    else if (a === '--batch-size' && argv[i + 1]) args.batchSize = Number(argv[++i]);
  }
  return args;
}

function writeUsageReport(usageSummary, filename = path.join(EVAL_DIR, 'usage_report.md')) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const lines = [
    '# Token Usage and Cost Analysis',
    '',
    'This report covers the full-dataset run that generated `output.csv`.',
    '',
    `- **Provider**: Google Gemini API (\`@google/genai\`)`,
    `- **Requests processed**: ${usageSummary.numRequests}`,
    `- **Total model calls**: ${usageSummary.totalCalls}`,
    `- **Total input tokens**: ${usageSummary.totalInputTokens.toLocaleString('en-US')}`,
    `- **Total output tokens**: ${usageSummary.totalOutputTokens.toLocaleString('en-US')}`,
    `- **Total tokens**: ${usageSummary.totalTokens.toLocaleString('en-US')}`,
    `- **Average tokens per request**: ${usageSummary.avgTokensPerRequest.toFixed(2)}`,
    `- **Estimated total cost (USD)**: $${usageSummary.totalCostUsd.toFixed(4)}`,
    `- **Estimated cost per request (USD)**: $${usageSummary.avgCostPerRequestUsd.toFixed(6)}`,
    '',
    '## Per-Model Breakdown',
    '',
    '| Provider | Model | Calls | Input Tokens | Output Tokens | Total Tokens | Estimated Cost (USD) |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
  ];

  for (const m of usageSummary.modelTotals) {
    lines.push(
      `| Google Gemini | \`${m.model}\` | ${m.calls} | ${m.inputTokens.toLocaleString('en-US')} | ${m.outputTokens.toLocaleString('en-US')} | ${m.totalTokens.toLocaleString('en-US')} | $${m.costUsd.toFixed(4)} |`
    );
  }
  lines.push(
    `| **Total** | **All Models** | **${usageSummary.totalCalls}** | **${usageSummary.totalInputTokens.toLocaleString('en-US')}** | **${usageSummary.totalOutputTokens.toLocaleString('en-US')}** | **${usageSummary.totalTokens.toLocaleString('en-US')}** | **$${usageSummary.totalCostUsd.toFixed(4)}** |`
  );

  lines.push('', '## Per-Phase Breakdown', '', '| Phase | Model | Calls | Input Tokens | Output Tokens | Total Tokens | Estimated Cost (USD) |', '| --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const p of usageSummary.phaseBreakdown) {
    lines.push(
      `| ${p.phase} | \`${p.model}\` | ${p.calls} | ${p.inputTokens.toLocaleString('en-US')} | ${p.outputTokens.toLocaleString('en-US')} | ${p.totalTokens.toLocaleString('en-US')} | $${p.costUsd.toFixed(4)} |`
    );
  }
  lines.push('');
  fs.writeFileSync(filename, lines.join('\n'), 'utf8');
}

function buildCampaignBatches(pendingRequests, batchSize) {
  const byCampaign = new Map();
  for (const r of pendingRequests) {
    if (!byCampaign.has(r.campaign_id)) byCampaign.set(r.campaign_id, []);
    byCampaign.get(r.campaign_id).push(r);
  }
  const batches = [];
  for (const list of byCampaign.values()) {
    for (let i = 0; i < list.length; i += batchSize) {
      batches.push(list.slice(i, i + batchSize));
    }
  }
  return batches;
}

async function main() {
  const args = parseArgs(process.argv);
  const inputCsv = args.sample
    ? path.join(DATASET_DIR, 'sample_marketing_requests.csv')
    : path.join(DATASET_DIR, 'marketing_requests.csv');
  const outputCsv = args.sample
    ? path.join(CACHE_DIR, 'sample_output_generated.csv')
    : path.join(REPO_ROOT, 'output.csv');
  const checkpointPath = path.join(
    CACHE_DIR,
    args.sample ? 'sample_checkpoint.json' : 'full_checkpoint.json'
  );
  const usageCheckpointPath = path.join(
    CACHE_DIR,
    args.sample ? 'sample_usage_checkpoint.json' : 'full_usage_checkpoint.json'
  );

  let requests = parseCSV(fs.readFileSync(inputCsv, 'utf8'));
  if (args.limit && Number.isFinite(args.limit)) {
    requests = requests.slice(0, args.limit);
  }

  console.log(`Loaded ${requests.length} requests from ${path.basename(inputCsv)}.`);

  const toolbox = new CampaignDataToolbox(DATASET_DIR);
  const tracker = new UsageTracker();
  if (!args.fresh && fs.existsSync(usageCheckpointPath)) {
    try {
      tracker.mergeSummary(JSON.parse(fs.readFileSync(usageCheckpointPath, 'utf8')));
    } catch {}
  }

  const gemini = new GeminiClient(CONFIG.apiKey, tracker);
  const mediaAnalyzer = new MediaAnalyzer(gemini, DATASET_DIR);
  const traceLogger = new TraceLogger(args.sample ? 'sample_agent_traces.jsonl' : 'agent_traces.jsonl');
  const agent = new CampaignAgent(toolbox, mediaAnalyzer, gemini, traceLogger);

  // Step 1: Prewarm deduplicated VLM creative analyses
  const campaignIds = [...new Set(requests.map((r) => r.campaign_id))];
  const uniqueAds = [];
  const seenAdIds = new Set();
  for (const cid of campaignIds) {
    for (const ad of toolbox.getAdsForCampaign(cid)) {
      if (!seenAdIds.has(ad.ad_id)) {
        seenAdIds.add(ad.ad_id);
        uniqueAds.push(ad);
      }
    }
  }
  console.log(`Prewarming multimodal VLM creative inspection across ${uniqueAds.length} ads (deduplicated by media asset)...`);
  await mediaAnalyzer.prewarmAds(uniqueAds, Math.min(3, args.concurrency));
  console.log('VLM creative inspection complete.');

  // Load checkpoint if resuming
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  let checkpoint = {};
  if (!args.fresh && fs.existsSync(checkpointPath)) {
    try {
      checkpoint = JSON.parse(fs.readFileSync(checkpointPath, 'utf8'));
      console.log(`Resuming from checkpoint with ${Object.keys(checkpoint).length} completed cases.`);
    } catch {
      checkpoint = {};
    }
  }

  const resultsByCaseId = new Map(Object.entries(checkpoint));
  // Re-emit cached traces when resuming so agent_traces.jsonl always has all 500 traces
  for (const entry of resultsByCaseId.values()) {
    if (entry?.trace) traceLogger.logCase(entry.trace);
  }

  const pending = requests.filter((r) => !resultsByCaseId.has(r.case_id));
  const batches = buildCampaignBatches(pending, args.batchSize);
  console.log(`Dispatching ${pending.length} pending cases in ${batches.length} campaign-grouped batches (batchSize=${args.batchSize}, concurrency=${args.concurrency})...`);

  let completedCount = resultsByCaseId.size;
  let nextBatchIdx = 0;

  async function worker() {
    while (nextBatchIdx < batches.length) {
      const batch = batches[nextBatchIdx++];
      const batchResults = await agent.solveBatch(batch);
      for (const res of batchResults) {
        resultsByCaseId.set(res.plan.case_id, { plan: res.plan, trace: res.trace });
        completedCount++;
      }
      console.log(`[${completedCount}/${requests.length}] Completed batch (${batch.map((b) => b.case_id).join(', ')})`);
      fs.writeFileSync(checkpointPath, JSON.stringify(Object.fromEntries(resultsByCaseId.entries())), 'utf8');
      fs.writeFileSync(usageCheckpointPath, JSON.stringify(tracker.summary(requests.length), null, 2), 'utf8');
    }
  }

  const workers = Array.from({ length: Math.min(args.concurrency, Math.max(1, batches.length)) }, () => worker());
  await Promise.all(workers);

  // Step 3: Write output CSV strictly preserving input row order, UTF-8, LF endings
  const csvLines = [OUTPUT_COLUMNS.join(',')];
  for (const req of requests) {
    const entry = resultsByCaseId.get(req.case_id);
    if (!entry) throw new Error(`Missing result for ${req.case_id}`);
    csvLines.push(formatOutputRow(entry.plan));
  }
  fs.mkdirSync(path.dirname(outputCsv), { recursive: true });
  fs.writeFileSync(outputCsv, csvLines.join('\n') + '\n', 'utf8');
  console.log(`Wrote ${requests.length} rows to ${outputCsv}.`);

  const summary = tracker.summary(requests.length);
  fs.writeFileSync(usageCheckpointPath, JSON.stringify(summary, null, 2), 'utf8');
  if (!args.sample) {
    writeUsageReport(summary);
    console.log(`Wrote usage report to ${path.join(EVAL_DIR, 'usage_report.md')}.`);
  } else {
    writeUsageReport(summary, path.join(CACHE_DIR, 'sample_usage_report.md'));
    await compareWithSampleGroundTruth(resultsByCaseId);
  }

  toolbox.close();
}

async function compareWithSampleGroundTruth(resultsByCaseId) {
  const sampleReqs = parseCSV(fs.readFileSync(path.join(DATASET_DIR, 'sample_marketing_requests.csv'), 'utf8'));
  const sampleGt = parseCSV(fs.readFileSync(path.join(DATASET_DIR, 'sample_output.csv'), 'utf8'));
  const gtMap = new Map(sampleGt.map((r) => [r.case_id, r]));

  let exactAllocMatches = 0;
  let unallocMatches = 0;
  let metricMatches = 0;
  let checked = 0;

  for (const req of sampleReqs) {
    const predEntry = resultsByCaseId.get(req.case_id);
    if (!predEntry) continue;
    checked++;
    const gt = gtMap.get(req.case_id);
    const pred = predEntry.plan;

    const gtAllocs = JSON.parse(gt.allocations_json)
      .map((a) => `${a.ad_variant_id}@${a.scope.scope_id}=$${a.allocation_usd}`)
      .sort();
    const predAllocs = pred.allocations_json
      .map((a) => `${a.ad_variant_id}@${a.scope.scope_id}=$${a.allocation_usd}`)
      .sort();

    const allocOk = JSON.stringify(gtAllocs) === JSON.stringify(predAllocs);
    const unallocOk = Math.abs(Number(gt.unallocated_budget_usd) - Number(pred.unallocated_budget_usd)) < 1e-6;

    if (allocOk) exactAllocMatches++;
    else console.log(`SAMPLE DIFF ${req.case_id}: GT=${gtAllocs.join(', ')} | PRED=${predAllocs.join(', ')}`);

    if (unallocOk) unallocMatches++;

    const gtDms = JSON.parse(gt.decision_metrics_json);
    const predMap = new Map(pred.decision_metrics_json.map((m) => [`${m.ad_variant_id}::${m.scope.scope_id}`, m]));
    let allDmsOk = true;
    for (const gm of gtDms) {
      const pm = predMap.get(`${gm.ad_variant_id}::${gm.scope.scope_id}`);
      if (!pm || pm.primary?.value !== gm.primary?.value || pm.secondary?.meets_limit !== gm.secondary?.meets_limit) {
        allDmsOk = false;
      }
    }
    if (allDmsOk) metricMatches++;
    else console.log(`SAMPLE METRIC DIFF ${req.case_id}`);
  }

  console.log(`\n=== SAMPLE BENCHMARK SUMMARY (${checked} evaluated) ===`);
  console.log(`Exact allocations match: ${exactAllocMatches}/${checked}`);
  console.log(`Unallocated budget match: ${unallocMatches}/${checked}`);
  console.log(`Decision metrics match:   ${metricMatches}/${checked}`);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
