# shellcheck shell=sh
# Sourced, never run: rebuilds and exports PATH before a script runs any
# outside program.
#
# Scripts here `cd` into the repo and run dirname, swift, rm, cp, sed, sqlite3,
# osascript and the like by name. An empty PATH entry (a leading, trailing or
# doubled `:`), `.`, `bin` or `./bin` is looked up from the current folder, so a
# planted `./swift` or `./rm` there would run in place of the real one. Only
# absolute folders are kept, without a `..` component, a CR or a LF, first seen
# first and without repeats, as Swift's PiEnvironment.isSafePathEntry, the
# `.pi/runtime/pi` launcher and scripts/legal-benchmark/safe-path.mjs do.
# `/opt/foo..bar/bin` is kept: only a whole `..` component is dropped. If
# nothing is left, PATH is /usr/bin:/bin.
#
# Callers find this file from `$0` with parameter expansion, not `dirname`,
# which would itself be looked up through the unchecked PATH:
#
#   case "$0" in */*) here=${0%/*} ;; *) here=. ;; esac
#   . "${here:-/}/safe-path.sh"
#
# Only shell builtins run here, and it is plain sh, so it works under bash,
# sh, dash and zsh, with or without `set -euo pipefail`.

safe_path_nl='
'
safe_path_cr=$(printf '\r')

safe_path_keep() {
  case "$1" in
    /*) ;;
    *) return 1 ;;
  esac
  case "$1" in
    *"$safe_path_nl"* | *"$safe_path_cr"* | */../* | */..) return 1 ;;
  esac
  return 0
}

# Split by hand: no IFS field splitting, so no globbing and no lost or extra
# empty fields from a leading, trailing or doubled `:`. A split entry can never
# hold a `:`.
safe_path_out=
safe_path_rest=${PATH-}:
while [ -n "$safe_path_rest" ]; do
  safe_path_entry=${safe_path_rest%%:*}
  safe_path_rest=${safe_path_rest#*:}
  if safe_path_keep "$safe_path_entry"; then
    case ":$safe_path_out:" in
      *":$safe_path_entry:"*) ;;
      *) safe_path_out=${safe_path_out:+$safe_path_out:}$safe_path_entry ;;
    esac
  fi
done

PATH=${safe_path_out:-/usr/bin:/bin}
export PATH
hash -r 2>/dev/null || :
unset safe_path_nl safe_path_cr safe_path_out safe_path_rest safe_path_entry
unset -f safe_path_keep
