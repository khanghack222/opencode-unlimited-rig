#!/usr/bin/env bash
# push-update.sh - push the rig repo and make every target box self-update.
#
#   ./deploy/push-update.sh                 push current branch, then trigger updates
#   ./deploy/push-update.sh -m "message"    commit everything first, then push, then update
#   BOXES="XUAN@192.168.1.4" ./deploy/push-update.sh
#
# The boxes run rig-selfupdate every 15 min on their own; this just makes it immediate.
# A box with a live stream stages the files and rig-guard applies them once idle (zero downtime).
set -euo pipefail
cd "$(dirname "$0")/.."

BOXES="${BOXES:-XUAN@192.168.1.4}"
MSG=""
if [ "${1:-}" = "-m" ]; then MSG="${2:-}"; fi

if [ -n "$MSG" ]; then
  git add -A
  git -c user.name="${GIT_AUTHOR_NAME:-koshino}" -c user.email="${GIT_AUTHOR_EMAIL:-koshino@localhost}" commit -m "$MSG" || echo "nothing to commit"
fi

branch="$(git rev-parse --abbrev-ref HEAD)"
echo "== push $branch"
git push origin "$branch"
head="$(git rev-parse --short HEAD)"
echo "== head $head"

for box in $BOXES; do
  echo "== $box: trigger self-update"
  ssh -o BatchMode=yes "$box" 'powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\XUAN\rig-src\windows\rig-selfupdate.ps1' 2>&1 | tail -12
  echo "== $box: state"
  ssh -o BatchMode=yes "$box" 'cmd /c type C:\Users\XUAN\.rig-deploy\state.json' 2>&1 | tail -5
  ssh -o BatchMode=yes "$box" 'cmd /c dir /b C:\Users\XUAN\.rig-deploy' 2>&1 | tail -5
done
echo "== done at $head"
