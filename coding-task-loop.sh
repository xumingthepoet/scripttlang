#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="${SCRIPT_DIR}"
cd "${REPO_ROOT}"

PROMPT_FILE="${REPO_ROOT}/docs/prompts/coding_prompt.md"
RESUME_PROMPT_FILE="${REPO_ROOT}/docs/prompts/resume-coding_prompt.md"
CODEX_RECOVERY_PROMPT_FILE="${REPO_ROOT}/docs/prompts/codex-overflow-recovery_prompt.md"
MAX_ROUNDS="1000"
ALLOW_CODEX_INTERVENTION=0
MINIMAX_API_KEY='sk-cp-aeAJDl7VGOCjblST-3fQYvCNi7tYA2tK_2akcvDRsYaQFjgHDLswqPzf8obZkpA5yUgj_qH-NaNenRxGi4rmBcHLGVQLopRm5bTUglttroEi_IIqyHQ19_Q'
MINIMAX_REMAINS_URL="https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains"
MINIMAX_MODEL_NAME="MiniMax-M*"
MINIMAX_RETRY_SLEEP_SECONDS=300
CLAUDE_MAX_RUNTIME_SECONDS=3600
CODEX_RECOVERY_RETRY_SLEEP_SECONDS=600
CODEX_RESUME_PROMPT_TOO_LONG_MIN_SECONDS=1200

child_pid=""
watchdog_pid=""
interrupted=0
LAST_OUTPUT_FILE=""
LAST_STATUS=0
LAST_COMMAND_TIMED_OUT=0
CLAUDE_OUTPUT_VALID=0
CLAUDE_CONTEXT_TOKENS=""
CLAUDE_REMAINING_CONTEXT_TOKENS=""
CLAUDE_SESSION_ID=""
LAST_CLAUDE_RAW_OUTPUT=""
LAST_CLAUDE_WAS_RESUME_REQUEST=0
LAST_CLAUDE_WAS_PROMPT_TOO_LONG_FAILURE=0
LAST_CLAUDE_WAS_TIMEOUT_FAILURE=0
LAST_CLAUDE_REQUEST_START_LABEL=""
LAST_CLAUDE_REQUEST_DURATION_SECONDS=0

reset_claude_output_parse_metadata() {
  CLAUDE_OUTPUT_VALID=0
  CLAUDE_CONTEXT_TOKENS=""
  CLAUDE_REMAINING_CONTEXT_TOKENS=""
  CLAUDE_SESSION_ID=""
}

reset_claude_output_metadata() {
  reset_claude_output_parse_metadata
  LAST_CLAUDE_RAW_OUTPUT=""
  LAST_CLAUDE_WAS_RESUME_REQUEST=0
  LAST_CLAUDE_WAS_PROMPT_TOO_LONG_FAILURE=0
  LAST_CLAUDE_WAS_TIMEOUT_FAILURE=0
  LAST_CLAUDE_REQUEST_START_LABEL=""
  LAST_CLAUDE_REQUEST_DURATION_SECONDS=0
}

usage() {
  cat <<'EOF'
Usage:
  ./coding-task-loop.sh [rounds>=1] [--allow-codex-intervention]

Behavior:
  - Read docs/prompts/coding_prompt.md each round and send it as the only prompt.
  - Run 1000 rounds by default.
  - Before each LLM call, check MiniMax-M* quota pace and wait if usage is ahead of time progress.
  - Never start Claude in a dirty worktree; tracked and untracked changes are reset first.
  - Kill any Claude request that runs longer than 1 hour and continue without Codex recovery.
  - After a successful round, recursively resume the Claude session while remaining context is above 50000 tokens.
  - Codex recovery is disabled by default and only enabled when --allow-codex-intervention is passed.
  - If Codex recovery is enabled, a non-resume Claude call that fails with "Prompt is too long" runs Codex recovery until one task frontier step is advanced.
  - If Codex recovery is enabled, a resume call that fails with "Prompt is too long" after running for at least 20 minutes runs the same Codex recovery instead of resetting immediately.
  - Other Claude failures do not preserve local state; any dirty worktree is reset immediately before continuing.
  - If a round fails, log the error and continue directly to the next round.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --allow-codex-intervention)
      ALLOW_CODEX_INTERVENTION=1
      shift
      ;;
    *)
      if [[ "${MAX_ROUNDS}" == "1000" ]]; then
        MAX_ROUNDS="$1"
        shift
      else
        echo "Usage: $0 [rounds>=1] [--allow-codex-intervention]" >&2
        exit 1
      fi
      ;;
  esac
done

if ! [[ "${MAX_ROUNDS}" =~ ^[0-9]+$ ]] || [[ "${MAX_ROUNDS}" -lt 1 ]]; then
  echo "Usage: $0 [rounds>=1] [--allow-codex-intervention]" >&2
  exit 1
fi

if [[ ! -f "${PROMPT_FILE}" ]]; then
  echo "error: prompt file not found: ${PROMPT_FILE}" >&2
  exit 1
fi

for required_cmd in claude curl git jq python3; do
  if ! command -v "${required_cmd}" >/dev/null 2>&1; then
    echo "${required_cmd} is required for ./coding-task-loop.sh" >&2
    exit 1
  fi
done

if [[ "${ALLOW_CODEX_INTERVENTION}" -eq 1 ]] && ! command -v codex >/dev/null 2>&1; then
  echo "codex is required for ./coding-task-loop.sh when --allow-codex-intervention is enabled" >&2
  exit 1
fi

command_exists() {
  command -v "$1" >/dev/null 2>&1
}

worktree_status() {
  git status --short --untracked-files=all
}

worktree_is_clean() {
  [[ -z "$(worktree_status)" ]]
}

hard_reset_worktree() {
  echo "Resetting tracked and untracked worktree state..."
  git reset --hard HEAD >/dev/null 2>&1
  git clean -fd >/dev/null 2>&1
}

reset_worktree_if_dirty() {
  local reason="$1"
  local status_output=""

  status_output="$(worktree_status)"
  if [[ -z "${status_output}" ]]; then
    return 0
  fi

  echo "${reason}"
  echo "${status_output}"
  hard_reset_worktree
}

ensure_clean_worktree() {
  local reason="$1"
  local status_output=""

  status_output="$(worktree_status)"
  if [[ -z "${status_output}" ]]; then
    return 0
  fi

  echo "Dirty worktree detected before ${reason}; forcing a clean state."
  echo "${status_output}"
  hard_reset_worktree

  status_output="$(worktree_status)"
  if [[ -n "${status_output}" ]]; then
    echo "Failed to clean worktree before ${reason}."
    echo "${status_output}"
    return 1
  fi

  echo "Worktree cleaned before ${reason}."
  return 0
}

get_first_false_task_index() {
  jq -r 'to_entries | map(select(.value.passes == false)) | (.[0].key // -1)' feature_list.json
}

print_feature_frontier_window() {
  python3 - <<'PY'
import json
from pathlib import Path

items = json.loads(Path("feature_list.json").read_text())
first_false = next((i for i, item in enumerate(items) if not item["passes"]), None)
if first_false is None:
    print("No unfinished tasks remain.")
else:
    start = max(0, first_false - 3)
    end = min(len(items), first_false + 8)
    for i in range(start, end):
        item = items[i]
        print(f"{i}\t{item['passes']}\t{item['category']}\t{item['description']}")
PY
}

cleanup_last_output_file() {
  if [[ -n "${LAST_OUTPUT_FILE:-}" ]] && [[ -f "${LAST_OUTPUT_FILE}" ]]; then
    rm -f "${LAST_OUTPUT_FILE}"
  fi
  LAST_OUTPUT_FILE=""
}

terminate_watchdog() {
  local pid="${watchdog_pid:-}"
  if [[ -z "${pid}" ]]; then
    return
  fi

  if kill -0 "${pid}" 2>/dev/null; then
    kill -TERM "${pid}" 2>/dev/null || true
  fi

  wait "${pid}" 2>/dev/null || true
  watchdog_pid=""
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
  terminate_watchdog
  terminate_child
}

cleanup() {
  terminate_watchdog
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
  LAST_COMMAND_TIMED_OUT=0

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

run_and_capture_with_timeout() {
  local timeout_seconds="$1"
  shift

  local output_file=""
  local status=0
  local watchdog_status=0

  cleanup_last_output_file
  output_file="$(mktemp)"
  LAST_OUTPUT_FILE="${output_file}"
  LAST_COMMAND_TIMED_OUT=0

  if command_exists setsid; then
    setsid "$@" > "${output_file}" 2>&1 &
  else
    "$@" > "${output_file}" 2>&1 &
  fi
  child_pid=$!

  (
    sleep "${timeout_seconds}"
    if kill -0 "${child_pid}" 2>/dev/null; then
      printf 'Claude request timed out after %s seconds\n' "${timeout_seconds}" > "${output_file}"
      if command_exists pkill; then
        pkill -TERM -P "${child_pid}" 2>/dev/null || true
      fi
      kill -TERM "${child_pid}" 2>/dev/null || true
      sleep 5
      if kill -0 "${child_pid}" 2>/dev/null; then
        if command_exists pkill; then
          pkill -KILL -P "${child_pid}" 2>/dev/null || true
        fi
        kill -KILL "${child_pid}" 2>/dev/null || true
      fi
      exit 124
    fi
    exit 0
  ) &
  watchdog_pid=$!

  set +e
  wait "${child_pid}"
  status=$?
  set -e
  child_pid=""

  if kill -0 "${watchdog_pid}" 2>/dev/null; then
    kill -TERM "${watchdog_pid}" 2>/dev/null || true
  fi

  set +e
  wait "${watchdog_pid}"
  watchdog_status=$?
  set -e
  watchdog_pid=""

  if [[ "${watchdog_status}" -eq 124 ]]; then
    LAST_COMMAND_TIMED_OUT=1
    LAST_STATUS=124
    if [[ -s "${output_file}" ]]; then
      cat "${output_file}" > "${output_file}.tmp"
      mv "${output_file}.tmp" "${output_file}"
    fi
    return
  fi

  if [[ "${status}" -eq 124 ]] && [[ -s "${output_file}" ]] && rg -q '^Claude request timed out after [0-9]+ seconds$' "${output_file}" 2>/dev/null; then
    LAST_COMMAND_TIMED_OUT=1
    LAST_STATUS=124
    return
  fi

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

  reset_claude_output_parse_metadata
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
  ' "${output_file}" 2>/dev/null
  )"; then
    IFS=$'\t' read -r session_id input_tokens output_tokens cache_read_input_tokens cache_creation_input_tokens context_window <<< "${metadata}"
    context_tokens=$((output_tokens + cache_creation_input_tokens))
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
    echo "token total (output + cache creation input): ${CLAUDE_CONTEXT_TOKENS}"
    echo "context window: ${context_window}"
    echo "remaining context tokens: ${CLAUDE_REMAINING_CONTEXT_TOKENS}"
    echo "--------------------------------"
    rm -f "${result_file}"
    return 0
  fi

  echo "--- output ---"
  cat "${output_file}" || true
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

  reset_claude_output_metadata
  LAST_CLAUDE_WAS_RESUME_REQUEST=0
  if [[ -n "${resume_session_id}" ]]; then
    LAST_CLAUDE_WAS_RESUME_REQUEST=1
  fi

  if ! ensure_clean_worktree "Claude launch"; then
    return 1
  fi

  if [[ "${use_quota_check}" == "1" ]]; then
    wait_for_minimax_quota_window
  fi

  if [[ -n "${resume_session_id}" ]]; then
    claude_cmd+=(-r "${resume_session_id}")
  fi
  claude_cmd+=("${prompt}")

  request_start_label="$(date '+%Y-%m-%d %H:%M:%S %Z')"
  request_start_seconds="$(date +%s)"
  LAST_CLAUDE_REQUEST_START_LABEL="${request_start_label}"
  echo "llm start time: ${request_start_label}"
  run_and_capture_with_timeout "${CLAUDE_MAX_RUNTIME_SECONDS}" "${claude_cmd[@]}"
  claude_status="${LAST_STATUS}"
  request_duration_seconds="$(( $(date +%s) - request_start_seconds ))"
  LAST_CLAUDE_REQUEST_DURATION_SECONDS="${request_duration_seconds}"

  if [[ "${claude_status}" -ne 0 ]]; then
    LAST_CLAUDE_RAW_OUTPUT="$(cat "${LAST_OUTPUT_FILE}")"
    if [[ "${LAST_COMMAND_TIMED_OUT}" -eq 1 ]]; then
      LAST_CLAUDE_WAS_TIMEOUT_FAILURE=1
    elif [[ "${LAST_CLAUDE_RAW_OUTPUT}" == *"Prompt is too long"* ]]; then
      LAST_CLAUDE_WAS_PROMPT_TOO_LONG_FAILURE=1
    fi
  fi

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

should_trigger_codex_overflow_recovery() {
  local was_resume_request="$1"

  if [[ "${ALLOW_CODEX_INTERVENTION}" -ne 1 ]]; then
    return 1
  fi

  if [[ "${LAST_CLAUDE_WAS_TIMEOUT_FAILURE}" -eq 1 ]]; then
    return 1
  fi

  if [[ "${LAST_CLAUDE_WAS_PROMPT_TOO_LONG_FAILURE}" -ne 1 ]]; then
    return 1
  fi

  if [[ "${was_resume_request}" -eq 0 ]]; then
    return 0
  fi

  (( LAST_CLAUDE_REQUEST_DURATION_SECONDS >= CODEX_RESUME_PROMPT_TOO_LONG_MIN_SECONDS ))
}

run_codex_overflow_recovery() {
  local round="$1"
  local first_false_before="$2"
  local trigger_context="$3"
  local was_resume_request="$4"
  local codex_last_message_file=""
  local codex_status=0
  local combined_prompt_file=""
  local first_false_after=""
  local codex_final_message=""
  local was_resume_label="no"

  if [[ ! -f "${CODEX_RECOVERY_PROMPT_FILE}" ]]; then
    echo "Codex recovery prompt file not found: ${CODEX_RECOVERY_PROMPT_FILE}"
    return 1
  fi

  if [[ "${was_resume_request}" -eq 1 ]]; then
    was_resume_label="yes"
  fi

  while true; do
    if [[ "${interrupted}" -ne 0 ]]; then
      echo "Interrupted before Codex recovery completed, exiting."
      exit 130
    fi

    codex_last_message_file="$(mktemp)"
    combined_prompt_file="$(mktemp)"

    {
      cat "${CODEX_RECOVERY_PROMPT_FILE}"
      cat <<EOF

## INCIDENT APPENDIX

Round: ${round}
Trigger context: ${trigger_context}
Main Claude prompt: ${PROMPT_FILE}
Resume Claude prompt: ${RESUME_PROMPT_FILE}
Codex recovery prompt: ${CODEX_RECOVERY_PROMPT_FILE}
Claude start time: ${LAST_CLAUDE_REQUEST_START_LABEL}
Claude request duration: $(format_duration "${LAST_CLAUDE_REQUEST_DURATION_SECONDS}")
Was resume request: ${was_resume_label}
Prompt-too-long detected: yes
First unfinished task index before recovery: ${first_false_before}

### Claude Failure Output
\`\`\`text
${LAST_CLAUDE_RAW_OUTPUT}
\`\`\`

### git status --short --untracked-files=all
\`\`\`text
$(worktree_status)
\`\`\`

### git diff --stat
\`\`\`text
$(git diff --stat || true)
\`\`\`

### git log --oneline -20
\`\`\`text
$(git log --oneline -20 || true)
\`\`\`

### feature_list.json current frontier window
\`\`\`text
$(print_feature_frontier_window)
\`\`\`
EOF
    } > "${combined_prompt_file}"

    echo "Triggering Codex overflow recovery for ${trigger_context}..."
    run_and_capture bash -lc '
      cat "$1" | codex exec \
        -m gpt-5.4 \
        -c '\''model_reasoning_effort="xhigh"'\'' \
        --dangerously-bypass-approvals-and-sandbox \
        -C "$2" \
        -o "$3" \
        -
    ' _ "${combined_prompt_file}" "${REPO_ROOT}" "${codex_last_message_file}"
    codex_status="${LAST_STATUS}"

    echo "codex exit code: ${codex_status}"
    echo "--- codex output (last 40 lines) ---"
    tail -40 "${LAST_OUTPUT_FILE}" || true
    echo "------------------------------------"

    if [[ -f "${codex_last_message_file}" ]]; then
      codex_final_message="$(cat "${codex_last_message_file}")"
    else
      codex_final_message=""
    fi

    rm -f "${combined_prompt_file}" "${codex_last_message_file}"

    if [[ "${codex_status}" -ne 0 ]]; then
      cleanup_last_output_file
      echo "Codex recovery failed; sleeping ${CODEX_RECOVERY_RETRY_SLEEP_SECONDS}s before retry."
      if ! sleep_with_interrupt "${CODEX_RECOVERY_RETRY_SLEEP_SECONDS}"; then
        [[ "${interrupted}" -ne 0 ]] && exit 130
      fi
      continue
    fi

    if ! worktree_is_clean; then
      cleanup_last_output_file
      echo "Codex recovery exited 0 but left a dirty worktree; retrying after ${CODEX_RECOVERY_RETRY_SLEEP_SECONDS}s."
      echo "$(worktree_status)"
      if ! sleep_with_interrupt "${CODEX_RECOVERY_RETRY_SLEEP_SECONDS}"; then
        [[ "${interrupted}" -ne 0 ]] && exit 130
      fi
      continue
    fi

    first_false_after="$(get_first_false_task_index)"
    if [[ "${first_false_after}" != "-1" ]] && (( first_false_after != first_false_before + 1 )); then
      cleanup_last_output_file
      echo "Codex recovery did not advance the feature_list frontier by exactly one task."
      echo "first false before: ${first_false_before}"
      echo "first false after: ${first_false_after}"
      echo "Retrying Codex recovery after ${CODEX_RECOVERY_RETRY_SLEEP_SECONDS}s."
      if ! sleep_with_interrupt "${CODEX_RECOVERY_RETRY_SLEEP_SECONDS}"; then
        [[ "${interrupted}" -ne 0 ]] && exit 130
      fi
      continue
    fi

    cleanup_last_output_file
    echo "Codex recovery succeeded."
    echo "Latest commit: $(git log --oneline -1)"
    if [[ -n "${codex_final_message}" ]]; then
      echo "--- codex final message ---"
      printf '%s\n' "${codex_final_message}"
      echo "---------------------------"
    fi
    return 0
  done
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
  round_first_false_index=0
  resume_handed_off_to_codex=0
  resume_timed_out=0

  if [[ "${interrupted}" -ne 0 ]]; then
    echo "Interrupted before round ${round}, exiting."
    exit 130
  fi

  echo "===== Round ${round}/${MAX_ROUNDS}: ${PROMPT_FILE} ====="

  if ! prompt="$(cat "${PROMPT_FILE}")"; then
    echo "Failed to read prompt file in round ${round}; continuing."
    continue
  fi

  round_first_false_index="$(get_first_false_task_index)"
  if ! run_claude_request "${prompt}" 1; then
    if [[ "${LAST_CLAUDE_WAS_TIMEOUT_FAILURE}" -eq 1 ]]; then
      echo "resume triggered: no"
      reset_worktree_if_dirty "Round ${round} timed out; discarding leftover worktree state before the next round."
      echo "Round ${round} timed out after $(format_duration "${CLAUDE_MAX_RUNTIME_SECONDS}"); continuing to next round."
      continue
    fi

    if should_trigger_codex_overflow_recovery 0; then
      echo "resume triggered: no"
      if ! run_codex_overflow_recovery "${round}" "${round_first_false_index}" "round ${round}" 0; then
        echo "Codex overflow recovery could not start; exiting."
        exit 1
      fi
      echo "Round ${round} handed off to Codex recovery; continuing to next round."
      continue
    fi
    echo "resume triggered: no"
    reset_worktree_if_dirty "Round ${round} failed without overflow recovery; discarding leftover worktree state before the next round."
    echo "Round ${round} failed; continuing to next round."
    continue
  fi

  if [[ "${CLAUDE_OUTPUT_VALID}" -ne 1 ]] || [[ -z "${CLAUDE_SESSION_ID}" ]] || [[ -z "${CLAUDE_REMAINING_CONTEXT_TOKENS}" ]] || (( CLAUDE_REMAINING_CONTEXT_TOKENS <= 50000 )); then
    echo "resume triggered: no"
    echo "Round ${round} finished."
    continue
  fi

  echo "resume triggered: yes"
  resume_session_id="${CLAUDE_SESSION_ID}"

  while (( CLAUDE_REMAINING_CONTEXT_TOKENS > 50000 )); do
    resume_count=$((resume_count + 1))
    echo "===== Resume ${resume_count} after round ${round} ====="

    if [[ ! -f "${RESUME_PROMPT_FILE}" ]]; then
      echo "Resume prompt file not found: ${RESUME_PROMPT_FILE}"
      hard_reset_worktree
      echo "Resume ${resume_count} failed; breaking resume loop and continuing to next round."
      break
    fi

    if ! resume_prompt="$(cat "${RESUME_PROMPT_FILE}")"; then
      echo "Failed to read resume prompt file for resume ${resume_count}."
      hard_reset_worktree
      echo "Resume ${resume_count} failed; breaking resume loop and continuing to next round."
      break
    fi

    if ! run_claude_request "${resume_prompt}" 0 "${resume_session_id}"; then
      if [[ "${LAST_CLAUDE_WAS_TIMEOUT_FAILURE}" -eq 1 ]]; then
        hard_reset_worktree
        resume_timed_out=1
        echo "Resume ${resume_count} timed out after $(format_duration "${CLAUDE_MAX_RUNTIME_SECONDS}"); leaving the resume loop."
        break
      fi

      if should_trigger_codex_overflow_recovery 1; then
        if ! run_codex_overflow_recovery "${round}" "${round_first_false_index}" "resume ${resume_count} after round ${round}" 1; then
          echo "Codex overflow recovery could not start; exiting."
          exit 1
        fi
        resume_handed_off_to_codex=1
        echo "Resume ${resume_count} handed off to Codex recovery; leaving the resume loop."
        break
      fi
      hard_reset_worktree
      echo "Resume ${resume_count} failed; breaking resume loop and continuing to next round."
      break
    fi

    if [[ "${CLAUDE_OUTPUT_VALID}" -ne 1 ]] || [[ -z "${CLAUDE_SESSION_ID}" ]] || [[ -z "${CLAUDE_REMAINING_CONTEXT_TOKENS}" ]]; then
      hard_reset_worktree
      echo "Resume ${resume_count} output could not be parsed; breaking resume loop and continuing to next round."
      break
    fi

    resume_session_id="${CLAUDE_SESSION_ID}"
  done

  if [[ "${resume_handed_off_to_codex}" -eq 1 ]]; then
    echo "Round ${round} handed off to Codex recovery during resume; continuing to next round."
    continue
  fi

  if [[ "${resume_timed_out}" -eq 1 ]]; then
    echo "Round ${round} hit a resume timeout; continuing to next round."
    continue
  fi

  echo "Round ${round} finished."
done

echo "Reached max rounds (${MAX_ROUNDS})."
exit 0
