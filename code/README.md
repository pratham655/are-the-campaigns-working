# Are the Campaigns Working? — Campaign Allocation Agent

This repository contains a multimodal, evidence-grounded marketing budget allocation agent for the December 2026 Orchestrate challenge.

## Architecture

- `code/src/db_tools.js` retrieves the eight supplied SQLite sources and campaign briefs, applies the request cutoff, and exposes evidence retrieval methods.
- `code/src/media_analyzer.js` uses Gemini to inspect supplied images, carousels, and videos and caches creative-level findings.
- `code/src/agent.js` reasons over campaign briefs, retrieved metrics, creative evidence, and comparisons with structured JSON output.
- `code/src/verifier.js` independently reconstructs metrics and enforces campaign eligibility, report settlement, caps, budgets, fixed booking options, creative exclusions, and A/B pooling checks.
- `code/evaluation/main.js` evaluates every scored case and writes one verdict per case.

The agent uses a generative model for interpretation and a deterministic verifier for arithmetic and financial constraints. The verifier does not replace missing evidence with guesses. It excludes other campaigns' ads from funding candidates, requires reports to have settled by `as_of`, and keeps non-comparable A/B deliveries out of pooled comparisons.

## Expected local layout

Place the official challenge `dataset/` folder at the repository root beside `code/`:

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

Do not commit the supplied dataset or any API key.

## Setup

Requires Node.js 22.5 or newer.

```bash
cd code
npm ci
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

Never commit `.env`.

## Run and evaluate

From the repository root:

```bash
node code/main.js --fresh
node code/evaluation/main.js
```

The first command generates root-level `output.csv`, a scored trace at `code/traces/agent_traces.jsonl`, and the usage report. The second command generates `code/evaluation/evaluation.md` with one verdict per scored request. The evaluator can also be run without an LLM judge:

```bash
node code/evaluation/main.js --deterministic-only
```

Run regression tests:

```bash
cd code
npm test
```

## Evidence and decision policy

Reports are filtered by both publication and settlement timing. A report published before `as_of` but settling after it remains pending. Outcomes are joined through delivery IDs and the requested `success_event`; a different event is never substituted. Secondary rates are calculated from summed numerators and denominators. The request's exact comparison operator is applied.

Funding candidates are limited to ads belonging to the requested campaign and eligible scopes. The verifier applies request budgets, scope and ad caps, signed blocks, additional guardrails, and evidence-backed creative exclusions. When the same media asset is shared by multiple candidates, a media-level disqualification propagates to each candidate using that asset.

Completed A/B tests are only pooled using deliveries that belong to the current campaign and eligible case scopes. Comparisons with explicit assignment-population blockers or excluded deliveries are marked unresolved; they are not used to declare a winner.

## Known limitations

- Creative interpretation depends on the quality of the Gemini model's visual and language analysis; the verifier can enforce sourced constraints but cannot independently understand every novel creative nuance.
- Language in signed account notes and test-feasibility terms is parsed with deterministic patterns. Unseen wording should be added to regression coverage rather than silently assumed to parse.
- Pending-evidence best/worst-case sensitivity is supported only where the request provides an explicit, interpretable adjudication cohort; it is not a universal statistical forecast.
- The evaluator checks constraints and evidence consistency. A PASS count is not a hidden-gold accuracy score or a guaranteed leaderboard rank.

## Submission artifacts

The final challenge `code.zip`, `output.csv`, `evaluation/evaluation.md`, `evaluation/usage_report.md`, and scored traces must all come from the same final full-dataset run. The prior generated evaluation and trace files were intentionally removed after source changes so stale results are not represented as current. Regenerate them using the commands above before uploading to HackerRank.
