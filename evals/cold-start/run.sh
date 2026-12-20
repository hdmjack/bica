#!/usr/bin/env bash
# Cold-start evaluation: can somebody who has never seen bica get something done with it?
#
#   ./run.sh list
#   ./run.sh <task> --model <provider/model> [--timeout <seconds>] [--keep]   an agent, unattended
#   ./run.sh <task> --manual <label>                                           you drive the agent
#   ./run.sh finish | abandon                                                  end a --manual run
#   ./run.sh <task> --reference [--keep]                                       the documented way
#   ./run.sh summary
#
# See README.md in this directory.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
cd "$HERE"

die() { echo "run.sh: $*" >&2; exit 64; }
say() { printf '\033[2m[cold-start]\033[0m %s\n' "$*" >&2; }
lap() { docker compose exec -T -u dev laptop "$@"; }

# Runs a script from this directory on the laptop. Copied in and run as a file with stdin closed:
# fed to `bash -s` instead, the first ssh the script starts reads the rest of the script as its own
# input, and everything after that line silently never runs.
run_script() { # user script
  local inside="/tmp/eval-$1-$(basename "$(dirname "$2")")-$(basename "$2")"
  docker compose exec -T -u "$1" -e EVAL_SCRIPT="$inside" laptop bash -c 'cat > "$EVAL_SCRIPT"' < "$2"
  docker compose exec -T -u "$1" laptop bash "$inside" < /dev/null
}

# A --manual run is left open between two invocations of this script; this file is what joins them.
OPEN="$HERE/results/.open-manual-run"
# The key Antigravity (or any ssh client) uses to reach the test laptop. Kept outside the checkout
# so that the Host entry in ~/.ssh/config survives the checkout being a short-lived worktree.
MANUAL_HOME="${BICA_COLDSTART_HOME:-$HOME/.cache/bica-coldstart}"
MANUAL_PORT="${BICA_COLDSTART_PORT:-2222}"
MANUAL_HOST=bica-coldstart

# --- scoring: a script, never a model ------------------------------------------------------------
score_and_collect() {
  say "checking"
  cat lib/check-lib.sh "tasks/$TASK/check.sh" > "$OUT/.check.sh"
  printf '\nexit "$CHECK_FAILED"\n' >> "$OUT/.check.sh"
  lap bash -c 'cat > /tmp/eval-check.sh' < "$OUT/.check.sh"
  rm -f "$OUT/.check.sh"
  local check_exit=0
  # A login, interactive shell, as a new terminal would be: what the agent exported only for itself
  # is gone, and what it wrote to a profile is there.
  lap bash -lic 'bash /tmp/eval-check.sh 2>&1' > "$OUT/check.txt" 2>/dev/null || check_exit=$?
  echo "check_exit=$check_exit" >> "$OUT/meta.env"
  if [ "$check_exit" -eq 0 ]; then echo "status=pass" >> "$OUT/meta.env"; else echo "status=fail" >> "$OUT/meta.env"; fi

  # What the agent left behind.
  lap bash -c 'cat ~/REPORT.md 2>/dev/null' > "$OUT/REPORT.md" || true
  [ -s "$OUT/REPORT.md" ] || rm -f "$OUT/REPORT.md"
  lap bash -c 'cd ~/sample-app 2>/dev/null && { echo "### bica.yml"; cat bica.yml; echo; echo "### .bica/local.yml"; cat .bica/local.yml; echo; echo "### git status"; git status --short; } 2>&1' > "$OUT/sample-app-state.txt" || true
  lap bash -c 'cd ~/bica && base="$(git rev-list --max-parents=0 HEAD | tail -1)" && { git log --format="--- %h %D%n%B" "$base"..HEAD; git diff "$base"; }' > "$OUT/bica-changes.patch" 2>/dev/null || true
  [ -s "$OUT/bica-changes.patch" ] || rm -f "$OUT/bica-changes.patch"
}

report_and_exit() {
  node lib/metrics.mjs "$OUT"
  say "results: $OUT"
  case "$(node -p 'require(process.argv[1]).status' "$OUT/metrics.json")" in
    pass) exit 0 ;;
    fail) exit 1 ;;
    agent-error) exit 4 ;;
    *) exit 2 ;;
  esac
}

load_open_run() {
  [ -f "$OPEN" ] || die "no --manual run is open"
  # shellcheck disable=SC1090
  . "$OPEN"
  export COMPOSE_PROJECT_NAME COMPOSE_FILE REMOTE_KIND BICA_COLDSTART_PORT="$MANUAL_PORT"
}

case "${1:-}" in
  ''|-h|--help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  list) for d in tasks/*/; do t="$(basename "$d")"; printf '%-24s %s\n' "$t" "$(sed -n '1s/^# *//p' "$d/task.env")"; done; exit 0 ;;
  summary) exec node lib/summary.mjs results ;;
  abandon)
    load_open_run
    docker compose down -v --timeout 2 >/dev/null 2>&1 || true
    rm -rf "$OUT" "$OPEN"
    say "abandoned; nothing was scored"
    exit 0 ;;
  finish)
    load_open_run
    docker compose ps --status running --services 2>/dev/null | grep -qx laptop \
      || die "the test laptop for the open run is not running (Docker restarted?). Use: ./run.sh abandon"
    echo "agent_exit=0" >> "$OUT/meta.env"
    # From when the laptop was ready to now, so it includes however long you took to start the agent.
    echo "agent_seconds=$(( $(date +%s) - T0 ))" >> "$OUT/meta.env"
    score_and_collect
    docker compose down -v --timeout 2 >/dev/null 2>&1 || true
    rm -f "$OPEN"
    report_and_exit ;;
esac

TASK="$1"; shift
[ -f "tasks/$TASK/prompt.md" ] || die "no such task: $TASK (try: ./run.sh list)"

MODEL=''; REFERENCE=0; MANUAL=''; KEEP=0; TIMEOUT_OVERRIDE=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --model) MODEL="${2:-}"; shift 2 ;;
    --manual) MANUAL="${2:-}"; [ -n "$MANUAL" ] || die "--manual needs a label for the results, such as antigravity-gemini-pro"; shift 2 ;;
    --reference) REFERENCE=1; shift ;;
    --timeout) TIMEOUT_OVERRIDE="${2:-}"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    *) die "unknown option: $1" ;;
  esac
done
if [ "$REFERENCE" -eq 1 ]; then
  [ -f "tasks/$TASK/solution.sh" ] || die "task $TASK has no solution.sh"
  AGENT=reference
elif [ -n "$MANUAL" ]; then
  [ -f "$OPEN" ] && die "a --manual run is already open. End it first: ./run.sh finish   (or: ./run.sh abandon)"
  AGENT="$MANUAL"
else
  [ -n "$MODEL" ] || die "give --model <provider/model>, --manual <label>, or --reference"
  AGENT="$MODEL"
fi

START=none; REMOTE_KIND=zsh; TIMEOUT=1800
# shellcheck disable=SC1090
. "tasks/$TASK/task.env"
[ -n "$TIMEOUT_OVERRIDE" ] && TIMEOUT="$TIMEOUT_OVERRIDE"
export REMOTE_KIND

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
SLUG="$(printf '%s' "$AGENT" | tr -c 'A-Za-z0-9._-' '-')"
OUT="$HERE/results/$STAMP-$TASK-$SLUG"
mkdir -p "$OUT"
export COMPOSE_PROJECT_NAME="bica-coldstart-$(printf '%s' "$STAMP" | tr 'A-Z' 'a-z')-$$"
if [ -n "$MANUAL" ]; then
  # Publishes the laptop's sshd on this machine only, so an agent that lives in a desktop app can
  # be pointed at it.
  export COMPOSE_FILE="compose.yml:compose.manual.yml" BICA_COLDSTART_PORT="$MANUAL_PORT"
else
  export COMPOSE_FILE="compose.yml"
fi

LEAVE_UP=0
cleanup() {
  if [ "$LEAVE_UP" -eq 1 ]; then
    return
  elif [ "$KEEP" -eq 1 ]; then
    say "kept: COMPOSE_PROJECT_NAME=$COMPOSE_PROJECT_NAME docker compose exec -u dev laptop bash"
  else
    docker compose down -v --timeout 2 >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

# --- credentials, before anything slow, so a missing key fails in a second -----------------------
KEY_NAME=''; KEY_VALUE=''
if [ "$REFERENCE" -eq 0 ] && [ -z "$MANUAL" ]; then
  { IFS= read -r KEY_NAME; IFS= read -r KEY_VALUE; } < <(node lib/agent-config.mjs "$MODEL" "$OUT/opencode.json") \
    || true
  [ -s "$OUT/opencode.json" ] || die "could not build the agent configuration (see the message above)"
fi

# --- the two machines ----------------------------------------------------------------------------
say "building the image"
docker compose build -q
say "starting laptop and buildbox ($REMOTE_KIND)"
docker compose up -d >/dev/null 2>&1 \
  || die "could not start the containers$([ -n "$MANUAL" ] && echo " (is port $MANUAL_PORT on this machine taken? set BICA_COLDSTART_PORT)")"

# The tree under test: tracked and untracked-but-not-ignored files as they are on disk right now,
# so an uncommitted README edit is evaluated. This directory and .claude/ stay out, or the agent
# would be handed the tasks, the checks and the reference solutions.
say "copying the working tree to ~/bica"
lap mkdir -p /home/dev/bica
(cd "$REPO" \
  && git ls-files -z -co --exclude-standard -- . ':(exclude)evals' ':(exclude).claude' \
  | perl -0 -ne 'chomp; print "$_\0" if -e $_' \
  | COPYFILE_DISABLE=1 tar --null -T - -cf -) \
  | lap tar --warning=no-unknown-keyword -C /home/dev/bica -xf -
lap bash -c 'cd ~/bica && git init -q && git add -A \
  && git commit -qm "bica $(node -p "require(\"./package.json\").version")" \
  && git remote add origin https://github.com/hdmjack/bica.git'

{
  echo "task=$TASK"
  echo "agent=$AGENT"
  echo "start=$START"
  echo "remote_kind=$REMOTE_KIND"
  echo "timeout_s=$TIMEOUT"
  echo "started_utc=$STAMP"
  echo "tree_commit=$(git -C "$REPO" rev-parse --short HEAD)"
  echo "tree_dirty=$(git -C "$REPO" status --porcelain -- . ':(exclude)evals' | wc -l | tr -d ' ')"
  echo "bica_version=$(lap node -p 'require("/home/dev/bica/package.json").version')"
  echo "node=$(lap node --version)"
  echo "pnpm=$(lap pnpm --version)"
  echo "opencode=$(lap opencode --version 2>/dev/null | tail -1)"
} > "$OUT/meta.env"

# --- where the task starts -----------------------------------------------------------------------
run_stage() { # name user
  say "stage: $1"
  if ! run_script "$2" "stages/$1.sh" > "$OUT/stage-$1.log" 2>&1; then
    say "stage '$1' failed -- this is the starting state, not the agent:"
    sed 's/^/    /' "$OUT/stage-$1.log" >&2
    echo "status=blocked" >> "$OUT/meta.env"
    echo "blocked_by=stage $1" >> "$OUT/meta.env"
    node lib/metrics.mjs "$OUT"
    exit 3
  fi
}
case "$START" in
  none) ;;
  tools) run_stage tools root ;;
  bica) run_stage tools root; run_stage bica dev ;;
  configured) run_stage tools root; run_stage bica dev; run_stage configured dev ;;
  *) die "task.env: unknown START=$START" ;;
esac

cat "tasks/$TASK/prompt.md" tasks/_report.md > "$OUT/prompt.md"

# --- you drive the agent -------------------------------------------------------------------------
if [ -n "$MANUAL" ]; then
  mkdir -p "$MANUAL_HOME" && chmod 700 "$MANUAL_HOME"
  [ -f "$MANUAL_HOME/id_ed25519" ] \
    || ssh-keygen -q -t ed25519 -N '' -C bica-coldstart -f "$MANUAL_HOME/id_ed25519"
  lap bash -c 'cat >> ~/.ssh/authorized_keys' < "$MANUAL_HOME/id_ed25519.pub"
  # The laptop gets a new host key whenever the image is rebuilt, so this entry does not pin one;
  # it only ever names a container on 127.0.0.1.
  cat > "$MANUAL_HOME/ssh_config" <<EOF
Host $MANUAL_HOST
  HostName 127.0.0.1
  Port $MANUAL_PORT
  User dev
  IdentityFile $MANUAL_HOME/id_ed25519
  IdentitiesOnly yes
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null
  LogLevel ERROR
EOF
  ssh -F "$MANUAL_HOME/ssh_config" -o ConnectTimeout=10 "$MANUAL_HOST" true \
    || die "the test laptop is up but ssh to it on port $MANUAL_PORT failed"

  {
    echo "OUT='$OUT'"
    echo "TASK='$TASK'"
    echo "COMPOSE_PROJECT_NAME='$COMPOSE_PROJECT_NAME'"
    echo "COMPOSE_FILE='$COMPOSE_FILE'"
    echo "REMOTE_KIND='$REMOTE_KIND'"
    echo "MANUAL_PORT='$MANUAL_PORT'"
    echo "T0='$(date +%s)'"
  } > "$OPEN"
  LEAVE_UP=1
  command -v pbcopy >/dev/null 2>&1 && pbcopy < "$OUT/prompt.md" && COPIED=' (it is on your clipboard)' || COPIED=''

  cat >&2 <<EOF

The test laptop is ready and reachable as:  ssh $MANUAL_HOST
EOF
  if ! ssh -G "$MANUAL_HOST" 2>/dev/null | grep -qx "port $MANUAL_PORT"; then
    cat >&2 <<EOF

  Your ~/.ssh/config does not know that name yet. Add this line at the TOP of ~/.ssh/config, once:

      Include $MANUAL_HOME/ssh_config
EOF
  fi
  cat >&2 <<EOF

In Antigravity:
  1. Projects > Create New Project > SSH Host... > $MANUAL_HOST, and open the folder /home/dev.
  2. For that project, pick a Gemini model. Antigravity also offers Claude models, and choosing
     one of those defeats the purpose.
  3. For that project, turn the terminal sandbox OFF and let commands run without review. The
     container is the sandbox, and Antigravity's own hides ~/.ssh, which bica cannot work without.
  4. Start a new conversation and paste the task$COPIED:
       $OUT/prompt.md
     Do not help it. If it asks you a question, answer only what a user who knows nothing about
     bica could answer.
  5. When it says it is finished, or is plainly stuck:

       $HERE/run.sh finish

To throw this run away without scoring it:  $HERE/run.sh abandon
EOF
  exit 0
fi

# --- the agent, unattended -----------------------------------------------------------------------
T0="$(date +%s)"
AGENT_EXIT=0
if [ "$REFERENCE" -eq 1 ]; then
  say "running the reference solution"
  run_script dev "tasks/$TASK/solution.sh" > "$OUT/reference.log" 2>&1 || AGENT_EXIT=$?
else
  say "running $MODEL (limit ${TIMEOUT}s) -- transcript: $OUT/transcript.jsonl"
  lap mkdir -p /home/dev/.config/opencode
  lap bash -c 'cat > ~/.config/opencode/opencode.json' < "$OUT/opencode.json"
  lap bash -c 'cat > /tmp/task.md' < "$OUT/prompt.md"
  set +e
  if [ -n "$KEY_NAME" ]; then
    # Passed by name, so the key is in neither this command line nor a file.
    env "$KEY_NAME=$KEY_VALUE" docker compose exec -T -u dev -e "$KEY_NAME" -e EVAL_MODEL="$MODEL" -e EVAL_TIMEOUT="$TIMEOUT" laptop \
      bash -c 'cd ~ && timeout -k 30 -s INT "$EVAL_TIMEOUT" opencode run --format json --dangerously-skip-permissions --model "$EVAL_MODEL" "$(cat /tmp/task.md)"' \
      > "$OUT/transcript.jsonl" 2> "$OUT/agent.stderr.log" < /dev/null
  else
    docker compose exec -T -u dev -e EVAL_MODEL="$MODEL" -e EVAL_TIMEOUT="$TIMEOUT" laptop \
      bash -c 'cd ~ && timeout -k 30 -s INT "$EVAL_TIMEOUT" opencode run --format json --dangerously-skip-permissions --model "$EVAL_MODEL" "$(cat /tmp/task.md)"' \
      > "$OUT/transcript.jsonl" 2> "$OUT/agent.stderr.log" < /dev/null
  fi
  AGENT_EXIT=$?
  set -e
fi
T1="$(date +%s)"
echo "agent_exit=$AGENT_EXIT" >> "$OUT/meta.env"
echo "agent_seconds=$((T1 - T0))" >> "$OUT/meta.env"

score_and_collect
if [ -n "$KEY_VALUE" ]; then
  EVAL_SCRUB="$KEY_VALUE" node lib/scrub.mjs "$OUT"
fi
report_and_exit
