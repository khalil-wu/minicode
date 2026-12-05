# Backend core 逐文件阅读日志

## 批次 1：动态工具的真实执行链（进行中）

- 工作树：`5fa092081aec7786d25860deb4340742090954b2`，分支 `codex/wave44-dec1-parity-fixes-20261204`，开工及写入前均无暂存；已有产品修改保持原样。
- 全文已读：`responses_input.py` 235 行、`tool_execution_gate.py` 100 行、`streaming_tool_execution.py` 337 行。它们仍标 `read-not-compared`，因为只有动态工具相关路径完成参考核对。
- 局部已读：`turn_bridge.py` 动态工具执行/结果投影/注册、`context.py` 结果入历史、`tool_batch_execution.py` 开头 245 行、`tool_execution.py` 准入和媒体保存、`tools/base.py` 工具契约部分。精确范围及 SHA 见 coverage.jsonl。
- 参考全文已读：`core/src/tools/handlers/dynamic.rs` 1–282、`protocol/src/dynamic_tools.rs` 1–175。参考片段：`core/src/tools/parallel.rs` 250–330、`protocol/src/models.rs` 2380–2415、`core/src/image_preparation.rs` 330–405。
- 新建两项：CORE-001（有序媒体结果丢失）、CORE-002（动态工具强制串行）。均为源码推导，未声称动态复现。
- 原始 manifest 因一次输出被截断，不计为源码阅读；其他截断片段已经补读，coverage 只保留实际可审阅范围。

## 紧接着继续

1. 完整阅读 tools/base.py 剩余范围及 tool_batch_runner.py、tool_runtime.py、tool_transition.py、tool_projection.py、tool_events.py 等链路文件。
2. 完整阅读 tool_execution.py、tool_batch_execution.py，反向对照 core/tools/parallel.rs、router.rs、registry.rs 的工具选择、执行、取消、结果提交。
3. 完整阅读 turn_bridge.py、app_server/protocol.py/service.py 与 provider input/output；扩展到 assigned-files.json 所有域。
4. 持续核查先前 issue 与当前工作树，不把旧问题重复登记，也不把首批问题当作全量结束。

## 批次 2：工具身份、Schema 与执行薄层

- 完整补读 tools/base.py 1–1095；全文读 tool_batch_runner.py、tool_runtime.py、tool_transition.py、tool_projection.py、tool_execution_guardrails.py、tool_events.py、final_tool_request.py、audio_preparation.py、tools/catalog.py、tools/contracts.py，均保留 read-not-compared（不能由一条动态工具比较代表全文件对齐）。
- 新读 turn_bridge.py 2460–2645、toolsets.py 435–545、registry.py 670–790、tool_schema_derivation.py 250–295、openai_adapter.py 6260–6360。
- 参考跟入 spec_plan.rs 的严格第三方门控、namespace override、exec 路由，及 strict_third_party_tests.rs 1–230；确认 CORE-003。参考 dynamic handler 63–71 对照注册至 Responses schema，确认 CORE-004。
- 原报告 W5EX-14 的源描述渲染与 CORE-004 入站丢字段有不同触发位置和模型路径；去重已写 issue。
- 接下来：完整执行器与批次执行、Codex parallel/router/registry 对照；不能只持续在动态工具周围抽查。

## 批次 3：动态身份与桌面消费补证（继续执行器对照）

- 已确认 CORE-005：内部 `ns__tool` 直接变为 ThreadItem.tool，namespace 错从 arguments 读取；执行请求仍正确，故形成执行/呈现身份不一致。补读实时事件与 service 历史重建，并追到桌面 created-thread presentation 的严格 namespace/tool 匹配。
- CORE-001 补入桌面强制加载历史后从 contentItems 提取图片供文档再使用的真实消费者，说明完成项媒体丢失的用户后果。
- 参考新增逐段阅读 `core/src/tools/parallel.rs:1–520`，确认 shared/exclusive admission、finishes_on_cancellation、terminal_outcome_reached、abort callback、failure/aborted output 分支；后续 521–1084 待读。
- 继承摘要称 `tool_execution.py` 全文已读，但上一轮未写精确阅读流水，因此不直接提升 coverage；继续按已有 coverage 缺口复核并记录，避免把压缩摘要当逐行证据。
- 一度因压缩错误拿到旧的计数任务；收到主审纠正已恢复最新「逐文件对照三方源码」任务。没有据旧请求结束审计或修改产品。

## 批次 4：完整工具执行器、引用执行管线与 Hooks cwd 续审

- 本批全文阅读发生于前一批提交等待期，收到主审解冻后补记；写入前核对 HEAD `6f61bab1c7dd5c1ce456292a4d42bcfd328b2f50`、原分支、暂存为空，既有产品修改未触碰。
- 完整逐段阅读 `tool_execution.py` 1–2859、`tool_batch_execution.py` 1–3087、`tools/registry.py` 1–1088、`tool_environments.py` 1–169、`tool_orchestrator.py` 1–235、`hooks/environment.py` 1–352；复读 `streaming_tool_execution.py` 1–337。先前输出截断的 execution 1325–1486、registry 1–44/900–985 已补读。这些是 read-not-compared，不声称各分支都完成参考比较。
- 参考全文逐段阅读 `core/src/tools/parallel.rs` 1–1084（801–860 截断后补读）、`router.rs` 1–490、`registry.rs` 1–1161。新增局部 `unified_exec/exec_command.rs` 280–410、`unified_exec.rs` 127–165、`hook_runtime.rs` 190–225、`hooks/src/events/common.rs` 1–45、`pre_tool_use.rs` 175–200。
- 排除两个误报候选：`execution_exception_result` 显式重抛 FatalToolError；Rust registry 对 PostToolUse 使用 `.or_cancel_tool`，不能凭这个取消点直接报结果必丢。terminal生命周期finish guard与PostToolUse是不同对象。
- 旧 HOOKS-01 的 cwd 子项在真实 shell 调用者仍失效：只传 `{command}`，没有参考独立 tool_cwd 通道。生产helper只读探针与对照组均成功执行，结果和可复跑脚本落盘。仅重开旧子项，不增加五项 CORE 新差异计数，不推翻 matcher/并发子项。
- 继续逐段读取 reference orchestrator/approvals 与本地环境选择；大文件 service/turn_bridge/provider 及剩余 assigned inventory 尚未完成。

## 批次 5：编排器与审批动作，规范命令入口续审

- 完整逐段阅读参考 `core/src/tools/orchestrator.rs` 1–665、`core/src/tools/approvals.rs` 1–999；MiniCode `agent/environment_selection.py` 1–995、`tools/source_tool_gates.py` 全文。其余准确新范围见 coverage。
- 沿 reference ExecCommandHandler → UnifiedExecProcessManager → ToolOrchestrator 跟到规范 exec_command；MiniCode真实helper确认注册/模型schema/policy_identity/prepare序列都不把它改成run_command。旧W10HRS-02的两处run_command-only门控遗漏规范入口，旧W10HRS-03的core会话缓存命令键同样遗漏；两者各自按旧子项P2重开，不新计CORE。
- 尚未报告的候选：remote escalation的capability检测条件与reference writable_root_metadata分支、PermissionRequest updatedInput形状、strict_auto_review事件标记。后两者必须检查参考真实支持及Guardian补救，不能仅凭名字门控断言。
- 产品只读。此次没把AST表达式重演当集成验证，没运行危险沙箱命令；对规范名称和策略只做生产helper探针，重试/cache结论明确为源码证据。

## 批次 6：环境配置、活动附件与子代理继承

- 参考 `core/src/environment_selection.rs` 1–2698 完整逐段阅读，含所有内联测试；附属 `environment_selection_snapshot_tests.rs` 1–150、session step_activation_tests 152–215/420–475、session/environment 190–245、step_activation 345–402、session/mod 2160–2240/2320–2345/4295–4330、agent/control 605–665 为新增局部阅读。
- MiniCode环境runtime全文270行、tool_schema_derivation补齐至395行；反向跟入AppServer环境持久设置与子代理RunContext消费者。
- 确认旧W11RPC-12仅SubagentThreadEnvironments子项重开：configured_snapshot_now名义接线已存在，但数据源仍是唯一活动_bindings，thread/settings/update未发布新configured绑定。触发/期望/实际/去重/验收已写ISSUES；未经端到端复现。
- 未将turn/start全部环境覆写是否应持久化单独报错：其参考持久语义还需完整AppServer请求到SessionSettings链确认，不凭temporary注释推断。未把环境manager.environment_ids误报为忽略默认选择：已确认它先检查default_environment_id。
- 当前已确认5个净新CORE问题、4个旧ID的特定子项重开；这些是持续审计的局部产物，全责任域仍未完成。
