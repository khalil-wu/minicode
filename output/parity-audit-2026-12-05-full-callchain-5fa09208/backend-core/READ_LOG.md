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

## 批次 7：规范 Shell/Unified Exec 输出消费与补丁拦截

- 第二批提交等待期只读完成的内容，在主审解冻后补记；写入前确认 HEAD `5d45a99c5eec69426a2e455350382c5063c546a2`、原分支、暂存为空。产品文件未修改。
- MiniCode全文补齐 `tools/command_tool.py` 1832行、`command_support.py` 815行、`monitor_tool.py` 700行；另初读完整 `agent/async_compaction.py`、`compaction.py`、`context_window.py`。保持 read-not-compared，不用全文阅读冒充全分支对齐。manager局部范围见coverage，未升级为全文。
- reference新增全文 `handlers/unified_exec/exec_command.rs` 403行、`preparation.rs` 318行、`write_stdin.rs` 157行、`handlers/unified_exec.rs` 182行；process_manager只读590–715、880–1150、1570–1845等局部，mod.rs只读208–218。
- TOOLS-10只重开shell apply_patch拦截功能子项：生产FrozenExecCommand不存在resolved_profile；两个真实execute入口无执行边界探针确认AttributeError，未应用补丁/运行shell。脚本和JSON保存。
- 新CORE-006：规范write_stdin复用monitor历史snapshot，三次真实helper输出A/A/A+B；reference消费pending应A/空/B。脚本和JSON明确说明内存合成command、wait_ms=0跳过规范5秒等待，不冒充真实终端端到端。
- 仍未正式计数的候选：exec等待0..60000与reference250..30000不符；one-shot output_schema仍含session_id；max_output_tokens=0边界。需要继续审查旧ID归属和实际影响。
- 截断检索输出不当作全文阅读；reference与产品引用行号已用nl复核。当前本域6净新CORE问题、5个旧ID特定子项重开，远未完成assigned inventory。

## 批次 8：压缩候选、客户端来源与恢复保留

- 全文读MiniCode compaction_v2.py/native_compaction.py/history_store.py/turn_context_runtime.py/token_budget_runtime.py/extension_history.py/model_metadata.py；context与AppServer仍按实际范围记录，不能因调用链跨到大文件就标完整。
- reference全文读session/async_compaction.rs233行、session/context_window.rs130行、compact_remote_v2_attempt.rs368行、compact_remote_v2_installation.rs308行、compact_remote_v2_media.rs107行、compact_retained_tool_outputs.rs20行、compact_pending_input.rs49行、compact_token_budget.rs69行。remote_v2仅490–844及1190–1242局部；history/rollout/inject/turn_input的补证均局部。
- 两个旧12-01 ID续审：HARNESS-RETAIN-CLIENT-TOOL-OUTPUTS 的AppServer retain字段未转成压缩器读取的client_authored（SDK tool-role还被历史repair丢弃）；HARNESS-RETAIN-CLIENT-DEVELOPER-MESSAGES 的inject转换只写content_metadata，SDK正确字段在export/load丢失。可复跑probe和JSON明确区分真实helper与合成AppServer toolOutput carrier，0网络。
- 已排除候选：history append只改revision不改generation，因此不是“每次追加就使异步candidate失效”；纯文本保留从前向后截断与reference一致，不能把媒体newest-first规则套在普通文本上。
- 仍待核验：异步压缩post-turn门控由前后调用者决定；pending unsampled mail的保留/summary插入需继续追入投递和实际采样边界；音频file budget需确认MiniCode实际支持范围。都没有先报issue。
- 当前本域6个净新CORE、7个旧ID特定子项续审；产品文件未改。新增helper只放本域output。

## 批次 9：未采样邮件的压缩交付边界

- MiniCode mailbox_delivery.py973行全文；admission/execution/context真实采样边界只读局部并落精确范围。reference compact_remote_v2.rs1534行含内联测试已完整读完，pending_input49行复核。
- 新CORE-007：原生完成/子代理进度在注入后、首次普通采样前被V2压缩过滤；pending notification IDs继续被后续成功请求ACK。reference保留未采样mail且将summary放在其前。探针用真实ContextBuilder.compact+本地MockTransport，捕获compactor与下一模型输入；ACK仅调用内存receiver，未执行真实普通推理/outbox/database，边界已写issue。
- 旧W5AG1-01是provider失败时过早ACK，本轮成功前压缩过滤根因不同，不据此推翻旧失败分支修复。
- 主审提醒其他任务可能改context/turn_bridge/compaction_v2，本批已复核sha：context b4f51d9d23ba8ef3cf95887dd6b3effdb2cb329167140023c0251022564d5483，turn_bridge e0477a2ec08ab9744736b8385223d295496474ad2cc98b559be530cd532197b4，compaction_v2 77cea8825924fe1df569a60fab032a1edcfcd8ec878c5d1e7a66f5d5ab5d8d5d。批8/9所指字段/路径当前仍在；产品只读。
- 当前本域7净新CORE、7旧ID续审；全库存覆盖仍未完成。接着继续大文件admission/execution和token-budget/compaction参考及provider链。


## 批次 10：回合末压缩阈值的实际消费者

- 全文补齐 admission421行、execution509行、token_budget_activation217行；新增 services/context_budget251行全文。参考 session/token_budget.rs247行全文，session/turn.rs仅局部640–715、830–930、1680–1775，明确不计全文。token_budget_activation首轮截断的65–135已补读。
- 旧W8RS1-14仅回合末压缩阈值运行时子项续审；与W6BE1-06交叉引用不重复计数。参数解析和status已经完成，但最终回答后的settle只处理TokenBudget/可选后台启动，普通摘要阈值无人消费。实际配置+ContextBuilder+两个生产helper探针证实600/950达到50%回合末阈值却无压缩，已记录明确模拟边界。
- 纠正首版探针fixture的公开compaction_count字段误用后通过；未把这个夹具错误当产品问题。未扩大成“所有异步compaction必错”，也未推翻旧字段/校验/owner已修项目。
- 当前本域7净新CORE、8个旧ID特定子项续审。context/turn_bridge/compaction_v2 SHA再次核对与批9一致。主审准备第三批提交，本批落盘校验后暂停本域写入，只读继续；没有暂存、提交或改产品。


## 批次 11：完整流式提供方调度、重试与 content-filter 指导

- 第三批提交冻结期仅阅读。解冻后确认 HEAD `58559232b65870e34b9b216c06f082e94855f1fb`、原分支、暂存为空后补记；工作树产品修改只读。
- 新全文读取15个provider调度辅助文件（runtime/failures/settlement/wait/activity/completion/response_recovery/control/event_dispatch/transport/error_event/attempt/follow_up/lifecycle，加policies/stream_retry），另error_withholding214行、loop_recovery160行、turn_recovery_runtime75行、llm/openai_errors54行。provider_event_projection667行、provider_protocol1154行、provider_text_projection259行尚未因这些调用者阅读而升级覆盖。
- reference完整读responses_retry.rs211行、context/content_filter_guidance.rs32行；session/turn.rs新增1891–2340局部，protocol/error.rs440–521、codex-api/sse/responses.rs425–480及prompts/model_messages63–64/267–285仅局部。openai_adapter仅新读1325–1480、2904–2945、5425–5700；errors/context其他准确局部见coverage。
- 新CORE-008：具体Responses content_filter协议类型缺少参考安全指导后继续回复分支。实际adapter+MockTransport、classifier/policy/withheld helper探针证实没有网页批时fatal/retry=false/recovery=false且没有developer指导；不模拟真实内容拒绝、不要求绕过政策、不把ContentPolicyViolation的终态算错。
- ref unbounded connection retry的5→60秒和来源/AWS门控已与本地对应链对读，未因“无限重连”名称误报。ContentFilter与网站artifact来源旧项去重说明写入ISSUES。
- 当前本域8净新CORE、8旧ID特定子项续审；全文件对齐未完成。当前context b4f51d9d…、openai_adapter2237a94e…、errors faa920be…已核SHA；全部探针与文档只在本域output。


## 批次 12：原生assistant item完成边界与公开文本投影

- 全文读取 provider_event_projection667行、provider_text_projection259行、provider_protocol1154行、stream_attempt687行、answer_commit_projection73行、final_answer_orchestrator160行。后者开头签名截断已单独补读1–65。全文阅读不代表所有JSON裁剪/遥测/metadata分支完成参考比较。
- reference session/turn.rs新增2340–2410及2890–3843（try_run_sampling_request完整）逐段读取；连同此前的1891–2340仍不是整个3843行文件全文。stream_events_utils仅350–460、489–580。开始/完成/最终文本链实际比对。
- 新CORE-009：独立已完成无phase message跨item合并，adapter原始A/B ID健在，生产projector/commit helper只剩A与A+B文本。显式final_answer phase正控保持两个item且最后答案B。探针保留实际SSE完成帧；不以随机chunk ID当真实消息、不冒称全Agent/UI/持久化复现。
- W5AG2-07四旧子项未覆盖此触发条件，根与前端去重已沟通；旧项不重复重开。partial_answer phase虽精确检索缺处理，但本批尚未独立证明实际用户影响，未报告。
- 产品只读，HEAD仍58559232；当前9净新CORE、8旧ID子项，未宣称全域覆盖。继续未读source/provider/AppServer大文件。


## 批次 13：完整错误分类与答案接受、保留调用链

- 全文补齐 errors.py927行；新增全文 answer_acceptance145行、answer_committer71行、answer_recovery195行。逐行阅读与对齐验证分开，覆盖标read-not-compared。
- reference codex-api/sse/responses.rs现已连续阅读1–710行（全文件2104行，后续测试尚未读）；responses_error.rs149行全文。provider_stream_settlement210–305、error_event220–285、transport118–155及protocol/error480–512复核此前读取范围。
- 新候选尚未计数：policy_capacity_unavailable无Retry-After的类型门控、非限流错误文案被当作Retry-After。需实际adapter到重试调度探针和旧LLM-01/已排除busy分支去重，不能因rg命中就开项。
- 当前仍9净新CORE、8旧ID特定子项；产品只读，HEAD58559232。第四批提交前完成本小批落盘并冻结backend-core写入，后续阅读待解冻补记。


## 批次 14：容量重试类型与完整回合生命周期续审

- 第四批提交解冻后核对HEAD c9d94d17527fc167dfb2e7f56e231f793ca5562c、暂存为空；产品只读。补记冻结期间10个agent文件全文，详coverage。turn_kernel995–1040首次输出截断后已补读。
- reference SSE responses.rs2104行及responses_error_parser_tests.rs47行全文；session/turn.rs新增1–960，stream_events_utils560–595局部，仍不称turn.rs全文。读取既有failure_ladder fixture72–146与core_model_audit_closure160–218仅辅助边界，不升级测试全文覆盖。
- CORE-010净新：两类容量错误仅header可重试契约被类型降级/泛化文案delay打破。实际SSE adapter+生产error owner五场景确认；借既有测试fixture记录但跳过等待/terminal持久化，边界写明。旧LLM-01具体三错误码与WS项不覆盖此触发，普通busy无header正控仍正确。
- 排除未证候选：partial_answer未出现精确处理不等于提前终止，end_turn=false确有executor重采样消费者及既有集成测试。新的Stop hook/end_turn=false后mailbox phase是否重新开放需继续核实，尚未登记。
- 当前本域10净新CORE、8旧ID特定子项；130条coverage，整个分配库存尚未完成。


## 批次 15：决定继续后的mailbox交付相位

- 沿已读turn/input/final链比对reference，新增session/turn.rs961–1260阅读；参考尚余1261–1890、2411–2889等范围。hooks/manager698–768、runtime_records275–323仅局部，不称完整。
- CORE011：final完成转NEXT_TURN后，正确blocked的Stop继续及原生end_turn=false继续都没重新open；真实injector甚至不读取消息源。生产helper组合探针两组均0，现存reopen正控同邮件1。限制、完整链、旧W6BE1-05/W5AG1-01/CORE007去重已写ISSUES。
- 本条只报告已决定继续的交付相位；final完成正常延后、end_turn=false实际重采样、消息未被ACK删除均已明确。
- 当前11净新CORE、8旧子项，共19项；产品只读，139条coverage，未完成全域审计。


## 批次 16：回合入口、准备边界与完整reference turn主线

- 补齐reference session/turn.rs1261–1890、2411–2889，连此前1–1260、1891–2410、2890–3843，现3843行全文逐段读完；不代表其所有extension/plan/realtime分支都与MiniCode逐项对齐。
- MiniCode新全文loop.py497行、loop_preflight221行、loop_hook_projection133行、turn_iteration_runtime844行。runtime首轮141–205截断已补读；原有工作树修改不触碰。
- 已确认同一while-loop每次创建新StreamTextState，但不重建TurnInputQueue，因此CORE011相位问题没有被入口重置补偿。模型downshift/comp_hash真实路径有旧模型compactor与新replacement，并非只换当前模型。
- 本批无新增问题，仍11净新CORE+8旧子项；143条coverage。继续其余分配文件和大文件实际缺口。


## 批次 17：模型快照、切换限制与通用回合辅助

- 全文新增model_activation308、model_execution102、model_request_hooks136、response_utils90、content_projection31、reference_context91、first_byte_waiter96、budget_termination91、cache_metrics97、lifecycle_errors10、execution_lifecycle66。reference session/step_activation.rs488行全文含环境与最终任务身份复核。
- 本轮暂未新增确认项。model_activation保留Guardian属性等价检查、原task存活检查和无await提交；不能仅看配置对象名称就报“活动模型任意切换”。reference_context固定summary及fallback权限行为待追真实source checkpoint字段/调用者，不先立项。
- 产品只读；154条coverage，11新CORE+8旧子项。库存545文件中已阅读全文96个（以coverage非partial且路径去重统计，非对齐通过数）；仍有大量未覆盖，不声称一字不漏完成。


## 批次 18：上下文前段、原生消息保存与恢复边界

- 恢复后核对HEAD c9d94d17527fc167dfb2e7f56e231f793ca5562c、原分支、暂存为空。补记上一窗口已经连续读完的context.py1–1425；本轮另实读6580–6710、6880–6910、7005–7180，adapter1535–1565/6090–6285及turn_bridge1370–1440/3260–3335。全文与局部严格区分。
- reference compact_model_fallback.rs79行全文；turn_context950–980，stream_events_utils60–115/400–455，session/mod3990–4185（分段），rollout_reconstruction420–475/505–565，protocol/models1088–1130，rollout/policy1–115局部。reference固定summary为None的checkpoint真实赋值已核实，撤销该候选，不开issue。
- CORE012新增：合法end_turn=false native message在export/load白名单两端均丢失，生产parser→continuation→JSON snapshot→input helper探针确认；reasoning正控保留，普通phase仍保留，未夸大为可见文本必丢或400。AppServer保存/加载消费者仅源码核对；W9BDR-13输入格式问题与CORE009流式投影不同，去重写入正文。
- 新探针只写本域output，零网络，不改产品。当前12净新CORE+8旧子项；157条coverage、96个全文路径，全545文件责任域审计仍未完成。


## 批次 19：上下文装配、指令刷新与世界状态

- context.py继续逐段完整读取1426–4035，结合batch18目前连续覆盖1–4035；其后只有先前标记的局部，未升级全文。包含用户/技能输入、prompt消息投影、runtime delta、model switch、环境/指令准备与microcompact分支。
- reference agents_md_manager.rs217行、context/world_state/model.rs148行全文；context_manager/updates.rs本批只定位并统计52行，未阅读，不算覆盖。指令管理参考以选中环境/权限/字节预算变更重新发现仓库，不因当前缓存存在就报告“指令从不刷新”。
- 本批无新确认项；普通与incremental model announcements规则不同，不能仅比较flag名称即开项。仍12新CORE+8旧子项；158条coverage、96全文路径；产品未修改。


## 批次 20：完整ContextBuilder下半与快照元数据

- 连续读取context.py4036–7327行，结合前两批已完整逐段读完7327行，SHA仍b4f51d9d23ba8ef3cf95887dd6b3effdb2cb329167140023c0251022564d5483。包括追加/重排工具结果、工具预算、usage、媒体隔离、压缩、TokenBudget新窗口、恢复/分叉、全量和增量快照全部分支。
- reference context_manager/updates.rs52行全文，本批其余reference沿用已记录范围，不把新读本地分支标记已完成参考对齐。暂无新的确认问题。
- context升级read-not-compared仅表示全文读完；全责任域现159条coverage、97个全文路径/545个分配文件，仍有大量参考和源文件覆盖缺口。仍12新CORE+8旧子项，产品只读。


## 批次 21：技能选择快照消费者与小型辅助模块

- 新全文skill_activation220、context_compaction_hooks46、user_instructions79、query_chain83行。skills/manager连续1–370仅局部；turn_iteration_runtime135–270/570–710与environment_runtime198–275复核既有完整阅读范围。现164条coverage、101全文路径。
- reference session/turn1260–1390技能选择复读，明确使用step捕获的HostSkillsSnapshot。新候选：运行中插件/技能配置刷新更新context/run_context的manager，runtime构造字段self.skill_manager仍旧，steer激活使用旧字段；目前仅源码线索，未完成动态消费者探针与全账去重，不列正式issue。
- test_skill_turn_snapshot_chain全文读作fixture参考，test_plugins_feature_chain284–390局部；测试文件不属于当前545产品清单，不计产品覆盖。
- 主审准备第五批提交，完成本记录后冻结backend-core写入；之后只读追查。仍12净新CORE+8旧子项。


## 批次 22：冻结期补读与刷新后的技能激活消费者

- 第五批提交前按主审要求仅追加8个同SHA累计记录，修正“后续局部复核覆盖了此前全文状态”的统计问题。第五批提交8d0e08509479b538778f43576f89d6a5cb20473a后核对分支/HEAD/暂存为空再解冻。未改变任何产品文件；后续累计只合并相同SHA，保留各次局部参考边界。
- 冻结期间完整读取checkpoint929、prompting875、codex_prompts196、run_context375；state先1–225后补226–374，现全文374；skills/manager补371–522，与此前1–370合为522行全文。参考core/skills.rs340、ext/skills/host_snapshot.rs38、host_prompt.rs115行全文（早前口头121为误记，本记录以实际115纠正）。全文阅读仍是read-not-compared，不代表每个分支完成参考对齐。
- loader33–205/300–455/556–615、agent_runner4020–4095、plugin_install210–265为新增局部；loop/runtime/environment/context等复读范围见coverage累计记录。permissions/context1–180作为probe构造辅助读取，不扩大为全文件覆盖。
- CORE013确认：实际prepare已发布刷新manager，但随后steer仍用构造时旧manager，配置禁用后注入1/新manager对照0；反向启用后注入0/对照1。生产prepare/SkillLoader/SkillManager/ContextBuilder/activate_turn_skills参与；无关模型/schema/notes owners替身、输入admission前sentinel停止，限制与旧项去重均记ISSUES。第一轮内存fixture漏传AgentState.user_message造成TypeError，修正fixture后两方向通过，不当作产品问题。
- 当前13净新CORE+8旧ID特定子项，共21条unchecked。187条有效coverage，107个最新全文路径，其中本责任域545库存内为105，另2个是跨域辅助文件；此前101等“全文路径”统计未与assigned交集区分，不能直接拿来作库存覆盖分母。仍远未完成全部文件和参考分支审计。


## 批次 23：流式净化、终态、公开投影与交互控制

- 新全文16个agent文件：max_output_recovery276、terminal_validation74、stream_sanitizer306、recovery_controller179、terminal_projection368、event_envelope145、run_events174、tool_stream_tracker60、tool_turn_runtime134、context_ledger85、public_projection685、value_utils36、lifecycle_generation115、lifecycle_observer155、control_tools87、iteration_budget15；另本责任域memory/citations全文。provider_text_projection1–140复核并累计此前相同SHA全文，不降级覆盖。
- reference citation.rs179、inline_hidden_tag.rs344、protocol/memory_citation.rs20、request_user_input.rs163、request_user_input_spec.rs146全文；stream_events_utils1–75为已读主线复核。参考明确存在root-thread限制、模式门控、非空options与自动Other规则，未据这些功能误报差距。
- 沿用旧W5AG2-03，新增仅记忆引用隐藏残余证据：完整开标签后的无法解析body，在闭合和EOF两路仍被公开。真实净化器→文本投影→最终item提交探针已确认，reference以任意source/y正文测试同契约；有效引用两个正控保持通过。只标本子项P2，不把旧P1四子项整组重开，不计净新CORE，也不声称秘密泄漏。probe无provider/UI/完整Agent。
- 当前13净新CORE+9旧ID特定子项，22条unchecked；205条coverage，最新全文124路径，assigned交集122/545。除此无新确认问题；恢复与终态剩余对照边界继续保持read-not-compared。


## 批次 24：Code Mode实际V8、控制器、共享存储与宿主协议

- 全文新增agent/code_execution461、code_execution_output137、code_execution_store158、code_execution_vm.py99、code_execution_vm.js252、code_host456、code_host_protocol28、code_host_worker235与tools/code_execution234行。code_host135–285首次输出截断后独立补读，不用搜索命中替代阅读。所有产品文件保持只读。
- reference core/tools/code_mode的output76、execute_handler260、wait_handler250及code-mode-runtime/session_runtime/mod326全文；runtime/callbacks220–290、runtime/mod310–350、cell_actor/mod365–442、session_runtime/tests90–176、cell_actor/tests650–683仅局部。参考cell自身snapshot共享store视图是明确契约，已排除“已启动cell不读后来提交值”的猜测。
- CORE014净新：store写集合在未完成的packet已发布到session，其他cell可读；终止后仍残留。实际V8运行生产JS，生产runtime.execute/_run/wait与Store全部参与，仅以同进程适配替代worker传输，无嵌套tools/provider/UI/完整Agent。已提交baseline正控通过，running writer与cancelled writer后的读者都得到tentative，参考提交门控与测试要求保留baseline。没有假造VM packet或真实60秒等待，timer立即由terminate取消。
- 旧报告71的W11CRT-08输出限额当前仍有相关线索，但本批未复验完整多模态/滚动输出消费者，未因此新开或整项重开。CORE014与TOOLS05/07、H-CODE控制、ENV08、W9BDR14、W11CRT08的不同根因/边界已记录。
- 当前14净新CORE+9旧子项，共23条unchecked；214条coverage，最新全文133路径，assigned交集131/545。全文与完整参考对齐继续严格区分。


## 批次 25：命令活动目录标签、真实前端消费者与小型模块补读

- 第六批提交c15514c8c1dcbdf72332f30a3131b9e49b671908解冻后核对分支/HEAD、工作树与空暂存区；产品保持只读。压缩摘要未保留冻结期10个模块和两份参考的确切文件名/范围，不虚补；本批重新实际读取再记录。
- 新全文command_actions443、agent_identity133、agent_registry184、elicitation101、progress90、shell_version59、tool_common8、tool_issues30、turn_markers24、visualization_roots139、worktree_owner_upgrade55、diagnostic_store188、__init__1与agent_names101行。首轮合并输出截断的shell_version、四小模块、visualization_roots已独立补读。environment_prompt仅1–345，未计全文。
- reference elicitation100行全文；agent/registry200–320、shell-command parse_command1180–1245/1680–1715/2365–2405、app-server item_builders140–190局部。desktop 49792的commandActions映射和exec消费者、268134 m88r的list/search标题、ivPw路径显示函数只读明确字符片段，不升级整个bundle覆盖。其余小模块没有完整reference比较，status保持read-not-compared。
- CORE015新增P3：缩短目录名遗漏跳过src/build/dist/node_modules，4例标题只显示通用尾段。生产start event/parser→真实前端normalizer/reducer/turn projection/ExecCell JSDOM共7/7，另3正控及所有展开完整命令均正确。旧W5AG1-13四子项与前端FE问题不重复。无实际shell执行/网络/Agent/参考desktop运行，不夸大成权限或文件路径错误。探针两次夹具错误（output外React别名、import.meta.url证据路径）修正后通过。
- 同SHA后续局部重读的tool_events/tool_execution按累计记录保留之前的全文范围、reference与issue_ids，不降级。当前15净新CORE+9旧子项，共24条unchecked；235有效coverage，最新全文147路径，assigned交集145/545。全责任域与所有参考分支尚未完成。


## 批次 26：环境/指令全链、History/Notes、侧聊与采样完成边界

- environment_prompt补346–508成为全文；instruction_discovery995、markdown_scopes225、history_notes276、side_conversation281、thread_sample193、extension_actions412、nested_tool_events230及tools/history_notes279、schemas439行全文。markdown_scopes、schemas尾部与参考environment首次总输出截断已独立补齐。context/config_layers/adapter局部复读按相同SHA累计，不覆盖已有完整读取信息。
- reference environment/world_state590、agents_md560、history-notes/backend114/extension233/tools459、context-fragments/side_conversation105、tools/catalog_tool_message46行全文；app-server/thread_sample仅348–440，session/mod仅5170–5235。参考全文不代表本地所有行为完成动态对齐。
- 排除新误报：project_root_markers经ConfigLayerStack.project_instruction_config排除项目层；原生sample capture分支实际跳过普通delta，仅传native done/指定tool added，不能把collect_sample的普通text fallback当作Responses必定接受未完成流；普通Notes images/加密输出拆分、并行写门控和legacy hint失败不回退链已源级对照。没有新的确认issue。空catalog描述字符串覆盖边界仅候选，未完成真实消费者与旧项去重，不登记。
- 按主审要求补CORE015现装参考：版本26.1123.101703来自ChatGPT.app Info.plist，直接只读webview.asar中的400187/407859/719845的具体commandAction/exec/m88r/ivPw片段，完整SHA与entry进reference.json。旧26.1120参考保留，正文明确版本；ExecCell目标标题行校准为192。未在本轮再次运行已通过的consumer探针（主审独立复跑）。
- 当前仍15净新CORE+9旧子项，共24unchecked；250条有效coverage，最新全文157路径，assigned155/545。产品只读、未暂存/提交；仍继续未读大文件及参考分支。


## 批次 27：Query辅助、turn diff、worktree与LLM传输基础

- 本批新增16个全文：attachment_policy500、plans391、conversation_query_guard351、query_recovery254、journal_compaction283、turn_diff_tracker406、runtime_spans223、tool_result_persistence221、worktree344；LLM的sse189、openai_streaming197、openai_usage215、openai_payloads123、responses_websocket393、model_request_policy166、reasoning_effort85。attachment/plans是在压缩恢复后重新逐段读取，所有范围按实际EOF记录；已有产品修改未触碰。
- reference core/turn_diff_tracker.rs403全文，core/tools/events570–670局部。reconcile_local_paths全库搜索没有生产调用，不能将这个闲置helper与参考不重读磁盘的契约差异当作实际shell行为缺陷；新增/删除/rename的基本聚合实现与所列参考逐分支核对。其余LLM/Query模块参考仍待继续，不因全文读取升级parity通过。
- 第七批冻结后只读追查Responses WebSocket取消复用链，loopback探针仍仅内存候选；没有写入正式issue或新probe工件，本批仍15净新CORE+9旧子项，共24unchecked。细节将在解冻后的批次单独登记与复验。
- 当前266条有效coverage，195最新路径，173全文路径，其中assigned171/545。仅backend-core审计目录写入，无产品修改、无暂存/提交；全责任域和参考分支尚未审完。


## 批次 28：WebSocket取消握手、排空与下一请求真实消费

- 第七批0f19bd10ee1b1d12433cf4ee2878bf3a0190fc04解冻后重新核对cwd/branch/HEAD、工作树与空暂存区，仅本域output写入。冻结期间已逐段全文读完reference codex-api/endpoint/responses_websocket.rs1573行；common415–462、session/turn3740–3795、pending_input1580–1650/1690–1810、model_request255–365及guardian取消测试1–175都是局部，不当全文。
- 生产responses_websocket393、first_byte_waiter96、provider_stream_wait91复读；adapter735–770/2895–2945/3720–3885/4500–4620与provider_stream_runtime1–130、async_cleanup1–170仅新增局部。相同SHA累计所有旧范围/参考/issue，保留既有全文状态。
- 旧LLM-01仅取消复用子项续证：合法accepted→completed立即复用socket，下一NEW QUESTION真实请求消费旧回答/usage11并DONE；错误ACK response_id同样。生产wait_for_provider_event取消入口、真实loopback TCP WS、生产OpenAIAdapter parser/连接池四例probe已保存；completed先到/failed两个正控新连并得fresh22。参考普通turn取消测试也明确replacement不消费旧完成；Guardian测试只是共享传输额外证明。无外部provider/工具/完整Agent/UI/持久化，不把当前观测扩大到未运行消费者。
- 初轮内存直接task.cancel后第二请求server记录存在调度观察竞态，正式probe改用生产cancel_event waiter并等待server确认第二create，结果稳定；不是产品第二create缺失。主审首次独立复跑遇到生产250ms清理超时、pending1时probe立即aclose与未结束__anext__相撞；探针已按生产owner语义有界等待pending任务settle后再close，不改生产timeout，重跑4/4。该夹具同步错误不记产品新增。探针4/4仅表示差异及正控复现，不是parity通过。
- 当前15净新CORE+10旧ID特定子项，共25unchecked；272条有效coverage、196最新路径、173全文，其中assigned171/545。全域继续未完成，产品保持只读。


## 批次 29：Guardian传输、异步分类与保守边界复核

- 新全文15个guardian模块：connection_pool334、async_sampler323、async_config208、async_request240、async_decisions189、heartbeat75、truncation21、skills43、images71、manual_approval59、reconciled69、context112、contract108、async_conversation284、async_service710。压缩前逐段已完整实际读取；本批登记并复读服务比较入口和Decisions全文，没有触碰产品。
- reference新增全文guardian-reviewer/assessment120、guardian-context/images212、guardian-v2/async_scorer/decisions423、sampler/response79、trusted_skills73、truncation78行。早前摘要估算的assessment/images/skills/truncation行数以当前wc实际EOF纠正。classification270–360、decisions_tests232–325为局部；tests首次合并输出截断不算全文。
- 排除误报：Guardian连接池未完成取消会关闭连接，与普通LLM-01独立；同步assessment宽松JSON/default与参考一致；用户技能canonical目录/数量预算和图片4张/8MiB基本约束已对读；异步会话仅提交更新索引、失败保留旧committed history。全文件仍read-not-compared，不能把这些局部结论扩大为全部通过。
- Decisions仅保留候选：本地conversation分支async_service459无条件unsupported_evidence，reference classification331–334对prepared.request.input发比较、decisions333–398保留system/developer/assistant role并略过reasoning/compaction，reference tests232–325明确契约。旧22报告429–432把该可选第一方shadow端点非user/checkpoint拒绝归入外部边界；本地feature默认underDevelopment/False，真实受支持账号访问尚未证明。因此本批不新开ID、不把缺失影子诊断当审批或安全问题。
- 当前仍15净新CORE+10旧ID特定子项，25unchecked；287条有效coverage、211最新路径、188全文，其中assigned186/545。产品只读；全域与参考分支尚未完成。


## 批次 30：Guardian总超时与熔断真实配置消费者

- 新全文guardian/async_progress213、action198、config345、pool137、service462、tool_approval93、runtime767与agent/query_terminal490行。runtime的初轮合并输出截断已补125–215/340–378/495–529，service/pool与terminal分段补齐，按完整实际范围登记。agent/runtime3415–3465和mailbox_delivery704–835只复核相关消费者，保留旧同SHA累计。
- reference新增全文guardian-reviewer/model84、settings124、deadline68、circuit_breaker102；settings被截断的ReviewerConfig/guardian_cyber_access_program段20–40已独立补读。core/config4745–4778、config_toml580–616、guardian/decision140–200和review_request140–190/315–346仅局部。相关现有测试作fixture参考，不计545产品清单覆盖。
- CORE016 P2净新：timeout_ms配置20被解析后仍用约90秒总预算，实际reviewer QueryEngine的100ms回复仍approved（最终JSON130.15ms）；0仍传有限约90秒，未等待90秒。省略90秒与父deadline20ms两正控均符合预期。没有替换计时消费者；模型回复是明确fixture。报告48旧W8RS1-16的6键不含timeout，去重后单列。
- 旧W8RS1-16仅circuit子项：实际V2 spawn→child QueryEngine→Guardian三拒绝→durable terminal→outbox→父模型通知投影，省略/default/strict三组全部too_many_denials及用户确认指令；前两组差异、strict正控。child effective配置已核对，partial输出保留。不把其余5键重开。Gate167仅称format helper落实而真实service没有调用。
- probe_guardian_config_consumers.py/JSON七组已通过；第二次运行是为新增真实父模型通知投影断言，非无变化重复测试。无外部provider、实际shell或UI；timeout使用真实GuardianRuntime+合成LLM，circuit仅reviewer回答由ControlledRuntime替身，父子harness/服务/终态持久化都参与。临时状态全部在本域output下并已清理。
- 当前16净新CORE+11旧ID特定子项，27unchecked；297条coverage、220最新路径、196全文，其中assigned194/545。产品未改，全部参考分支仍远未完成。


## 批次 31：Guardian保留证据、主机与sender字节预算

- 全文新增guardian/host403、prompt366、sender_context322、sender_evidence170、retained704。host170–403、prompt1–193/193–280/280–366、retained140–190/380–530已独立补首轮合并输出截断部分；turn_iteration_runtime706–775仅复读，保留同SHA先前累计全文。
- reference core/agent/control/sender_context125、core/context/guardian_sender_messages78、ext/guardian-reviewer/sender_evidence47行全文。选最近3条本地user与紧邻assistant、继承/verified答复忽略、真实call_id和工具namespace门控已读；未借这些局部结论宣称host/retained所有分支对齐。
- 旧W10APP-02补P3预算子项：Python len字符与Rust String.len字节不等，中文字1207/emoji927字节以及user10+assistant912字节均完整进入reviewer模型输入，参考应省略相应部分；ASCII857正控。production capture→owner→service/pool/GuardianRuntime/QueryEngine四例probe保存，模型回答和active sender lookup为显式fixture，无完整admission/跨线程transport/provider/shell/UI。原P1认证保护不因预算子项重开；报告61/Gate127误称900字符，当前记录以参考源码字节契约纠正。
- 当前16净新CORE+12旧ID特定子项，28unchecked；303条coverage、225最新路径、201全文，其中assigned199/545。产品只读，全域仍未完成。


## 批次 32：Guardian剩余模块、捆绑提示与AWS凭证基础

- 新全文guardian/node_repl489、v3_board678、__init__1，resources/NOTICE9/LICENSE201/policy-template78/policy65/node-repl-policy11/async-classifier-instructions82，以及llm/bedrock_credentials178/bedrock_network248，共11个路径。首轮资源合并输出截断后四个提示已分别完整重新读取。
- reference guardian-v3/lib62全文、housekeeper1–200局部；检索两侧实际生产调用都只找到app-server删除清理，未把闲置housekeeper启动/路由helper差异报为本地实际缺陷。node_repl/AWS其余完整reference仍未覆盖，status保持read-not-compared。
- 三份资源policy/node-repl-policy/async-classifier与当前reference文件SHA完全相同；policy-template只有post-denial user approval那一行措辞更明确，未推断实际审批错误或据此新开issue。资源出处文本也已读；不把文件自称1:1当作证明。
- 当前仍16净新CORE+12旧子项=28unchecked；314条coverage、236最新路径、212全文，其中assigned210/545。全责任域与reference逐分支比较仍未完成。


## 批次 33：AWS认证、代理解析与PAC真实HTTP分流

- 第八批5017c39169effdfe3a0409e1fcb4905985aef0b2后解冻；cwd/分支/HEAD/空暂存已核对。冻结期间只读新增全文bedrock313、command_auth226、provider_auth206、proxy_policy492；command_auth100–226独立补首轮合并输出截断，未计未见内容。bedrock_credentials178全文复读，application_network315–430、openai_adapter2350–2435/2510–2588、config_layers1200–1245为精确局部，并累计同SHA旧范围。
- reference全文AWS lib319/discovery69/signing76，Bedrock auth619/region35/catalog443/mantle150/runtime_catalog52/credential_export180/auth_refresh90，external_bearer184/bearer_auth_provider55，以及http-client/outbound_proxy904；macos140–330仅局部。本地基础model_catalog.py的6.1-terra已按旧SKL06补齐；本批云目录遗漏仍是待核验候选，不能据该旧ID视为已覆盖/闭合；profile仅凭据隔离与发现排序已有修复，不凭旧报告重复登记。Bedrock command bearer覆盖和region规则目前只是待追实际入口候选。
- 旧W4LM-07仅PAC目标URL执行子项完成4例生产HTTP+loopback探针：正控静态/首分支均A；期望代理B和DIRECT仍发到A。真实文件、parser/cache/client/TCP参与，OS快照fixture，Node执行受控PAC作为程序语义期望，未运行原生CFNetwork或外部LLM/系统代理修改。Gate137只静态PAC通过不能覆盖动态分支。静态环境/系统优先级差异暂未扩大为正式子项。
- 当前16净新CORE+13旧子项=29unchecked；322条coverage、241最新路径、216全文，其中assigned214/545。只写本域审计和probe，产品未改；全责任域与reference逐分支仍未完成。


## 批次 34：提供商配置、元数据及GCP凭据实际身份选择

- 新全文12：provider_contracts361、oss_providers1258、model_registry127、provider_models144、source_context_metadata22、model_selection190、json_repair134、cost_tracker391、capabilities433、gcp424、SOURCE_MODEL_METADATA_NOTICE14、__init__1。gcp295–345独立补输出截断；provider_contracts前半在初次合并输出中完整可见，后半190–361单独读齐。factory、config_helpers、model_runtime、extended_handlers只登记实际局部，未把完整文件算覆盖。
- reference全文gcp/mod252；model-provider/auth1–150/310–365、model-provider-info/lib328–450/790–875、config_toml948–1026、config_tests1210–1268、Bedrock/mod1–255/465–560与AppServer/gcp_setup1–205仅局部。旧SKL06具体范围仅本地model_catalog.py；Bedrock/GCP静态目录与source metadata的6.1-terra缺口仍须分别追实际消费者与去重，未登记正式issue。
- Bedrock command_auth覆盖候选排除：普通配置两端都拒绝aws+auth（reference validate381–383及config_toml1015）。reference Bedrock/mod504的“profile不加载”单测直接构造provider，不能证明该组合可从常规配置进入。本地custom分层load_llm_settings可暂存两个字段，但真实ModelRuntime.resolve_adapter_spec合并校验同样拒绝；未跑错误请求、不登记误选凭据问题。早前给主审的通用validate判断已明确纠正。
- 旧W8RS1-03仅GCP credentialFile消费者：3例真实设置→runtime/factory→command子进程→loopback主/侧HTTP探针完成。explicit selected路径保存在owner，却不进入command env；ambient存在时使用ambient、没有时使用fixture默认ADC，省略显式路径正控正确。无setup RPC/Google SDK/外部凭据/UI；Gate168相对路径拒绝不足覆盖推理身份选择。
- 当前16净新CORE+14旧子项=30unchecked；338条coverage、256最新路径、228全文，其中assigned226/545。状态仍read-not-compared，不把全文等同全部reference分支通过。仅本域output变更。


## 批次 35：响应诊断、模型目录与配置归属续审

- 补记压缩前已实际读完的response_debug_context161、model_catalog318、openai_trace642（1–230/231–460/461–642）、source-model-admission-metadata125及source-model-request-capabilities203五个分配路径；本轮跨域辅助draft_model_selection_service82全文。config/config_helpers/model_runtime/factory/config_layers仅登记实际局部，保留相同SHA旧范围，不将搜索结果算全文。
- reference response-debug-context/src/lib.rs全文实际199行（压缩摘要估数已纠正）；core/thread_manager/model_catalog.rs189全文，core/config2300–2360/4380–4415、thread_manager1100–1145、models-manager/manager475–525为局部。每个本地全文仍read-not-compared。
- 纠正批33/34对旧SKL06范围的笼统描述：其已修本地model_catalog.py，并不等于Bedrock/GCP/source metadata目录所有6.1-terra遗漏均已归入旧项。该云目录候选尚未完成真实消费者核验，不开新项。
- model_catalog_json全局残留候选：真实本域临时settings.json→load_config→ModelRuntime，冷启无目录272000，配置目录120000，移除目录配置后AppConfig.custom_model_catalog为空但llm/runtime仍120000；无mock、临时文件自动清理。参考显示目录跟随config/owner，尚待后批细化真实消费者、正式探针与旧W11RPC-11去重，不计issue；未写新探针文件。response debug容错及非HTTP诊断等差异同样不先立项。
- 本批新增11条coverage，共349条、263最新路径、234全文，其中assigned231/545；仍16净新CORE+14旧子项=30unchecked。按主审第九批要求，完成登记及校验后冻结本域输出写入；冻结期只读，产品始终未改。


## 批次 36：配置目录归属与LLM基础/Anthropic主线

- 第九批d56d9e5ff81578107953aa83919cac8fee8bfb6d后解冻，cwd/分支/HEAD/暂存已核对。补记冻结期实际全文base1475、model_runtime_definitions1227、anthropic_protocol1447、anthropic_adapter2443；adapter1200–1280补首轮中段截断。model_metadata39复读；model_runtime连续读到2037，后段仍只有已登记局部，未升级全文。其余跨域调用者精确范围见coverage。
- reference models-manager/model_info.rs全文160，protocol/openai_models490–535局部；provider375–415/695–760局部配合此前catalog owner参考。三个JSON结构比对发现4模型supports_reasoning_effort_updates本地false/reference省略，经serde(default)确认等价，排除候选；source-context-model-capabilities.json长单行提示首读截断，只记1–6，不将哈希比较11个模型相同等于阅读全文。
- 旧W11RPC-11只续证model_catalog_json归属/移除：可信项目真实配置→预算/runtime/factory/draft六例，无mock。无目录B跟随A120000和C240000，A删除配置后也残留；冷启B272000及两显式目录为正控。目录fixture复制完整当前reference记录，仅改限制，避免拿参考不接受的伪输入验证。probe与JSON已保存；无HTTP/RPC/UI/完整回合。
- 6.1-terra三个metadata遗漏已追至source_spawn_version、request verbosity/service tier与NodeREPL来源门控，但尚未动态验证，不先升P1或登记新ID；云目录遗漏同理。Anthropic与全部runtime分支的对应reference还未完成，全文仍read-not-compared。
- 当前368条coverage、271最新路径、238全文，其中assigned235/545；16净新CORE+15旧ID子项=31unchecked。产品未改，只写本域审计/新probe。


## 批次 37：ModelRuntime全文补齐

- 新补2106–2359、2571–2990、2991–3504及3686–3851，合并此前1–2037、2038–2105、2360–2570、3505–3685，model_runtime3851行现已完整逐段读完；完整参考分支仍未逐项比较，status保持read-not-compared。
- 修正批36文字计数：model_metadata实际39行、reference model_info160行，coverage范围以实际EOF已正确。无新增正式问题；source metadata请求选项候选正在追create_session_llm→wire消费者。
- 现369条coverage、271最新路径、239全文、assigned236/545；仍16净新CORE+15旧子项=31unchecked。仅本域output改动。


## 批次 38：Terra请求元数据实际wire消费

- 从source request能力到factory/session policy及adapter2995–3045真实wire选项逐段核对；factory600–769补读，其余同SHA全文复核保留历史范围。reference models目录350–390/510–522、core/client1250–1300、protocol/openai_models1140–1165仅精确局部，不计完整大文件。
- CORE017净新P2：gpt-6.1-terra独立请求能力目录缺项，配置verbosity high/priority两主侧HTTP皆丢。sol两字段正控、unknown两字段省略正控，3模型6请求真实loopback探针完成；旧SKL06基础上下文500000/872000明确仍正确。首次内存fixture漏model_override已改正确入口，不归因产品。
- 另两metadata的spawn/NodeREPL helper与云模型名单遗漏仅候选，没有借本probe宣称实际审批绕过、全Agent或外部服务影响。本轮scope和旧SKL06去重详ISSUES；无产品编辑。
- 当前376条coverage、271最新路径、239全文、assigned236/545；17净新CORE+15旧ID子项=32unchecked。
- 第十批提交前主审独立阅读并复跑catalog六例、Terra六次TCP请求，两端消费者通过复核；主审另补reference core/client1295–1316确认responses_lite仍保留text/service_tier。该参考补读归主审，不虚计本域逐行阅读。其他Terra metadata/cloud能力仍仅候选。
- 按主审要求完成状态登记、覆盖统计与SHA/range校验后冻结backend-core目录全部写入（含probe结果），提交后等待显式解冻；冻结期仅只读，产品无编辑。

## 批次 39：接续实时语音协议、打断与既有通话生命周期

- 新聊天接续原目标，开工核cwd/分支/HEAD为`/Volumes/D/MiniCode`、`codex/wave44-dec1-parity-fixes-20261204`、`ef054c799e873f17e121f65a3efdcf39e942fc06`，暂存为空；主审已明确backend-core审计目录独占解冻，产品WIP全部只读。本批首次主清单阅读从realtime域展开，没有重复登记已确认CORE017。
- 全文读realtime的`__init__`1、desktop_client43、prompts82、protocol163、runtime401、session789、transport310，以及tools/realtime_tools92；跨域ws/handlers/realtime62全文，guardian/truncation21全文复读。runtime首次和检索合并输出截断后已单独1–220/221–401重读完整，session按1–210/211–420/421–630/631–789读取。AppServer构造、真实start/append/stop/status、通知归属及frontend error/interrupt消费者仅实际片段，未冒领大文件全文。
- 参考全文新增11文件：realtime三个版本parser99/210/99、common83、frameless methods129、module22；AppServer realtime协议487、核心sideband226、existing_call108、sideband_tests37及持久realtime协议59。core/realtime_conversation和methods.rs只精确范围，见coverage。完整事件parser、start选路/stop/token、主输入循环、音频时长与真正sideband重连消费者已对读，其他委托/BEM/上下文分支继续待审。
- CORE018 P2：实际AppServer→真实隔离repo→runtime与TCP WS五例，匹配输出item/省略speech item两例均缺期望40ms的conversation.item.truncate；错item、done后、无音频三正控。前端已interruptOutput，因此明确不报“本地音频继续播放”，缺口为上游会话截断。
- CORE019 P2：同探针三例，V3 existingCall stop错误发送session.close，1011断线任务终态而不重连。普通WS本地能收到session.close仅作捕获正控，依据writer.close合同，不声称参考完整stop实际也发送。停止旁路必须close_transport是参考真实cancel消费者明确调用；core-created WebRTC未跑SDP，只作源码范围。真实用户通话/音频/界面/外部provider均未运行。
- 普通provider error仅通知的候选不登记：前端handleEvent会发stop补偿，独立RPC客户端语义还可续审，不能直接声称用户界面永久挂住。输入音频仅传base64与参考一致；V3 session.update和UTF-8 500-byte分片同样排除误报。listVoices缺v3目录只是下一批线索，尚未核到真实消费，不计issue。
- probe首次八例全部复现，文件`probe_realtime_transport_lifecycle.py/.json`；随后只补普通WS对照的证据边界文字，未改变运行逻辑。所有临时仓储在本域目录创建并自动清理，只保留探针和JSON。参考期望为源码核验，未执行Rust服务。
- 当前403条coverage、296最新路径（270 read-not-compared、26 partial），本域主分配257/545有记录、248全文；全文状态不表示已全对齐。19净新CORE+15旧ID子项=34unchecked；新两项待根独立复核。仅本域审计写入，无暂存、提交或产品编辑，继续未读主清单与参考分支。
