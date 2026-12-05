# 主审独立复核记录（进行中）

本文件记录对各域结论的独立复核，不代替逐文件 coverage。产品未改动，未执行与文档无关的构建；新审计目录由主审统一提交，其他任务的已有修改保持原样。

## 首批 14 处差距

- CORE-001/002：复核 dynamic response 原始内容、ToolResult/Responses input、终态投影、batch/stream/共享 execution gate；参考 dynamic.rs 的内容转换、完成项及 supports_parallel_tool_calls 和 parallel.rs。保留有效 data URL 条件，不把参考同样拒绝的远程图片 URL 当作差距。
- CORE-003/004：复核动态工具规范化、ToolSpec/ToolSchema 默认、catalog/strict-third-party 曝光与 exec 路由、Responses namespace description；对照 Rust dynamic.rs/spec_plan/严格第三方测试。识别的是入站或工具身份缺失，并非通用策略不存在。
- CORE-005：独立读 turn_bridge.py:1000–1035,1275–1310,2710–2770,5620–5670,5700–5730,5980–6015 及 service.py:1380–1425；对照 Rust dynamic.rs:185–285 与 Desktop 728869.3fb9466725.js 字符239850–241000,523000–524500。确认 RPC 使用注册身份，但 ThreadItem 从内部名称和业务参数重建；参考 created-thread presentation 与恢复列表确实依赖规范身份。未声称 MiniCode 在直接运行参考 bundle。
- FE-001/002：复核编译返回类型、EditorPanel 编译/打开 PDF、PdfAttachmentPreview 与 SelectedTextOverlay；对照真实参考 PDF/LaTeX viewer 的 source map、pointer/keyboard 回调、批注层与裁切图像消费者。没有把插件 synctex 参数等同为 UI 已接线。
- FE-003：独立复核 PdfAttachmentPreview 构造与 FileViewer 搜索分支，现装 webview.asar 的 135668.79e71c4713.js byte51500–54300、88200–89000。确认 PDF.js 搜索控制器、文本层、页面导航链为实际消费者，MiniCode PDF 分支未消费外层搜索。
- FE-004：独立复核 WorkbookEditor:95–140,278–350、artifact-session-client:975–1048、artifact-session-host:1203–1258,1435–1477，以及现装 757458.8aed42493d.js 字符91550–93120,102800–103400,157100–158700。确认源字节、真实 write/flush/ifMatch 与本地 markSaved/destroySession 的差异；导出不能证明 Save 已持久化。
- DESK-001：复核当前 manager 的生命周期、workbench 持久化，以及参考 tabBudget/快照/restore consumer；将后台挂起与导航栈作为共用生命周期缺失合并，避免重复计数。
- DESK-002：独立读 Rust 正式 requirements 字段及映射、当前 browser-profile-import:1–186；正式 deny 的消费路径与自定义别名不同。动态证据限于完整生产函数配内存 fixture。
- DESK-003：独立读 main.js:2190–2240 与 embedded-browser-manager:2772–2807，确认 popup 共享 partition 且绕过 owner 登记，mainFrame 被2796–2799拒绝；域报告行号已修正。
- SVC-001/002：主审全文阅读当前编译器与参考 compile_desktop.py:1–531，补读 Rust command_exec 的 profile 消费链，使用自建 fixture 与真实编译器验证宿主越界读和多轮引用解析。脚本及 JSON 结果位于 backend-services/，验证边界在报告逐项列明。

以上是逐问题复核，不是上述全部文件的完整对齐认证。coverage 中 read-not-compared / partial 状态继续有效。参考代码的版本及 offset 类型按各域记录，字符偏移与 byte 偏移不混用。

## 首批提交前校验

- 主清单 4921 个唯一路径，责任分配 frontend 2166、backend-core 545、backend-services 1827、desktop 383；分配数不是已读数。
- 四域最新 coverage 记录分别涉及 35、23、19、19 个文件，包含跨域只读引用，不能直接相加当全局唯一区域覆盖率。对应状态为 frontend：33 read-not-compared、1 compared、1 partial；backend-core：14 read-not-compared、9 partial；backend-services：12 read-not-compared、7 partial；desktop：17 read-not-compared、2 partial。
- 已检查 JSONL 必填字段、状态枚举、实际行范围、当前源文件 SHA-256；此快照的全部记录与当前源码哈希一致。所有域报告的 14 个 ID 在总表各出现一次；审计 Markdown 本地链接均存在。
- 两个 LaTeX 脚本及结构化结果已复核；当前提交只包含审计文档、待审清单、阅读证据及受控探针，不包含产品代码。编译验证早已实际执行，本次校验没有重复运行无关测试。

这些校验检查证据记录的完整性，不将尚未完成的参考对账改成 PASS。
