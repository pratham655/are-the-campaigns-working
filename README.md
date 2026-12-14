# Are the Campaigns Working? — Campaign Allocation Agent

Modified source bundle for the December 2026 HackerRank Orchestrate challenge.

## Contents

- `campaign-agent-source.zip`: runnable Node.js source, Gemini integration, deterministic verifier, evaluation code, regression tests, and setup instructions.
- This repository intentionally excludes the challenge dataset, generated scored output, model usage reports, traces, and API credentials.

## Local setup

1. Download and extract `campaign-agent-source.zip` at the repository root.
2. Place the official challenge `dataset/` directory beside the `code/` directory.
3. Install Node.js 22.5+.
4. Run:

```bash
cd code
npm ci
npm test
cd ..
cp code/.env.example .env
# Set GEMINI_API_KEY in .env. Never commit the key.
node code/main.js --fresh
node code/evaluation/main.js
```

The full run generates `output.csv`, scored traces, and the token/cost report. The evaluator generates one verdict per scored case.

## Validation status

The source regression suite passed 10/10 tests against the supplied dataset on 14 December 2026. All JavaScript source files passed `node --check`.

The modified source has not yet been run end-to-end with Gemini credentials. Generate fresh `output.csv`, `evaluation/evaluation.md`, `evaluation/usage_report.md`, and scored traces from the same full run before treating it as a final HackerRank submission. No leaderboard-rank improvement is claimed.

See `code/README.md` in the archive for detailed instructions and known limitations.
