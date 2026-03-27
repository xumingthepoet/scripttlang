#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="${SCRIPT_DIR}"
cd "${REPO_ROOT}"

PROMPT_FILE="${REPO_ROOT}/docs/prompts/coding_prompt.md"
MAX_ROUNDS="${1:-1000}"
CLAUDE_LOOP_TEST_CMD="${CLAUDE_LOOP_TEST_CMD:-}"
MINIMAX_API_KEY='sk-cp-aeAJDl7VGOCjblST-3fQYvCNi7tYA2tK_2akcvDRsYaQFjgHDLswqPzf8obZkpA5yUgj_qH-NaNenRxGi4rmBcHLGVQLopRm5bTUglttroEi_IIqyHQ19_Q'
MINIMAX_REMAINS_URL="https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains"
MINIMAX_MODEL_NAME="MiniMax-M*"
MINIMAX_RETRY_SLEEP_SECONDS=300

child_pid=""
interrupted=0
LAST_OUTPUT_FILE=""

usage() {
  cat <<'EOF'
Usage:
  ./coding-task-loop.sh [rounds>=1]

Behavior:
  - Read docs/prompts/coding_prompt.md each round and send it as the only prompt.
  - Run 1000 rounds by default.
  - Before each real LLM call, check MiniMax-M* quota pace and wait if usage is ahead of time progress.
  - If a round fails, log the error and continue directly to the next round.
EOF
}

if [[ "${MAX_ROUNDS}" == "-h" ]] || [[ "${MAX_ROUNDS}" == "--help" ]]; then
  usage
  exit 0
fi

if ! [[ "${MAX_ROUNDS}" =~ ^[0-9]+$ ]] || [[ "${MAX_ROUNDS}" -lt 1 ]]; then
  echo "Usage: $0 [rounds>=1]" >&2
  exit 1
fi

if [[ ! -f "${PROMPT_FILE}" ]]; then
  echo "error: prompt file not found: ${PROMPT_FILE}" >&2
  exit 1
fi

if [[ -z "${CLAUDE_LOOP_TEST_CMD}" ]] && ! command -v claude >/dev/null 2>&1; then
  echo "claude CLI is required for ./coding-task-loop.sh" >&2
  exit 1
fi

if [[ -z "${CLAUDE_LOOP_TEST_CMD}" ]]; then
  for required_cmd in curl jq python3; do
    if ! command -v "${required_cmd}" >/dev/null 2>&1; then
      echo "${required_cmd} is required for ./coding-task-loop.sh" >&2
      exit 1
    fi
  done
fi

command_exists() {
  command -v "$1" >/dev/null 2>&1
}

cleanup_last_output_file() {
  if [[ -n "${LAST_OUTPUT_FILE:-}" ]] && [[ -f "${LAST_OUTPUT_FILE}" ]]; then
    rm -f "${LAST_OUTPUT_FILE}"
  fi
  LAST_OUTPUT_FILE=""
}

terminate_child() {
  local pid="${child_pid:-}"
  if [[ -z "${pid}" ]]; then
    return
  fi

  if kill -0 "${pid}" 2>/dev/null; then
    if command_exists pkill; then
      pkill -TERM -P "${pid}" 2>/dev/null || true
    fi
    kill -TERM "${pid}" 2>/dev/null || true
  fi

  child_pid=""
}

on_interrupt() {
  interrupted=1
  echo
  echo "Interrupted, stopping current child process..."
  terminate_child
}

cleanup() {
  terminate_child
  cleanup_last_output_file
}

trap on_interrupt INT TERM
trap cleanup EXIT

run_foreground_command() {
  if command_exists setsid; then
    setsid "$@" &
  else
    "$@" &
  fi
  child_pid=$!

  set +e
  wait "${child_pid}"
  local status=$?
  set -e

  child_pid=""
  return "${status}"
}

run_and_capture() {
  local output_file
  cleanup_last_output_file
  output_file="$(mktemp)"
  LAST_OUTPUT_FILE="${output_file}"

  if command_exists setsid; then
    setsid "$@" > "${output_file}" 2>&1 &
  else
    "$@" > "${output_file}" 2>&1 &
  fi
  child_pid=$!

  set +e
  wait "${child_pid}"
  local status=$?
  set -e

  child_pid=""
  LAST_STATUS="${status}"
}

sleep_with_interrupt() {
  local seconds="$1"
  run_foreground_command sleep "${seconds}"
}

format_duration() {
  local total_seconds="$1"
  local hours=$((total_seconds / 3600))
  local minutes=$(((total_seconds % 3600) / 60))
  local seconds=$((total_seconds % 60))

  printf '%dh %dm %ds' "${hours}" "${minutes}" "${seconds}"
}

wait_for_minimax_quota_window() {
  local quota_fields=""
  local quota_total=0
  local quota_remaining=0
  local quota_used=0
  local window_start=0
  local window_end=0
  local window_total=0
  local window_remaining_ms=0
  local window_elapsed_ms=0
  local window_remaining_seconds=0
  local allowed_status=""
  local status_label=""

  if [[ -n "${CLAUDE_LOOP_TEST_CMD}" ]]; then
    echo "Skipping MiniMax quota check in CLAUDE_LOOP_TEST_CMD mode."
    return 0
  fi

  while true; do
    if [[ "${interrupted}" -ne 0 ]]; then
      echo "Interrupted before MiniMax quota check completed, exiting."
      exit 130
    fi

    echo "Checking ${MINIMAX_MODEL_NAME} quota pace before starting the next LLM call..."
    run_and_capture \
      curl -fsS "${MINIMAX_REMAINS_URL}" \
        -H "Authorization: Bearer ${MINIMAX_API_KEY}" \
        -H "Content-Type: application/json"

    if [[ "${LAST_STATUS}" -ne 0 ]]; then
      echo "MiniMax quota check request failed (exit ${LAST_STATUS})."
      echo "--- quota check output (last 5 lines) ---"
      tail -5 "${LAST_OUTPUT_FILE}" || true
      echo "-----------------------------------------"
      echo "Sleeping ${MINIMAX_RETRY_SLEEP_SECONDS}s before retrying quota check."
      if ! sleep_with_interrupt "${MINIMAX_RETRY_SLEEP_SECONDS}"; then
        [[ "${interrupted}" -ne 0 ]] && exit 130
      fi
      continue
    fi

    if ! quota_fields="$(
      jq -er --arg model "${MINIMAX_MODEL_NAME}" '
        .model_remains[]
        | select(.model_name == $model)
        | [
            (.current_interval_total_count | tostring),
            (.current_interval_usage_count | tostring),
            (.start_time | tostring),
            (.end_time | tostring),
            (.remains_time | tostring)
          ]
        | @tsv
      ' "${LAST_OUTPUT_FILE}"
    )"; then
      echo "MiniMax quota check response did not contain ${MINIMAX_MODEL_NAME}."
      echo "--- quota check output (last 5 lines) ---"
      tail -5 "${LAST_OUTPUT_FILE}" || true
      echo "-----------------------------------------"
      echo "Sleeping ${MINIMAX_RETRY_SLEEP_SECONDS}s before retrying quota check."
      if ! sleep_with_interrupt "${MINIMAX_RETRY_SLEEP_SECONDS}"; then
        [[ "${interrupted}" -ne 0 ]] && exit 130
      fi
      continue
    fi

    IFS=$'\t' read -r quota_total quota_remaining window_start window_end window_remaining_ms <<< "${quota_fields}"

    if [[ "${quota_total}" -le 0 ]] || [[ "${window_end}" -le "${window_start}" ]] || [[ "${window_remaining_ms}" -lt 0 ]]; then
      echo "MiniMax quota check returned invalid timing or quota values."
      echo "--- raw quota response (last 5 lines) ---"
      tail -5 "${LAST_OUTPUT_FILE}" || true
      echo "-----------------------------------------"
      echo "Sleeping ${MINIMAX_RETRY_SLEEP_SECONDS}s before retrying quota check."
      if ! sleep_with_interrupt "${MINIMAX_RETRY_SLEEP_SECONDS}"; then
        [[ "${interrupted}" -ne 0 ]] && exit 130
      fi
      continue
    fi

    quota_used=$((quota_total - quota_remaining))
    window_total=$((window_end - window_start))
    window_elapsed_ms=$((window_total - window_remaining_ms))

    if [[ "${quota_used}" -lt 0 ]]; then
      echo "MiniMax quota check returned negative used quota."
      echo "--- raw quota response (last 5 lines) ---"
      tail -5 "${LAST_OUTPUT_FILE}" || true
      echo "-----------------------------------------"
      echo "Sleeping ${MINIMAX_RETRY_SLEEP_SECONDS}s before retrying quota check."
      if ! sleep_with_interrupt "${MINIMAX_RETRY_SLEEP_SECONDS}"; then
        [[ "${interrupted}" -ne 0 ]] && exit 130
      fi
      continue
    fi

    if [[ "${window_elapsed_ms}" -lt 0 ]]; then
      window_elapsed_ms=0
    fi

    if (( quota_used * window_total > window_elapsed_ms * quota_total )); then
      allowed_status="wait"
      status_label="ahead of schedule"
    else
      allowed_status="go"
      status_label="within schedule"
    fi

    window_remaining_seconds=$((window_remaining_ms / 1000))
    echo "${MINIMAX_MODEL_NAME}: used ${quota_used}/${quota_total}, refill in $(format_duration "${window_remaining_seconds}"), status ${status_label}."

    if [[ "${allowed_status}" == "go" ]]; then
      cleanup_last_output_file
      return 0
    fi

    echo "Quota pace is too fast for the current window. Sleeping ${MINIMAX_RETRY_SLEEP_SECONDS}s before rechecking."
    if ! sleep_with_interrupt "${MINIMAX_RETRY_SLEEP_SECONDS}"; then
      [[ "${interrupted}" -ne 0 ]] && exit 130
    fi
  done
}

for ((round = 1; round <= MAX_ROUNDS; round++)); do
  local_round_start_seconds=0
  local_round_duration_seconds=0

  if [[ "${interrupted}" -ne 0 ]]; then
    echo "Interrupted before round ${round}, exiting."
    exit 130
  fi

  echo "===== Round ${round}/${MAX_ROUNDS}: ${PROMPT_FILE} ====="
  wait_for_minimax_quota_window

  if ! prompt="$(cat "${PROMPT_FILE}")"; then
    echo "Failed to read prompt file in round ${round}; continuing."
    continue
  fi

  if [[ -n "${CLAUDE_LOOP_TEST_CMD}" ]]; then
    claude_cmd=(bash -lc "${CLAUDE_LOOP_TEST_CMD}")
  else
    claude_cmd=(claude -p --dangerously-skip-permissions "${prompt}")
  fi

  local_round_start_seconds="$(date +%s)"
  run_and_capture "${claude_cmd[@]}"
  claude_status="${LAST_STATUS}"
  local_round_duration_seconds="$(( $(date +%s) - local_round_start_seconds ))"

  echo "claude exit code: ${claude_status}"
  echo "round duration: $(format_duration "${local_round_duration_seconds}")"
  echo "--- output (last 5 lines) ---"
  tail -5 "${LAST_OUTPUT_FILE}" || true
  echo "--------------------------------"
  cleanup_last_output_file

  if [[ "${interrupted}" -ne 0 ]]; then
    echo "Interrupted while claude was running, exiting."
    exit 130
  fi

  if [[ "${claude_status}" -ne 0 ]]; then
    echo "Round ${round} failed; continuing to next round."
    continue
  fi

  echo "Round ${round} finished."
done

echo "Reached max rounds (${MAX_ROUNDS})."
exit 0
