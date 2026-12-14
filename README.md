# Are the Campaigns Working? — Campaign Allocation Agent

A multimodal, evidence-grounded campaign budget allocation agent built for the December 2026 HackerRank Orchestrate challenge.

The system combines Gemini-based interpretation of campaign briefs and creative assets with deterministic evidence retrieval, allocation calculations, and constraint verification. The goal is to produce auditable budget decisions—not simply a plausible marketing recommendation.

## What it does

- Reads the 500 scored requests and the supplied campaign, delivery, outcome, secondary-metric, A/B-test, video-segment, scope, and ad-limit data.
- Applies each request's `as_of` cutoff, including report settlement dates and effective-dated limits.
- Inspects image and video creatives with a multimodal model and caches asset-level analysis.
- Builds candidate metrics from matching campaign deliveries and checks eligibility, performance guardrails, scope/ad caps, and signed booking rules.
- Produces structured allocations, creative recommendations, experiment comparisons, evidence references, and a rationale for each case.
- Reconciles the model's plan with a deterministic verifier and falls back to a deterministic allocation when verification cannot be satisfied.

## Repository layout

```text
.
├── README.md
├── .gitignore
└── code/
    ├── main.js
    ├── package.json
    ├── src/
    │   ├── agent.js
    │   ├── db_tools.js
    │   ├── gemini_client.js
    │   ├── media_analyzer.js
    │   ├── verifier.js
    │   └── ...
    ├── evaluation/
    ├── tests/
    └── traces/
```

The official challenge `dataset/` directory is intentionally not committed. Put it at the repository root beside `code/`. API credentials, generated outputs, caches, traces, and evaluation reports are also excluded from Git.

## Requirements

- Node.js 22.5 or newer
- The official challenge dataset in `./dataset/`
- A Google Gemini API key for full multimodal agent runs

## Setup

```bash
cd code
npm ci
npm test
cd ..
```

Create `.env` in the repository root using `code/.env.example` as a template:

```env
GEMINI_API_KEY=your_key_here
GEMINI_REASONING_MODEL=gemini-3.5-flash-lite
GEMINI_MEDIA_MODEL=gemini-3.5-flash-lite
GEMINI_EVAL_MODEL=gemini-3.1-flash-lite
AGENT_CONCURRENCY=3
AGENT_BATCH_SIZE=5
```

Never commit `.env` or share the key in logs, screenshots, or chat.

## Run the agent and evaluator

Run both commands from the repository root:

```bash
node code/main.js --fresh
node code/evaluation/main.js
```

The agent writes the full scored `output.csv`, usage report, and per-case traces. The evaluator writes `code/evaluation/evaluation.md`. To run the evaluator without the LLM judge:

```bash
node code/evaluation/main.js --deterministic-only
```

For a smaller smoke run:

```bash
node code/main.js --limit 20 --fresh
```

A limited run is for debugging only; it is not a complete challenge submission.

## Tests

```bash
cd code
npm test
```

The test suite includes dataset-wide checks for campaign ownership, settled metrics, fixed multi-market options, additional zero-rate guardrails, and A/B population comparability, plus unit tests for settlement cutoffs, strict comparisons, half-even rounding, and indivisible booking blocks. Keep the official dataset at the repository root so dataset-dependent tests run rather than being skipped.

## Decision and evidence safeguards

- A report published before `as_of` but settling after it is still pending.
- Outcomes are joined by delivery and the requested success event; a different event is not substituted.
- Secondary rates are computed from aggregated numerators and denominators, then checked with the exact requested operator.
- Only eligible scopes and ads belonging to the requested client campaign are funding candidates.
- Shared media-asset violations propagate to every candidate using that asset.
- A signed indivisible booking is funded only at its complete block price; the allocator skips it when the remaining budget or approved capacity is insufficient.
- A/B comparisons with excluded deliveries or non-comparable assignment populations remain unresolved rather than being used to claim a winner.

## Evaluation caveat

A previous full 500-case run reported **461 PASS, 5 WARN, and 34 FAIL (92.20%)** from the local evaluator. That report predates the latest allocation and test-path fixes and has not been regenerated for this revision. The evaluator combines deterministic checks with an LLM judge; its PASS rate is not a hidden-gold accuracy score, a HackerRank score, or a guaranteed leaderboard rank. Review individual failures against the underlying request, source records, and cutoff before changing a decision merely to satisfy a judge explanation.

## Submission hygiene

Generate `output.csv`, the evaluation report, usage report, traces, and the final source archive from the same final full-dataset run. Do not submit stale outputs from an earlier code revision. Keep `dataset/`, `.env`, `node_modules/`, caches, traces, and generated reports out of the public source repository unless the challenge explicitly requires a particular artifact in its submission package.

See [`code/README.md`](code/README.md) for implementation details.
