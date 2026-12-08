#!/usr/bin/env bash
# Tags the checked-out commit latency-v<VERSION>, VERSION as latency/check.js
# states it, unless that tag already exists. The checks and the page name the
# tag; a changed script or table gets a new VERSION, so a new tag.
set -euo pipefail

root=$(git rev-parse --show-toplevel)
version=$(sed -n "s/^const VERSION = '\([0-9][0-9.]*\)'\$/\1/p" "$root/latency/check.js")
[ -n "$version" ] || { echo "tag: no VERSION line in latency/check.js" >&2; exit 1; }
tag="latency-v$version"

if git -C "$root" ls-remote --exit-code --tags origin "refs/tags/$tag" >/dev/null; then
  echo "tag: $tag exists"
  exit 0
fi
git -C "$root" tag "$tag" HEAD
git -C "$root" push --quiet origin "refs/tags/$tag"
echo "tag: pushed $tag"
