# Pi synthetic legal benchmark adapter

This adapter stages an explicitly pinned synthetic fixture pack for Pi and can replay saved verdicts with the explicitly pinned shared grader. The fixture pack, evaluator and run evidence are supplied separately. Use only evaluator commits you trust to execute locally. The adapter can submit an approved packet to loopback Ollama. Preparing a packet writes it to the private evidence directory for review.

## Run

Supply an authorized evaluator checkout with `scripts/legal-benchmark/{pack.json,rubric.md,judge-schema.json,synthetic.mjs,score.mjs}` and its fixture dependencies. The selected fixture revision supplies the pack, source adapter, rubric and schema. Source files on disk must match the pack and the Git blobs. Only repository-authored synthetic showcases are supported.

Use Node 22.19.0 or newer. Generation installs the workspace-pinned Pi 1.7.0, pi-agents 0.21.0, and extension locks into the isolated project from the npm cache. Generation uses loopback Ollama with the Pi default Qwen model and Clef product guards. npm setup uses the local cache. Start with an owner-only directory outside the checkout. Keep prompts, receipts, verdicts, scorecards and journals in private storage. The root and paths below it must be canonical. Use owner-only permissions for evidence directories and files, typically `0700` and `0600`. Apply those permissions to copies of older evidence before reuse. The adapter rejects symlinked directories and linked evidence files and atomically replaces its packet, receipt and scorecard outputs.

```sh
evaluator=/path/to/authorized/evaluator
fixture_revision=$approved_fixture_commit
evidence=$(cd "$(mktemp -d)" && pwd -P)
run=$(node -p "new Date().toISOString().replace(/[:.]/g, '-')")
case_id=contract-review

node scripts/legal-benchmark/run.mjs check \
  --evaluator="$evaluator" --fixture-revision="$fixture_revision"
node scripts/legal-benchmark/run.mjs generate \
  --evaluator="$evaluator" --fixture-revision="$fixture_revision" \
  --evidence="$evidence" --run="$run" --case="$case_id"
node scripts/legal-benchmark/run.mjs prepare \
  --evaluator="$evaluator" --fixture-revision="$fixture_revision" \
  --evidence="$evidence" --run="$run" --case="$case_id"
```

Use a clean Pi checkout and a fresh run ID for each attempt. The runner archives the tracked Pi project, isolates the agent configuration, sessions and SQLite journal, and takes the cooperative Ollama lock before workflow generation. The lock is `ollama.lock` in a per-user owner-only folder, `$ORCHESTRATORAI_LEGAL_LOCK_DIR` or `/tmp/orchestratorai-legal-<uid>` (created `0700` when missing). The runner refuses a folder that is a symlink, not yours, not mode `0700` exactly, or named with a `.` or `..` component, and refuses a lock file that is a symlink, not a `0600` regular file of yours, or not a plain PID. A live holder fails the new run at once; a lock left by a process that no longer exists is removed. Other runners using the same Ollama instance must honor the lock; from the shell, wrap them in `./scripts/ollama-lock.sh [--wait <seconds>] <command>`, which takes the same lock with the same checks and releases it on exit. The driver approves recognized synthetic workflow checkpoints. A final review checkpoint can remain pending.

| Workflow | Input adapter |
| --- | --- |
| Contract Review | Concatenate the ordered Markdown source texts into one packet with filename headings. Keep proposed language in the report. |
| Due Diligence | Stage the canonical per-page extracts as ordinal-prefixed Markdown files. Check that the workflow inventory covers every file and record its actual order. |
| Deal Memo | Run a diligence parent on the term sheet and write the completed parent report as the memo input. Verify the handoff against the journal. |

A fresh Deal Memo attempt can opt in to `--inline-term-sheet` to attach the full verified extract through the existing source hook, up to 32 KiB. With a completed parent, use `--reuse-parent=UTC-ID` to verify and reuse that parent from the evidence directory. A separate `--memo-thinking-off` option disables thinking in the five parallel section drafters. Report these as recovery settings. A reused parent's runtime plus the child runtime excludes the gap between attempts. Default and recovery runs can differ in both quality and time. Keep failed attempts in the private evidence.

For new generations the record pins a judge-report projection that removes the
mechanically attached source-context section before the judge and shared grader see the report.
The `exclude-source-excerpts-v2` projection also removes copied source metadata in References
when its path and digest match that attachment. It removes adjacent, explicitly formatted exact
excerpt copies for that source. Independent citations and quotations in the authored findings
stay in the report. Other formatting and paraphrases are outside this rule. Records pinned to
`exclude-source-excerpts-v1` keep their section-only projection.
New records pin `exclude-source-excerpts-v3`. It keeps v2's source handling and
removes recognized standalone synthetic approval entries from Reviewer decisions
and Change log while retaining substantive notes in those sections. Earlier
projection pins retain their original checkpoint handling for saved verdict replay.
V3 also drops the standalone partner approval in Change log when it contains
only the approval or the standard memo-finalization text alongside it.
The product export and journal retain the excerpts. Fresh Deal Memo generation pins the
completed local parent, export digest, and staged input before launch. Recovery from a different
sandbox verifies the archived journal and digest separately. That memo input has no matching parent
in its own journal and therefore shows a source-context gap. Archived records without a projection pin
retain their original projection and scorecard fields.

The normal Deal Memo and Due Diligence report guards record checklist contract version 1
on the report guard event. An indented `Evidence:` line under each checklist item identifies a
pinned original and its quoted wording. Missing evidence routes to review. A quotation absent
from an available named original blocks, however short. The quotation must start and end on whole
words there, with a hyphenated compound, a formatted number ("18.5%", "$1,000,000",
"2026-01-15", with any sign or leading decimal point: "-5%", "−$10M", ".5%") and a contraction
or possessive ("can't", "Company's") each counted as one word: wording found only inside longer
words ("exclusive licence" in "non-exclusive licence", "5% per annum" in "18.5% per annum" or
"-5% per annum", "$10M" in "-$10M") blocks, and the reason says so. A verbatim quotation of fewer than
three such words routes to review. A verbatim quotation routes to review when its item
states a period or rate (days, months, years, percent) the quotation does not, or when either
side's words and digits disagree. The review reason names the side to fix: the item, or the
source's own wording. The check verifies wording and those terms and leaves other
substantive support to the citation guard and attorney. Authored evidence remains in the benchmark projection.
The historical `npm run guards` calibration command keeps the legacy contract.

## Installed analyst submission regression

On macOS, install from the npm cache and exercise the pinned runtime with a local HTTP stub.
The regression exercises the saved diligence inventory, analyst map, both attorney checkpoints,
synthesis, report, and RPC resume using synthetic material. It checks that coverage distinguishes
an omitted readable file from a folder README exclusion and an unsupported file type, that an
unassociated inventory entry or undelivered quotation stops the run, and that resume reuses the
verified inventory. It also checks that inventory rejects ambiguous filenames before native read
and that verified excerpts replace the draft appendix. The synthesis turn first ends with an
empty reply; the run must drop it, ask once more for the result, and continue. Every request must carry
`max_tokens` (the per-turn ceiling Ollama honours). The report turn first stops at that ceiling; the run must
drop it and ask again with thinking off. The next call sends both `result` and `error`; it must be answered with
corrective guidance, and the following valid submission completes the run. Structured results, coverage, rejection
reasons, and checkpoint states stay in a private output directory.

```sh
scratch=$(mktemp -d)
scratch=$(cd "$scratch" && pwd -P)
mkdir -m 700 "$scratch/evidence"
cat > "$scratch/mock.sb" <<'EOF'
(version 1)
(allow default)
(deny network*)
(allow network-bind (local ip "localhost:61293"))
(allow network-inbound (local ip "localhost:61293"))
(allow network-outbound (remote ip "localhost:61293"))
EOF
sandbox-exec -f "$scratch/mock.sb" node scripts/legal-benchmark/analyst-rpc.mjs \
  "$(git rev-parse HEAD)" "$scratch/evidence"
```

To replay a saved synthetic prose-only turn, add a private JSON file as the last argument.
Its `source` and `prose` fields contain the original document and assistant response.
To add the retained OAI-06 P&L rejection and exact-selection controls, pass a fourth
argument containing a private JSON file with the original `source` and rejected
`result` object. Pass `-` in the prose replay position to run only the P&L controls
and the built-in scenarios.

## Installed Deal Memo regression

Run the saved Deal Memo workflow and Partner Targeted Follow-Up through the pinned Pi
RPC launcher on macOS. The harness seeds one completed synthetic diligence parent with
the normal journal API, then executes the full memo workflow. It checks a native section
retry, a compound sentence with supported and unsupported market assertions, original
source delivery to the independent auditor, and the audit-to-verifier handoff. A second
run changes the selected input during the audit turn and must fail there. Follow-Up
must reject a quote clipped from a compound and retain the full quote from an overlapping
passage. It also checks that an interrupted follow-up reservation blocks another request
at the same gate and allows a new pass after the workflow completes. The earlier saved
pass remains available as a historical revision. Both the chat and decision services
are scripted on the same loopback port.

```sh
scratch=$(mktemp -d)
scratch=$(cd "$scratch" && pwd -P)
chmod 700 "$scratch"
mkdir -m 700 "$scratch/evidence"
cat > "$scratch/mock.sb" <<'EOF'
(version 1)
(allow default)
(deny network*)
(allow network-bind (local ip "localhost:61294"))
(allow network-inbound (local ip "localhost:61294"))
(allow network-outbound (remote ip "localhost:61294"))
EOF
npm_config_cache="$(npm config get cache)" \
  sandbox-exec -f "$scratch/mock.sb" node scripts/legal-benchmark/deal-memo-rpc.mjs \
  "$(git rev-parse HEAD)" "$scratch/evidence"
```

The harness installs only the committed locks from the npm cache. Keep its JSON receipt,
sessions, report revisions, and journal in the private evidence directory.

## Local judge proof transport

The transport binds a verdict to its saved request and report. An accepted proof allows the
pinned scorer to evaluate the verdict. Judge model calibration is separate. Deal Memo is a preview
and has no official quality grade.

Review the prepared packet before authorizing a single on-device judge request. Supply the exact
prompt digest printed by `prepare`, the judge model tag and its approved installed digest.

```sh
node scripts/legal-benchmark/run.mjs judge \
  --evaluator="$evaluator" --fixture-revision="$fixture_revision" \
  --evidence="$evidence" --run="$run" --case="$case_id" \
  --judge-model="$judge_model" --judge-digest="$judge_digest" --approved-prompt-sha256="$prompt_digest"
```

The command takes the same Ollama lane as generation. It preserves the pinned rubric and derives
a request schema from the pinned judge schema. The approved packet stays on disk. The model sees
the same report with line numbers, records a factual-review status for every nonblank line, and gives
continuous line ranges for found issues and factual defects. The adapter passes those exact report spans to the scorer. Quote selections resolve
against a report-only index that excludes backticked file references. For quotes outside the
index, the judge supplies the verbatim wording. All source attribution uses canonical source IDs.

The pinned scorer validates the proof before `judge.json` is published. The local request receipt
and raw response stay with the attempt. Replay checks both against the saved verdict and binds them
to the proof producer revision. Replay a prior local proof with the frozen adapter that produced it.
Keep failed attempts and their available evidence. Use a separate private copy of the prepared packet
for a separately authorized attempt.

## Replay

Review each prepared packet and approve its exact digest through the authorized judging flow. Replay consumes that flow’s saved `judge.json` and requires the exact expected judge model ID. The command checks the canonical source text, saved record and rebuilt prompt against the receipt. The saved verdict must identify the same prompt and model. Historical records can replay from a scratch copy with the record, receipt, prompt and verdict. Preparing a new packet also requires the completed SQLite journal.

```sh
node scripts/legal-benchmark/run.mjs replay \
  --evaluator="$evaluator" --fixture-revision="$fixture_revision" \
  --evidence="$evidence" --run="$run" --case="$case_id" --judge-model="$judge_model"
```

Judges sometimes quote report text without its Markdown emphasis, for example `Section 4 (Assignment): Requires` for `**Section 4 (Assignment):** Requires`. Before grading a legacy verdict, replay re-anchors each judge excerpt that is not already in the report to the exact report span it matches once `*` emphasis markers are ignored (`judge-excerpts.mjs`). Words, numbers, punctuation and order must match exactly and the span must start and end on whole tokens; a `*` with spaces on both sides (`2 * 3`) or inside a word or number stays literal. The pinned scorer then checks the span with its own rules, the saved verdict is not rewritten, and the output records how many excerpts were re-anchored under `provenance.judge_excerpt_anchoring`.

To apply a shared scorer correction, add `--scorer-revision="$corrected_scorer_commit"` while keeping the fixture pin and saved verdict the same. Each scorer writes a separate `replay-<scorer-commit>.json`. The output records both pins and the scorer digest. Compare both stacks only under the same scoring revision. An offline replay verifies the saved evidence and calculation. A single accepted generation per case establishes a baseline on synthetic material. The benchmark does not establish repeatability or attorney calibration.

```sh
node --test scripts/legal-benchmark/*.test.mjs
npm test --prefix .pi/extensions/orchestrator
```
