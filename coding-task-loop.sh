#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="${SCRIPT_DIR}"
cd "${REPO_ROOT}"

PROMPT_FILE="${REPO_ROOT}/docs/prompts/coding_prompt.md"
RESUME_PROMPT_FILE="${REPO_ROOT}/docs/prompts/resume-coding_prompt.md"
MAX_ROUNDS="${1:-1000}"
MINIMAX_API_KEY='sk-cp-aeAJDl7VGOCjblST-3fQYvCNi7tYA2tK_2akcvDRsYaQFjgHDLswqPzf8obZkpA5yUgj_qH-NaNenRxGi4rmBcHLGVQLopRm5bTUglttroEi_IIqyHQ19_Q'
MINIMAX_REMAINS_URL="https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains"
MINIMAX_MODEL_NAME="MiniMax-M*"
MINIMAX_RETRY_SLEEP_SECONDS=300
MAX_RESUME_CHAIN_SECONDS=3600

child_pid=""
interrupted=0
LAST_OUTPUT_FILE=""
CLAUDE_OUTPUT_VALID=0
CLAUDE_CONTEXT_TOKENS=""
CLAUDE_REMAINING_CONTEXT_TOKENS=""
CLAUDE_SESSION_ID=""

reset_claude_output_metadata() {
  CLAUDE_OUTPUT_VALID=0
  CLAUDE_CONTEXT_TOKENS=""
  CLAUDE_REMAINING_CONTEXT_TOKENS=""
  CLAUDE_SESSION_ID=""
}

usage() {
  cat <<'EOF'
Usage:
  ./coding-task-loop.sh [rounds>=1]

Behavior:
  - Read docs/prompts/coding_prompt.md each round and send it as the only prompt.
  - Run 1000 rounds by default.
  - Before each LLM call, check MiniMax-M* quota pace and wait if usage is ahead of time progress.
  - After a successful round, recursively resume the Claude session while total elapsed time for that round chain stays under 1 hour.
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

for required_cmd in claude curl jq python3; do
  if ! command -v "${required_cmd}" >/dev/null 2>&1; then
    echo "${required_cmd} is required for ./coding-task-loop.sh" >&2
    exit 1
  fi
done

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

print_claude_round_summary() {
  local output_file="$1"
  local metadata=""
  local cache_creation_input_tokens=0
  local cache_read_input_tokens=0
  local result_file=""
  local context_window=0
  local context_tokens=""
  local input_tokens=0
  local output_tokens=0
  local session_id=""

  reset_claude_output_metadata
  result_file="$(mktemp)"

  if metadata="$(
    jq -er '
    if (.result | type) == "string"
      and (.session_id | type) == "string"
      and (.session_id | length) > 0
      and (.usage.input_tokens | type) == "number"
      and (.usage.output_tokens | type) == "number"
      and ((.usage.cache_read_input_tokens // 0) | type) == "number"
      and ((.usage.cache_creation_input_tokens // 0) | type) == "number"
      and (.modelUsage | type) == "object"
      and (.modelUsage | length) > 0
      and ((.modelUsage | to_entries[0].value.contextWindow) | type) == "number"
    then [
      .session_id,
      (.usage.input_tokens | tostring),
      (.usage.output_tokens | tostring),
      ((.usage.cache_read_input_tokens // 0) | tostring),
      ((.usage.cache_creation_input_tokens // 0) | tostring),
      ((.modelUsage | to_entries[0].value.contextWindow) | tostring)
    ] | @tsv
    else empty
    end
  ' "${output_file}"
  )"; then
    IFS=$'\t' read -r session_id input_tokens output_tokens cache_read_input_tokens cache_creation_input_tokens context_window <<< "${metadata}"
    context_tokens=$((input_tokens + output_tokens))
    CLAUDE_OUTPUT_VALID=1
    CLAUDE_CONTEXT_TOKENS="${context_tokens}"
    CLAUDE_REMAINING_CONTEXT_TOKENS="$((context_window - context_tokens))"
    CLAUDE_SESSION_ID="${session_id}"
    jq -r '.result' "${output_file}" > "${result_file}"
    echo "--- output ---"
    cat "${result_file}" || true
    echo "input tokens: ${input_tokens}"
    echo "output tokens: ${output_tokens}"
    echo "cache read input tokens: ${cache_read_input_tokens}"
    echo "cache creation input tokens: ${cache_creation_input_tokens}"
    echo "token total (input + output): ${CLAUDE_CONTEXT_TOKENS}"
    echo "context window: ${context_window}"
    echo "remaining context tokens: ${CLAUDE_REMAINING_CONTEXT_TOKENS}"
    echo "--------------------------------"
    rm -f "${result_file}"
    return 0
  fi

  echo "--- output ---"
  cat "${output_file}" || true
  echo "input tokens: N/A"
  echo "output tokens: N/A"
  echo "cache read input tokens: N/A"
  echo "cache creation input tokens: N/A"
  echo "token total (input + output): N/A"
  echo "context window: N/A"
  echo "remaining context tokens: N/A"
  echo "--------------------------------"
  rm -f "${result_file}"
  return 1
}

run_claude_request() {
  local prompt="$1"
  local use_quota_check="$2"
  local resume_session_id="${3:-}"
  local request_start_label=""
  local request_start_seconds=0
  local request_duration_seconds=0
  local claude_status=0
  local -a claude_cmd=(claude -p --output-format json --dangerously-skip-permissions)

  if [[ "${use_quota_check}" == "1" ]]; then
    wait_for_minimax_quota_window
  fi

  if [[ -n "${resume_session_id}" ]]; then
    claude_cmd+=(-r "${resume_session_id}")
  fi
  claude_cmd+=("${prompt}")

  request_start_label="$(date '+%Y-%m-%d %H:%M:%S %Z')"
  request_start_seconds="$(date +%s)"
  echo "llm start time: ${request_start_label}"
  run_and_capture "${claude_cmd[@]}"
  claude_status="${LAST_STATUS}"
  request_duration_seconds="$(( $(date +%s) - request_start_seconds ))"

  echo "claude exit code: ${claude_status}"
  echo "round duration: $(format_duration "${request_duration_seconds}")"
  print_claude_round_summary "${LAST_OUTPUT_FILE}" || true
  cleanup_last_output_file

  if [[ "${interrupted}" -ne 0 ]]; then
    echo "Interrupted while claude was running, exiting."
    exit 130
  fi

  return "${claude_status}"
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
  resume_count=0
  round_chain_start_seconds=0

  if [[ "${interrupted}" -ne 0 ]]; then
    echo "Interrupted before round ${round}, exiting."
    exit 130
  fi

  echo "===== Round ${round}/${MAX_ROUNDS}: ${PROMPT_FILE} ====="

  if ! prompt="$(cat "${PROMPT_FILE}")"; then
    echo "Failed to read prompt file in round ${round}; continuing."
    continue
  fi

  round_chain_start_seconds="$(date +%s)"
  if ! run_claude_request "${prompt}" 1; then
    echo "resume triggered: no"
    echo "Round ${round} failed; continuing to next round."
    continue
  fi

  round_chain_elapsed_seconds="$(( $(date +%s) - round_chain_start_seconds ))"
  if [[ "${CLAUDE_OUTPUT_VALID}" -ne 1 ]] || [[ -z "${CLAUDE_SESSION_ID}" ]] || (( round_chain_elapsed_seconds >= MAX_RESUME_CHAIN_SECONDS )); then
    echo "resume triggered: no"
    echo "Round ${round} finished."
    continue
  fi

  echo "resume triggered: yes"
  resume_session_id="${CLAUDE_SESSION_ID}"

  while (( round_chain_elapsed_seconds < MAX_RESUME_CHAIN_SECONDS )); do
    resume_count=$((resume_count + 1))
    echo "===== Resume ${resume_count} after round ${round} ====="

    if [[ ! -f "${RESUME_PROMPT_FILE}" ]]; then
      echo "Resume prompt file not found: ${RESUME_PROMPT_FILE}"
      echo "Resume ${resume_count} failed; breaking resume loop and continuing to next round."
      break
    fi

    if ! resume_prompt="$(cat "${RESUME_PROMPT_FILE}")"; then
      echo "Failed to read resume prompt file for resume ${resume_count}."
      echo "Resume ${resume_count} failed; breaking resume loop and continuing to next round."
      break
    fi

    if ! run_claude_request "${resume_prompt}" 0 "${resume_session_id}"; then
      echo "Resume ${resume_count} failed; breaking resume loop and continuing to next round."
      break
    fi

    if [[ "${CLAUDE_OUTPUT_VALID}" -ne 1 ]] || [[ -z "${CLAUDE_SESSION_ID}" ]] || [[ -z "${CLAUDE_REMAINING_CONTEXT_TOKENS}" ]]; then
      echo "Resume ${resume_count} output could not be parsed; breaking resume loop and continuing to next round."
      break
    fi

    resume_session_id="${CLAUDE_SESSION_ID}"
    round_chain_elapsed_seconds="$(( $(date +%s) - round_chain_start_seconds ))"
  done

  echo "Round ${round} finished."
done

echo "Reached max rounds (${MAX_ROUNDS})."
exit 0
