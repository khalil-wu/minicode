# Backend core 对齐审计（持续进行）

基线：`5fa092081aec7786d25860deb4340742090954b2`，分支 `codex/wave44-dec1-parity-fixes-20261204`；结论基于当前工作树，逐文件 SHA-256 见 `coverage.jsonl`。此次仅写审计文档，未修改产品。CORE-001..005 尚未完整动态复现；CORE-006、旧 HOOKS-01 cwd 与 TOOLS-10 shell拦截子项完成生产辅助函数探针，未运行真实终端、hook 子进程或文件补丁。下列不能代表整个责任域的未处理总数。

## 未处理问题

- [ ] `[AUDIT261205-CORE-001]` [P2] 动态工具返回的图文顺序被重排，音频不进入模型原始结果，完成事件丢弃媒体内容。
- [ ] `[AUDIT261205-CORE-002]` [P2] 动态工具、规范 exec_command 与写入型 write_stdin 被当作独占操作，独立调用无法按 Codex 并发契约执行。

- [ ] `[AUDIT261205-CORE-003]` [P2] 动态工具漏标第三方，绕过 Code Mode Only 严格延期与命名空间覆盖规则。
- [ ] `[AUDIT261205-CORE-004]` [P2] 注册动态命名空间时丢弃 description，模型永远收到空的命名空间说明。
- [ ] `[AUDIT261205-CORE-005]` [P2] 动态工具执行使用正确命名空间，但实时及恢复后的 ThreadItem 丢失工具身份，桌面专属呈现匹配失败。
- [ ] `[AUDIT261205-CORE-006]` [P2] 规范 write_stdin 重复返回已读终端输出，没有参考的增量消费语义。
- [ ] `[AUDIT261205-CORE-007]` [P2] 未经常规模型采样的子代理完成/进度通知在前置压缩中被过滤，下一请求仍据旧 delivered ID 确认消费。
- [ ] `[AUDIT261205-CORE-008]` [P2] Responses content_filter 被当作终态，缺少参考的安全指导后继续回复分支；没有网页批可隔离时无法解释限制或继续无关授权任务。
- [ ] `[AUDIT261205-CORE-009]` [P2] 两个独立且已完成的无phase Responses助手消息被合并到第一item，第二消息身份丢失，最终答案选择变为两条拼接。
- [ ] `[AUDIT261205-CORE-010]` [P2] Responses容量错误未遵循仅有Retry-After才重试的类型/来源门控：policy_capacity_unavailable降为NETWORK，busy文案又可冒充header。
- [ ] `[AUDIT261205-CORE-011]` [P2] final message完成后因阻塞Stop Hook或end_turn=false继续回合时，mailbox仍停在NEXT_TURN，本回合后续采样跳过已排队的协作邮件。
- [ ] `[AUDIT261205-CORE-012]` [P2] end_turn=false保留的原生Responses message在快照导出和导入时均被白名单剔除，恢复后退化为无原生item身份的文本消息。
- [ ] `[AUDIT261205-CORE-013]` [P2] 回合内已刷新技能目录后，steer 激活仍使用 runtime 构造时的旧 manager，已禁用技能仍注入、刚启用技能无法激活。
- [ ] `[AUDIT261205-CORE-014]` [P2] Code Mode 的 store 写入在脚本完成前就进入会话共享存储，取消脚本后也保留，后续cell能读到未提交/已取消的值。
- [ ] `[AUDIT261205-CORE-015]` [P3] 命令活动目录名只取末段，未跳过 src/build/dist/node_modules，列表/搜索标题显示通用目录而丢失参考保留的所属项目名称。

- [ ] `[AUDIT261205-CORE-016]` [P2] auto_review.timeout_ms 已解析但审查总截止时间固定90秒；20ms配置仍在100ms模型响应后批准，0也未关闭审查截止时间。

- [ ] `[AUDIT261205-CORE-017]` [P2] gpt-6.1-terra缺少请求能力目录，已配置的verbosity和priority档位在真实主/侧Responses请求中被静默丢弃；基础模型上下文目录已修。

- [ ] `[AUDIT261205-CORE-018]` [P2] V2语音打断仅停本地播放，未按当前音频item及累积时长向上游发conversation.item.truncate。
- [ ] `[AUDIT261205-CORE-019]` [P2] V3 existingCall旁路停止错误发送session.close，短暂断线立即终结且无同call重连。

## 旧项重开（不计入净新项）

- [ ] `[AUDIT261204-W11RPC-11]` [P2] 仅补model_catalog_json归属/移除子项：一个项目加载的目录写入进程全局，无目录的其他项目及删除配置后的本项目仍使用其上下文窗口；真实预算、runtime、adapter与草稿选择一起串用。

- [ ] `[AUDIT261204-W8RS1-03]` [P2] 仅补GCP credentialFile运行时消费者：所选文件已存入配置但认证命令未收到GOOGLE_APPLICATION_CREDENTIALS覆盖，真实主/侧请求仍使用环境凭据或默认ADC；其他云向导/恢复通知不重开。

- [ ] `[AUDIT261204-W4LM-07]` [P2] 仅补PAC按目标URL执行子项：当前正则抓取脚本首个PROXY字面量，对应另一代理和DIRECT的合法分支仍发往首个代理；静态PAC等已修子项不重开。

- [ ] `[AUDIT261204-W10APP-02]` [P3] 仅补sender证据预算子项：900字节预算误按字符计算，中文/emoji及配对助手上下文超预算仍完整进入真实reviewer输入；不重开来源认证P1。

- [ ] `[AUDIT261204-W8RS1-16]` [P2] 仅补circuit_break_action消费者：省略/default仍写strict专属too_many_denials结构错误并进入父代理错误通知；其余5项不据此重开。

- [ ] `[AUDIT261204-HOOKS-01]` [P2] 仅重开 tool_cwd 子项：shell 调用者先剥离 cwd/workdir，manager 的 TOOL_CWD 修复无法收到真实值；matcher 与异步并发子项不据此重开。
- [ ] `[AUDIT261204-W10HRS-02]` [P2] 仅重开规范 exec_command 的同调用沙箱拒绝重试子项：两处调度/重试门控只认 run_command；不据此重开 NeedsHumanApproval 护栏。
- [ ] `[AUDIT261204-W10HRS-03]` [P2] 仅重开 AppServer 规范 exec_command 的 acceptForSession 缓存子项：核心命令审批键只为 run_command 构造，exec_command 永远跳过缓存读写。
- [ ] `[AUDIT261204-W11RPC-12]` [P2] 仅重开 SubagentThreadEnvironments 子项：configured_snapshot_now 是活动 snapshot 的别名，线程环境配置更新未发布到独立继承绑定。
- [ ] `[AUDIT261204-TOOLS-10]` [P2] 仅重开 shell apply_patch 拦截功能子项：exec_command/run_command 都读取 FrozenExecCommand 不存在的 resolved_profile，进入补丁执行前即抛 AttributeError。
- [ ] `[HARNESS-RETAIN-CLIENT-TOOL-OUTPUTS]` [P2] 重开 AppServer retain=true 到原生压缩保留的字段链：入口未设 client_authored；SDK tool-role 合法无 call_id 输出还会被通用历史修复剔除。
- [ ] `[HARNESS-RETAIN-CLIENT-DEVELOPER-MESSAGES]` [P2] 重开客户端 developer 保留的入口与持久化子项：注入只标 content_metadata，压缩器检查独立字段；正确 SDK 字段又在 export/load 丢失。

- [ ] `[AUDIT261204-W8RS1-14]` [P2] 仅重开回合末压缩阈值运行时子项：配置与状态计算已有，但完成回复后的调用链不消费该阈值；互参 W6BE1-06，不重复计数。
- [ ] `[AUDIT261204-W5AG2-03]` [P2] 仅续证记忆引用隐藏子项：完整 citation 开标签后的正文不能解析时，闭合/EOF 两条路径仍将控制标签投为公开回答；有效引用与其他已修状态机子项保持通过。
- [ ] `[AUDIT261204-LLM-01]` [P2] 仅续证 WebSocket 取消复用子项：收到 accepted 就归还连接，未等待旧 response 完成且不校验 ACK 的 response_id；下一请求读取旧回答及用量。

## AUDIT261205-CORE-001

**优先级校准**：P2。已确认特定多模态动态返回受损，尚未证明全局阻断；此前首稿 P1 缺少足够严重性证据，已纠正。

**状态：源码确认，待修复；未动态验证。**

**触发条件**：AppServer 客户端注册动态工具，响应 `item/tool/call` 的 `contentItems` 为 `[inputText(A), inputImage(有效 data URL), inputText(B)]`，或包含有效 `inputAudio` data URL。只用有效 data URL 即可触发；不依赖远程图片 URL。

**参考期望**：`.tmp/codex-src/codex-rs/core/src/tools/handlers/dynamic.rs:161–172` 按原顺序把每个结果转为模型内容；`:245–275` 的 `DynamicToolCallItem.content_items` 完整保留客户端响应。`protocol/src/models.rs:2389–2407` 分别转换文本、图片、音频；`protocol/src/dynamic_tools.rs:60–75` 定义三种合法响应块。图片/音频之后可以经过各自准备流程，但原始完成项不会退化为纯文本。

**当前行为与调用链**：

1. `backend/app_server/turn_bridge.py:4032–4058` 注册 `_DynamicClientTool`，`:2792–2825` 把顺序列表分拆成 `text_parts`、`images`、`audios`，文本合并为 `A\nB`，没有设置已有的 `native_tool_output` 通道。
2. `backend/agent/context.py:4655–4759` 保存 `content` 和单独 `images`；`:4744–4759` 未保留音频或原始动态 `contentItems`。
3. `backend/llm/responses_input.py:201–225` 固定先放合并文本，再放所有图片，模型收到 `[inputText(A\nB), inputImage]`，改变图文相邻关系。其 `:163–169` 已有原生顺序输出通路，但动态工具没有使用。
4. `backend/agent/tool_execution.py:2662–2682` 将直接调用的音频转成播放附件和“not transcribed”提示，不能替代参考实现中的模型原始音频输出。
5. `backend/app_server/turn_bridge.py:1286–1300` 对终态 `dynamicToolCall` 一律从字符串 `output` 重建纯 `inputText`，完成通知和据此保存的 item 不再包含图片/音频。

**根因及用户影响**：通用 `ToolResult(content, images, audios)` 在适配动态工具时抹掉有序内容列表，后续模型与 AppServer 投影也没有保留原始值。交错图文关联错误，音频只留播放提示，客户端无法从完成项恢复返回的媒体。

**桌面消费者补证**：参考 `.tmp/codex-desktop-reference-26.1120.50957-30866/webview/assets/async/484210.59c085e774.js:1`（字符偏移 57200–59400）先调用 `ensureConversationHistoryLoaded(...,{force:true})`，然后遍历恢复的 item；成功 `dynamicToolCall` 的 `contentItems` 中每个 `inputImage` 被以 `${item.id}:${index}` 加入历史图片集合，供文档图片再利用；查不到所引用图片时抛出 `An image used by this document is no longer available in the conversation`。因此完成项丢图会影响实际历史媒体消费，不只是字段外形不同。该调用链为静态证明，未声称已经在真机复现错误。

**边界纠正**：参考 `core/src/image_preparation.rs:343–352,393–401` 同样不支持远程 HTTP(S) 图片直接送入模型；本问题不声称远程图片在 Codex 中可直接使用。MiniCode 对非 data URL 静默跳过与参考占位行为不同，但不是本条成立前提。

**去重**：旧 `AUDIT261204-PROTO-01` / 报告 03 只登记动态工具注册与 `item/tool/call` 桥接缺失；旧 `AUDIT261204-W11RPC-05` / 报告 70、86、87 登记目录替换、resume/fork 刷新、取消绑定和 deferLoading。均未包含“响应块顺序、模型音频及完成项媒体保真”的触发条件和验收；不重复旧 ID，也不据此推翻其他已完成条目。

**验收**：同一响应的文本/图片/音频顺序在模型原始输出与 `item/completed` 中保持，媒体准备失败有参考一致的占位；纯文本、失败响应、取消响应及恢复后的 item 都保留各自契约。

## AUDIT261205-CORE-002

**状态：源码确认，待修复；未动态验证。**

**触发条件**：一次模型响应提交两个独立动态客户端工具调用；第一个客户端响应持续等待。也适用于 Code Mode 同时请求多个动态工具。

**参考期望**：`core/src/tools/handlers/dynamic.rs:87–90` 的 `supports_parallel_tool_calls()` 明确为 `true`；`core/src/tools/parallel.rs:291–307` 为其获取共享读锁，允许第二个动态请求在第一个未返回时派发。

**当前行为与调用链**：

1. `backend/app_server/turn_bridge.py:2724–2745` 的 `_DynamicClientTool` 设置 `read_only = False`，没有单独并发契约。
2. `backend/tools/base.py:904–912,948–956` 默认 `is_concurrency_safe()` 回落到 `is_read_only()`，得到 `False`。
3. `backend/agent/tool_batch_execution.py:196–230` 每个不安全调用成为独立串行批次；`backend/agent/streaming_tool_execution.py:89–100,200–203` 把动态调用设为 `_write`，下一调用必须等待它结束。
4. `backend/agent/tool_execution.py:753–760,1268–1273` 的共享执行边界仍用 `is_read_only()` 获取锁；`backend/agent/tool_execution_gate.py:40–59` 的 False 路径等待所有读写退出并独占。因此仅修改 batch 分类仍不能修复 Code Mode 或直接执行路径。

**根因及用户影响**：把工具是否有副作用与参考实现的“允许并行”契约绑定在一起，动态工具没有复刻参考显式并发声明。独立客户端请求被慢调用阻塞，Promise.all 无法达到参考并发行为。

**去重**：旧动态工具条目 PROTO-01、W11RPC-05 与报告 86/87 未审查该调度契约；报告 62 的通用只读调度项没有覆盖 `DynamicToolHandler.supports_parallel_tool_calls = true`。对旧总账及分域/Gate 报告搜索动态工具的并行/并发/串行描述，未发现相同问题。

**验收**：两个动态请求在任一响应完成前均已发往客户端；流式、非流式、Code Mode 同时通过；仍保持参考定义的真正独占工具顺序与取消收尾。

**同根因续证：规范 Unified Exec 也受影响。** `core/src/tools/handlers/unified_exec/exec_command.rs:125–127` 与 `write_stdin.rs:56–58` 均明确 `supports_parallel_tool_calls() == true`，不根据命令是否只读或 stdin 是否为空改变并发能力。MiniCode `backend/tools/command_tool.py:458–459` 的父类 is_read_only 恒 False，ExecCommandTool 沿用它；`backend/tools/monitor_tool.py:575–579` 则仅为空 chars 返回 True。两者落到同一 BaseTool.is_concurrency_safe 与执行 gate，独立规范命令、向不同终端发送非空输入都会被串行化。生产 `batch_tool_calls` 探针用两个规范 `exec_command({cmd:"pwd"})` 得到两个单元素 False 批次；这证明生产分类器结果，尚未模拟真实并发进程。此前状态“未动态验证”指完整动态执行，不含此辅助函数探针。

**扩展验收与去重**：同一并发契约应覆盖动态工具、exec_command及向不同会话写入的write_stdin；同一终端交互仍须保留其进程内锁。旧TOOLS-09处理进程池容量/MRU/LRU，W8RS1-09处理规范工具schema/PTY；它们不覆盖模型工具派发并发能力。这里复用CORE-002，避免按每个受影响工具重复计数。


## AUDIT261205-CORE-003

**状态：源码确认，待修复；未动态验证。**

**触发条件**：有效模式为 `code_mode_only` 且启用 `code_mode_only_strict_3p_tools`，客户端提供动态工具。分别考察普通 namespace、`code_mode.direct_only_tool_namespaces` 中的 namespace 和 `excluded_tool_namespaces` 中的 namespace。

**参考期望**：`core/src/tools/handlers/dynamic.rs:181–183` 把动态工具标为第三方；`core/src/tools/spec_plan.rs:221–227,635–657` 在命名空间覆盖之后强制所有合格第三方工具为 `Deferred`；`:1005–1011` 即便命中 excluded namespace，也保留严格模式下第三方 exec 路由。参考测试 `core/src/tools/spec_plan_strict_third_party_tests.rs:22–101` 明确包含三种动态 namespace 和无 namespace 工具，断言不直接可见、不预先写入 exec schema、仍可经 exec 调用。

**当前行为与调用链**：`backend/app_server/turn_bridge.py:2724–2745` 的动态类及其 `ToolSpec` 都未设置 `third_party`；`backend/tools/base.py:674`、`backend/tools/contracts.py:59` 默认 False；`backend/tools/catalog.py:37–54` 只在实例已标 True 时补充该值。因此 `backend/agent/tool_schema_derivation.py:274–283` 虽正确开启严格策略，`backend/tools/toolsets.py:473–475,505–506,525–530` 的第三方分支对动态工具全部不生效。普通动态工具可被预先写入 exec 目录（`backend/tools/registry.py:729–730,754–761` eager_only 只排除 third_party）；direct_only 的动态工具保持直接可见且不在 exec 中；excluded namespace 动态工具则失去 exec 路由。

**根因及用户影响**：动态运行时没有复刻参考 `is_third_party_tool()`，通用策略使用了错误的工具身份。严格模式下工具 schema 的加载时机和入口错误，配置命名空间覆盖时可把本应可搜索并经 exec 调用的客户端工具完全隐藏。

**去重**：PROTO-01/W11RPC-05 及报告 86/87 仅涉及注册/刷新/deferLoading，TOOLS-01 是 Code Mode 名称、Freeform 签名及 MCP 类型。旧 12-04 分域/Gate 总账和 12-01 总账未发现 strict_3p/strict_third_party 动态工具身份条件，作为净新项登记。

**验收**：移植参考测试中的三类 namespace 与 plain dynamic tool，严格模式下均强制延期、从 eager exec 说明剔除、仍保留 exec 路由；直接/普通 Code Mode 下该标记不改变既有曝光选择；真正 hidden/denied 项不得复活。

## AUDIT261205-CORE-004

**状态：源码确认，待修复；未动态验证。**

**触发条件**：`thread/start`、resume 或动态替换提供 canonical namespace，例如 `{type:"namespace",name:"calendar",description:"Read events from the user's work calendar",tools:[...valid function...]}`。

**参考期望**：`protocol/src/dynamic_tools.rs:29–36` 持有 namespace description；`core/src/tools/handlers/dynamic.rs:63–71` 非空时原样用于 Responses namespace，空白时才调用 `default_namespace_description`。

**当前行为与调用链**：`backend/app_server/turn_bridge.py:2593–2613` 读取并校验 `ns_desc` 长度后，只把 namespace 名称交给 `_validate_dynamic_tool_function`；`:2536–2545` 返回扁平字典不包含说明。随后 `:2738–2745` 创建 `ToolSchema` 也未传 `namespace_description`，落入 `backend/tools/base.py:586` 的空字符串默认；`:642–647` 把空值传给适配器，`backend/llm/openai_adapter.py:6293–6300` 最终生成 `description:""`。原始说明在入站标准化时已经丢失，后端其他层无法恢复。

**根因及用户影响**：canonical namespace 扁平化时只保存名称和函数，没有保存 namespace description。宿主提供的能力边界和使用说明无法到达模型；多个相似命名空间依靠描述区分时，模型缺少参考实现提供的信息。

**去重**：旧 W5EX-14 / 报告 28 与 Gate 151 修的是 `tool_search.py` 对已有来源说明的检索渲染、命名空间识别；本条在 AppServer 入站时就丢失 canonical namespace description，且影响正常直接 Responses schema，独立于 tool_search。PROTO-01/W11RPC-05 未列此字段保真条件。

**验收**：注册、运行时替换、resume/fork 后同一 namespace 的非空说明均进入模型 schema；空白说明采用参考默认值；搜索和 Code Mode 目录沿用同一份 namespace 说明。

## AUDIT261205-CORE-005

**状态：源码确认，待修复；未动态验证。**

**触发条件**：客户端注册合法 namespace 下的动态工具，例如 `codex_app.create_thread`，调用参数为正常业务参数、不含 `namespace` 属性。`codex_app` 不在本实现的保留命名空间列表中（`turn_bridge.py:2457–2492`），因此此输入可注册。

**参考期望**：`core/src/tools/handlers/dynamic.rs:201–202,226–235,245–269` 从已注册 `ToolName` 取出独立 `namespace`、`tool`，在开始/成功/失败/取消项中始终保持原始身份，工具参数独立保留。

**当前行为与调用链**：

1. `backend/app_server/turn_bridge.py:2717–2725` 为内部注册生成 `codex_app__create_thread`；`:2750–2757` 的执行请求正确发送 `namespace:"codex_app", tool:"create_thread"`，说明路由本身有正确来源信息。
2. 实时事件 `:5633–5662,5713–5721` 仅保存事件的内部 `tname` 和原始业务参数，再交给 `build_v2_tool_item`。`:1017–1019,1286–1291` 没有接收注册表身份，直接输出 `tool:"codex_app__create_thread"`，并错误地从 `arguments.namespace` 读取命名空间；正常业务参数使 namespace 为 `null`，如果工具业务字段恰叫 namespace，则会把业务值当作工具身份。
3. 完成通知 `:5986–6006` 走相同 builder；历史恢复 `backend/app_server/service.py:1396–1415` 也把持久化内部名称和业务参数传给它，重新加载不能恢复正确身份。
4. 桌面参考 `webview/assets/async/728869.3fb9466725.js:3`（字符 239850–241000）只为 `type:"dynamicToolCall",namespace:"codex_app",tool:"create_thread",status:"completed",success:true` 构建 `created-thread` presentation；`:11`（字符 523670 附近）用相同身份约束查找创建聊天结果。参考 `49792.d8d33ace73.js:428`（字符 5374750–5377050）也按原始工具名挑选 `create_thread`/`handoff_thread` 的内容和自动化等专用呈现。MiniCode 事件中的拼接名称无法通过这些匹配。

**根因及用户影响**：内部查找键被直接当作外部协议工具名，且工具身份误从业务参数恢复。客户端能正确执行动态工具，却无法用其完成项恢复对应的聊天卡片、专用呈现与规范来源身份。

**去重与边界**：CORE-004 是入站 namespace description 与模型 schema 丢字段；本条是出站 ThreadItem 工具身份错误。旧 PROTO-01/W11RPC-05 及报告 03/70/86/87 未登记 namespaced 动态工具的开始/完成/恢复身份保真；不重复旧动态注册和 deferLoading 条目。桌面参照消费者用于验证协议差异的行为后果，不声称 MiniCode 前端已经直接运行该 Codex bundle。

**验收**：同一命名空间动态调用的 `item/tool/call`、`item/started`、`item/completed` 与 `thread/read` 使用同一 `(namespace, tool)`；有名为 namespace 的业务参数时不改写工具身份；不同 namespace 的同名工具、无 namespace 工具、取消/失败终态均保持正确身份。

## AUDIT261204-HOOKS-01（仅 tool_cwd 子项重开）

**状态：调用链源码确认 + 生产辅助函数只读探针确认；未跑真实 hook 子进程。**

**触发条件**：本地 `exec_command` 指定与 workspace root 不同的 `workdir`，或本地 `run_command` 指定不同的 `cwd`。该 cwd 必须出现在 PreToolUse/PermissionRequest/PostToolUse 的 stdin 中，而 hook 子进程仍应从其宿主工作目录运行。此处不扩大到远程命令目录规则。

**参考期望与调用者证据**：`core/src/tools/handlers/unified_exec/exec_command.rs:336–364` 故意把 tool_input 归一化为 `{command}`，同时通过独立的 `pre_tool_use_cwd` 解析 `ExecCommandWorkdirArgs`、选择执行环境并解析实际 cwd，只有本地环境才把它交给 hook。`core/src/tools/registry.rs` 的 `apply_pre_tool_use` 将该 cwd 单独传给 `core/src/hook_runtime.rs:196–219` 的 `run_pre_tool_use_hooks`；`hooks/src/events/pre_tool_use.rs:175–195`、`events/common.rs:24–29` 用它覆盖 stdin cwd。`core/src/tools/handlers/unified_exec.rs:131–150` 对 PostToolUse 也保留独立 `post_tool_use_cwd`。

**当前行为与调用链**：

1. `backend/agent/tool_execution.py:1678–1687` 的 `_tool_hook_request` 在 shell 路径只返回命令，剥离 `workdir/cwd`。归一化本身符合参考的 tool_input 形状，但没有配套的独立 cwd 通道。
2. `:1558–1587` 的 `_apply_pre_tool_hook_owned`、`:1410–1440` 的 post hook 路径，及 `backend/agent/tool_batch_execution.py:1660–1685` 的 PermissionRequest 均只向 HookManager 传入归一化后的 hook_input。manager 的 `run_pre_tool`、`run_post_tool`（`backend/hooks/manager.py:1083–1118`）和 `run_permission_request`（`:1173–1194`）没有独立 tool_cwd 参数。
3. `backend/hooks/manager.py:2206–2221` 的 `_tool_env` 只能从已被剥离的 args 查找 cwd/workdir，因此不产生 TOOL_CWD。`:481–527` 的 `_hook_input` 虽然已支持 TOOL_CWD，却只能回落到 workspace_root。
4. 后台命令完成后，`backend/terminal/manager.py:1259–1268` 的 terminal_hook_payload 仍只提供 `{command}`，执行器对 post input 的覆盖也不能恢复实际 cwd。该链路为源码补证，探针未模拟后台命令。

**验证**：`probe_hooks_cwd.py` 直接导入生产 `_tool_hook_request`、`HookManager._tool_env`、`_hook_input`。对 workspace=`/workspace`、shell cwd=`/workspace/subdir`，两种 shell 工具的三个事件均得到错误 `/workspace`；对照组直接把未归一化参数交给 manager 时得到正确 `/workspace/subdir`。完整结果见同目录 `probe_hooks_cwd.json`；命令 `.venv/bin/python output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/probe_hooks_cwd.py` 已通过。探针不执行 shell、不启动 hook、不修改产品。

**去重与旧关闭结论纠正**：原报告 `output/parity-audit-2026-12-04-6553db59/03-appserver-protocol-mcp-hooks-worktree.md:244–264` 的 HOOKS-01 已明确包括 tool_cwd。报告 55 第 45/400 行以 `83af7d80` 的 TOOL_CWD 覆写判为闭合；真实调用者仍丢值，故仅撤回 cwd 子项闭合结论，保留该修复在 manager 层有效的事实。matcher 过滤、8 并发限流是另外两个子项，此处没有推翻其闭合结论，也不新造 CORE 编号计数。

**用户影响与验收**：依赖 stdin cwd 定位相对路径或执行目录策略的 hook 会检查错误目录。验收必须从本地 shell 的真实工具入站调用开始，覆盖绝对/相对 cwd、PreToolUse/PermissionRequest/PostToolUse、后台完成，以及远程环境维持宿主 cwd 的参考边界；只测 `_hook_input` 或直接 manager 参数不足以闭合。

## AUDIT261204-W10HRS-02（仅规范 exec_command 重试子项重开）

**状态：完整工具批次调用链与参考源码确认；辅助函数已验证名称不会转成 run_command，未模拟真实 OS 沙箱拒绝。此续证严重性为 P2，旧综合项 P1 的人工必审安全子项不在本次重开范围。**

**触发条件**：模型调用规范 `exec_command`，首个沙箱执行被拒绝，策略为允许此类重试的 on-failure/untrusted，或满足参考网络 ask 条件的 on-request；调用尚未取消，未在执行前主动请求提权。

**参考链**：`core/src/tools/handlers/unified_exec/exec_command.rs:218–237` 构造请求并调用 process manager；`core/src/unified_exec/process_manager.rs:1517–1540` 创建 ToolOrchestrator、以明确 `ToolName::plain("exec_command")` 执行它。`core/src/tools/orchestrator.rs:389–632` 按沙箱拒绝、策略、网络原因决定同一 call_id 的二次审批与重试，规范 exec_command 正是这条链的调用者。

**当前链与根因**：

1. `backend/services/tool_registry_factory.py:126–127` 分别注册 RunCommandTool/ExecCommandTool。`backend/tools/command_tool.py:1676–1689` 的规范类保留 name=`exec_command`；`backend/tools/base.py:766–768` 的 policy_identity 同样为这个名称。`backend/agent/tool_execution.py:930–939,1018–1038` 只清理名称空白并准备参数，没有名称重定向。
2. `backend/agent/tool_batch_execution.py:978–983` 的 needs_sandbox_retry_lane 只接 `run_command`。当规范命令获得 AUTO 准入时，它进入普通 auto_queue；`:1341–1382` 的 flush 分支只执行一次便 finalize，不进入 execute_serial 的重试逻辑。
3. 即便规范命令因人工/自动审批进入 execute_serial，`:2724–2730` 再次用 `tc.name == "run_command"` 包围整个拒绝重试块；规范命令仍不可能进入该块。
4. 这不是规范执行器缺少拒绝信息：`backend/tools/command_tool.py:1812–1832` 的 ExecCommandTool.execute 复用父执行器，`:1436–1445,1494–1513,1557,1635` 会返回 sandbox_denied 元数据。失败后最多向模型输出重试提示，同一调用内审批/重试被两个名字门控截断。

**辅助验证**：用生产 ToolRegistry 注册 ExecCommandTool，调用 model_schema、policy_identity、prepare_tool_call_sequence，四处名称均为 exec_command；相同拒绝元数据交给生产 `evaluate_sandbox_retry_eligibility` 在 on-failure 下返回 `(True, None, "command failed; retry without sandbox?")`。这仅证明名称和策略可达性，不冒充完整执行复现。

**去重**：旧报告 62 的 W10HRS-02 明确包含同调用自动重试，报告 82/84 判其闭合；本次是已实现 run_command 通路没有覆盖后来新增的规范入口。继续使用旧 ID，W8RS1-09 的规范工具契约实现不代表编排器消费者已经接好，也不新造新问题。人工必审、Guardian 不复用等其他分支需独立核验，不能由此声明全部失效。

**验收**：从模型规范 exec_command 经 ToolBatchRunner 入站，AUTO 和需审批两条分流都能在符合策略的真实拒绝后以原 call_id 进行独立二次审批及重试；never、不可批准网络拒绝、取消/后台运行等边界与参考保持一致。

## AUDIT261204-W10HRS-03（仅 AppServer 规范 exec_command 会话缓存子项重开）

**状态：源码确认；未运行 AppServer 客户端端到端缓存交互。此续证为功能缺失 P2，不将旧综合项的提权越权漏洞重新宣告存在。**

**触发条件**：AppServer 的规范 exec_command 请求审批，用户选择 acceptForSession；之后在同一会话再次发起相同规范命令，且无需强制人工、strict auto review 或 Guardian 的独立审查。

**参考期望**：`core/src/tools/approvals.rs:282–320` 的 ExecCommand ApprovalAction 生成包含 environment/规范命令/cwd/tty/sandbox_permissions/additional_permissions 的缓存键；`:805–866` 在非强制人工时经 with_cached_approval 查询/保存同一执行动作，实际工具来自上述规范 exec_command 调用链。

**当前行为与根因**：`backend/agent/tool_batch_execution.py:2061` 初始化 `core_approval_keys=()`；`:2087–2112` 只对 `tc.name == "run_command"` 构造命令缓存键，后续分支仅处理文件修改。规范 exec_command 保持自己的名称（注册及准备链见上一项），因此 core_approval_keys 仍为空。`:2133–2146` 的缓存查询和 `:2580–2594` 的 acceptForSession/remember_for_session/persist 写入都要求 keys 非空，规范命令两者均跳过。AppServer turn_bridge 仅转换用户结果，未找到另一个 AppServer 命令缓存存储补救这一路径。

**用户影响**：“本会话允许”可完成当前执行，但同命令再次要求审批；历史 run_command 路径已有的会话缓存修复没有扩展到规范工具入口。此处限制到 AppServer/Core，不由此推断具有独立缓存的 WS 路径完全相同。

**去重**：原报告 62 W10HRS-03 的第一子项正是 AppServer/Core acceptForSession 不生效；报告 79/80 在规范工具新增前关闭该项。本次续证旧能力覆盖缺口，复用旧 ID；不重开 WS 旧字段越权和文件级缓存隔离两项。

**验收**：通过 AppServer 正式 requestApproval/acceptForSession 响应连续两次运行规范 exec_command，第二次匹配缓存；更改 cwd、environment、tty、权限、命令或execpolicy仍要求独立审批；强制人工与strict auto review的例外不能误缓存。

## AUDIT261204-W11RPC-12（仅 SubagentThreadEnvironments 子项重开）

**状态：源码确认；未运行多代理环境切换端到端复现。**

**触发条件**：启用 subagent_thread_environments。父线程当前回合使用环境 A，客户端通过 thread/settings/update 将线程配置环境列表改为 B（例如已注册的另一远程 executor，避免本地 cwd 重定向影响判断），父回合之后在下一步创建新子代理。参考契约中当前回合可继续使用 A，而新的继承快照应来自线程配置 B。

**参考的真实状态与调用者**：`core/src/environment_selection.rs:309–323` 同时持有活动 `state` 和持久 `configured`；`:606–609` 的 update_configured_selections 只更新配置绑定，`:1110–1118` 的 snapshot_now/configured_snapshot_now 明确捕获不同存储。`core/src/session/mod.rs:2215–2225` 发布线程设置时更新 configured 默认值与环境列表，`:2331–2340` 的 inherited_environment_snapshot 在功能启用时取 configured；`:4305–4316` 下一步的 inherited_environments 同样取这份快照。`core/src/agent/control.rs:622–630` 原生新子线程也经该继承入口。

**MiniCode 的入口、存储与消费**：

1. `backend/app_server/service.py:11676,11743–11744,11804–11810` 验证并保存新的 environments 到会话记录，但运行时只排队 validated_fields；`backend/app_server/turn_bridge.py:1751–1803` 的 validate_turn_settings_fields 不包含 environments，单独更新环境时队列甚至为空。完整设置处理器没有更新任何线程环境 owner。
2. `backend/agent/environment_selection.py:640` 仅持有一份 `_bindings`，`:918–931` 的 configured_snapshot_now 直接 `return self.snapshot_now()`；它没有 reference 的独立 configured 集合或发布方法。
3. `backend/tools/agent_tools.py:3679–3693` 功能开启后确实调用 parent_run_context.thread_environments.configured_snapshot_now，但调用的只是上述活动快照别名，不能取得数据库中新配置 B；关闭功能则取 parent_run_context.turn_environments.clone。新函数名和开关接线没有实现两种来源的语义差异。
4. `backend/agent/environment_runtime.py:88–112,145–179` 的运行环境准备只使用现有 owner、RunContext 捕获的 environment_requests 和 defaults，不从 thread/settings/update 的记录重建独立 configured 绑定。正常下一回合会重读记录，不能修复当前父回合创建子代理时的继承来源。

**用户影响**：用户已更新线程要继承的执行环境后，新子代理仍落到父活动回合的旧执行器；实现无法同时保存“父正在使用 A”和“后续子代理应继承 B”两个参考状态。此结论仅针对该功能子项，不声称已有借用句柄、启动等待、owner配置保留机制全部失效。

**去重与关闭依据纠正**：报告 70 第 213 行明确将 configured 快照而非瞬时运行态作为 W11RPC-12 子项，Gate 175 第 10 行以函数存在和开关调用宣告支撑该能力；该 Gate 的动态探针并未验证环境继承来源，测试总数不能替代上述触发。复用旧 ID，只重开 SubagentThreadEnvironments，不推翻 WakeOnAgentMessages、DeferMailboxPreemption、默认上下文限制或动态工具继承子项。

**验收**：显式构造 configured B / active A 的并存状态，开启功能的新子代理继承 B，关闭功能继承 A；线程配置更新不可抢改已捕获的父工具请求；Pending/Failed配置、executor同ID替换和被移除配置都保持参考所有权与取消边界。

## AUDIT261204-TOOLS-10 — shell apply_patch 拦截功能子项续审

**状态：生产执行入口辅助探针确认，待修复；不是危险补丁或真实子进程实验。P2。**

**触发条件**：模型使用合法 `exec_command({cmd:"apply_patch <<'PATCH'\n*** Begin Patch\n...\n*** End Patch\nPATCH"})`，或等价 `run_command({command:...})`；命令已拥有匹配的冻结执行策略与授权 digest。无须提权、特殊路径或损坏 patch。

**参考期望**：`core/src/tools/handlers/unified_exec/exec_command.rs:175–208` 先执行 `intercept_apply_patch`，得到补丁输出后构造正常 ExecCommandToolOutput；shell 包装只是转入同一补丁执行契约的入口。

**当前真实调用链**：`backend/tools/command_tool.py:792–827` 已识别 shell patch 并准备 `_execute_intercepted_apply_patch`，但 `:818` 的 `resolved_profile=native.command.resolved_profile` 立即失败。`backend/permissions/exec_policy.py:81–126` 的真实 `FrozenExecCommand` 是 `frozen=True, slots=True` 数据类，既无该字段也无该 property；`capture()` 只把 resolved_profile 写进 identity JSON/衍生布尔值，构造返回值不保存它。`ExecCommandTool` 继承同一 execute 路径，因此两个工具均受影响。错误发生在实际补丁/文件操作前；不能因此声称存在权限绕过。

**可复跑证据**：`probe_shell_patch_interception.py` 和 `probe_shell_patch_interception.json`。真实 FrozenExecCommand、ExecPolicyDecision、参数 digest、shell patch parser、两个生产 execute 入口；只在最后补丁/前台/后台执行边界放置无写入的桩。两种调用都输出 `AttributeError: 'FrozenExecCommand' object has no attribute 'resolved_profile'`，`interception_boundary_reached=false`。脚本最初初始化漏传 artifact_store，修正 fixture 参数后两种入口都执行成功并复现同一产品异常；该 fixture 错误不计产品问题。

**去重**：原报告 02 的 `AUDIT261204-TOOLS-10` 第五子项已包括 shell 拦截缺失，因此重用旧 ID。`W9BDR-02` 和 `W10CHK-01` 涉及权限/路径边界，本证据只重开可用性子项，不推翻它们的安全修复或其他补丁语义验收。

**验收**：真实冻结请求通过生产 shell 拦截后能到达结构化补丁执行；本地与远程权限附件各保留正确策略来源，合法补丁正常完成，拒绝/取消仍有正常结果且不启动未审查 shell。

## AUDIT261205-CORE-006

**状态：源码与生产辅助函数链确认，待修复；未启动真实终端。P2。**

**触发条件**：`exec_command` 已返回仍在运行的 session_id 与输出 A；模型之后用 `write_stdin` 空输入轮询。没有新输出时应返回空内容，再产生 B 时应只返回 B。

**参考期望**：`core/src/unified_exec/process_manager.rs:1059–1060` 由 write_stdin 调 `collect_output_until_deadline`；`:1615–1624` 在锁内用 `std::mem::take(&mut guard.pending)` 取出并清空待消费数据，`:1667` 累积当前交互所消费内容，`:1121–1129` 仅把本次 collected 放进返回值。首次 exec 也通过同一函数消费 pending（`:650–666`）。完整输出可继续独立供桌面 transcript 使用，不等于模型轮询反复收到它。

**MiniCode 真实链**：`backend/tools/monitor_tool.py:681–691` 的规范 `WriteStdinTool._execute` 传 `cursor=None`；`:245–260` 等待后调用 `_command_snapshot`；`:439–441` 因没有 cursor/output_mode 而读取 `manager.get_output_snapshot`。`backend/terminal/manager.py:1101–1128` 每次从完整持久输出文件或完整 in-memory tail 再读，既无消费者游标也不清空。首次 exec 的 `backend/tools/command_tool.py:1185–1191` 读取 head/tail 也不推进模型消费位置。因此已读 A 在后续每次轮询继续出现，A+B 生成后重复给出整个 A+B。

**生产探针**：`probe_stdin_output_consumption.py`、`probe_stdin_output_consumption.json` 使用真实 WriteStdinTool._write_stdin、BackgroundCommandManager 和内存 BackgroundCommand，三次输出为 `A / A / A+B`。参考期望为 `A / 空 / B`。为不等待每次规范最小 5 秒，探针在真实私有 helper 传 wait_ms=0；未修改消费者逻辑，但这不是完整 canonical 入参解析或真实进程的端到端验证。没有启动子进程、发送 stdin 或写入输出文件。

**影响与根因**：通用 monitor 的历史快照语义被直接复用为规范 write_stdin 的模型输出语义；持续任务多次轮询重复消耗上下文，旧错误/进度看起来像新输出。超过输出预算时旧文本还与新内容争用每次输出额度。此处不主张桌面 transcript 同样重复，因为 UI 可以另行去重。

**去重**：旧 `W8RS1-09` 及 Gate 165 核对规范名称、schema、token预算、PTY门控及单次交互；未登记多次输出消费。`W9FDR-14` 是 terminalInteractions 输入回显，H-APP-SHELL-YIELD-PROJECTION 是界面 item/outputDelta 合并；它们与模型每次轮询的 raw output 消费不同。旧报告 02/48/55/165 和两份总账中未找到该触发条件，登记净新 CORE-006。

**验收**：首次 exec 与后续 write_stdin 使用一致的有界待消费缓冲或游标；无新输出不重发旧内容，新输出每字节仅消费一次，并发同终端轮询串行消费；保留独立完整 transcript 供 UI/诊断，覆盖 UTF-8、截断及退出尾部数据。

## HARNESS-RETAIN-CLIENT-TOOL-OUTPUTS — 真实入口、历史规范化续审

**状态：源码与生产辅助函数确认，P2；原 12-01 已核销 ID 续审，不计新 CORE。**

**触发**：AppServer `turn/start` 传 `toolOutput:{name:"calendar_result",output:"client evidence",retain:true}`、无 callId，之后进行 Responses V2 原生压缩。开关 `retain_client_tool_outputs=true`。

**参考**：`core/src/session/turn_input.rs:1110–1147` 把无 call_id 的具名输出保留为 FunctionCallOutput，并在 retain=true 时写 `CodexHarnessMetadata.client_authored=true`。`core/src/compact_retained_tool_outputs.rs:7–20` 检查同一标记和 `call_id:None,name:Some`；`compact_remote_v2.rs:569–570` 在启用开关时选择它。普通孤立工具输出与显式客户端保留是不同契约。

**当前主链**：`backend/app_server/turn_bridge.py:1678–1696` 正确接受无 callId 和 retain=true；`:4071–4105` 实际构建 `role=user,is_user_input=False,content_kind=turn.tool_output` 的 LLMMessage，retain 只进入 `provider_items[0].retain` 和 `content_metadata.retain`，没有设置默认 False 的 `LLMMessage.client_authored`。`backend/llm/compaction_v2.py:133–147` 要求该独立字段为 True 才保留 FunctionCallOutput，`:163–170` 的 user 分支也因 is_user_input=False/非hook/非goal跳过。故该输出不会进入保留窗口，只能依赖模型加密摘要偶然提及，失去 retain 指定的原始内容保真。这里仅指 V2 压缩；当前 `start_new_context_window` 的新改动另行读 content_metadata.retain，不能据此说整个 TokenBudget 分支同样失效。

**SDK 旁路亦有断点**：即使 SDK 已构建 `LLMMessage(role="tool",name=...,client_authored=True,tool_call_id=None)`，`ContextBuilder._render_prompt_messages:2674` → `_get_history_within_budget:6495–6506` → `history_store.py:111–124` 的通用修复仍按孤立输出删掉它；`prepare_turn_context:386` 还会先调用 reconcile 把它从活动历史删除。扩展 context 转换在 `turn_context_runtime.py:233–243` 拒绝同一合法形式。参考 `context_manager/normalize.rs:200–207` 只对 `Some(call_id)` 无匹配的输出做孤儿剔除；None 本身合法。SDK 旁路证据不是 AppServer role=user 路径的动态证明。

**证据**：`probe_retained_client_provenance.py/.json`。AppServer toolOutput 子实验用真实 validator，加与实际入口字段相同的内存 carrier（明确未执行整个 handle_turn）；retained=[]。SDK 子实验真实 ContextBuilder/repair/extension validator；直接 retained_input 可保留，真实投影与reconcile却为0，扩展报 orphan。0网络/0持久化；不把合成carrier称完整RPC动态复现。

**去重与验收**：原 12-01 总账 `[HARNESS-RETAIN-CLIENT-TOOL-OUTPUTS]` 以 `c7049be6` 和直接保留helper测试核销，本次同旧能力的端到端字段/规范化缺口，复用旧ID。验收应覆盖真实AppServer retain开/关、规范无call_id身份、SDK/扩展路径、下一轮模型请求与原生压缩后内容；恢复标记持久化见下一旧条，共享根因不另计新项。

## HARNESS-RETAIN-CLIENT-DEVELOPER-MESSAGES — 注入与恢复标记续审

**状态：源码与生产辅助函数确认，P2；原 12-01 已核销 ID 续审，不计新 CORE。**

**触发**：开启 retain_client_developer_messages；客户端通过 thread/injectItems 注入 developer message 后压缩，或 SDK 正确标记 client_authored 的 developer 消息导出并恢复后再压缩。

**参考**：`core/src/session/inject.rs:128–136` 在开关启用时把注入 developer 的 client_authored 写进统一历史metadata，`compact_remote_v2.rs:543–547,606–609` 据此保留；`history/src/lib.rs:101–104` 该字段可serde序列化；`rollout/src/tests.rs:54–58` 的规范 response_item JSON 带 `metadata.client_authored:true`，恢复不得丢失。

**入口缺口**：`backend/app_server/extended_handlers.py:3190,3211–3235` 使用 `response_item_to_llm_message_and_v2` 并直接把结果加入活动/持久历史。`turn_bridge.py:1833–1840` 只设 `content_metadata={client_authored:True}`，没有设置 `LLMMessage.client_authored`；`compaction_v2.py:133,148–162` 仅检查独立字段，合法注入消息被跳过。没有后续统一映射补救。

**持久化缺口**：SDK正确设置该字段后，`context.py:6656–6658` 的 export布尔字段清单不含client_authored，`:7137–7164` 的load LLMMessage构造也没读它。真实export/load内存往返由True变False；即便content_kind使developer正文正常保留在历史，V2保留选择也从包含该developer变为只剩user。与上条工具输出共享字段生命周期问题，不因此增加净新问题数。

**证据**：共用 `probe_retained_client_provenance.py/.json`；注入部分调用真实 conversion，metadata=True而字段=False、retained=[]；恢复部分调用真实 ContextBuilder.export_snapshot/load_snapshot，JSON显示序列化缺标记、恢复前后保留结果变化。无网络、无磁盘快照写入。

**去重与验收**：原 `[HARNESS-RETAIN-CLIENT-DEVELOPER-MESSAGES]` 以 `5a047a67`/`5b5a7c30` 的config到adapter透传核销，并注明由SDK/上游构造标记；本次补审真实AppServer构造与持久化，并未否认配置接线。验收覆盖injectItems活动/空闲线程、SDK标记、恢复/分叉/压缩后的来源标记与保留；开关关闭时仍不强行保留。

## AUDIT261205-CORE-007

**状态：源码与生产压缩辅助链确认，P2；压缩HTTP使用本地MockTransport，未运行真实模型/持久outbox。**

**触发**：V2子代理的FINAL_ANSWER或子代理向父代理发送的MESSAGE/CHANNEL_POST在一次迭代开头新投递，尚未包含在成功的常规模型请求中；父上下文恰好需要Responses V2前置压缩。

**参考期望**：`core/src/compact_pending_input.rs:10–29` 用历史序列和 `sampled_through` 找到未采样邮件；即使普通已采样完成/进度通常会被摘要吸收，`compact_remote_v2.rs:512–519` 为未采样mail额外保留原始项，`:538–539` 经 `insert_summary` 把摘要放在它及后续caller输入之前。`compact_pending_input.rs:32–49` 明确该顺序；压缩器响应不是常规模型消费证明。该特例受10000-token邮件上限/全局保留预算限制，本触发使用很小的合法通知，不依赖超限。

**MiniCode调用链**：

1. `turn_iteration_admission.py:233–253` 先注入mailbox与parent notifications。`mailbox_delivery.py:800–802,916–938` 把新V2完成包装成FINAL_ANSWER原生agent_message，append至历史，并保存 `delivered_parent_notification_ids`。普通descendant消息由`:439–466,612–637`记录及留下claim。
2. admission的`:279–298` 才运行 `manage_context_budget`，成功压缩后重建普通请求。`ContextBuilder._compaction_inflight_start:5835–5838` 只保护未完成工具调用，不保护未采样mail。
3. `compaction_v2.py:86–91` 的 `_retained_agent_item` 无条件剔除FINAL_ANSWER和descendant MESSAGE/CHANNEL_POST；`:130–132` 对全部agent输入套用同一规则，未检查实际采样边界。`compact():291–293` 把摘要固定放在所有保留项之后。压缩后原始新通知不在下一常规模型请求中，只可能作为加密摘要内容的一部分存在。
4. `state.prompt_context` 的delivered ID/claims不因该过滤失效。`turn_iteration_execution.py:374–375` 在下一普通请求成功时仍调用ACK；`:153–175,177–191` 按全部pending ID/claims直接确认，没有核对它们是否在这次采样请求中。因此小型原始新通知失去首次完整交付机会，并被当作已消费，后续不再按通知重投。

**证据**：`probe_unsampled_mail_compaction.py/.json` 依次执行真实 `_parent_notification_model_input`、`append_agent_input_messages`、`ContextBuilder.compact`（本地合成SSE压缩响应）和下一request输入编码。输出显示compactor收到完整UNIQUE-472通知，而下一普通请求只有user与compaction项，agent_message为0；delivered ID仍存在，真实ACK helper调用内存receiver后记录该ID。此探针未模拟普通推理成功，也未实际写outbox；从成功分支到ACK的调用由源码证明。不把加密摘要不可见内容当作必然丢失全部语义的证据，本条成立于“未采样原始输入/交付证明不再保真”。

**去重**：旧 `W5AG1-01` / 报告25、Gate104修复的是provider失败/terminate时过早ACK与recovery穿透；当前失败分支保护仍存在，不据此重开。新根因是compaction retained selection缺失pending-mail例外，成功请求前已过滤原始输入；旧总账及compaction报告未记录该触发链，登记CORE-007。

**验收**：新未采样通知在前置/手动/异步候选采用后的下一常规模型请求仍保留为原生agent_message，摘要位于pending mail之前；只有包含对应mail的真实采样确认才推进消费证明，已采样旧进度仍按参考过滤，超限消息保留遵守同样预算。


## 旧项续审：AUDIT261204-W8RS1-14，仅回合末压缩阈值运行时子项

**状态：真实配置/状态/settlement/admission 辅助函数探针确认；P2，待修复。** 复用旧 ID，不新计 CORE；互参 W6BE1-06 的阈值字段子项，不将两个历史 ID 各计一次相同运行时缺口。

**触发条件**：普通摘要压缩模式（TokenBudget 关闭），配置 `model_post_turn_compact_threshold_percent=50`，有效窗口为 950，完成回复后的使用量 600，未达 900 的常规自动压缩界限；无待续请求、未取消。异步压缩可以关闭，故问题不依赖后台候选生成失败。

**参考期望**：`core/src/session/turn.rs:866–910` 在完成回复后，以 `turn_end_compaction_threshold_reached` 或已就绪候选触发 `run_auto_compact(..., PostTurn)`。普通摘要模式的回合末阈值独立于 TokenBudget 重置，也不要求开启 AsyncCompaction；失败保留已经完成的回答。`session/async_compaction.rs:67–72` 同时避免在这个前台回合末压缩已经到期时另发后台请求。

**当前行为与调用链**：

1. `backend/agent/context_window.py:229–245` 已计算并返回 `turn_end_compaction_threshold_reached`，配置解析也已存在，不能继续说该字段 0-LOC 缺失。
2. `backend/agent/turn_iteration_execution.py:455–465` 在最终回答后调用 `settle_context(needs_follow_up=False)`；`:84–91` 只进入 TokenBudget settlement 和可选的后台候选启动。
3. `backend/agent/token_budget_runtime.py:54–55` 对普通摘要模式立即返回。异步关闭时没有任何后续压缩；异步开启时 `async_compaction.py:76–110` 只按硬阈值及自身百分比尝试启动候选，也未消费回合末阈值、未在此采用已有候选。
4. `backend/agent/loop.py:419–422` 随后退出循环。下次 admission 的 `backend/services/context_budget.py:60–64` 只检查就绪候选或 `token_limit_reached`，使用量 600 仍不会触发本例的回合末压缩。非测试后端精确检索该状态名仅命中定义及返回值，没有消费者。

**探针与边界**：`probe_post_turn_compaction.py/.json` 使用实际 `ContextWindowConfig.from_settings`、`ContextBuilder.context_window_status`、`TurnIterationExecutor.settle_context`、`manage_context_budget`。夹具直接设置合成的已接受 usage=600 和模型容量；结果 `turn_end_compaction_threshold_reached=true`、`token_limit_reached=false`，settlement 与随后 admission 均无事件，压缩次数保持 0。HTTP MockTransport 明确禁止外网；没有运行整个 Agent 回合、真实推理或 AppServer 请求。初版探针误用不存在的公开 `compaction_count`，已修正为实际 `_compaction_count` 后成功，这一夹具错误不算产品缺陷。

**去重与此前核销边界**：旧报告 48/W8RS1-14 明确要求把此配置接到压缩触发器；报告 167 声称所有配置已绑定真实消费者，但当前只计算字段，没有执行它。W6BE1-06/报告 152 的字段、校验、工具 owner 修复不被本条推翻。报告 25 排除的只是 `phase="post_turn"` 与非 pre_turn 共用逻辑的表面差别，不曾核实参考独立的回合末前台压缩，不可作为本条的排除证据。

**验收**：配置非零回合末阈值后，普通摘要模式在最终回答后按该阈值执行/采用压缩，阈值未达、待续输入、取消、关闭设置等分支保持参考行为；异步关闭仍有效，失败保留已完成回答，且不把 TokenBudget 重置改成摘要。


## AUDIT261205-CORE-008

**状态：真实 Responses SSE adapter + 分类/策略/恢复辅助函数探针确认；P2，待修复。**

**触发条件**：普通 Responses 采样返回 `response.incomplete`，`incomplete_details.reason="content_filter"`，尚未提交工具效果，历史末尾没有可隔离的网页结果。这里是特定协议类型，不泛指所有内容政策拒绝；探针仅使用无害输入 `Say hello` 和本地合成帧，不请求真实服务产生拒绝。

**参考期望**：`codex-api/src/sse/responses.rs:451–462` 将这个精确原因转为 `ApiError::ContentFilter`；`protocol/src/error.rs:492–507` 为其提供有界重试延迟。`core/src/responses_retry.rs:68–87` 在决定重试前写入 `ContentFilterGuidance`；`:155–178` 继续受既定重试预算约束。`core/src/context/content_filter_guidance.rs:12–30` 将其生成为 developer 消息；`prompts/src/model_messages.rs:63–64,277–283` 使用最长512字节的有效模型覆写或内置指导。

内置指导明确要求：**不要重现或绕过被拦截的内容；解释限制、提供允许的替代方案，并继续其他无关的已授权工作。** 因此此路径不是无条件重发被拒内容。其他明确的 `ContentPolicyViolation` 等错误仍在 `protocol/src/error.rs:454–488` 属于不可重试终态，本条不要求改变它们。

**当前行为与调用链**：

1. `backend/llm/openai_adapter.py:5644–5658` 正确把该 incomplete 帧投为 ERROR，内容含 `reason: content_filter`。
2. `backend/llm/errors.py:325–326`（显式类型路径另见258–259）将它定为 `fatal=True, retryable=False, error_type=blocked`；`backend/agent/provider_stream_error_event.py:242–247` 因此跳过普通重试，`DefaultStreamRetryPolicy` 也直接拒绝。
3. `provider_stream_error_event.py:406–414` 虽进入 withheld recovery，但 `backend/agent/loop_recovery.py:81–88` 唯一策略是隔离最新网页批。`context.py:5273–5284` 若历史不是 assistant tool-call + 最新工具结果，返回0；恢复返回False，然后 `provider_stream_error_event.py:472–520` 走失败收尾。
4. 后端生产源码和模型元数据精确检索 `content_filter_guidance` 为0；没有读模型指导、写developer或在受限预算内继续生成解释/允许替代的对应分支。

**用户影响**：该特定服务端过滤事件会直接使普通对话失败，即使模型可按参考指导安全解释限制、提供允许替代或继续无关工作；是否恰好有末尾网页批不应成为通用协议恢复的前提。

**探针**：`probe_content_filter_recovery.py/.json` 使用生产 `OpenAIAdapter.stream_chat` 经本地 HTTP MockTransport 解析真实 SSE 形状，再使用生产 `provider_error_details`、`DefaultStreamRetryPolicy` 和 `recover_withheld_error`。结果：1次本地fixture请求、fatal=true、retry=false、recovery=false，历史仅保留原用户消息，未加入developer指导。未运行完整 Agent turn 或真实provider，0外网请求；最终失败收尾由源码链证明。

**去重**：旧报告26的排除项只证明 content_filter 不会误触发 emergency_compact，没有对照参考指导。旧 `B-WEB-ARTIFACT-CONTENT-FILTER-RECOVERY` 是 read_artifact 的 external_web_result 来源传播，使已有隔离路径识别网页；本条在无网页场景触发，不推翻其修复。12-01、12-04主表无相同指导/协议恢复项，因此新增CORE-008。

**验收**：针对精确 ContentFilter 类型生成参考developer指导，采用有效模型覆写/内置安全文本，按请求预算继续到解释限制/允许替代/无关工作；预算耗尽与其他不可重试政策错误正确终止，不盲目重复原请求，也不复放已提交工具效果。


## AUDIT261205-CORE-009

**状态：真实Responses SSE adapter +生产文本/答案投影辅助函数、正控与负控确认；P2，待修复。**

**触发条件**：普通非Plan模式，同一Responses响应依次发两个独立assistant message：A和B，每条都有 `output_item.added → output_text.delta → output_item.done`，两条都不提供可选phase；最后response.completed。不是逐chunk随机换ID，也不是同一message的多个content part。

**参考期望**：`core/src/session/turn.rs:3379–3461` 分别开始每个OutputItemAdded的消息；`:3201–3340` 在OutputItemDone完成对应项。`core/src/stream_events_utils.rs:408–451` 不要求phase才发item完成，并逐项持久记录。`:546–561` 的最后助手消息文本选择逐项完成的非空文本，`session/turn.rs:3335–3337` 仅用最新非空项更新last_agent_message；本例两个公开项保留A/B，最后答案是B。

**当前行为与调用链**：

1. `backend/llm/openai_adapter.py:5182–5200,5308–5321` 仍正确生成各自ID的start及item_completed，输入协议未丢身份。
2. `backend/agent/provider_stream_event_dispatch.py:152–162` 遇到item_completed只调用 `finish_provider_text_item` 并通知mailbox延后。`provider_text_projection.py:77–104` 只flush parser尾部，没关闭公开消息，也没有结束该项的无phase文本槽。`turn_kernel.py:364–372` 的observer只处理邮件延后，不提供缺失的消息完成/文本隔离。
3. `backend/agent/stream_attempt.py:161–165` 全迭代只有一个 `_unphased_item`，下一条继续追加；`:238–265` 在前一公开项仍是pending时强制保留其ID。`provider_text_projection.py:36–38,56` 的provisional路径也沿用旧parser身份；即便真实item_completed已flush parser，公开pending状态仍存留。
4. `final_answer_orchestrator.py:66–77` 在回复结束时仅一次accept_unphased_answer；`stream_attempt.py:421–430` 把合并后的槽选为最终文本。`answer_commit_projection.py:39–55` 只关闭仍活动的第一项，因此A、B文本粘在item A，item B从公开生命周期消失。

**探针与对照**：`probe_unphased_message_items.py/.json` 使用实际adapter解析本地MockTransport SSE，再依照生产dispatcher的TEXT_CHUNK/item_completed/DONE分支调用实际文本和答案投影helper。无phase组的adapter完成ID是 `[message-A,message-B]`，公开start只有A，completed只有 `{id:A,text:"First answer.Second answer."}`，最终候选也是拼接文本。完全相同的显式 `phase=final_answer` 对照得到A/B两个独立公开项，最终候选只有 `Second answer.`。0外网、没有完整Agent turn/UI/数据库；并未声称已经做真机截图。首版探针把异步生成器直接传list.extend导致fixture TypeError，改为异步列表推导后两组通过，不作为产品缺陷。

**根因/用户影响**：兼容未分类文本的provisional状态跨越了原生message完成边界，用户看到的消息分段、消息身份以及最终回复内容与Codex不同；明确最后答案不能再从原生两项正确选择。

**去重**：W5AG2-07/报告26原四子项分别为多工具重复hidden assistant、参数裁剪、关闭live streaming的commentary完成丢失、后续commentary段落丢失。本条无需任何工具或关闭流式，而是两个原生无phase message的真实done边界；现有显式final item身份测试正控仍通过，不推翻已修四子项。前端本轮确认未报同一项，主审同意独立触发边界，不仅凭同文件合并旧ID。

**验收**：原生message真实完成后结束其公开生命周期与文本槽；两个无phase message和显式phase正控都保留各自ID、正文及顺序，最终文本选择最新非空完成项；保留同一message多content part/transport delta、晚到phase与工具前置文字的既有正确行为。


## AUDIT261205-CORE-010

**状态：真实Responses SSE adapter与生产错误调度器探针确认；P2，待修复。**

**触发条件**：普通Responses流内的`response.failed`返回容量错误，error没有Retry-After header。A为`policy_capacity_unavailable`；B为`server_is_overloaded`且普通message带`Try again in 123s.`。后者的文案是测试用合成错误说明，不是HTTP头。

**参考期望**：`codex-api/src/sse/responses_error.rs:26–31,86–103`按结构化code分别生成PolicyCapacityUnavailable和ServerOverloaded，二者的retry_after仅来自error.headers；只有rate_limit_exceeded/slow_down从文案补充等待。`protocol/src/error.rs:489–491`明确让这两种容量错误只有server_retry_delay才可重试，无header即终止。`codex-api/src/sse/responses.rs:1133–1175`内联测试还验证unknown_error文案即使写rate limit/try again也不变成限流延迟。

**当前调用链**：

1. `backend/llm/errors.py:333–359,644–674`没有policy_capacity_unavailable类型；`openai_adapter.py:1394–1400`将其按未知failed错误提升为NETWORK。`provider_stream_error_event.py:269–270`仅为busy执行无server_delay不重试门控，所以A继续普通退避重试。
2. `openai_adapter.py:1357–1364`允许任意错误含`try again in`就设置retry_after_seconds，`:1423–1427`又无条件从文案补一次。B虽正确归busy，到了上述门控时已有伪造的server_delay，随后`:288–289`覆盖本地退避并实际排入123秒重试。
3. 普通server_is_overloaded、没有header也没有此文案时仍正确终止；这条只指类型缺失和retry hint来源丢失，不将已有busy门控整体误报为缺失。

**探针**：`probe_capacity_error_retries.py/.json`调用真实OpenAIAdapter.stream_chat（httpx.MockTransport SSE）、provider_error_details、DefaultStreamRetryPolicy与handle_provider_error_event。复用现有test_provider_failure_ladder._drive，仅turn lifecycle/terminal sinks及等待边界用内存替身，记录等待后立即返回，没有真实等待、网络、完整Agent或数据库。5组结果：A→NETWORK/retry；普通busy无header→finish；busy仅文案→retry/123秒；busy真实header→retry/2秒；rate_limit文案→retry/123秒。后两组保留正控。日志里的“Retrying stream”由纯policy预先打印，最终是否重试以生产owner返回action及waits为准，不能用日志误读普通busy控制组。

**用户影响**：服务端没有明确给容量重试建议时，本应停止的请求仍被重复发送并让用户等候；非限流错误的任意文案可改变等待时长。

**去重**：旧`AUDIT261204-LLM-01`/报告07:130–155具体问题只有60分钟WS上限、response.interrupt以及flex_unavailable/budget_reached/slow_down。该报告还把普通busy无Retry-After正确跳过列为排除项，本探针确认那个正控仍正确。这里新增不同code及“仅文案”的明确来源边界；不是旧slow_down未解析、也不是W5AG2-11非有限数防护。因此记净新CORE-010，不推翻旧项已修部分。

**验收**：依据结构化错误类型和retry hint来源决定重试；两类容量错误没有合法Retry-After时终止，有header按其等待；仅限流code允许文案补充delay。未知/普通错误中的相似文案不能改变参考指定的类型与server delay。


## AUDIT261205-CORE-011

**状态：生产队列、完成观察器、继续策略与投递helper的组合探针确认；P2，待修复。**

**触发条件**：Responses发出有非空文本的final_answer message完成项，当前没有显式用户steer或trigger_turn邮件，因此正常把queue_only邮件延后；之后同一回合因A：阻塞Stop Hook提供有效feedback，或B：response.completed明确end_turn=false且无工具，继续下一次采样。下一采样前已有/新到queue_only协作邮件，未发生另一个工具完成或显式用户输入来意外重开队列。

**参考期望**：`core/src/session/turn.rs:667–674`任何model_needs_follow_up都重新accept_mailbox_delivery_for_current_turn；`:824–842`阻塞Stop Hook追加continuation后也显式重新开放，再继续采样。`core/src/stream_events_utils.rs:577–586`中的正常final项延后仅适用于最终结束，不会阻止这些已决定继续的步骤读取邮件。

**当前链路**：

1. `provider_stream_event_dispatch.py:152–162`在真实item_completed调用observer；`turn_kernel.py:364–372`对final/无phase非空助手完成项调用defer；`turn_input.py:324–340`转为NEXT_TURN。这一步本身正确。
2. A路径`answer_acceptance.py:112–145`保留答案、追加feedback、reset文本并返回retry；`final_answer_orchestrator.py:137–140`直接转发retry。两处均未重开queue。
3. B路径`turn_iteration_execution.py:377–384`调用`provider_follow_up.py:12–30`保留原生项并reset文本后返回retry；同样未重开queue。end_turn=false已有实际重采样，不是“缺少continuation”的问题。
4. 下一次`turn_iteration_admission.py:233–249`调用mailbox/parent投递；`mailbox_delivery.py:345–355,481–482,818–819`检查mailbox_deliverable，因此NEXT_TURN会在读取消息源前直接return0。
5. 已有恢复入口只有初始begin_turn、显式enqueue_command、工具完成调用`turn_kernel.accept_mailbox_after_tool_item`；普通同回合继续不经过它们。故这里不是消息已经被ACK丢失，而是继续期间不被投递，至少延迟到后续工具/用户输入/下一回合。

**探针**：`probe_continuation_mailbox_phase.py/.json`使用生产TurnInputQueue、TurnKernel观察/重开方法、两类continuation helper、ContextBuilder和inject_subagent_mailbox_updates。只跳过TurnKernel持久构造；HookResult为内存blocked反馈，消息源为一个内存SwarmMessageRecord。A真实策略返回retry；B直接运行保留helper，executor返回retry由源码确认。两组都保持next_turn，注入0、消息源读取0、history无child result；仅调用现存reopen方法后，同一消息正控注入1并进入history。没有运行完整Agent、数据库、外部模型、真实工具或Hook子进程，未把合成Hook结果当作Hook运行验证。

**影响**：助手已被要求继续工作，却无法看到当前回合的协作结果，可能再次生成缺少子代理证据的回复；queue_only消息也不会主动开启新回合，不能依赖终态后自动补送。

**去重**：旧W6BE1-05/报告33:157–175只覆盖blocked判断、Live/历史保留分裂、memory-consolidation用量；本条前提恰为正确blocked=true，并覆盖无需Hook的end_turn=false。旧W5AG1-01关注provider失败时错误ACK，本例成功provider而未进行mail读取；CORE007是已注入邮件被compaction过滤并ACK，也不同。按明确触发和生命周期缺口计CORE011一个净新项，两种继续原因不拆重复项。

**验收**：已决定继续同一回合时重新开放其邮件交付，再执行下一次输入采样；A/B两条链都能消费queue_only邮件。真正结束的final仍延后邮件，sealed/旧turn_id不能被重开，新的用户steer与工具完成保持现有正确行为。


## AUDIT261205-CORE-012

**状态：实际 Responses SSE adapter、继续回合辅助函数与快照往返探针确认；P2，待修复。**

**触发条件**：Responses 返回 `response.completed` 且 `end_turn=false`，包含普通原生 `type: message`。MiniCode 正确保留该消息供同一回合继续采样；之后经 checkpoint/会话保存再恢复时丢失原生消息。即使外部快照正确保存了该原生项，加载路径也再次将它删除。

**参考期望**：`core/src/stream_events_utils.rs:93–114,443–449` 将已完成的原生 ResponseItem 克隆进 `record_annotated_conversation_items`；`core/src/session/mod.rs:4003–4030,4080–4153` 保留原生项入历史并转为 RolloutItem；`rollout/src/policy.rs:26–29,81–101` 明确持久化 `ResponseItem::Message`；`core/src/session/rollout_reconstruction.rs:536–542` 恢复为 annotated history。`protocol/src/models.rs:1103–1124` 的原生消息包含 id、status、encrypted_content、分块content与phase等可选字段；这些不是仅供界面显示的文本。

**当前行为与真实链**：

1. `backend/llm/openai_adapter.py:1543–1558,5527–5529` 在 `end_turn=false` 时正确保留原生 message。`backend/agent/turn_iteration_execution.py:377–384` 调用 `provider_follow_up.py:12–30`，后者通过 `append_assistant_history` 把该组 provider_items 保存到真实 ContextBuilder。
2. `backend/agent/context.py:431–445` 的 `_sanitize_provider_items` 允许 agent_message/reasoning/function_call等，**遗漏普通 message**，并非内容无效或超长才过滤。导出在6669行调用该函数；导入在7052行再次调用。
3. AppServer 真实保存/恢复消费者为 `backend/app_server/turn_bridge.py:3294–3333` 的 export/save_context_snapshot 与 `:1394–1398` 的 load_snapshot。有效的内部 LLMMessage 快照也触发，与客户端手动传入的 thread/resume.history 格式无关。
4. `backend/llm/openai_adapter.py:6206–6237` 在内存续跑时原样发送该原生message；恢复后 native item消失，走普通assistant文本fallback。简单例子中顶层phase仍由LLMMessage保留，不能泛称每个phase都丢；但原生id/status/分块content不再存在，且其他原生专用字段无法由文本重建。

**探针**：`probe_native_message_snapshot.py/.json` 使用本地 MockTransport 合成无害 SSE，运行真实 adapter → retain_provider_follow_up → ContextBuilder.export_snapshot → JSON往返 → load_snapshot → `_build_responses_input`。导出前reason-one和message-one都原样存在；导出后只剩reason-one；恢复后的wire将message-one替换为 `role: assistant/content: Intermediate./phase: commentary`，无原生id/status。独立给导入快照补回native message仍被load剔除。reasoning作为正控完全保留。没有真实网络、完整Agent、磁盘checkpoint、AppServer RPC或UI运行，不把源码消费者验证称为端到端复现。

**用户影响与边界**：同一段对话恢复前后的模型输入原生项不一致，恢复后丢失消息身份与原生内容结构，破坏正确续传/前缀复用契约。探针没有证明具体服务返回400，也没有证明可见纯文本必丢失。

**去重**：旧 `AUDIT261204-W9BDR-13` / STATE-02 是客户端 `thread/resume.history` 原生ResponseItem[]未经转换直接写内部history，损坏非message项；本条使用内部正确生成的LLMMessage.provider_items，普通保存/恢复即过滤message，根因与入口不同。CORE009是公开流式item合并，与此持久化白名单不同。旧客户端retain标记问题也不覆盖原生message类型，计净新CORE012。

**验收**：含end_turn=false原生message的真实模型历史经过导出/导入/恢复后，provider-visible原生项及顺序保持一致；覆盖普通文本、多个message、phase、annotations及opaque字段，同时保留不合法JSON项拒绝与现有reasoning/Anthropic校验。


## AUDIT261205-CORE-013

**状态：生产 prepare、技能快照与实际激活消费者探针确认；P2，待修复。**

**触发条件**：同一活动回合中技能/插件配置被刷新，下一次迭代已经为 context 与 run_context 建立新技能快照；随后输入显式 `$skill` steer。初始启用、刷新禁用时仍注入旧技能；反向由禁用变启用时也仍按旧目录漏掉激活。这里不要求仅靠文件修改即时改变一个尚未刷新的稳定回合快照。

**参考期望**：`ext/skills/src/host_snapshot.rs:21–25` 明确优先选当前 step 的 HostSkillsSnapshot；`core/src/session/turn.rs:1303–1337` 从这个同一快照取可用技能、disabled_paths、显式选择并 load_skill_prompts。`core/src/skills.rs:91–143` 在环境/访问绑定变化时重建 step 快照。这里比较的是“已经准备好的当前 step 快照被实际选择消费者使用”，不声称参考对所有本地配置修改都立即刷新。

**当前真实链路**：

1. `loop_components.py:209–230` 构造一次 TurnIterationRuntime，`turn_iteration_runtime.py:84` 保存 `self.skill_manager`，整个 while-loop 复用此 owner。
2. 配置通知消费者 `ws/agent_runner.py:4059–4077` 为活动 run 调 `invalidate_plugin_capabilities`；`run_context.py:219–225` 写新配置、dirty 与 revision。插件安装成功入口 `tools/plugin_install.py:243–248` 也标记 dirty。通知/安装入口本轮只做源码核验。
3. `turn_iteration_runtime.py:193–197` 的 host-only 分支实际 snapshot(force_reload=True)，重新 bind context 并更新 run_context.skill_manager；环境分支235–260同样刷新。`environment_runtime.py:226–243,267` 使用新配置生成并发布 manager。
4. `skills/manager.py:180–223` 构造新 manager/loader 快照，旧 manager 不被就地修改。`context.py:1080–1098` 绑定当前新快照本身正确。
5. 随后的 `turn_iteration_runtime.py:645–648` 仍将旧 `self.skill_manager` 传入真实 `activate_turn_skills`；`skill_activation.py:88–101,204–213` 据旧目录 detect/load，向 state.prompt_context.skill_injections 注入正文。刷新后没有给 runtime 字段重新赋值。
6. `loop.py:359–363` 虽会更新 iteration_executor.skill_manager，但发生在 admission 之后，且更新的是另一个 owner，不能补偿刚刚的 steer 激活。

**探针与边界**：`probe_refreshed_skill_activation.py/.json` 执行真实 host-only prepare → SkillManager.snapshot → ContextBuilder.bind_skill_manager → activate_turn_skills。使用仓库既有 SKILL.md 作为只读数据，内存 ConfigLayerStack 在启用/禁用间切换；无关模型绑定、工具schema、history-notes 与插件工具安装为替身。激活完成后用 sentinel 停在持久输入 admission 之前，实际 prepare 的 snapshot rollback 仍执行。A：新 context/run_context 都不可见该技能，dirty=false/applied_revision=1，但旧 runtime 注入1；刷新 manager 对照0。B反向配置：新目录可见但 runtime 注入0，对照1。未运行完整 Agent、真实插件安装/RPC、模型、UI、skill脚本或工具；不声称禁用技能可绕过可执行工具权限。

**用户影响**：界面配置/当前提示目录已经生效，显式 steer 的技能正文却按旧目录选择，造成禁用的流程继续进入提示或新启用流程不起作用；同一步骤的技能目录与实际内容选择不一致。

**去重**：旧 H-APP-SKILL-INPUT-DROPPED 是结构化 skill 输入项未贯通，当前链已具备贯通；本例纯文本 `$skill` 即触发。HARNESS-SKILL-CATALOG-DELTAS / CTX-01 处理目录增量与消息放置，不覆盖激活 owner 的旧对象。W4MP-02 涉及 cloud_catalog 分页、失败退避、MCP resource generation 和 selected_plugins，当前探针只读本地 host 技能、无云/MCP。按新消费者断链记 CORE013。

**验收**：当前迭代已发布的新技能快照被 steer 的显式选择及正文加载共同使用；启用→禁用和禁用→启用两方向、host-only与环境刷新均覆盖。保持未发生刷新时的回合快照稳定性、结构化技能路径选择和已有工具权限检查。


## 旧 AUDIT261204-W5AG2-03：未能解析的记忆引用仍作为正文公开

**状态：生产净化器、流式投影与最终item提交helper探针确认；本子项P2，不新增ID，不将旧4个子项整体重开。**

**触发/期望**：模型已输出完整 `<oai-mem-citation>` 开标签，但内部body不构成可解析的MemoryCitation；例如参考自己的fixture `Answer<oai-mem-citation>source` 在EOF结束，或完整闭合但entry不合法。`utils/stream-parser/citation.rs:133–141,163–168` 明确以任意body `source`/`y` 验证隐藏并提取，`inline_hidden_tag.rs:123–139,167–180` 不依据body语义决定可见性；实际完成消息消费者 `core/src/stream_events_utils.rs:53–59` 先strip，再单独parse。无效引用可以不生成引用对象，但控制标签仍不会成为用户正文。

**当前链**：`stream_sanitizer.py:137–145` 对已闭合标签先parse，失败直接visible.append完整标签/body；`:267–289` EOF只隐藏可解析body或特定内层开标签开头的截断body，普通未能解析body回退open_tag+body。真实 `provider_text_projection.py:59–65,91–103` 将feed/finish返回内容继续投影，最终选择与 `item.completed` 均保留这段控制语法。

**探针**：`probe_memory_citation_projection.py/.json` 用生产ThinkingStreamSanitizer → project_provider_text_chunk → finish_provider_text_item → build_answer_commit_projection，含跨chunk开标签。两类无效body均进入最终候选和公开completed text；有效闭合/有效EOF两个正控均只显示Answer且正确提取引用。没有provider、完整Agent、UI或记忆检索，不宣称任何真实用户秘密泄漏，只证明协议控制语法污染正文。

**去重与边界**：旧报告26的W5AG2-03明确覆盖EOF无条件隐藏契约，报告106验证的是有效/特定截断body。本条是该引用子项的残余边界，因此沿用旧ID；自闭合think、CommonMark状态、有效EOF引用和特殊token流式进度的已修结果不据此推翻。闭合与EOF两个表现同属parse与可见性错误耦合，不拆两项。

**验收**：完整隐藏标签确定后，正文是否被成功解析为MemoryCitation独立于可见文本投影；未完整的开标签前缀保持参考原文语义，已有有效引用正控继续通过。


## AUDIT261205-CORE-014

**状态：实际V8 CodeVM、生产CodeExecutionRuntime与Store消费者探针确认；P2，待修复。**

**触发条件**：脚本A调用 `store("shared","tentative")` 后yield并继续等待，在A尚未完成时启动脚本B读取同一key；或随后terminate A，再启动脚本C读取。如果此前已提交baseline，B/C均错误读到tentative。

**参考期望**：`code-mode-runtime/src/runtime/callbacks.rs:250–257` 只写当前isolate的stored_values与stored_value_writes；`runtime/mod.rs:321–344` 在Result携带写集合。`cell_actor/mod.rs:387–421` 若已终止/取消则不提交，否则调用 `commit_completion`；`session_runtime/mod.rs:286–303` 把取消门控、完成发布与写集合扩展绑定。该文件46–48、170行还明确新cell只快照会话已提交值。`session_runtime/tests.rs:100–168` 专门证明终止拒绝等待中的store提交，下一cell load得到undefined；这不是推测的事务语义。

**MiniCode调用链**：

1. 模型工具 `tools/code_execution.py:188–206,230–234` 进入真实runtime.execute/wait，terminate参数确实到达runtime。
2. `agent/code_execution_vm.js:163–168` 把store写入当前isolate并立刻加入updates；`:244–247` 每次drain随packet取出updates。
3. `agent/code_execution.py:369–375` 在每个packet上先对updates调用会话 `self.store.put`，然后才检查done；yield、等待工具或timer期间已提交，而非等完成。`code_execution_store.py:150–158` 直接改全会话values。
4. 新cell启动 `code_execution.py:335` 从self.store.values快照，故立刻看到A的未完成写入。`:420–450` 取消/清理只处理任务、VM、输出receipt，没有撤回或拒绝先前写入。

**探针**：`probe_code_store_completion.py/.json` 使用真实V8 CodeVM加载生产JS、真实CodeExecutionRuntime.execute/_run/wait、真实Store和空ToolRegistry；仅把worker传输替换为同进程CodeVM adapter，无任何嵌套工具或模拟VM packet。正常完成writer先写baseline作正控；A写tentative、输出stored、yield后等待一个会立即取消的timer。A仍running时会话值与B输出已为tentative；真实wait(terminate=true)返回cancelled后C仍输出tentative。引用范围内的参考Rust源码/测试只读，未声称已编译运行参考crate。未运行worker子进程、provider、UI或完整Agent，未改任何文件型用户数据。

**影响与边界**：脚本组合流程会消费尚未完成或已被取消步骤的中间数据；用户停止脚本后，后续计算仍受残留store值影响。本条只要求会话JSON存储服从完成门控，不要求撤销已经执行的外部工具效果，也不把所有异常结果都视作必须回滚（参考普通error Result也可完成提交）。

**去重**：旧TOOLS-05是wait等待/steer；TOOLS-07和H-CODE-EXIT/NOTIFY/YIELD是VM控制与通知；W9BDR-14是terminate时输出segments错误报告running；ENV-08是worker隔离/CPU/清理；报告71的运行时BoundedOutput项是输出收集限额。均不覆盖store写入提交时点或取消后的共享值，因此计净新CORE014。

**验收**：store写集合到正常完成发布时才对新cell可见；终止赢得完成竞争时不得提交，已有baseline保持；正常完成后的load、同cell内先store后load与既有cell的快照视图保持正确。


## AUDIT261205-CORE-015

**状态：生产命令开始事件、前端投影与实际 ExecCell JSDOM 消费者确认；P3，待修复。**

**触发/参考期望**：`rg --files webview/src`、`ls ./dist`、`rg TODO packages/app/node_modules/`、`find app/build -type f` 等合法简单命令被识别为列表或搜索活动。`shell-command/src/parse_command.rs:1687–1703` 的 `short_display_path` 从末尾跳过 src/build/dist/node_modules，分别保留 webview、`.`、app、app；`:1212–1220` 还专门验证 `./dist` 应显示 `.`。当所有段都被排除（如单独 src/），回退完整去末斜杠路径，仍显示 src。

**实际链路**：`backend/agent/command_actions.py:39–40` 仅取basename，`:259,316,321–336` 把该值放到列表/搜索 path。`tool_events.py:242` 由真实 tool_call_start_event 发布字段，结果路径 `tool_execution.py:2390–2392,2554` 同样重算。前端 `lib/tool-call-reducer.ts:480` 保留字段，`chat/chatSurfaceState.ts:244–245,295–308` 带入执行cell，`cells/activityCellHelpers.ts:58–65` 直接显示 path，`ExecCell.tsx:69,192–197` 最终渲染标题旁的目标。因此前四例分别显示 src、dist、TODO · node_modules、build；多项目中常见 src/build 的所有者信息被隐藏。

**桌面参考消费者**：Rust `app-server-protocol/src/protocol/item_builders.rs:172–179` 原样传列表/搜索 path。本条桌面参考明确来自旧版26.1120.50957/build30866的已有抽取目录 `.tmp/codex-desktop-reference-26.1120.50957-30866/webview/assets/async/`，不是当前/Applications的26.1123，尚未据本条验证新版本bundle。该目录 `49792.d8d33ace73.js` 字符片段5361700–5362350将CommandAction映射为list_files/search，5372800–5374100逐项映射至exec.parsedCmd。`268134.7ec32865a9.js` 的m88r模块359700–362300以parsedCmd.path选择列表/搜索的folder标题；其ivPw依赖位于49792的5475617–5475732，仅trim、去前导`./`并规范斜杠，不补回父路径。这是旧版真实桌面活动标题链的静态核查，未运行参考桌面；文件完整SHA见本条随附 `probe_command_path_labels.reference.json`。

**探针**：`probe_command_path_labels.py/.json` 调生产 tool_call_start_event/parser，七例事件经JSON进入 `probe_command_path_labels.test.tsx` 的真实入站normalizer、reducer、projectMessagesToTurns、ExecCell。最终7/7通过，`probe_command_path_labels.consumer.json` 保存4个差异与3个正控（普通目录、单独src、普通文件读取）；每例展开后原始完整命令保持。只在JSDOM显示，未启动完整Agent/模型/网络/命令执行/桌面窗口，也未读取命令所指文件。初版探针缺output外TSX的React解析别名、之后证据保存误用Vite改写的import.meta.url，两处夹具错误已纠正，不计产品问题。

**现装版本追加核验**：直接只读 `/Applications/ChatGPT.app/Contents/Resources/webview.asar`，26.1123当前主模块 `webview/assets/async/400187.2ef54b8a93.js` 的5648484–5650284仍原样映射CommandAction.path，5659758–5661558仍生成exec.parsedCmd；5762294起ivPw仍仅规范显示路径。真实m88r标题消费者位于 `407859.5bc662e7bb.js:字符122439–127639` 与 `719845.cab377efad.js:字符364422–369622`，search/list均直接用path构造folder文案，与旧版相同。完整archive/entry/SHA/实际读取范围已追加到reference.json，保留旧版证据；本次只读源码，未运行原版窗口或把整包搜索当全文读取。

**去重及边界**：旧W5AG1-13/报告25四子项为shell壳解包、head/tail旗标、AST/shlex异常和远端cwd解析，142验收同样没有short_display_path；不重开这些已修边界。前端FE001–024未报此项。这个展示偏差不改变命令执行路径、安全授权或展开后的原始命令，按P3独立记录。

**验收**：列表/搜索路径缩短遵循参考跳过集合与全过滤回退规则，普通路径、Windows斜杠、单独src/、query包含斜杠及read的完整path保持正确；真实活动标题与原始命令展示同时核验。

## 旧 AUDIT261204-LLM-01：WebSocket 取消确认后过早复用，旧完成事件进入下一请求

**状态：真实 loopback WebSocket、生产取消 waiter、OpenAIAdapter parser/连接池探针确认；本子项P2，待修复。** 沿用旧ID，不新增CORE，也不重开60分钟连接上限、trace header键或其他错误分类子项。

**触发条件**：Responses WebSocket已收到旧请求的response.created，用户取消正在等待的生成；服务端合法按`response.interrupt.accepted(old-response)`→`response.completed(old-response)`返回。随后同一thread的新turn发起完全不同的用户请求。另一个独立的确认边界是accepted携带其他response_id；当前也会被误当作有效确认。

**参考期望与实际调用链**：

1. `codex-api/src/common.rs:426–444`明确区分Drain/Cancel并要求继续消费到完成；`core/src/session/turn.rs:3759–3765`在真实回合取消路径发送Cancel。
2. 通用`codex-api/src/endpoint/responses_websocket.rs:920–945`要求ACK属于当前response，accepted本身不结束排空；`:990–1030`等完成和所需ACK都到达后才允许结束。`:408–440`在消费者已离开时分离旧socket清理，新请求可建立独立连接。普通回合测试`core/tests/suite/pending_input.rs:1700–1810`覆盖accepted先到、旧完成仍被gate阻塞时新请求使用第二连接完成；不是只拿Guardian行为替代普通回合契约。
3. 参考`ext/guardian-v2/src/async_scorer/sampler/connection_pool_cancellation_tests.rs:23–52,102–127`另覆盖ACK→completed、completed→ACK都完整排空后复用，以及错误response_id拒绝；这是共享传输契约的附加例证，本条不声称已验证MiniCode Guardian路径。
4. MiniCode真实入口`provider_stream_wait.py:63–70`→`first_byte_waiter.py:34,66–67,79–85`取消正在执行的`__anext__`并等待清理。`responses_websocket.py:346–352`捕获取消调用interrupt；`:175–178`一见accepted就置`_interrupt_reusable=True`返回，既未检查response_id也未消费之后的旧完成。
5. `responses_websocket.py:383–389`据该标记把socket归还thread池。新请求`:305–344`发送自己的response.create后直接读取socket上尚未消费的旧response.completed。`openai_adapter.py:3740–3777,3808–3851`走真实响应解析、产生TEXT_CHUNK/USAGE/DONE并据旧完成建立新baseline；没有后续响应身份门控将其拒绝。

**探针结果**：`probe_websocket_cancel_drain.py/.json`使用真实`wait_for_provider_event(cancel_event)`、真实本地TCP WebSocket服务器、生产`OpenAIAdapter.stream_chat`和连接池。服务器确认第二个response.create的input为`NEW QUESTION`；新完成内容固定为`FRESH_ANSWER`、input_tokens22，旧完成为`STALE_OLD_ANSWER`、input_tokens11。

| 服务端取消响应次序 | 取消后idle连接 | 下一请求输出/输入用量 | 连接数 |
| --- | ---: | --- | ---: |
| 合法accepted(old)→completed(old) | 1 | STALE_OLD_ANSWER / 11，随后DONE | 1 |
| accepted(wrong-id)→completed(old) | 1 | STALE_OLD_ANSWER / 11，随后DONE | 1 |
| completed(old)→accepted(old) | 0 | FRESH_ANSWER / 22 | 2 |
| interrupt.failed(old) | 0 | FRESH_ANSWER / 22 | 2 |

四例均已取消且最终pending cleanup tasks为0。主审复跑曾遇生产250ms等待后仍有pending read，初版探针过早aclose导致夹具竞态；现按owner语义有界等待清理任务结束再close，生产timeout未改，重跑4/4。后两例是不会污染新回答的正控，其中completed先到目前保守关闭，参考可在完整握手后复用。前两例证明新请求的模型输出被旧请求完成覆盖，并将旧usage交给新请求；未运行真实供应商、完整Agent/UI/持久化或工具，所以不把它扩大为已实测用户数据落盘错误或工具执行。

**去重与核销边界**：旧报告07:130–155已包含response.interrupt取消复用；Gate131:27–30称该子项闭环，却没有验证“确认与完成双条件、response_id匹配”。本条作为该子项残余，不单开净新ID。当前60分钟重连和其他错误码修复不因本条被整体推翻。

**验收**：取消后旧完成事件与usage只属于旧请求；合法两种ACK/完成次序都完整排空或退役socket，错误/缺失ID与failed/timeout不能放回可用池。下一请求必须得到自己response的文本/用量，旧完成仍未到达时不得阻塞替换请求。用真实adapter和生产取消入口复验四组及完成延迟边界。


## CORE-016：Guardian总超时配置未进入实际审查截止时间

**触发条件**：开启自动审批审查，在标准`auto_review.timeout_ms`设置有限预算（例如20ms），或设置0以禁用该审查总截止时间。与第一方分类器可用性无关，普通自定义provider同样可达。

**真实调用链**：`backend/config.py:1356`已用`AutoReviewConfig.from_mapping`接收字段，`guardian/config.py:28,42–45,72`保留数值；但`guardian/service.py:143–145`仅构造`now + GUARDIAN_REVIEW_TIMEOUT`再与父deadline取最小。`guardian/config.py:325`另外硬写reviewer的max_turn_seconds=90，`guardian/runtime.py:644–650`再以这个值限制真实QueryEngine。配置没有到达总预算消费者。

**参考**：`config/src/config_toml.rs:583–590`声明包括setup/retries的总预算、默认90000ms和0禁用截止时间；`core/src/config/mod.rs:4758–4764`实际转换为Some(90s)、指定Duration或None；`core/src/guardian/decision.rs:175`将该值交给review，`ext/guardian-reviewer/src/deadline.rs:1–68`的Unlimited不触发截止，但仍处理取消。不是把独立传输超时当无限制。

**已运行探针**：`probe_guardian_config_consumers.py`与同名JSON。时间分支使用真实service→pool→GuardianRuntime→QueryEngine、生产配置解析器及设置层；仅LLM返回由明确的100ms延迟fixture提供，不替换服务计时/状态/最终assessment。

- 省略值：约90秒剩余预算，允许回复，正控。
- timeout_ms=20：解析结果20，reviewer收到约89.995秒，100ms延迟回复仍approved，最终assessment也approved（首次测得133.5ms）。
- timeout_ms=0：解析结果0，但reviewer仍收到约90秒有限deadline；未真实等待90秒，结果仅证明无限deadline没有传入。
- 20ms配置另加20ms父deadline：真实timed_out及最终assessment timed_out，证明fixture和取消/截止消费者本身有效。

**影响与限制**：用户配置的小预算不能终止慢审查；希望关闭总预算的0仍有90秒上限。未调用外部模型、真实shell、AppServer/UI，也不声称模型批准内容不安全。该脚本还含下方旧circuit子项，共7组；断言通过是复现差异和正控，不是parity通过。

**去重**：报告48的W8RS1-16仅列circuit/history prompt/history output/browser2/CUA1这6个键，没有timeout；TOOLS-11是输入/图片预算，W10HRS-07是guardianReview入口，均不覆盖总截止时间配置。因而本条记净新CORE016，circuit严格沿旧ID。

**验收**：默认值仍90秒，正整数覆盖包括setup/retries的总预算，0仅禁用review总截止；父取消与独立传输超时仍生效。用真实reviewer harness与延迟回复确认有限预算不会迟到批准，并检查0传到所有二级deadline/max_turn_seconds消费者。

## 旧 AUDIT261204-W8RS1-16：default熔断仍进入strict结构错误分支

**仅此子项**：标准`auto_review.circuit_break_action`省略或显式default，在同一普通回合连续三次真实Guardian deny后，仍写`too_many_denials`结构错误。不是缺少字段解析，也不以本证据重开Browser/CUA及历史摘要配置。

**当前链与参考**：`guardian/config.py:29,46–52,73`解析default/strict，孤立helper`format_circuit_break_interruption:100–119`没有生产调用；真实`guardian/service.py:440–459`无条件写`run_context.turn_abort_error`。`query_terminal.py:235–245`把它投影进最终terminal.error；`agent/runtime.py:3425–3451`把普通被中断child带入Guardian特例outbox，`mailbox_delivery.py:780–800`形成要求用户确认才可继续的errored消息。参考`config/src/config_toml.rs:588–614`明确default仅warning+interrupt、Strict才有结构error；`core/src/guardian/review_request.rs:338–346`实际用Strict条件过滤ErrorEvent。

**真实消费者证据**：同一个`probe_guardian_config_consumers.py`通过生产V2 spawn→child QueryEngine→GuardianReviewService三次deny→cancel→durable terminal→parent outbox→模型通知投影。三组分别省略/default/strict，子代理effective配置均与输入一致；三组都得到terminal.error.codex_error_info=too_many_denials、父通知同码、模型输入要求“until the user explicitly confirms”。strict是正控；前两组是差异。原有partial output三组均保留。

Reviewer回答由ControlledRuntime注入固定deny，父子harness、service、终态持久化及outbox消费者都是真实产品；不存在真实被拒绝shell执行、外部模型或UI。临时状态目录在本域output内创建并在脚本退出清理，留下可复验脚本/JSON。

**去重与核销边界**：报告48:356–375即含该键，Gate167:12声称AutoReviewConfig+format helper已完整落实，但实际消费者未调用。沿旧W8RS1-16补证，不计净新；既有strict熔断阈值和部分输出保留没有被本条否定。

**验收**：default和省略值保留warning/interrupt，但不写strict专属结构错误，不生成由该错误驱动的父代理errored通知；strict保持当前错误身份。需真实child终态和父通知消费验证，单测孤立format helper不足。


## 旧 AUDIT261204-W10APP-02：发送者证据900字节预算误按字符计算

**触发条件与影响**：主机会话委派携带合法sender provenance，最近用户消息或紧邻助手上下文包含多字节文字；渲染字符数不超过900，但UTF-8字节总量超过900。本地会把参考要求省略的内容完整放入Guardian输入。此子项仅P3预算/省略契约差异，不宣称伪造来源、权限放大、错误批准或无界内存。

**真实链**：`turn_iteration_runtime.py:734–759`admission调用`capture_sender_user_messages`并记录fragment；`guardian/sender_context.py:235–322`由活跃sender/持久化来源得到retained上下文；`sender_evidence.py:92,99`用Python字符len对用户以及用户+助手执行900门控；`guardian/prompt.py:244–246`直接将render结果交给reviewer。Reference `ext/guardian-reviewer/src/sender_evidence.rs:1–47`选择最近3条exchange，`core/src/context/guardian_sender_messages.rs:55–74`分别以String.len（UTF-8字节）执行900门控和omission通知。原报告61/Gate127把该阈值误述为字符，不能代替当前参考源码。

**已运行**：`probe_guardian_sender_bytes.py`及JSON使用生产capture→owner record/snapshot→service/pool→GuardianRuntime/QueryEngine，直接检查真实reviewer模型收到的sender区段：

| case | 用户渲染字节 | 助手渲染字节 | 实际模型输入 | reference预算应有行为 |
| --- | ---: | ---: | --- | --- |
| ASCII850字符 | 857 | 0 | 完整用户、无省略 | 保留（正控） |
| 中文400字符 | 1207 | 0 | 完整用户、无省略 | 用户不可用提示 |
| emoji230字符 | 927 | 0 | 完整用户、无省略 | 用户不可用提示 |
| yes + 中文助手300字符 | 10 | 912 | 用户+助手完整、无省略 | 保留用户，省略助手并提示不完整 |

四例通过表示当前差异和正控被复现。发送者retained内容、活跃lookup及模型回答均是显式内存fixture；未运行完整admission、跨会话transport、真实provider、shell或UI。参考期望来自实际Rust字节门控源码，没有声称运行参考Rust服务。临时runtime状态在本域output创建后清理。

**去重**：旧W10APP-02包含GuardianSenderMessages预算与render，因此继续原ID；Gate127:17和Gate128的来源保护修复没有覆盖UTF-8预算。只补这一P3子项，不把原P1认证/非人类消息过滤整体重开；TOOLS-11的总输入/图像预算不重复本次单exchange900字节约束。

**验收**：用户和配对助手都按渲染后UTF-8字节计数，边界900保留、901省略；中文/emoji与ASCII在真实reviewer输入上的遗漏提示应遵循相同预算，同时保留用户优先和来源隔离。

## AUDIT261204-W4LM-07 — PAC程序分支仍未按请求URL执行

**状态：旧ID特定PAC子项续证，P2；生产client、真实PAC文件和本地TCP四例完成。**

**触发与影响**：系统只配置PAC，脚本按目标URL把`/via-a`交给代理A、`/via-b`交给代理B、其余交给DIRECT。当前三个目标全部走代理A；企业按目的地址分流的模型连接可能走错代理或无法连接。未实测外部敏感流量，不扩大为凭据泄露结论。

**参考**：`http-client/src/outbound_proxy.rs:281–293,347–378`将目标URL送入系统解析；`:685–691`缓存键保留每个完整目标URL的独立决策。`outbound_proxy/macos.rs:221–245,276–284`把`target_url`交给`CFNetworkExecuteProxyAutoConfigurationURL/Script`执行PAC，`:169–176`才取执行结果的首个代理或DIRECT。此处仍只支持首个结果路由，不把后续failover缺失报为差异。

**当前真实消费**：`OpenAIAdapter.__init__` (`backend/llm/openai_adapter.py:2566–2568`)用`application_http_client`构造实际HTTP通道；`backend/application_network.py:404–414`取得`provider_httpx_proxy_kwargs`。`backend/llm/proxy_policy.py:306–346`既不接收目标URL也不执行脚本，仅`re.search`首段PROXY/HTTP等字符串并以PAC文件地址缓存；`:376–378`调用时丢弃已有`base_url`。即使为每个目标重新创建真实client，仍取同一个脚本文字路由。

**动态证据**：`probe_proxy_pac_routing.py/.json`运行4/4。静态PAC→A、匹配第一分支→A两正控符合；第二分支期望B却由真实A端口收到HTTP请求；DIRECT分支期望直连origin也由A端口收到。只有`_read_os_system_proxy_snapshot`是明确fixture，文件读取/缓存/解析/client构造/HTTP发送为生产代码，三台TCP端点都在loopback。受控PAC用Node实际执行获取期望；没有运行CFNetwork、外部provider、完整LLM/UI，也未改用户系统代理配置。临时PAC全部自动清理。

**去重/边界**：旧报告21把动态系统/PAC能力纳入W4LM-07；Gate137:16仅验证“静态PAC发现”后把整项标PASS。这里仅重开目标URL条件执行缺口，不重开wss回退、CIDR/通配符、URL规范化或静态PAC对照。系统代理和环境代理优先级也存在源码差异，本条未据此另开未经真实入口验证的子项。

**验收**：相同PAC文件对不同URL正确执行各分支，DIRECT也保留；按完整目标URL缓存，已修静态代理及无PAC场景继续工作。

## AUDIT261204-W8RS1-03 — GCP所选credentialFile未进入真实认证命令

**状态：旧ID具体credentialFile消费者续证，P2；生产设置解析→ModelRuntime→factory→真实子进程→主/侧HTTP请求三例通过。**

**触发与影响**：配置合法绝对`model_providers.gcp.credential_file`并使用默认或自定义命令认证。当前运行时owner完整保留路径，但命令没有收到对应环境覆盖；有环境`GOOGLE_APPLICATION_CREDENTIALS`时继续用环境文件，否则落到命令默认ADC行为。用户选择的服务账号文件因此不参与实际认证，可能请求失败或仍使用另一个已配置身份。实测仅合成令牌，未访问真实Google账号，不声称已实证越权。

**参考契约**：`model-provider-info/src/lib.rs:190–192`明确credential_file仅进入认证命令环境；`model-provider/src/auth.rs:316–331`在GCP的每个command auth owner上注入`GOOGLE_APPLICATION_CREDENTIALS`。`login/src/auth/external_bearer.rs:117–127`将该env送入真实子进程。`model-provider/src/gcp/mod.rs:43–55,123–132`把owner的认证用于请求。AppServer `gcp_setup.rs:51–58,153–183`保存/验证同一个credential_file，入口与运行时衔接。

**当前真实调用链**：`backend/app_server/extended_handlers.py:2155–2181`解析credentialFile并交给setup；`backend/llm/gcp.py:302–319`落盘到两个配置表。`:274–280`仅在可选setup校验时临时注入所选文件，`gcp_command_config:105–111`和`GcpAuth:137–149`正常推理构造从不读credential_file。`model_runtime.py:225–232`把完整配置捕获给GcpAuth但无消费；`command_auth.py:156–169`因此只继承原环境/显式auth.env。`llm_adapter_factory.py:587`保留该request_auth进入OpenAIAdapter，真实HTTP使用错误来源的token。

**动态证据**：`probe_gcp_credential_file.py/.json`三例：未显式选择文件、仅ambient的正控使用ambient；显式selected+ambient仍由真实命令读ambient，两个实际HTTP请求都是合成`ambient-file-token`；显式selected且无ambient时命令没看到文件、两个请求都是合成默认ADC token。每例含`simple_chat`侧请求和`stream_chat`主请求，两者均完成合法Responses解析。认证命令/凭据JSON/Responses服务器是明确fixture；解析、runtime owner、factory、子进程runner、adapter和loopback TCP为生产路径。无setup RPC、Google SDK/服务、真实凭据或UI，临时目录自动清理。

**去重**：旧报告48 W8RS1-03纳入account/gcp/setup的credentialFile配置；Gate168:13仅验证相对路径拒绝及通知listener后把整项核销。本次仅续证已存配置到推理消费者断链，不重新声称RPC不存在、不重开Bedrock向导或恢复通知。该子项未见本轮services账重复。

**验收**：显式credential_file在新建和刷新认证命令时覆盖ambient变量，省略时保持ambient/default行为；真实主/侧请求使用同一所选凭据owner，setup验证与后续推理保持一致。


## AUDIT261204-W11RPC-11 — 自定义模型目录跨配置归属残留

**状态：旧ID仅model_catalog_json归属/移除子项续证，P2；6例真实配置与消费者探针完成，根审独立阅读并复跑通过。**

**触发与影响**：同一宿主进程先读取项目A的合法`model_catalog_json`，再读取未配置目录的项目B；或者从A移除此配置后重读。B和移除后的A都继续使用A的模型上下文窗口。随后项目C加载不同目录，B又转而使用C的窗口。实测所有新建配置预算、ModelRuntime模型、factory adapter能力和草稿选择响应一致受影响；未运行模型请求或压缩，不宣称已观察到400/对话丢失。

**参考契约**：`core/src/config/mod.rs:2317–2347,4399`将目录加载进当前Config；`core/src/thread_manager.rs:1113–1120`将该配置自己的目录交给`ThreadModelCatalog.for_config`。`core/src/thread_manager/model_catalog.rs:150–171`只有相同provider、目录、auth owner等条件才复用，否则以调用者目录构造manager；`model-provider/src/provider.rs:709–719`及`models-manager/src/manager.rs:504–515`将明确目录封装在独立StaticModelsManager，而非进程全局覆盖。这里比较的是配置自己的catalog选择，不误报reference对子线程继承启动目录的有意fallback。

**当前真实链**：`backend/config.py:551–570`有目录时调用全局register，无目录则直接返回空；`backend/llm/model_catalog.py:244–257,273–301`把目录写入全局字典并供全部查找使用，clear函数没有生产调用。`backend/config_helpers.py:158,842–872`因此为其他配置返回旧目录的上下文/档位。`backend/config.py:1507–1525`将错误窗口用于TokenBudget；`model_runtime.py:258–273`及`model_runtime_definitions.py:1031–1086`用同一元数据构造实际模型；`llm_adapter_factory.py:527–587`交给adapter。`draft_model_selection_service.py:18–23,69–75`虽新建专用runtime，仍先加载同一个全局目录，所以隔离意图没有贯穿消费者。

**动态证据**：`probe_model_catalog_owner.py/.json`使用三个本域临时工作区及真实受信任项目配置，目录fixture从当前reference完整ModelInfo复制，只修改context/max上下文限制，未使用仅本地接受的缺字段伪目录。六例均符合复现断言：

| 场景 | 自己有目录 | 期望窗口 | 五个生产消费者实际窗口 | 结果 |
| --- | --- | ---: | ---: | --- |
| 冷启B | 无 | 272000 | 272000 | 正控 |
| 加载A目录 | 有 | 120000 | 120000 | 正控 |
| A之后读取B | 无 | 272000 | 120000 | 差异 |
| A移除目录后重读 | 无 | 272000 | 120000 | 差异 |
| 加载C目录 | 有 | 240000 | 240000 | 正控 |
| C之后读取B | 无 | 272000 | 240000 | 差异 |

五个消费者是AppConfig.llm、AppConfig.token_budget.total、ModelRuntime.get_model、实际factory生成adapter.capabilities以及draft_model_selection返回值。零mock；无provider HTTP、AppServer RPC、浏览器或完整Agent回合。目录/state文件全部在本域output临时目录内并自动清理。

**去重**：报告70 W11RPC-11已包括model_catalog_json运行时消费；Gate175只调用helper验证一次自定义slug命中，未覆盖独立owner与撤除配置。继续该ID，不重开default_permissions/openai_base_url/audio/check_for_update四键。目录schema完整性、空目录拒绝、解析失败后全局污染虽有源码线索，但未纳入本次已复现子项；基础/云模型6.1-terra遗漏为另一候选。

**验收**：每个Config/ModelRuntime拥有自己的目录快照；A/B/C交错加载、刷新和删除配置后，五个实际消费者均跟随自己的有效配置，其他工作区读取不改变其上下文窗口。


## AUDIT261205-CORE-017 — Terra请求能力目录遗漏导致选项不进入真实HTTP

**状态：净新P2；3模型各主/侧请求，共6次真实loopback HTTP完成，根审独立阅读并复跑通过。**

**触发与影响**：正常配置已支持的`gpt-6.1-terra`并选择`model_verbosity="high"`和`service_tier="priority"`。基础目录正确返回500000/872000窗口，但请求能力回退成未知模型，发送的Responses body没有`text.verbosity`或`service_tier`。所选输出详略和Fast档位未实际请求；未实测外部服务延迟/收费，不声称已观测质量或账单变化。

**参考**：`models-manager/models.json:353–356,514–520`明确Terra支持verbosity并提供priority。`core/src/client.rs:1262–1290`依据此记录使用用户verbosity或模型默认值，构造text并过滤支持的tier；`protocol/src/openai_models.rs:1144–1148`保留模型支持的非default档位。该行为对参考的正常配置模型成立，非第一方账号限定功能。

**根复核补充**：主审独立补读`core/src/client.rs:1295–1316`，确认`use_responses_lite`沿用同一请求构建并保留text/service_tier；两端实际消费者与本项边界通过复核。

**当前根因与消费**：`backend/llm/source-model-request-capabilities.json`缺少Terra整条记录；`model_request_policy.py:142–150`将其回退为`support_verbosity=False, service_tiers=[]`，`:154–166`丢verbosity、`:138–139`过滤priority。`llm_adapter_factory.py:687–690,762–769`通过真实session工厂给adapter绑定该策略；`openai_adapter.py:3004–3036`因此不写两字段。基础`model_catalog.py`的Terra记录已存在，不能补该记录后就假定独立请求能力目录也完整。

**动态证据**：`probe_terra_request_metadata.py/.json`从真实settings.json加载，使用生产ModelRuntime、create_session_llm、policy和OpenAIAdapter；每模型执行`simple_chat`和`stream_chat`，loopback端点记录实际收到的JSON并返回合法Responses完成。

| 模型 | 参考期望两请求 | 实际两请求 | 判定 |
| --- | --- | --- | --- |
| gpt-6.1-sol | verbosity=high，tier=priority | 两字段都存在 | 正控 |
| gpt-6.1-terra | verbosity=high，tier=priority | 两字段都缺失 | 差异 |
| unknown-fixture-model | 两字段都省略 | 两字段都缺失 | 未知模型fallback正控 |

未patch任何生产函数；HTTP服务器/完成文本是明确fixture；不运行外部provider、完整Agent、UI、云目录发现或NodeREPL审批消费者。首次内存fixture漏传create_session_llm的model_override，补正确调用参数后再运行正式探针，该fixture错误不是产品issue。

**去重/范围**：旧SKL-06原报告18及Gate116只涉及reasoning枚举与`model_catalog.py`中Terra基本上下文/effort记录；本探针专门确认旧基本目录修复仍工作。本项是另一个`source-model-request-capabilities.json`注册点到真实wire消费者，按新ID计数、互参旧项，不把SKL-06整组重开。admission/context另外两份JSON也缺Terra，并能观察spawn版本/NodeREPL来源helper差异，但未完成实际工具注册/审批消费，本条不以此宣称安全绕过；Bedrock/GCP模型名单也不纳入本项。

**验收**：请求能力目录包含当前reference的Terra记录；用户选择的verbosity与priority在真实主/侧请求中出现，未知模型的能力保守回退继续正确。

## AUDIT261205-CORE-018 — V2语音打断只停本地播放，缺少上游会话音频截断

**状态：净新P2；生产AppServer入口、持久仓储与真实loopback WS五场景完成。主审已独立读完整探针、两端实际消费者并复跑通过；参考Rust为源码核验。**

**触发**：V2已经接收带`item_id`的有效输出PCM，接着收到`input_audio_buffer.speech_started`，其`item_id`省略或匹配当前输出项。参考向上游发送`conversation.item.truncate`，带当前输出项、`content_index:0`及累积已发音频时长；当前只转发`itemAdded`，完全没有截断请求。参考不要求对不匹配的item发送截断，本条严格保持这一条件。

**真实参考链**：`codex-api/src/endpoint/realtime_websocket/protocol_v2.rs:28–58,109–137`将输出音频及speech_started解析成事件，`core/src/realtime_conversation.rs:2446–2464`送进实际`handle_realtime_server_event`。`:2889–2924`先积累输出、后在speech_started时取出当前音频并发送truncate；`:3051–3093`按samples_per_channel或解码PCM字节/声道计算并累加毫秒，`:2935–2987`在完成、取消和handoff时清理旧状态。不是仅从测试推断应有行为。

**当前真实链**：`backend/app_server/service.py:14214–14348`实际构造并启动`RealtimeRuntime`；`backend/realtime/runtime.py:93–96`处理WS帧，`:164–170`仅投影输出音频，`:218–219`仅投影speech_started，完整runtime中无输出音频时长状态或truncate发送者。`frontend/src.v2/composer/realtime-controller.ts:376–389`确实调用`interruptOutput()`停止本地播放，因此本项不声称麦克风打断后仍继续播放；缺口在服务端会话的音频/转录上下文裁剪。后续回答可能基于未按参考裁去的输出；实际远端模型影响尚未实测。

**动态证据**：`probe_realtime_transport_lifecycle.py/.json`前五例使用真实`handle_thread_realtime_start`、隔离`ConversationRepository`、通知序列化、生产runtime与TCP WS；上游帧和配置端点为显式fixture。连续两帧各480单声道样本/24000Hz，匹配item与省略item两例期望`audio_end_ms:40`，经过双向FIFO屏障后实际都无truncate；未给samples_per_channel的例子由有效base64 PCM提供相同时长。错误item、response.done之后、无输出音频三例不截断正控符合条件。没有修改解析/分派或凭空给runtime塞状态。

**去重**：12-04报告03的REALTIME-01只要求AppServer接到既有runtime、正确通知及voiceSessionId参数，甚至将既有状态机写成“高度对齐”；报告55核销的是该接线。W5FE1-01是前端停止/设备失败，W7FE2-08是closed时转录UI收口，均未要求V2上游音频截断。精确搜索最新全部报告及历史issue命名文档未找到`conversation.item.truncate`/`audio_end_ms`/`speech_started`对应项，按新ID记录，不重开已修接线。

**验收边界**：累积、换item、无/错item、PCM推算、完成/取消重置按参考分支匹配；保留本地播放中断。此次没有实际播放/采集音频、外部Realtime provider、参考Rust服务或Electron界面，五例通过只表示差异/正控被复现。

## AUDIT261205-CORE-019 — V3既有通话旁路连接缺少独立停止与恢复生命周期

**状态：净新P2；生产AppServer入口与真实loopback WS三场景完成。主审已独立读完整探针、两端实际消费者及完整sideband/existing_call参考并复跑通过；参考Rust未动态运行。**

**触发/影响**：客户端已创建的V3通话通过`transport:{type:"existingCall",callId:...}`附着后，调用`thread/realtime/stop`。当前发送`session.close`再关闭socket，会请求结束客户端拥有的原通话；参考只关闭观察旁路transport。另一分支是既有通话旁路短暂1011断线：当前立即结束runtime并发`closed(reason:error)`，参考在200ms起步、上限5秒的退避后重连同一call，保留转录和未送达的文本/交接内容。这两处来自把旁路直接复用普通WS会话生命周期；不声称所有普通WS断线也应自动重连。

**真实参考链**：`app-server-protocol/src/protocol/v2/realtime.rs:285–303`明示existingCall属于已由客户端创建/协商的通话。`core/src/realtime_conversation.rs:826–846`→`realtime_conversation/existing_call.rs:77–107`建立观察连接并交给专用sideband task。停止经`realtime_conversation.rs:2327–2353`→`:1392–1407`取消token；`sideband.rs:139–143,194–206`调用`close_sideband_transport`，明确注明不能使用会发SessionClose的writer.close。`codex-api/.../methods.rs:486–498`只发WS正常关闭帧。`sideband.rs:146–181,216–221`仅V3且非策略拒绝的transport loss进入退避重连；连接稳定30秒重置退避，重连404/410终结，完整文件226行已经逐段读取。

**当前真实链**：AppServer start/stop实际消费者为`backend/app_server/service.py:14214–14348,14407–14423`。`backend/realtime/transport.py:178–208`虽按existingCall路径附着且不发送session.update，但`:303–310`只按version判定，所有V3关闭一律`session.close`。`runtime.py:83–120,394–401`读异常后直接最终清理，没有sideband重连分支、已有call身份/转录恢复owner或待发送恢复队列。

**动态证据**：同一`probe_realtime_transport_lifecycle.py/.json`后三例：1）普通V3 websocket结束时本地上游能收到session.close（传输捕获正控，只对应writer.close接口合同，不宣称执行参考完整stop链）；2）existingCall真实请求路径为`/v1/live/frontend-call-fixture`，stop同样收到session.close，和参考detach合同相反；3）上游1011关闭后生产task已经终态、AppServer status inactive、closed reason error，350ms后连接数仍1。第三例不是仅凭等待超时推断，任务退出与终态通知同时给出不能继续重连的证据。

**去重/范围**：旧REALTIME-01为AppServer接线且已修，本项是在真实接线后证实已有通话的独立生命周期缺失；DTX-08涉及桌面窗口释放/语音claim停机，W5FE1-01涉及本地UI停止失败，均不含V3旁路detach/retry。最新报告全部及历史issue命名文档精确去重无对应条。两个分支以同一“旁路复用普通WS生命周期”归口，不重复计数。

**验收边界**：existingCall及core-created WebRTC旁路停止仅detach，普通主动关闭保持其自身合同；V3短暂断线按同call恢复，策略拒绝/404/410/用户stop正确终止并保留未交付数据语义。动态仅覆盖existingCall，core-created WebRTC分支为源码推导，未跑SDP/媒体宿主、外部第一方服务、真实通话或参考Rust服务。原通话实际被结束的服务端后果来自SessionClose协议，不冒称已挂断真实用户通话。
