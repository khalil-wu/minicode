# Backend core 续审 B01：Memory 管线

基线：`/Volumes/D/MiniCode`，`codex/wave44-dec1-parity-fixes-20261204`，HEAD `aff74ba2e368f13e2de5823f6d23dd53c7849e0a`。仅写本目录审计产物；未修改产品，未暂存、提交、调用模型或读取用户记忆。源文件快照和已读范围见 [coverage.jsonl](coverage.jsonl)，边界见 [READ_LOG.md](READ_LOG.md)。

## 新确认问题

- [ ] `[AUDIT261206-MEM-B01-001]` [P2] 记忆启动批次在领取任务前截取最新 N 条；已成功抽取的会话持续占位，后续旧会话无法进入抽取。

### AUDIT261206-MEM-B01-001

**状态**：源码链确认，生产 coordinator / SQLite 状态机的隔离探针复现；未修复。模型抽取、Phase 2、真实 UI/会话启动没有端到端验证。

**触发条件**：同一记忆作用域至少有三条非当前、非归档、允许生成记忆且处于 age/idle 时间窗内的会话；采用默认 `max_rollouts_per_startup=2`。最新两条已成功完成当前 revision 的 Stage 1（包括成功判定“无值得记忆内容”的空输出），第三条仍未处理。以后启动保持这些会话的 revision、时间窗和排序。

**参考期望**：`.tmp/codex-src/codex-rs/memories/write/src/phase1.rs:133–143` 把扫描上限和成功领取上限分别传给 `claim_stage1_jobs_for_startup`。`state/src/runtime/memories.rs:258–296` 在扫描结果内逐条检查 `stage1_source_needs_update`，已完成项继续跳过，只有 `try_claim_stage1_job` 成功后才增加 `claimed`，累计到 `max_claimed` 才停止。因此已完成的最新会话不会消耗这一批的有效任务名额。

**MiniCode 真实调用链**：

1. WS 的 `backend/ws/agent_runner.py:5452–5471` 和 AppServer 的 `backend/app_server/turn_bridge.py:5025–5064` 在启用记忆的主会话上调用 `schedule_memory_startup`。`backend/memory/generation.py:200–229` 检查生成开关、等待前台任务，并创建 coordinator 调用 `run_startup`；这里的防重仅针对仍在运行的 task。
2. `generation.py:383–396` 按普通会话资格收集候选，按时间降序后直接执行 `candidates[:max_rollouts]`。`_eligible_for_stage1` 的 `:445–460` 只检查类型、归档、记忆模式、内容存在及时间窗，不检查当前 revision 是否已抽取、重试冷却或有效租约。
3. 被选中后才在 `generation.py:506–529` 调用 `MemoryJobStore.claim_stage1`。`backend/memory/job_store.py:241–251` 对已有同 revision 输出，或 `last_success_revision >= source_revision` 的空输出成功任务返回 `None`；`_run_phase1` 随即返回，不补足其它候选。
4. 下次启动重复同一排序/截取，第三条仍无法到达领取函数。只要前两条保持在窗口和前位，该状态可持续；若它们到期、禁用、归档、成为当前会话而被排除或排序改变，才可能解除。这里不声称任何条件下都永久阻塞。

**用户影响与根因**：正常后台记忆维护可能在初次处理两条后停止推进旧会话，未处理会话最终可能离开抽取时间窗。批次预算约束了“尝试的原始候选数”，没有像参考实现那样约束“成功领取的工作数”。本问题同时影响 V1/V2；无需失败、并发竞争或异常模型响应。

**动态证据**：[probe_memory_startup_claims.py](probe_memory_startup_claims.py) 与 [probe_memory_startup_claims.json](probe_memory_startup_claims.json)。命令：

```sh
.venv/bin/python output/parity-audit-2026-12-05-full-callchain-5fa09208/continuation-2026-12-06-b01/backend-core/probe_memory_startup_claims.py
```

探针执行真实 `MemoryGenerationCoordinator` 构造、`run_startup`、作用域/资格筛选、序列化、`_run_phase1`、`MemoryJobStore` 的 SQLite claim/completion。仓库是四条内存合成会话；`_extract_phase1` 返回固定 `Phase1Result`，`_run_phase2` 仅计数；模型对象任何访问都会失败。所有 memory/lock/SQLite 在本目录临时子目录中创建并自动删除。

| 版本 | 固定抽取输出 | 第 1 次 startup | 第 2 / 3 次 startup | 直接运行第三条 Stage 1 |
| --- | --- | --- | --- | --- |
| V1 | 非空 | synthetic-0、synthetic-1 | 没有新抽取，仍只有两条 succeeded job | synthetic-2 成功 |
| V1 | 空 | synthetic-0、synthetic-1 | 没有新抽取，仍只有两条 succeeded job | synthetic-2 成功 |
| V2 | 非空 | synthetic-0、synthetic-1 | 没有新抽取，仍只有两条 succeeded job | synthetic-2 成功 |
| V2 | 空 | synthetic-0、synthetic-1 | 没有新抽取，仍只有两条 succeeded job | synthetic-2 成功 |

结果 `cases_passed=4`。直接运行第三条证明它具有当前资格且生产 DB 可领取；探针只证明上述调度/状态机问题，不声称真实模型质量、Phase 2 合并结果或桌面提示表现。

**去重**：旧 `AUDIT261204-MEM-02` / 报告 01 登记的是九项配置未解析或未消费；当前 `max_rollouts_per_startup` 已被解析并实际用于切片。本条是消费后限额语义错误，旧条未覆盖已完成任务占位及跨 startup 推进。`MEM-01` 是 AppServer/SDK 接线、读取、重置和遗忘；`W9BDR-04` 是后台模型租约，`MEM-03` 是污染标记，均非本根因。本次不据此重开这些已关闭项。

**验收建议**：在扫描上限内先跳过已完成 revision、冷却中及已被领取的任务，按成功 claim 数充满批次；并发上限仍独立生效。四条合成有效会话、批次 2 时连续启动应推进到剩余两条，且成功空输出不应反复占位。还需覆盖最新条目处于 retry/backoff/lease、不同 generation version 以及多 worker 竞争；本批未执行这些扩展场景。

## 保留边界

- 本批没有重报已知 `AUDIT261204-W5AG2-03` 记忆引用解析、`MEM-03` MCP/Hook 污染或第一方 rate-limit 项。
- `split_evidence_chunks` 接收过小字节限额时的多字节进度风险没有找到真实调用条件；实际调用使用默认 8,900 字节，本批不登记问题。
- 完整读完十个文件不代表整个 memory 域完成；原始模板、全部配置加载消费者、SQLite 的 Rust 全部状态机、reset/read 服务、平台文件权限及真实模型行为仍需后续完整对照。
