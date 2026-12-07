#!/usr/bin/env bash
# pi-refresh.sh — NC Traffic: scrape DriveNC stream tokens on this Raspberry Pi,
# merge them into docs/cameras.json, then push. Keep this file in the repo root
# (next to scrape-tokens.js). Run by hand or from cron.
#
# Usage:  ./pi-refresh.sh main   (default) I-40, I-440, I-540, I-85 only - the quick one
#         ./pi-refresh.sh rest   every other interstate / US / NC route
#         ./pi-refresh.sh all    main roads first, then the rest
# The old GitHub workflow ran one 50-camera page per runner so no IP did too many in a
# row. The Pi is ONE IP, so pages run one after another with a short pause between them.
# Roads you don't run keep their previous token. Edit the road list in list-shards.js
# (MAIN_ROADS). Tune with env vars:  PAGE_PAUSE=30 (seconds)  SHARD_TIMEOUT=2400
set -u
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$REPO_DIR" || exit 1
log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }

PAGE_PAUSE="${PAGE_PAUSE:-30}"
MODE="${1:-${MODE:-main}}"; export MODE
SHARD_TIMEOUT="${SHARD_TIMEOUT:-2400}"

# One run at a time (a slow run must not overlap the next scheduled one).
exec 9>"/tmp/refresh-$(basename "$REPO_DIR").lock"
flock -n 9 || { log "previous run still going - skipping"; exit 0; }

BRANCH="$(git rev-parse --abbrev-ref HEAD)"
git checkout -- docs/cameras.json tokens.json 2>/dev/null || true # drop leftovers from an earlier failed run
git pull --rebase --autostash --quiet origin "$BRANCH" || { log "git pull failed"; exit 1; }

# Puppeteer can't download its own Chrome for a Pi (ARM) - use the Pi's Chromium.
CHROME="$(command -v chromium || command -v chromium-browser || true)"
[ -n "$CHROME" ] || { log "Chromium not found. Run: sudo apt install -y chromium"; exit 1; }
export PUPPETEER_EXECUTABLE_PATH="$CHROME" PUPPETEER_SKIP_DOWNLOAD=true
[ -d node_modules/puppeteer ] || npm install puppeteer --no-audit --no-fund || { log "npm install failed"; exit 1; }

SHARDS="$(node list-shards.js)" || { log "list-shards failed"; exit 1; }
[ -n "$SHARDS" ] || { log "no roads to scrape for mode '$MODE'"; exit 1; }
log "mode=$MODE, pages to scrape: $(printf '%s\n' "$SHARDS" | wc -l)"

rm -rf parts && mkdir -p parts
n=0; ok=0; fail=0
while IFS=$'\t' read -r ROADWAY START; do
  [ -n "$ROADWAY" ] || continue
  n=$((n + 1))
  if [ "$n" -gt 1 ]; then log "pausing ${PAGE_PAUSE}s"; sleep "$PAGE_PAUSE"; fi
  log "scraping $ROADWAY @ $START"
  if ROADWAY="$ROADWAY" START="$START" OUT_FILE="parts/${ROADWAY//[^A-Za-z0-9]/_}-$START.json" \
       timeout "$SHARD_TIMEOUT" node scrape-tokens.js < /dev/null; then
    ok=$((ok + 1))
  else
    fail=$((fail + 1)); log "page failed: $ROADWAY @ $START (continuing)"
  fi
done <<< "$SHARDS"
log "pages ok=$ok failed=$fail"

[ "$ok" -gt 0 ] || { log "nothing scraped - nothing pushed"; exit 1; }

# combine/merge keep any token that wasn't refreshed this run, so partial results are safe.
{ PARTS_DIR=parts node combine-tokens.js && node merge-tokens.js; } \
  || { log "combine/merge failed - nothing pushed"; git checkout -- docs/cameras.json tokens.json 2>/dev/null; exit 1; }

git add docs/cameras.json tokens.json   # update-cameras.yml on GitHub re-applies tokens from tokens.json
if git diff --staged --quiet; then log "no token changes"; exit 0; fi
git commit -q -m "Automated Token Update [skip ci]"
if git pull --rebase --autostash --quiet origin "$BRANCH" && git push --quiet origin "$BRANCH"; then
  log "pushed fresh tokens"
else
  log "push failed"; exit 1
fi
