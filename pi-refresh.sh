#!/usr/bin/env bash
# pi-refresh.sh — NC Traffic: scrape DriveNC stream tokens on this Raspberry Pi,
# merge them into docs/cameras.json, then push. Keep this file in the repo root
# (next to scrape-tokens.js). Run by hand or from a Home Assistant button.
#
# Usage:  ./pi-refresh.sh main   (default) I-40, I-440, I-540, I-85 only - the quick one
#         ./pi-refresh.sh rest   every other interstate / US / NC route
#         ./pi-refresh.sh all    main roads FIRST (pushed as soon as they finish),
#                                then the rest (pushed again at the end)
# The old GitHub workflow ran one 50-camera page per runner so no IP did too many in a
# row. The Pi is ONE IP, so pages run one after another with a short pause between them.
# Roads you don't run keep their previous token. Edit the road list in list-shards.js
# (MAIN_ROADS). Tune with env vars:  PAGE_PAUSE=30 (seconds)  SHARD_TIMEOUT=2400
set -u
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$REPO_DIR" || exit 1
log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }

PAGE_PAUSE="${PAGE_PAUSE:-30}"
MODE="${1:-${MODE:-main}}"
SHARD_TIMEOUT="${SHARD_TIMEOUT:-2400}"

# One run at a time (a slow run must not overlap the next one, e.g. a double button press).
exec 9>"/tmp/refresh-$(basename "$REPO_DIR").lock"
flock -n 9 || { log "previous run still going - skipping"; exit 0; }

# git refuses to commit without an author identity. Use yours if one is set; otherwise
# set a default for THIS repo only (stored in .git/config, so it also works for any
# other user, such as Home Assistant, that runs this script).
git config user.email >/dev/null 2>&1 || git config user.email "pi-token-refresh@localhost"
git config user.name  >/dev/null 2>&1 || git config user.name  "Pi token refresh"

BRANCH="$(git rev-parse --abbrev-ref HEAD)"
git checkout -- docs/cameras.json tokens.json 2>/dev/null || true # drop leftovers from an earlier failed run
git pull --rebase --autostash --quiet origin "$BRANCH" || { log "git pull failed"; exit 1; }

# Puppeteer can't download its own Chrome for a Pi (ARM) - use the Pi's Chromium.
CHROME="$(command -v chromium || command -v chromium-browser || true)"
[ -n "$CHROME" ] || { log "Chromium not found. Run: sudo apt install -y chromium"; exit 1; }
export PUPPETEER_EXECUTABLE_PATH="$CHROME" PUPPETEER_SKIP_DOWNLOAD=true
[ -d node_modules/puppeteer ] || npm install puppeteer --no-audit --no-fund || { log "npm install failed"; exit 1; }

# Scrape one group of roads, merge, and push. "all" calls this twice (main, then rest)
# so the main roads are live on GitHub before the long part starts.
run_phase() {
  local phase="$1" shards n=0 ok=0 fail=0 ROADWAY START
  shards="$(MODE="$phase" node list-shards.js)" || { log "list-shards failed"; return 1; }
  [ -n "$shards" ] || { log "no roads to scrape for '$phase'"; return 1; }
  log "[$phase] pages to scrape: $(printf '%s\n' "$shards" | wc -l)"

  rm -rf parts && mkdir -p parts
  while IFS=$'\t' read -r ROADWAY START; do
    [ -n "$ROADWAY" ] || continue
    n=$((n + 1))
    if [ "$n" -gt 1 ]; then log "pausing ${PAGE_PAUSE}s"; sleep "$PAGE_PAUSE"; fi
    log "[$phase] scraping $ROADWAY @ $START"
    if ROADWAY="$ROADWAY" START="$START" OUT_FILE="parts/${ROADWAY//[^A-Za-z0-9]/_}-$START.json" \
         timeout "$SHARD_TIMEOUT" node scrape-tokens.js < /dev/null; then
      ok=$((ok + 1))
    else
      fail=$((fail + 1)); log "page failed: $ROADWAY @ $START (continuing)"
    fi
  done <<< "$shards"
  log "[$phase] pages ok=$ok failed=$fail"

  [ "$ok" -gt 0 ] || { log "[$phase] nothing scraped - nothing pushed"; return 1; }

  # combine/merge keep any token that wasn't refreshed this run, so partial results are safe.
  { PARTS_DIR=parts node combine-tokens.js && node merge-tokens.js; } \
    || { log "[$phase] combine/merge failed - nothing pushed"; git checkout -- docs/cameras.json tokens.json 2>/dev/null; return 1; }

  git add docs/cameras.json tokens.json   # update-cameras.yml on GitHub re-applies tokens from tokens.json
  if git diff --staged --quiet; then log "[$phase] no token changes"; return 0; fi
  git commit -q -m "Automated Token Update ($phase) [skip ci]" || { log "[$phase] git commit failed"; return 1; }
  if git pull --rebase --autostash --quiet origin "$BRANCH" && git push --quiet origin "$BRANCH"; then
    log "[$phase] pushed fresh tokens"
  else
    log "[$phase] push failed"; return 1
  fi
}

# ONLY=<road,...> (testing) replaces the road list, so it is always a single phase.
if [ -n "${ONLY:-}" ]; then PHASES="$MODE"
elif [ "$MODE" = "all" ]; then PHASES="main rest"
else PHASES="$MODE"; fi

first=1
for phase in $PHASES; do
  if [ "$first" -eq 0 ]; then log "pausing ${PAGE_PAUSE}s before the next group"; sleep "$PAGE_PAUSE"; fi
  first=0
  run_phase "$phase" || exit 1
done
log "done"
