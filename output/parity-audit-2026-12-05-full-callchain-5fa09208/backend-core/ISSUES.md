# Backend core 对齐审计（持续进行）

基线：`5fa092081aec7786d25860deb4340742090954b2`，分支 `codex/wave44-dec1-parity-fixes-20261204`；结论基于当前工作树，逐文件 SHA-256 见 `coverage.jsonl`。此次仅写审计文档，未修改产品、未动态复现。下列为新确认差异，不能代表整个责任域的未处理总数。

## 未处理问题

- [ ] `[AUDIT261205-CORE-001]` [P2] 动态工具返回的图文顺序被重排，音频不进入模型原始结果，完成事件丢弃媒体内容。
- [ ] `[AUDIT261205-CORE-002]` [P2] 客户端动态工具被一律当作独占写操作，独立调用无法按 Codex 契约并行。

- [ ] `[AUDIT261205-CORE-003]` [P2] 动态工具漏标第三方，绕过 Code Mode Only 严格延期与命名空间覆盖规则。
- [ ] `[AUDIT261205-CORE-004]` [P2] 注册动态命名空间时丢弃 description，模型永远收到空的命名空间说明。
- [ ] `[AUDIT261205-CORE-005]` [P2] 动态工具执行使用正确命名空间，但实时及恢复后的 ThreadItem 丢失工具身份，桌面专属呈现匹配失败。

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
