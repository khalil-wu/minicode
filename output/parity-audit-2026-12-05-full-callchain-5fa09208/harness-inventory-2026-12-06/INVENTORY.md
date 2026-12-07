# 后端 harness 防漏范围索引（未完成审计）

本索引从实际 WS、AppServer/SDK 与 Rust session/turn 入口反向建立。36 条链全部标记 `needs-validation`，完成链数为 0；这不是问题数量、全文件已读清单或对齐通过报告。已有 backend-core 审计及其未核参考分支继续有效。

续审 B02 首次核验本索引全部 189 个文件快照的 SHA、阅读区间与符号锚点，均匹配；收尾时并发修改使 `backend/ws/event_outbox.py` 的旧快照过期，保留旧 SHA，不计作新版已读，最新结果见 [validation.json](../continuation-2026-12-06-b02/harness/validation.json)。H09/H19 增加 [工具批次关闭责任链证据](../continuation-2026-12-06-b02/harness/ISSUES.md)：7 组生产入口受控探针确认在结果 yield 处关闭时，中间事件转发器未同步关闭底层并行批次。仅增加具体问题证据，36 条整链仍全部待验证。

当前基线：`codex/wave44-dec1-parity-fixes-20261204` / `4421928fb217e25618f4fb1745fcebbb411fa8a8`；Rust `37103d7f01e82162472c6fba7b4088d5a1303321`。每个定位文件的当前内容 SHA、行号、实际阅读范围与导航级别保存在 [chain-inventory.json](chain-inventory.json)。产品并发 WIP 只读，SHA 变化后必须重新核对相关结论。

## 已核实的入口关系与边界

- 普通 WS：command_dispatcher.py:2611 → handler.py:1128/1237 → agent_runner.py:4393/6743 → QueryEngine.submit → run_agent_loop。已实读提交及调用片段；未执行真实回合。
- 普通 AppServer：service.py:9551/9677 → turn_bridge.py:4813/6042 → SDKSession.query（sdk.py:277）→ sdk.query（:695/725）→ 同一个 QueryEngine.submit。两个 transport 的准入、设置捕获、租约及事件投影仍须分别核验。
- 共享内核：query_engine.py:339–388 负责 single-flight 与清理归属，:776–805 组装私有 runner；loop.py:263–341 进入组件、迭代准入和执行器。这里只确认真实调用关系，不推断所有分支一致。
- Rust：turn_processor.rs:687 → CodexThread.start_or_steer_turn → SessionIo.submit_turn_input → submission_loop 的 Op::TurnInput → turn_input 的 start_task(RegularTask) → RegularTask.run_turns → session/turn.run_turn。读取范围精确列于 JSON；没有冒领完整巨文件阅读。
- 例外：agent_runner.py:4326–4333 命中 official_binding 时调用 run_official_conversation 后直接返回，绕开普通共享内核。H36 单独保留；其它代理运行时也需各自真实参考，不能用 Codex Rust 代替。

## 使用口径

表内入口/消费者均是后续追踪锚点。除上述入口实读范围外，多数仅定位符号；不将定位到函数、共享文件、功能名存在或旧账勾选视为已验证。每条所列问题 ID 只继承原报告的具体边界，本批没有重新核销旧项。完整读过但参考分支没核完，仍应在原 coverage 中保持 read-not-compared。

每条都需沿“入口 → 设置/状态 → 执行消费者 → 持久化/公开事件 → 恢复消费”核验，并检查成功、失败、拒绝、取消、重试、配置更新、并发及平台差异。下面的待核分支是最低清单；发现其它实际调用链继续追加。

| ID | 链 | 状态 |
| --- | --- | --- |
| H01 | 会话准入与共享执行入口 | needs-validation |
| H02 | 配置分层、会话快照与回合内更新 | needs-validation |
| H03 | 环境选择、工作区与继承绑定 | needs-validation |
| H04 | 指令发现、注入与 WorldState 增量 | needs-validation |
| H05 | 技能与插件发现、激活、刷新 | needs-validation |
| H06 | 模型目录、选择与运行中切换 | needs-validation |
| H07 | 提供方身份、请求策略与侧请求 | needs-validation |
| H08 | 工具目录、Schema、延期与搜索暴露 | needs-validation |
| H09 | 工具派发、并发、结果与清理 | needs-validation |
| H10 | 客户端动态工具注册与响应 | needs-validation |
| H11 | MCP 连接、工具、资源、认证与重连 | needs-validation |
| H12 | 权限判定、人类审批与会话授权 | needs-validation |
| H13 | Guardian 自动审批与熔断 | needs-validation |
| H14 | 网络策略、代理与网络审批 | needs-validation |
| H15 | 文件系统沙箱与拒绝后升级 | needs-validation |
| H16 | Hook 生命周期与反馈 | needs-validation |
| H17 | 模型流解析、公开事件与完成边界 | needs-validation |
| H18 | 请求重试、错误分类与连接复用 | needs-validation |
| H19 | 取消、暂停、关闭与资源归属 | needs-validation |
| H20 | 用户队列、steer 与异步问答 | needs-validation |
| H21 | 压缩、预算与保留上下文 | needs-validation |
| H22 | 恢复、分叉与历史重建 | needs-validation |
| H23 | 回滚、撤销、重置与删除 | needs-validation |
| H24 | 多代理创建、继承与执行 | needs-validation |
| H25 | 协作消息、通知与采样确认 | needs-validation |
| H26 | 目标生命周期与自动续轮 | needs-validation |
| H27 | 长期记忆读取、抽取、合并与遗忘 | needs-validation |
| H28 | 实时语音会话、委托与恢复 | needs-validation |
| H29 | 终端进程、stdin 与后台任务 | needs-validation |
| H30 | Code Mode / Node REPL 嵌套工具执行 | needs-validation |
| H31 | 持久化、事件序列与唯一终态 | needs-validation |
| H32 | 附件、图像、音频与模型输入整形 | needs-validation |
| H33 | 扩展、历史笔记、侧聊与 thread/sample | needs-validation |
| H34 | 计划、Review 与最终答复继续 | needs-validation |
| H35 | 自动输入、定时任务与后台唤醒 | needs-validation |
| H36 | 外部原生代理绑定与旁路 | needs-validation |

## H01 会话准入与共享执行入口

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/ws/command_dispatcher.py:2611](/Volumes/D/MiniCode/backend/ws/command_dispatcher.py:2611)；[backend/ws/handler.py:1128](/Volumes/D/MiniCode/backend/ws/handler.py:1128)；[backend/app_server/service.py:9551](/Volumes/D/MiniCode/backend/app_server/service.py:9551)；[backend/sdk.py:725](/Volumes/D/MiniCode/backend/sdk.py:725)；[backend/agent/query_engine.py:339](/Volumes/D/MiniCode/backend/agent/query_engine.py:339)。

Codex 参考入口/消费者定位：[Rust/core/src/session/turn_input.rs:242](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/turn_input.rs:242)；[Rust/core/src/session/mod.rs:1206](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/mod.rs:1206)；[Rust/core/src/tasks/regular.rs:139](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tasks/regular.rs:139)。

已有记录：无可用于关闭整链的具体问题验收；入口证据及原 READ_LOG 仅作继续追踪起点。
本批已实读两条 transport 到共享 QueryEngine/run_agent_loop；未验证所有准入守卫。

未核分支：

- 空/媒体/toolOutput 输入及大小限制。
- 并发 start/steer/closing/archive 竞争与 admission 失败回滚。
- WS 与 RPC 接受时点、run/turn ID 及租约归属。

## H02 配置分层、会话快照与回合内更新

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/config_layers.py:362](/Volumes/D/MiniCode/backend/config_layers.py:362)；[backend/ws/agent_runner.py:1640](/Volumes/D/MiniCode/backend/ws/agent_runner.py:1640)；[backend/app_server/turn_bridge.py:5066](/Volumes/D/MiniCode/backend/app_server/turn_bridge.py:5066)；[backend/agent/model_execution.py:24](/Volumes/D/MiniCode/backend/agent/model_execution.py:24)。

Codex 参考入口/消费者定位：[Rust/core/src/session/session.rs:672](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/session.rs:672)；[Rust/core/src/session/step_activation.rs:234](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/step_activation.rs:234)；[Rust/core/src/session/config_refresh.rs:53](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/config_refresh.rs:53)。

已有记录：[AUDIT261204-W11RPC-11](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
现有证据只覆盖 model_catalog_json 归属/移除等具体子项。

未核分支：

- managed/user/project/session/turn precedence。
- 禁用项目配置、可信工作区、设置删除后回退。
- 运行中更新原子发布、失败保持旧 snapshot、能力限制。

## H03 环境选择、工作区与继承绑定

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/agent/environment_runtime.py:154](/Volumes/D/MiniCode/backend/agent/environment_runtime.py:154)；[backend/environments/manager.py:178](/Volumes/D/MiniCode/backend/environments/manager.py:178)；[backend/agent/tool_environments.py:12](/Volumes/D/MiniCode/backend/agent/tool_environments.py:12)；[backend/workspace/environment_setup.py:40](/Volumes/D/MiniCode/backend/workspace/environment_setup.py:40)。

Codex 参考入口/消费者定位：[Rust/core/src/session/environment.rs:195](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/environment.rs:195)；[Rust/core/src/session/environment.rs:246](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/environment.rs:246)；[Rust/core/src/session/step_activation.rs:392](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/step_activation.rs:392)。

已有记录：[AUDIT261204-W11RPC-12](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
已记录 configured/active snapshot 继承子项；不代表本地/远端环境全链一致。

未核分支：

- 多环境选择与 selected/configured/active 边界。
- 父子线程继承、切换/删除环境、已删除 worktree。
- 本地/SSH/容器执行、权限与网络快照随步捕获。

## H04 指令发现、注入与 WorldState 增量

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/agent/instruction_discovery.py:809](/Volumes/D/MiniCode/backend/agent/instruction_discovery.py:809)；[backend/agent/environment_prompt.py:121](/Volumes/D/MiniCode/backend/agent/environment_prompt.py:121)；[backend/agent/context.py:843](/Volumes/D/MiniCode/backend/agent/context.py:843)；[backend/agent/turn_iteration_admission.py:156](/Volumes/D/MiniCode/backend/agent/turn_iteration_admission.py:156)。

Codex 参考入口/消费者定位：[Rust/core/src/agents_md.rs:59](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/agents_md.rs:59)；[Rust/core/src/session/world_state.rs:75](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/world_state.rs:75)；[Rust/core/src/session/turn.rs:217](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/turn.rs:217)。

已有记录：[AUDIT261204-CTX-01](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)；[AUDIT261204-CTX-02](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)。
旧总账记录上下文增量和环境字段子项；本批不重新验收旧核销。

未核分支：

- AGENTS/用户/开发者/模型/managed 指令优先级与字节限额。
- 嵌套范围、符号链接、读失败、变更刷新。
- 增量/全量/模型切换/压缩后重注入与 cache 前缀。

## H05 技能与插件发现、激活、刷新

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/agent/skill_activation.py:69](/Volumes/D/MiniCode/backend/agent/skill_activation.py:69)；[backend/skills/manager.py:28](/Volumes/D/MiniCode/backend/skills/manager.py:28)；[backend/ws/agent_runner.py:3990](/Volumes/D/MiniCode/backend/ws/agent_runner.py:3990)。

Codex 参考入口/消费者定位：[Rust/core/src/session/turn.rs:134](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/turn.rs:134)；[Rust/core/src/session/plugin_selection.rs:9](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/plugin_selection.rs:9)；[Rust/core/src/tools/spec_plan.rs:122](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tools/spec_plan.rs:122)。

已有记录：[AUDIT261205-CORE-013](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
当前证据限定 steer 使用旧 skill manager；插件发现/安装所有分支尚未审完。

未核分支：

- 显式/隐式技能选择、禁用与重启。
- active turn 的 catalog snapshot 和刷新。
- plugin tool/resource/instruction 注入、依赖安装、取消与来源隔离。

## H06 模型目录、选择与运行中切换

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/llm/model_runtime.py:102](/Volumes/D/MiniCode/backend/llm/model_runtime.py:102)；[backend/agent/model_activation.py:195](/Volumes/D/MiniCode/backend/agent/model_activation.py:195)；[backend/agent/model_request_hooks.py:15](/Volumes/D/MiniCode/backend/agent/model_request_hooks.py:15)。

Codex 参考入口/消费者定位：[Rust/core/src/session/step_activation.rs:392](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/step_activation.rs:392)；[Rust/core/src/thread_manager/model_catalog.rs:20](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/thread_manager/model_catalog.rs:20)；[Rust/core/src/session/model_catalog_settings.rs:13](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/model_catalog_settings.rs:13)。

已有记录：[AUDIT261205-CORE-017](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261204-W11RPC-11](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
现有探针涉及 Terra wire 参数及跨项目 catalog；其余能力/切换待核。

未核分支：

- provider/model alias、未知模型、目录生命周期。
- 切换前后权限/工具能力/预算/compactor 一致性。
- 上下文窗口、reasoning/service tier/verbosity/output schema 实际请求。

## H07 提供方身份、请求策略与侧请求

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/llm/openai_adapter.py:2583](/Volumes/D/MiniCode/backend/llm/openai_adapter.py:2583)；[backend/llm/anthropic_adapter.py:96](/Volumes/D/MiniCode/backend/llm/anthropic_adapter.py:96)；[backend/llm/command_auth.py:58](/Volumes/D/MiniCode/backend/llm/command_auth.py:58)；[backend/llm/gcp.py:372](/Volumes/D/MiniCode/backend/llm/gcp.py:372)；[backend/llm/model_request_policy.py:124](/Volumes/D/MiniCode/backend/llm/model_request_policy.py:124)。

Codex 参考入口/消费者定位：[Rust/core/src/client.rs:300](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/client.rs:300)；[Rust/model-provider/src/auth.rs:40](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/model-provider/src/auth.rs:40)；[Rust/model-provider/src/gcp/mod.rs:35](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/model-provider/src/gcp/mod.rs:35)。

已有记录：[AUDIT261204-W8RS1-03](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261205-CORE-017](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
已记录 GCP credentialFile 与部分主/侧 HTTP wire 证据；认证刷新并不因此完成。

未核分支：

- OAuth/API key/command auth/account capture 与并发刷新。
- AWS/GCP/OSS/Anthropic 主请求和 side query 的实际身份。
- adapter lease、provider切换、credential失效重试和请求来源标记。

## H08 工具目录、Schema、延期与搜索暴露

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/tools/registry.py:48](/Volumes/D/MiniCode/backend/tools/registry.py:48)；[backend/agent/tool_schema_derivation.py:316](/Volumes/D/MiniCode/backend/agent/tool_schema_derivation.py:316)；[backend/tools/toolsets.py:118](/Volumes/D/MiniCode/backend/tools/toolsets.py:118)。

Codex 参考入口/消费者定位：[Rust/core/src/tools/spec_plan.rs:122](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tools/spec_plan.rs:122)；[Rust/core/src/tools/router.rs:165](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tools/router.rs:165)；[Rust/core/src/tools/router.rs:239](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tools/router.rs:239)。

已有记录：[AUDIT261205-CORE-003](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261205-CORE-004](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
现有差距针对动态第三方标记、namespace description；完整目录门控未完成。

未核分支：

- native/dynamic/MCP/extension 命名与冲突。
- strict third-party / direct-only / excluded namespace。
- tool_search 更新、freeform/JSON schema、模型能力过滤与热刷新。

## H09 工具派发、并发、结果与清理

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/agent/tool_execution.py:1240](/Volumes/D/MiniCode/backend/agent/tool_execution.py:1240)；[backend/agent/tool_batch_execution.py:212](/Volumes/D/MiniCode/backend/agent/tool_batch_execution.py:212)；[backend/agent/streaming_tool_execution.py:26](/Volumes/D/MiniCode/backend/agent/streaming_tool_execution.py:26)；[backend/agent/tool_execution_gate.py:22](/Volumes/D/MiniCode/backend/agent/tool_execution_gate.py:22)。

Codex 参考入口/消费者定位：[Rust/core/src/tools/router.rs:374](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tools/router.rs:374)；[Rust/core/src/tools/parallel.rs:108](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tools/parallel.rs:108)；[Rust/core/src/tools/orchestrator.rs:125](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tools/orchestrator.rs:125)。

已有记录：[AUDIT261205-CORE-002](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
已确认部分工具并发分类缺口；取消/执行边界和所有工具不据此完成。

未核分支：

- 独立工具并发与同资源串行。
- 部分参数/重复call ID/找不到工具/失败结果。
- 执行前后Hook、artifact输出、取消收尾和cleanup ownership。

## H10 客户端动态工具注册与响应

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/app_server/turn_bridge.py:3152](/Volumes/D/MiniCode/backend/app_server/turn_bridge.py:3152)；[backend/app_server/service.py:6414](/Volumes/D/MiniCode/backend/app_server/service.py:6414)；[backend/llm/responses_input.py:220](/Volumes/D/MiniCode/backend/llm/responses_input.py:220)。

Codex 参考入口/消费者定位：[Rust/core/src/tools/handlers/dynamic.rs:34](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tools/handlers/dynamic.rs:34)；[Rust/protocol/src/dynamic_tools.rs:13](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/protocol/src/dynamic_tools.rs:13)。

已有记录：[AUDIT261205-CORE-001](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261205-CORE-003](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261205-CORE-004](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261205-CORE-005](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
已证图文/音频顺序与身份投影等局部；注册到恢复仍有未核组合。

未核分支：

- start/resume/fork 替换目录及 namespace/defer。
- 客户端 response 到模型原始有序媒体结果。
- 断连/取消/超时/迟到回答与 completed 持久化。

## H11 MCP 连接、工具、资源、认证与重连

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/mcp/manager.py:100](/Volumes/D/MiniCode/backend/mcp/manager.py:100)；[backend/mcp/registry.py:175](/Volumes/D/MiniCode/backend/mcp/registry.py:175)；[backend/mcp/client.py:1183](/Volumes/D/MiniCode/backend/mcp/client.py:1183)；[backend/mcp/approval.py:62](/Volumes/D/MiniCode/backend/mcp/approval.py:62)。

Codex 参考入口/消费者定位：[Rust/core/src/session/mcp_runtime.rs:35](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/mcp_runtime.rs:35)；[Rust/core/src/session/mcp.rs:81](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/mcp.rs:81)；[Rust/core/src/mcp_tool_call.rs:157](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/mcp_tool_call.rs:157)。

已有记录：[AUDIT261204-MEM-03](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)。
MEM-03 只关联 MCP 外部上下文污染，不作为 MCP 全域证据。

未核分支：

- stdio/HTTP/SSE/WS、required/lazy/prewarm 与超时。
- OAuth/headers helper/env 与 enterprise/allowlist。
- 工具目录变化、resources/prompts/elicitation、连接断开重试和最终关闭。

## H12 权限判定、人类审批与会话授权

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/agent/tool_execution.py:218](/Volumes/D/MiniCode/backend/agent/tool_execution.py:218)；[backend/permissions/checker.py:1057](/Volumes/D/MiniCode/backend/permissions/checker.py:1057)；[backend/permissions/grants.py:338](/Volumes/D/MiniCode/backend/permissions/grants.py:338)；[backend/app_server/turn_bridge.py:4694](/Volumes/D/MiniCode/backend/app_server/turn_bridge.py:4694)。

Codex 参考入口/消费者定位：[Rust/core/src/tools/approvals.rs:56](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tools/approvals.rs:56)；[Rust/core/src/tools/orchestrator.rs:125](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tools/orchestrator.rs:125)；[Rust/core/src/session/mod.rs:405](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/mod.rs:405)。

已有记录：[AUDIT261204-W10HRS-03](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
当前具体缺口是规范 exec_command 的 session approval cache；不能把审批表单通过当执行授权等价。

未核分支：

- ask policy/plan/granular/managed约束。
- 审批绑定最终参数摘要、tool cwd、environment 与身份。
- approve once/session、reject、取消、迟到回复、重连恢复。

## H13 Guardian 自动审批与熔断

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/agent/guardian/service.py:91](/Volumes/D/MiniCode/backend/agent/guardian/service.py:91)；[backend/agent/guardian/async_request.py:60](/Volumes/D/MiniCode/backend/agent/guardian/async_request.py:60)；[backend/agent/guardian/config.py:26](/Volumes/D/MiniCode/backend/agent/guardian/config.py:26)。

Codex 参考入口/消费者定位：[Rust/core/src/guardian/approval_request.rs:1](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/guardian/approval_request.rs:1)；[Rust/ext/guardian-reviewer/src/approval_request.rs:19](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/ext/guardian-reviewer/src/approval_request.rs:19)。

已有记录：[AUDIT261205-CORE-016](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261204-W8RS1-16](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261204-W10APP-02](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
已有 timeout、circuit action、sender字节预算探针；未覆盖所有身份/图片/多环境组合。

未核分支：

- manual/auto/basic/v3 路由及强制人类护栏。
- review timeout、预算、失败拒绝、circuit default/strict。
- sender来源、retained transcript、图片/工具证据和取消。

## H14 网络策略、代理与网络审批

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/network/runtime.py:21](/Volumes/D/MiniCode/backend/network/runtime.py:21)；[backend/network/approval.py:45](/Volumes/D/MiniCode/backend/network/approval.py:45)；[backend/network/credential_broker.py:182](/Volumes/D/MiniCode/backend/network/credential_broker.py:182)；[backend/llm/proxy_policy.py:193](/Volumes/D/MiniCode/backend/llm/proxy_policy.py:193)。

Codex 参考入口/消费者定位：[Rust/core/src/tools/network_approval.rs:66](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tools/network_approval.rs:66)；[Rust/network-proxy/src/runtime.rs:18](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/network-proxy/src/runtime.rs:18)；[Rust/network-proxy/src/policy.rs:17](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/network-proxy/src/policy.rs:17)。

已有记录：[AUDIT261204-NET-01](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)；[AUDIT261204-W4LM-07](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
旧credential proxy条目与当前PAC特定分支可导航；未重跑全网络门禁。

未核分支：

- 每环境/每目标URL policy、proxy/PAC/DIRECT。
- host approval、DNS/IP/redirect/CONNECT/Unix socket。
- credential masking作用域、observer结束、取消与网络变更。

## H15 文件系统沙箱与拒绝后升级

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/sandbox/policy.py:537](/Volumes/D/MiniCode/backend/sandbox/policy.py:537)；[backend/sandbox/runner.py:471](/Volumes/D/MiniCode/backend/sandbox/runner.py:471)；[backend/agent/tool_orchestrator.py:196](/Volumes/D/MiniCode/backend/agent/tool_orchestrator.py:196)；[backend/terminal/executor_runner.py:63](/Volumes/D/MiniCode/backend/terminal/executor_runner.py:63)。

Codex 参考入口/消费者定位：[Rust/core/src/tools/sandboxing.rs:25](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tools/sandboxing.rs:25)；[Rust/core/src/tools/orchestrator.rs:125](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tools/orchestrator.rs:125)。

已有记录：[AUDIT261204-TOOLS-03](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)；[AUDIT261204-W10HRS-02](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
read-only网络旧项、规范exec拒绝后重试续证均有具体范围；平台执行全链未完成。

未核分支：

- macOS/Linux/Windows/remote 实际强制执行。
- 只读/可写/deny-read/临时目录/外部沙箱与权限合并。
- 同一最终请求的拒绝识别、升级批准、取消及 unavailable fail-closed。

## H16 Hook 生命周期与反馈

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/hooks/manager.py:819](/Volumes/D/MiniCode/backend/hooks/manager.py:819)；[backend/hooks/dispatcher.py:53](/Volumes/D/MiniCode/backend/hooks/dispatcher.py:53)；[backend/agent/loop_hook_projection.py:107](/Volumes/D/MiniCode/backend/agent/loop_hook_projection.py:107)；[backend/agent/final_answer_runtime.py:15](/Volumes/D/MiniCode/backend/agent/final_answer_runtime.py:15)。

Codex 参考入口/消费者定位：[Rust/core/src/hook_runtime.rs:3](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/hook_runtime.rs:3)；[Rust/core/src/session/turn.rs:253](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/turn.rs:253)。

已有记录：[AUDIT261204-HOOKS-01](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261205-CORE-011](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
已证tool_cwd丢失、Stop继续后mailbox阶段；全部Hook类型/时点待核。

未核分支：

- SessionStart/PromptSubmit/PreTool/PostTool/Failure/Stop/Compaction/Config。
- matcher/once/async并发、stdin cwd与隔离来源。
- block/stop/追加上下文/修改参数/超时/取消/关闭时drain。

## H17 模型流解析、公开事件与完成边界

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/agent/provider_stream_runtime.py:40](/Volumes/D/MiniCode/backend/agent/provider_stream_runtime.py:40)；[backend/agent/provider_stream_event_dispatch.py:46](/Volumes/D/MiniCode/backend/agent/provider_stream_event_dispatch.py:46)；[backend/agent/stream_sanitizer.py:39](/Volumes/D/MiniCode/backend/agent/stream_sanitizer.py:39)；[backend/app_server/turn_bridge.py:6042](/Volumes/D/MiniCode/backend/app_server/turn_bridge.py:6042)。

Codex 参考入口/消费者定位：[Rust/core/src/session/turn.rs:217](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/turn.rs:217)；[Rust/core/src/stream_events_utils.rs:79](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/stream_events_utils.rs:79)；[Rust/protocol/src/protocol.rs:1554](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/protocol/src/protocol.rs:1554)。

已有记录：[AUDIT261205-CORE-008](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261205-CORE-009](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261205-CORE-012](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261204-W5AG2-03](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/continuation-2026-12-06-b01/backend-core/ISSUES.md)。
当前证据针对content_filter、无phase消息、native快照与citation标签；其余事件组合未完成。

未核分支：

- message/reasoning/tool/audio/refusal 的 delta/done 顺序。
- 多 item身份、end_turn=false、部分完成与usage。
- WS/RPC公开投影、隐藏控制标签、断线恢复/重放。

## H18 请求重试、错误分类与连接复用

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/agent/provider_stream_transport.py:57](/Volumes/D/MiniCode/backend/agent/provider_stream_transport.py:57)；[backend/agent/provider_response_recovery.py:39](/Volumes/D/MiniCode/backend/agent/provider_response_recovery.py:39)；[backend/llm/responses_websocket.py:93](/Volumes/D/MiniCode/backend/llm/responses_websocket.py:93)；[backend/llm/errors.py:270](/Volumes/D/MiniCode/backend/llm/errors.py:270)。

Codex 参考入口/消费者定位：[Rust/core/src/session/turn.rs:217](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/turn.rs:217)；[Rust/codex-api/src/endpoint/responses_websocket.rs:288](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/codex-api/src/endpoint/responses_websocket.rs:288)；[Rust/core/src/client.rs:300](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/client.rs:300)。

已有记录：[AUDIT261205-CORE-010](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261204-LLM-01](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
已证Retry-After类型门控、取消ACK与旧response复用；完整provider矩阵仍待核。

未核分支：

- 429/5xx/capacity/网络/认证/协议错误各自重试预算。
- 首token前后失败、已执行工具、重复采样与用量去重。
- HTTP/SSE/WS回退、response_id绑定、取消排空后可复用条件。

## H19 取消、暂停、关闭与资源归属

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/app_server/service.py:9779](/Volumes/D/MiniCode/backend/app_server/service.py:9779)；[backend/ws/run_manager.py:1615](/Volumes/D/MiniCode/backend/ws/run_manager.py:1615)；[backend/agent/query_terminal.py:123](/Volumes/D/MiniCode/backend/agent/query_terminal.py:123)；[backend/agent/query_engine.py:339](/Volumes/D/MiniCode/backend/agent/query_engine.py:339)。

Codex 参考入口/消费者定位：[Rust/core/src/session/handlers.rs:62](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/handlers.rs:62)；[Rust/core/src/session/handlers.rs:315](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/handlers.rs:315)；[Rust/core/src/session/turn_suspension.rs:13](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/turn_suspension.rs:13)。

已有记录：[AUDIT261204-LLM-01](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
已证provider cancel复用；不外推到所有工具/子代理/进程收尾。

未核分支：

- admission/preflight/stream/tool/approval/compaction各取消点。
- suspend checkpoint 与真实终止、线程/树关闭。
- 后台任务、adapter/环境lease、遗留子进程、二次提交防护。

## H20 用户队列、steer 与异步问答

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/agent/turn_input.py:186](/Volumes/D/MiniCode/backend/agent/turn_input.py:186)；[backend/ws/durable_user_queue.py:84](/Volumes/D/MiniCode/backend/ws/durable_user_queue.py:84)；[backend/ws/run_manager.py:1615](/Volumes/D/MiniCode/backend/ws/run_manager.py:1615)；[backend/app_server/service.py:9699](/Volumes/D/MiniCode/backend/app_server/service.py:9699)。

Codex 参考入口/消费者定位：[Rust/core/src/session/turn_input.rs:242](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/turn_input.rs:242)；[Rust/core/src/session/input_queue.rs:130](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/input_queue.rs:130)。

已有记录：[AUDIT261204-QUEUE-01](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)；[AUDIT261205-CORE-011](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
旧queue接线及当前mailbox相位证据不能替代全部delivery mode核验。

未核分支：

- start-or-steer/start-if-idle/continue-if-idle/expected-turn。
- queue pause/reorder/cancel/promote、持久化与多窗口。
- request_user_input异步回复、空回复、工具输出输入、唤醒/阻塞。

## H21 压缩、预算与保留上下文

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/agent/context.py:843](/Volumes/D/MiniCode/backend/agent/context.py:843)；[backend/agent/async_compaction.py:57](/Volumes/D/MiniCode/backend/agent/async_compaction.py:57)；[backend/llm/native_compaction.py:19](/Volumes/D/MiniCode/backend/llm/native_compaction.py:19)；[backend/agent/journal_compaction.py:38](/Volumes/D/MiniCode/backend/agent/journal_compaction.py:38)。

Codex 参考入口/消费者定位：[Rust/core/src/compact.rs:155](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/compact.rs:155)；[Rust/core/src/compact_remote_v2.rs:147](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/compact_remote_v2.rs:147)；[Rust/core/src/session/async_compaction.rs:54](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/async_compaction.rs:54)。

已有记录：[AUDIT261205-CORE-007](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261204-W8RS1-14](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[HARNESS-RETAIN-CLIENT-TOOL-OUTPUTS](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[HARNESS-RETAIN-CLIENT-DEVELOPER-MESSAGES](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
已有具体保留字段、邮件交付、回合末阈值证据；所有compact/install/replay路径未对完。

未核分支：

- 前置/中途/回合末/手动/异步阈值和实际模型窗口。
- local/remote-v2/model fallback、媒体与用户/开发者/tool保留。
- 并发新输入候选失效、取消、重试、journal安装和恢复。

## H22 恢复、分叉与历史重建

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/app_server/service.py:6520](/Volumes/D/MiniCode/backend/app_server/service.py:6520)；[backend/app_server/service.py:6735](/Volumes/D/MiniCode/backend/app_server/service.py:6735)；[backend/agent/query_recovery.py:83](/Volumes/D/MiniCode/backend/agent/query_recovery.py:83)；[backend/agent/context.py:7070](/Volumes/D/MiniCode/backend/agent/context.py:7070)。

Codex 参考入口/消费者定位：[Rust/core/src/session/rollout_reconstruction.rs:191](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/rollout_reconstruction.rs:191)；[Rust/app-server/src/request_processors/thread_processor.rs:620](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/app-server/src/request_processors/thread_processor.rs:620)；[Rust/core/src/agent/control/resume.rs:14](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/agent/control/resume.rs:14)。

已有记录：[AUDIT261204-STATE-02](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)；[AUDIT261205-CORE-012](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
旧resume参数与当前native message快照局部有证据；rollout完整契约仍未完成。

未核分支：

- excludeTurns/history/分页/attach/ephemeral/thread source。
- 模型、权限、环境、工具、memory、goals继承/隔离。
- 取消/崩溃checkpoint、悬挂tool、分叉ID与原生item身份。

## H23 回滚、撤销、重置与删除

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/app_server/service.py:7082](/Volumes/D/MiniCode/backend/app_server/service.py:7082)；[backend/app_server/service.py:7141](/Volumes/D/MiniCode/backend/app_server/service.py:7141)；[backend/conversations/repository.py:152](/Volumes/D/MiniCode/backend/conversations/repository.py:152)。

Codex 参考入口/消费者定位：[Rust/app-server/src/request_processors/thread_processor.rs:697](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/app-server/src/request_processors/thread_processor.rs:697)；[Rust/core/src/session/handlers.rs:381](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/handlers.rs:381)。

已有记录：[AUDIT261204-STATE-01](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)。
旧STATE-01列出污染、未读、摘要与广播；本批仅作为历史审计导航。

未核分支：

- 历史截断与状态、usage、queue、memory污染同步。
- 运行中回滚/关闭/删除竞争、artifact/attachments清理。
- 多端广播、原子提交失败恢复、保留原草稿与用户文件。

## H24 多代理创建、继承与执行

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/tools/collaboration_tools.py:240](/Volumes/D/MiniCode/backend/tools/collaboration_tools.py:240)；[backend/tools/subagent_runtime.py:10](/Volumes/D/MiniCode/backend/tools/subagent_runtime.py:10)；[backend/agent/runtime.py:315](/Volumes/D/MiniCode/backend/agent/runtime.py:315)；[backend/agents/loader.py:43](/Volumes/D/MiniCode/backend/agents/loader.py:43)。

Codex 参考入口/消费者定位：[Rust/core/src/agent/control/spawn.rs:43](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/agent/control/spawn.rs:43)；[Rust/core/src/agent/child_config.rs:54](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/agent/child_config.rs:54)；[Rust/core/src/session/multi_agents.rs:16](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/multi_agents.rs:16)。

已有记录：[AUDIT261204-TOOLS-12](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)；[AUDIT261204-W11RPC-12](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
V1/V2工具与环境继承局部问题已记；未覆盖所有子代理来源和父子状态。

未核分支：

- V1/V2/角色/模型/服务等级、full/none历史继承。
- depth/count/budget/capacity、并发spawn与发布。
- 父子权限、环境/技能/记忆、取消树、resume/close/idle唤醒。

## H25 协作消息、通知与采样确认

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/agent/mailbox_delivery.py:625](/Volumes/D/MiniCode/backend/agent/mailbox_delivery.py:625)；[backend/agent/mailbox_delivery.py:1006](/Volumes/D/MiniCode/backend/agent/mailbox_delivery.py:1006)；[backend/agent/turn_input.py:104](/Volumes/D/MiniCode/backend/agent/turn_input.py:104)。

Codex 参考入口/消费者定位：[Rust/core/src/agent/control/mailbox.rs:36](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/agent/control/mailbox.rs:36)；[Rust/core/src/session/input_queue.rs:130](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/input_queue.rs:130)；[Rust/core/src/agent/control/completion.rs:27](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/agent/control/completion.rs:27)。

已有记录：[AUDIT261205-CORE-007](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261205-CORE-011](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
未采样邮件压缩/continued-turn阶段已有具体差距；跨会话通知全链未完成。

未核分支：

- durable delivery/ack与真实模型采样确认。
- partial/progress/final、当前/下一turn阶段。
- 去重、旧incarnation、压缩保留、后台wake、wait/interrupt与用户steer。

## H26 目标生命周期与自动续轮

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/services/goal_runtime.py:125](/Volumes/D/MiniCode/backend/services/goal_runtime.py:125)；[backend/tools/goal_tools.py:68](/Volumes/D/MiniCode/backend/tools/goal_tools.py:68)；[backend/ws/handler.py:1543](/Volumes/D/MiniCode/backend/ws/handler.py:1543)；[backend/app_server/service.py:7970](/Volumes/D/MiniCode/backend/app_server/service.py:7970)。

Codex 参考入口/消费者定位：[Rust/ext/goal/src/extension.rs:54](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/ext/goal/src/extension.rs:54)；[Rust/ext/goal/src/runtime.rs:26](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/ext/goal/src/runtime.rs:26)；[Rust/ext/goal/src/accounting.rs:20](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/ext/goal/src/accounting.rs:20)。

已有记录：[AUDIT261204-GOAL-01](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)；[AUDIT261205-SVC-012](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-services/ISSUES.md)。
旧AppServer续轮和当前plan扣预算有证据；goal状态矩阵仍待核。

未核分支：

- create/update/clear/pause/blocked/resume的用户授权边界。
- token/wall-clock/plan/review/sidecall计费。
- 自动续轮、队列优先级、外部更新steer、archive/delete与附件清理。

## H27 长期记忆读取、抽取、合并与遗忘

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/memory/generation.py:186](/Volumes/D/MiniCode/backend/memory/generation.py:186)；[backend/memory/job_store.py:215](/Volumes/D/MiniCode/backend/memory/job_store.py:215)；[backend/memory/consolidation_agent.py:72](/Volumes/D/MiniCode/backend/memory/consolidation_agent.py:72)；[backend/memory/pollution.py:93](/Volumes/D/MiniCode/backend/memory/pollution.py:93)。

Codex 参考入口/消费者定位：[Rust/memories/write/src/start.rs:24](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/memories/write/src/start.rs:24)；[Rust/memories/write/src/phase1.rs:54](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/memories/write/src/phase1.rs:54)；[Rust/memories/write/src/phase2.rs:50](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/memories/write/src/phase2.rs:50)；[Rust/ext/memories/src/extension.rs:27](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/ext/memories/src/extension.rs:27)。

已有记录：[AUDIT261206-MEM-B01-001](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/continuation-2026-12-06-b01/backend-core/ISSUES.md)；[AUDIT261204-MEM-01](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)；[AUDIT261204-MEM-02](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/continuation-2026-12-06-b01/backend-core/ISSUES.md)；[AUDIT261204-MEM-03](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)。
B01 4例只证claim前截断；10全文文件均read-not-compared，不代表整个memory完成。

未核分支：

- use/generate/ephemeral/mode/dual-write捕获与真实消费者。
- age/idle/成功claim预算、重试/租约、phase2原子发布。
- pollution、fork/revert、citation使用、forget/reset/read、全部模板。

## H28 实时语音会话、委托与恢复

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/realtime/runtime.py:127](/Volumes/D/MiniCode/backend/realtime/runtime.py:127)；[backend/realtime/session.py:691](/Volumes/D/MiniCode/backend/realtime/session.py:691)；[backend/realtime/transport.py:146](/Volumes/D/MiniCode/backend/realtime/transport.py:146)；[backend/app_server/turn_bridge.py:6056](/Volumes/D/MiniCode/backend/app_server/turn_bridge.py:6056)。

Codex 参考入口/消费者定位：[Rust/core/src/realtime_conversation.rs:187](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/realtime_conversation.rs:187)；[Rust/core/src/realtime_conversation/sideband.rs:30](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/realtime_conversation/sideband.rs:30)；[Rust/core/src/realtime_conversation/existing_call.rs:26](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/realtime_conversation/existing_call.rs:26)。

已有记录：[AUDIT261205-CORE-018](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261205-CORE-019](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
现有8例隔离TCP证据限定V2 truncate及V3 existingCall停止/重连；真实通话/UI未跑。

未核分支：

- V1/V2/V3、普通WS/WebRTC/existingCall选路。
- 输入/输出音频与文本、item时长、打断/结束。
- backend delegation/turn queue/BEM、voice目录、断线恢复及账户隔离。

## H29 终端进程、stdin 与后台任务

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/tools/command_tool.py:1687](/Volumes/D/MiniCode/backend/tools/command_tool.py:1687)；[backend/tools/monitor_tool.py:611](/Volumes/D/MiniCode/backend/tools/monitor_tool.py:611)；[backend/terminal/manager.py:417](/Volumes/D/MiniCode/backend/terminal/manager.py:417)；[backend/terminal/executor_runner.py:63](/Volumes/D/MiniCode/backend/terminal/executor_runner.py:63)。

Codex 参考入口/消费者定位：[Rust/core/src/tools/handlers/unified_exec/exec_command.rs:51](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tools/handlers/unified_exec/exec_command.rs:51)；[Rust/core/src/tools/handlers/unified_exec/write_stdin.rs:45](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tools/handlers/unified_exec/write_stdin.rs:45)；[Rust/core/src/unified_exec/process_manager.rs:129](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/unified_exec/process_manager.rs:129)。

已有记录：[AUDIT261205-CORE-006](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261205-CORE-002](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261204-TOOLS-04](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)；[AUDIT261204-TOOLS-08](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)；[AUDIT261204-TOOLS-09](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)。
增量输出与并发分类有当前证据；shell snapshot/env/池容量旧核销待按版本复核。

未核分支：

- PTY/pipe、shell启动/快照、env/cwd/超时。
- session ID所有权、stdin审批、增量读取/截断/backpressure。
- 并发容量/LRU、exit/status、取消进程树、重连与shutdown清理。

## H30 Code Mode / Node REPL 嵌套工具执行

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/agent/code_execution.py:58](/Volumes/D/MiniCode/backend/agent/code_execution.py:58)；[backend/agent/code_execution_vm.js:683](/Volumes/D/MiniCode/backend/agent/code_execution_vm.js:683)；[backend/tools/code_execution.py:239](/Volumes/D/MiniCode/backend/tools/code_execution.py:239)；[backend/agent/nested_tool_events.py:45](/Volumes/D/MiniCode/backend/agent/nested_tool_events.py:45)。

Codex 参考入口/消费者定位：[Rust/core/src/tools/code_mode/response_adapter.rs:11](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tools/code_mode/response_adapter.rs:11)；[Rust/core/src/tools/router.rs:169](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tools/router.rs:169)；[Rust/core/src/tools/parallel.rs:161](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tools/parallel.rs:161)。

已有记录：[AUDIT261205-CORE-014](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261204-TOOLS-01](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)；[AUDIT261204-TOOLS-05](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)；[AUDIT261204-TOOLS-06](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)；[AUDIT261204-TOOLS-07](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)。
已证取消后store仍可见；pragma/notify/wait等旧记录不能代替完整VM与NodeREPL比较。

未核分支：

- cell生命周期、yield/wait/notify/exit/abort。
- store/load提交边界、对象/schema/图片/音频序列化。
- 嵌套工具并发与审批、关闭清理、NodeREPL重置及环境绑定。

## H31 持久化、事件序列与唯一终态

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/agent/query_terminal.py:53](/Volumes/D/MiniCode/backend/agent/query_terminal.py:53)；[backend/agent/turn_kernel.py:115](/Volumes/D/MiniCode/backend/agent/turn_kernel.py:115)；[backend/agent/runtime.py:315](/Volumes/D/MiniCode/backend/agent/runtime.py:315)；[backend/ws/event_outbox.py:49](/Volumes/D/MiniCode/backend/ws/event_outbox.py:49)；[backend/conversations/public_projection.py:1349](/Volumes/D/MiniCode/backend/conversations/public_projection.py:1349)。

Codex 参考入口/消费者定位：[Rust/core/src/session/mod.rs:1191](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/mod.rs:1191)；[Rust/core/src/session/rollout_reconstruction.rs:212](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/rollout_reconstruction.rs:212)；[Rust/core/src/tasks/mod.rs:718](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tasks/mod.rs:718)。

已有记录：[AUDIT261205-CORE-009](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261205-CORE-012](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
公开投影/outbox有并发WIP，本索引只定位；已知item/快照子项不代表durability全链完成。

未核分支：

- run/turn/item ID与seq、journal先写/后发。
- terminal CAS、cleanup pending、重复done/失败/取消。
- 断线replay、后台恢复、投影重建、WIP变化后的SHA复核。

## H32 附件、图像、音频与模型输入整形

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/agent/attachment_policy.py:31](/Volumes/D/MiniCode/backend/agent/attachment_policy.py:31)；[backend/llm/responses_input.py:220](/Volumes/D/MiniCode/backend/llm/responses_input.py:220)；[backend/agent/context.py:843](/Volumes/D/MiniCode/backend/agent/context.py:843)；[backend/app_server/turn_bridge.py:2125](/Volumes/D/MiniCode/backend/app_server/turn_bridge.py:2125)。

Codex 参考入口/消费者定位：[Rust/core/src/image_preparation.rs:33](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/image_preparation.rs:33)；[Rust/core/src/session/file_audio.rs:25](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/file_audio.rs:25)；[Rust/protocol/src/models.rs:907](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/protocol/src/models.rs:907)。

已有记录：[AUDIT261205-CORE-001](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)。
当前动态媒体缺口不等于普通附件路径缺陷；其余真实消费者待核。

未核分支：

- 本地/dataURL/远程引用与访问权限。
- 图文顺序、音频转写/输入能力、token预算。
- 压缩/恢复保留、artifact ownership、失败占位及上传生命周期。

## H33 扩展、历史笔记、侧聊与 thread/sample

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/agent/history_notes.py:52](/Volumes/D/MiniCode/backend/agent/history_notes.py:52)；[backend/agent/side_conversation.py:122](/Volumes/D/MiniCode/backend/agent/side_conversation.py:122)；[backend/ws/thread_sample.py:78](/Volumes/D/MiniCode/backend/ws/thread_sample.py:78)；[backend/agent/extension_actions.py:50](/Volumes/D/MiniCode/backend/agent/extension_actions.py:50)。

Codex 参考入口/消费者定位：[Rust/ext/history-notes/src/extension.rs:227](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/ext/history-notes/src/extension.rs:227)；[Rust/app-server/src/thread_sample.rs:75](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/app-server/src/thread_sample.rs:75)；[Rust/context-fragments/src/side_conversation.rs:65](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/context-fragments/src/side_conversation.rs:65)。

已有记录：无可用于关闭整链的具体问题验收；入口证据及原 READ_LOG 仅作继续追踪起点。
现有core READ_LOG批26有分支阅读证据；没有可据此关闭整链的issue/验收结论。

未核分支：

- notes读写/原生加密媒体、采样捕获边界。
- extension生命周期/权限/模型上下文/嵌套事件。
- side conversation归属、thread/sample注入/usage/取消/工具保留。

## H34 计划、Review 与最终答复继续

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/agent/plans.py:205](/Volumes/D/MiniCode/backend/agent/plans.py:205)；[backend/agent/final_answer_runtime.py:15](/Volumes/D/MiniCode/backend/agent/final_answer_runtime.py:15)；[backend/app_server/turn_bridge.py:3331](/Volumes/D/MiniCode/backend/app_server/turn_bridge.py:3331)；[backend/agent/turn_diff_tracker.py:68](/Volumes/D/MiniCode/backend/agent/turn_diff_tracker.py:68)。

Codex 参考入口/消费者定位：[Rust/core/src/tasks/review.rs:36](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/tasks/review.rs:36)；[Rust/core/src/session/turn.rs:217](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/turn.rs:217)；[Rust/core/src/turn_diff_tracker.rs:49](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/turn_diff_tracker.rs:49)。

已有记录：[AUDIT261205-CORE-011](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/ISSUES.md)；[AUDIT261205-SVC-012](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-services/ISSUES.md)。
仅Stop继续与plan goal预算有已确认子项；plan/review完整流程待核。

未核分支：

- plan权限、文件owner、resume/fork复制。
- review任务准入、输出schema、worktree/diff聚合。
- final/end_turn=false/Stop阻塞继续与done、失败/取消回收。

## H35 自动输入、定时任务与后台唤醒

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/services/scheduler_service.py:15](/Volumes/D/MiniCode/backend/services/scheduler_service.py:15)；[backend/tasks/scheduler.py:65](/Volumes/D/MiniCode/backend/tasks/scheduler.py:65)；[backend/ws/run_manager.py:1446](/Volumes/D/MiniCode/backend/ws/run_manager.py:1446)；[backend/app_server/service.py:7970](/Volumes/D/MiniCode/backend/app_server/service.py:7970)。

Codex 参考入口/消费者定位：[Rust/core/src/session/turn_input.rs:298](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/turn_input.rs:298)；[Rust/core/src/session/handlers.rs:525](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/session/handlers.rs:525)；[Rust/ext/goal/src/steering.rs:49](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/ext/goal/src/steering.rs:49)。

已有记录：[AUDIT261204-QUEUE-01](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)；[AUDIT261204-GOAL-01](/Volumes/D/MiniCode/output/parity-audit-2026-12-04-6553db59/ISSUES.md)。
旧queue/goal自动调度只作导航；定时/通知/agent wake未独立完成。

未核分支：

- heartbeat/automation/goal/mailbox不同trigger来源。
- 用户输入优先、暂停、空input和idle-only。
- 进程重启补偿、重复调度/取消、归档删除、预算和通知。

## H36 外部原生代理绑定与旁路

**状态：needs-validation。**

MiniCode 入口/消费者定位：[backend/ws/agent_runner.py:4328](/Volumes/D/MiniCode/backend/ws/agent_runner.py:4328)；[backend/official_agents/session_runner.py:75](/Volumes/D/MiniCode/backend/official_agents/session_runner.py:75)；[backend/official_agents/codex_runtime.py:233](/Volumes/D/MiniCode/backend/official_agents/codex_runtime.py:233)；[backend/official_agents/session_store.py:15](/Volumes/D/MiniCode/backend/official_agents/session_store.py:15)。

Codex 参考入口/消费者定位：[Rust/core/src/codex_thread.rs:549](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/core/src/codex_thread.rs:549)；[Rust/app-server/src/request_processors/turn_processor.rs:543](/Volumes/D/MiniCode/.tmp/codex-src/codex-rs/app-server/src/request_processors/turn_processor.rs:543)。

已有记录：无可用于关闭整链的具体问题验收；入口证据及原 READ_LOG 仅作继续追踪起点。
本批实读WS在official binding命中时调用独立runner后return；不能计入共享QueryEngine覆盖。Rust定位仅供Codex binding对照，其它代理需各自参考。

未核分支：

- Codex/Claude/Cursor/Pi/ACP/OpenCode各绑定的实际协议。
- 审批、流事件、persist native session ID、恢复/分叉。
- 取消/关闭、权限传递、模型配置与MiniCode状态投影；AppServer是否有相同旁路待核。

## 本批验证与后续出口

仅验证定位文件/符号存在、JSON 结构、所有记录状态、实际读取范围不越界、报告 ID 可追溯，以及源文件 SHA。没有模型请求、产品修改、用户数据读取、全项目构建或新行为探针。B01 既有四例探针是特定记忆调度证据，不升级本索引任何整链状态。

下一步应在这些入口下继续逐文件/逐分支对照，新增证据写各自责任域；确认缺口去重入 issue，完成条件仍按 AUDIT_PLAN。此索引不替代 scope-manifest、coverage 或具体报告，36 也不是最终链数上限。
