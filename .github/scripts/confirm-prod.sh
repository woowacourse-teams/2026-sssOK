#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]] || exit 1
matches=0
for attempt in {1..65}; do
  query="run=$GITHUB_RUN_ID&attempt=$GITHUB_RUN_ATTEMPT&probe=$attempt"
  fetch() {
    curl -fsS --max-time 4 -H 'Cache-Control: no-cache' "https://api.ssssok.com/$1?$query"
  }
  if fetch health | jq -e '.status == "UP"' >/dev/null &&
     fetch version | jq -e --arg sha "$GITHUB_SHA" '.gitSha == $sha' >/dev/null; then
    matches=$((matches + 1))
    if (( matches == 3 )); then
      echo "Confirmed production revision $GITHUB_SHA"
      exit 0
    fi
  else
    matches=0
  fi
  sleep 5
done
echo "::error::Production revision or health check failed"
exit 1
