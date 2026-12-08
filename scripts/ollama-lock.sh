#!/bin/bash
# Run one command while holding the private, per-user Ollama lane lock.
#
# Usage: ./scripts/ollama-lock.sh [--wait <seconds>] <command> [args...]
#
# This is the shell side of scripts/legal-benchmark/lane-lock.mjs and takes the
# very same lock, so a shell-driven Ollama run and a legal benchmark run never
# share the GPU. It used to be a fixed, shared /tmp/orchestratorai-ollama.lock
# that any account could create first; now the lock is `ollama.lock` in
# `$ORCHESTRATORAI_LEGAL_LOCK_DIR` or `/tmp/orchestratorai-legal-<uid>`.
#
# The folder is used only when it is an absolute path with no `.` or `..`
# component and no control character, to a real folder (not a symlink, also
# when named with a trailing slash) owned by this user with mode 0700 exactly
# (no setuid, setgid or sticky bit). The default folder is created 0700 when
# missing; an override folder is never created, and one someone else planted
# is refused, never used.
#
# The lock is a 0600 regular file holding `<pid>\n`, where the PID is this
# script's, which stays alive while the command runs. It is written to a
# private temporary name with noclobber and hard-linked into place (`ln`
# fails when the name exists), so it never exists half-written. A held lock
# that is a symlink, not a regular file, not ours, not 0600 or not a plain PID
# is refused and left alone. A lock whose PID still exists (also one of another
# account, as lane-lock.mjs treats EPERM) holds the lane; one whose PID is gone
# is moved aside, checked to be the file that was read, and removed. The lock
# is removed on exit, including Ctrl-C and TERM, only while it is still ours.
#
# Exit status: the command's own, or 64 usage, 75 the lane is held (after
# `--wait` seconds, if given), 78 an unsafe lock folder or lock file.
set -euo pipefail

# Keep only safe PATH folders before any outside program runs (see
# scripts/safe-path.sh). The script's folder comes from $0 without `dirname`.
case "$0" in */*) script_dir=${0%/*} ;; *) script_dir=. ;; esac
script_dir=${script_dir:-/}
. "$script_dir/safe-path.sh" || exit 1

umask 077

say() { printf 'ollama-lock: %s\n' "$*" >&2; }
usage() { say "usage: ollama-lock.sh [--wait <seconds>] <command> [args...]"; exit 64; }
unsafe() { say "$*"; exit 78; }

wait_for=0
if [ "${1-}" = --wait ]; then
  [ $# -ge 2 ] || usage
  case "$2" in '' | *[!0-9]*) usage ;; esac
  wait_for=$2
  shift 2
fi
[ "${1-}" = -- ] && shift
[ $# -ge 1 ] || usage

# The lock folder: the override, checked as text first, or the per-user default.
env_name=ORCHESTRATORAI_LEGAL_LOCK_DIR
if [ -n "${ORCHESTRATORAI_LEGAL_LOCK_DIR+set}" ]; then
  dir=$ORCHESTRATORAI_LEGAL_LOCK_DIR
  case "$dir" in *[![:space:]]*) ;; *) unsafe "$env_name is empty" ;; esac
  case "$dir" in *[[:cntrl:]]*) unsafe "$env_name has a control character" ;; esac
  case "$dir" in /*) ;; *) unsafe "$env_name is not an absolute path" ;; esac
  # Drop trailing slashes: `[ -L link/ ]` follows the link and would miss it.
  while :; do case "$dir" in */) dir=${dir%/} ;; *) break ;; esac; done
  [ -n "$dir" ] || unsafe "$env_name is /, not a folder of its own"
  case "$dir/" in */./* | */../*) unsafe "$env_name has a . or .. component" ;; esac
  create=0
else
  dir=/tmp/orchestratorai-legal-$(id -u)
  create=1
fi

# stat in one call: "<uid> <mode> <inode>", mode with the setuid, setgid and
# sticky bits (BSD `%Mp%Lp` prints 0700 or 1700, GNU `%a` 700 or 1700).
if [ "$(uname -s)" = Darwin ]; then
  stat_of() { stat -f '%u %Mp%Lp %i' "$1"; }
else
  stat_of() { stat -c '%u %a %i' "$1"; }
fi
me=$(id -u)

# check_stat <stat> <mode> <what>: ours, with exactly that mode; sets ino.
check_stat() {
  local uid mode
  set -- "$2" "$3" $1
  uid=$3 mode=${4#0} ino=$5
  [ "$uid" = "$me" ] || unsafe "$2 is not owned by you"
  [ "$mode" = "$1" ] || unsafe "$2 has mode $(printf '%04d' "$mode"), need $(printf '%04d' "$1")"
}

# check_owned <path> <mode> <what>: check_stat on the path, which must be readable.
check_owned() {
  local st
  st=$(stat_of "$1") || unsafe "$3 cannot be read"
  check_stat "$st" "$2" "$3"
}

if [ "$create" = 1 ] && [ ! -e "$dir" ] && [ ! -L "$dir" ]; then
  mkdir -m 700 "$dir" 2>/dev/null || :
fi
[ -L "$dir" ] && unsafe "lock folder $dir is a symlink"
[ -e "$dir" ] || unsafe "lock folder $dir does not exist (create it with: mkdir -m 700 \"$dir\")"
[ -d "$dir" ] || unsafe "lock folder $dir is not a folder"
check_owned "$dir" 700 "lock folder $dir"

lock=$dir/ollama.lock
pid=$$
mine=
temp=

cleanup() {
  [ -n "$temp" ] && rm -f -- "$temp"
  if [ -n "$mine" ] && [ ! -L "$lock" ] && [ -f "$lock" ]; then
    local st
    st=$(stat_of "$lock" 2>/dev/null) || return 0
    set -- $st
    [ "$3" = "$mine" ] && rm -f -- "$lock"
  fi
  return 0
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# try_create: 0 with the lock ours (mine = its inode), 1 when the name exists.
try_create() {
  temp=$dir/.ollama.lock.$pid.$RANDOM$RANDOM$RANDOM
  ( set -C; printf '%s\n' "$pid" > "$temp" ) 2>/dev/null || unsafe "could not write a lock in $dir"
  chmod 600 "$temp"
  local st
  st=$(stat_of "$temp")
  set -- $st
  local want=$3 got=
  # Anything but nothing at the lock name goes to read_lock, which refuses it.
  if [ -e "$lock" ] || [ -L "$lock" ]; then
    rm -f -- "$temp"; temp=
    return 1
  fi
  # `-n`: a symlink to a folder at the lock name is not followed. `ln` would
  # still put the link inside a real folder that appeared since the check, so
  # the lock is ours only when the name itself is now our file.
  # `mine` is set before the link appears, so a signal right after `ln` still
  # releases it. cleanup removes the lock only when it is this inode, which no
  # other run can hold while our temp file exists.
  mine=$want
  if ln -n -- "$temp" "$lock" 2>/dev/null; then
    if [ ! -L "$lock" ] && [ -f "$lock" ] && st=$(stat_of "$lock" 2>/dev/null); then
      set -- $st
      got=$3
    fi
    if [ "$got" = "$want" ]; then
      rm -f -- "$temp"; temp=
      return 0
    fi
    local stray=$lock/${temp##*/}
    if [ -d "$lock" ] && [ ! -L "$lock" ] && [ -f "$stray" ] && [ ! -L "$stray" ]; then
      st=$(stat_of "$stray" 2>/dev/null) && set -- $st && [ "$3" = "$want" ] && rm -f -- "$stray"
    fi
  fi
  mine=
  rm -f -- "$temp"; temp=
  return 1
}

# lock_gone: the lock name holds nothing now (a racing run released it).
lock_gone() { [ ! -e "$lock" ] && [ ! -L "$lock" ]; }

# read_lock: sets held_pid and held_ino, 1 when the lock is gone, exits on an unsafe one.
# A lock removed or replaced by a racing run while it is being read is gone
# (the caller tries again), never an unreadable or invalid lock; only a lock
# still in place that cannot be read or is unsafe stops the run.
read_lock() {
  if [ -L "$lock" ]; then unsafe "lock $lock is a symlink; remove it by hand"; fi
  [ -e "$lock" ] || return 1
  if [ ! -f "$lock" ]; then
    lock_gone && return 1
    unsafe "lock $lock is not a regular file; remove it by hand"
  fi
  local st
  if ! st=$(stat_of "$lock" 2>/dev/null); then
    lock_gone && return 1
    unsafe "lock $lock cannot be read"
  fi
  check_stat "$st" 600 "lock $lock"
  held_ino=$ino
  local content
  if ! content=$(head -c 64 -- "$lock" 2>/dev/null && printf x); then
    lock_gone && return 1
    unsafe "lock $lock cannot be read"
  fi
  content=${content%x}
  # The content is the lock's only when the name still holds the inode that
  # was checked; otherwise it was released or replaced mid-read.
  st=$(stat_of "$lock" 2>/dev/null) || return 1
  set -- $st
  [ "$3" = "$held_ino" ] || return 1
  case "$content" in
    [1-9]*) ;;
    *) unsafe "lock $lock does not hold a valid PID; remove it by hand once no run uses the lane" ;;
  esac
  held_pid=${content%?}
  case "$held_pid" in
    *[!0-9]*) unsafe "lock $lock does not hold a valid PID; remove it by hand once no run uses the lane" ;;
  esac
  if [ "$content" != "$held_pid"$'\n' ] || [ ${#held_pid} -gt 10 ] || [ "$held_pid" -gt 2147483647 ]; then
    unsafe "lock $lock does not hold a valid PID; remove it by hand once no run uses the lane"
  fi
}

# pid_alive <pid>: the process exists, ours or another account's.
pid_alive() { kill -0 "$1" 2>/dev/null || ps -p "$1" >/dev/null 2>&1; }

# break_stale: move the stale lock aside and remove it if it is the file read.
break_stale() {
  local aside=$dir/.ollama.lock.stale.$pid.$RANDOM$RANDOM$RANDOM st
  mv -- "$lock" "$aside" 2>/dev/null || return 0
  st=$(stat_of "$aside")
  set -- $st
  if [ "$3" = "$held_ino" ]; then
    rm -f -- "$aside"
    return 0
  fi
  # Another run took the lane between the read and the move: put its lock back.
  ln -- "$aside" "$lock" 2>/dev/null || :
  rm -f -- "$aside"
  return 1
}

# take_lane: 0 when the lock is ours, 1 when a live run holds it.
take_lane() {
  local attempt
  for attempt in 1 2 3; do
    try_create && return 0
    read_lock || continue
    if [ "$held_pid" = "$pid" ] || pid_alive "$held_pid"; then
      return 1
    fi
    break_stale || return 1
  done
  return 1
}

deadline=$((SECONDS + wait_for))
until take_lane; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    say "Exclusive Ollama lane is held by another run (pid ${held_pid:-unknown}, lock $lock)"
    exit 75
  fi
  sleep 1
done

# Run the command as a child, so this script (the PID in the lock) outlives it
# and the EXIT trap releases the lane.
status=0
"$@" || status=$?
exit "$status"
