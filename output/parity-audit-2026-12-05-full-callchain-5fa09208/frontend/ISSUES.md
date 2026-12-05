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
