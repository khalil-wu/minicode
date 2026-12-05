# 前端逐文件阅读日志（进行中）

范围清单 `assigned-files.json` 共 2166 项。清单数量、关键词搜索或脚本装载不算完整阅读；逐文件读取范围、哈希、参考及结论见 `coverage.jsonl`。当前仅审计产物写入本目录，未改产品、未构建、未测试、未操作 Git。

## 批次 FE-01 · PDF / LaTeX / 选区链路（进行中）

- 基线 HEAD `5fa092081aec7786d25860deb4340742090954b2`。已核对 `AGENTS.md`、审计计划、分支、HEAD、工作树、空暂存区；其他任务持续修改主树。
- 已完整阅读：`PdfAttachmentPreview.tsx` 1–365、同名 CSS 1–103、同名测试 1–248、`workspace-latex.ts` 1–44、`DiffPdfPreview.tsx` 1–245、`artifact-resource.ts` 1–144、`SelectedTextOverlay.tsx` 1–513。
- `EditorPanel.tsx` 当前只读 `2796–2830,4505–4523`，属于 partial；未借局部 LaTeX consumer 阅读声明编辑器全文件已审。Cursor 通用编辑器参考仍待实证。
- 原版已核实本地 `.tex` 预览入口 → 编译 sourceMap → PDF 页面坐标 → 文件/行号回源，以及 PDF 点/区域批注 → 裁切截图 → 评论提交。26.1120 实际 bundle 与现装 26.1123 ASAR 双版本交叉核对，已登记 `FE-001,FE-002`。
- 已读生产行为：PDF loading/ready/error、文档销毁/重试、页码/缩放/旋转/缩略图；PDF 文本引用页码；选区浮层注释/入聊/编辑/侧聊入口；artifact/attachment/workspace/browser 原生资源 URL 的 owner/session 重建；Diff PDF 单/双页侧栏与密码流程。完整阅读尚未对照完全部参考的文件保留 `read-not-compared`。
- 已读测试只验证测试设计边界，未执行。现有 PDF 测试覆盖 token 重试、迟到 load、隐藏 tab、页码 IME、文本引用、缩略图按钮，不覆盖回源或非文字批注，也没有真实 CSS 布局验证。
- 下一队列：完整阅读 `openAttachmentPreview.ts`、`selectionQuoteStore.ts`、`previewRequestScope.ts`、`FileViewerPanel.tsx` 及其渲染子组件；追踪 PDF 查找和缩略图布局/长文档边界；随后复核 `WorkbookEditor` 导入与保存（关联旧 `W11SET-03` 重开候选，避免重复记功能）。
- 本批关键词检索和旧报告读取用于语义去重，不计入生产文件全量阅读；一次过长输出曾被工具截断，相关 `openAttachmentPreview/selectionQuoteStore` 暂不计完整，下一步分段重新读取。

### FE-01 首批落档

- 本批累计完整读取 19 文件；另 `EditorPanel.tsx` 仅两处局部。完整行范围和读取时哈希逐项见 JSONL，完整读过未全面对照者仍为 `read-not-compared`。
- 新增完整读取：`openAttachmentPreview.ts`、`selectionQuoteStore.ts`、`previewRequestScope.ts`、`FileViewerRenderScope.tsx`、`FileViewerPanel.tsx`（1093 行三段）、`FileViewerCsvPreview.tsx`、`FileViewerBreadcrumbs.tsx`、`artifact-editor-navigation.ts`、`FileViewerPanel.css`、`FileViewerCode.css`、`FileViewerLspReferences.tsx`、`SelectedTextOverlay.css`。
- 追回真实参考 PDF 文件搜索 consumer，确认 `FE-003`：外层源码行查找没有进入 PDF 原生页文本层，计数与 PDF 可见定位脱节。已确认问题共 3 项（不代表 19 文件全部对照完成）。
- 待核线索：缩略图 absolute 容器可能遮挡新 aside；120/60 页硬截断与原版全页导航；文件引用回跳使用当前 workspace 而没有保留原 owner；选区批注输入框 Enter 的 IME 状态。以上尚未新增确认 issue，需要参考消费者和旧报告去重。
- 下一批 FE-02：已开始 `WorkbookEditor.tsx` 1–330，接着读余半、artifact-session-client、富编辑器 overlay 入口和 desktop host 跨域只读，以核实 W11SET-03 保存/导入重开范围。

## 批次 FE-02 · 富编辑器 / Office 文件往返（进行中）

- 新增完整阅读 10 文件：WorkbookEditor.tsx 656、artifact-session-client.ts 1115、PresentationEditor.tsx 935、ArtifactChartSvg.tsx 326、WorkbookEditor.css 279、PresentationEditor.css 151、PreviewPanel.tsx 453、artifact-projection.ts 194、preview-projection.ts 99、save-blob.ts 19 行。当前累计 29 文件完整读过；EditorPanel 与 App 仍是 partial。完整读过不等于参考全面对照完成。
- 前两项跨上下文已实际分段读完；重核 SHA 未变化后落档。PresentationEditor 初次批量输出受总输出上限截断，随后重新读取 1–325，再读 326–640、641–935，未把截断视为完整。
- App 仅阅读 303–354；跨域 desktop/artifact-session-host.js 只读 1190–1275、1425–1475 及重新核对其中 create/markSaved/destroy，本域不冒领该文件全量覆盖。
- 已核实原版已安装 26.1123 的实际 Office 导入和落盘消费者：WorkbookPanel 传源 bytes/format，local artifactDocument 的 CRDT append/export/materialize，Presentation 文件 write(ifMatch)，关闭前 flush 与失败保留。登记 FE-004 为 W11SET-03 原验收范围未闭合的重开候选，不另报新功能计数。
- 保持只改本域 output 审计；无产品改动、无测试/构建或 Git 操作。所有新全读文件仍为 read-not-compared，因为公式/样式/操作/布局/批注等剩余参考子链还未逐项完成。
- 后续待核：固定 A1:J20 网格没有更远单元格导航；CSV 先按行切分且仅逗号，TSV/多行字段语义；图表空数据回退演示值、combo 人工乘 0.85；幻灯片只选中元素而无画布移动/缩放/直接文本编辑；Office 以外附件 PreviewPanel 与原版通用 reader 的分支差异。这些线索尚未登记为确认 issue，需继续消费者及旧账去重。
- 下一队列：本批 editor/runtime 类型和已有测试、Office 路由所有 callers、原版 workbook grid/canvas 行为，随后处理剩余 PDF 长文档/缩略图与选区回跳。

## 批次 FE-03 · 富编辑器入口及已有验证边界（进行中）

- 完整读取 App.tsx 423 行（覆盖先前 partial）、desktop/appToolsRelay.ts 369 行、EditorReview.chain.test.tsx 355 行、PreviewPanel.test.tsx 456 行、PreviewPanel.workspace-origin.chain.test.tsx 67 行。当前累计 34 个完整读取文件，EditorPanel 仍仅 partial；全部参考比较未完成，不据此宣告全量覆盖。
- App 核对到富编辑器只有 filePath/sessionId/CSV 文本入口，未新增源 Office bytes。appToolsRelay 同样只传 filePath；原版消费者证据与 FE-004 一致。
- 既有 EditorReview 富编辑器测试 204–205 仅检查点击 Save 后徽章 synced；347–349 断言卸载销毁 owned session；没有保存后重开真实 Office 文件。PreviewPanel 测试把 PDF viewer mock 成 URL 节点，并把 Office 期待为提取文本，不覆盖实际 PDF 查找/Office 编辑文件往返。本轮只阅读测试设计，没有执行。
- 已开始实际原版 WorkbookPanel → viewport controller → 键盘/选区/滚动链：478456.d5900736ad.js 字符 59722 起键盘 controller，103000–105500 revealSelectionRect 随行列尺寸移动视口，503000–507000 根据 isEditing/批注/IME 等状态分派键盘，590000–592000 的 range navigation。仍需追完整消费挂载点后确认固定 20×10 网格缺口。
- 本批未增新 issue；所有五个新记录为 read-not-compared，App 的旧 partial 由本记录覆盖。仅本域 output 文件有写入。
