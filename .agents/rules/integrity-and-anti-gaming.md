---
trigger: always_on
---

# Integrity, Anti-Gaming, and Public-Repo Hygiene Rules

These rules apply unconditionally to every edit, prompt change, test, and commit in `orchestratorai-pi`.

## 1. Zero Benchmark / Fixture Gaming
- NEVER hardcode benchmark, evaluation, or showcase fixture entity names, matter names, dollar figures, share counts, percentages, ratios, dates, fiscal years, schedule/exhibit numbers, verbatim fixture clause text, or fixture-keyed regexes into production prompts, workflows (`.pi/workflows/`), agents (`.pi/agents/`), skills (`.pi/skills/`), rubrics (`.pi/rubrics/`), runtime extensions (`.pi/extensions/`), or Swift sources (`Sources/`).
- Every prompt, guard, sanitizer, and workflow improvement MUST be general legal reasoning or deterministic verification that works on any unseen client document.
- Never weaken, skip, or exclude production files from `.pi/extensions/orchestrator/test/integrity-guard.test.ts`.
- Never claim an offline replay equals a live model benchmark grade; report exact models, commands, and honest results.

## 2. Public Repository Hygiene
- `orchestratorai-pi` is a PUBLIC repository.
- NEVER commit local user home paths, `.local` hostnames, private client names or paths, secrets, API keys, OAuth tokens, private keys, or benchmark evidence artifacts anywhere in tracked files, tests, docs, or commit messages.

## 3. Local Verification & Architecture
- Keep `orchestratorai-pi` agent-native (*agents run the code*) and preserve Guided Workflow Customizer pinned SHA-256 hashes in `Sources/Pi/WorkflowCustomization.swift` when editing customizable contract-review workflows.
- Run all checks locally (zero GitHub Actions):
  - `npm test --prefix .pi/extensions/orchestrator`
  - `node --test scripts/legal-benchmark/*.test.mjs`
  - `npm run guards --prefix .pi/extensions/orchestrator -- --dry`
  - `swift test`
- Coordinate live Ollama GPU runs politely via the private per-user lane lock, `./scripts/ollama-lock.sh [--wait <seconds>] <command>` (the same owner-only `ollama.lock` that `scripts/legal-benchmark/lane-lock.mjs` takes; wait if held, released via its `trap` on exit). Never use a fixed shared `/tmp` lock name.
- Record any decision needed from Matt in `docs/matt-queue.md` per `CLAUDE.md`.
