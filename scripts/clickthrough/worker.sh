#!/bin/bash
# Runs inside Terminal.app so children inherit Terminal's Accessibility grant.
# Keep only safe PATH folders before any outside program runs (see
# scripts/safe-path.sh; safe-path.sh here links to it, and `cp` copies it into
# /tmp/pidrv with the rest). The script's folder comes from $0, not `dirname`.
case "$0" in */*) script_dir=${0%/*} ;; *) script_dir=. ;; esac
script_dir=${script_dir:-/}
. "$script_dir/safe-path.sh" || exit 1
d=/tmp/pidrv
echo "pidrv worker up $(date)" > "$d/worker.log"
while true; do
  if [ -f "$d/in.sh" ]; then
    mv "$d/in.sh" "$d/running.sh"
    bash "$d/running.sh" > "$d/out.txt" 2>&1
    echo $? > "$d/rc.txt"
    rm -f "$d/running.sh"
    touch "$d/done"
  fi
  sleep 0.1
done
