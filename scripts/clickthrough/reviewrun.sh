#!/bin/bash
# reviewrun.sh <workflow-id> <run-id> [note]
# Finishes an already-started run through the real UI: resumes it if nothing is
# driving it any more, then answers whatever it is waiting on — mid-flow gates
# and the final review — with real clicks.
# Keep only safe PATH folders before any outside program runs (see
# scripts/safe-path.sh; safe-path.sh here links to it, and `cp` copies it into
# the pidrv folder with the rest). The script's folder comes from $0, not `dirname`.
case "$0" in */*) script_dir=${0%/*} ;; *) script_dir=. ;; esac
script_dir=${script_dir:-/}
. "$script_dir/safe-path.sh" || exit 1
# Owner-only harness folder (umask 077, mode 700, ours, no symlink); see pidrv-dir.sh.
. "$script_dir/pidrv-dir.sh" || exit 1
set -u
WF="$1"; RID="$2"; NOTE="${3:-Click-through 2026-09-28: report reviewed.}"
# The app's store. Set PI_REPO to drive a checkout other than the one holding this script.
REPO="${PI_REPO:-$(CDPATH= cd -- "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
DB=$REPO/data/orchestrator.sqlite
D="$PIDRV_DIR/d"
T="$PIDRV_DIR/t"
LOG="$PIDRV_DIR/review-$WF.log"
MAXMIN="${4:-60}"
TOKEN="ct-$(date +%s)-$$"
NOTE="$NOTE [$TOKEN]"
q(){ sqlite3 "$DB" "$1" 2>/dev/null; }
say(){ echo "[$(date +%H:%M:%S)] $*" | tee -a "$LOG"; }

pidrv_file_ok "$PIDRV_DIR/decideloop.sh" || exit 1
. "$PIDRV_DIR/decideloop.sh"

: > "$LOG"
$D click sidebar.workflow.$WF >/dev/null; sleep 2
$D click runs.row.$RID        >/dev/null; sleep 3

ST=$(q "select status from runs where id='$RID';")
say "run $RID status=$ST"

# A run the app orphaned (its Pi died, the app was quit) can only move again via Resume.
case "$ST" in
  stopped|failed)
    if [ "$($D exists run.resume)" = "YES" ]; then
      say "resuming orphaned run through the UI"
      $D press run.resume >/dev/null 2>&1
      # Pi has to start, load the project, validate pi-agents and rebuild the remainder
      # of the flow before the run leaves 'stopped'. Measured at over three minutes on
      # a cold start; 200s was not enough and made a working resume look like a failure.
      for i in $(seq 1 120); do
        sleep 5
        ST=$(q "select status from runs where id='$RID';")
        case "$ST" in queued|running) break;; esac
      done
      case "$ST" in
        queued|running) say "resume took: status=$ST";;
        *) say "FAIL resume pressed but the run is still $ST after 600s"; exit 1;;
      esac
    else
      say "FAIL run is $ST and no Resume button is on screen"; exit 1
    fi;;
esac

decide_loop "$RID" "$NOTE" "$MAXMIN"
RC=$?
case "$RC" in
  0) say "PASS $WF (resumed run $RID)";;
  2) say "INCONCLUSIVE $WF";;
  *) say "FAIL $WF";;
esac
exit $RC
