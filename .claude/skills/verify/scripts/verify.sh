#!/bin/bash
# Drive Sandbox the way a person does, and check the live site. See ../SKILL.md.
#
#   verify.sh all [ref]        launch -> doctor -> drive every journey -> live -> cleanup
#   verify.sh launch [ref]     fresh worktree of ref (default origin/main), npm ci, build, start
#   verify.sh doctor           is the instance this run started up and answering?
#   verify.sh drive [journey…] run journeys (default: all) against that instance
#   verify.sh live             read-only checks of the live Railway site
#   verify.sh cleanup          stop what this run started and remove its worktree; evidence stays
#
# DATABASE_URL=postgres://… makes launch run the server on that Postgres (use an empty database)
# instead of a fresh SQLite file.
#
# RUN_ID picks the run (default: a UTC timestamp, reused from .verify-runs/latest when unset
# for doctor/drive/cleanup). Evidence goes to <repo>/.verify-runs/<RUN_ID>/ and is never deleted.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
# VERIFY_REPO lets a copy of these scripts (e.g. extracted from origin/main) drive the real checkout.
REPO="${VERIFY_REPO:-$(cd "$HERE/../../../.." && pwd)}"
RUNS="$REPO/.verify-runs"
LIVE_URL="${LIVE_URL:-https://sandbox-workstation-production.up.railway.app}"
cmd="${1:-all}"; shift || true

if [[ -z "${RUN_ID:-}" ]]; then
  if [[ "$cmd" == launch || "$cmd" == all || "$cmd" == live ]]; then
    RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)"
  elif [[ -f "$RUNS/latest" ]]; then RUN_ID="$(cat "$RUNS/latest")"
  else echo "No run yet: start one with verify.sh launch" >&2; exit 2; fi
fi
EVID="$RUNS/$RUN_ID"
WORK="${TMPDIR:-/tmp}/sandbox-verify-$RUN_ID"
mkdir -p "$EVID"
log() { echo "[verify $RUN_ID] $*"; }

# Only these keys come from the repository's .env, and their values are never printed.
env_keys() {
  [[ -f "$REPO/.env" ]] || return 0
  grep -E '^(OPENAI_API_KEY|NOUS_API_KEY)=' "$REPO/.env" | sed 's/^/export /'
}

launch() {
  local ref="${1:-origin/main}"
  echo "$RUN_ID" > "$RUNS/latest"
  git -C "$REPO" fetch -q --prune origin
  git -C "$REPO" worktree add -q --detach "$WORK" "$ref"
  local rev; rev="$(git -C "$WORK" rev-parse --short HEAD)"
  log "worktree $WORK at $ref ($rev)"
  ( cd "$WORK/workstation" && npm ci --no-audit --no-fund --loglevel=error >"$EVID/npm-ci.log" 2>&1 \
      && npm run build >"$EVID/build.log" 2>&1 \
      && npx playwright install chromium >"$EVID/browser-install.log" 2>&1 ) \
    || { log "install, build or browser install failed; see $EVID"; return 1; }
  local port; port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')"
  (
    cd "$WORK/workstation"
    eval "$(env_keys)"
    export HOST=127.0.0.1 PORT="$port" NODE_ENV=production
    # Postgres when DATABASE_URL is given, otherwise a fresh SQLite file in the run's worktree.
    if [[ -n "${DATABASE_URL:-}" ]]; then export DATABASE_URL; else export WORKSTATION_DB="$WORK/verify.db"; fi
    unset SIGN_IN
    nohup node --disable-warning=ExperimentalWarning server/index.ts >"$EVID/server.log" 2>&1 &
    echo $! > "$EVID/server.pid"
  )
  cat > "$EVID/run.env" <<EOF
RUN_ID=$RUN_ID
WORK=$WORK
PORT=$port
PID=$(cat "$EVID/server.pid")
REF=$ref
REV=$rev
DATABASE=$([[ -n "${DATABASE_URL:-}" ]] && echo postgres || echo sqlite)
BASE=http://127.0.0.1:$port
EOF
  for _ in $(seq 1 60); do
    if curl -sf "http://127.0.0.1:$port/healthz" >/dev/null; then log "ready at http://127.0.0.1:$port"; return 0; fi
    sleep 1
  done
  log "server did not answer /healthz in 60s; see $EVID/server.log"; return 1
}

doctor() {
  # shellcheck disable=SC1091
  source "$EVID/run.env"
  kill -0 "$PID" 2>/dev/null || { log "doctor: server pid $PID is not running"; return 1; }
  local owner; owner="$(lsof -t -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | head -1 || true)"
  [[ "$owner" == "$PID" ]] || { log "doctor: port $PORT is held by '${owner:-nobody}', not this run's $PID"; return 1; }
  local health; health="$(curl -sf "$BASE/healthz")" || { log "doctor: /healthz did not answer"; return 1; }
  echo "$health" | grep -q '"ok":true' || { log "doctor: /healthz says $health"; return 1; }
  local agent="not connected (no OPENAI_API_KEY in .env)"
  grep -q '^OPENAI_API_KEY=.' "$REPO/.env" 2>/dev/null && agent="OpenAI key present"
  log "doctor: ok — pid $PID owns $PORT, $REF at $REV, database: ${DATABASE:-sqlite}, agents: $agent"
}

drive() {
  # shellcheck disable=SC1091
  source "$EVID/run.env"
  node "$HERE/drive.mjs" --base "$BASE" --out "$EVID" --work "$WORK/workstation" "$@"
}

live() {
  node "$HERE/live.mjs" --url "$LIVE_URL" --out "$EVID"
}

cleanup() {
  if [[ -f "$EVID/run.env" ]]; then
    # shellcheck disable=SC1091
    source "$EVID/run.env"
    # Stop only the server this run started.
    if kill -0 "$PID" 2>/dev/null; then kill "$PID"; sleep 1; kill -0 "$PID" 2>/dev/null && kill -9 "$PID" || true; fi
    if [[ -d "$WORK" ]]; then git -C "$REPO" worktree remove --force "$WORK"; fi
    git -C "$REPO" worktree prune
  fi
  log "cleaned up; evidence kept in $EVID"
}

case "$cmd" in
  launch) launch "$@" ;;
  doctor) doctor ;;
  drive) drive "$@" ;;
  live) live ;;
  cleanup) cleanup ;;
  all)
    status=0
    trap cleanup EXIT
    launch "${1:-origin/main}" && doctor && { drive || status=1; } || status=1
    live || status=1
    log "done (exit $status); evidence in $EVID"
    exit $status ;;
  *) sed -n '2,13p' "$0"; exit 2 ;;
esac
