# 前端逐文件阅读日志（进行中）

有效任务授权：用户后续要求“一个个仔细去看去核对 从前端后端一字不漏看还有哪里没有对齐记录issue必要时提供图片参考”“开多agent干活”，并强调“一字不漏注意对比codexsrc和codex桌面端源码行为功能交互”。因此本 agent 持续全量阅读与真实参考核对，只可写本域 `output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/` 审计产物；产品源码只读。早期“别改”约束仍适用于产品。主 agent 已确认这一当前授权；不要因上下文压缩退回只数勾选项。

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

## 批次 FE-04 · 工作簿网格及 CSV/TSV 真实导入链

- 新增完整阅读 11 文件：ArtifactResourceRetry.chain.test.tsx 89、artifact-projection.test.ts 149、ArtifactsTab.tsx 204、conversation-artifact-items.ts 264、ArtifactsTab.test.ts 382、ArtifactsTab.inventory.test.tsx 83、ArtifactsTab.navigation.test.tsx 24、media-types.ts 119、conversation-resources.ts 84、file-viewer-extras.ts 736、media-types.test.ts 54 行。阅读发生在上一上下文，现核对行数并记录当前 SHA；未留上一上下文的哈希，因此不把行数一致声称为字节未变。
- 当前累计 45 个完整读取文件，EditorPanel 仍仅 partial；JSONL 共 47 记录、46 唯一文件。最新状态 44 read-not-compared、1 compared（workspace-latex 窄协议）、1 partial。完整阅读不代表参考比较全部完成。
- 现装 Codex Desktop 26.1123 的 WorkbookPanel → viewport host `onKeyDown` → controller → worker 的键盘/选区消费链已核实；worker 至少生成 500 行列的布局并按实际使用行数扩展，选区变更实际调用 revealCell/revealSelectionRect。MiniCode 固定 20×10 网格且无地址输入/键盘导航，记 FE-005 为 W11SET-03 重开子场景。
- CSV/TSV 导入追到原版实际 worker `fromCSV`，再追到 811000 的动态模块 RqRN 和完整 1950 字符的 697097 CSV parser：整个输入保持引号状态、使用 format 对应分隔符，不作 200×40 静默截断。MiniCode 富编辑器专用 parser 丢分隔符、多行字段并截断，记 FE-006；普通 FileViewer 中已有另一个正确保持引号状态的 parser，不能用普通预览通过替代富编辑导入验证。
- 尚未登记线索：file-viewer-extras 的 frontend_ts 导航是当前文本正则与 workspace search，尚需实际 Codex consumer 与旧 W11UI-23 去重；其跨文件引用种类推断和 Unix 路径 lower-case；ArtifactsTab 同 owner 断连重连时的迟到分页；media-types 的 Office/TSV 分类。继续取证，不能先算确认 issue。
- desktop 审计员提供 slideshow HTML 只输出文本的跨域线索；下一步核对本地窗口 consumer 和实际原版 896565 渲染，再登记到 W11SET-03 相应子场景。
- 本批只有本域审计产物写入，未改产品、运行测试/构建或操作 Git。开批核对 HEAD 为 6f61bab1c7dd5c1ce456292a4d42bcfd328b2f50，已有并行产品修改保持原状。

## 批次 FE-05 · 放映实际渲染与制品事件/图库

- 新增完整阅读 9 文件：file-viewer-source-icons.tsx 28、markdown-artifact-images.ts 30、artifactEvents.ts 224、artifactEvents.test.ts 480、file-viewer-rows.ts 40、file-viewer-rows.test.ts 16、FileViewerBreadcrumbs.test.tsx 231、LiveArtifacts.tsx 533、LiveArtifacts.test.ts 252 行。artifactEvents 初次合并输出被截断，随后整文件重新读取；其测试按 1–250/251–480 再读。其他长文件分段读完，所有测试只读未运行。
- 累计 54 个文件完整读过、EditorPanel partial；新文件保持 read-not-compared。制品事件按 owner 和 messageId 投影、图库合并/分页/过滤、历史回跳、缩略图重试、Markdown 图片 AST 和差异行重建都已读，尚未反向核完全部原版对应状态。
- FE-007 已确认：实际原版 slideshow k → requestSlideThumbnail → worker slide-thumbnail → renderSlideThumbnailCanvas → drawSlideToCtx，MiniCode 实际窗口 HTML 只生成纵排 textContent。跨域 window-manager 680–953 只读记录其 SHA，不冒领 desktop 全文。
- 搜索现有输出与临时参考图片，实际查看 ref-07-pr-workflow-gateways-and-live-artifacts-1to1.png，确认是概念说明板而非原版截图，不作为 FE-007 视觉实证。
- LSP 线索继续追到现装 renderer 47609 的菜单 → NE0d → appServices.lsp.locations；主进程 early-bootstrap 的 TypeScript server 类 eyV 实际用 tsserver/TypeScript LS，引用带 declaration/read/write 分类。MiniCode frontend_ts 为正则扫描和文本搜索，仍待既有测试及旧门禁逐项去重后登记。
- 下一队列：FileViewerPanel.test.tsx 全文、FileViewer LSP 的真实服务 request dispatch 和竞态、随后继续其余文件；不以当前 54 个文件代替 2166 项全量审计。

## 批次 FE-06 · FileViewer 语义导航与请求时序

- 完整读取 FileViewerPanel.test.tsx 1349 行。初次 1–330 输出超限后，重新从 1–180、181–380 开始，再读 381–580、581–780、781–980、981–1180、1181–1349，未把截断算全读。当前累计 55 个完整读取文件、EditorPanel partial。
- FE-008：现装 webview47609 的菜单/能力/NE0d调用一路追到 app.asar early-bootstrap 的服务、语言管理器、四种 LSP method dispatch 与真实 TypeScript provider；确认本地 frontend_ts 正则+文本搜索不能完成类型、实现、别名和作用域导航。旧 Gate103b 将避免422当作通过；现有测试1195–1213只看标签/不发后端请求，没有语义位置验收。
- FE-009：原版 NE0d 为请求创建 Symbol、每次 await 后校验，关闭清空标识；本地 runLspNavigation 无 signal/请求序号/文件身份检查，关闭只清列表，晚到结果仍可重开/覆盖/跳转。登记为 W11UI-23 的独立异步子场景；两个 FE 编号均是同一旧项重开证据，不重复算新功能。
- 已确认但尚未单独登记的后续线索：后端 LSP 的跨文件结果只生成 path:line 假 snippet，再以它推断引用类别；Unix 路径无条件大小写折叠；“在聊天中修复”直接覆盖 draft。需再核消费者与旧账范围。DiffPanel 实际位于 panels/DiffPanel.tsx，旧报告中的 chat/diff 路径已过时，后续以当前调用链核实，不沿用旧行号。
- 本批只写本域审计，测试未运行；其他页面、编辑器和大部分前端文件仍待完整阅读及参考反查。
