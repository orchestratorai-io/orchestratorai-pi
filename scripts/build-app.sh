#!/bin/bash
set -euo pipefail

# Keep only safe PATH folders before any outside program runs (see
# scripts/safe-path.sh). The script's folder comes from $0 without `dirname`.
case "$0" in */*) script_dir=${0%/*} ;; *) script_dir=. ;; esac
script_dir=${script_dir:-/}
. "$script_dir/safe-path.sh" || exit 1

project_dir="$(CDPATH= cd -- "$script_dir/.." && pwd)"
cd "$project_dir"

swift build -c release
bin_dir="$(swift build -c release --show-bin-path)"
app_dir="$project_dir/dist/Pi.app"

rm -rf "$app_dir"
mkdir -p "$app_dir/Contents/MacOS" "$app_dir/Contents/Resources"
cp "$bin_dir/Pi" "$app_dir/Contents/MacOS/Pi"
cp "$project_dir/Resources/Info.plist" "$app_dir/Contents/Info.plist"

echo "Built $app_dir"
echo "Open with: open $app_dir"

