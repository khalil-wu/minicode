# Memory 全文件阅读与调用链记录 B01

日期：2026-12-06（Asia/Shanghai）。工作目录 `/Volumes/D/MiniCode`，分支 `codex/wave44-dec1-parity-fixes-20261204`，基线 HEAD `aff74ba2e368f13e2de5823f6d23dd53c7849e0a`。受控写入边界为本目录。既有 `public_projection.py`、`event_outbox.py` 与各域原审计 WIP 均未修改。

## 阅读方式和统计边界

从上一段审计继续，保留已经实际分段输出阅读的范围；补齐 `generation.py:741–1306`、`job_store.py:481–886`，再完整阅读 `file_memory.py` 与 `prompts.py`。工具输出发生截断时重新输出遗漏范围，不把搜索命中、脚本读文件或行数作为完整阅读。当前共完整阅读 10 个生产文件、3,423 行；其中 8 个已有下表所列分支的参考对照证据，但全部 10 个仍有参考分支或消费者未核完，统一保留 `read-not-compared`。额外 2 个生产入口与 1 个既有测试仅局部阅读。

依照 `AUDIT_PLAN.md`，完整读过但尚未完成全部参考分支核验的文件不能标记 `compared`。本批 10 个全文文件均为 `read-not-compared`，另 3 个局部读取文件为 `partial`；已完成的分支比较证据保留在下表及 coverage 的 notes/reference，不能据此计入完成覆盖。参考文件单独存为 `reference` 字段中的 `path/read_ranges`；不纳入 MiniCode 产品覆盖数量。

| 完整读取文件 | 行数 | 状态 | 入口、出口与对照边界 |
| --- | ---: | --- | --- |
| backend/memory/settings.py | 208 | read-not-compared | 配置层 → MemorySettings / per-conversation overrides → schedule。对照 Rust MemoriesToml/Config 的本地字段、默认值和 clamp；fresh-profile 选择也经源码阅读，但未全读 Rust 配置加载器。第一方率限字段不新增问题。 |
| backend/memory/paths.py | 44 | read-not-compared | FileMemory / JobStore / consolidation 的绝对路径、父分量与链接检查。已读参考 workspace 的链接清理，但两端完整 path backend/Windows junction 行为尚未对完。 |
| backend/memory/text_utils.py | 38 | read-not-compared | UTF-8 预算截断与 8,900 字节证据拆分 → rollout_input/prompts/generation。对照 rollout_input.rs 的 chunk/budget 使用；未完整审查通用 Rust 截断库，未就人为过小 chunk 参数建问题。 |
| backend/memory/rollout_input.py | 188 | read-not-compared | transcript block → 类型化 evidence → 来源分层/近期字节预算 → phase1 输入。完整对照 rollout_input.rs；已核 human/question-answer、其他 agent、上下文注入、媒体占位及工具输出预算。未执行全部畸形 transcript/真实持久化组合。 |
| backend/memory/pollution.py | 146 | read-not-compared | completed tool/provider item → pollution source → fork state，generation crash-partial 检查；对照 stream_events_utils.rs 的外部上下文判定。非前缀 MCP/Hook 的既有问题不重报；本批未完整再读它们的生产调用者。 |
| backend/memory/job_store.py | 886 | read-not-compared | reset lock / schema → stage1 claim、success、error、evict/prune → phase2 singleton、heartbeat、selection、usage。核对 Rust startup 的先过滤再 claim 顺序；其它 DB 状态转移只做本地完整阅读和 phase2 调用侧比较，Rust state 全文件仍未完成。 |
| backend/memory/generation.py | 1306 | read-not-compared | schedule → prune/reconcile → phase1 → phase2。完整读 reset/shutdown barrier、foreground 等待、两版本、序列化、受控合并工作区、来源再核验、租约、原子发布。新增 MEM-B01-001；参考 phase1 仅至 223 行，phase2 全读。 |
| backend/memory/consolidation_agent.py | 151 | read-not-compared | phase2 → 内部 QueryEngine、固定文件工具、project 权限、干净终态。对照 phase2.rs:310–375 的禁用记忆/MCP/递归、approval never 和 sandbox。未启动真实模型或完整复验每个底层文件工具权限实现。 |
| backend/memory/file_memory.py | 305 | read-not-compared | 工作区 identity / memory root / reset lock、summary/read_file/list/reset。已对照部分 control/workspace 参考；项目身份/被删除 worktree registry、read backend、所有平台 reset 行为尚未全对。 |
| backend/memory/prompts.py | 151 | read-not-compared | 模板加载/占位渲染、V1/V2 输入/合并/读取 prompt、V2 summary readiness。对照 Rust prompts.rs 与 workspace.rs 的对应构造和验证。模板正文及 Rust read-path prompt 不计为已读。 |

## 额外已读范围

- `backend/app_server/turn_bridge.py:5015–5067`：记忆遗忘/启动与 adapter lease，保留 `partial`。
- `backend/ws/agent_runner.py:5415–5475`：真实 WS 记忆启动及 lease，保留 `partial`。
- `backend/tests/test_memory_generation.py:1–130`：现有测试隔离方式及 claim/lease 案例，保留 `partial`，未把阅读当成测试通过。

## 参考读取范围

- `.tmp/codex-src/codex-rs/memories/write/src/start.rs:1–102`、`control.rs:1–117`、`guard.rs:1–83`：前段已完整阅读，确认启动开关、prune 前后次序、清空范围及第一方 quota 条件。
- `memories/write/src/phase1.rs:1–223`：前段至 220、本段复读 123–223；其余未读。
- `state/src/runtime/memories.rs:135–307`：只读 startup claim 的 SQL、扫描限额、staleness 和成功领取计数；未全读 DB 文件。
- `memories/write/src/rollout_input.rs:1–376`：本段完整阅读。
- `memories/write/src/phase2.rs:1–636`：本段完整阅读。
- `memories/write/src/prompts.rs:1–175`：本段完整阅读。
- `memories/write/src/workspace.rs:1–170`：部分阅读；170 行后未读。
- `config/src/types.rs:324–457`：配置结构、默认和转换，常量另有搜索定位但不计全文件。
- `core/src/stream_events_utils.rs:144–224`：完成项污染与引用使用的相关函数。

## 行为验证与去重

`probe_memory_startup_claims.py` 使用实际 coordinator、序列化和 SQLite 状态机；内存合成仓库、固定抽取结果、空 Phase 2。V1/V2 × 正常/空结果四组都复现连续三次 startup 不推进第三条，直接处理第三条则可成功。结果和源文件 SHA 保存在同名 JSON；临时数据已由 TemporaryDirectory 清除。没有模型调用、网络调用、用户记忆读取或产品端到端验收。

去重阅读 `output/parity-audit-2026-12-04-6553db59/01-harness-context-memories.md` 的 MEM-01/02/03 条目与旧总账，并搜索既有报告的 max_rollouts_per_startup / claim_stage1 / 饥饿 / 候选截断；未发现同一有效任务预算问题。当前新增 1 个 P2，其它已知记忆缺陷不在此重复计数。

只对审计产物执行结构/范围/SHA 校验及上述针对性探针，没有修改产品，因此不触发无关构建。主审复跑与汇总后，本目录可作为独立批次合入原审计；它不覆盖或宣称完成原 backend-core 工作树中并发更新的记录。
