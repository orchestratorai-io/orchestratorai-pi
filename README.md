# OrchestratorAI - Pi

Pi is a free way to try the OrchestratorAI Legal workflows on your own Mac. It is
part of OrchestratorAI Legal, not a separate product: fourteen of the Legal
workflows, ported to run on a local model against documents on your own disk,
each with its attorney review steps. The full Legal suite is available from
OrchestratorAI. Contact: matt@orchestratorai.io.

Where it stands, plainly: we are building it and getting ready to sell the
Legal suite. No law firm has used Pi yet. Today it runs from this repository on
a Mac that has Pi, Node and Ollama installed (see [Requirements](#requirements));
there is no installer, no signed build and no store listing.

Under the hood it is a local, Pi-native legal agent workspace, intentionally not a second web platform. Pi supplies the interactive agent, built-in tools, sessions, model interface, and extension system; [pi-agents](https://github.com/mavam/pi-agents) supplies the workflow algebra. This repository supplies the legal operating context, skills, agent personas, saved workflows, and a thin native macOS shell.

## How the pieces fit

```text
.pi/workflows/*.yaml      the workflow AND its launch UI (one file per offering)
.pi/agents/*.md           agent personas (who), incl. the attorney-gate persona
.pi/skills/               legal skills loaded by personas
knowledge/frameworks/     GDPR / HIPAA / SOX text the compliance evaluators cite
.pi/rubrics/              decision rubrics jev_check runs (labelled cases in .pi/rubric-cases/)
.pi/extensions/orchestrator/
  index.ts                /orchestrator start|resume|stop|follow-up|ping, run journal, attorney_review + jev_check tools
  store.ts                SQLite schema + writer (node:sqlite, no native deps)
  decisions/              vendored /v1/systemone client and rubric loader (Clef on Ollama)
data/orchestrator.sqlite  on-device run store (git-ignored); the app reads it
Sources/Pi/               SwiftUI shell: catalog, launch, journal, HITL checkpoints
```

Three design rules:

1. **Deterministic launch.** The app sends `/orchestrator start {json}` over Pi RPC. Extension slash commands execute immediately with no model round-trip, and the extension calls pi-agents' `start` op with the workflow name and literal params. The root model never decides whether — or which — workflow runs.
2. **The database is the contract.** The extension journals every pi-agents run event (workflow tree, node lifecycle, intermediate values, final result) into `data/orchestrator.sqlite`. The app polls that file; nothing is smuggled through the RPC UI channel. Any other front end (a CLI, a web view, the Apple lab) can consume the same store.
3. **One file per workflow, UI included.** pi-agents rejects unknown top-level keys, so each workflow's launch UI lives in a fenced ` ```orchestrator-launch ` block inside its `doc:`. pi-agents treats it as documentation; the app renders it (file picker label, param fields, demo samples, attorney-review copy). Field defaults come from the workflow's `params`. Drop a new YAML with a launch block into `.pi/workflows/` and it appears in the app with no Swift change.

## Human in the loop

Two checkpoint kinds, both rows in the `checkpoints` table:

- **Gate** (mid-flow). A workflow step uses the `attorney-gate` persona, whose only tool is `attorney_review`. The tool writes a pending checkpoint and blocks until the attorney approves or requests changes in the app; the decision and note are returned to the workflow verbatim and can steer later steps (contract-review feeds them into summary generation). From the Pi TUI, with no console attached, the gate is skipped automatically (and journalled as `gate_skipped`): the app marks the Pi it launches with `ORCHESTRATORAI_CONSOLE=1`, which delegated agents inherit, and only then does the gate wait (up to 12 hours). That includes `/orchestrator resume` typed in a terminal. To drive gates from a terminal while the app is open to decide them, export `ORCHESTRATORAI_CONSOLE=1` before starting `pi`. A gate also needs the run id from its task; it no longer attaches to whichever run is newest.
- **Final review** (post-run). Created by the extension when a run completes. The app shows the report and the parsed "Attorney review focus" checklist, and records Approve / Request changes.

## Partner follow-up

At an attorney review gate or after completion, enter one to five topics in **Missed something? Tell your associate what to go find.** Pi pins the source inventory and content hashes at run creation. Choose a specific document or matter folder for knowledge-base workflows. Follow-up requires a pinned run, and a changed file or directory requires a new run. Pi ranks passages for the selected model and verifies each quote against the exact UTF-8 source, with headings and line numbers. The audit records the source exclusions and which documents contributed model passages for each topic.

Use the **Report revision** menu to open or save an earlier version. Each successful pass adds findings and an executive summary risk table. Findings recorded at a gate carry forward when the final report is available. The gate remains available for a separate attorney decision. The journal records the local account, time, model endpoint, and source hashes for each pass. Use a numeric loopback URL or explicitly approve an exact private IPv4 model base URL with `ORCHESTRATORAI_FOLLOW_UP_ENDPOINTS`. Follow-up uses direct OpenAI-compatible HTTP(S) and declines redirects.

From the Pi terminal, use `/orchestrator follow-up {"runId":"<run-id>","requestId":"<uuid>","topics":["Check for a change-of-control termination right."]}`. Reuse the request ID and topics within the original review stage. After a stage change, submit a new ID for the current report or supply the original checkpoint ID as `stage` to retrieve a previously saved result marked historical.

## Checkpointing and resume

Every run is resumable from the store, without pi-agents support for it:

- **Crash-resume.** The expanded flow is stored at `run_created` and every top-level step's value at
  `node_completed`. `/orchestrator resume {runId}` rebuilds the remainder as an inline flow — `value`
  nodes re-bind the completed steps (an attorney override wins), then the remaining steps run with params
  substituted — and starts it under the same run id. A step that was mid-way (a loop, a waiting gate)
  re-runs; a gate the attorney already decided is picked straight back up because `attorney_review` is
  idempotent per (run, title), and a crash never cancels a pending decision (only an explicit stop does).
  Verified by killing Pi at the contract-review gate: resume ran two more agent calls, not five.
  A workflow whose root is one node rather than a sequence (kb-query is a single agent) resumes as a
  one-step sequence: that node runs again.
- **Due Diligence inventory.** New runs check the submitted document list against the immutable source manifest.
  Pi records a reason for each pinned entry. Classified readable files are accepted, omitted or unreadable files
  are missing, and unrecognized file types and ambiguous native-read filenames are unsupported. Pi excludes entries
  such as folder READMEs, hidden entries, and symlinks. An inventory that omits a readable file cannot proceed to analysis. A capped
  manifest or a room without readable files also stops. Unreadable and byte-limited entries in a room with readable
  files remain visible as record gaps. Inventory coverage is available in the run journal and to the first review,
  synthesis, and report stages. The selected room defines the scope. Pi derives exclusions from the manifest's
  file and folder rules. Select the intended deal room before starting.
- **Due Diligence structured edits.** New runs require the journaled inventory and analyst results on resume.
  Remove any direct inventory or findings override before resuming. Use attorney gate comments for corrections,
  and start a new run to change the source scope or re-analyse source files. Older saved runs keep the behavior
  of their saved flow.
- **One Pi per run.** Each run row records the Pi process driving it (`owner_pid`), which refreshes
  `heartbeat_at` every 30 s while it lives, gates and slow models included. The app marks a run stopped
  only when that process is gone (or has not beaten for 10 minutes); rows from before this keep the old
  3-minute rule. `resume` refuses a run another live Pi (or this one) is still driving, and the resume
  is journalled on the run itself, not on a new "inline … (resumed)" row; rows an older version made
  that way are hidden from the run list, not deleted. Resume runs on the model in the app's "Local
  model" box, which opening a run fills with that run's model. If Pi does not answer a start or resume
  within 90 s (usually the extension did not load), the app stops waiting and says so.
- **Edit state before resume.** A stopped run's completed steps are listed in the app; an attorney can
  replace a step's output and resume — the remainder sees the edited value.
- **Typed run state with reducers.** `state_update(key, reducer, value)` / `state_get` tools, with `set`,
  `append`, and `merge` enforced by the store rather than by the model, so loops accumulate results in
  the store instead of growing their own context.
- **Live text, no polling.** The app watches the store's WAL with a dispatch source instead of a timer;
  each delegated agent streams what it is writing (including the result it is submitting) into
  `run_progress`, and the app shows it for the running node.

## Requirements

- Node 22.19.0 or newer, plus the workspace-managed Pi CLI **1.7.0** and pi-agents **0.21.0**. Install the locked runtime from the repository root:

  ```sh
  .pi/runtime/install
  .pi/runtime/pi --check
  ```

  The installer uses `npm ci` with install scripts disabled and writes dependencies only into
  this workspace. It accepts `--offline` when the packages are cached. The native app and terminal
  both launch `.pi/runtime/pi`, which checks the Node version and the local installed graphs
  before delegating. The app uses the runtime in the selected workspace. An older or unmanaged
  Pi executable on PATH is rejected when it loads this project's extension.

  The official [Pi 1.7.0 release](https://github.com/earendil-works/pi/releases/tag/v1.7.0)
  is pinned in `.pi/runtime/npm-shrinkwrap.json`. Its npm tarball integrity is
  `sha512-opRelA1oqV/o+cByICMYU87oiHuICeCkghHMqsZsDwDz9F6qo8HFhoH4J/wZkr6tBeFor7ryOSwEmpZsusYrbA==`.
  npm verifies package integrity at installation. Re-audit the production locks when changing
  a dependency pin.
- Ollama with the model named in the app's "Local model" field (default `qwen3.6:35b-mlx`). See [docs/local-models.md](docs/local-models.md).
- For the `jev_check` guard: Ollama ≥ 0.35 with `clef` pulled, `DECISION_BASE_URL` in `.env` (see `.env.example`), and the locked extension dependencies installed by `.pi/runtime/install`. See [docs/decisions.md](docs/decisions.md).
- Project trust. Delegated agents are spawned without `--approve`, so the project must be trusted persistently: run `.pi/runtime/pi` here once and `/trust`, or click **Allow Pi to use this folder** in the app (both write `~/.pi/agent/trust.json`).

## Unit tests

```sh
swift test                                      # the app's run logic (no UI, no Pi)
(cd .pi/extensions/orchestrator && npm test)    # the extension: gate, journal, resume
```

Install the pinned runtime with `.pi/runtime/install` before running the extension tests.
Both use throwaway stores in a temp folder; neither touches `data/orchestrator.sqlite`.

## Smoke test (this Mac)

```sh
./scripts/smoke-test.sh                # build, then launch and check
./scripts/smoke-test.sh --skip-build   # check the dist/Pi.app that is already there
./scripts/smoke-test.sh --keep-running # leave Pi up at the end, to look at it
```

Twelve checks: that Package.swift, `Resources/Info.plist` and the linked
binary name the same minimum macOS and that this Mac meets it; that
`build-app.sh` produces a bundle with a valid `Info.plist` and an executable;
and that the bundle launches, checks in with LaunchServices, puts a window of
at least 960x700 on screen, stays up, writes no crash report, and quits when
asked. It quits any Pi already running first, so a stale instance cannot make
it pass.

No privacy grants needed — it reads window geometry through
`CGWindowListCopyWindowInfo` (`scripts/pi-window-check.swift`), not the
accessibility tree, so it runs from an unattended handoff as well as from a
terminal. It does not exercise the UI; that is
[scripts/clickthrough/](scripts/clickthrough/README.md), which does need the
calling terminal in System Settings → Privacy & Security → Accessibility.

The build stage needs Xcode, not just the Command Line Tools: SwiftUI's
`@Entry` macro — reached through `textual` → `swiftui-math` — needs
`libSwiftUIMacros.dylib`, which ships with Xcode. On a Mac without it the script
says so and names the fix rather than dumping the compiler's output; run it with
`--skip-build` there. Xcode has been installed on the Mac Studio since
2026-11-23, so the full build works there.

## Start Pi (terminal)

```sh
.pi/runtime/pi --approve
```

Saved workflows register as slash commands: `/contract-review fixtures/example-nda.md`. Progress shows in `/workflows`; the run is journaled into the same SQLite store, so it also appears in the app.

## Demo (macOS app)

1. `.pi/runtime/install`, then `./scripts/build-app.sh && open dist/Pi.app` (set `PI_PROJECT_PATH` to this repo if the app cannot find `.pi/settings.json`).
2. If prompted, click **Allow Pi to use this folder**.
3. **Document Onboarding** → demo sample **Incomplete services draft** → Start → work **Attorney intake focus** → Approve / Request changes.
4. **Contract Review** → demo sample **Mutual NDA** → Our side **Receiving party** → Start. After Red/Blue + arbitration, the **Workflow paused** card appears: read the arbitration, add direction, **Approve and continue** (or request changes). The summary step receives your note. Then work **Attorney review focus** and record the final decision.

The Activity disclosure shows the journal: each node's start/finish, the model used, and the intermediate output of every agent (expand a row).

## Legal workflow catalog

In the Mac app, choose **Duplicate & Customize…** on a workflow with a reviewed
recipe, or **New Workflow…** in the sidebar for the Document Intake template.
Edit the title, description, and launch defaults, then preview the steps and
attorney review checkpoints before saving. **Save Workflow** adds the YAML to
`.pi/workflows` under **Custom Workflows**. **Customize…** on a saved copy opens
it for **Save New Version**, keeping each earlier version available in the
sidebar. A run starts when you select **Start local workflow** on its launch card.
If an older copy shows **Needs revision**, choose **Customize…** and
**Save New Version** to restore its report guards before starting a new run.

You can duplicate Document Onboarding, Contract Review, Brief Stress Test,
Discovery Review, Compliance Audit, and Trial Simulator. Use the built-in
workflows for the Due Diligence to Deal Memo handoff, knowledge-folder source
tracking (Knowledge Base Query, Legal Research, Deposition Prep, and Cross-Exam
Simulation), Portfolio Sentinel source tracking, and Matters record updates.

The editor keeps each recipe’s execution steps, agents, and review gates fixed.
It checks saved YAML against the installed reviewed recipe before launch. If the
installed recipe changes, its saved copies stay on disk and require a matching
reviewed recipe to launch.

All fourteen Legal workflows have a `.pi/workflows/{id}.yaml` carrying both the workflow and its
launch UI. Each has completed at least one full run on `qwen3.6` through Ollama.

Deal Memo is a preview and has no official quality grade. A synthetic Due Diligence run on
December 30, 2026 at 16:27 UTC, using Pi revision `59f9650`, earned Tier 1 (Junior) with 100/100
under the pinned legal benchmark. That score applies to the measured run.

| Workflow | Input | Composition | Attorney gates |
|---|---|---|---|
| `document-onboarding` | document | classifier ∥ completeness → summary | final review |
| `contract-review` | contract | red ∥ blue → arbitrator → **gate** → summary | mid-flow + final |
| `due-diligence` | folder | inventory → map(analyst) → **gate 1** → synthesis → **gate 2** → report | 2 + final |
| `deal-memo` (Preview) | diligence record | intake → 5 section drafters ∥ → assembly → **gate** → finalize | 1 + final |
| `adversarial-brief` | brief | analyst → round 1 {blue ×3 ∥ → red ×3 ∥ → judge} → switch(converged? skip : round 2) → synthesis → **gate** → fortify → report | 1 + final |
| `discovery-review` | folder | inventory → map(coder) → batcher → **privilege** → **relevance** → **hot docs** → **QA sample** → production set + privilege log | 4 + final |
| `deposition-prep` | typed | case analyst → switch(mode) { outline: questions → research \| cross-exam: opposing counsel → predicted cross } → report | final review |
| `cross-exam-simulation` | typed | strategist → loop(≤5) { question → **gate: you answer as the witness** → scorer } → debrief | one per turn + final |
| `monte-carlo-trial-simulator` | case record | parameter designer → map(sim) { plaintiff ∥ defence → jury } → statistics → report | final review |
| `persistent-case-team` | folder | inventory → entities ∥ timeline ∥ index → record writer (rewrites the matter file) → update report | final review |
| `compliance-audit` | policy | classifier → map(section) vs `knowledge/frameworks` → scorer → **gate** → report | 1 + final |
| `sentinel` | folder | classifier (classify + dedupe) → evaluator vs portfolio → digest | final review |
| `legal-research` | typed | analyst → map(sub-questions) → memo → **gate** → switch(deepen) → report | 1 + final |
| `kb-query` | typed | single cited answer from the knowledge folder | final review |

Ports follow orchestratorai-local's `legal/workflows/*` briefs and its agent-catalog prompts, rewritten
text-first for local models.

**One step is guarded by a classifier, not a prompt.** Local's deposition-prep includes an answer-coaching
node. Five attempts at constraining it with prompt rules each produced text telling the witness how to
re-frame adverse documents — the local model ignores rules about its own output. The step now runs behind
`jev_check`, which runs the `witness-coaching` rubric (`.pi/rubrics/guards/`) on **Clef**, the decision
model in the Mac Studio's Ollama. The workflow switches on the calibrated decision: `pass` ships it,
`review` shows it to counsel at a gate, and `block` omits it and the report says why. Every evaluation is
recorded in the store's `evaluations` table. See [docs/decisions.md](docs/decisions.md).

Two workflows are honest adaptations rather than literal ports, and say so in their `doc:` block: **persistent-case-team** keeps matter state in a Markdown record each run reads and rewrites
(Local uses Postgres), and **sentinel** screens a folder of signal files rather than polling the network.

The launch block's `file:` takes `kind: file` (the default), `kind: folder`, or `kind: none` for
workflows driven entirely by typed fields.

**Which local model, per node.** `model:` is a per-node option, so judgment-heavy single steps and
fan-out workers can differ. On the witness-preparation probe (same task, same guard): qwen3.6 scripted
testimony every time; qwen3.8 obeyed the rules into paralysis and never delivered; **qwen3-coder-next
(80B)** followed the format, quoted the record, and passed the guard in four minutes - despite the name,
it is the newest and largest model on the machine. `.pi/workflows/prep-probe-*.yaml` are the probes;
the models must be registered in `~/.pi/agent/models.json` for an explicit `model:` to validate.
`deposition-prep` therefore runs its answer-preparation step (Predicted cross-exam mode only) on its
`prep_model` param. Its default is "Local model box": the step runs on the app's Local model like every
other step (`qwen3.6:35b-mlx` today), which has not been put through the witness-preparation probe yet.
Choose `ollama/qwen3-coder-next:q4_K_M` to run it on the model that passed the probe; that model has to be
installed in Ollama to run. Either way the typed witness-coaching guard still checks every answer-prep
result before it ships. pi-agents does not fill params into `model:`, so the YAML switches between two
copies of that step.

**Local-model rule of thumb:** pi-agents requires every agent to finish by calling
`pi_agents_submit_result`; local models drop that when the prompt gets very large. Keep each node's
context bounded (no accumulating records across loop iterations — unroll instead), put the delivery
instruction as the *last* line of every task, and use `onError: collect` on parallel teams so one lapse
does not sink a run. The orchestrator extension bounds the failure loops around that tool: a call that sends
both `result` and `error` gets two corrections and then stops the agent, a grounded stage stops after two
further fail-closed blocks, and every Ollama turn carries a `max_tokens` ceiling (Ollama ignores the
`max_completion_tokens` field Pi sends) so one turn cannot deliberate until the workflow deadline.

### Fixtures

`fixtures/dealroom` (5-document deal room), `fixtures/discovery` (6-document corpus with real privilege
edge cases), `fixtures/litigation` (a motion to dismiss and a structured case record),
`fixtures/compliance`, `fixtures/onboarding`, `fixtures/sentinel/signals`, plus
`fixtures/dealroom-diligence-record.md`. All synthetic and labelled as such.

## Demo notes

[docs/whats-cool.md](docs/whats-cool.md) — the story, the demo-able moments in order with timings and
what to say, the claims with their receipts, and the honest caveats. Written to script a video from.

## Store schema

`runs` (one per launch; engine status, params, final Markdown/JSON) · `run_events` (journal) · `checkpoints` (gate / final_review with attorney decision) · `evaluations` (every rubric decision, with answers and confidence). The Swift reader and the TypeScript writer share the schema; see `.pi/extensions/orchestrator/store.ts`.
