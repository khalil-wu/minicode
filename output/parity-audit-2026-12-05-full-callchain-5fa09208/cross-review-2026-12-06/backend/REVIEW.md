# LIVE261206 后端结论独立复核（进行中）

本轮复核对象为另一审计者的 [LIVE 总报告](../../../parity-audit-2026-12-06-live-full-914c2f27/ISSUES.md) 中 `LIVE261206-BE-01..10`。此报告只修正证据与结论，不修改产品实现，也不将待核项计为新确认 issue。全部写入限本目录；原域内 WIP 与旧 coverage 未改。

开工/复核基线：`/Volumes/D/MiniCode`，`codex/wave44-dec1-parity-fixes-20261204`，HEAD `f75d7ad5d1694bbdfa096de66e25de69393c473d`。工作树仍有并发产品和审计修改，因此下面范围以 [阅读快照](read-snapshot.json) 的逐文件 SHA 为准。Rust 参考 checkout 为 `37103d7f01e82162472c6fba7b4088d5a1303321`；当前现装 CLI 实际 `--version` 为 `0.174.0-alpha.17`。两份参考有协议差异，不互相冒充同版本。

## 逐条结论及替换建议

| 原条目 | 独立复核结论 | 可直接替换的精确表述 |
| --- | --- | --- |
| BE-01 | **部分确认，必须收窄；补充更明确的有效期差异。** | 独立 AppServer 的 signed bearer 验证允许缺少 `exp` 的有效签名 JWT；未提供预期 issuer/audience 配置及参考默认 30 秒时钟容差。CLI 缺文件/摘要凭据入口，但支持 `CODEX_WS_AUTH_TOKEN/SECRET` 环境变量，不能断言所有部署都把明文放进 argv。仅在选择 `--ws-auth-token/secret` 时 argv 才含该值。 |
| BE-02 | **拆分：provider 合同缺口有源码证据；预测生成缺失作为对齐缺陷不成立。** | 当前 `modelProvider/list` 固定返回 `canChangeDefault=true`，未投影参考的 `canEdit/settings`，规范 `modelProvider/default/set` 未注册。已有 `modelProvider/config/write` 的 `settings.setDefault` 会实际调用配置写入，因此不是“完全不能修改默认 provider”。预测请求的本地响应与 Rust 拒绝合同不同；但所读 Rust 真实 dispatcher 明确 `not implemented yet`，不能把不存在的参考预测执行链当成已实现功能。 |
| BE-03 | **CLI 接口差异确认；运行效果未测。** | MiniCode 独立 AppServer CLI 缺少现装参考的 daemon/proxy 管理入口及列举的启动配置参数。Rust CLI 真实分发会调用 daemon 生命周期服务和 stdio-to-UDS 代理；本轮只验证 CLI/help 与分发源码，没有启动/停止 daemon，也未验证对现有 MiniCode Desktop 启动的影响。 |
| BE-04 | **setup 链确认；world-writable 告警降为待核。** | MiniCode 未注册 `windowsSandbox/setupStart`；Rust 实际分发会配置/启动 setup 并向发起连接发送 `windowsSandbox/setupCompleted`。这条初始化生命周期缺口可保留。`windows/worldWritableWarning` 目前仅核到协议定义与忽略/媒体匹配分支，尚无参考实际发送者证据，不能与 setup 一并写成确认的安全告警行为缺失。 |
| BE-05 | **需拆开四个独立子项，证据等级不同。** | `thread/search` 的 `sortKey=recency_at` 实际落到 `updatedAt` 排序；只有 `thread/list` 已支持 recency，不能写“全仓不支持”。现装搜索客户端存在 gated `thread/search/stream`、partial 订阅和 cancel 请求，并在方法不支持时回退普通搜索；本地只有一次性 search。安全缓冲/审核元数据/响应完成在 Rust 有 producer→AppServer 通知链，本地相同名称无对应投影；本轮未执行 provider 帧到客户端的动态验证，不把四项统称一个已复现缺陷。 |
| BE-06 | **“缺完整 Schema”被当前代码反证；其余候选待核。** | MiniCode 的 Code Mode 已将完整 `parameters` 放入目录，并在生产 VM 的 `ALL_TOOLS` 中保留；不能因没有 `code_mode_all_tools_schema` 键就声称缺此能力。仍读取已退役的 description-first 键仅证明配置兼容差异，未证明错误行为。MCP result dedup 与 shared REPL cwd 须追实际结果/工作目录 owner，暂保留候选。 |
| BE-07 | **“缺多环境上下文”泛化不成立；新 flag 分支待核。** | 当前确用本地日期生成 `<current_date>`，但所引 UTC 特性默认 false，尚未核到当前安装版对应实际消费者，不能据 flag 名认定正常配置必错。MiniCode 已有按 environment ID 的环境快照、多个环境渲染和增量变化投影；`per_environment_context/multi_environment_mcp/compact_filesystem_context` 的新增语义须逐项核参考消费者后再确认。 |
| BE-08 | **整体降为候选清单。** | 四个名称在所引现装特性表均为 `under development false`。已核 Rust 的 `GuardianTrustOrchestratorConnectors` 仅在 feature 开启且 source 为 Connector、有 connector ID 时授予对应来源信任。尚未完成等价 MiniCode 来源判定、嵌套上下文、媒体与解码链对照；没有证据支持将它们打包为一个确认的安全缺陷。 |
| BE-09 | **默认值陈述有误，模型发现泛化有反证；剩余待对照。** | 特性表中 API key discovery 和 gateway wizard 为 stable true，但 `secret_auth_storage` 是 stable false，后台分页迁移是 under development false。MiniCode 已有带 API key 的 `/models` 请求、凭据隔离缓存和 ETag 刷新；不能写模型发现能力整体缺失。是否缺参考的自动启动/开关禁用语义尚待追到调用者。秘密存储与分页迁移须比较实际后端和数据格式，不按 feature 名认定缺失。 |
| BE-10 | **限定为 CLI 表面差异；缺诊断能力的推论排除。** | 现装参考有 doctor/agents/migrate-rollouts/migrate-nfs-db 命令。MiniCode 已有 `/api/doctor` 与 `/api/doctor/report` 的真实诊断消费者；本轮只能确认未提供同名 CLI，不能说没有对等健康检查。Codex rollout/NFS DB 迁移操作针对其自身存储格式，尚未证明 MiniCode 有同样迁移输入与需求；这两项保留待核。 |

上述表中的“确认”均限于写明的接口/代码分支。没有将十个复合条目整体算成十项已经独立验收的问题；也没有把“待核”或相同结果不同 feature 名称算成功能缺失。

## 已核关键调用链与验证边界

### BE-01：独立 WebSocket 鉴权

全文阅读 `backend/app_server/__main__.py`（1–404，真实 EOF）；policy 35–40 无 issuer/audience 参数；53–89 允许省略 exp/nbf；92–114 是 upgrade 所用实际验证；`build_ws_process_request` 146–151 调用；`main` 327–371 支持 argv 与两项环境变量回退。`--ws-token-file/sha256/shared-secret-file` 缺失仅是 CLI/凭据来源合同差异，不能删除其环境变量正控。

Rust `websocket-auth/src/lib.rs` 26–54/126–140/155–375/390–425：`JwtClaims.exp:i64` 必须存在；issuer/audience 是 Option，只有配置了预期值才检查；默认 clock skew 30 秒；最小 secret 长度 32 bytes。`app-server-transport/src/transport/websocket.rs:115–130` 在 upgrade 前实际调用 `authorize_upgrade`，并非仅定义工具函数。

[受控探针](probe_signed_bearer.py) 与 [结果](probe_signed_bearer.json) AST 原样运行当前 policy、verify 和 authorize 三个定义，使用固定时钟与合成 token。7例通过：合法 exp 正控接受、缺 exp 仍接受、其他 iss/aud 仍接受、±10秒容差内 token 被拒、错签名及过期100秒拒绝。没有启动监听器、读取真实密钥、访问用户配置或外部网络。其他 iss/aud 被接受不等于绕过一个已配置的本地 issuer（本地根本没有该配置入口）。Rust 是源码期望，未编译运行。

### BE-02：provider 与预测必须分开

`extended_handlers.py:964–988` 确认 provider 输出字段；1014–1095 完整实际配置写入处理含 `settings.setDefault → llm.provider → _apply_config_writes`。`service.py:4635–4735` 的注册表有 list/config-write/capabilities-read，没有 default/set。参考 Rust `config_manager_service_model_providers.rs:65–182` 实际读取配置层和可写 user layer，计算 canChangeDefault 并按 provider 类别生成 settings/canEdit；`message_processor.rs:1351–1367` 接入它。当前安装版生成的 `ModelProviderSummary.ts` 也要求这两字段，且 `ClientRequest.ts` 有 default/set；所读 Rust checkout 尚无 default/set 变体。不得拿这个版本差异反向断言最新二进制未实现 default/set；本轮尚未动态调用最新版该接口。

预测：本地 `extended_handlers.py:3878–3896` 返回未命中的 unavailable 结构，实际注册见 service4711。Rust `message_processor.rs:1552–1554` 明确直接返回 `method_not_found("thread/prediction/request is not implemented yet")`。最新安装版 bundle 内搜索未找到该请求真实调用点；这个搜索仅用来定位，不能证明所有版本均不存在。应记录响应合同差异/待未来参考实现，撤回“缺参考可用预测 producer”断言。原 P1“协议伪实现”把这些不同合同混为一项，严重度不应沿用到整个复合条目。

### BE-03/04：启动和 Windows setup

实跑官方 binary 的 `app-server --help` 与顶层 `--help`，只输出帮助；没有执行 daemon 或管理操作。Rust `cli/src/main.rs:1363–1395,1438–1456,1502–1517` 可见 daemon 与代理实际调用。Python CLI 全文已读，缺这些子命令/参数得到确认，但没有测试新参数失败后的完整进程生命周期。

Windows：`message_processor.rs:1868–1873` 调 setup processor；`windows_sandbox_processor.rs:91–269` 完整 setup 主函数在校验配置和根目录后发 started，spawn provisioning，并发 setupCompleted（同连接）；本地注册表只有 readiness。参考 Windows native provisioning 未在 macOS 上执行。world-writable 的 Rust 搜索目前只有定义、notification_media match、TUI忽略 match；现装 bundle同名出现于通知清单且标 false，尚未发现发出行为，故不能据协议项命名直接确认告警缺失。

### BE-05：搜索与通知

完整读取当前 `handle_thread_search`（219–339）：收集全部匹配后一次性分页返回，327行仅区分 createdAt 和“其他→updatedAt”，没有 recency 的实际消费。`service.py:416–431` 则已有 thread/list recency 枚举，不能把两个入口混报。

现装 `webview/assets/async/710843.f4148803f3.js` SHA `fc241d9aa9a1150f67c3e90ed5e6c481e712259e909853f936292a023a5f39ed`，实际读取 Unicode codepoint `956248–960500`（searchThreads、请求构造/stream/cancel/fallback消费块；末尾仅显示后续内存搜索部分，未计整类全文）以及 `1301300–1302700` 的 createThreadSearchRequest。流式分支须版本支持 `threadSearchStream` 且有 progress callback；收到不支持方法错误回退普通请求。`2349306`附近的兼容排序选择亦通过版本门控回退 updated_at。缺 stream 不等于所有搜索失败。本轮只源码对照，未驱动真实搜索UI。

Rust `codex-api/src/sse/responses.rs:235–295` 从 response.metadata 解析审核元数据/安全缓冲；`core/src/session/turn.rs:3486–3512` 发布对应事件，`session/mod.rs:5656–5675` 发布 RawResponseCompleted；`app-server/src/bespoke_event_handling.rs:422–447,1245–1258` 输出三个规范通知。当前 MiniCode `turn_bridge.py` 中只定位到 rawResponseItem/completed，与 rawResponse/completed 不是同一通知；未找到这三个规范名称。阅读 `openai_adapter.py:5776–5880` 确认 terminal response 输出已有 usage/raw metadata，但未完成该六千行文件全部分支核验，故不能用此片段声称彻底缺底层安全处理。报告应限定为公开通知投影与所核 producer 的待补验证，下一步需合成 metadata/terminal 帧到真实 AppServer 输出探针。

### BE-06..10：名称不能代替行为

- Code Mode：`code_execution.py:100–135` 生成实际 catalog 的 parameters；`code_execution_vm.js:878–915` 启动真正 isolate 并将除 public_name/namespace 外其余字段保留到 ALL_TOOLS，parameters 未被删除；`prompting.py:350–372` 明确指导模型读取此 schema。足以排除“没有完整工具参数 schema”的笼统判断；未证明与新 feature 的全部边界相同。
- 环境：`context.py:3965–4035` 实际调用 render_environment_context；`environment_prompt.py:1–125,200–340` 已有 filesystem 和逐环境/增量上下文生产者。feature 名不匹配不能覆盖这些既有实现。UTC默认分支、compact策略与多环境 MCP 的细节仍未比较。
- Guardian：`ext/guardian-v2/src/async_scorer/trusted_tools.rs:1–110` 真正的 connector信任分支具有 feature/source/id 三重条件。其余三项本轮没有已读实际消费者，明确待核，不借 trait/flag 名称下结论。
- 模型与存储：`llm_provider_service.py:1830–1955` 有凭据解析、cache identity、真实 `_fetch_models_with_cache` 请求以及错误/回退；895–950 是 ETag续期入口。Rust `models-manager/src/manager.rs:934–965` 把 API-key discovery 作为远程刷新许可条件。两者入口/开关差异仍待动态比较。`features/src/lib.rs:1198–1207,1465–1475` 显示秘密存储默认由平台决定（本机false）、迁移默认false；`core/src/thread_store_builder.rs:55–95` 迁移仅对Local store+state DB+显式feature触发；`core/src/config/auth_keyring.rs:13–33` 秘密存储是认证 keyring backend 选择，不能泛化为“没有安全凭据存储”。
- Doctor：当前 `routes_health.py:99–122,362–374` 实际调用诊断生成器并返回报告，`backend/__main__.py` 全文和 `pyproject.toml:54–55` 显示入口结构不同。未在本轮读取整个 doctor service，故仅排除“没有诊断入口”，不认定全部原版 doctor 检查覆盖相同。

## 后续仍需证据

1. 当前安装版 Rust binary 与 checkout 不同，default/set、新搜索流等须分别核具体版本；当前源码缺某新 feature不等于现装端无消费者。
2. BE-05 的三种通知需要合成上游帧的实际 AppServer链探针；world-writable、MCP dedup/cwd、新Guardian/音频/decoder分支仍待真实调用链。
3. 全量4921项审计未完成。此处是十条复合结论的证据复核，不替代新文件逐行阅读，更不提供未执行过的UI/Windows/provider验收结论。
