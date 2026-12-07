# B02 harness 阅读与验证日志

- 工作目录 `/Volumes/D/MiniCode`，开工 HEAD `4421928f`，任务分支 `codex/wave44-dec1-parity-fixes-20261204`，暂存区空；遵循产品只读和独占审计输出。没有暂存、提交或修改产品文件。
- 继承并结构校验 36 条链 / 189 个源快照索引。所有源文件 SHA、符号锚点、行范围与当前文件相符；原 `needs-validation` 状态和完成数 0 保留。
- 收尾再次校验时，另一任务修改了 `backend/ws/event_outbox.py`，旧索引这一项 SHA 已过期。原版本快照不改写，新增 current_validation 记录；本批工具关闭相关 SHA 仍匹配。
- 从 H09/H19 工具调度实际消费者续读：ToolTransitionController → ToolBatchRunner → execute_tool_batch → _flush_queue → run_tool_with_timeout → run_tool → ToolRegistry.execute；另追 committed-stream、Code Mode、extension 消费入口和 QueryEngine 生命周期边界。后几条只完成所记片段追踪，不冒称全部回合动态运行。
- 全文读取六个小模块，其余按 [reading-evidence.json](reading-evidence.json) 记录精确范围。早期大输出发生截断，相关关键函数已分段补读；未计入未展示完整的大文件。测试与参考文件也分别记录，不混算为产品对齐。
- 参考 Rust `core/src/tools/parallel.rs:161–445` 实际准入/取消/完成分支，记录源 SHA 与 Git HEAD；没有构建或运行 Rust、没有调用现装 Desktop 工具。
- `probe_batch_close.py` 初次直接生产入口试验确认事件 yield 处关闭漏洞；最终独立脚本覆盖 7 组（四个包装入口、底层关闭正控、正常耗尽正控、等待中 task.cancel 正控）。脚本先通过 6 组，再扩展普通 `execute_tool_turn` 入口为 7 组，均通过。
- 探针工具体仅内存 Event，不调用 shell/网络/模型，临时状态目录在运行后清理。产品实际 registry、权限、gate、批次和结果转发器保持未替换；普通工具入口预算/刷新 owner 使用不触发的边界 fixture。
- 报告明确限制：证明关闭返回与真实执行停止之间的缺口，不证明永久任务泄漏、所有取消失败、终态已经错误落盘或真实 OS 子进程行为。原范围仍为 4,921 项，H09/H19 也未全量完成。
