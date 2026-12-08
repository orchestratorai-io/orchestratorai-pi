# orchestratorai-pi — Agent Instructions

> **Applies to every visiting or local coding agent** (Antigravity/Neon, Claude Code, Codex, Pi, OpenCode, Cursor, etc.). See also [`.agents/rules/integrity-and-anti-gaming.md`](.agents/rules/integrity-and-anti-gaming.md) and [`CLAUDE.md`](CLAUDE.md).

## 1. Zero Benchmark / Fixture Gaming & Production Integrity (NON-NEGOTIABLE)

- **NEVER hardcode benchmark, evaluation, showcase, or seed fixture details into production prompts, workflows, agents, skills, rubrics, verifiers, or runtime heuristics.**
  - Forbidden in production code and prompts (`.pi/workflows/`, `.pi/agents/`, `.pi/skills/`, `.pi/rubrics/`, `.pi/extensions/`, `Sources/`):
    - Fixture company, counterparty, customer, or matter names (except explicit launch-card `samples:` pointing to bundled repo `fixtures/`).
    - Exact fixture dollar amounts, share counts, percentages, ratios, dates, fiscal-year labels, or schedule/exhibit numbers.
    - Fixture-specific clause wording, answer-key checklists, or regexes keyed to benchmark phrasing.
- **Every improvement MUST be strictly general, domain-level legal reasoning and deterministic engineering** that improves performance on any unseen client contract, financial deal room, M&A term sheet, or litigation matter.
- **Never fabricate or misrepresent evaluation results:** offline replay is never a live model grade; report exact models, commands, counts, and remaining limitations honestly.
- The automated static test `.pi/extensions/orchestrator/test/integrity-guard.test.ts` enforces these anti-gaming and hygiene invariants on every `npm test` run. Do not weaken or bypass it.

## 2. Public Repository Hygiene (NON-NEGOTIABLE)

`orchestratorai-pi` is an **already-public repository**. Never commit any of the following in code, prompts, tests, docs, scripts, or commit messages:

- Local machine user paths (macOS or Linux home directories) or private filesystem paths.
- Local network hostnames (such as `.local` mDNS hostnames) or private IP addresses.
- API keys, OAuth tokens, private keys, credentials, or `.env` secrets.
- Private client names, real client documents, or non-public matter paths.
- Benchmark evidence directories (always keep evidence in owner-only `0700` temporary directories outside the repo).

## 3. Architecture & Local Verification

- **Agent-native identity (*agents run the code*):** `orchestratorai-pi` is a lean, native macOS legal tool for solo practitioners and individuals, centered on local Ollama execution, Guided Workflow Customizer, Partner Targeted Follow-Up, and deterministic closed-record grounding.
- **Pinned recipe integrity:** `Sources/Pi/WorkflowCustomization.swift` pins SHA-256 hashes for customizable contract-review workflows (`contract-review.yaml`, `red-blue-review.yaml`, `summary-generation.yaml`). Whenever those files change, recompute their hashes (`shasum -a 256`) and update `WorkflowCustomization.swift` so `swift test` passes.
- **100% local checks (zero GitHub Actions):** Run all verification locally before committing:
  - `npm test --prefix .pi/extensions/orchestrator`
  - `node --test scripts/legal-benchmark/*.test.mjs`
  - `npm run guards --prefix .pi/extensions/orchestrator -- --dry`
  - `swift test`
  - `./scripts/build-app.sh` (for macOS app bundle changes)
  - When running live Ollama benchmarks on a shared Mac, coordinate GPU access politely through the private per-user lane lock: wrap the run in `./scripts/ollama-lock.sh [--wait <seconds>] <command>` (the shell side of `scripts/legal-benchmark/lane-lock.mjs`, same `ollama.lock` in the owner-only `0700` folder `$ORCHESTRATORAI_LEGAL_LOCK_DIR` or `/tmp/orchestratorai-legal-<uid>`), which releases it immediately on exit. Never use a fixed shared `/tmp` lock name.
- **Decisions & asks for Matt:** Follow the queue workflow in [`CLAUDE.md`](CLAUDE.md) and [`docs/matt-queue.md`](docs/matt-queue.md).
