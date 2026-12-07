# B02 harness：工具批次关闭所有权续审

基线 `4421928fb217e25618f4fb1745fcebbb411fa8a8`，分支 `codex/wave44-dec1-parity-fixes-20261204`。产品源码只读。原 4,921 项范围和 36 条 harness 清单保持不变，本批没有关闭任何整条调用链。

## AUDIT261206-HARNESS-B02-001 · P2 · 在结果事件处关闭工具批次时，事件转发层提前返回，未完成工具继续执行

**状态：生产入口受控复现，未修复。** H09/H19 的消费者关闭与取消收尾边界；不代表普通取消全部失效，也不证明永久进程泄漏。

**触发与影响。** 一批至少两个可并行工具已开始，第一个返回 `tool_result`、第二个仍在等待时，消费者关闭该结果流。实际 `execute_tool_batch`、`ToolBatchRunner.run`、`project_tool_transition` 和普通非流式工具入口 `execute_tool_turn` 的 `aclose()` 均能提前返回；此时第二个工具没有收到取消、尚未结束，`cleanup_tasks_by_call` 仍有一项，供生命周期收尾使用的 `pending_cleanup_tasks` 却为空。放行内存工具后，它仍正常完成。在 `project_tool_transition` 路径中 `cancel_remaining()` 已调用，跟踪状态与执行事实存在短暂分裂。关闭返回和最终清理之间出现继续执行窗口；实际窗口长度取决于事件循环与工具时序。

**真实调用链与根因。**

- `backend/agent/tool_turn_runtime.py:63–103`：非流式模型工具使用 `ToolTransitionController.start`，显式 `aclosing(project_tool_transition(...))`。
- `backend/agent/tool_transition.py:95–139`：创建真实 `ToolBatchRunner`；投影器 `finally` 等待 `events.aclose()`，随后取消剩余跟踪。
- `backend/agent/tool_batch_runner.py:62–91`：`_traced_run` 用裸 `async for` 转发 `execute_tool_batch`；其 `finally` 只有计时，没有关闭底层生成器。外层 `aclose()` 在本层返回，内层清理由 Python 异步生成器 finalizer 延后。
- `backend/agent/tool_batch_execution.py:635–665` 已对 `_execute_tool_batch` 使用 `aclosing`，但后者 `1029–1077` 又裸转发 `_flush_queue` / `execute_serial`。因此仅绕过 `ToolBatchRunner`，直接关闭 `execute_tool_batch` 仍可复现。
- `_flush_queue:1495–1765` 创建真实并行工具任务，并在自身 `finally` 执行 `cancel_and_drain_receipt` 与逐调用回执绑定。直接关闭这一层会正确取消并等待工具结束，是有效正控。上层关闭未同步进入这个 `finally` 是差距，底层并非完全没有清理实现。
- `backend/agent/tool_execution.py:1941–2048` 与 `backend/tools/registry.py:894–943` 的真实取消分支会保留任务、执行有界 drain 并发布回执；此次提前返回时这些分支尚未触发。`tool_environments.py:101–145` 的 attachment 清理能保留特定环境资源，但不能替代每个尚未取消的工具任务收尾。
- Code Mode `backend/agent/code_execution.py:254–291` 和 extension `backend/agent/extension_actions.py:353–393` 也调用同一包装器；仅追踪了消费者，不将它们计为本批动态复现。当前 committed-stream 路径通常每个 runner 只含一个工具，不能直接套用本批两个工具并行的触发条件。

**Codex Rust 参考。** `.tmp/codex-src/codex-rs` HEAD `37103d7f01e82162472c6fba7b4088d5a1303321`。`core/src/tools/parallel.rs:161–445` 的实际 dispatch 通过 `AbortOnDropHandle` 持有任务，`281–308` 使准入可取消；`374–414` 在普通取消分支显式 abort 并 await dispatch 终止，特殊 `finishes_on_cancellation` 或已达终态则 await 完成，再构造结果/生命周期通知。`418–434` 以原子终态标志避免重复 aborted 结算。本批只做参考源码对照，未编译/运行 Rust；不声称所有 Drop 或 OS 进程都有同步 await。MiniCode 自身 `project_tool_transition` 与 `_flush_queue` 的关闭合同也要求结束执行范围，这个合同已被本地正反控直接检验。

**动态证据。** [probe_batch_close.py](probe_batch_close.py) / [结果](probe_batch_close.json)，运行命令：

```sh
.venv/bin/python output/parity-audit-2026-12-05-full-callchain-5fa09208/continuation-2026-12-06-b02/harness/probe_batch_close.py
```

| 场景 | 关闭返回时第二个工具 | 放行后结果 |
| --- | --- | --- |
| 直接 `_flush_queue` | 已取消、已结束 | 不继续成功 |
| `execute_tool_batch` | 未取消、未结束 | 成功完成 |
| `ToolBatchRunner.run` | 未取消、未结束 | 成功完成 |
| `project_tool_transition` | 未取消、未结束；跟踪已取消 | 成功完成 |
| `project_tool_transition` 正常耗尽结果 | 已正常结束 | 保留成功 |
| 等待下一事件时取消 consumer task | 已取消、已结束 | 不继续成功 |
| `execute_tool_turn` 实际非流式入口 | 未取消、未结束 | 成功完成 |

7 组全部通过预期观察断言，探针实际执行注册表、权限判定、工具 gate、批次调度、结果投影和上述包装器。仅工具体是等待 Event 的内存 fixture；`execute_tool_turn` 的预算/permission-refresh 边界为不触发的 fixture。没有模型请求、网络、shell、用户文件、真实系统进程、WS/RPC 或完整 QueryEngine 回合。所有探针任务在临时目录退出前结束；最后 10ms 仅用于让 Python 清理异步生成器 finalizer，不修改产品取消 deadline。不能据此宣称用户已经观察到错误终态落盘或下一轮重入。

**去重。** 原 `AUDIT261205-CORE-002` 关注并发分类是否允许执行，不覆盖此处关闭转发；旧 `AUDIT261204-W5AG2-05` 关注 provider 异常/延迟工具中止/完成消息，不覆盖非流式批次结果事件处 `aclose` 的责任链。现有 `test_wave44_cancel_recovery_parity.py` 的 reentrant/transcript 场景使用 SDK fixture，在该文件中未覆盖真实 `ToolBatchRunner` → `_flush_queue` 关闭链。不推翻这些已有局部正控，也不按四层包装器重复计算问题。

**验收。** 从真实非流式入口在 tool-result yield 处主动关闭，以及消费者处理事件时异常退出，均应将关闭逐层传到底层批次；关闭返回前工具已结束，或已按既有有界 drain 合同进入可观察、可阻止不安全重入的 cleanup owner。覆盖两个并行工具、正常完成、等待中取消、重复取消、已完成结果保留。进一步验证完整 QueryEngine/WS/RPC 和 Code Mode，不能只给包装器加一个表面测试就声称整条 H09/H19 闭合。

## 本批未发现的新问题与保留范围

完整读过 `tool_execution_gate.py`、`streaming_tool_execution.py`、`tool_batch_runner.py`、`tool_transition.py`、`tool_turn_runtime.py`、`tool_environments.py`，参考/行为对照仅覆盖上述局部，统一保留 `read-not-compared`。gate 的 writer-preference、嵌套 suspend 重入与取消逻辑已追源码；本批没有独立穷尽其所有竞态。大文件仅登记精确已读范围，见 [reading-evidence.json](reading-evidence.json) 与 [coverage.jsonl](coverage.jsonl)。

原 36 条索引包含 189 个版本快照。首次校验文件存在、SHA、行范围及所有符号锚点均与当前源码一致；收尾时并发修改使 `backend/ws/event_outbox.py` 的旧快照过期，保留原 SHA 并在 validation 中列出。工具关闭证据源文件仍匹配。整链状态仍全部 `needs-validation`；仅给 H09/H19 增加本报告关联。清单不是新覆盖文件数，也不替代全量文件审计。
