#!/usr/bin/env bash
# run-fix-session.sh — 修复会话监督器
# 用法: run-fix-session.sh <task-file> <profile> [profile...]
# 依序尝试各 profile；识别典型失败（503/STREAM_CLOSED/凭据缺失/超时）后重试，
# 每次失败退避 30s/60s。结果追加写入 plugin-safety-fix.log。
set -u
task_file="$1"; shift
[ -f "$task_file" ] || { echo "missing task file: $task_file"; exit 2; }
task="$(cat "$task_file")"
LOG="${DSH_HOME:-$HOME/.dsh}/plugin-maintenance/plugin-safety-fix.log"
cli="${DSH_BIN:-dsh}"
mkdir -p "$(dirname "$LOG")"
attempt=0
for prof in "$@"; do
  attempt=$((attempt+1))
  out="$(mktemp)"
  echo "=== [$(date -Is)] fix attempt #$attempt profile=$prof ===" >> "$LOG"
  timeout --kill-after=30 900 "$cli" --profile "$prof" "$task" >"$out" 2>&1
  rc=$?
  cat "$out" >> "$LOG"
  if [ "$rc" -eq 0 ] && ! grep -qE 'STREAM_CLOSED|Service is too busy|MISSING_CREDENTIAL|没有可用|failed to start' "$out"; then
    echo "=== [$(date -Is)] fix attempt #$attempt OK (profile=$prof) ===" >> "$LOG"
    rm -f "$out" "$task_file"
    exit 0
  fi
  echo "=== [$(date -Is)] fix attempt #$attempt FAILED rc=$rc (profile=$prof) ===" >> "$LOG"
  rm -f "$out"
  if [ "$attempt" -lt "$#" ]; then sleep $((attempt*30)); fi
done
echo "=== [$(date -Is)] all fix attempts exhausted ===" >> "$LOG"
exit 1
