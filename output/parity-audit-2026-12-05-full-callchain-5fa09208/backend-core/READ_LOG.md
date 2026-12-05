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
