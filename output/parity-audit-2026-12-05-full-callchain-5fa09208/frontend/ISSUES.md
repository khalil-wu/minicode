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

## AUDIT261205-FE-005 · P2 · W11SET-03 重开子场景：工作簿只显示 A1:J20，其他单元格无可达入口且缺键盘选区导航

- **分类 / 状态**：既有 `AUDIT261204-W11SET-03` 富电子表格编辑器范围未闭环，作为旧项重开子场景；不重复计为独立新功能。确认源码推导，未动态复现。
- **触发**：打开已拥有 K1 或 A21 数据的 artifact session，或导入超过 10 列/20 行的 CSV；尝试滚动、输入单元格地址或用方向键/Tab/Enter 继续查看和编辑。
- **参考期望与实际 consumer**：现装 Codex Desktop 26.1123 `webview.asar:webview/assets/async/478456.d5900736ad.js`（SHA-256 `3391d26994697754c9574d9857702dca98e98d41e522398945aa75728608b302`）字符 `523400–524150` 的实际 viewport host 挂载 `onKeyDown:rx`；`506500–509800` 的键盘处理器处理编辑/选区/IME/批注状态，再调用 controller.handleKeyboardEvent；`453550–454550` 在活动单元格/范围变化时实际调用 revealCell/revealSelectionRect，`103000–105500` 根据行高列宽移动视口。worker `26904.23b3d2e7e1.js`（SHA-256 `4e9c0801789085c5544b55c6cfb5f77d218293ba2ac6744e81855a45f742d5d6`）字符 `102500–104700` 生成 `maxCols:500,maxRows:Math.max(500,usedRange.r2+1)` 的布局并发布行高列宽；`54396–58000` 已实际实现方向键、Tab、Enter 与修饰键的工作簿键盘动作。此证据只主张实际可越过 J20 的原版网格，不推断无限行列。
- **当前实际 / 根因**：[WorkbookEditor.tsx](/Volumes/D/MiniCode/frontend/src.v2/editors/WorkbookEditor.tsx:42) 固定 `DEFAULT_COLS=10/DEFAULT_ROWS=20`；350–351 永久生成这些行列，494–534 只遍历该数组，完全不读取实际 used range。525 单元格只提供 onClick，完整文件没有网格键盘处理、范围选区、动态扩展或虚拟网格。474 的地址只是 span，无法直接跳转。滚动容器也只能滚动已生成的 A1:J20。
- **影响**：会话数据虽然可以包含 K1/A21，用户无法从当前网格查看或选中；导入 21 行 CSV 即出现可见数据缺口。进入公式栏前必须逐格点击，方向键和 Tab 不能完成原版单元格移动/继续编辑。该显示截断独立于 FE-004 文件未导入/保存；修复文件字节往返后仍会存在。
- **去重**：两个历史审计目录全部 Markdown 对固定网格、A1:J20、DEFAULT_ROWS/COLS、工作簿方向键等检索无对应登记。W11SET-03 报告68规定真实电子表格编辑器，但 Gate117b 的简单 A1–A3 操作未覆盖越界可达性/原版键盘导航。因此归旧项补充验收，不新增“编辑器缺失”总项。
- **验收边界**：已有行列超出 J20 时可见可选，按实际使用范围/原版边界生成视口；地址及键盘导航可移动并 reveal；编辑输入与选区移动不抢 IME；至少核查 K1、A21 和跨视口范围选择。
- **图片**：无相同状态的真实截图；以上来自两端实际渲染和事件 consumer。

## AUDIT261205-FE-006 · P2 · 富编辑器 CSV/TSV 导入会丢分隔符、多行字段并静默截断到 200×40

- **分类 / 状态**：`AUDIT261204-W11SET-03` 的工作簿导入子场景未闭环；与已核销 `W11UI-23` 的普通 CSV 表格预览区分。确认源码推导，未执行动态测试；作为旧项重开证据，避免重复算新功能。
- **触发与当前结果**：在 FileViewer 打开 TSV 后点击“在电子表格编辑器中打开”；`name\tvalue\nalpha\t42` 会被导为一列。CSV `name,note\nalpha,"line1\nline2"` 的引号内换行被提前拆成新行。超过 200 行或 40 列的有效输入直接丢掉后续内容，没有错误或截断提示。
- **参考期望与实际 consumer**：现装 26.1123 `757458.8aed42493d.js` 字符 `100000–103400` renderer 传初始 bytes 与 `csv/tsv` 格式，`478456.d5900736ad.js` 字符 `583918–586800` 创建 source-bytes bootstrap。实际 worker `26904.23b3d2e7e1.js` 字符 `257950–259050` 的 csv/tsv 分支调用 `Workbook.fromCSV(decodedBytes, format === "tsv" ? {separator:"\t"} : undefined)`。`811000.c147272077.js` 字符 `2331573` 起 fromCSV 调 planCsvImport 并按返回范围写所有值，其 `2316836` 动态导入 697097 的 RqRN 模块。完整实际 parser `697097.19f96cd070.js`（1950 字符，SHA-256 `2c696cd25ef2bf2fd058bcd858703dc153b66d5559349105c8ec7a186b29503c`）在整个输入上保持引号状态，保留引号内换行、处理双引号转义及指定分隔符，补齐短行，只移除末尾全空行，没有 200×40 截断。
- **当前根因**：[FileViewerPanel.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/FileViewerPanel.tsx:954) 已知 delimitedType 却只传 initialCsvContent；[WorkbookEditor.tsx](/Volumes/D/MiniCode/frontend/src.v2/editors/WorkbookEditor.tsx:120) 无格式参数调用 [artifact-session-client.ts](/Volumes/D/MiniCode/frontend/src.v2/lib/artifact-session-client.ts:545) 的 parser。547 先按换行拆输入，548 限 200 行，563 只识别逗号，571 限 40 列。每一行重置 inQuotes，故跨行字段无法恢复。573 还逐字段 trim，但本条确认范围只依赖分隔符/换行/静默截断，不把尚未逐项比较的类型推断列为实锤。
- **影响**：普通预览显示正常的数据进入编辑器即改变结构或丢失；随后导出只包含错误初始状态，用户不能靠修复 FE-005 可视范围找回导入时已经被舍弃的内容。
- **去重**：W11UI-23 的 CSV 表格预览使用 [file-viewer-extras.ts](/Volumes/D/MiniCode/frontend/src.v2/panels/file-viewer-extras.ts:16) 独立状态机，可保持引号内换行且检测 TSV。它不是富编辑器 parser。两个旧审计目录无该富编辑导入的分隔符、跨行字段及 200×40 截断登记；归 W11SET-03 新发现的未验收子场景。FE-004 讨论 Office 二进制未导入及保存无写入，FE-005 讨论已存在数据的可达性，根因与修复分别不同。
- **验收边界**：格式从文件入口贯穿至导入器；TSV、引号内 CR/LF、转义引号及合法空字段保持语义；超过 200 行/40 列不得静默舍弃，确有能力上限须明确拒绝/提示；普通预览→富编辑→导出结果核对内容和结构。
- **图片**：属于数据解释调用链，未附无关静态截图。

## AUDIT261205-FE-007 · P2 · W11SET-03 重开子场景：放映窗口把整张幻灯片降为纵向文本列表，图形与版式消失

- **分类 / 状态**：既有 `AUDIT261204-W11SET-03` 演示文稿/双屏放映验收未闭环；旧项重开子场景，不新增“放映功能缺失”总项。确认源码推导，未动态复现。desktop 审计员提供窗口 consumer 线索，本条统一登记。
- **触发**：在演示文稿编辑器中添加图片、图表、形状以及有位置/字号/颜色的文字，点击放映或带备注放映。
- **参考期望与实际 consumer**：现装 Codex Desktop 26.1123 `webview.asar:webview/assets/async/896565.a0e58d8b1d.js`（SHA-256 `a9d6b1f76efd98105646a2603a552cdbc0387069be0c5dc1f1e85f6bcda9676f`）字符 `17000–20300` 的真实幻灯片展示组件 k 调 `controller.requestSlideThumbnail(slideId,{cssMaxPx,pixelRatio})`，解码返回图片并以 `object-contain` 展示；`25000–27000` 放映 stage 实际挂载该组件。`499522.7153631695.js` 字符 `69817–71017` 将请求转成 worker `slide-thumbnail`。实际 worker `912757.f94870c2f3.js`（SHA-256 `622a1e8c02d830296a11713cf25a6881d7056aeecb48c7cf8f22c285709eced9`）字符 `387611–389661` dispatch 到 `renderSlideThumbnailCanvas`；`246237–247350` 按真实 slide.frame 尺寸创建 OffscreenCanvas 并调用 `drawSlideToCtx(slide,presentation,ctx,...)`，因此整个幻灯片的视觉内容和比例进入放映。此基础图像渲染不依赖额外 widgets 开关。
- **当前实际 / 根因**：[PresentationEditor.tsx](/Volumes/D/MiniCode/frontend/src.v2/editors/PresentationEditor.tsx:406) 传整个 slides 给 openSlideshow，编辑画布 702–742 实际使用位置/尺寸、颜色/字号、img/crop 和 ArtifactChartSvg。跨域 [window-manager.js](/Volumes/D/MiniCode/desktop/window-manager.js:847) 保留 elements，但真正由 884–885 loadURL 装载的 `buildSlideshowWindowHtml` 在 755 只为每个元素创建普通 div，设置 `textContent = el.text || el.title || el.alt || el.kind`。其 `.slide-stage` 是 flex column、固定间距；没有读取元素 x/y/width/height、fontSize/color、src/crop、chart series 或 shape fill。普通 stage 与 notes window 共用此简化 renderer。
- **影响**：图片变成 alt 或字符串“image”，图表变成标题或“chart”，形状与位置全部丢失；用户在编辑画布完成的演示内容无法真正用于放映。双窗口能打开、同步页码/计时与显示备注，不证明幻灯片本体显示正确。
- **去重**：报告68 W11SET-03 明确要求演示文稿编辑器及全屏/备注双窗放映；两个历史审计目录未找到放映文本化、元素渲染丢失的单独登记。原 Gate110b/117b 主要验证窗口与协议存在；本条与 FE-004 文件导入/保存不同，即使传入已有完整会话仍可触发。
- **验收边界**：放映与编辑文档使用同一真实视觉内容，保留图片、图表、形状、文字版式及画布比例；换页、窗口尺寸变化和备注双窗都保持视觉；视觉渲染失败有对应失败态。先以包含图片+图表+不同字号/位置文本的同一页比较编辑画布与实际 stage。
- **证据版本**：本轮跨域只读 window-manager.js 680–953，SHA-256 `21af94693b09e94d4539782a1973ca502009f91c1bb77380cee08f9a48e2f575`；不在前端覆盖表冒领该 desktop 全文。
- **图片**：已实际查看旧 `references/ref-07-pr-workflow-gateways-and-live-artifacts-1to1.png`，它是带 issue 标签的概念说明板，不能当真实 Codex 放映截图。本条暂保留实际渲染源码证据，不复用该图证明视觉一致。

## AUDIT261205-FE-008 · P2 · W11UI-23 重开：TS/JS 导航以同名文本搜索替代语言服务，类型定义与实现结果错误

- **分类 / 状态**：既有 `AUDIT261204-W11UI-23` 语义代码导航未闭环；建议重开相应子范围，不新增独立功能总项。源码确认，未动态复现。本项审 Codex 文件预览/审查导航，不规定 Cursor 通用编辑器。
- **触发**：在 TypeScript 文件中对 `const user: User = ...` 的 user 使用“转到类型定义”；对接口使用“转到实现”；或对导入别名/内外层同名变量查定义与引用。
- **参考实际调用链**：现装 Codex Desktop 26.1123 `webview.asar:webview/assets/async/47609.716a57a44b.js`（SHA-256 `55574a7124d07603d05bd49bc23a5bd3f1dc78d857a44203fbe1134c01f34476`）字符 `8960–10300` 的 YgOT 菜单按服务 capabilities 提供四类动作，调用 NE0d.NR；`58752–63800` 把文件内容、host/project/workspace、位置和独立 kind 交 `appServices.lsp.locations`。`app.asar:.vite/build/early-bootstrap-916-a10132c76362bf99.js`（SHA-256 `8cf69aecc1b09a8796ae3608ae5843594b2cce7bf2e3a9682527273f20774520`）字符 `2795859` 的服务解析执行 host 后转 `languageServers.locations`；`2762776` 的 ey_ 将 definition/implementation/typeDefinition 分别映射真实 LSP 请求；`2768135–2769100` 获取对应语言 session、检查能力并 `requestForDocument`。`2793422–2794200` 实际注册 TypeScript provider eyV；`2786600–2791800` eyV 根据平台调用真实 TypeScript LS/tsserver，references 通过 `typescript.tsserverRequest` 返回准确符号位置及 declaration/read/write。暂停、未配置、不支持、超时分别返回真实状态。
- **当前根因**：[file-viewer-extras.ts](/Volumes/D/MiniCode/frontend/src.v2/panels/file-viewer-extras.ts:269) 把全部 TS/JS 文件送 frontend_ts，633–655 直接进入 `queryLocalTsJsNavigation`。该实现 538–557 只从点击位置提取名字，576–591 扫所有含同名字符串的行，594–628 再用 workspace text search；不会使用位置绑定的符号作用域、导入或类型信息。typeDefinition 只找与变量同名的 interface/type/enum/class，因而 user 不会解析到 User；implementation 和 definition 共用 defRe，接口不会解析到实现类。references 会混入注释、字符串、不同作用域的同名标识符，且每行只返回第一个位置。工作区搜索失败也吞错后返回 ok=true。
- **当前可见状态**：[FileViewerPanel.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/FileViewerPanel.tsx:693) 根据静态文件语言显示“TS/JS 就绪”，与语义服务实际是否存在无关；四个菜单动作依然可选，结果会被当作真实代码位置使用。
- **Diff 入口续核（FE-07）**：已完整阅读当前 [DiffPanel.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/DiffPanel.tsx:1398) 2705 行；runDiffLspNavigation 在 1434–1443 同样调用 queryFileViewerLsp，因此 TS/JS 进入同一正则/文本搜索分支。四类动作在 1520–1537 实际挂到行右键菜单；并非只影响独立文件预览。原版 Diff/文件 reader 共用 47609 中语言 surface 和 NE0d consumer。
- **影响**：用户点击“转到类型定义/实现”得到空结果或错误声明；同名变量的引用混杂，别名导入无法回到真正定义。错误结果不是语言服务暂时未安装，而是现有实现根本未发起语义查询。
- **旧结论与测试复核**：Gate103 原 W10FW7-05 要求复用 TS 语言服务或明确提示不支持；Gate103b 第24行以“本地 + searchWorkspaceText，避免后端422”核销。现有 [FileViewerPanel.test.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/FileViewerPanel.test.tsx:1195) 用两行无别名/遮蔽的代码，仅断言 Calls 标签存在且没有后端请求（1211–1213），没有语义结果断言。完整读取该1349行测试，未执行。两个旧审计目录没有同名搜索冒充语义导航的后续纠正登记。
- **验收边界**：接入实际 TS/JS 语言服务，按位置解析定义/类型/实现/引用；导入别名、作用域遮蔽、同一行多次使用和注释字符串排除；服务不可用时真实反馈，不能以同名字符串结果标为成功；保留原版能力/暂停/未配置边界。
- **图片**：属于数据与调用链差异，没有实际结果截图。

## AUDIT261205-FE-009 · P2 · W11UI-23 重开子场景：迟到的导航请求能重开已关闭结果或覆盖新的查询并跳转

- **分类 / 状态**：既有 W11UI-23 的异步导航状态分支未验收；源码确认，未动态复现。与 FE-008 语义查询来源不同，本项即便后端返回正确结果仍发生。
- **触发**：发起较慢的引用/定义查询 A，结果返回前关闭结果面板，或发起查询 B（B先完成）；也可在同一预览 tab 更换文件/owner 后等 A 返回。
- **参考实际 consumer**：现装 26.1123 `47609.716a57a44b.js` 字符 `58752–61150` 的 NE0d 每次查询创建 Symbol 并保存 locationRequest；close/dispose 用 p 清理计时器并置 locationRequest=null、locationList=null。`61800–63650` 每个 await 后检查请求标识，一旦后续请求或关闭使标识失效立即 return；结果应用 h 也再次核验，不会在过时响应中执行 onOpenLocation。
- **当前根因**：[FileViewerPanel.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/FileViewerPanel.tsx:634) 的 runLspNavigation 设置 loading 后直接 await queryFileViewerLsp，没有传该 helper 已支持的 AbortSignal，也没有 request id/fileKey/active 校验。652–673 无条件写回结果，唯一目标时立即 setJumpLine 或 openWorkspaceSourceFile。1036 的关闭只 setLspPanel(null)，330–338 的换文件重置也只清 state，均不使在途请求失效。
- **Diff 同根因续核（FE-07）**：[DiffPanel.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/DiffPanel.tsx:1398) 先 await readFileWorkspacePreview 再 await queryFileViewerLsp，两次等待均无失效检查或 signal；1454–1460 单目标直接打开文件或写回列表。1510 关闭只清 lspPanel；1301–1308 的 filePath/rawPatch 重置没有作废请求。完整读取的 DiffPanel.test.tsx 中，1883–1936 的 LSP 用例只有同文件立即响应及 Calls 标签/绑定头断言，未验证关闭、替换查询或文件切换时序。此处补充同一问题受影响范围，不另计重复 issue。
- **影响**：关闭后列表重新出现；A晚到覆盖B结果；在旧请求只有一个定义时，即使用户已关闭面板或换了阅读目标，仍能发生跳行或打开旧文件。该动作不符合用户最近一次导航意图，也会让错误/就绪状态倒退。
- **去重**：两个旧审计目录未找到 FileViewer LSP 的请求竞争/关闭失效登记。旧 W10FW7-05/06 是绑定头、点击列、TS422、筛选和Diff入口。已有测试的 preview/raw-media 分支验证了取消与版本隔离，但 LSP 测试只用立即 resolve mock，未覆盖本分支；不能借其他文件读取链已防竞态推断这里也安全。
- **验收边界**：关闭、新请求、换文件/owner及生命周期退场均使旧查询不可消费；晚到成功或错误不得复活面板、覆盖新结果或触发跳转；正确查询仍按原版单结果自动定位。至少验证 A慢/B快、查询后关闭、原tab换文件三种顺序。
- **图片**：属于时序行为，当前仅有两端源码证据，未附静态图片替代时序验证。

## AUDIT261205-FE-010 · P2 · W11UI-23 重开子场景：跨文件导航没有代码预览，并把外部定义/写入/调用错误归为读取

- **分类 / 状态**：既有 `AUDIT261204-W11UI-23` 引用结果消费者未闭环；源码确认，未动态复现。与 FE-008 的 TS/JS 非语义查询分开：本项即使非 TS/JS 语言服务器返回正确跨文件位置仍存在。
- **触发**：在 Python/Rust/Go 等使用 backend_lsp 的文件中查找符号引用，结果含另一个文件中的声明、赋值或调用；例如外部文件行 `compute_total(items)`。结果列表显示两次 `other.py:12`，分类固定为 Read；切到 Calls、Write 或 Definition 时对应外部结果被隐藏。
- **原版实际调用链**：现装 Codex Desktop 26.1123 `webview.asar:webview/assets/async/47609.716a57a44b.js`（SHA-256 `55574a7124d07603d05bd49bc23a5bd3f1dc78d857a44203fbe1134c01f34476`）字符 `18000–20700` 将可见的跨文件位置交给 J；J 在 `12700–14300` 按 hostId/path 分组调用 `appServices.workspaceFiles.read({hostId,path,representation:"text",maxBytes:...})`，结合取消信号并发四个文件，按实际 range 生成文本/高亮。`14500–16000` 的行消费者展示真实代码及文件位置，读失败显示 Preview unavailable。引用类型来自位置的 referenceType；`18000–19000,23400–25200,29800–30400` 仅在 references 查询且实际存在多类时提供对应类别，未知类别不被伪造为 read。原版不是根据路径或任意文本正则猜测语义分类。
- **当前根因**：[file-viewer-extras.ts](/Volumes/D/MiniCode/frontend/src.v2/panels/file-viewer-extras.ts:453) 的 normalizeLspLocations 只在结果路径等于当前文件时从 currentLines 提取片段；484–486 对跨文件结果直接拼 `${relativePath}:${line}`，从未加载目标文件。494 的 kind 又把这个路径字符串交给 classifyReferenceKind，普通路径最后落到 439 的 read。它也没有保留返回记录中的 referenceType。[FileViewerLspReferences.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/FileViewerLspReferences.tsx:49) 用该 kind 统计并过滤，再在 148–149 同时显示 path:line 与假 snippet。
- **实际入口**：queryFileViewerLsp 的 backend_lsp 成功分支 716–726 调用上述 normalizer；FileViewerPanel 和 DiffPanel 共用查询及结果组件。现有 FileViewerPanel.test.tsx 的分类断言只传入人工代码字符串，DiffPanel.test.tsx 的实际导航用例只返回当前文件，均未覆盖外部位置。测试只读未运行。
- **影响**：用户不能在引用列表判断外部代码上下文；外部声明、写入和调用被当成读取，分类计数与结果筛选误导审查。没有元数据的语言服务应保留未知边界，不能把未获得的分类假定为读取。
- **去重**：两个历史审计根目录全体 Markdown 检索 referenceType/classifyReferenceKind、跨文件引用分类及预览消费者，无对应登记。报告69 W11UI-23 和 Gate103 W10FW7-06 只规定入口及五类标签；Gate103b 验收没有读取跨文件片段。归原项补充验收，不新增“LSP 功能缺失”总项。
- **验收边界**：对实际可见结果按正确 host/path 获取片段并高亮准确 range，失败与取消状态真实；采用语言服务实际分类，没有分类信息时不伪造；覆盖跨文件声明/写入/调用、同一行多个位置、读取失败与切换查询，两个入口结果一致。
- **图片**：行为来自实际两端 consumer；本批没有动态截图，不以静态说明图替代证据。

## AUDIT261205-FE-011 · P2 · W6FE1-11 重开子场景：独立工作区审查刷新后丢失未变化文件的已查看状态

- **分类 / 状态**：既有 `AUDIT261204-W6FE1-11` 已查看持久化修复的调用方作用域缺口；关联旧 `FE-DIFF-VIEWED-AND-WHITESPACE-TOGGLE` 双入口验收。源码确认，未动态复现；不重复登记“没有持久化”。
- **触发**：在项目草稿或独立 Files 工作区打开 Changes，选“此分支”，将一个文件标为已查看；文件内容与比较分支均未变化时点击刷新，或收到 fileTreeVersion 更新。
- **原版实际 consumer**：现装 Codex Desktop26.1123 `webview.asar:webview/assets/async/659530.d01ef2d93d.js`（SHA-256 `78ca2707ebec8d5ee73a5a0e7bb6b8fa2edee49dad8bbf59533715861df56bc7`）字符 `113423` 定义持久化 tS atom；`114100–117000` 的真实文件组件构造 `review-viewed-file-v1:JSON.stringify([hostConfig.id,path])`。`117000–117300` 以 `diffRevision ?? summary.revision` 与已保存 revision 相等判断 viewed；`120300–122500` 的实际 checkbox 仅在 branch 分支开放，checked=eM、onCheckedChange 写入该 revision/null。刷新请求或新快照 generation 不是 viewed 的身份，文件 revision 未变化时仍保留。
- **当前根因**：[DiffPanel.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/DiffPanel.tsx:855) 独立入口 comparisonKey 同时含 route、selection、refresh、fileTreeVersion、hideWhitespace；900 把整个 comparisonKey 作为 useReviewViewed 的 scopeKey。1035 左右刷新按钮 setRefresh(value+1) 后进入从未存在的新 scope，因此已有 viewed map 不再被读。相邻 854 的 comparisonScopeKey 已排除 refresh/version，但未用于 viewed。
- **实际存储消费者**：[review-viewed-state.ts](/Volumes/D/MiniCode/frontend/src.v2/chat/diff/review-viewed-state.ts:134) 只读取 scopes.get(scopeKey)，即使文件内容签名完全相同也无法跨两个刷新 scope 找回状态。原持久化、内容签名和 LRU 实现本身存在，问题来自入口身份；会话入口575使用相对稳定scopeKey，故必须覆盖独立入口才能发现。
- **影响**：长时间分支审查只要手动刷新就显示已查看0项，已折叠文件却仍可保持折叠，阅读进度和展开状态不一致；新刷新scope还消耗20项存储配额。用户无法可靠延续同一份比较的审阅。
- **去重 / 旧验收**：报告35 W6FE1-11与Gate139修复了localStorage/LRU/未知路径，账本已标完成；历史FE-DIFF-VIEWED-AND-WHITESPACE-TOGGLE明确覆盖会话/独立双入口。两个历史根Markdown没有refresh/version纳入viewed作用域的后续记录。本项是旧验收范围新发现子场景。
- **验收边界**：同一host/文件/实际比较内容刷新或收到无关目录事件仍保留viewed；内容revision真正变化时失效；独立工作区与会话入口均核验。不要以请求递增值代替内容版本。
- **图片**：未动态复现，仅保留实际源码证据。

## AUDIT261205-FE-012 · P2 · review 深链消费者把左/右栏当作暂存过滤，PR 身份与目标行未到达实际差异

- **分类 / 状态**：既有 `AUDIT261204-W10SF2-04` / `AUDIT261204-W10SELF-10` review深链验收续证；源码确认，未动态复现。不是重复报告“没有事件监听器”，而是已添加监听器仍消费错误语义。
- **触发**：打开带 PR URL、path、正整数line、side=left/right 的 `minicode://review?...` 链接；例如PR指定文件左侧42行，当前本地工作区还有自己的已暂存/未暂存修改。
- **原版真实入口**：现装Codex Desktop26.1123 `400187.2ef54b8a93.js`（SHA-256 `90bd1238254ebca0fc275a885175682f0015d2fbc624953d68968f604b2fbd55`）字符 `5850950–5851800` 的Markdown链接consumer用yJ85识别review链接；`5846300–5848380` 点击L组件调用G0GT.openReviewLink。`7957400–7960300`：yJ85要求有效PR/path/line，side默认right；G0GT解析正确host/account/PR，读取PR review snapshot并以mergeBaseRevision/headRevision构造比较身份，把完整location交给JuDr。异步阶段检查请求身份，失败显示错误。
- **原版真实定位**：`webview.asar:webview/assets/async/485661.55e77508c6.js`（SHA-256 `65052d796f8a381b0812da2b9bf949c015e71f34d362d4082a64cf60336ebd0d`）字符 `1171–2810` 的完整JuDr模块按PR/account/比较版本/文件组成DOM身份；left映射deletions、right映射additions，左侧重命名匹配oldPath。等待目标文件和行挂载后将对应滚动容器居中并高亮目标行，必要时每50ms重试至200次。它不把左右栏转换为staged/unstaged。
- **当前真实链与根因**：跨域desktop/deep-link.js710–735可保留pullRequest/path/line/side；[useDesktopEvents.ts](/Volumes/D/MiniCode/frontend/src.v2/hooks/useDesktopEvents.ts:945) 的review分支仅用PR URL打开PullRequestsModal，然后953–965另发全局review意图，按当前会话/工作区调用openGitReview，并把left写成section=staged。唯一生产事件consumer [DiffPanel.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/DiffPanel.tsx:600) 再把side映射为staged/unstaged，完全不使用intent.pullRequest。615–620只在一个rAF里查`data-diff-side`/`data-line`，实际Unified/Split行在1568与1875附近使用`data-diff-line-side`/`data-diff-line-number`，因此没有对应行可滚动；查询也未限定文件section，且未等待异步比较/虚拟行挂载。
- **影响**：PR面板和本地Changes会被分别打开，但目标PR比较中的左右侧行没有被选中；left可能把用户带到无关的本地已暂存比较。即使本地比较恰有同名文件，目标行也不能由该选择器定位。无side时当前hook直接打开普通编辑器，亦未沿用原版默认right的PR定位语义；本项确认主场景为显式side，避免混淆缺省协议支持范围。
- **旧测试边界**：[useDesktopEvents.test.tsx](/Volumes/D/MiniCode/frontend/src.v2/hooks/useDesktopEvents.test.tsx:880) 的W10SF2-04用例没有PR URL、未挂载DiffPanel，只断言gitReviewRequest.section=staged及pending intent，反而把left→staged作为期望，未检查实际目标文件/行/比较。该测试本轮只读880–916，不声称全文件已审，也未运行。
- **去重**：Gate69 W10SF2-04原项要求保留side左右栏定位，之后已有生产listener，但两个历史根Markdown没有针对side→暂存语义、PR比较身份与无效行选择器的续证；统一归该旧功能的未闭合验收，不增加深链功能总项。
- **验收边界**：PR链接完整保留host/account/PR/base/head与path/side/line；目标正确比较加载后定位真实左右栏且高亮；取消或更新请求使旧跳转失效；同时覆盖重命名左侧、延迟加载和虚拟滚动行。
- **证据边界 / 图片**：跨域desktop文件仅只读710–740；hooks文件仅已记录局部范围。无真实动态截图，不以概念图作定位证据。


## AUDIT261205-FE-013 · P2 · W8FE1-21 重开子场景：“全部文件”只读取根目录，未变更的嵌套文件无法浏览

- **分类 / 状态**：既有 `AUDIT261204-W8FE1-21` 文件树范围的消费者未闭环；源码确认，未动态复现。补充原项验收，不再登记“缺少 All files 按钮”。
- **触发**：工作区有根层 README.md 和未变更的 src/lib/helper.ts；在会话或独立 Changes 侧树选择“全部文件”，尝试浏览 helper.ts。若 src 下有变更文件，其变更路径能出现，但未变更兄弟文件仍缺失。
- **原版实际 consumer 与旧描述校正**：现装 Codex Desktop 26.1123 `webview.asar:webview/assets/async/47028.27d8ef67fd.js`（SHA-256 `80af01d46c2f74895b8365647d26b9220820d2a092bdd80187bcb14db9f15605`）字符 `56300–65100` 的 WorkspaceFileTreeContent → VPAs 真实传入 renderTree，q 消费比较结果并将同一个 treeProps 交给 yQ1y；`31363–41150` 的 VPAs 按 expandedPaths 调 query.fetch(ieee.p)，onStateChange 更新展开状态，paths 来自目录读取结果。`400187.2ef54b8a93.js`（SHA-256 `90bd1238254ebca0fc275a885175682f0015d2fbc624953d68968f604b2fbd55`）字符 `5270290–5271850` 的 ieee 同时读取根目录和每个展开目录，把目录保留为带尾斜线的路径；`8124618–8125050` 的 NS0d.h 调真实 appServices.workspaceFiles.listDirectory。yQ1y 在 `386666.c0c74121ce.js`（SHA-256 `90351494d47945f2874b89d53e437ba4f7771226b6d907878e426d173b5ff57a`）字符 `28900–36500` 以 Changed files / All files 两个树分区呈现。原报告51仅凭 i18n 称为两模式顶部切换不精确；独立 ReviewFileTree 在 `38200–40500` 明确 showAllFiles=false，不据此要求该原版入口新增 All files。
- **当前真实调用链**：[ChangesFileNavigation.tsx](/Volumes/D/MiniCode/frontend/src.v2/chat/diff/ChangesFileNavigation.tsx:231) 仅在 all 模式调用一次 listWorkspaceTree(workspaceRoot, ".")；没有对展开目录追加读取。其 [flattenWorkspaceTreeFiles](/Volumes/D/MiniCode/frontend/src.v2/chat/diff/ChangesFileNavigation.tsx:185) 遇 is_dir 且 children=[] 直接跳过。[protocol/workspace.ts](/Volumes/D/MiniCode/frontend/src.v2/protocol/workspace.ts:348) 把真实 entries 中所有目录初始化为 children=[]，不会递归加载。[workspace/api.py](/Volumes/D/MiniCode/backend/workspace/api.py:348) 路由 /tree 到 service.list_tree；[service.py](/Volumes/D/MiniCode/backend/workspace/service.py:67) 的 os.scandir 只输出当前层；[executor_editor.py](/Volumes/D/MiniCode/backend/workspace/executor_editor.py:285) 同样只输出直接子项并把下一级信息用于 has_children，不返回嵌套 children。后端是正确的按层目录协议，缺口在前端把它当成完整递归树。
- **入口及影响**：[DiffPanel.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/DiffPanel.tsx:801) 会话入口与1146独立入口均传 workspaceRoot，实际启用这一 all 分支。最终列表只有根层普通文件加上已有变更路径，目录中未变更文件不可达；用户无法在所谓“全部文件”中查看相关上下文。相同root读取成功后233还直接复用缓存，刷新/文件树变化不使该缓存失效；本项主要确认嵌套不可达，不将缓存线索冒充动态已复现。
- **去重 / 旧验收**：报告51 W8FE1-21 与 Gate150/150b 已把按钮入口作为完成项，12月4日总账1055标[x]；两个历史审计根 Markdown 中未找到针对 listWorkspaceTree/flattenWorkspaceTreeFiles 的根层与嵌套目录缺口续证。已完整读过 ChangesFileNavigation.test.tsx236行，现有测试均未传 workspaceRoot，也未驱动真实 all 模式和层级目录协议；本轮只读未运行。
- **验收边界**：复用真实目录协议，保留目录节点并在展开时按目录读取；未变更的深层文件能浏览/打开，已变更路径仍与比较范围一致；加载、权限错误、取消和目录更新状态真实。原版 Changed/All 分区与独立review仅Changed的入口边界需按实际consumer复核，不能继续由翻译键猜界面。
- **图片 / 动态边界**：当前为两端源码链证据，没有动态运行或配对截图；后端文件只读局部，不冒领其他域完整覆盖。


## AUDIT261205-FE-014 · P2 · W10APP-14 重开子场景：PDF 缩略图静默止于第 120 页

- **分类 / 状态**：既有 `AUDIT261204-W10APP-14` 普通 PDF 阅读缩略图的长文档验收未闭合；源码确认，未动态复现。不是另报“没有缩略图”，也不代表第121页后的正文无法阅读。
- **触发**：打开超过120页的PDF，显示页面缩略图，尝试通过该栏找到第121页或后续章节。页码输入和正文滚动仍可使用，但侧栏没有对应页面、当前页标识或继续加载入口。
- **原版真实调用链**：现装Codex Desktop26.1123 `webview.asar:webview/assets/async/135668.79e71c4713.js`（SHA-256 `9a2672e7df657a01a988f707a34ea05590ed7cab4e8aec17e72f4c679ab06e08`）字符 `65300–68800` 的实际PDF加载器验证d.numPages为正安全整数，原样设置numPages；`85800–88900` 的PdfPreviewPanel把totalPages:nV传给Z.w、renderThumbnail创建真正PDF页缩略图eQ。`89400–96100` 的oaDD消费者在打开后用Array.from({length:H})生成全部页面按钮和缩略图，并滚动当前页进可见范围，无120页边界。主页面也按真实nV渲染，不依赖任何自定义小文档限制。
- **当前根因**：[PdfAttachmentPreview.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/PdfAttachmentPreview.tsx:18) 定义MAX_THUMBNAIL_PAGES=120；[331行](/Volumes/D/MiniCode/frontend/src.v2/panels/PdfAttachmentPreview.tsx:331) 把Array.from长度固定截为Math.min(pageCount,120)，后续页从未创建PdfThumbnailItem。侧栏没有分页/窗口移动/更多按钮或截断说明，因此无论滚动多久都到不了第121页缩略图。
- **旧验收 / 去重**：报告61 W10APP-14规定可折叠多页缩略图，Gate170第146行称PDF缩略图真实可用，随后Gate174合流核销。当前[PdfAttachmentPreview.test.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/PdfAttachmentPreview.test.tsx:232)只测试5页夹具的开关与第5页跳转，不覆盖长文档。两个旧审计根Markdown检索MAX_THUMBNAIL、120页/第121页及缩略图截断未找到续证。完整测试已读，未运行。
- **验收边界**：超过120页时所有实际页面均能由缩略图导航到达，当前页能在侧栏定位，加载和滚动性能采用与真实参考相容的按需渲染机制。不要仅删除上限后一次并发渲染全部页面冒充性能已验收。
- **范围 / 图片**：本项确认普通PdfAttachmentPreview。DiffPdfPreview的60个数字按钮是另一入口，未把它与原版普通PDF缩略图消费者混算为已对照。没有动态截图，不宣称视觉或端到端验收完成。

## AUDIT261205-FE-015 · P2 · FE8-05 重开子场景：历史搜索仅前 8 条可点击，查找导航和计数仍只包含已加载正文

- **分类 / 状态**：既有 `AUDIT261204-FE8-05` 历史搜索真实消费者未完整闭合。源码确认，未动态复现；不是重复报告“没有 HTTP 端点”，也不要求原版自身未做的无限续页。
- **触发**：一个关键词在尚未加载的历史中命中至少9处，当前已加载正文没有该词。服务已返回这些结果，界面显示历史命中总数，却只有前8项按钮；主查找栏仍显示0结果、上下项按钮禁用，Enter无法访问这些历史命中。可以手工加载更早历史或点击前面命中改变加载范围，但这不是按当前搜索结果直接导航。
- **原版实际调用链**：现装Codex26.1123 `webview.asar:webview/assets/async/898327.ac6199d03c.js`（SHA-256 `f735e8661fd205bd44f9c021c61eeb91b6d9357ea7887771132baff819487127`）字符260300–265200的conversation persisted-search实际请求 `thread/searchOccurrences`，把返回data全部映射为带turnKey/unitId/matchIndex/turnCursor的matches并保留ordinal；按命中水合对应turn/item。`778273.0dc9993349.js`（SHA-256 `fd4b8703a447d25878d447dec7f7abcc53788b941ba6ddd31fdb9fc6f14bf67e`）字符3200–7900的iaTG把持久历史matches与已加载matches按id合并，ensureVisible使用具体matchId；随后UuVq注册conversationSource。`400187.2ef54b8a93.js`（SHA-256 `90bd1238254ebca0fc275a885175682f0015d2fbc624953d68968f604b2fbd55`）字符4971580–4982000的TwSq以result.matches.length循环上下项并调用source.ensureVisible。真实FindBar `544865.8e895b9f1d.js`（SHA-256 `1380728628c6dc8a833d4f0864eddfefb896144c1c818231f13d0a8ecae0d111`）字符15300–18100把Enter/上下按钮接到TwSq.iz/Xl/LD，计数同样读取统一result.totalMatches。
- **当前根因**：[ChatSearch.tsx](/Volumes/D/MiniCode/frontend/src.v2/chat/ChatSearch.tsx:873)确实调用生产HTTP搜索并保存未加载命中，但[1122行](/Volumes/D/MiniCode/frontend/src.v2/chat/ChatSearch.tsx:1122)固定 `historyMatches.slice(0,8)`，没有同结果列表的后续入口。919–942的effectiveMatchCount和findNext始终只用DOM matchCount/currentIndex；1076/1086按这个0值禁用导航。历史命中数量仅在另一个标题显示，不进入查找导航。
- **定位子边界**：1128–1132只传messageId/turnId/itemId给[revealConversationMessage.ts](/Volumes/D/MiniCode/frontend/src.v2/chat/revealConversationMessage.ts:57)，没有matchIndex、匹配范围或查询定位；同一item中的不同历史命中会传相同locator。完整reveal实现仅沿现有历史cursor加载到该消息，不会选中指定第几次出现。此处是同一搜索结果导航链的证据，未额外重复计功能项。
- **去重与旧验收**：旧12/04总账FE8-05已[x]，Gate149c核验了真实HTTP与limit<=200，现有[ChatSearch.history.test.tsx](/Volumes/D/MiniCode/frontend/src.v2/chat/ChatSearch.history.test.tsx:791)及838后的用例均只返回单个历史命中，断言可点击和message locator；没有验证9个历史命中或统一上下项导航。该982行测试已全文读取（一次输出截断处补读），未运行。
- **纠正边界**：原版当前consumer本身仅请求limit250，把nextCursor作为isCapped，不续游标；也没有消费snippetMatchRange作列表高亮。因此不把本地未续cursor、纯文本snippet单独登记为1:1差异。此项与主审负责的后端UTF-16/raw Markdown/cursor契约差异分开。
- **验收**：全部已返回且未超过实际上限的历史命中进入同一可导航结果集合；第9处等后续结果可直接定位，计数/上下项/Enter一致；同一item内不同命中能区分，异步水合完成后保持目标，不因重复DOM重算回到第一处。当前无截图或动态验收声明。

## AUDIT261205-FE-016 · P2 · WORKER-01/W8DT1-06 续证：桌面跨 Host 搜索 Worker 仍未进入真实搜索界面

- **分类 / 状态**：既有 `AUDIT261204-WORKER-01` / `AUDIT261204-W8DT1-06` 的前端消费者缺口；源码确认，未动态复现。常驻Worker、FTS5、IPC和preload已经存在，不能将缺口描述为桌面后端未实现。
- **触发**：同一桌面应用已有本地与远程Host会话，当前窗口位于Host A，用户在全局Spotlight或命令面板Chats中搜索仅Host B会话正文包含的关键词。生产请求仅发到A的API，未请求B或本地跨Host索引，因此B不能由该搜索找到。
- **原版真实入口**：现装26.1123 `webview.asar:webview/assets/async/864349.a9233faed1.js`（SHA-256 `bd4fc0342cf0c4f186c1738e0926f584b9832d318830929beb4be8e498d0d1b4`）字符95100–99300在chats且非选择器嵌入模式实际渲染qIcE.ql。`864.9f23e808f6.js`（SHA-256 `be4d9684d547acc03df2dde2aff42d5ef598c72cf88f68dc46431a2d96b46d3d`）字符43200–52500的tt收集local及所有有连接client的Host，tl调用appServices.chatSearch.open(input,metadata)，ta调用search/read订阅增量snapshot；ql消费全部结果。58988–59600的真实选择函数将命中hostId传给对应线程导航，未丢失结果所属Host。
- **原版桌面服务与合并**：`app.asar:.vite/build/early-bootstrap-916-a10132c76362bf99.js`（SHA-256 `8cf69aecc1b09a8796ae3608ae5843594b2cce7bf2e3a9682527273f20774520`）3672594–3679000的chatSearch服务创建常驻Worker，目标请求携带hosts/hostGeneration，经Search与Command驱动流。`app.asar:.vite/build/chat-search-worker.js`（SHA-256 `35237a7c07a3298b2a9aa0529fe2d3708e144c19a7f3175d981452e2920f1804`）805900–815500的Ll按hostId/threadId组合键聚合，Lm为每个可用Host生成cache/host/exact lane并合并结果；824969–825500的#S调用sources.searchHost。这里只比较可用local/远程Host，不把云端ChatGPT/Dot专属lane列为MiniCode要求，也不声称断连Host仍能在线全文搜索。
- **本地实际链**：[SpotlightPage.tsx](/Volumes/D/MiniCode/frontend/src.v2/overlays/SpotlightPage.tsx:108)和[CommandPalette.tsx](/Volumes/D/MiniCode/frontend/src.v2/overlays/CommandPalette.tsx:343)均调用useConversationSearch；[useConversationSearch.ts](/Volumes/D/MiniCode/frontend/src.v2/hooks/useConversationSearch.ts:16)仅当前session/isConnected，[conversation-search.ts](/Volumes/D/MiniCode/frontend/src.v2/protocol/conversation-search.ts:26)只GET当前apiBase的/api/conversations/search，结果类型没有hostId。元数据fallback仅当前store.conversations；[threadCatalogSync.ts](/Volumes/D/MiniCode/frontend/src.v2/desktop/threadCatalogSync.ts:100)冷启动明确丢弃其他Host条目，所以不能补足跨Host结果。
- **已有能力未消费**：跨域只读[preload.js](/Volumes/D/MiniCode/desktop/preload.js:467)确实暴露chatSearch.query/onChunk；[ipc-handlers.js](/Volumes/D/MiniCode/desktop/ipc-handlers.js:1269)保留hostIds、offset、streamChunks和searchId并送常驻Worker。前端生产检索chatSearch只命中runtime1405的接口声明（没有onChunk/offset返回类型）和Spotlight的局部变量/翻译键，结合两真实调用方全文证据，确认没有接入这个跨Host通道。不是仅凭0命中就推断产品行为。
- **去重 / 原验收边界**：报告50 W8DT1-06原文已明确“前端0调用”且要求接命令面板/侧栏；Gate100b W10DW6-05只核到Worker→IPC→preload(onChunk)，随后WORKER-01/W8DT1-06总账已[x]。此项是原遗漏消费者续证，不新增跨Host搜索功能总项。desktop的DESK009删除后目录条目残留是不同写入链问题，不混入本条。
- **验收**：桌面全局搜索使用真实多Host搜索服务，合并结果保留Host身份和去重，选择结果打开正确Host；取消、增量结果、失败及分页沿同一真实消费者到达界面。本轮无测试执行或真实截图；CommandPalette已有当前REST分页和错误展示，不能说其完全没有搜索。

## AUDIT261205-FE-017 · P2 · W8FE1-04 子场景：Spotlight 聊天结果截为 30 条，分页和失败状态未到达界面

- **分类 / 状态**：既有 `AUDIT261204-W8FE1-04` 的独立Spotlight/overlay搜索状态未验收子项；源码确认，未动态复现。与FE016跨Host数据源无关，即单Host在线也可触发。
- **触发与本地根因**：当前后端返回超过30个聊天正文命中时，[SpotlightPage.tsx](/Volumes/D/MiniCode/frontend/src.v2/overlays/SpotlightPage.tsx:346)固定截为all=5/chats=30；670–714的结果容器既没有loadMore按钮，也没有滚动读取。hook已提供cursor、hasMore/loadMore/retry/error，Spotlight仅消费results/loading。第31条起包括第一页已返回的20条被静默丢弃，后续页完全不会请求。若正文查询失败或断连，hook返回真实error，681仅渲染textError；无匹配元数据时682–688直接显示“未找到匹配结果”，没有错误或重试入口。
- **原版实际消费者**：FE016已列的 `864349.a9233faed1.js` chats入口进入 `864.9f23e808f6.js` 的ql；字符47000–50500按snapshot.rows呈现并在hasMore时挂eE.X，其onSelect调用q.loadMore()，对应ta的remote.loadMore(effectiveLimit)。同一组件用hostError/cloudError/isError决定错误行，onRetry调用refetch或q.retry，只有既无pending/错误又无结果才显示空态。worker805900–815500在more命令增加effectiveLimit、继续各lane cursor；这与单会话Find的250上限是不同consumer，不能混用参考。
- **已有实现边界**：[useConversationSearch.test.tsx](/Volumes/D/MiniCode/frontend/src.v2/hooks/useConversationSearch.test.tsx:44)已有真实cursor续读、错误与retry单元设计，142行已全读未执行。另一个[CommandPalette.tsx](/Volumes/D/MiniCode/frontend/src.v2/overlays/CommandPalette.tsx:1372)已在滚动时调用loadMore，1436展示error；这部分不在本项“丢分页/错误”范围。需要复用并检验独立Spotlight，不能以命令面板通过替代它。
- **去重 / 旧验收**：W8FE1-04经398974bd/Gate103b核销，当前CommandPalette.test.tsx804–889的关联用例主要验证Tab/F6、技能、浏览器和Spotlight标签/网关，未测Spotlight正文结果分页与失败；本轮该测试仅读790–920，不冒领全文。旧两个审计根未见针对Spotlight的30条截断及chatSearch.error丢弃续证。
- **验收**：Chats可访问全部有效页、已返回条目不静默截断，加载下一页保留已显示结果与选择；查询失败明确展示错误和可用重试；加载、空态和失败互斥且准确。all快速摘要可有限条目，但需有明确完整结果路径。无动态/视觉通过声明。

## AUDIT261205-FE-018 · P2 · W11SET-02 重开子场景：远程 PR 评论的编辑、删除与回复仅修改页面内存

- **分类 / 状态**：既有 `AUDIT261204-W11SET-02` 远程评论协作的实际消费者未闭环；源码确认，未动态复现，不重复登记整个 PR 工作流缺失。
- **触发**：打开真实 GitHub PR 详情中已加载的远程评论，编辑并保存、确认删除，或输入回复并提交。页面立即显示新状态，但远端评论没有改变；重新获取该 PR 详情或关闭再打开后，编辑/删除恢复原状，回复消失。
- **当前真实调用链**：[App.tsx](/Volumes/D/MiniCode/frontend/src.v2/App.tsx:299) 挂载 CodeReviewPage；[CodeReviewPage.tsx](/Volumes/D/MiniCode/frontend/src.v2/overlays/CodeReviewPage.tsx:230) 请求详情并在240–244读取 `res.comments`。同文件[474行](/Volumes/D/MiniCode/frontend/src.v2/overlays/CodeReviewPage.tsx:474)删除只过滤 `setComments`；[889行](/Volumes/D/MiniCode/frontend/src.v2/overlays/CodeReviewPage.tsx:889)编辑保存仅替换本地 body；[943–955行](/Volumes/D/MiniCode/frontend/src.v2/overlays/CodeReviewPage.tsx:943)回复仅追加 `source:"local"` 对象。组件全文没有把这三种动作提交到远端的后续 effect 或持久化消费者，UI也没有按远程评论禁用这些入口。这里不是把本地私密草稿当成远程评论。
- **已有实现未复用**：[workspace-prs.ts](/Volumes/D/MiniCode/frontend/src.v2/protocol/workspace-prs.ts:258) 的 `postWorkspacePullRequestComment` 已支持 `inReplyTo`；跨域只读 [api.py](/Volumes/D/MiniCode/backend/workspace/api.py:1119) 转交 `inReplyTo/in_reply_to`，再到 [github_service.py](/Volumes/D/MiniCode/backend/services/github_service.py:885) 的真实 `pulls/{number}/comments/{id}/replies` 调用。页面回复按钮没有调用它。普通新评论和 Resolve 分别确有生产请求（CodeReviewPage427、460），不能概括成所有远程评论动作均未实现。
- **原版实际 consumer**：现装 Codex26.1123 `webview.asar:webview/assets/async/212937.5d1328b80c.js`（SHA-256 `13c26eb2f5c2b375d87f0ef54beab5a0523ca2682bb52f4a6944b0e22880b722`）字符345400–349250的 `rK` 将编辑传给 `sH.wW.mutateAsync({account,pullRequest,action:"update",nodeId,commentType,body})`，回复传 `sH.nF` 并带 `replyToReviewThreadId`；提交失败撤回 pending reply并保留错误。366000–368200的删除 handler调用同一真实 mutation，失败显示 `Could not delete this comment`。实际模块 `N6Z5` 在 `461191.1e6504965c.js`（SHA-256 `a9866ca6ce0aaca91e857c234af02a2ac2548671303bcb2bfe7dac18cbb0827b`）字符40400–47000，分别发 `gh-pr-comment`/`gh-pr-comment-update`，或按 GitLab provider调用带 account和pullRequest的 `reply-comment/update-comment/delete-comment`；不是只根据翻译键推断期望。
- **去重 / 旧门禁**：报告68:94/103原验收明确要求远程发表、回复、编辑、删除；Gate109b曾保留待后端，Gate123:6/15–16却在字段/端点核验后将 W8FE1-01和W11SET-02标为端到端全闭合。`CodeReview.chain.test.tsx`274行已全文读，193–200只检查本地 pending评论，未验证这三种远程 mutation及重新读取。两个历史审计目录没有找到该实际消费者缺口的独立续证，因此按旧项部分重开。
- **验收边界**：对已有远程评论走正确 provider/PR/comment身份的真实编辑、删除与回复；成功后重新加载仍一致；失败保留草稿和原评论、显示错误，可重试；本地 pending评论保持其单独语义。未运行远程写操作，无相同状态真实参考图，不附示意图冒充视觉验收。

## AUDIT261205-FE-019 · P1 · GitLab MR 详情只生成本地壳，操作却发送到当前工作区的 GitHub 同编号 PR

- **分类 / 状态**：既有 `AUDIT261204-W8FE1-01` / `AUDIT261204-W11SET-02` 的 provider和目标身份消费者未闭合；源码确认，并由实际函数/handler片段配内存HTTP捕获复现，未向任何远端提交操作。属于旧 GitLab/PR工作流验收重开范围。
- **风险触发**：当前工作区属于可写的 GitHub仓库A，同时在代码审查页粘贴有效GitLab仓库B的MR链接（例如 `https://gitlab.example.com/group/project/-/merge_requests/17`）。页面显示B的MR17，用户点击评论、关闭、提交审查或确认合并。请求只携带当前工作区与数字17并固定发往GitHub端点；若A存在相同编号、登录权限及服务条件允许，实际作用于A的PR17。A无同编号PR时会报错，不能据此宣称所有触发都会误操作成功。
- **当前入口与根因**：[code-review-navigation.ts](/Volumes/D/MiniCode/frontend/src.v2/lib/code-review-navigation.ts:64)正确解析provider/host/owner/repo/number；[CodeReviewPage.tsx](/Volumes/D/MiniCode/frontend/src.v2/overlays/CodeReviewPage.tsx:349)提交URL后保存这些信息，但[201–219行](/Volumes/D/MiniCode/frontend/src.v2/overlays/CodeReviewPage.tsx:201)对GitLab不取真实详情，只创建 `state:"OPEN"/baseRefName:"main"/files:[]/checks:[]` 的synthetic对象。563起的检出/Review/Merge及1061起的状态/标签/审阅人操作没有GitLab消费者切换；都调用只接收workingDirectory与number的GitHub协议。`route`里完整身份没有到达实际请求。
- **错误目标的实际消费者**：[workspace-prs.ts](/Volumes/D/MiniCode/frontend/src.v2/protocol/workspace-prs.ts:116)固定 `/api/workspace/github/prs`，既不发送provider也不发送host/owner/repo。[api.py](/Volumes/D/MiniCode/backend/workspace/api.py:992)的review、1017的state、1108的comments等将本地工作区root和number交给GitHub服务；[github_service.py](/Volumes/D/MiniCode/backend/services/github_service.py:393) `_run_gh`以cwd=root执行，647–670的merge、763–783的state均只有PR数字、没有B身份。后端已有独立GitLab读/检出/评论/合并/状态端点（api1157起），本前端路径没有复用。
- **合并门禁未阻止该情形**：[code-review-navigation.ts](/Volumes/D/MiniCode/frontend/src.v2/lib/code-review-navigation.ts:169)仅在明确CLOSED/MERGED/draft/CONFLICTING/UNKNOWN等值时阻止；synthetic对象的未知字段是undefined、空checks，故返回allowed=true。[PullRequestWorkflowWidgets.tsx](/Volumes/D/MiniCode/frontend/src.v2/overlays/PullRequestWorkflowWidgets.tsx:386)允许确认并调用onMerge；CodeReviewPage1195仍用当前workingDirectory与detail.number。是否最终合并成功取决于错误目标A的真实权限/保护，不将源码可达性冒充真实远程合并复现。
- **原版真实消费者**：现装26.1123 `212937.5d1328b80c.js`（SHA同FE018）字符413500–419400的review表单持有 `{account,pullRequest}`，打开时比较账号身份及PR身份，提交继续保留目标。`461191.1e6504965c.js`（SHA同FE018）字符36900–40000的mergeability按GitLab账号与真实head读取；40400–47000的评论、编辑、删除按 `account.provider`分支，GitLab POST明确携带account/pullRequest；字符23800–24900的合并实际调用绑定目标的mutation并传expectedHeadRevision。原版没有把用户选择的MR降为工作区GitHub同编号PR。
- **受控请求捕获**：[probe_pr_target_identity.cjs](probe_pr_target_identity.cjs)在内存转译完整production navigation/protocol模块，从当前CodeReviewPage AST取原样synthetic initializer和onMerge handler，不挂载React UI。实际parse得到GitLabB/17，实际eligibility返回allowed=true，实际handler调用实际protocol后，内存HTTP桩捕获GitHubA工作区的 `/api/workspace/github/prs/17/merge`，body只有method、没有B的provider/仓库/Head。结果及3份源码SHA见 [JSON](probe_pr_target_identity.json)。未网络访问或运行gh，不冒称完整UI/远端误合并复现。
- **去重 / 验收缺口**：报告51 W8FE1-01明确含GitLab实例支持；报告68 W11SET-02含PR/MR写操作；Gate123虽补出GitLab后端端点却把前端端到端标为完成。`CodeReview.chain.test.tsx`63–91只验证GitLab URL解析，117–219的实际组件用例始终GitHub，未检查MR操作发往何处。与FE012的review深链左右栏/PR快照问题不同，本条是独立PR/MR工作区的远端操作身份，不双计深链功能。
- **验收边界**：从URL/列表到真实详情、权限、状态及每次操作保持provider/host/repository/number身份；可复用现有GitLab服务，但不允许用本地GitHub同编号兜底。无可用服务或真实详情时不得伪造可操作状态；异步切换目标时旧请求不能作用于新目标。应以两个provider、相同编号且不同仓库的受控请求验收；本轮没有远程写入、动态或视觉通过声明。

## AUDIT261205-FE-020 · P2 · W11SET-02 重开：提交审查携带 Head SHA，但普通审批消费者丢弃它

- **分类 / 状态**：既有 `AUDIT261204-W11SET-02` 的 PR Review Head变更验收未闭合；两端实际调用链确认，当前生产函数配内存命令捕获复现，没有真实GitHub写入。
- **触发**：用户在提交A时打开GitHub PR，之后远端推送B，用户尚未重新打开该PR便点击Approve。页面详情仍是A；上方刷新只调用loadList，未刷新同number的detail，因此observedHeadSha与detail.headRefOid仍相同，未出现Head变化提示。即使请求正确携带A，后端普通审批分支仍直接执行 `gh pr review <number> --approve`，既不核对最新Head，也不把A传给实际审查提交；远端允许时可批准用户尚未审查的新Head。
- **当前调用链**：[CodeReviewPage.tsx](/Volumes/D/MiniCode/frontend/src.v2/overlays/CodeReviewPage.tsx:232)只在详情读取时设置detail与observedHeadSha，详情effect依赖provider/gitlabPrRef/workingDirectory/selectedNumber/isEn（253），刷新按钮589只loadList；[PullRequestWorkflowWidgets.tsx](/Volumes/D/MiniCode/frontend/src.v2/overlays/PullRequestWorkflowWidgets.tsx:565) 的headChanged仅比较这两个本地值，637处仅展示警告。CodeReviewPage1230传detail.headRefOid，经workspace-prs194写head_sha、api1004转到 [github_service.py](/Volumes/D/MiniCode/backend/services/github_service.py:695)。其710验证SHA格式，730–746仅inline-comments分支把它放入commit_id，749–760普通 `gh pr review` 分支完全不消费clean_sha，也没有提交前读取最新Head。
- **原版实际消费者**：26.1123 `webview.asar:212937.5d1328b80c.js`字符416500–419400的提交动作带expectedHeadRevision，处理headChanged错误并保留表单；`461191.1e6504965c.js`字符54000–55000继续传到 `gh-pr-submit-review`。实际 `app.asar:.vite/build/worker.js`（SHA-256 `2e0a4facd11b1dfb04e9f34b1d89fcd64bd89ef7a44b62f30be744c28bfc322b`）字符1102500–1104350处理器先读当前head，发现不等即返回 `Pull request head changed; refresh before submitting a review`，随后以REST提交并明确写commit_id；pending review分支还核对pending review身份及revision。故这不是只比较字段/schema。
- **受控探针**：[probe_pr_review_head_binding.py](probe_pr_review_head_binding.py) 从当前源码AST原样抽取submit_pull_request_review及3个实际validator，`_run_gh`仅记录参数、repository context为内存fixture，不导入应用，不运行shell或网络。结果 [JSON](probe_pr_review_head_binding.json) 显示head A/B两个APPROVE调用得到完全相同且不带SHA的命令；正控带真实line的inline请求保留commit_id。探针只证明生产函数生成的请求与保护缺口，不假装完整UI或远端竞态复现。
- **去重 / 验收缺口**：报告68:103要求Head变更校验；Gate123通过后旧项[x]。`CodeReview.chain.test.tsx`标题含stale guard，但实际117–219只打开modal并断言pending数量，没有远端推送后提交或命令/commit_id断言。与FE019错provider/仓库无关：同一正确GitHub PR即可发生。
- **验收边界**：实际提交绑定用户审阅的revision，提交前校验变化并诚实失败/要求重审，普通Approve、Comment与Request changes和pending分支都核实；刷新更新同一PR真实详情，不清用户草稿。没有动态远端或截图通过声明。

## AUDIT261205-FE-021 · P2 · W11SET-02 重开：带文件标签的批量评论提交后退化为无文件位置的总结正文

- **分类 / 状态**：既有 `AUDIT261204-W11SET-02` PR行内/批量评论消费者未闭合；源码与生产请求构造探针确认，未发送真实远端评论。与FE018已有评论编辑/删除/回复、FE020Head绑定是不同验收分支。
- **触发与本地消费者**：在PR变更文件行点击Comment，针对file A添加pending评论，再针对file B添加一条，提交Review。界面每条草稿显示文件标签，但 [CodeReviewPage.tsx](/Volumes/D/MiniCode/frontend/src.v2/overlays/CodeReviewPage.tsx:793)只设置newCommentFile，没有实际diff行选区；[408–420行](/Volumes/D/MiniCode/frontend/src.v2/overlays/CodeReviewPage.tsx:408)创建草稿仅包含path/body、不含line/side。1231把c.line（undefined）发送，JSON省略该字段。
- **终端消费与结果**：[github_service.py](/Volumes/D/MiniCode/backend/services/github_service.py:713)只有path与正整数line同时存在才生成inline_comments；720–721把其他评论正文拼入clean_body，原path完全丢弃。于是这些文件专属草稿提交为没有文件/行位置的单条review summary。CodeReviewPage1234仍把它们标为远程已提交，保留前端文件标签，造成页面所示锚点与远端实际不一致。普通直接评论路径也只有path无line，后端最终走 `gh pr comment`，同样没有文件身份；本条主要以明确的批量UI触发核验。
- **原版实际consumer**：26.1123 `212937.5d1328b80c.js`字符317800–321000的ru/rh从实际revision及diffSnapshot构造submissionKey，再调用sH.DJ；`461191.1e6504965c.js`字符47800–49700将真实comment位置通过 `o.BI`作为inlineComment，并带expectedHeadRevision/pendingReviewId送 `gh-pr-comment`。实际worker.js字符746100–747700使用path/line/side/start_line/start_side和commit_id构造远端diff评论。这里比较PR中实际文件/行评论，不把本地聊天Diff的批量文案当远端功能证据。
- **受控复现**：FE020同一探针的 `ui_file_comment`严格使用当前UI能够构造的 `{path,body}`，最终捕获 `gh pr review 17 --comment --body=fixture feedback`，路径与head均消失；正控补line=7后进入REST reviews并保留path/line/side。请求捕获为内存stub，没有执行任何gh或远端写入。
- **旧账与验收**：报告68:94/103的远程评论及批量review已登记，Gate123只核后端inline分支能力，没有核前端能够生成line/side。现有链测试仅本地评论计数；不能用API支持line证明实际UI完成。验收需让真实PR diff选择产生稳定的文件/行/侧/revision锚点并持久至远端，重新读取仍定位原处；普通总结评论与行内评论语义明确，失败不得先显示已发布，无动态/视觉完成声明。

## AUDIT261205-FE-022 · P2 · W11SET-02 重开：已添加的待提交 PR 评论没有持久化，切换或关闭页面即丢失

- **分类 / 状态**：既有 `AUDIT261204-W11SET-02` 的 pending review 生命周期未验收子场景；本地与原版实际消费者源码确认，未动态挂载 UI。与 FE021 的文件位置丢失不同，本项在提交前即可丢掉整个评论草稿。
- **当前触发链**：[CodeReviewPage.tsx](/Volumes/D/MiniCode/frontend/src.v2/overlays/CodeReviewPage.tsx:136)把评论仅放在组件 useState，140默认勾选 pending。408–422的“添加待提交”只 append 本地对象，随即清空输入并显示成功提示；没有远端 pending review 请求或本地持久化。同一组件240–244在切换 PR 后用新详情评论覆盖数组；149–152关闭不检查 pending 评论。[App.tsx](/Volumes/D/MiniCode/frontend/src.v2/App.tsx:299)在路由关闭时卸载该组件，因此关闭重开也只剩远端详情，已提示添加成功的待提交评论消失。此处不是尚未点击添加的输入框内容，也不是本地 Git Diff 评论。
- **原版实际入口与终端消费**：现装26.1123 `212937.5d1328b80c.js`（SHA见FE018）字符336400–340300的rW把“Start your review / Add to review”提交转为 `review:"pending"`；380620–382946的真实diff输入回调构造path/line/side并调用rh，319900–321000再进入sH.DJ。`461191.1e6504965c.js`字符47800–49700把review、pendingReviewId和expectedHeadRevision传入 `gh-pr-comment`。实际 `app.asar:.vite/build/worker.js`（SHA见FE020）字符741000–746100的hs读取当前账号的远程PENDING review，hl实际调用GraphQL `addPullRequestReview` 或 `addPullRequestReviewThread`；1102394起注册真实handler。因此“私密/待提交”有真实PR和账号身份、可重新读取的持久状态，不是组件内成功提示。
- **去重 / 原验收**：报告68:93–94/103明确包括PR级pending、discard和远程评论协作，Gate123却以字段/端点对齐核销。现有 `CodeReview.chain.test.tsx`193–200只断言单次挂载里的本地pending计数，未覆盖切换/关闭后恢复；不能以本地Diff的其他草稿测试替代本场景。按旧项部分重开，不新增整个Review功能总项。
- **验收边界**：已经成功添加的pending评论按真实provider/账号/PR/revision持久化，切换、重开、恢复后仍可查看、修改、提交或确认丢弃；持久化失败保留内容并显示失败，提交与discard消费真实pending身份。未执行远端写入、完整UI或视觉验收。

## AUDIT261205-FE-023 · P2 · W8FE1-01 / W11SET-02 重开：关联审查对话的发送只更新本地列表和主输入框草稿

- **分类 / 状态**：旧 `AUDIT261204-W8FE1-01` 的Linked Chat及 `AUDIT261204-W11SET-02` 的CI/评论Fix交Agent消费者未闭合；真实源代码链确认。没有另立“所有对话不能发送”，普通聊天能力不在本项范围。
- **当前触发与结果**：在PR页切换到关联聊天，输入问题并点击“发送到对话”，或点击“总结风险”/失败CI的Fix。[CodeReviewPage.tsx](/Volumes/D/MiniCode/frontend/src.v2/overlays/CodeReviewPage.tsx:310)的sendToLinkedChat只向147行useState数组追加文本，并把带PR标题/URL的文本追加进全局store.draft；没有创建/选择关联thread或提交turn。1135–1185的列表只渲染该本地用户文本，没有实际transcript或assistant响应；提交后清空chatInput。385–403的CI Fix/全部Fix复用同一函数。因此用户看到本地消息，但此页并未开始Agent处理；关闭页面会失去这份本地消息列表，主输入框草稿则仍待用户另行发送。源码全读未发现后续effect将该数组或draft自动提交。
- **原版真实关联与执行**：26.1123 `webview.asar:webview/assets/async/948044.e369f1a181.js`（SHA-256 `c64832da80e06021d25fa0e524e7d3b3a2b7d6343d61d62bf9fec0a0e74f1e66`）字符37800–41010的已有关联会话使用真实transcript、shouldResume及CodexComposerAdapter；41010–44300的新会话传入PR/account上下文、project/host以及持久workspace session。实际adapter属于 **Tqg2**：`333642.0de7ba4b7a.js`（SHA-256 `5f4611c959952d4240626f3a7f333e7b9a0c43b3456918c6fa31c5ff60702e08`）字符3400–4500/17100–19800/24600–28600，进入aVy5提交流程与lqHG.g。`852088.3d517e9177.js`（SHA-256 `0f748f0ba8610aecfdee74c941c49227e1844dcb41649bca23f3323c4659ae3c`）字符527670–531170保存review draft对应thread/host关系，531000–541000实际发起新会话并处理first-turn accepted/rejected。`992177.1d5062da47.js`（SHA-256 `4d828b3784d5d8dbdac80eb2bd0f2591e559d162d8a525ca1a0de1a88ee8a983`）字符6258–10300的lqHG调用runtime.startConversation并绑定创建后conversationId。此处已追实际提交消费，不凭组件名称或文案推断。
- **旧账 / 测试边界**：报告51:83–98原验收就是PR详情绑定审查thread；报告68:101要求CI Fix发往关联审查对话。Gate123的API字段核验未检查这个入口。现有 `CodeReview.chain.test.tsx`185只断言关联聊天面板出现，没有提交与助手响应、持久thread绑定断言。以上均为旧功能范围的未闭合子项。
- **验收边界**：关联对话的发送进入具有PR/provider/账号/host上下文的真实线程，显示真实执行状态与响应；已有线程可继续，重开保留关联关系；CI/评论Fix使用同一真实提交链，并按实际成功或失败反馈。无真实模型调用、远程PR操作或同状态截图，不宣称动态/视觉通过。

## AUDIT261205-FE-024 · P2 · FE8-02 修复后行为缺口：侧聊菜单斜杠命令的迟到回执清除用户后来输入的新草稿

- **分类 / 状态**：既有 `AUDIT261204-FE8-02` 所补SideChat斜杠菜单的实际提交分支缺陷；此前没有单独列明此竞态，不重复登记“缺斜杠菜单”整项。源码链与实际handler的受控内存探针确认，无挂载UI或真实后台命令执行。
- **触发**：在已建立、已有历史消息的侧聊输入 `/com` 并从菜单选择 `/compact`；在远端原生命令完成回执到达前，在同一侧聊输入新问题。该输入框保持可编辑。旧命令的completed回执到达后，新问题及其rich document被清空；网络超时后迟到的已确认回执也会走该回调。首次侧聊的Parent chat前缀另经后端display_content实际解析确认有效，已排除该候选，本项不依赖它。
- **当前真实调用链**：[SideChatPanel.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/SideChatPanel.tsx:505)的onMenuSelect经 [runtime-commands.ts](/Volumes/D/MiniCode/frontend/src.v2/lib/runtime-commands.ts:384)解析为execute，在547调用submitSlashCommandLine；同组件[483–495](/Volumes/D/MiniCode/frontend/src.v2/panels/SideChatPanel.tsx:483)的onModelAccepted和onAdmission无条件写 `draft:"",richDraft:undefined`，只检查owner仍存在，未检查被提交文本或文档。920起的ComposerTextarea没有submitting禁编辑条件。[sendChatMessage.ts](/Volumes/D/MiniCode/frontend/src.v2/chat/sendChatMessage.ts:615)保存实际回调，660–665将其放入pendingInputs，855及867在迟到原生命令/模型回执消费它；因此不是不会调用的孤立handler。
- **本地正控**：同组件371–399的普通发送已经用capturedInput对比draft与richDraft，保留后来编辑的输入。该保护没有复用于菜单命令；不能把普通发送的用例通过当成菜单分支完成。`SideChatPanel.admission.chain.test.tsx`392行全文阅读，覆盖普通提交迟到与恢复；`SideChatPanel.test.tsx`906行全文阅读，约750起的FE8-02菜单用例立即mock成功，只核请求字段，没有延迟后再输入。
- **原版真实菜单消费者**：现装26.1123 `220329.ab050e1e0c.js`（SHA-256 `bc197dd3008dec24796006e03aa68b681ef3f896ab73505d0ebaaf67dea0240d`）字符44520–46620挂SmSR选择回调；`346082.771768e7a5.js`（SHA-256 `ff0b4d3c847386285608ea8bfcc687d69d2469ff267230c5b198fe50fbe1accd`）字符124908–129900的SmSR将action送yJ3w并提供当前suggestion范围。`148321.d73e49d297.js`（SHA-256 `4232630da3497293d97c2bce33792d5650f745efcaba7445b326d81cdf3e1cbc`）字符6651–6989的实际yJ3w先同步clearReplacementRange，再await action；不会在完成回执后清新的整份文本。`852088.3d517e9177.js`（SHA见FE023）字符232800–234900的Compact action实际调用目标runtime.compactThread，不在结束时清草稿。本轮还读到220329@116333的/rename专用提交先核当前文本、同步清理且失败只在仍空时恢复，作为独立正控，不用它代替Compact真实菜单链。
- **受控证据**：[probe_sidechat_slash_draft.cjs](probe_sidechat_slash_draft.cjs)以AST原样提取整个submitSlashCommandLine及普通consumeNativeInput，对内存store/延迟transport执行；[结果](probe_sidechat_slash_draft.json)显示native completed和model accepted均清新draft/richDraft，refused/unknown以及普通发送正控保留。另从已安装ASAR原样执行yJ3w模块，确认同步清当前命令后、action完成前输入的新草稿仍保留。探针不加载产品store、不发网络、不执行compact或模型。
- **验收**：各侧聊提交入口只消费本次提交捕获的输入；命令完成、迟到成功及重复回执都不得清新草稿/文档或其他owner的状态。复用普通发送的所有权/版本保护并验证菜单入口；未要求冻结整个编辑器，也没有动态视觉通过声明。

## AUDIT261205-FE-025 · P2 · W10UX-07 修复后行为缺口：粘贴附件展开的迟到读取跨会话插入文字，删除附件也不取消

- **分类 / 状态**：既有 `AUDIT261204-W10UX-07` 的“在输入框中展开编辑”实际异步消费者缺口；旧项已核销，本次记录未覆盖的owner/取消时序，不重报整个粘贴功能。源码链及双端实际callback的受控内存探针确认，未运行挂载UI。
- **实际触发**：主会话A持有粘贴文本附件，刷新恢复后点击“在输入框中展开编辑”，在文件读取完成前切换至B；迟到的A文字插入B当前草稿，同时A保存的附件被移除。另一分支是在读取期间点击移除该附件，读取结束后文字仍被插回。新建粘贴File可命中WeakMap缓存，不能用这一即时分支排除重载后重新构造File的异步路径。
- **本地真实调用链**：[AttachmentStrip.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/AttachmentStrip.tsx:175)的restorePastedTextToField先await读取，190–201随后无捕获owner、附件仍存在或操作取消检查，直接派发全局 `composer:insert-text`，再onRemove。[pastedText.ts](/Volumes/D/MiniCode/frontend/src.v2/composer/pastedText.ts:61)在无WeakMap缓存时实际await `localFile.text()`/FileReader；[composer-drafts.ts](/Volumes/D/MiniCode/frontend/src.v2/stores/composer-drafts.ts:185)的恢复消费者以new File重建附件，所以此路径可由真实重载产生。[Composer.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/Composer.tsx:2052)的全局事件监听读取当时store.draft和当前selection，2065调用setDraft，无来源owner字段；[composer-slice.ts](/Volumes/D/MiniCode/frontend/src.v2/stores/composer-slice.ts:113)的removeAttachment也会移除conversationWorkbenchStates中A的附件。即使移除先发生，已启动的读取仍持有File且没有取消检查。
- **原版真实保护与消费者**：26.1123 `webview.asar:webview/assets/async/852088.3d517e9177.js`（SHA见FE023）字符487500–488900将实际editor `insertRestoredPastedTextAtSelection`传入恢复函数，并建立pending/removed集合，按executionHost与composer scope清理时将pending标为取消；488900–490500的真实删除入口同样登记removed。492224–493053的实际async恢复callback在await `oO.OS`前捕获getAttachmentGen，回来检查generation相等且未removed才插入、移除附件和清临时文件；481000–481350实际generation getter，400000–400600/408200–408900可见清空与提交消费者递增。514000–514500把该handler交附件渲染入口。`579325.881a87c015.js`（SHA-256 `1ab3687abd7ccc4d8222d8a21f2aedebcdba483515da01213d5f53e217396a41`）字符60600–63500的最终editor方法在当前文档选区完成插入；不是仅凭handle命名推断。
- **受控证据**：[probe_pasted_text_owner.cjs](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/probe_pasted_text_owner.cjs)精确AST提取本地read/restore/insert/remove四个实际函数与原版492224–493053 callback，配内存state和延迟File读取执行；[结果](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/probe_pasted_text_owner.json)显示本地switch_owner把A原文插入B并清A附件，remove_attachment仍插回；原版generation_change、removed和按已读effect模拟的scope_cleanup均不插。unchanged为正常插入正控。没有真实store、IndexedDB、浏览器挂载或网络行为。
- **去重 / 验收**：报告65:136及Gate126:39/126b只覆盖功能出现、即时恢复与其他命令/拖拽问题；现有AttachmentStrip.test249–295使用buildPastedTextFile缓存且只监听一次即时事件，未覆盖延迟读取后切owner或移除。验收应绑定启动时composer owner与附件身份，scope改变、移除、提交或重复展开后使旧读取失效；确认插入到正确owner后才消费原附件，失败保留原内容。侧聊选区位置、富文档格式及undo为其他待核线索，未并入本项。

## AUDIT261205-FE-026 · P2 · W10UX-07 遗漏分支：展开粘贴附件重建编辑器状态，清空撤销记录并把光标移至全文末尾

- **分类 / 状态**：旧W10UX-07展开到输入框功能遗漏的编辑历史与实际光标消费分支；生产callback与现装原版editor方法配相同ProseMirror state/history受控确认。与FE025异步owner/删除竞态分离，本项在同一会话、附件正常读取完成时即可发生；没有把富文档格式损失或侧聊追加位置候选一起计入。
- **触发 / 结果**：主会话Composer开启纯文本模式，已有已编辑草稿，把光标置于中间后点击粘贴附件“在输入框中展开编辑”。文字拼接位置正确，但实际编辑器把光标移到全文末尾，随后输入落在末尾；此前的编辑历史与本次展开都无法由编辑器Undo撤回。富文本编辑器共用重建路径，但本次动态证据明确限定已验证的纯文本分支，不依赖Markdown解释差异。
- **本地实际链**：[AttachmentStrip.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/AttachmentStrip.tsx:190)派发insert-text；[Composer.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/Composer.tsx:2053)取当前选区拼字符串，2065调用setDraft(nextValue)，仅修改inputSelectionRef而没有向编辑器发transaction或selectionRequest。[composer-slice.ts](/Volumes/D/MiniCode/frontend/src.v2/stores/composer-slice.ts:91)因文本改变且没传document而清richDraft；Composer2905–2917实际挂rich编辑器并传该document。其[RichComposerEditor.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/RichComposerEditor.tsx:380)在value变化时重新EditorState.create，history插件重新初始化，缺document.selection时393使用TextSelection.atEnd；757的实际layout effect执行该同步。重用history插件对象不会保存旧EditorState中的历史。743–744与179–181的真实撤销入口都读当前已重建state。
- **原版实际链**：FE025已核实852088的附件恢复callback在读取及owner/generation检查后调用editor `insertRestoredPastedTextAtSelection`。现装26.1123 `webview.asar:webview/assets/async/579325.881a87c015.js`（SHA-256 `1ab3687abd7ccc4d8222d8a21f2aedebcdba483515da01213d5f53e217396a41`）字符61094–62430实际方法在plainTextMode走c；c以dispatch消费60873–61094的createTextInsertionTransaction。单行用当前state.tr.insertText，多行走当前state.tr.replaceSelection，均为现有文档上的事务，保留历史及插入末端选区。本项没有依据方法名推断，而是执行其同一纯文本分支。
- **受控证据**：[probe_pasted_text_editor_history.cjs](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/probe_pasted_text_editor_history.cjs)与[结果](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/probe_pasted_text_editor_history.json)精确AST提取本地onInsertText/setDraft/synchronizeView及原版两个editor方法，两端同一schema、同文本`left right`、光标在`left `后、原始输入事务时间早2秒。插`RESTORED`后文本均为`left RESTOREDright`；本地undoDepth从1降0、实际PM光标19，undo=false；原版undoDepth1→2、光标14，undo后恢复原文。插件工厂仅保留所核history插件，view/store/props为内存fixture；未挂React或真实UI，未读写用户数据、网络或模型。
- **去重 / 验收**：报告65:145要求光标处展开，Gate126:39只确认展开功能；现有AttachmentStrip.test249–295只监听事件与附件移除，未挂Composer验证caret/undo。旧W7FE2-01针对空文本时短路不调用undo，当前composer-edit-history已移除短路，本次为Undo已调用但历史本身被上游清空；两个历史总账未见同触发续证。验收应在原owner现有编辑器文档上插入，保留此前历史并让展开可撤回，实际选区停在新文字末尾，后续输入位置正确；正常文本/中间选区/多行及富文本模式分别核对。

## AUDIT261205-FE-027 · P2 · W10APP-03 遗漏提交时序：准备期间新增的会话引用混入旧消息，回执期间新增引用被全量清除

- **分类 / 状态**：既有W10APP-03跨会话引用功能的提交快照与消费边界缺口，关联原报告61及Gate117b/131；不重报工具可用性、父会话格式或引用UI存在性。完整生产callback与内存延迟附件/准入回执探针确认，本次未挂载React或运行真实WebSocket。
- **实际触发**：同一主会话已有引用A，发送一条需要异步准备上下文附件的消息，输入框已释放后为下一条粘贴会话B深链。若B在附件准备完成前加入，它被拼入已经点击发送的旧消息；若B在旧消息发出后、成功准入回执前加入，它没有发送却被旧回执清除。无需切换owner。普通不追加引用的发送为正常正控。
- **本地实际调用链**：[Composer.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/Composer.tsx:1737)正常提交调用sendUserMessage并设置awaitAdmission/onPreparing；949先消费本次草稿，958等待buildOutgoingContext（实际210–290依次准备文本/原生附件），961才调用getThreadReferences取当时全量引用。979–985将它拼入backendContent，1013–1014成功后clearThreadReferences(ownerKey)删除owner整组引用，未按本次捕获身份消费。[thread-references.ts](/Volumes/D/MiniCode/frontend/src.v2/lib/thread-references.ts:124)的add以新数组替换owner组，174的clear直接删除该key。正常[sendChatMessage.ts](/Volumes/D/MiniCode/frontend/src.v2/chat/sendChatMessage.ts:667)确实等待异步准入回执后才返回true。
- **新增引用可达性**：Composer538–572的实际paste callback可加入同owner引用，2924传给ComposerTextarea；[ComposerTextarea.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/ComposerTextarea.tsx:194)先调用它并消费纯深链粘贴。Composer2905–2954没有因submitting禁用输入；2891–2900的引用strip/picker也不接收submitting禁用状态，拖入会话分支2675–2700只阻止pending approval/switch。故“发送按钮忙”不会阻止上述新增引用。
- **原版实际链**：现装26.1123 `579325.881a87c015.js`（SHA见FE026）字符52801–53035的getMentionedThreadReferences从当前editor文档取出新数组。`852088.3d517e9177.js`（SHA见FE025）451761–451819在调用提交函数前同步捕获该数组，430900–431200解构为L；439000–440800的Promise.all仅把捕获的L交308094–308564的ms归一化，再放入context.threadReferences，不在异步准备后重读editor。380007–382000的gw真实清理把editor置空；441700–443700在释放输入时设置td并清一次，446000–448800完成分支仅在尚未清理时再清，已释放后新写的文档不会由旧完成回执重复清除。
- **受控证据**：[probe_thread_reference_submission.cjs](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/probe_thread_reference_submission.cjs)原样AST提取sendUserMessage/buildOutgoingContext/paste并加载完整thread-references模块；[结果](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/probe_thread_reference_submission.json)证明准备期新增B进入first body，准入期新增B未进入payload但成功后refs为空。参考探针原样执行getter、调用点属性和ms，捕获A后添加B，提交仍仅A。参考mention遍历/parser为fixture，完整原版提交生命周期只作源码核对，未冒称其端到端动态执行。第一轮探针编译封装语法错误已修正，只是审计脚本错误，未作为产品结论。
- **验收**：在提交开始时捕获thread引用，与本次消息一起保留、消费和失败恢复；异步准备与成功回执不得重读或清除下一条输入新增引用。覆盖原生附件慢读、准入延迟、删除原引用后新增、失败重试和新会话materialize；本条确认场景仅同一已有会话，不把未验证新会话路径一起声称复现。

## AUDIT261205-FE-028 · P2 · 官方账号会话的推理强度变更失败或被阻止后，界面持续显示未生效的新档位

- **分类 / 状态**：净新遗漏，聚焦既有官方账号会话的模型设置回执与显示一致性。官方账号选择入口是项目扩展，本项对照原版共有的推理强度设置失败语义，不将扩展入口自身算作复刻差异。与旧W6FE2-06成功通知不同：该项已补notify，本次失败返回值仍被丢弃；SKL06的none/off枚举问题也不覆盖此分支。
- **触发 / 结果**：已有绑定且模型声明多个推理档位的会话，当前low，改为high时PATCH失败；错误提示出现，但模型按钮与滑块继续显示high，后台权威设置仍low。在生成回复期间操作也可触发：hook提前阻止请求，却不报错，Footer仍显示high。无需切换会话；同owner/model下关闭再开菜单不会清理该误显示，再次点同档位会被当作相同值跳过。
- **本地真实链**：[FooterRow.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/FooterRow.tsx:600)先写effortDraft，615–617等待officialSelection.select后无条件accepted=true。其302–307显示effortDraft，并只在owner/model改变或accepted且与权威值相等时清理，失败造成的不相等会一直保留。[useOfficialAgentSelection.ts](/Volumes/D/MiniCode/frontend/src.v2/hooks/useOfficialAgentSelection.ts:111)的mutate对失败返回false并保留旧snapshot/cache，但138–142的select只await而不返回该boolean；blocked/mutation等分支还直接return。非官方分支Footer629会按真实accepted决定清空，是本地正控。
- **实际可达性**：Footer1081仅pendingConversationSwitch/draftControlsBusy禁用模型入口；[ModelPickerMenu.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/ModelPickerMenu.tsx:261)的EffortControl仅以!advanced为active，未消费officialSelection.blocked/busy。hook66的blocked包含isStreaming。后端[真实PATCH](/Volumes/D/MiniCode/backend/api/routes_official_conversations.py:109)在active turn、账号不可用、模型失效等场景可于写OfficialSessionStore之前返回409/422；本次探针用内存拒绝响应，未触发真实账号操作。
- **原版实际链**：现装26.1123 `852088.3d517e9177.js`（SHA见FE027）字符267500–270500的模型菜单消费者等待selectComposerModelAndReasoningEffort的boolean后才承认成功；`79584.579e004c8f.js`（SHA-256 `13f93071a31aaf26898f99d2839e5feb39b3f5370cacec61dccacc26dd7c9e44`）50493–53500的sU9s把设置结果向上返回。`32118.2318861222.js`（SHA-256 `d3db391b8e9612b33724d4af2c3849e7c431e2dcf596150c8f8635da2016e202`）71500–81500的yxal把pending overlay叠到权威值，失败catch返回false，实际setter交给Eklu.HM。`133982.0b870487b4.js`（SHA-256 `bcaed89a9d7a70eecc180c1bd13f642acb00de025c99a481cbd370b0b0342e8e`）70314–71281的Eklu实际队列在write返回false或throw后均身份校验清pending/inflight并resolve(false)，显示随即回权威值。
- **受控证据**：[probe_official_effort_failure.cjs](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/probe_official_effort_failure.cjs)与[结果](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/probe_official_effort_failure.json)原样AST提取本地mutate/select/switchEffort/display/effect，并执行原版Eklu整模块；本地HTTP失败和streaming blocked均显示high、权威low、accepted=true，success正控high/high且清draft；原版false/throw均清overlay回low，success保留high。store/HTTP/atom原语为fixture，没有React挂载、真实网络、账号/模型写入或完整原版hook执行。
- **验收**：官方选择显式传回成功/失败/未受理结果，Footer仅对已受理变更保持对应暂态，失败或阻止后显示权威档位并允许重试；owner/model切换与连续选择仍应隔离。现有EditorPanel.batch129.test860–905仅成功通知同步，FooterRow.test1638–1704只覆盖新草稿分组选择，本次未把它们称为失败分支验证。

## AUDIT261205-FE-029 · P2 · W10FW3-06 遗漏转移分支：排队消息移到侧聊后丢失所选代码与 Diff 评论上下文

- **分类 / 状态**：W10FW3-06部分重开，补旧排队消息移到侧聊流程的结构上下文范围。旧报告83:219–253和83b:18已修并验证删除成功后才转移、原附件移交，但没有核contextRefs/backendContent；不是重报旧附件或重复执行问题。W10FW3-05的selectionQuotes新草稿迁移、W9FDR-04历史用户编辑和W10UX-05父output_diff也不是此入口。
- **实际触发**：主聊运行期间提交带文件选段或Diff行评论的排队消息，再点“在侧边聊天中打开”。主队列删除成功，侧聊自动发送相同可见文字与原图片附件，但原文件路径/选段正文、评论内容/位置没有进入侧聊发送参数。没有这些上下文的文字和附件转移为正控。
- **真实生产者**：[Composer.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/Composer.tsx:210)收集selectedContextReferences与Diff comments，280–285保留结构contextRefs；984格式化评论到backendContent，987–997给sendChatMessage。其[实际消息构造](/Volumes/D/MiniCode/frontend/src.v2/chat/sendChatMessage.ts:216)将content、backendContent、contextRefs分别保留，queued分支设置queueMessageId，所以普通带上下文排队消息确实能携带这些字段，并非只造一个不可能的对象。
- **本地转移和提交链**：[QueuedMessageList.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/QueuedMessageList.tsx:446)的真实菜单回调仅从message.content取prompt，等待deleteQueuedMessage后拷贝attachmentRefs，466–472调用openNewSideChat只传initialPrompt/initialAttachments。[openSideChat.ts](/Volumes/D/MiniCode/frontend/src.v2/chat/openSideChat.ts:423)不接收contextRefs或原backendContent；[chat-slice.ts](/Volumes/D/MiniCode/frontend/src.v2/stores/chat-slice.ts:1992)实际ensureSideChat初始化contextRefs=[]。随后[SideChatPanel.tsx](/Volumes/D/MiniCode/frontend/src.v2/panels/SideChatPanel.tsx:443)消费autoPrompt并提交，358只读新thread.contextRefs，416–426重建body后交sendChatMessage。sendChatMessage496–504仅额外附父会话工具引用说明，不会找回已删除队列项的选段或评论；不是一个隐藏恢复分支。
- **原版真实链**：现装26.1123 `898327.ac6199d03c.js`（SHA-256 `f735e8661fd205bd44f9c021c61eeb91b6d9357ea7887771132baff819487127`）28000–40000的真实菜单调用onOpenInSideChatMessage；`852088.3d517e9177.js`（SHA见FE027）523358将其绑定v3，493711–494665的实际callback通过queuedMessageActions.transfer取得原消息，spread完整a.context并传restoreMessage给seW7.bD。`645596.0aa69a3007.js`（SHA-256 `6841809fdd5bd71f73df31503f01f13b49e687331ffbc74b302608e9ca2337e0`）2815–16600的seW7从restoreMessage/context形成实际sendMessage与start/steer输入、addedFiles和commentAttachments，原结构没有在新建侧聊入口被丢弃。该模块另有transfer失败还原，但本项不把尚未探针验证的本地失败生命周期并入。
- **受控证据**：[probe_queue_sidechat_context.cjs](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/probe_queue_sidechat_context.cjs)与[结果](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/probe_queue_sidechat_context.json)原样AST执行本地菜单async、openNewSideChat、ensureSideChat/setSideChatDraft、submitWithBehavior与完整contextPayload模块；分别传真实类型的file选段/diff_comment后created/submitted contextRefs均空、body仅原可见文字，artifact-a保留。另执行原版493711–494665 callback，捕获真实seW7.bD调用仍含addedFiles/commentAttachments/selectedTextAttachments及restoreMessage。取消成功、状态、host创建、transport为内存fixture；没有React、真实队列删除/模型请求/系统剪贴板。参考最终seW7只作源码核对，未冒称完整端到端执行。引用消息等其他字段仅是线索，未扩成独立已确认范围。
- **验收**：转移以原排队输入的完整上下文为所有权单元，文件选段、Diff评论及其位置随正文和附件送入侧聊，原主队列不再执行；验证真正发送内容和结构字段，不能只断言侧聊附件存在。现有queued-message-chain881–893仅检查新侧聊attachments，缺少这两类上下文断言。

## AUDIT261205-FE-030 · P2 · 历史召回缺空草稿与文档末尾门控，已有草稿按上方向键被替换为旧消息

- **分类 / 状态**：净新键盘入口遗漏。旧W7FE1-03覆盖存储/LRU/工作区镜像与富文档保留，W6FE1-06覆盖历史弹层焦点，两者都没有验证非空草稿是否应进入历史召回。此次仅记录进入历史的门控，不混入20/100条容量、顺序/循环或存储策略差异。
- **触发 / 结果**：当前会话已有发送历史，输入新草稿，在单行草稿中部或末尾、或多行草稿第一行按不带修饰键的ArrowUp；本地直接替换整份输入为最近旧消息并移光标至末尾，用户原本的编辑导航被截获。旧草稿暂存在historySavedDraftRef，ArrowDown可返回，故不声称永久数据丢失；用户若未注意就继续发送，会发送旧提示词。
- **本地真实链**：[Composer.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/Composer.tsx:2905)固定使用rich ComposerTextarea，2931传recallHistory。[RichComposerEditor.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/RichComposerEditor.tsx:569)实际handleKeyDown先将普通方向键交父onKeyDown；[ComposerTextarea.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/ComposerTextarea.tsx:266)仅要求collapsed且ArrowUp位于第一行，未要求整份文档末尾，也未要求空草稿。其281–286调用recallHistory并preventDefault/onChange；[Composer.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/Composer.tsx:869)首次进入只保存当前draft/richDraft，随后无条件返回旧历史条目。没有弹层/IME/修饰键时此分支真实可达。
- **原版真实链**：现装26.1123 `852088.3d517e9177.js`（SHA见FE027）419000附近的lP.YF把实际editor和无队列时false的gX交历史hook；lP为SIrR。`581645.1df6916461.js`（SHA-256 `6d27c9d1fe20bb6777054a53c10d9aba32d510453ad7e4b52732d17b8dc0586b`）123723–128205的实际SIrR.A注册ArrowUp/Down：先检查无修饰且editor.isCursorAtEnd，首次history index=null时还检查getPersistedText().trim()为空。`579325.881a87c015.js`（SHA见FE026）55578–55876的真实isCursorAtEnd核PM选区empty、原生selection collapsed、anchor属于editor且posAtDOM等于TextSelection.atEnd；不是“第一行”等价条件。无队列场景的gX不截获，不把队列编辑回退混入本项。
- **受控证据**：[probe_prompt_history_gate.cjs](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/probe_prompt_history_gate.cjs)与[结果](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/probe_prompt_history_gate.json)执行原样本地rich键盘方法→textarea handler→recall callback，以及原版SIrR整模块和isCursorAtEnd方法。非空单行中/末、多行首行本地均变OLD_SENT_PROMPT，原版均不改；空草稿两边正常召回，Shift正控都保留、本地IME正控保留。使用plain string历史、内存DOM/React hook/keymap/state fixture；无React/PM UI挂载、真实存储、可视光标测量或网络，原版IME上游链未动态执行。
- **验收**：按原版条件仅在允许的空草稿与文档末尾进入历史，保留普通输入方向键导航；已有历史浏览状态与队列编辑入口分别核对。验证单行中部/末尾、多行首行、空输入、非折叠选区及修饰/IME，不仅检查Ctrl+R弹层打开。

## AUDIT261205-FE-031 · P2 · W11UI-29 音色试听未闭合：首次语音引导只播放短提示音，无法试听所选语音

- **分类 / 状态**：W11UI-29部分重开，仅音色试听子项。旧69:428–441明确音色试听选择，170b的W15B-HOLD-01只验voice启动参数、Appshots授权和现有测试，未验证试听内容。音色列表覆盖、引导布局与高推理提示不并入本项。
- **触发 / 影响**：首次打开实时语音引导，在“选择音色并试听”区域点击Alloy或Coral等选项，只得到频率不同的0.2秒电子提示音，不能判断对应语音音色。选择状态和启动时voice参数仍可正确变化；该正控不能替代试听。
- **本地真实链**：[FooterRow.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/FooterRow.tsx:1150)挂载RealtimeComposerActions，其194–200打开首次引导、249–261挂载Modal。[RealtimeVoiceOnboardingModal.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/RealtimeVoiceOnboardingModal.tsx:184)的实际音色按钮先setSelectedVoice，再调用playVoicePreviewTone(voice.pitch)。36–60函数仅createOscillator、type=triangle、频率变化与0.2秒stop；9–18静态音色仅id/label/pitch，无语音样本URL或音频内容。此文件已完整读取293行，没有其他隐藏试听入口。
- **原版真实链**：现装26.1123 `679632.f6d5fe92d5.js`（SHA-256 `a2bd377e5923d2d138c94347d091eb6630886c000a7359dbd51560ec727df399`）0–15000的真实引导B→H从CZ9G取voiceCatalog，再按实际实验分支挂i663.S列表或RJ8K.I轮播。25254–28624的i663选择回调设置audio.src为所选voice.previewUrl后play；28625–35000的RJ8K也使用所选previewUrl与audio播放/暂停/重试。`673030.d024a103d0.js`（SHA-256 `fd2b78d4cb5c7f8980dafe41bc47dda262cbfe20d18a53a63fcdf995fb805bc5`）132000–145000包含实际ku2f `/settings/voices`查询、139524–139713的selector将preview_url映射previewUrl，CZ9G以wingman模式消费并交给上述引导。不是从“试听”文案猜行为。
- **受控证据**：[probe_voice_preview.cjs](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/probe_voice_preview.cjs)与[结果](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/probe_voice_preview.json)执行原样本地按钮回调/提示音函数，以及原版实际catalog selector与完整i663组件。Alloy/Coral本地分别440/540Hz三角波、均0.2秒停止；原版分别把对应fixture preview_url交给audio.play，拒绝播放正控进入错误状态。React/memo/JSX/audio均为内存fixture，未挂载UI、播放真实声音、使用麦克风、联网或评价真实语音质量；原版B/H和RJ8K仅作源码追踪，未冒称运行整个引导。探针首轮通过。
- **旧测试边界 / 验收**：[realtime-chain.test.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/realtime-chain.test.tsx:292)把AudioContext桩成空class，点击Coral后仅断言本地存储、acceptIntro与start.voice，生产提示音函数在createOscillator缺失处直接返回，因而该PASS没有验证试听。验收应让所选音色实际样本进入播放链，并处理切换、停止及失败；保留voice提交正控。测试本轮仅读285–345，未执行测试套件。

## AUDIT261205-FE-032 · P2 · Composer 钩子审查缺工作区隔离，切换后短时显示旧项目并发送无效审批

- **分类 / 状态**：旧W11UI-10遗漏工作区生命周期验收分支；主审已独立读取完整探针、本地Banner与父级/切root链、后端159–217及原版W3Gk全文，复跑探针通过，产品未修。旧69:164–174要求“当前工作区”的待审批Hook，103验收与HooksTab.test345–413只覆盖同一项目GET/PUT、hash和配置层提示。旧W10SELF-03针对Settings→Hooks的跨host快照/打开文件，不是这个Composer内联消费者，关联但不重复登记为同一修复。
- **触发 / 结果**：A项目已加载待审批Hook，切到B项目，在B的GET返回之前点“审查”，看到的仍是A命令/路径；此时“全部允许”发送workspace_root=B却携带A的key/hash，后端拒绝为配置已变化。另一时序为A审批进行中切到B，B已显示自己的pending后A成功回执到达，旧回执把B提示暂时隐藏，直至它触发的第二次B刷新完成。均受请求时序影响，不声称永久隐藏。
- **本地实际链**：[WorkbenchShell.tsx](/Volumes/D/MiniCode/frontend/src.v2/shell/WorkbenchShell.tsx:128)聊天模式→[ChatPane.tsx](/Volumes/D/MiniCode/frontend/src.v2/chat/ChatPane.tsx:628)→[Composer.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/Composer.tsx:2734)保留同一Banner实例、无workspace key；实际[聊天切换](/Volumes/D/MiniCode/frontend/src.v2/stores/chat-slice.ts:940)更新workingDirectory。[ComposerHooksReviewBanner.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/ComposerHooksReviewBanner.tsx:86)仅在空root/断连时清snapshot，合法A→B发新GET时仍展示旧snapshot；166–203审批从当前workingDirectory取root、从旧pendingHooks取targets，await后192无owner检查setSnapshot，193全局刷新，199/201亦写当前组件状态。GET自身有AbortController，不能覆盖这两处独立状态缺口。
- **后端限制**：[discovery.py](/Volumes/D/MiniCode/backend/hooks/discovery.py:558)项目key带source_path；[update_hook_settings](/Volumes/D/MiniCode/backend/services/hook_settings_service.py:159)在当前workspace集合内校验key和current_hash，未知key/hash拒绝，routes_llm292–299映射409。因此本项是错列表、无效审批与暂时丢提示，没有跨项目信任写入/信任绕过结论。
- **原版真实消费者**：现装26.1123 `383534.56494635fc.js`（SHA-256 `a018d5bc8857f28e9969136aace56da81adb8b756158aa494af8cf62aeb867e9`）73–2707的完整W3Gk：ComposerHookReview按JSON.stringify([hostId,cwd])作为M的React key，M以hostId/cwds查询并过滤e.cwd===C，待审dialog状态属于该实例，owner变化重挂。实际批准dialog来自`154206.cf9c83399c.js`（SHA-256 `d68d5c631ee25520004c0353b3258d5f5a9e95dc0d96e5332c2770effb564fb6`）0–10000的XrsZ，按host绑定mutate，提交捕获hook key/currentHash，成功只关闭对应dialog；不是只凭查询键猜生命周期。
- **受控证据**：[probe_hooks_workspace_owner.cjs](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/probe_hooks_workspace_owner.cjs)与[结果](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/probe_hooks_workspace_owner.json)执行完整本地Banner（内存hooks/memo/JSX/fetch fixture），重现切B后新开Review仍A、真实payload rootB/keyA；AST执行原样后端update coroutine验证拒绝且0 writes。另重现B pending被A回执清空并产生第二次B GET。执行原版完整W3Gk模块中的导出父consumer得到A/B不同owner key；未挂载原版React或执行其异步mutation。没有真实网络、设置文件写入、Hook执行、DOM或截图。首轮fixture的useCallback错误修正后通过，脚本错误未算产品问题。
- **验收**：按工作区/host隔离审查实例和快照、选中项、错误与busy；新owner加载中不展示旧owner操作，晚回审批只影响其原owner。验证跨项目延迟GET、旧审批晚回及正常同项目审批；不能只验GET取消或PUT返回成功。

## AUDIT261205-FE-033 · P2 · /memories 未读取当前会话权威值，失败后仍显示已修改并污染全局默认

- **分类 / 状态**：旧W11UI-14当前会话值与失败回执子项部分重开；主审已独立读完整探针、两端实际消费者并复跑通过，产品未修。旧69:211–225要求会话级开关；150b:56及162:11核验了首轮前扩展元数据、首轮后命令和后端生成/读取记忆参数，未验证切回已有会话的显示值及失败恢复。草稿use_memories接线正控仍有效，不重开其已修范围。
- **触发 / 结果**：已有会话的memory_mode为disabled，而此前另一个会话操作留下全局generateMemories=true，重新打开本会话`/memories`显示“生成记忆”开启。会话正在运行或连接已断开时，尝试关闭此开关，服务端拒绝或传输未提交，卡片和全局localStorage却保持关闭，真实会话仍enabled；重新打开仍受该全局值影响。用户不能从开关判断真实记忆生成资格。没有证据表明后端无视关闭请求成功回执，本项仅为显示/权威状态分裂。
- **本地真实入口与消费者**：[runtime-commands.ts](/Volumes/D/MiniCode/frontend/src.v2/lib/runtime-commands.ts:507)发`composer:open-slash-card`，Composer2293–2301处理，2789–2794实际挂载卡片。[ComposerExtendedModals.tsx](/Volumes/D/MiniCode/frontend/src.v2/composer/ComposerExtendedModals.tsx:100)仅从全局localStorage和新草稿元数据初始化，没有读取已有`conversations[].memoryMode`；116–140先写局部state和localStorage，再无等待调用sendClientCommand，忽略返回false及命令回执，且生成开关256–258没有busy/streaming禁用。实际权威值已由[sessionEvents.ts](/Volumes/D/MiniCode/frontend/src.v2/chat/sessionEvents.ts:295)映射并经upsert存储，另由[noticeEvents.ts](/Volumes/D/MiniCode/frontend/src.v2/chat/noticeEvents.ts:130)更新，卡片没有订阅。Composer2150–2155切聊天会关闭卡，故没有将问题误归为复用同一卡实例。
- **真实拒绝路径**：[ws-outbox.ts](/Volumes/D/MiniCode/frontend/src.v2/protocol/ws-outbox.ts:74)断连返回false并toast；[conversation.py](/Volumes/D/MiniCode/backend/ws/handlers/conversation.py:3988)检测当前运行后发`run_active`warning并在仓储写入前返回，卡不消费这份回执。这里没有执行真实用户会话操作。
- **原版真实链**：现装26.1123 `852088.3d517e9177.js`（SHA-256 `0f748f0ba8610aecfdee74c941c49227e1844dcb41649bca23f3323c4659ae3c`）256634–263158完整dY明确按当前conversationId读取`fj7z.C1/Wk`，只在新会话用草稿值；生成开关调用`thread/memoryMode/set`，await期间禁用，失败将C1回滚为捕获的ep。`337991.769b9ee7ca.js`（SHA-256 `7bfeec515fbe39fab6b31f9b5fe054c9df6a2b598a034bfd0a0d1fd93ac1d5be`）162235–162556完整fj7z以thread为键存生成/使用值，To在创建后种入设置；852088字符534500–539000已读实际创建回调，其中537889调用To。不是仅从atom名称推测权威值；未声称原版重启恢复的所有分支均已核完。
- **受控证据**：[probe_memory_card_authority.cjs](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/probe_memory_card_authority.cjs)与[结果](/Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/frontend/probe_memory_card_authority.json)执行完整本地卡片模块、实际outbox发送、后端实际handler/helper/解析器及一个真实未完成asyncio task；仓储/session枚举为内存边界。初始显示错值、断连失败后仍false、运行中拒绝且0 writes三例通过。原版完整dY与fj7z在内存hooks/atom/配置/RPC边界运行：按thread读false，拒绝回true，成功留false；草稿修改元数据且不发空conversation_id为本地正控。无React DOM、真实WebSocket/用户文件、外部模型或截图，未把分离执行的后端回执模拟成端到端事件传输。
- **验收**：已有会话从权威thread状态初始化并订阅更新；提交有明确pending与成功/失败结算，失败恢复真实值，不把失败操作永久写入全局偏好。覆盖跨会话重开、断连、生成中拒绝、正常成功及草稿首轮参数正控。
