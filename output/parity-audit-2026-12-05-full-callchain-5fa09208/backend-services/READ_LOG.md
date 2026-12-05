# 主审后端服务逐文件阅读记录

## 批次 01：文档、附件与 LaTeX 编译

- 完整阅读：`backend/documents/{__init__,parsers,service}.py`、`backend/attachments/{__init__,store}.py`、`backend/artifact/{__init__,media}.py`、`backend/workspace/latex_compiler.py`、`backend/plugins/bundled/latex/scripts/detect_tectonic.py`、`backend/tests/test_workspace_latex_compile_api.py`、`backend/__init__.py`。
- 逐段阅读且保留 partial：`backend/services/chat_api_service.py:560–770`，`backend/workspace/api.py:1250–1305`，`backend/subprocesses.py:1–270,420–550`，`backend/runtime_env.py:1–180,385–555`，`backend/atomic_io.py:1–90`。
- 读取依据：文档先由 `ingest_uploaded_document` 解析为安全显示文本、保留原始 Base64，再分别存 ArtifactStore 与 AttachmentStore；附件访问按会话/工作区复合授权，包含草稿提交、撤销与引用共享链。已阅读这些分支，尚需继续追上传路由/资源读取的参考实现，不能只凭内部自洽标记对齐。
- 已验证旧问题相关修复仍在：DOCX 解压真实字节预算与嵌套节点上限、XLSX 坐标保留、非文本降级、ZIP 成员截断警告、附件草稿删除/清理路径存在。这里只确认读到实现，不代替完整运行验证。
- 参考全文：当前桌面打包 `Resources/tectonic/compiler/compile_desktop.py:1–531`；参考片段：26.1120 bootstrap `2652000–2674000`（LaTeX 服务、编译队列、沙箱 RPC、诊断、SyncTeX、清理），26.1123 内存读取并复核宿主构造与相同执行路径。
- 本批确认 `AUDIT261205-SVC-001`，对旧 `W6BE2-02` 的文件系统执行边界部分提出重开；使用真实 pdfLaTeX 和自建内容复现，仅保留脚本和 JSON 证据，不修改产品代码。
- `test_workspace_latex_compile_api.py` 完整审阅：现有成功/失败测试使用 fake process，没有覆盖实际 TeX 文件系统读取边界。未运行该测试套件，不将源码阅读写作测试 PASS。
- SHA 与实际读取范围见 `coverage.jsonl`。全文阅读状态先保留 `read-not-compared`；个别确认 issue 不意味着该文件所有行为均已对账。

下一批：LaTeX 编译器发现/结果状态、上传入口与 ArtifactStore 全文、关联真实参考链；继续主清单其余服务与集成入口。

## 批次 02：存储全文与跨端编译链

- 完整读完 `backend/artifact/store.py:1–1226`：metadata schema、不可变 ID、分离内容/sidecar 原子发布、owner grant、共享/删除、读时复核、LRU、TTL 后台任务及 shutdown/flush。源码已有说明与实现不一致的注释尚不作为功能差距；真实资源消费者/原版生命周期继续追踪。
- 读取 `backend/plugins/bundled/latex/scripts/compile_latex.py:1–260`，保留 partial；`backend/services/codex_app_tools_service.py:1360–1425` 保留 partial。
- 新增参考 Rust `command_exec_processor.rs:110–344` 与协议 `command_exec.rs:1–150`，确认 Desktop profile 真正进入执行请求，补全 SVC-001 证据。
- 新增 SVC-002：W10APP-07 的编辑器单 pass 编译入口仍未升级。真实自建引用文档对当前编译函数调用两次均不收敛；参考打包 builder 的实际 latexmk 命令运行两轮，最终诊断和标签解析成功。
- 探针仅持久化代码与 JSON；临时 fixture 已清理。最初 PDF 文本提取依赖缺失已如实记录，最后证据为编译日志/辅助标签，没有把依赖失败称为产品错误。
- 根清单追加 root/build/scripts/tests/workflows/docs/prototypes/extension 代码与资源；不把用户运行数据 `data/` 或诊断压缩包计作产品源码。新增项均 pending，不虚增已读数。

## 批次 03：上传/原始资源、基础运行时与 fsmonitor 实际探测

- 继续补齐全文：`backend/plugins/bundled/latex/scripts/compile_latex.py:261–455`、`backend/subprocesses.py:271–419,551–592`、`backend/atomic_io.py:91–359`、`backend/runtime_env.py:181–384,556–1047`、`backend/services/chat_api_service.py:1–559,771–1079`；与前批 ranges 合并后这些文件均已全文阅读，但其全部参考行为尚未逐一对齐，保留 read-not-compared。
- 新增完整阅读：`backend/services/artifact_service.py:1–121`、`backend/services/conversation_resources_service.py:1–279`、`backend/conversations/visualization_resources.py:1–56`、`backend/conversations/thread_resources.py:1–373`、`backend/api/routes_chat.py:1–769`。具体阅读上传 owner 预留、取消后等解析线程写完再删孤儿、原始附件 HTTP及 Range、资源目录/队列保护、REST运行/权限装配、PR/worktree引用身份及分页；尚需参考 attachment/资源清单/归档消费者对账，不能仅以函数已存在称完成。
- 新增局部：`backend/services/workspace_api_service.py:300–395`、`backend/diff/git_integration.py:120–225`，保留 partial。
- 新增参考完整阅读：`git-utils/src/fsmonitor.rs:1–129`、`config/src/shell_environment_policy.rs:1–173`、`protocol/src/shell_environment.rs:1–337`、`git-utils/src/status.rs:1–83`、`app-server/src/request_processors/git_processor.rs:1–36`。参考 `git-utils/src/info.rs:315–445` 局部；已补读工具输出曾截断的 shell_environment 后段，不把截断计为已读。
- 确认 SVC-003：真实 Git 仓库证明同步与异步 fsmonitor 探测提前覆盖配置，虽接线但始终关闭内置 daemon；补上现装 Desktop bootstrap/worker 与 Rust实际消费者，并对旧 UNCOV-07 / W10B3G-06 / 报告71的闭合结论明确限定重开范围。
- 现装 Desktop Git 参考从 app.asar 内存读取，没有运行真实窗口；probe仅创建/清理本审计目录临时仓库，未改项目 Git 设置。环境策略的更多 Windows/path/profile/配置消费者仍在继续对账，不将相似实现当作整文件通过。

## 批次 04：认证、请求模型、目标附件与工具注册

- 已逐段完整阅读 `backend/api/auth.py:1–585`、`backend/owner_scope.py:1–258`、`backend/api/models.py:1–418`、`backend/services/goal_attachment_service.py:1–480`、`backend/services/tool_registry_factory.py:1–445`；tool_registry_factory 最后段输出截断后已补读374–445。保留 read-not-compared，不能因为鉴权/模型/工具存在就宣称完整参考对齐。
- 跨域只读全文 `frontend/src.v2/chat/archivedPreviewStore.ts:1–153`：归档预览会读取并缓存历史消息但不解档。后端 raw attachment 拒绝 archived 与前端实际点击/图片消费者还在继续追踪，尚不登记为确定差距。
- 对照当前 webview `400187.2ef54b8a93.js` 字符5346953附近完整rDNP目标附件模块，实际包含物化、解析、4000 codepoint限制、目录/URL及失败清理调用者。完整源码已读不代表跨端全部边界已完成对账。
- 补读 Rust `git-utils/src/info.rs:712–745` 的真实 diff_against_sha 消费者，确认probe结果进入diff和untracked实际命令；SVC-003证据链补齐。
- 各域新问题的独立复核片段写在根REVIEW_LOG，不冒充这些跨域大文件已全文阅读。后续继续归档附件实际入口、API装配及主清单待审文件。
