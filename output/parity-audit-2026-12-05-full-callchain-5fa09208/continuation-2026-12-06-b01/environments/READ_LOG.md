# Environments 全文阅读与调用链续审记录

开始和收尾基线以本目录 `coverage.jsonl` 和验证记录为准。工作目录 `/Volumes/D/MiniCode`，任务分支 `codex/wave44-dec1-parity-fixes-20261204`，开始 HEAD `aff74ba2e368f13e2de5823f6d23dd53c7849e0a`；开工暂存区为空。已有 `public_projection.py`、`event_outbox.py` 和其他域审计报告 WIP 均未修改。

## 阅读口径

指定 10 文件共 2489 行均在本子任务（含继承上下文）中逐行可见阅读。`config/client/events/manager/filesystem/process/errors` 继承已完成全文阅读；`rpc/transport/http` 本阶段补齐。首次合并工具输出发生截断的 `transport.py` 已完整单独重读。搜索命中用于导航，不能算全文阅读。

`coverage.jsonl` 中全文 read_ranges 不等于全部行为对齐：10 文件统一标 `read-not-compared`（全文已读，全部行为尚未对照完；已比较分支记在 notes/reference 中）。`partial` 按主审计口径仅用于局部阅读，本批不使用。没有标记 `verified` 或 `full`。源码 SHA256 由当前文件计算，检查这些文件在 HEAD 后无工作树修改。参考源码阅读也只认下表实际看到的范围；本批没有把整个 Rust crate 声称读完。

| 本地文件 | 全文范围 | 已追的主要行为 | 未完成边界 |
| --- | --- | --- | --- |
| config.py | 1–233 | URL/stdio、TOML snapshot、默认环境、可信 header 校验 | 所有畸形 TOML/URL 组合、所有旧版本输入行为 |
| client.py | 1–433 | initialize/resume、断链、50 秒恢复/5 秒回放预留、在途 start、info/status、owner close | 完整 retirement/native policy 竞争、所有错误映射 |
| events.py | 1–66 | 独立 replay/live receiver、事件/字节界限、lagged | 活跃 receiver 生命周期与 Rust drop 的所有组合 |
| manager.py | 1–314 | 真实注册、URL eager/stdio lazy、替换后旧 lease、默认 ID | 所有 shutdown/连接建立竞争、local runtime 细节 |
| filesystem.py | 1–215 | PathUri、write streaming capability、shield open/cleanup、fs/watchMissing | 真实 peer 的取消 open、断链后 close、多次取消 |
| process.py | 1–334 | 启动归属、事件重排/回放、read/write/terminate、cleanup receipt | 所有序列异常与 native policy race；已确认 AUDIT261206-ENV-B01-001 |
| rpc.py | 1–281 | pending/send、watch、请求 ID/并发上限、入站取消、断链 fan-out | transport send-error 与所有畸形 response/schema 组合 |
| transport.py | 1–303 | stdio 树关闭收据、secret scrub、WS CA/proxy/application policy 接线 | 未执行 OS 进程树/Windows/真实代理测试 |
| http.py | 1–280 | request/stream、提前 bodyDelta、bytes/frame 限制、EOF/断链/drop | 全部 consumer/native cancellation 组合 |
| errors.py | 1–30 | 错误类型定义全文阅读 | 未逐项对齐 Rust error conversion |

## 本地真实调用链读取范围

- `backend/app_server/extended_handlers.py:2180–2320`：环境状态、信息、注册处理器；`backend/app_server/service.py:4095–4137,4677–4692`：共享 manager、路由绑定。
- `backend/bootstrap/app.py:112–150`：应用 network owner 与 EnvironmentManager 创建。
- `backend/mcp/executor_http.py:1–61`：完整读取；httpx 请求携带原 lease、executor HTTP response stream 和 aclose。
- `backend/mcp/executor_stdio.py:1–311`：分段完整读取；ProcessReader 事件/lag 回读、stdin writer、CUA dispatch、SDK task group 关闭。
- `backend/workspace/executor_service.py:150–251`：真实 filesystem 包装及 `run()` 的 start/read/finally-close。
- `backend/network/native.py:255–340`：PreparedNetworkLease 与 decideRemote；`backend/network/approval.py:90–149`：审批归属与取消保护。后续 approval 段输出曾截断，仅导航，不计全文。
- `backend/terminal/executor_runner.py:240–285,430–514`：事件结束、异常与 cleanup 调用；`backend/mcp/node_repl.py:55–120`：remote network lease、stdio capability 与线程退出。上述只计实际列出的区间，不计文件全文。

## Rust 参考读取范围（checkout 37103d7）

路径均相对 `.tmp/codex-src/codex-rs/`。

- `exec-server/src/environment/connect_options.rs:1–116` 完整：可信 headers、TLS/loopback、保留头、重复头、timeout。
- `exec-server/src/environment.rs:300–425`：snapshot 配置→实例、默认 ID 规则、移除旧 handle 语义。
- `exec-server/src/process.rs:25–198`：事件类型、bounded history、广播、replay/lag。
- `exec-server/src/remote_process.rs:1–137` 完整：真实 ExecBackend/ExecProcess→Session.read/write/terminate/drop。
- `exec-server/src/client.rs:925–1090,1390–1497,1690–1810,1830–1870,1916–1990,3092–3207`：原进程读写恢复、fs capability/open/close/watch、ordinary/cleanup RPC 区别、network cancellation/remove、通知分发、同 writeId 恢复测试。
- `exec-server/src/client_recovery.rs:1–280,360–455,650–732,733–855`：事件回放/失败、rpc wait、恢复 budget/阶段、network decision cancellation。首次 650–875 输出中段截断，733–855 已另行补读；不计未补读的 856 以后为完整段。
- `exec-server/src/rpc.rs:365–435,530–596`：missingChanged 异常/匹配 watch ID、断链 pending 排空、watch_missing 和关闭。
- `exec-server/src/connection.rs:121–255,295–380`：stdio 进程 supervisor、退出和进程树、读取长度界限；`client_transport.rs:830–915`：stdio 启动、stderr、有界日志、env scrub、process group。
- `exec-server/src/client/http_response_body_stream.rs:1–468` 完整读取（399–468 补读）：body route/receiver、Drop、queued byte permits、frame bound、transport fail。`client/rpc_http_client.rs:1–121` 完整读取（74–121 补读）：先注册 route 再请求、request cancellation guard、流式响应。
- `app-server/src/request_processors/environment_processor.rs:1–101` 完整：environment/add/info/status 正式处理器；没有把不存在的旧路径 `app-server/src/environment_processor.rs` 算作阅读。

## 当前安装 Desktop 的独立证据

只读 `/Applications/ChatGPT.app/Contents/Info.plist` 得到 `26.1201.41126` / `33981`；读取 `app.asar` 的 `.vite/build/early-bootstrap-916-3539fd2a37f1bebe.js`（4641949 bytes），SHA256 `315d06c7a77bd4adee6d2c04041650e051449a239bd7bb04624a1dda36f26db2`。

只比较以下窗口（UTF-8 解码字符串、从 0 开始的字符 offset；不是行号或全文阅读）：

- `[708272,709302)`：`fs/getMetadata` 判目录后 `environment/info` 得 cwd，验证 executor file URL 再解码；带 `environmentId`/`executorAccess`。
- `[1509678,1510708)`：另一个 executor cwd 解析链先确认绝对路径及 metadata，再用 `environment/info` 回退。
- `[1487546,1488576)`：`readRuntimeStatus` 对 auth accountId/userId 做请求前后检查，runtime request 使用 `environmentIds` 数组。本条属于桌面 runtime service 调用，不据此改写开源 app-server 的 singular environmentId 协议。

本批没有展开 Desktop 的完整注册/ssh/runtime owner 链，也没重新读取 webview 主块；没有页面截图。首次 asar 搜索还匹配了 `.owl-cjs-cache`，其 UTF-8 decode 失败属于审计读取错误，已识别二进制缓存并排除，不是产品问题。

## 交叉审阅与验证

沿用前批完整阅读的 `cross-review-2026-12-06/backend/REVIEW.md`：当前 `environment_prompt` 已有多环境上下文和 per-environment/delta 投影，不能按功能标志名称直接宣称“没有多环境上下文”。本批补看 12/04 报告 15 的环境历史问题区段，并按当前真实调用链判别已存在的修复。

完成 [probe_process_recovery.py](probe_process_recovery.py) 的 4 场景观察验证；结果保存 [probe_process_recovery.json](probe_process_recovery.json)。这是生产 Python client/RPC/process 加内存 peer，非真实远端/CLI/UI 对比，也不是构建验收。未运行会启动真实 stdio/WebSocket 的完整 environments 测试集；未修改产品，因此未启动构建。

后续优先项：native network approval 的 process 终止取消归属、文件 open/close 的断线与重复取消、RPC send 失败后的 session retirement、实际桌面远程环境选择/状态页的版本锁定比对。它们仍在原审计范围中，不以本批报告结束为全部完成。
