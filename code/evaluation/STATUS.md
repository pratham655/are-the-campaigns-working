# Evaluation artifact status

The source code was modified after the previous Gemini run. The previous run's
`evaluation.md`, `usage_report.md`, and `agent_traces.jsonl` have deliberately
not been carried forward because they would not describe this source revision.

After installing dependencies, supplying `GEMINI_API_KEY`, and running the
full scored agent (`node code/main.js --fresh` from the repository root), run
`node code/evaluation/main.js` to regenerate the 500-case evaluation and its
model usage report. The generated traces are written to `code/traces/`.

Do not submit a code archive until these artifacts and the matching `output.csv`
have been regenerated from the same run.
