# Harness report: repeated item/started lifecycle

Date: 2026-12-14
Worktree: `/Users/wujiawei/.codex/worktrees/minicode-harness-1214/MiniCode`
Branch: `codex/continue-harness-20261214`

## Verified call chain

- Local HTTP/SSE Responses fixtures were used; no network model, remote provider, or user data was used.
- SDK projection produced one provider announcement (`streaming_announcement=true`), one input preview, and one executable `tool_call` (`streaming_announcement=false`).
- Before the fix, the bridge projected all three into App Server `item/started`; a single dynamic execution/request then produced duplicate starts.
- Fixed Codex Rust evidence at `/Volumes/D/MiniCode/.tmp/codex-src` commit `37103d7f01e82162472c6fba7b4088d5a1303321`: Responses `OutputItemAdded` only accumulates the provider item; dispatch is in `OutputItemDone`; the dynamic handler emits one start, waits for the client response, then emits one completion.

## Change and result

`backend/app_server/turn_bridge.py` now keeps provider announcements/input previews transcript-only, creates one formal Dynamic lifecycle at the complete executable call, retains its first start time for persistence/completion, and does not manufacture a Dynamic record when cancellation happens before that boundary. Dynamic timing persistence is applied to all `dynamicToolCall` projections, including registered and locally mapped tools.

Targeted post-fix command:

```text
bash output/continue-parity-1214/harness/run.sh fix4 backend/tests/test_app_server_reasoning_chronology.py backend/tests/test_app_server_dynamic_history_timing.py backend/tests/test_cancellation_ownership_boundaries.py
```

Result: **27 passed**, one existing FastAPI/OpenTelemetry deprecation warning. Evidence: `output/continue-parity-1214/harness/fix4/test.log`, `results.xml`, and per-test receipts under `fix4/pytest/`.

Baseline command was not changed and its pre-fix result was **60 passed**: `output/continue-parity-1214/harness/baseline/test.log` and `baseline/results.xml`. The intermediate failing reproduction is retained under `red/`; `fix1/` and `fix2/` show the iterative validation, while `fix3/` records the chronology-only pass.

## Files changed

- `backend/app_server/turn_bridge.py`
- `backend/app_server/NOTICE.source-dynamic-history-timing`
- `backend/tests/test_app_server_reasoning_chronology.py`
- `backend/tests/test_app_server_dynamic_history_timing.py`
- `backend/tests/test_cancellation_ownership_boundaries.py`

## Remaining scope

Full repository test/build was not run in this closeout window. Other provider families, remote production models, native binary equivalence, frontend/UI behavior, and unrelated tool lifecycles remain outside this evidence. The existing OpenTelemetry deprecation warning remains.
