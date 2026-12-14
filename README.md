# Campaign Allocation Agent

Implementation details for the December 2026 HackerRank Orchestrate campaign-allocation challenge.

## Architecture

The project uses a hybrid AI and deterministic verification architecture to analyze campaign requests, inspect creative assets, retrieve supporting evidence, and generate financially valid campaign allocation plans.

- `src/db_tools.js` opens the supplied SQLite sources and retrieves campaign briefs, scopes, ad limits, deliveries, outcome/secondary reports, A/B tests, and video-segment evidence.
- `src/media_analyzer.js` uses Gemini multimodal input to inspect images, carousels, and videos. Results are cached by media asset so shared creative is inspected once.
- `src/agent.js` packages the evidence for Gemini, requests structured case plans, and sends plans through deterministic verification and repair/fallback handling.
- `src/verifier.js` reconstructs historical metrics, resolves effective limits and supported request constraints, calculates a deterministic allocation baseline, and validates the returned plan.
- `evaluation/main.js` evaluates the generated output against deterministic checks and an optional batched LLM judge.
- `tests/` contains unit tests and dataset-wide integrity/regression tests.

The language model interprets unstructured creative and campaign instructions. The verifier is responsible for arithmetic, evidence cutoffs, funding eligibility, and financial constraints. Neither component should invent missing evidence.

## Expected Repository Layout

The challenge dataset must be placed at the repository root.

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

## Prerequisites

- Node.js 22.5 or newer
- npm
- Gemini API key
- Challenge dataset in the expected repository structure

## Installation and Setup

Clone the repository:

```bash
git clone https://github.com/pratham655/are-the-campaigns-working.git
cd are-the-campaigns-working
```

Install dependencies:

```bash
cd code
npm ci
```

Create `.env` at the repository root using `.env.example` as a template.

At minimum, configure:

```env
GEMINI_API_KEY=your_gemini_api_key
```

Optional model and concurrency settings are documented in `.env.example`.

Keep API keys private. Never commit `.env` or expose credentials in source code, logs, or screenshots.

## Running the Agent

Run commands from the repository root.

Generate a fresh full-dataset output:

```bash
node code/main.js --fresh
```

Run the evaluator:

```bash
node code/evaluation/main.js
```

The `--fresh` option ignores prior case checkpoints and generates a new full run.

The agent writes:

- `output.csv` — generated campaign allocation results.
- `code/evaluation/usage_report.md` — usage information.
- `code/traces/agent_traces.jsonl` — agent execution traces.

The evaluator writes:

- `code/evaluation/evaluation.md` — evaluation results.

## Optional Commands

Run a smaller debugging batch:

```bash
node code/main.js --limit 20 --fresh
```

Run deterministic evaluation without the LLM judge:

```bash
node code/evaluation/main.js --deterministic-only
```

Run the test suite:

```bash
cd code
npm test
```

Dataset-dependent tests require `dataset/` to be present at the repository root.

## Data and Decision Policy

The agent follows evidence-based allocation rules to avoid unsupported decisions and invalid financial calculations.

### 1. Temporal Evidence

- Apply the request's `as_of` date to both publication timestamps and settlement/effective dates.
- Do not use evidence that became available after the request's specified cutoff.
- Treat pending or unavailable primary/secondary evidence as non-fundable unless a request defines a specific, auditable exception.

### 2. Metric Calculation

- Aggregate secondary numerators and denominators before calculating rates.
- Apply the requested comparison operator without changing its strictness.
- Preserve the distinction between unavailable, pending, and confirmed metrics.
- Do not manufacture metric values when supporting evidence is missing.

### 3. Campaign and Scope Eligibility

- Restrict funding candidates to the requested campaign and eligible scopes.
- Respect scope caps, effective ad limits, shared caps, and full-budget reservations.
- Use the effective constraints applicable to the request's date.

### 4. Fixed and Indivisible Bookings

- Respect fixed and indivisible booking prices.
- An indivisible placement is all-or-nothing.
- Fund exactly its signed block amount only when the budget and all relevant caps can cover it.
- Never fund a partial block.

### 5. Creative Eligibility

- Propagate a media-level creative exclusion to all candidates that reuse the same asset.
- Inspect the relevant creative evidence before approving a placement.
- Preserve explicit restrictions on addresses, claims, layouts, and creative modifications.

### 6. A/B Testing and Comparisons

- Do not pool A/B results across excluded or non-comparable assignment populations.
- Preserve unresolved test status and the reason for it.
- Preserve explicit awaiting-approval draft test questions as structured proposed comparisons when the model omits them, without changing today's rollout.
- Keep proposed experiment costs separate from actual rollout allocations.

### 7. Budget Reconciliation

- Reconcile `unallocated_budget_usd` from the final rollout allocations.
- Recompute every proposed test's available budget from the campaign budget minus final rollout spend.
- Never trust a model-supplied `fits_budget` flag when the arithmetic disagrees.
- If a reliable test cost is unavailable, do not invent one to determine budget feasibility.

## Test Coverage

Dataset-wide tests check:

- Campaign ownership and evidence eligibility across scored requests.
- Fixed multi-market options.
- Resolution of separately stated zero-rate requirements.
- Non-comparable A/B arms not being exposed as pooled results.

Unit tests cover:

- Settlement dates.
- Metric availability.
- Strict comparison operators.
- Half-even rounding.
- All-or-nothing booking behavior.
- Proposed test budget normalization.
- Missing draft comparison handling.
- Preservation of existing analyzed comparisons.

Run:

```bash
cd code
npm test
```

Keep `dataset/` at the repository root. If it is absent or placed elsewhere, dataset-dependent tests will be skipped and the test result is incomplete.

## Limitations

- Visual interpretation depends on the multimodal model. Deterministic code can enforce extracted facts but cannot independently understand every novel creative nuance.
- Some natural-language account-note and test-feasibility rules are parsed with deterministic patterns. Add generalized regression coverage when new phrasing is encountered; do not add case-specific overrides just to flip individual verdicts.
- Pending-evidence sensitivity analysis is supported only where the request supplies an explicit, interpretable adjudication cohort.
- The local evaluator's LLM judge can misread temporal cutoffs or signed source records. Treat its explanation as an audit lead, not as ground truth; verify disputed cases against source data.
- A local PASS rate is not the hidden-gold accuracy or leaderboard score.

## Submission Artifacts

The final source archive, `output.csv`, evaluation report, usage report, and traces must be generated from the same final full-dataset run.

After changing source code:

1. Run the complete test suite.
2. Generate a fresh full-dataset output.
3. Run the evaluator against that output.
4. Review failed and warned cases against the original evidence.
5. Regenerate all reports and traces.
6. Verify that all submission artifacts correspond to the same final code revision and run.

Do not use stale reports to describe a newer code revision.

## Repository

GitHub: https://github.com/pratham655/are-the-campaigns-working

