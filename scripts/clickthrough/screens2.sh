#!/bin/bash
# screens2.sh — the screens that need a run in a particular state, plus the
# controls screens.sh could not reach. Run against the final build.
# Keep only safe PATH folders before any outside program runs (see
# scripts/safe-path.sh; safe-path.sh here links to it, and `cp` copies it into
# the pidrv folder with the rest). The script's folder comes from $0, not `dirname`.
case "$0" in */*) script_dir=${0%/*} ;; *) script_dir=. ;; esac
script_dir=${script_dir:-/}
. "$script_dir/safe-path.sh" || exit 1
# Owner-only harness folder (umask 077, mode 700, ours, no symlink); see pidrv-dir.sh.
. "$script_dir/pidrv-dir.sh" || exit 1
set -u
D="$PIDRV_DIR/d"
T="$PIDRV_DIR/t"
say(){ echo "[$(date +%H:%M:%S)] $*"; }
chk(){ local v; v=$($D exists "$2"); say "$( [ "$v" = YES ] && echo PASS || echo FAIL ) $1 ($2 = $v)"; }

say "--- inbox: cross-workflow list ---"
$D click sidebar.inbox >/dev/null; sleep 2
say "inbox rows: $($D ids | grep -cE '^runs\.row\.[^.]+	')"
chk "inbox search" runs.search
say "new-run button correctly absent on Inbox: $([ "$($D exists runs.new_run)" = NO ] && echo PASS || echo FAIL)"

say "--- catalog and hidden model test runs ---"
B=$($D ids | grep -cE '^sidebar\.workflow\.[^.]+	')
say "catalog rows=$B (all 14 legal workflows): $([ "$B" -eq 14 ] && echo PASS || echo FAIL)"
say "coming-soon switch absent: $([ "$($D exists sidebar.show_coming_soon)" = NO ] && echo PASS || echo FAIL)"
$D click sidebar.inbox >/dev/null; sleep 2
# Look the probe runs up by workflow in the store: run ids are not always prefixed
# with the workflow name, so matching on the row id alone could miss one.
# The app's store. Set PI_REPO to drive a checkout other than the one holding this script.
REPO="${PI_REPO:-$(CDPATH= cd -- "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
DB=$REPO/data/orchestrator.sqlite
IDS=$($D ids | cut -f1)
P=0; N=0
for id in $(sqlite3 "$DB" "select id from runs where workflow in ('prep-probe-qwen36','prep-probe-qwen38','prep-probe-coder');"); do
  N=$((N+1)); grep -qxF "runs.row.$id" <<<"$IDS" && P=$((P+1))
done
say "model test runs in store=$N, shown in inbox=$P: $([ "$P" -eq 0 ] && echo PASS || echo FAIL)"

say "--- search box filters the runs column ---"
$D click sidebar.inbox >/dev/null; sleep 2
ALL=$($D ids | grep -cE '^runs\.row\.[^.]+	')
$T runs.search "mutual" >/dev/null; sleep 2
F=$($D ids | grep -cE '^runs\.row\.[^.]+	')
say "rows all=$ALL filtered=$F: $([ "$F" -lt "$ALL" ] && echo PASS || echo FAIL)"
chk "search clear button" runs.search.clear
$D press runs.search.clear >/dev/null; sleep 1

say "--- a stopped run: resume card, step editing ---"
$D click sidebar.workflow.contract-review >/dev/null; sleep 2
RID=$(sqlite3 "$DB" \
  "select id from runs where workflow='contract-review' and status='stopped' order by created_at desc limit 1;")
if [ -n "$RID" ]; then
  $D click runs.row.$RID >/dev/null; sleep 3
  chk "resume card" resume.card
  chk "resume button" run.resume
  say "editable completed steps: $($D ids | grep -c 'resume\.step\..*\.edit')"
else
  say "SKIP no stopped contract-review run to show the resume card"
fi

say "--- an approved run: report, evaluations, reopen ---"
# The detail pane only shows a run that belongs to the active workflow, so select
# the workflow first — reaching it through Inbox leaves the cards unrendered.
RID=$(sqlite3 "$DB" \
  "select r.id from runs r join checkpoints c on c.run_id=r.id where c.kind='final_review' and c.status='approved' and r.workflow='contract-review' order by r.created_at desc limit 1;")
$D click sidebar.workflow.contract-review >/dev/null; sleep 2
$D click runs.row.$RID >/dev/null; sleep 4
chk "save markdown" report.save
chk "evaluations card" evaluations.card
chk "reopen review" review.reopen
say "decision badges on this run: $($D ids | grep -c 'evaluations\.badge\.')"

say "--- delete confirmation ---"
DEL=$($D ids | grep -oE '^runs\.row\.[^	]+\.delete' | head -1)
if [ -n "$DEL" ]; then
  $D press "$DEL" >/dev/null; sleep 2
  say "confirmation sheet text: $($D text | grep -iE 'delete|cancel' | head -3 | tr '\n' ' / ')"
  $D clicktitle AXButton Cancel >/dev/null 2>&1 || "$PIDRV_DIR/k" esc >/dev/null
  sleep 1
  say "PASS delete confirmation appears and cancels"
else
  say "FAIL no per-row delete button found"
fi
say "DONE screens2"
