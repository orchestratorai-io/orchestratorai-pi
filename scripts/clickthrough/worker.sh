#!/bin/bash
# Runs inside Terminal.app so children inherit Terminal's Accessibility grant.
# Keep only safe PATH folders before any outside program runs (see
# scripts/safe-path.sh; safe-path.sh here links to it, and `cp` copies it into
# the pidrv folder with the rest). The script's folder comes from $0, not `dirname`.
case "$0" in */*) script_dir=${0%/*} ;; *) script_dir=. ;; esac
script_dir=${script_dir:-/}
. "$script_dir/safe-path.sh" || exit 1
# Owner-only harness folder (umask 077, mode 700, ours, no symlink); see pidrv-dir.sh.
. "$script_dir/pidrv-dir.sh" || exit 1
echo "pidrv worker up $(date) in $PIDRV_DIR" > "$PIDRV_DIR/worker.log"
while true; do
  pidrv_run_job || exit 1
  sleep 0.1
done
