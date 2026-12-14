# Campaign Allocation Agent

Implementation details for the December 2026 HackerRank Orchestrate campaign-allocation challenge.

## Architecture

- `src/db_tools.js` opens the supplied SQLite sources and retrieves campaign briefs, scopes, ad limits, deliveries, outcome/secondary reports, A/B tests, and video-segment evidence.
- `src/media_analyzer.js` uses Gemini multimodal input to inspect images, carousels, and videos. Results are cached by media asset so shared creative is inspected once.
- `src/agent.js` packages the evidence for Gemini, requests structured case plans, and sends plans through deterministic verification and repair/fallback handling.
- `src/verifier.js` reconstructs historical metrics, resolves effective limits and supported request constraints, calculates a deterministic allocation baseline, and validates the returned plan.
- `evaluation/main.js` evaluates the generated output against deterministic checks and an optional batched LLM judge.
- `tests/` contains unit tests and dataset-wide integrity/regression tests.

The language model interprets unstructured creative and campaign instructions. The verifier is responsible for arithmetic, evidence cutoffs, funding eligibility, and financial constraints. Neither component should invent missing evidence.

## Expected layout

The challenge dataset must be placed at the repository root:

```text
repository/
├── dataset/
│   ├── marketing_requests.csv
│   ├── campaign_briefs/
│   ├── media/
│   └── *.sqlite
├── code/
│   ├── main.js
│   ├── package.json
│   ├── src/
│   ├── evaluation/
│   ├── tests/
│   └── traces/
├── .env
└── README.md
```

The dataset and `.env` are intentionally excluded from Git.

## Setup

Requires Node.js 22.5 or newer.

```bash
cd code
npm ci
npm test
cd ..
```

Create `.env` at the repository root using `.env.example` as a template. At minimum, configure `GEMINI_API_KEY`. Optional model and concurrency settings are documented in `.env.example`.

## Execute

From the repository root:

```bash
node code/main.js --fresh
node code/evaluation/main.js
```

`--fresh` ignores prior case checkpoints and generates a new full run. The agent writes root-level `output.csv`, `code/evaluation/usage_report.md`, and `code/traces/agent_traces.jsonl`. The evaluator writes `code/evaluation/evaluation.md`.

Optional commands:

```bash
# Small debugging run; not a submission
node code/main.js --limit 20 --fresh

# Deterministic evaluator only; does not call the LLM judge
node code/evaluation/main.js --deterministic-only

# Test suite (run with dataset/ present at repository root)
cd code && npm test
```

## Data and decision policy

- Apply the request's `as_of` date to both publication timestamps and settlement/effective dates.
- Treat pending or unavailable primary/secondary evidence as non-fundable unless a request defines a specific, auditable exception.
- Aggregate secondary numerators and denominators before calculating rates; apply the requested comparison operator without changing strictness.
- Restrict funding candidates to the requested campaign and eligible scopes.
- Respect scope caps, effective ad limits, shared caps, full-budget reservations, and fixed/indivisible booking prices.
- An indivisible placement is all-or-nothing: fund exactly its signed block amount only when budget and all relevant caps can cover it. Never fund a partial block.
- Propagate a media-level creative exclusion to all candidates that reuse the same asset.
- Do not pool A/B results across excluded or non-comparable assignment populations. Preserve the unresolved status and the reason.
- Reconcile `unallocated_budget_usd` from the final rollout allocations; proposed experiment costs are reported separately.
- Recompute every proposed test's available budget from the campaign budget minus final rollout spend; never trust a model-supplied `fits_budget` flag when the arithmetic disagrees.
- Preserve explicit awaiting-approval draft test questions as structured proposed comparisons when the model omits them, without changing today's rollout.

## Test coverage

Dataset-wide tests check all scored requests for campaign ownership and evidence eligibility, verify fixed multi-market options, confirm resolution of separately stated zero-rate requirements, and ensure non-comparable A/B arms are not exposed as pooled results. Unit tests cover settlement dates, metric availability, strict operators, half-even rounding, and all-or-nothing booking behavior.

Keep `dataset/` at the repository root. If it is absent or placed elsewhere, dataset-dependent tests will be skipped and the test result is incomplete.

## Limitations

- Visual interpretation depends on the multimodal model; deterministic code can enforce extracted facts but cannot independently understand every novel creative nuance.
- Some natural-language account-note and test-feasibility rules are parsed with deterministic patterns. Add generalized regression coverage when new phrasing is encountered; do not add case-specific overrides just to flip individual verdicts.
- Pending-evidence sensitivity analysis is supported only where the request supplies an explicit, interpretable adjudication cohort.
- The local evaluator's LLM judge can misread temporal cutoffs or signed source records. Treat its explanation as an audit lead, not as ground truth; verify disputed cases against source data.
- A local PASS rate is not the hidden-gold accuracy or leaderboard score.

## Submission artifacts

The final source archive, `output.csv`, evaluation report, usage report, and traces must be generated from the same final full-dataset run. Regenerate all of them after changing source code. Do not use stale reports to describe a newer code revision.
