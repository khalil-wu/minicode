# Environments 续审问题记录（2026-12-06，B01）

MiniCode 基线：`/Volumes/D/MiniCode`，`codex/wave44-dec1-parity-fixes-20261204`，`aff74ba2e368f13e2de5823f6d23dd53c7849e0a`。只读产品代码；只新增本目录报告和受控探针，未暂存或提交。10 个指定源码文件共 2489 行全文阅读；**行为对比仍为部分覆盖**，不是 10 文件全部验收完成。总范围仍为主审计的 4921 项，没有缩小范围或修改其总计。

参考版本必须分开：Rust checkout `37103d7f01e82162472c6fba7b4088d5a1303321`；当前安装 Desktop `26.1201.41126` / build `33981`；已知安装 CLI `0.174.0-alpha.17` 是前批记录，本批未重新运行该 CLI。Rust 内部恢复实现不据此宣称为安装 CLI 的二进制实测。

## AUDIT261206-ENV-B01-001 [P2] 可恢复断线使在途进程读写提前报错；缺少原进程读取继续和同 writeId 写入重试

- [ ] 未修复。触发条件：已接受的远程进程仍在运行，`process/read` 或 `process/write` 请求发出后、应答返回前，执行器连接暂时断开；同一逻辑 session 随后恢复成功。

**MiniCode 实际链路**

1. `backend/environments/process.py:163–169,179–182` 的 `ExecutorProcess.read/write` 各只调用一次 `client.request`。每次未显式传入 `write_id` 的新 `write()` 调用都会生成新 UUID。
2. `backend/environments/client.py:345–356` 把请求绑定给当时连接，错误直接传出。`rpc.py:250–260` 在 EOF 时先让 pending future 失败，再触发 `_disconnected`；`client.py:205–216,265–318` 的后台恢复恢复 session 和进程事件，不能恢复已经退出的调用。
3. 真实消费者 `backend/workspace/executor_service.py:206–242` 在 `run()` 中持续 `await process.read(...)`；没有该断线错误的重试分支，一旦读失败就进入 `finally` 并 `process.aclose()`。`backend/mcp/executor_stdio.py:206–211,289–311` 的 stdin writer 同样直达 `process.write()`，异常退出 task group，最后关闭进程及 SDK lease。这里的后果是源码调用链结论；探针没有启动真实命令或 MCP 服务。

**Rust 参考期望**

- `exec-server/src/remote_process.rs:36–48,68–125` 的正式远程进程能力调用 `Session.read/write`，不是只调用底层一次性 RPC。
- `exec-server/src/client.rs:1727–1764` 的 `Session.read` 遇到可恢复 transport error，在 client 尚未 terminal failed 时继续原读取；最终失败则返回该进程的终止失败状态。
- `client.rs:1767–1783` 的 `Session.write` 在循环外分配一次 `write_id`，恢复后重试相同进程、字节和 ID，允许对端去重。一般 mutating RPC 仍不应盲目重放。
- 同文件 `3092–3205` 的参考测试 `session_write_retries_same_write_id_after_recovery` 明确让首次 write 后断链、恢复原 session、回放进程事件，再断言重发 writeId 与首次完全相同。本批**阅读了测试源码，未运行 Rust 测试**。

**受控动态证据**

运行：在仓库根目录执行 `.venv/bin/python -B output/parity-audit-2026-12-05-full-callchain-5fa09208/continuation-2026-12-06-b01/environments/probe_process_recovery.py`。

[探针](probe_process_recovery.py) 直接导入原始 `ExecutorClient`、`RpcConnection`、`ExecutorProcess`，仅将 `open_transport` 替换成内存 peer。没有网络、真实子进程、用户数据或产品修改。[结果](probe_process_recovery.json) 的 4 个场景观察断言全部通过：

| 场景 | 原调用结果 | 后台恢复 | 原调用是否继续 |
| --- | --- | --- | --- |
| read，无断线 | 返回正常 `ProcessRead` | 不需要 | 正控通过 |
| read，应答前 EOF | `ExecutorDisconnected` | 相同 `audit-session`，进程未失败 | 否；恢复 read 的 `waitMs=0` 仅为事件恢复 |
| write，无断线 | `accepted` | 不需要 | 正控通过 |
| write，应答前 EOF | `ExecutorDisconnected` | 相同 `audit-session`，进程未失败 | 否；恢复期间仅出现首次 write |

写入场景还**显式发起了第二次新的调用**：其新 UUID 使模拟 peer 再接收一次相同内容。这个分支说明调用方以新 ID 重试的风险，**不是**声称 MiniCode 自动重复执行、不是原调用自动重试证据。所有场景均经真实 `process.aclose/client.close` 清理且关闭收据为 `closed=true`。

**去重和边界**

已核对 12/01 主账本、12/04 主账本及报告 15、12/05 各域记录与 12/06 live 主账本的进程恢复/writeId 相关条目。12/04 `AUDIT261204-ENV-04` 覆盖探测超时、恢复预算、级联失败、配置/入站校验、失败后重建等；其记录未覆盖 `Session.read/write` 的调用级恢复。本条只计 1 个根因，不把 read 与 write 拆成两条。

建议修复边界：在进程句柄层实现受限恢复，读操作继续原参数，写操作在原调用内保留 writeId；必须绑定原 session/进程，并在取消、终止失败、环境退休时停止。不要将所有 RPC 改为无条件重放，尤其不能重放 `process/start` 或跨新 session 使用旧句柄。

## 本批排除的误报与待比较部分

- `default=None` 时默认环境 ID 列表为空，与 Rust `environment.rs:386–403` 一致；配置中存在其他环境不构成反证。
- HTTP disconnect 合成 `seq=1` 与 Rust `http_response_body_stream.rs:368–397` 相同；不能凭它单独报告新问题。
- HTTP 流只有本地 route 撤销，没有 `http/cancel` RPC，与已读 Rust drop/registration/route 链一致；没有虚构额外取消方法。
- 当前 `environment/add/info/status` 已实际接入共享 `EnvironmentManager`，握手头、能力懒加载、恢复预算等旧缺口不能重复报“完全没有实现”。实际绑定见 `service.py:4108–4122,4685–4687` 与 `extended_handlers.py:2205–2319`。
- 自然 `process/closed` 或 `process.fail` 与在途 network policy decision 的同步取消存在待比较候选：本地后置检查只比对 process identity，Rust 有 cancellation token/移除 session。尚未完整比较 native network lease、approval owner 与 terminal cleanup 的竞争次序，**不列为确认问题**。
- 本批未做原生 UI、真实 SSH/WSL/Noise、真实 WebSocket 故障、Windows 后代进程清理或安装 CLI 二进制恢复测试。已读范围与未完覆盖见 [READ_LOG.md](READ_LOG.md) 和 [coverage.jsonl](coverage.jsonl)。
