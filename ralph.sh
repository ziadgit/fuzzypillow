#!/usr/bin/env bash
# Bounded Ralph runner for the fuzzypillow project. Default is build phase.
# Explicit spec phase:
# PROMPT_FILE=PROMPT.spec.md FIX_PLAN=specs/PLAN.md DONE_FILE=SPEC_READY ./ralph.sh
# Build phase after specs are approved:
# PROMPT_FILE=PROMPT.md FIX_PLAN=fix_plan.md DONE_FILE=RALPH_DONE ./ralph.sh
# Run several stories per launch — still one story per iteration, with a y/N
# confirmation between iterations on the terminal:
# MAX_ITERATIONS=5 PROMPT_FILE=PROMPT.md FIX_PLAN=fix_plan.md DONE_FILE=RALPH_DONE ./ralph.sh
# The builder may delegate that between-iteration checkpoint for a time-boxed
# batch; the iteration bounds and every safety stop stay in force:
# RALPH_CONFIRM=auto MAX_ITERATIONS=5 PROMPT_FILE=PROMPT.md FIX_PLAN=fix_plan.md DONE_FILE=RALPH_DONE ./ralph.sh
# An iteration that completes no story (the backlog checklist does not change)
# stops the loop instead of repeating a blocked iteration.
# The build loop makes one local commit per verified story. No push, deployment,
# publication, or submission is performed.
# OpenCode tool approvals remain interactive; this runner never uses --auto.

set -Eeuo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

PROMPT_FILE="${PROMPT_FILE:-PROMPT.md}"
FIX_PLAN="${FIX_PLAN:-fix_plan.md}"
DONE_FILE="${DONE_FILE:-RALPH_DONE}"
if [[ -n "${MAX_ITERATIONS+x}" ]]; then
  MAX_ITERATIONS="$MAX_ITERATIONS"
elif [[ "$PROMPT_FILE" == "PROMPT.spec.md" ]]; then
  MAX_ITERATIONS=0 # spec phase runs until SPEC_READY; asks before each subsequent run
else
  MAX_ITERATIONS=1 # build phase stays one story per explicit invocation
fi
SLEEP_BETWEEN="${SLEEP_BETWEEN:-2}"
LOG_DIR="${LOG_DIR:-logs/ralph}"
MODEL="${RALPH_MODEL:-standardcompute/standardcompute}"
# ask (default): a human confirms each further iteration on /dev/tty.
# auto: the builder has explicitly delegated the between-iteration checkpoint,
# so iterations continue unattended up to MAX_ITERATIONS. The bounds that
# matter are unchanged — MAX_ITERATIONS is still a hard cap, a no-progress
# iteration still stops the run, a builder-gated story is still skipped rather
# than guessed, and nothing is ever pushed, deployed, or submitted.
RALPH_CONFIRM="${RALPH_CONFIRM:-ask}"

if ! [[ "$MAX_ITERATIONS" =~ ^[0-9]+$ ]]; then
  echo "MAX_ITERATIONS must be a non-negative integer (0 = continue until phase sentinel)." >&2
  exit 2
fi
if [[ "$RALPH_CONFIRM" != "ask" && "$RALPH_CONFIRM" != "auto" ]]; then
  echo "RALPH_CONFIRM must be 'ask' or 'auto'." >&2
  exit 2
fi
if ! [[ "$SLEEP_BETWEEN" =~ ^[0-9]+$ ]]; then
  echo "SLEEP_BETWEEN must be a non-negative integer." >&2
  exit 2
fi

[[ -f "$PROMPT_FILE" ]] || { echo "$PROMPT_FILE not found in $ROOT" >&2; exit 2; }
[[ -f "$FIX_PLAN" ]] || { echo "$FIX_PLAN not found in $ROOT" >&2; exit 2; }
if [[ "$PROMPT_FILE" == "PROMPT.md" ]]; then
  [[ -f SPEC_READY ]] || {
    echo "Build phase is blocked. Run the spec phase explicitly: PROMPT_FILE=PROMPT.spec.md FIX_PLAN=specs/PLAN.md DONE_FILE=SPEC_READY ./ralph.sh" >&2
    exit 2
  }
  if grep -q 'SPECS-PENDING' "$FIX_PLAN"; then
    echo "${FIX_PLAN} still contains SPECS-PENDING; refusing to enter the build phase." >&2
    exit 2
  fi
fi
command -v opencode >/dev/null 2>&1 || { echo "opencode CLI not on PATH" >&2; exit 2; }
git -C "$ROOT" rev-parse --show-toplevel >/dev/null 2>&1 || {
  echo "No Git repository found. Run 'git init' yourself before starting Ralph. No commit is required." >&2
  exit 2
}

has_open_items() {
  grep -qE '^- \[ \] ' "$FIX_PLAN"
}

check_done() {
  [[ -f "$DONE_FILE" ]] || return 1
  if has_open_items; then
    echo "${DONE_FILE} exists while ${FIX_PLAN} still has unchecked items. Resolve this manually; Ralph will not delete the sentinel." >&2
    exit 2
  fi
  return 0
}

spec_state_hash() {
  find specs -type f -name '*.md' -print | LC_ALL=C sort |
    while IFS= read -r file; do shasum -a 256 "$file"; done |
    shasum -a 256 | awk '{print $1}'
}

completed_specs() {
  grep -cE '^- \[x\] ' specs/PLAN.md
}

mkdir -p "$LOG_DIR"
ITER=0
trap 'echo; echo "Ralph stopped at iteration $ITER"' INT TERM

echo "Ralph starting in $ROOT"
if [[ "$MAX_ITERATIONS" == 0 ]]; then
  echo "MAX_ITERATIONS=0 (until phase sentinel; explicit confirmation required between iterations)"
else
  echo "MAX_ITERATIONS=$MAX_ITERATIONS"
fi
echo "MODEL=$MODEL"
echo "PROMPT_FILE=$PROMPT_FILE"
echo "FIX_PLAN=$FIX_PLAN"
echo "DONE_FILE=$DONE_FILE"
echo "LOG_DIR=$LOG_DIR"
echo "Tool approvals remain interactive; no --auto flag is used."

if check_done; then
  echo "${DONE_FILE} found and backlog is empty. Nothing to do."
  exit 0
fi

while [[ "$MAX_ITERATIONS" == 0 ]] || (( ITER < MAX_ITERATIONS )); do
  ITER=$((ITER + 1))
  TS="$(date +%Y%m%d-%H%M%S)"
  LOG_FILE="$LOG_DIR/iter-$(printf '%03d' "$ITER")-$TS.log"
  ARGS=(run --archived --model "$MODEL")
  SPEC_HASH_BEFORE=""
  COMPLETED_BEFORE=""
  BACKLOG_HASH_BEFORE=""
  CHECKED_STORIES_BEFORE=""
  if [[ "$PROMPT_FILE" == "PROMPT.spec.md" ]]; then
    SPEC_HASH_BEFORE="$(spec_state_hash)"
    COMPLETED_BEFORE="$(completed_specs)"
  else
    BACKLOG_HASH_BEFORE="$(shasum -a 256 "$FIX_PLAN" | awk '{print $1}')"
    CHECKED_STORIES_BEFORE="$(grep -cE '^- \[x\] ' "$FIX_PLAN" || true)"
    # A story that is blocked or waiting on a dependency is not work, and
    # finding that out costs a whole model call. Ask locally first.
    if ! NEXT_STORY="$(node scripts/story-packet.mjs --next 2>/dev/null)"; then
      echo "No eligible story is waiting in $FIX_PLAN; stopping without a model call." >&2
      exit 3
    fi
    if [[ -z "$NEXT_STORY" ]]; then
      echo "No eligible story is waiting in $FIX_PLAN; stopping without a model call." >&2
      exit 3
    fi
    echo "Next story: $NEXT_STORY"
  fi

  if ! PROMPT_CONTENT="$(cat "$PROMPT_FILE")"; then
    echo "Could not read $PROMPT_FILE; stopping." >&2
    exit 2
  fi
  if [[ -z "$PROMPT_CONTENT" ]]; then
    echo "$PROMPT_FILE is empty; stopping." >&2
    exit 2
  fi

  echo "── iteration $ITER  $(date '+%H:%M:%S')  log: $LOG_FILE ──"
  set +e
  opencode "${ARGS[@]}" "$PROMPT_CONTENT" 2>&1 | tee "$LOG_FILE"
  PIPE_STATUS=("${PIPESTATUS[@]}")
  set -e
  AGENT_RC="${PIPE_STATUS[0]:-1}"
  TEE_RC="${PIPE_STATUS[1]:-1}"
  if [[ "$TEE_RC" != 0 ]]; then
    echo "tee failed with status $TEE_RC; stopping." >&2
    exit "$TEE_RC"
  fi
  if [[ "$AGENT_RC" != 0 ]]; then
    echo "OpenCode exited with status $AGENT_RC; stopping without another iteration." >&2
    exit "$AGENT_RC"
  fi

  if check_done; then
    echo "${DONE_FILE} found and backlog is empty. Stopping after $ITER iteration(s)."
    exit 0
  fi
  if [[ "$PROMPT_FILE" == "PROMPT.spec.md" ]]; then
    SPEC_HASH_AFTER="$(spec_state_hash)"
    COMPLETED_AFTER="$(completed_specs)"
    if [[ "$SPEC_HASH_BEFORE" == "$SPEC_HASH_AFTER" && "$COMPLETED_BEFORE" == "$COMPLETED_AFTER" ]]; then
      echo "No spec files changed. Stopping to avoid repeating a blocked or no-progress iteration; review the log and answer any builder decision." >&2
      exit 3
    fi
  else
    BACKLOG_HASH_AFTER="$(shasum -a 256 "$FIX_PLAN" | awk '{print $1}')"
    CHECKED_STORIES_AFTER="$(grep -cE '^- \[x\] ' "$FIX_PLAN" || true)"
    if [[ "$BACKLOG_HASH_BEFORE" == "$BACKLOG_HASH_AFTER" && "$CHECKED_STORIES_BEFORE" == "$CHECKED_STORIES_AFTER" ]]; then
      echo "No story was completed (the backlog checklist did not change). Stopping to avoid repeating a blocked or no-progress iteration; read the log and answer the builder decision it recorded." >&2
      exit 3
    fi
  fi
  if [[ "$MAX_ITERATIONS" == 0 ]] || (( ITER < MAX_ITERATIONS )); then
    if [[ "$RALPH_CONFIRM" == "auto" ]]; then
      echo "RALPH_CONFIRM=auto: continuing to iteration $((ITER + 1)) without a terminal prompt (builder-delegated)."
    else
      if [[ ! -r /dev/tty ]]; then
        echo "Refusing another iteration without a terminal for explicit confirmation. Set RALPH_CONFIRM=auto only when the builder has delegated the between-iteration checkpoint." >&2
        exit 3
      fi
      printf "Review iteration %s and its log. Start another iteration? [y/N] " "$ITER" > /dev/tty
      IFS= read -r CONTINUE < /dev/tty || CONTINUE=""
      case "$CONTINUE" in
        y|Y|yes|YES) ;;
        *) echo "Stopping after $ITER iteration(s); no further model call made."; exit 0 ;;
      esac
    fi
    sleep "$SLEEP_BETWEEN"
  fi
done

echo "Reached MAX_ITERATIONS=$MAX_ITERATIONS. Review the diff and logs before running again."
if check_done; then
  exit 0
fi
echo "No valid ${DONE_FILE} sentinel; the Ralph run is incomplete and requires review or another iteration." >&2
exit 3
