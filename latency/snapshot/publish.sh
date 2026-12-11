#!/usr/bin/env bash
# Takes the hourly latency snapshot and commits it to the data branch, which
# holds only data/: main takes reviewed changes only. When the branch's
# latest.json read k6 in the same UTC hour, under 40 minutes ago, it commits
# nothing. Run from a clone whose
# origin it may push to, with K6_READ_TOKEN set: without it nothing is read
# and nothing is published.
#
#   latency/snapshot/publish.sh [snapshot.mjs arguments, e.g. --now TIME]
#
# SNAPSHOT_BRANCH names the branch (default: data); it is created on the
# first run.
set -euo pipefail

branch=${SNAPSHOT_BRANCH:-data}
root=$(git rev-parse --show-toplevel)
work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/latency-data.XXXXXX")
cleanup() { git -C "$root" worktree remove --force "$work" >/dev/null 2>&1 || rm -rf "${work:?}"; }
trap cleanup EXIT

if git -C "$root" fetch --quiet origin "+refs/heads/$branch:refs/remotes/origin/$branch" 2>/dev/null; then
  git -C "$root" worktree add --quiet --force -B "$branch" "$work" "origin/$branch"
else
  rmdir "$work"
  git -C "$root" worktree add --quiet --orphan -b "$branch" "$work"
fi

node "$root/latency/snapshot/snapshot.mjs" --out "$work/data/latency" "$@"

git -C "$work" add data/latency
if git -C "$work" diff --cached --quiet; then
  echo "publish: nothing changed"
  exit 0
fi
stamp=$(sed -n 's/^ "generated": "\(.*\)",$/\1/p' "$work/data/latency/latest.json")
git -C "$work" -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  commit --quiet -m "latency snapshot $stamp"
git -C "$work" push --quiet origin "HEAD:refs/heads/$branch"
echo "publish: committed the snapshot of $stamp to $branch"
