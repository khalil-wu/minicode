# 前端逐文件与真实调用链审计问题（进行中）

本文件只记录已确认差距及有明确证据的旧项重开范围。逐文件覆盖见 `coverage.jsonl` 和 `READ_LOG.md`；已确认问题数量不代表前端全量覆盖。产品源码未修改，未运行构建或动态行为测试。初始主树 HEAD `5fa092081aec7786d25860deb4340742090954b2`，读取时内容哈希逐文件留证。

## AUDIT261205-FE-001 · P2 · LaTeX 编译 PDF 缺失回到源文件行号的导航链

- **分类 / 状态**：原账本漏记的功能及状态分支；确认，源码推导，尚未动态复现。
- **触发**：打开本地 `.tex` 并成功编译为 PDF，在预览中点击页面位置，或聚焦页面后按 Enter；分屏时使用 Cmd/Ctrl 点击。
- **参考期望**：依据此次成功编译返回的 source map 定位项目内源文件及行号。分屏修饰键、键盘入口、文本选区/链接点击排除条件均存在。结果已过期、正在编译、错误或源文件存在未保存修改时不启用旧映射，避免跳错位置或干扰草稿。
- **真实入口与 consumer（Codex Desktop 26.1120）**：
  1. `.tmp/codex-desktop-reference-26.1120.50957-30866/webview/assets/async/809359.42e460e4b3.js`，字符 offset `295513`：文件预览 renderer map 中 `latex:N` 实际渲染 `iU`；`224500–225257`：`iU` 传入 `onOpenSource`，同文件设置 `lineToReveal/focusLineToReveal`，其他源文件调用文件打开器并传 `line/latexMainFile/latexProjectRoot/target`；`hasUnsavedChanges` 时 callback 为 undefined。
  2. `184923.eba530461b.js`，字符 offset `59500–60200`：仅编译成功、结果 id 匹配、无进行中编译/错误、`sourceMap` 和 callback 有效时生成 `onSourceClick`；回调内再次检查源码未变化，用 `cHza.w(map,page,x,y)` 得到 `path/line`。
  3. `135668.a0a1a69e8c.js`，字符 offset `51715–52800`：页面点击坐标转换、分屏 Cmd/Ctrl 限定、Enter 定位页中心；点击链接/按钮/input 或存在文本选区时不跳转。
- **现装 26.1123 交叉核实**：直接内存读取 `/Applications/ChatGPT.app/Contents/Resources/webview.asar`，未解包落盘。`webview/assets/async/135668.79e71c4713.js` byte `48018` 起仍有同一页面点击/Enter 导航；`335398.f113638f92.js` byte `47147` 的 `eV.sourceMap` 与 byte `48728` 的 `onSourceClick:u` 实际接入 `LatexFilePreview`。不是未消费的翻译键。
- **当前实际 / 根因**：
  - [workspace-latex.ts](/Volumes/D/MiniCode/frontend/src.v2/protocol/workspace-latex.ts:11) 的编译返回类型只有 PDF 路径、诊断和日志，没有 source map。
  - [EditorPanel.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/EditorPanel.tsx:2798) 的编译动作保存源码、调用编译、仅 `openEditorFile(relative_pdf_path)`；其 `4515–4522` PDF wrapper 也仅传 URL、文件名、重试。
  - [PdfAttachmentPreview.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/PdfAttachmentPreview.tsx:105) props 只有 `url/name/onRetry`，完整文件无 source map、回源 callback 或页面回源监听。
- **影响**：阅读编译结果时无法定位对应 `.tex` 内容，跨文件工程尤其需要手工查找；现有编译成功与 PDF 可打开不能代表该原版交互已覆盖。
- **去重**：遍查 12-04 主审目录及 12-01 延续目录全部 Markdown；`W6BE2-02` 是编译沙箱，`W10APP-07` 是插件/编排脚本/智能体工具，`W10UX-02` 是文本划选入聊，`W10APP-14` 是 PDF 缩略图，均未写回源导航。唯一 `synctex` 命中是 Gate164 的 `latexmk -synctex=1` 参数，不是 UI consumer。历史 Batch97/133 也只写编译及请求绑定。
- **修复验收边界**：保留编译 revision 与 map；同/跨源文件位置跳转；分屏修饰键与 Enter；链接、选择文本排除；编译失效和未保存源码保护。此项审的是 Codex 的 LaTeX 文档预览能力，不借此规定 Cursor 编辑器通用界面。
- **图片**：本条为源码调用链证据，未取得与该状态相符的真实截图，不附推测图片。

## AUDIT261205-FE-002 · P2 · PDF 批注清单漏掉点位、矩形区域与截图上下文

- **分类 / 状态**：既有 `AUDIT261204-W10UX-02` 规格未覆盖的非文字子场景；确认，源码推导，尚未动态复现。不是把同一划词功能重复计数。
- **触发**：在 PDF 的图表、图片、空白或不可选择文字区域，启用批注模式，单击一个点或拖出矩形，输入评论。
- **参考期望 / 真实 consumer**：
  - 26.1120 `135668.a0a1a69e8c.js` 字符 offset `28900–37150` 的实际 `eE` PDF 页面批注层绑定 pointer down/move/up；点击生成 `point`，拖动生成 `region`，框选过程中显示矩形，已有批注支持 hover、编辑与删除。
  - 同 bundle `37400–45600` 的创建回调将点位/矩形转换为 `localPdfCommentMetadata`，保存 `pagePoint/pageRect/pageSize`，渲染 PDF 页后裁切截图并绘制编号，再携带页码、文件、评论及截图提交。创建期间有页面生命周期/编辑禁用检查；不依赖 PDF 能否提取文字。
  - `PdfPreviewPanel` 默认 `annotationsEnabled=true`，实际工具栏创建 annotation control，并把 comment layer 传至每个页面。按 consumer 的可添加到聊天及注释开关决定可用性，不把批量提交实验开关当作本条必要条件。
  - 现装 26.1123 `webview.asar:webview/assets/async/135668.79e71c4713.js` byte `31982–33300` 仍挂载 `artifact-pdf-comment-layer` 指针入口；byte `34340` 读取点/区域 metadata；byte `37603` 前后实际裁切 PDF canvas 并绘编号；byte `57762–60100` 仍默认启用并向下传 annotations。
- **当前实际 / 根因**：
  - [PdfAttachmentPreview.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/PdfAttachmentPreview.tsx:348) 只挂 `SelectedTextOverlay(mode="pdf")`，解析页码及 sourceLabel；没有点位/框选图层、批注模式或截图创建回调。
  - [SelectedTextOverlay.tsx](/Volumes/D/MiniCode/frontend/src.v2/chat/SelectedTextOverlay.tsx:127) 必须取得非折叠且至少两个字符的文本选区，`ResolvedSelectionAnchor` 仅含页码等文字定位字段；提交只发送文本/评论/页码，没有页面坐标或裁切图片。因此图表、扫描页和空白区不能走原版批注路径。
- **去重**：旧报告65 `37–52` 的 `W10UX-02` 标题、证据及两条修复规格明确为文本层划选与页码引用；Gate83/83b 处理选区引用发送、失败恢复与徽章回跳。12-04/12-01 全部相关报告没有点/矩形 PDF 坐标、截图附注闭环。浏览器区域批注 `W11DESK-02` 和生成图批注 `W11UI-04` 属于不同 consumer。
- **影响**：无法像原版那样对论文图、版式、扫描件中的具体区域提出修改，文字引用代替不了视觉区域上下文。
- **修复验收边界**：点/矩形坐标随缩放正确映射；截图和编号；图表/扫描页无文本时仍可批注；提交、编辑、删除、页面切换取消；按原版正常启用条件显示入口。
- **图片**：尚无该批注状态的真实参考截图，只提供实际源码视觉和事件依据。

## AUDIT261205-FE-003 · P2 · PDF 正文查找没有接入原生文本层、匹配页定位与高亮

- **分类 / 状态**：原账本漏记的正常 PDF 阅读能力；确认，源码推导，尚未动态复现。
- **触发**：在文件查看器打开多页、可提取文本的 PDF，按 Cmd/Ctrl+F 搜索正文，再跳到上一/下一匹配。
- **参考期望与实际 consumer**：现装 26.1123 `webview.asar:webview/assets/async/135668.79e71c4713.js` byte `51500–53937` 的 `eV` 为 PDF 创建 `PDFFindController`，监听匹配计数及 pending，调度 `find`/`findbarclose`，给实际 PDF.js `textDivs` 写入 `pdfFindMatch` 标记，并使用 `scrollMatchIntoView` 定位匹配页；byte `53937` 起的 `eW` 注册聚焦文件搜索控制器，拦截 Cmd/Ctrl+F 打开文件搜索，Escape 关闭。byte `88538` 的 `PdfPreviewPanel` 实际以 `eW` 包住页面渲染，页面 `search` 回调与 `registerTextLayer` 相连。仅依赖加载成功的 PDF，没有实验开关。
- **当前实际 / 根因**：
  - [PdfAttachmentPreview.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/PdfAttachmentPreview.tsx:135) 只创建 `EventBus/PDFLinkService/PDFViewer`，完整文件没有 `PDFFindController`、find dispatch、搜索 controller 注册或文字匹配高亮。
  - [FileViewerPanel.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/FileViewerPanel.tsx:725) 对所有文件（包括 PDF）拦截 Cmd/Ctrl+F，但查找内容来自 `preview.content` 构造的源码 `rows`（457–460、520–535），不是 PDF 页文本层。
  - 同文件 `880–883` 在查询期间仍渲染 `LazyPdfAttachmentPreview(url,name)`，没有把 query/current hit 传入。高亮与滚动逻辑仅在 `FileViewerCode`；PDF 分支完全不消费这些匹配。因此即使后端提取文字给出计数，也不能把 PDF 页滚动到匹配处和高亮，无法完成原版搜索闭环。
- **去重**：12-04/12-01 全部相关报告检索及 PDF 条目语义对照，没有 PDF 正文 find controller/页匹配导航。旧 `FE8-07` 是富视图/Blame/复用，`W10UX-02` 是选区入聊，`W10APP-14` 是缩略图，不含本能力。不能用普通源码行搜索覆盖 PDF 页搜索。
- **修复验收边界**：加载后的 PDF 注册独立文件搜索控制器；匹配计数、跨页前后跳转、当前/所有命中高亮、关闭还原、换文件与销毁清理；原生 PDF 与外层搜索框不要并行拦截后进入两个不同数据源。
- **图片**：暂无搜索命中状态真实截图，提供真实源码调用链证据。

## AUDIT261205-FE-004 · P1 · W11SET-03 重开候选：富编辑器既有文件未导入，保存仅清除未保存标记，关闭后编辑丢失

- **分类 / 状态**：既有 `AUDIT261204-W11SET-03` 的明确验收范围未闭环，建议重开旧项；不作为新的独立功能重复计数。确认源码推导，尚未动态复现。
- **触发**：在 FileViewer 打开已有 `.xlsx` 或 `.pptx`，点击富编辑器入口；编辑单元格/幻灯片，点击“保存”，然后关闭并重新打开。无初始 sessionId 的普通文件打开路径会创建并拥有临时会话。
- **参考期望及实际 consumer**：现装 Codex Desktop 26.1123 `webview.asar:webview/assets/async/757458.8aed42493d.js`（SHA-256 `53fa6d32452a44797af3721a14f7f2544340c4a5bd3682f8bb5e14bf855e060c`）：
  1. 字符 offset `56500–61000`：从实际文件二进制响应解码 `contentsBase64`，构造 `contentsBytes` 与包含 `initialPublicFileBytes/publicFilePath/workspaceRoot` 的 artifactDocument。`100000–103400` 的 presentation/spreadsheet renderer 实际把字节和 `pptx/xlsx/csv/tsv` 格式交给编辑器；不是仅携带文件名。
  2. `478456.d5900736ad.js` 字符 `583918–586800`：WorkbookPanel 要求 `initialSourceBytes` 与 `initialSourceFormat` 成对，创建 `bootstrapSource:{kind:"source-bytes",format,bytes}` 并交给工作线程导入；不满足条件时才创建默认文档。
  3. `757458` 字符 `91555–93500`：文件动作及关闭前执行 `flushEdits/flushPublicFile/flush`；本地演示稿写入 consumer 调用 `workspaceFiles.write({bytes,hostId,ifMatch,path})`，写入失败返回 false 并报错，不先清掉未保存状态。
  4. `131000–136000,153000–159500`：本地工作簿 CRDT 更新进入 append 队列，读取 checkpoint/update 后真正导出 XLSX bytes，再 `artifactDocuments.materialize` 到公开文件；保留 publicFileHash/stateVersion，遇到外部冲突、写入失败或上限时标记 problem 并可重试。`160683–165500` 的实际 wrapper 在授权 artifactDocument 存在且 `manualEditUiEnabled` 时才开启编辑；失败提示“Changes may not be written to the XLSX file. Keep this workbook open and try again.”。本条以原版允许编辑的本地文档路径为比较边界，不推断所有远端/只读预览均可写。
- **当前实际与根因**：
  - [FileViewerPanel.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/FileViewerPanel.tsx:887) 的 Office 二进制入口只向 `openArtifactEditor` 传 `artifactType/filePath/title`；[artifact-editor-navigation.ts](/Volumes/D/MiniCode/frontend/src.v2/lib/artifact-editor-navigation.ts:5) 路由只有可选 CSV 文本，没有 Office 源字节。
  - [WorkbookEditor.tsx](/Volumes/D/MiniCode/frontend/src.v2/editors/WorkbookEditor.tsx:104) 初始化只从 `initialCsvContent` 生成 initialState，XLSX filePath 只是 metadata；[PresentationEditor.tsx](/Volumes/D/MiniCode/frontend/src.v2/editors/PresentationEditor.tsx:152) 创建 PPTX 会话同样不传字节或已有文档状态。因此普通已有 Office 文件不会导入原单元格、格式、图表或幻灯片。
  - WorkbookEditor `286–295` 与 PresentationEditor `456–460` 的“保存”只调用 `artifactSessionClient.markSaved`。该 client `981–993` 的浏览器路径只改 dirty/lastSavedRevision/syncState；桌面宿主 [artifact-session-host.js](/Volumes/D/MiniCode/desktop/artifact-session-host.js:1442) 也只清 dirty 并发 saved 事件，无文件写入。
  - 同宿主 `1205–1254` 的 createSession 仅从 initialState/default 创建内存文档，把 filePath 记录为字符串，不读该文件。`1462–1468` destroySession 从 Map 删除整个会话。WorkbookEditor `330–348`、PresentationEditor `470–491` 在 dirty=false 时不显示未保存提示，并销毁自己创建的会话；其卸载清理亦会销毁。
  - Export XLSX/PPTX 是另一个按钮及下载动作，Save 不调用 export 或 `saveBlobFile`。不能用“可以手动导出”作为“保存到文件已完成”的证据。
- **用户影响**：已有文件标题出现在一个没有导入该文件的编辑器里；点击保存后显示已同步且关闭无提示，随后会话销毁造成这次编辑无法恢复。原文件并未被保存按钮更新。
- **既有测试缺口实证**：[EditorReview.chain.test.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/EditorReview.chain.test.tsx:196) 用内联 CSV 建立工作簿，`204–205` 点击 Save 后只断言 `data-tone="synced"`；`347–349` 验证卸载销毁会话，没有已有 Office 文件字节导入或保存后读回/重开。测试标题中的 end-to-end 不代表本条文件往返已经验证。本轮完整阅读该测试，未执行。
- **去重及旧结论复核**：报告68 `107–123` 的 `W11SET-03` 验收第1条明确要求“持久化 .xlsx/.pptx 读写/导出”；主 ISSUES `1279` 已标 `[x]`。Gate110b/117b/128 分别验证宿主、前端协议及 node_repl 桥，Gate117b特别核销自动 close owned session，但未覆盖既有文件导入、Save→真实写入→重新打开。此前 `W10FW9A-10/-11` 是协议/公式/泄漏问题，不覆盖本缺口。两个历史审计目录全文检索未找到该保存无写入的另一个登记项。
- **验收边界**：已有 XLSX/PPTX 以真实源字节导入；保存成功必须有可重新打开的持久化结果；关闭等待必要写入完成；失败/取消/外部冲突保留 dirty 和编辑；新建文档需有真实保存目标。Export 与 Save 的成功/取消行为分别核实。
- **图片**：当前证据来自两端实际 consumer；无该状态的真实参考截图，未生成示意图冒充原版。
