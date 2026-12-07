# shellcheck shell=sh
# Sourced, never run, after safe-path.sh: sets `umask 077`, picks the
# click-through harness folder and refuses one another user could have
# planted or can write to.
#
# The worker runs whatever lands in `$PIDRV_DIR/in.sh` with Terminal's
# Accessibility grant. A fixed, shared folder such as /tmp/pidrv can be created
# first by anyone on the Mac, as a symlink or with group/other write, and then
# whatever they drop in it runs with that grant. So the folder is per user,
# `${PIDRV_DIR:-${TMPDIR:-/tmp}/pidrv-<uid>}`, and is used only when it is an
# absolute path without a `.` or `..` component to a real folder (not a
# symlink), owned by this user, with mode 700 exactly (no setuid, setgid or
# sticky bit either). Trailing slashes are dropped first, because `[ -L ]`
# follows a symlink named as `link/` and would not see it.
#
#   . "$script_dir/pidrv-dir.sh" || exit 1
#   pidrv_file_ok "$PIDRV_DIR/in.sh" || ...   # a regular file of ours, not a symlink
#
# Plain sh, so it works under bash, sh and zsh, with or without `set -eu`.

umask 077

# pidrv_strip <path>: sets pidrv_stripped to <path> without trailing slashes
# (`/`, `//`... become `/`). No command substitution, so nothing else changes.
pidrv_strip() {
  pidrv_stripped=$1
  while :; do
    case "$pidrv_stripped" in
      / | *[!/]) break ;;
      */) pidrv_stripped=${pidrv_stripped%/} ;;
      *) break ;;
    esac
  done
  [ -n "$pidrv_stripped" ] || pidrv_stripped=/
}

if [ -n "${PIDRV_DIR-}" ]; then
  pidrv_strip "$PIDRV_DIR"
  PIDRV_DIR=$pidrv_stripped
  unset pidrv_stripped
else
  pidrv_base=${TMPDIR-}
  case "$pidrv_base" in /*) ;; *) pidrv_base=/tmp ;; esac
  while :; do
    case "$pidrv_base" in /?*/) pidrv_base=${pidrv_base%/} ;; *) break ;; esac
  done
  [ "$pidrv_base" = / ] && pidrv_base=
  PIDRV_DIR="$pidrv_base/pidrv-$(id -u)"
  unset pidrv_base
fi
export PIDRV_DIR

# pidrv_mode <path>: mode in octal with the setuid, setgid and sticky bits,
# e.g. 700, 1700 or 2700 (BSD `%Mp%Lp` prints 0700, GNU `%a` prints 700; a
# leading 0 is dropped so both read the same). BSD `%Lp` alone hides them.
pidrv_mode() {
  pidrv_mm=$(stat -f '%Mp%Lp' "$1" 2>/dev/null) || pidrv_mm=$(stat -c '%a' "$1" 2>/dev/null) || { unset pidrv_mm; return 1; }
  printf '%s\n' "${pidrv_mm#0}"
  unset pidrv_mm
}

# pidrv_dir_ok <dir>: 0 only for an absolute, real, owner-only folder of ours.
pidrv_dir_ok() {
  case "$1" in
    /*) ;;
    *) echo "pidrv: refusing $1: not an absolute path" >&2; return 1 ;;
  esac
  pidrv_strip "$1"
  set -- "$pidrv_stripped"
  unset pidrv_stripped
  if [ "$1" = / ]; then echo "pidrv: refusing /: not a folder of its own" >&2; return 1; fi
  case "$1" in
    */../* | */.. | */./* | */.) echo "pidrv: refusing $1: it has a . or .. component" >&2; return 1 ;;
  esac
  if [ -L "$1" ]; then echo "pidrv: refusing $1: it is a symlink" >&2; return 1; fi
  if [ ! -d "$1" ]; then echo "pidrv: refusing $1: not a folder (create it with: mkdir -m 700 \"$1\")" >&2; return 1; fi
  if [ ! -O "$1" ]; then echo "pidrv: refusing $1: not owned by you" >&2; return 1; fi
  pidrv_m=$(pidrv_mode "$1") || pidrv_m=
  if [ "$pidrv_m" != 700 ]; then
    echo "pidrv: refusing $1: mode ${pidrv_m:-unknown}, need 700 (chmod 700 \"$1\")" >&2
    unset pidrv_m
    return 1
  fi
  unset pidrv_m
  return 0
}

# pidrv_file_ok <file>: 0 only for a regular file of ours that is not a symlink.
pidrv_file_ok() {
  if [ -L "$1" ]; then echo "pidrv: refusing $1: it is a symlink" >&2; return 1; fi
  if [ ! -f "$1" ]; then echo "pidrv: refusing $1: not a regular file" >&2; return 1; fi
  if [ ! -O "$1" ]; then echo "pidrv: refusing $1: not owned by you" >&2; return 1; fi
  return 0
}

# pidrv_run_job: the worker's one step. When `in.sh` is waiting, check the
# folder and `in.sh` again, then run it and leave out.txt, rc.txt and done for
# `r`. A symlinked, foreign or non-regular `in.sh` is removed unrun (rm on a
# symlink removes the link, not its target) and answered with rc 97.
pidrv_run_job() {
  [ -e "$PIDRV_DIR/in.sh" ] || [ -L "$PIDRV_DIR/in.sh" ] || return 0
  if ! pidrv_dir_ok "$PIDRV_DIR"; then
    echo "pidrv worker: refusing to run anything from $PIDRV_DIR" >&2
    return 1
  fi
  if ! pidrv_file_ok "$PIDRV_DIR/in.sh" 2>"$PIDRV_DIR/out.txt"; then
    rm -f "$PIDRV_DIR/in.sh"
    echo 97 > "$PIDRV_DIR/rc.txt"
    : > "$PIDRV_DIR/done"
    return 0
  fi
  mv -f "$PIDRV_DIR/in.sh" "$PIDRV_DIR/running.sh"
  # `if` keeps a failing job from ending a caller that runs under `set -e`.
  if bash "$PIDRV_DIR/running.sh" > "$PIDRV_DIR/out.txt" 2>&1; then pidrv_rc=0; else pidrv_rc=$?; fi
  echo "$pidrv_rc" > "$PIDRV_DIR/rc.txt"
  unset pidrv_rc
  rm -f "$PIDRV_DIR/running.sh"
  : > "$PIDRV_DIR/done"
}

pidrv_dir_ok "$PIDRV_DIR" || return 1
