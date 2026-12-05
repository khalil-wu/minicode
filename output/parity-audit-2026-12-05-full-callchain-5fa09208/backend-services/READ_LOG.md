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
