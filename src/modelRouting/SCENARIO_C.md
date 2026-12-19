# Scenario C: offline benchmark intake

This tool **does not invoke models, change routes, run source repositories, connect accounts, or verify on its own that an external receipt is authentic**. Its output is a descriptive comparison, never a claim of statistical significance or a production acceptance badge.

## Trial protocol (prepare once)

1. Pick a fixed, reviewed set of benign historical engineering tasks. Freeze each task's starting Git commit, sanitized brief, and independent acceptance verifier before any run. Do not show historical fixes, golden tests, other arms' conversations or outputs to workers. Each arm gets the same brief, limits and intended acceptance conditions. Human review the manifest, capture its digest, and retain both in a private evidence folder. If task scope, exclusion, spend, retry policy, or criteria change, start a new version of the protocol rather than changing the mid-run labels.
2. Define A (strong direct), B (economy direct), C (strong contract first, economy implements), and D (scheduler chooses an approved pair). Use a separate fresh context and worktree per trial, randomize run order ahead of time or control timing, and use globally unique execution/isolation/acceptance receipts. In C, preserve separate Signature, Invariants and Conformance Test evidence; do not count contract-model implementation as C. In D, capture the selected and rejected pair evidence at each call and require distinct route receipts. For A/B do not feed a separately generated contract.
3. For real requests, use already authorized credentials in the approved vault, and require explicit pair/provider, cash and quota scope separately. Hash the human authorization into the local evidence ledger. Confirm the provider's real billing, concurrency, and feasible upper bound outside this tool. This file neither grants authority nor bypasses limits. Do not run with a key on the command line, pasted in JSON, or texted.
4. Host-run frozen independent verifier against all four arms. Record failed attempts and retries, not just accepted changes. Keep the accounting window and provenance of each metric. Accepted on first pass counts only with host evidence and no rework. If an arm could not launch (no eligible route/authorization), keep its row missing and document the blocker privately; the analyzer will not silently label a no-dispatch trial a pass or compare the surviving arms. Do not discard missing arms or substitute easier tasks. Human minutes, cash, and token visibility may be genuinely unknown.
5. For quota, compare before/after readings in an attributable unchanged reset window, not raw account totals across parallel unrelated traffic; a 429 or missing quota is not a measured zero. Use separate entries for each shared pool × window, never add overlapping windows. Mark absent readings as null. Genuine measured zero costs/usage may be recorded, but adapter default zero must stay null. Avoid announcing a cost saving until cash and quota are available or the missing dimensions are explicitly disclosed.
6. Review against pre-registered thresholds: acceptance gain C−B, max acceptance gap A−C, and reduced strong call count C vs A as an intensity proxy, not proved dollars. Use paired per-task outcomes, include confidence intervals and task mix before treating a difference as significant; the tool intentionally does not compute statistical significance. Use reported cumulative cash only if attributable; pool/window comparisons are separate. A synthetic run is never empirical, regardless of point thresholds.

## Run an offline dry-run

From the repo root, with the project's dev dependencies installed:

```sh
node --import tsx src/modelRouting/benchmarkIntakeCli.ts --example
node --import tsx src/modelRouting/benchmarkIntakeCli.ts --emit-example > /tmp/slimemold-c-ledger.json
node --import tsx src/modelRouting/benchmarkIntakeCli.ts /tmp/slimemold-c-ledger.json
```

The sample is a fictional formatting task. Use its shape as a template, not its placeholder IDs/results. For an observed run, set both manifest and run kind to `observed`, set `run.authorizationDigest`, use real frozen commit and SHA-256 digests for the brief, verifier, protocol, review, execution/isolation/acceptance receipts, and retain provenance privately. The matching shape is necessary but not evidence of authenticity: an independent reviewer must inspect receipts, Git snapshots, route logs and bank/provider evidence. Use short aliases for tasks, model/channel, pool and window (lowercase letters/digits/hyphens, first character a letter, at most 32 characters). Do not include secrets, names, prompts, endpoints, account data, local paths or raw logs. Import rejects unknown fields; missing measurements use explicit `null`.

Exit status: **0** all registered cases have A/B/C/D evidence with matching frozen coordinates; **2** incomplete, with missing case ordinals and arms; **1** invalid input. Exit 0 does not imply thresholds passed and does not validate receipts. Standard output contains ordinal/aggregate evidence only, with no raw identifiers or digests; standard error gives only fixed field paths. Reports keep observed versus synthetic provenance, list partially measured quota windows by ordinal, and do not impute missing cash. Sharing any source ledger or receipt is separate from generating this report.

