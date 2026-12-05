# Backend core 对齐审计（持续进行）

基线：`5fa092081aec7786d25860deb4340742090954b2`，分支 `codex/wave44-dec1-parity-fixes-20261204`；结论基于当前工作树，逐文件 SHA-256 见 `coverage.jsonl`。此次仅写审计文档，未修改产品。CORE 新问题尚未动态复现；旧 HOOKS-01 cwd 子项完成只读生产辅助函数探针，未运行真实 hook 子进程。下列不能代表整个责任域的未处理总数。

## 未处理问题

- [ ] `[AUDIT261205-CORE-001]` [P2] 动态工具返回的图文顺序被重排，音频不进入模型原始结果，完成事件丢弃媒体内容。
- [ ] `[AUDIT261205-CORE-002]` [P2] 动态工具、规范 exec_command 与写入型 write_stdin 被当作独占操作，独立调用无法按 Codex 并发契约执行。

- [ ] `[AUDIT261205-CORE-003]` [P2] 动态工具漏标第三方，绕过 Code Mode Only 严格延期与命名空间覆盖规则。
- [ ] `[AUDIT261205-CORE-004]` [P2] 注册动态命名空间时丢弃 description，模型永远收到空的命名空间说明。
- [ ] `[AUDIT261205-CORE-005]` [P2] 动态工具执行使用正确命名空间，但实时及恢复后的 ThreadItem 丢失工具身份，桌面专属呈现匹配失败。

## 旧项重开（不计入净新项）

- [ ] `[AUDIT261204-HOOKS-01]` [P2] 仅重开 tool_cwd 子项：shell 调用者先剥离 cwd/workdir，manager 的 TOOL_CWD 修复无法收到真实值；matcher 与异步并发子项不据此重开。
- [ ] `[AUDIT261204-W10HRS-02]` [P2] 仅重开规范 exec_command 的同调用沙箱拒绝重试子项：两处调度/重试门控只认 run_command；不据此重开 NeedsHumanApproval 护栏。
- [ ] `[AUDIT261204-W10HRS-03]` [P2] 仅重开 AppServer 规范 exec_command 的 acceptForSession 缓存子项：核心命令审批键只为 run_command 构造，exec_command 永远跳过缓存读写。
- [ ] `[AUDIT261204-W11RPC-12]` [P2] 仅重开 SubagentThreadEnvironments 子项：configured_snapshot_now 是活动 snapshot 的别名，线程环境配置更新未发布到独立继承绑定。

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
