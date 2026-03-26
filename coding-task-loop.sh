#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="${SCRIPT_DIR}"
cd "${REPO_ROOT}"

PROMPT_FILE="${REPO_ROOT}/docs/prompts/coding_prompt.md"
MAX_ROUNDS="${1:-1000}"
CLAUDE_LOOP_TEST_CMD="${CLAUDE_LOOP_TEST_CMD:-}"

child_pid=""
interrupted=0

usage() {
  cat <<'EOF'
Usage:
  ./coding-task-loop.sh [rounds>=1]

Behavior:
  - Read docs/prompts/coding_prompt.md each round and send it as the only prompt.
  - Run 1000 rounds by default.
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

command_exists() {
  command -v "$1" >/dev/null 2>&1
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
}

trap on_interrupt INT TERM
trap cleanup EXIT

run_and_capture() {
  local output_file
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

for ((round = 1; round <= MAX_ROUNDS; round++)); do
  if [[ "${interrupted}" -ne 0 ]]; then
    echo "Interrupted before round ${round}, exiting."
    exit 130
  fi

  echo "===== Round ${round}/${MAX_ROUNDS}: ${PROMPT_FILE} ====="

  if ! prompt="$(cat "${PROMPT_FILE}")"; then
    echo "Failed to read prompt file in round ${round}; continuing."
    continue
  fi

  if [[ -n "${CLAUDE_LOOP_TEST_CMD}" ]]; then
    claude_cmd=(bash -lc "${CLAUDE_LOOP_TEST_CMD}")
  else
    claude_cmd=(claude -p --dangerously-skip-permissions "${prompt}")
  fi

  run_and_capture "${claude_cmd[@]}"
  claude_status="${LAST_STATUS}"

  echo "claude exit code: ${claude_status}"
  echo "--- output (last 5 lines) ---"
  tail -5 "${LAST_OUTPUT_FILE}" || true
  echo "--------------------------------"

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
