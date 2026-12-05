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

## 第二批独立复核（进行中）

- FE-005/006：独立阅读 WorkbookEditor:30–62,95–135,345–365,462–540、artifact-session-client:535–600、FileViewerPanel:940–963；读取现装26904 worker的键盘、maxRows/maxCols、CSV/TSV导入分支，478456实际viewport/reveal消费者，697097整个CSV状态机。确认固定可视网格与导入时数据丢失是不同根因，均归旧W11SET-03子项。
- HOOKS-01 cwd：独立读tool_execution:1535–1595,1670–1700、hooks/manager:475–532,2195–2228，参考 unified_exec/exec_command.rs:330–368。本地保留command-only input而没有参考独立cwd通道；生产helper探针中六个事件均回落根目录，直接manager控制组正确。未声称已经运行真实Hook进程。
- SVC-003：主审执行生产同步、异步fsmonitor探测配真实Git仓库；两者错误返回false。核对Rust probe argv与现装Desktop实际命令构造，检查旧报告11/64/67/71对同一功能的验收范围与错误全闭合结论。
- FE-007：独立读 PresentationEditor 406–421、700–745 及 window-manager 实际 loadURL 使用的 HTML renderer；复核现装896565放映stage字符25000–27000确实挂载k，且k→requestSlideThumbnail→912757 worker→drawSlideToCtx。确认放映只保留textContent是实际内容损失，不以窗口/备注能打开当作渲染成功。
- DESK-004：独立读 window-manager450–508、main805–815/2153–2165/2703–2714；复核现装main字符3845500–3848200的最后主窗close隐藏、3828550–3829500的复用以及4106200–4106950的activate。生产handler fixture为域审动态证据；主审当前完成静态独立核对，没有再次运行真实Electron。
- W10HRS-02/03：独立读 tool_batch_execution978–983、1341–1382、2050–2155、2568–2605、2702–2745；参考process_manager1510–1545与approvals805–870。确认规范exec_command保留自身身份而两处retry及cache-key构造只匹配run_command。只是对应子范围重开，不推翻旧综合项的其他安全修复。
- FE-008/009：独立读 file-viewer-extras530–705、FileViewerPanel325–342/628–700/1024–1043；现装47609字符58752–63800完整NE0d请求生命周期，以及main2762776–2763300、2768135–2769250、2786600–2791800、2793422–2794200、2795700–2796700。真实参考TypeScript provider和请求标识检查均有消费者，当前文本正则及无条件结果写回不能替代。
- W11RPC-12环境继承：独立读environment_selection630–655/905–940、service11655–11685/11730–11755/11775–11820、turn_bridge1750–1810、agent_tools3660–3710、environment_runtime88–118/140–183。参考environment_selection303–326/600–614/1100–1125及session2210–2230/2325–2345，确认配置发布与spawn继承存在不同来源，当前别名无法保留两份状态。
- CORE-002续证：独立读Rust规范exec_command125–127与write_stdin56–58的显式并发声明，及本地command_tool450–465、monitor_tool568–583、base940–962、batch196–230和execution1255–1283。同一并发契约根因覆盖规范工具，复用已有编号。

## 第二批提交前校验

- 已核对25条主表记录与四域问题标题逐条对应，无遗漏或重复ID。该数为已确认差距范围，净新项只有9个，其余为旧功能子场景或重开依据。
- coverage最新记录：frontend56个路径（54 read-not-compared、1 compared、1 partial）；backend-core37（24 read-not-compared、13 partial）；backend-services32（28 read-not-compared、4 partial）；desktop34（27 read-not-compared、7 partial）。跨域去重共158个路径，含局部片段；4921条清单远未全部读完，不使用此数宣称已对齐。
- 本次逐条核对JSONL字段/行范围、当前SHA-256、报告ID和真实Markdown本地链接，全部一致。正则示例内的括号不是链接，已排除该假阳性。没有把只读片段或探针成功改为整文件compared。
- 本批额外保留fsmonitor与Hook cwd生产辅助函数探针及JSON结果；已有编译探针不重复执行。桌面域内存fixture的可运行脚本尚待下一批留存；报告已明确动态证据的边界。
- 本次只提交审计目录内指定文档/覆盖记录/探针；产品源码和其他任务修改未纳入。无需产品构建来验证纯文档变更，不声称运行了产品构建或端到端UI。
