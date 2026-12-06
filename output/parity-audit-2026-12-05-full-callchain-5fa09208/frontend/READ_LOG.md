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

## 批次 FE-07 · Diff 全入口与跨文件导航结果

- 已完整分段读取 DiffPanel.tsx 2705、DiffPanel.test.tsx 2142、ChangesFileNavigation.tsx 467、review-viewed-state.ts 181、changes-panel.ts 123、openWorkspaceFolder.ts 99 行，共新增 6 个全读文件。DiffPanel.test.tsx 的 181–380 首次输出与报告拼接后截断，已单独重新读取该完整区间。测试均只读未运行。
- hooks/useDesktopEvents.ts 只读取 715–765、930–973，为 partial，不冒领全读。当前累计 61 个完整读取文件，EditorPanel 与 useDesktopEvents 两个 partial；完整阅读仍不表示全部参考已比较。
- Diff 当前/历史/审批/独立文件工作区入口、文件展开/跳转/已查看、快照与暂存/放弃确认、全文上下文、批注、富媒体路由都已读。追加 FE008/009 同根因在 Diff 的实际消费位置；FE010 记录跨文件片段不读取及错误 read 分类，归旧 W11UI-23 子场景。
- 原版 47609 的 J → workspaceFiles.read → code preview/range highlight、referenceType 动态过滤已追实。该原版筛选仅对 references 且实际存在多类时启用；旧报告单凭 i18n 列出五类不能证明每种语言都应有五个固定按钮。
- 仍待核实：Diff 左侧旧版本行被送当前磁盘全文；review 深链 side 被映射为 staged/unstaged，查找 data-line/data-diff-side 与实际 data-diff-line-number/data-diff-line-side 不一致；standalone viewed scope 含 refresh/version 导致刷新丢已查看；ChangedFilesTree 全部文件只做一次根树读取及缓存失效。需要真实参考消费者与旧账去重后才登记，当前不计新确认。
- 已在现装 659530 字符114100–117000 读到持久化 viewed key 基于 hostConfig.id/path，未含刷新序号；旧 W6FE1-11 标为完成，下一步继续实际 revision 比较及 UI 消费。只读取该片段，不将整个原版 bundle 计完整。
- 主审第二批提交期间本域保持只读；收到 HEAD 5d45a99c 解冻后才开始写本批 output。无产品修改、测试/构建、暂存/提交或分支操作。

## 批次 FE-08 · 已查看状态身份与 PR 深链真实定位

- 新增5个全读：changes-file-matcher.ts24、其测试62、changed-files-tree.ts54、ChangesFileNavigation.css174、ChangesFileNavigation.test.tsx236。全部参考比较未完成；测试只读未运行。累计66个完整阅读文件，新增的protocol/workspace.ts与hooks/useDesktopEvents.test.tsx仍为partial，不计全文。
- FE011确认原版branch viewed的持久身份与revision消费者；独立Changes把refresh/version当存储身份，补W6FE1-11未验收调用方。原版只branch显示Viewed，因此确认触发场景限定此分支，不凭泛化UI名称扩大结论。
- FE012追实原版Markdown解析yJ85→点击L→G0GT打开对应PR快照→JuDr按side定位/高亮。旧main路由片段只找到code-review，不能把未命中当成review不存在；最终在实际webview消费者定位。跨域desktop/deep-link710–740只读；useDesktopEvents.test仅880–916。
- 本地protocol/workspace.ts实际读取285–395；后端service.py60–102、api.py340–388、executor_editor.py280–335只读跟踪tree生产，不冒领其他域全量覆盖。确认/tree只返回单层条目，前端normalize给子目录children=[]，ChangedFilesTree再将无children目录丢弃，全部文件树只剩根层及changed项。尚待原版实际全树目录加载消费者和旧W8FE1-21去重，暂不登记确认issue。
- 原版386666的yQ1y字符28900–35100已见Changed/All是同树分区及展开回调，不能仅凭旧报告称“两个标签切换”等同1:1。继续追传入treeProps.paths及onExpandedPathsChange的实际入口，避免重复旧报告仅靠i18n的推断。
- 本批仅本域output，记录读取时SHA。未改产品、未构建/测试或操作Git；当前仍有绝大多数前端文件和参考反向功能待核。

### FE-08 覆盖记录补齐

- 承接后补齐上述 5 个全读与 2 个局部文件的 JSONL，共 71 条记录、70 个唯一文件：65 read-not-compared、1 compared、4 partial，即 66 个完整阅读文件；2166 项清单仍有 2096 项无阅读记录。
- FE-08 的读取范围沿用上批真实日志，补录哈希采集于本次承接，未保留上批即时哈希，不将本次哈希冒充原读取时字节证明。补录前核对既有 63 个唯一文件当前哈希均与已记录值相同。
- 继续仅修改本域审计目录；产品源码、测试与 Git 操作保持只读。


## 批次 FE-09 · “全部文件”目录展开实际消费者

- 从原版47028的WorkspaceFileTreeContent追到VPAs目录状态、ieee根/展开目录query与NS0d.listDirectory，核对yQ1y的Changed/All树分区；原版独立ReviewFileTree明确showAllFiles=false，纠正旧报告仅凭i18n称顶部模式切换的描述。
- FE013登记W8FE1-21部分重开：本地All只读根层/tree，目录children=[]被flatten丢弃，未变更嵌套文件不可达；会话/独立两个当前入口均受影响。测试未传workspaceRoot，不覆盖这个生产请求分支；全部只读未运行。
- 本批主要是参考消费者与已读调用链复核，没有新增全读文件。局部跨域backend/service.py67–108、api.py340–389、executor_editor.py280–338只读。本批追加3条既有文件的新对照记录；覆盖统计为74记录/70唯一、66完整、4 partial，前端2166项中2096尚无记录。
- 待核队列仍包括PDF长文档/缩略图、选区回跳owner、左侧旧版本LSP导航、制品图库重连分页与正文之外其余前端文件。主审另在复核FE010–012；本域只新增本域审计，不修改产品或运行Git写操作。


## 批次 FE-10 · 预览生命周期、引用与 PDF 长文档

- 主审第三批提交冻结期间仅阅读；58559232提交后解冻补录18个完整文件，读取时哈希保存在会话内，落档前逐个复算均未变化。新增GitDiffMediaPreview73、DiffPdfPreview.test198、GitDiffMediaPreview.test229、previewEvents283及测试558、openAttachmentPreview.test379、previewRequestScope.test61、archivedPreviewStore153、git-review-selection102及测试43、MessageQuote50、message-quote.css80、DiffHoverPreview110、preview-types212、conversationBrowserPreview.chain.test120、preview-server-actions87及测试109、openWebInBrowser290。
- 全部新增文件仍read-not-compared，测试仅审设计和作用域边界，未执行。浏览器pending请求/后台页面、重放preview生命周期、归档只读加载、引用与hover入口已读，参考消费者全分支还未对齐。文件读取请求已有取消与owner机制不能替代另一路LSP的时序验收。
- FE014确认原版PdfPreviewPanel→oaDD以真实numPages生成全页缩略图；本地硬截120页使长文档后半部分无法通过缩略图到达。仅重开W10APP14普通PDF子场景，不误报正文不可读，也未用普通PDF参考替代Diff60个数字按钮的参考。
- 新完整记录18条并为PdfAttachmentPreview及测试补2条对照续证；当前94记录/88唯一：83 read-not-compared、1 compared、4 partial，即84完整阅读；2166清单仍2078项无记录。完整读过不等于参考对照全部完成。
- 文件/PDF引用回跳仍只保存文件名/路径而未保存完整source owner的线索，正在核原版实际点击消费者与旧Gate83b验收，未先算新确认问题。PDF布局、Diff旧侧导航及制品重连分页仍待继续。
- 本批仍只写本域审计；未修改产品、运行测试/构建、暂存/提交或切分支。

## 批次 FE-11 · Diff 批注和批量评审状态

- 完整读取 DiffAnnotations442、diff-comments104、diff-comment-storage230、diff-comment-lines131、其测试54、diff-comments.test77、diff-comment-storage.test182、conversation-pr-links281，共8个新全读文件。分段读取发生在压缩前，哈希在承接时采集，不将补录哈希冒充读取当时字节证明。
- 所有新增仍read-not-compared，测试只读未运行。发现批量评审键只保存在内存、提交清键并聚焦composer，而comments提前全量进入composer的待核线索；需要原版真实调用方确认本地/PR场景后才能登记，当前未计确认issue。Composer仅关键词命中不计完整阅读。
- 当前102记录/96唯一：91 read-not-compared、1 compared、4 partial；完整阅读92，2166清单中2070项尚无记录。完整读过不等于全部参考已对照。
- 主审新增委托搜索调用链：接着全文读取ChatSearch、useConversationSearch、conversation-search与SpotlightPage，追现装搜索source及真实导航consumer。产品代码与Git写操作仍不触碰。

## 批次 FE-12 · 历史搜索结果到查找栏导航

- 新增完整阅读ChatSearch1178、useConversationSearch100、protocol/conversation-search45、SpotlightPage735、ChatSearch.history.test982、revealConversationMessage128，共6文件。测试输出曾在796–800截断，已重新读取790–805；所有测试只读未运行。
- 真实参考追到conversation persisted-search → iaTG合并结果/具体命中ensureVisible → UuVq注册 → TwSq上下项/水合 → FindBar Enter/按钮/计数。FE015确认本地仅8条历史按钮、主导航只含DOM结果的旧FE8-05未闭环子场景。
- 纠正初始候选：原版也仅首次limit250并把nextCursor当capped，且没用snippetMatchRange渲染列表；未续cursor或纯文本snippet不能据此报UI差异。后端UTF-16、Markdown、cursor query绑定由主审另审，不重复。
- Spotlight真实入口仅当前REST/useConversationSearch，chats列表截30且未消费hasMore/loadMore/error/retry；尚需原版全局搜索实际consumer核实，暂未登记新确认。desktop提供worker参考路径/SHA和局部已读边界，多host合并与webview入口继续追。
- 当前108记录/102唯一：97 read-not-compared、1 compared、4 partial；98完整，2166项中2064尚无记录。所有新全读保持read-not-compared，不能把单一已核分支当整文件完成。仅写本域output，无产品修改或测试/构建/Git写操作。

## 批次 FE-13 · 全局搜索入口续查（提交冻结前小批次）

- 完整读取ChatSearch.css、spotlight-store.ts；desktop/runtime.ts仅读1388–1460，标partial。既有全读App的236/255入口重新核对，确认独立Spotlight及全局overlay均挂真实SpotlightPage。
- 全局搜索仍待原版剩余入口核验，未新增issue。已读原版app.asar chat-search-worker字符805900–815500，确认Lm按hosts生成多lane、Ll按host/thread键聚合；webview864字符43200–52500真实appServices.chatSearch.open/stream、loadMore、retry已追到，命令菜单caller继续只读。此处仅记录已读参考范围，不表示worker全部已审。
- 当前111记录/105唯一：99 read-not-compared、1 compared、5 partial，100个完整阅读；2166项中2061尚无记录。确认前端问题15项均未修复，本批没有新增确认。
- 收到主审第四批提交冻结后，到本小批次为止停止审计文件写入；继续阅读以会话内记录保存，主审解冻后再核SHA补档。产品代码、测试/构建、Git写操作保持只读。

## 批次 FE-14 · 多 Host 搜索服务到菜单、Spotlight 分页状态

- 主审第四批c9d94d17解冻后补录冻结期间全读4文件：useConversationSearch.test142、SpotlightPage.css280、threadCatalogSync225、CommandPalette1450；CommandPalette.test仅790–920为partial。读取时SHA保存在会话内，补录前全部复算一致。测试只读未运行。
- FE016追实原版菜单qIcE.ql → 所有可用hosts → appServices.chatSearch.open/search/read → 常驻worker多lane聚合 → 结果选择保留hostId。本地Spotlight与CommandPalette均只调用当前session REST，原报告50要求的前端consumer在Gate100b只核到preload仍未闭合，按WORKER01/W8DT1-06续证。
- FE017限定Spotlight自己的结果/分页/错误消费者：截30且无loadMore/error/retry。已全文确认CommandPalette1372有分页、1436有错误，不把这一入口混报；单会话Find的原版250上限也不拿来替代全局Chats分页参考。
- 跨域desktop/preload458–480、ipc-handlers1260–1315只读，不冒领完整coverage。当前原版early-bootstrap仅3672594–3679000、chat-search-worker805900–815500/824969–825500及标题清洗815500–825500读取；巨型bundle没有全部阅读。主审待复核FE016/017。
- 当前124记录/110唯一：103 read-not-compared、1 compared、6 partial，即104完整，2056项无记录。完整读过仍不是全面对照；前端确认17个子问题均未修复。
- 下一队列：Diff批量评审原参考212937的真实调用方已证明是PR账号/待提交review；需继续核MiniCode PR consumer，不能把旧报告单凭Start your review文案的本地Diff改法当作参考事实。尚未登记新issue。仅本域output，未改产品或执行测试/构建/Git写操作。

## 批次 FE-15 · PR/MR 实际协作动作与目标身份

- 新增7个全文读取文件：CodeReviewPage1251、PullRequestWorkflowWidgets713、protocol/code-review22、code-review-types44、workspace-prs337、lib/code-review-navigation352、CodeReview.chain.test274。全部分段输出读取，读取时SHA存会话，落档前复算7份均一致。测试只读未执行；4个大业务文件只对已追实子链比较，不标整文件compared。
- FE018记录远程评论编辑/删除/回复只更新React state；真实参考212937的rK与delete消费者一路进入461191的N6Z5、gh-pr-comment/update和GitLab真实API。回复协议/后端已有能力但UI未复用，正控普通发新评论与Resolve有请求，不混报整套评论都不可用。
- FE019记录GitLab synthetic详情把写操作送到当前workspace GitHub同编号PR，源码级确认目标身份丢失、合并资格放行与实际gh cwd消费者。触发条件明确限制本地GitHub同编号存在且权限/保护允许；未执行远程写或真实合并。两项均按旧W8FE1-01/W11SET02验收子范围续证，主审另独立复核。
- 纠正原先批量评论候选边界：原版Start your review来自PR账号和pending review，不能仅凭文案主张本地Diff也应同样操作。本地Diff batch状态线索尚未作为新issue；PR pending草稿持久化、行锚点、Head变更与Linked Chat实际执行仍在继续核实。
- 只读跨域github_service.py35–90、117–180、393–427、490–540、640–790、860–940，以及api980–1025/1100–1215；不冒领这些后端文件完整coverage。原版bundle只读212937字符345400–349250/366000–368200/413500–419400和461191字符23800–24900/36900–40000/40400–48000/55000–58250等已输出片段，没有完整阅读巨型bundle。
- 本批追加7条coverage后131记录/117唯一：110 read-not-compared、1 compared、6 partial，即111完整阅读，2166清单中2049项无记录。前端已登记19个子问题；仍不宣称覆盖完成。用户后续明确要求记录issue，故只写本域审计目录，产品代码、测试/构建、暂存/提交与分支操作保持只读。

## 批次 FE-16 · PR Review Head、文件锚点与受控请求捕获

- 新增完整读取PullRequestsModal729、其CSS444、CodeReviewPage.css741；分段输出完整，SHA存会话并在落档前复核。弹窗列表有request seq/abort与详情abort正控，不能把CodeReviewPage的请求/目标缺口泛化到所有PR入口。两个CSS尚未同状态实拍或逐样式原版对照，保持read-not-compared。
- FE020追到原版webview expectedHeadRevision → app.asar worker实际gh-pr-submit-review，确认提交前读Head与commit_id；当前普通审批branch丢clean_sha。FE021独立记录UI文件评论没有line，生产backend降为summary并丢path；不是把已有inline API能力当UI闭环。两项归旧W11SET02验收子范围。
- 两个可重复的受控探针及JSON只写本目录：Python AST原样production提交函数/validator配命令记录桩，验证A/B SHA生成相同Approve、UI path-only评论失去锚点、line正控保留commit_id；Node内存转译production navigation/protocol+原样synthetic/onMerge片段，复现GitLabB/17变成workspace GitHubA/17 HTTP目标。所有HTTP/gh皆内存捕获，无真实网络、远端写、shell、应用导入或完整UI运行。Python首次因系统3.9类型注解执行失败，补用原源码future annotations语义后通过，没有把首轮失败称为产品错误。
- 新读原版worker仅字符743700–744300/746100–747700/1102500–1104350；webview461191仅54000–55000等明确片段。FE019补主进程ho账号host与PR身份检查证据，不将worker整文件计已读。后端github_service.py340–393新增局部读取，未碰主审域coverage。
- 本批追加3个新全读及4个既有消费者续证后138记录/120唯一：113 read-not-compared、1 compared、6 partial，114完整阅读，2166中2046无记录。前端21个子问题均未修复。下一队列继续真实PR pending review持久化与Linked Chat/RPC调用；产品未改，无测试套件/构建/Git写操作。

## 批次 FE-17 · 待提交 PR 评论生命周期与关联聊天实际执行

- 第五批提交冻结期间仅继续只读；主审确认8d0e085解冻后才补本域日志与issue。保留用户后续明确授权：逐文件、真实调用链对照并记录issue；产品只读，只有本域审计可写。未执行Git写操作。
- FE022追实原版Start your review → rW pending → 实际diff位置/rh → gh-pr-comment → hs/hl远程GraphQL pending review创建/读取，确认本地React state草稿在切换PR或卸载时丢失。限定PR pending生命周期，不把本地Git Diff的其他评论语义混入。原版212937新读字符336400–340300、380620–382946及rh调用邻域；worker741000–746100/1102394–1105894只读片段。
- FE023追实原版关联聊天新建与继续分支。纠正跨上下文摘要的模块别名：q.CodexComposerAdapter来自Tqg2，而非旁边的uEYj。读取948044的19500–26500/35000–48000（先前冻结期范围，重要消费37800–44300重核）、333642的3400–4500/17100–19800/24600–28600、852088的527670–541000、992177的6258–14500，实际到runtime.startConversation与first-turn/持久thread绑定。没有把bundle检索/局部片段声称全文件已读。
- 新增2个完整阅读：review-history.ts184与review-history.test.ts179；前者完整读取历史turn归属、工具patch/权威聚合与deferred投影，后者只阅读测试设计，未执行。原版历史分支尚未全面反查，两项保持read-not-compared。本轮重核CodeReviewPage/App/CodeReview.chain.test既有完整读取SHA一致，再补本批具体消费证据。
- 本批coverage已追加2个新全读及3个既有消费者续证，143记录/122唯一：115 read-not-compared、1 compared、6 partial，即116完整阅读，2166项中2044项仍无记录。前端登记23处未修复子问题；全量覆盖远未完成，不将全读等同compared。下一队列继续SideChatPanel/openSideChat、Review历史实际参考及PR文件Diff消费。

## 批次 FE-18 · SideChat 生命周期、实际提交与斜杠菜单回执

- 完整阅读7文件：openSideChat519、SideChatPanel1040、SideChatPanel.css208、SideChatPanel.admission.chain.test392、SideChatPanel.test906、runtime-commands583、sendChatMessage877。均按连续分段完整输出，测试仅阅读未运行，SHA读后采集并在入账时复核。SideChat真实创建/恢复/关闭/失败保留、父归属、队列、附件/富文本、审批替换、滚动、查找、模型设置及实际提交消费已逐行读；参考尚未全部反查，保持read-not-compared。
- FE024限定菜单execute入口的迟到清新草稿，普通submit已有capturedInput保护。原版真实Compact注册→SmSR菜单select→yJ3w同步清suggestion→runtime.compactThread已追实；另读/rename匹配当前文本及失败恢复作为正控。受控探针原样提取production handler和ASAR yJ3w，以内存transport/editor复现两边时序；未运行React/UI、后台compact或模型，不把fragment探针冒充端到端。
- 参考新读852088@232800–234900、430100–441000及380007等gw邻域、333642@19800–24650、391101@74816–81500、220329@42744邻域/44520–46620/116333–122333、346082@124908–132908、47960@73983–81983、148321@6651–8551。全包关键词搜索只用于定位；部分广泛命中输出被截断，不计完整；上面引用的关键consumer都已单独完整读到。原版巨型bundle不标全读。codex-src仅搜索了TUI composer位置，未把搜索命中记成阅读或桌面行为依据。
- 排除首次侧聊Parent chat前缀候选：主审追实sendChatMessage573–577同时发送原display_content，dispatcher1804–1811保留该字段、2140–2145读取slash_input且只要求content.endsWith，2199–2273实际dispatch_slash，不要求content以/开头；因此不登记issue。过期重建只携带plain draft、context owner等其他线索尚待参考和旧账核对。
- 本批已追加7个全读记录至coverage，共150记录/129唯一：122 read-not-compared、1 compared、6 partial，即123完整阅读；2166项中2037项仍无记录。前端确认24处，仍未修复。全部仅本域output写入；产品代码、Git、构建和测试套件无写操作。继续后续参考消费者与剩余文件，不宣称全量覆盖。

## 批次 FE-19 · 附件展开异步归属与输入文档实际消费

- 第六批冻结期间仅只读；主审提交c15514c8解冻后核目录/分支/HEAD/暂存区，才补本域审计。新增16个完整阅读：contextPayload267及测试244、workspace-owner135、ws-outbox240、imagePreparation91及测试83、AttachmentStrip334及测试297、pastedText127、ComposerTextarea468、composer-prompt-input68、composer-drafts480、composer-slice324、rich-composer-document546、RichComposerEditor1187、inputSelection21。均连续分段完整输出，未执行测试套件；SHA读取后保存在会话并落档前逐个复算一致。富文本/存储全读仍不是原版所有分支比较完成。
- FE025追实重载new File→异步读取→全局insert-text当前owner→移除原附件的消费链，确认切会话或删除后迟到插入；主Composer只阅读2035–2075，登记partial，AST提取handler不冒充全文件阅读。受控探针精确执行本地四个函数与原版实际callback，内存fixture对比正常/切owner/删除/generation/scope cleanup，结果和边界落在probe_pasted_text_owner.cjs/.json；没有真实应用store、IndexedDB、网络或UI挂载。
- 参考新读852088字符487500–490500、491900–493700、400000–400600/408200–408900/481000–481350及514000–514500局部入口，579325字符60600–63500最终editor消费者；关键async callback492224–493053以AST精确提取运行。其他bundle关键词查找仅定位，没有整包覆盖声明。原版新SHA与具体范围见FE025。
- SideChat其他候选边界：正常UI按workspace/parent过滤（SideChatPanel104–112、SidebarRight426–472），暂排除“直接用active-main必然串台”的推断。过期重建sM已追898327字符309600–315000→zTux117392字符9700–28000：新建保留旧tab，但本地先discard，仍需真实过期生产触发与删除失败/新建时序，暂不登记。原版重建本身没有传草稿/附件，故不能仅凭本地只复制plain draft主张差异。原版同模块多bundle开头另读151898@18553–20653、342318@17710–19810、393100@129194–131294，未全读这些bundle。
- 局部跨域读取backend/workspace/api240–300、conversation.py677–715/755–835及payload603–610用于owner/创建生产者定位；有一批755–835输出截断，不将其声称完整阅读。activityCellHelpers48–70、ExecCell55–110/191–192只为backend-core提供commandActions实际文案消费者定位，不冒领whole-file coverage；其命令路径缩短问题由backend-core域处理。
- 本批coverage追加16全读+6partial，共172记录/151唯一：138 read-not-compared、1 compared、12 partial，即139完整阅读；2166项中2015项尚无记录。前端已登记25处未修复子问题；侧聊选区、恢复格式/undo以及重建删除均为待核，未混入FE025。产品未修改、无Git写操作/构建/测试套件；继续后续文件与参考反向功能。

## 批次 FE-20 · 引用跨工作区输入链与可视化交叉复核

- 按第六批解冻后既有授权，仅写本域审计；HEAD仍为c15514c8、暂存区空。新增11个全文读过文件：composer-references98、contextReferenceActions65、workspace-search.test63、ActionChipRegion180、ComposerReferenceIcon25、editUserMessage215、rich-composer-document.test270、contextReferenceActions.test105、workspace-request-path33、format-bytes7、workspace-path122；另完整重读已登记media-types119。分段输出未截断，SHA读取后保存并入账前逐一复算；所有测试只读未运行。
- 跨工作区原生附件候选补到真实producer：Composer2020的@文件引用包含workspaceRoot；rich schema66–71序列化/解析完整reference属性，安装版ProseMirror实际copy input649–661及clipboard18–20/83–93使用同一schema，所以从A复制到B的普通富文本粘贴保留A。当前contextPayload79–103有意不带fetchOwner，但appendWorkspaceOwner默认参数33将undefined又变成活跃B会话；backend/api294–298在有执行环境时拒绝source root与B owner不匹配。FileViewerPanel643/DiffPanel1435其实为LSP参数，不能误当引用producer；Composer2703拖放也不保留root，不拿它证明这个分支。
- 保存候选受控证据probe_cross_workspace_reference.cjs/.json：实际schema和PM DOM序列化/解析、实际contextPayload/owner/path/media/image准备模块，捕获A根+B会话的真实请求构造，同根正控正常。409仅是按已读后端分支构造的内存响应，未启动HTTP或真实环境；没有挂载Composer或访问系统剪贴板。原版addedFiles/fileAttachments/imageAttachments在提交处语义分离，现阶段不能直接推断“file mention必定转native图片”，因此不给该候选分配issue ID或将旧W5FE1-03重开；候选探针不是确认issue。
- 现装原版新读579325字符32700–34400、60400–63600，400187字符2177600–2180800、2186600–2190600、4792000–4802400、4927500–4935500，298629字符15000–24100，以及852088字符473000–476000/490500–491900/519000–522000/380000–386700/436000–436700/440000–440800/530500–534900。其中td7D路径mention与LnAF原生图片是不同consumer，未把bundle检索当整包已读；codex-rs一次宽关键词搜索输出截断且含生成提示正文，仅用于定位，没有阅读覆盖声明。
- 对主审SVC011只读交叉复核了真实nativeTemplate_b→host93→controller217–255及saveVisualizationInteraction定义无生产调用，确认variants结构被丢；不在前端重报。旧报告69:100/108只明确Design Tweak摘要/应用，未明确carousel selectedVariants被动持久化，建议分类“旧功能遗漏验收分支”并关联W11UI05，不能仅据摘要条PASS把同一验收判为重开。主审已收到证据与去重边界。
- coverage新增12全读记录和9局部记录后共193记录/170唯一：149 read-not-compared、1 compared、20 partial，即150完整阅读；2166项中1996项没有记录。新增局部包括Composer、useWebSocket、QuickOpen及SVC011所需6个可视化文件。前端确认问题仍25项，未修复；所有产品源码、Git、构建/测试套件均未改动或执行。

## 批次 FE-21 · 同owner粘贴展开的实际编辑器历史与选区

- 新完整读取composer-edit-history47行，SHA已复核；重核先前完整文件AttachmentStrip/RichComposerEditor/composer-slice的相关真实消费者，Composer仅追加2890–2940挂载范围，不将局部升级为完整。现有history键盘与桌面路由直接调用当前state的undo，旧W7FE2-01短路已不存在，不能重报旧问题。
- FE026确认展开正常完成时setDraft清richDraft、实际layout effect以EditorState.create重新初始化，导致此前Undo消失、实际caret到全文末尾。探针精确执行本地三callback及现装579325字符60873–61094/61094–62430两个editor方法，两端相同plain-mode ProseMirror输入、选区与history；本地1→0且undo失败，原版1→2并可恢复原文。新探针/JSON均在本域，边界写明插件工厂仅保留history、没有React/UI/真实store或网络，格式损失与侧聊append候选未并入。
- 旧报告65:145/Gate126:39只验展开，AttachmentStrip.test仅事件/移除。FE026归旧功能遗漏编辑事务分支，与FE025 owner/取消不同触发和根因；主审待独立复核。前端现26处确认，产品均未修。
- 追加1全读+4已有消费者记录后198记录/171唯一：150 read-not-compared、1 compared、20 partial，151个完整读取；2166项中1995项没有记录，参考全面对照仍远未完成。未改产品、未执行Git写操作/构建/测试套件。

## 批次 FE-22 · 添加菜单全文、会话引用提交边界与目标模式交叉核对

- 第七批0f19bd10解冻后核对目录/分支/HEAD与暂存区，补冻结期间全读ComposerAddMenu115、rich-composer-format365、workbenchContextSources325（三者保存SHA均复算一致）；续完ComposerAddMenu.chain.test176–580（1–175此前已读，哈希在续读结束采集，不冒称此前字节证明）。新增全文useComposerPlugins59及测试85、MenuOverlay1020、ThreadReferencePicker233、thread-references322、settings-host86、ComposerTipsBanner298、send-state16，共12个新全读文件。所有测试仅阅读设计，未运行测试套件。
- FE027确认引用提交不捕获快照且准入完成全组清理：准备阶段粘贴B混入已经发送的first body；准入等待阶段新增B未发送却被旧成功回执清除。探针原样提取三个实际callback及完整引用模块，以延迟附件/准入fixture运行，并执行原版getter/调用点属性/ms作捕获正控。第一轮探针封装编译语法错误后已修好，未将脚本失败当产品缺陷；没有React、live store、真实剪贴板/WS/模型。与FE024侧聊命令草稿、FE025附件恢复owner分开，归旧W10APP03的独立引用提交分支。
- 原版新增精读852088字符308094–308564、380007–382000、432000–451819及579325字符52801–53035，真实捕获数组→异步归一化→context与一次释放/清理已接通；未声称整包已读。另纠正旧报告61的参考误读：旧111385字符195000–202000（已读）与现装433422字符181000–187200/969264字符42500–48000的k3jg是本地thread://引用补environmentId，readThread失败仍保留引用，不是“粘贴有效性门禁”。现装47960@59544邻域的readThread只异步补标题；不据旧报告误述登记无效深链问题。
- 跨域给主审SVC012独立复核：setAgentMode193–228不清activeGoal，正常submit/deriveSendState不排除Plan+activeGoal；FooterRow458–468清goal失败仅toast而Plan切换仍继续。收窄TipsBanner：实际Composer2735只在emptyConversation且非streaming挂载，不能用于普通已有历史goal聊天触发。仅提供证据给主审，不在FE重复登记根的目标问题。
- workbenchContextSources终端owner/failure fallback、会话引用Host导航、格式菜单等仍为待核；有实际本地线索不等于已证实原版差异。跨工作区原生附件候选仍未登记，继续保留此前明确边界。
- 本批共追加19记录后217记录/185唯一：162 read-not-compared、1 compared、22 partial，即163个完整读过，2166项中1981项仍没有记录。入账时184份哈希全部匹配，最后追加的测试局部亦记录当前SHA，read范围有效；git diff --check通过。前端现27处未修子问题，FE027待主审独立复核。仅本域output写入，产品与Git无写操作，无测试套件/构建。


## 批次 FE-23 · 模型设置真实回执、官方账号推理强度与选择菜单

- 延续第七批解冻授权，核目录/分支/HEAD与暂存区后只写本域审计。新增7份完整阅读：composer-suggestion-match382、mentionCache15、FooterRow1458、serviceTierState128、AppshotsBridge198、useOfficialAgentSelection158、ModelPickerMenu785；FooterRow从既有partial升级，全文均为先前连续分段输出，7份SHA入账前逐个复算一致。另两份现有测试只登记已实际读取的成功通知/新草稿模型分组局部，不把截断输出计完整。
- 官方账号effort失败候选已沿真实调用链追实：Footer switchEffort调用hook.select，而select丢弃mutate的false；Footer无条件accepted=true，displayedEffort在authoritative仍旧值时不清。真实模型按钮/滑块未因isStreaming禁用，但hook blocked提前返回。已有测试W6FE2-06只验证成功通知同步，非此失败分支；审计总账agent交叉确认未覆盖。
- 原版实际链852088字符260000–271000 → 79584的sU9s50493–53500 → 32118的yxal63285–85000 → 133982的Eklu70314–71281；相应哈希留在探针及会话。Eklu失败后清pending/inflight overlay并返回false；yxal消费overlay空值后回权威设置。只读这些巨型bundle片段，未冒领整包阅读。官方账号入口是项目扩展，本次只比较共有的模型设置失败/显示语义。
- probe_official_effort_failure.cjs/.json原样提取本地mutate/select/switchEffort/display/effect及原版Eklu整模块；fixture HTTP和atom底层，验证本地HTTP失败与streaming blocked显示high、实际low，成功正控一致；原版false/throw都清overlay、显示low，成功high。首次运行通过；无React挂载、真实账号/HTTP/模型操作，没有把片段执行称端到端。候选等待主审独立复核，暂不提前编issue号。
- 只读跨域routes_official_conversations.py109–144确认PATCH在active turn/账号不可用/模型失效时可409/422且写store之前拒绝；未对整个后端文件申报coverage。Appshot owner与service tier草稿范围线索仍需真实消费者与参考，不登记issue。
- 本批追加9条coverage后226记录/193唯一：169 read-not-compared、1 compared、23 partial，即170完整阅读；2166清单中1973项仍无记录。已确认issue仍27项，未修复；产品源码未改，无Git写、构建或测试套件。全量覆盖仍未完成。


## 批次 FE-24 · 排队消息真实编辑/撤销消费者与输入历史

- 新增8份全文阅读：QueuedMessageList623、queued-message-edit424、queued-message-undo130、prompt-history214、PromptHistoryOverlay118、prompt-history.test100、submittedDraftClaim56与test40。分段完整输出；queued-message-edit340–385补读首轮截断缺口；8份SHA采集与入账复核一致。只读测试，不运行测试套件。登记read-not-compared，未将局部真实链对照冒充整文件通过。
- 当前原版旧i5AJ职责已内联于852088字符407000–420000，读到真实remove/restore/edit、输入历史group及附件defer cleanup。redo失败清理附件疑点经本地uploads24–94引用保护复核暂排除，不因上游onFinalize调用就断言真实DELETE；未新增issue。
- 读原版SIrR于581645字符123723–128900（额外至139000输出仅为邻域），SHA 6d27c9d1fe20bb6777054a53c10d9aba32d510453ad7e4b52732d17b8dc0586b，确实从当前editor消费history与空草稿/末尾键盘门控；本地历史入口门控是待探针候选。旧W7FE1-03对话/工作区映射与20/100条细节单独核对，未混入一个泛化差异。
- 队列移到侧聊定位完整参考menu→onOpenInSideChatMessage→v3→transfer→seW7：898327字符28000–40000、852088493500–495200/523358调用点、6455962815–18000及23800–26200。645596 SHA 6841809fdd5bd71f73df31503f01f13b49e687331ffbc74b302608e9ca2337e0；原版保留context/restoreMessage并在失败还原队列。本地是否丢具体结构上下文还在受控验证，不提前登记。巨型bundle只计上述片段，未计whole-file。
- 额外跨域只读chat-slice1992–2030确认新side contextRefs初始空、backend PATCH109–144；旧测试queued-message-chain745–805/870–910与若干Composer局部只做追踪，不冒领完整阅读。上一批official effort候选等待主审复核仍未编号。
- 本批追加8条，合计234 records/201 unique：177 read-not-compared、1 compared、23 partial，即178完整阅读；2166分配中1965无记录。前端issue仍27，产品只读、仅output写、无Git写/构建/测试套件。


### FE-23b · 模型设置候选正式登记

- 主审确认FE028按P2净新遗漏登记并开始独立复核；补ISSUES及三份已读消费者续证。已有官方账号是项目扩展入口，记录共有设置回执/权威值语义，未声称原版有相同第三方账号UI。
- FE028原样双端探针首次通过、真实PATCH拒绝入口已读、ledger域确认W6FE2-06/SKL06不重复。第八批暂不纳入后续队列/历史候选；其证据继续保留待下一批。记录总数237，unique201与状态计数不变；已登记前端issue28处，均未修复。


### FE-24b · SVC013普通发送交叉核对与第八批冻结

- 根已独立复核FE028并复跑6个场景通过。另只读交叉核对根SVC013：readVisualizationPassiveContext完整18行只有定义零调用；普通Composer987–1011/1737–1770无passive context参数，完整已读sendChatMessage的options/dispatch只透传显式untrusted/mcp attachment而无passive context。根探针普通命令未附状态与本地真实消费者一致；旧W4FE1-09为缓存/注册表/iframe，W5FE1-07为陈旧sender，W3STRE10为rewind去重键，未将这些并成新问题。root域issue与探针由root持有。
- 新增1完整阅读记录后238 records/202 unique，178 read-not-compared、1 compared、23 partial，即179完整阅读；2166中1964无记录。冻结前202份最新SHA全部一致、ranges有效，git diff --check通过。前端28 issue均未修复，产品源码未改。
- 第八批冻结：此后只读，不写任何本域审计/探针结果直至根解冻。后续候选probe_queue_sidechat_context.cjs/.json首次通过但未编issue，不纳本批；history键盘门控尚无探针。保留probe_cross_workspace_reference.cjs/.json更早候选身份。FE028 probe_official_effort_failure.cjs/.json属于已确认本批，可纳入。


## 批次 FE-25 · 队列转侧聊上下文与输入历史键盘门控

- 根第八批提交5017c391解冻后核目录/分支/HEAD、工作树与暂存区，只写本域审计。冻结期间完整阅读6份：retainedComposerInputs268、FolderFileCountTip31、folderFileCount115、ComposerTextarea.test307、FolderFileCountTip.test151、folderFileCount.test161；截断缺口分别补读retained125–215、Tip test100–151/count test1–45，6份SHA采集且入账复核一致。仅阅读测试，无测试套件执行。
- FE029按W10FW3-06部分重开：实际主Composer生成contextRefs/backendContent→队列菜单→新侧聊store→自动提交全链已读，精确callback探针确认所选文件内容/Diff评论丢失、附件与无context正控保留。原版真实菜单v3/transfer→seW7保存完整原context/restoreMessage已追实。修正探针最初comment/quote fixture为真实类型结构并使用实际diff-comments格式化，复跑通过；探针只捕获最终sendChatMessage参数，未运行真实队列/React/模型。sendChatMessage父边界仅工具引用说明，已反查不是上下文恢复。
- FE030按净新入口缺口：实际rich editor委派父键盘→Textarea首行条件→Composer recall；对原版SIrR整模块+isCursorAtEnd实际方法的隔离探针通过6类场景，本地非空草稿被旧消息替换、原版保留。空输入正控都召回，modifier/localIME正常。记录可ArrowDown恢复，不夸大永久丢失；plain string历史与hook/DOM/keymap fixture边界明确，未声称挂载UI。
- ledger域实际读旧83/83b及W10FW3-05/W9FDR-04确认FE029范围未覆盖；旧41报告/132/ W6FE1-06确认FE030不是存储或弹层问题。两个issue和probe均归第九批；此前候选工件不计第八批。原版新读范围详ISSUES，巨型bundle未全读。
- 排除folder count跨host重试候选：虽然query只捕获path、重试再次读当前bridge，ledger实读preload633→ipc1835/581–596→remote-desktop497–504，host绑定window，open另一host创建新窗口、reconnect只同host，当前无同renderer A→B入口；不以mock任意变host制造生产问题。其余retained恢复分支仍未完全原版比较。
- 本批追加16条coverage，共254 records/209 unique：184 read-not-compared、1 compared、24 partial，即185完整阅读，2166中1957项无记录。前端登记30处未修复，根尚需独立复核FE029/030。产品未改，无Git写/构建/测试套件；不声称全部覆盖。

## 批次 FE-26 · Composer 辅助入口和实时语音控制生命周期

- 继续第九批，核对目录、分支、HEAD5017c391与空暂存区。补录11个已完整阅读文件：CodeReviewMenu111、GuardianApprovalMenu58、DiffCommentAttachments62、GoalBar95、GoalLoadingIndicator9、fullAccessSafety24、ComposerHooksReviewBanner396、RealtimeComposerActions266、realtime-audio116、realtime-capture.worklet22、realtime-controller395。前10份读取过程跨压缩保存，controller本批续读211–395并重读1–210；哈希在本批完成后采集，不冒称先前读取当时字节证明。
- 全部保持read-not-compared；hooks批准异步owner、realtime入口上下文与失败回执仅待核，尚未对上原版真实消费者，不新增确认问题。不触发麦克风/原生语音/真实会话；无UI测试、构建或测试套件。
- FE25最新209唯一文件SHA及阅读范围复核全通过。本批追加11个全读后265条记录/220唯一：195 read-not-compared、1 compared、24 partial，即196完整阅读；2166份分域清单仍1946项无记录。完整阅读不等于已完整参考对照。前端登记30处未修复，FE029/030独立复核由主审负责。
- 仅本域审计目录写入；产品源码、既有WIP、Git写操作均未触碰。登记脚本首次因stdin编码识别失败在解析阶段退出，无写入；改为ASCII脚本及结构化补丁后完成登记。

## 批次 FE-27 · 首次实时语音的音色试听真实消费

- 完整读取RealtimeVoiceOnboardingModal293行并登记SHA；续读realtime-chain测试285–345只标partial、未运行。现有FooterRow与RealtimeComposerActions全读记录补实际挂载和引导分支参考。主审已独立读并重跑FE029/030通过，未将本域探针自验当作主审复验。
- FE031确认W11UI-29音色试听子项仍未闭合：本地确切按钮→振荡器只有频率不同的0.2秒三角波；实际原版引导B/H→CZ9G/ku2f的voice preview_url→i663列表/RJ8K轮播audio消费者已追通。原样本地click/tone与原版catalog selector/i663完整组件内存探针首轮通过；没有真实音频播放、麦克风、网络、React UI挂载或语音质量测评。旧170b通过的只是voice启动/Appshots参数，不覆盖试听内容。
- 原版本批已读679632字符0–15000、22000–35000及673030字符132000–145000，新增SHA见ISSUES和probe；不是整包全读。Hooks候选已读原版383534字符0–5000（按host/cwd为key重挂）与154206字符0–10000实际批准mutate、136096字符24000–29000、34597字符40500–43000；本地hook_settings_service完整只读，后端未知key/hash会拒绝，不能夸大为跨工作区信任绕过；此候选尚未登记。
- 本批新增4记录后269 records/222 unique：196 read-not-compared、1 compared、25 partial，即197完整阅读；2166清单仍1944项无记录。最新222份SHA与read_ranges复核零差异。前端登记31处未修复，FE031待主审独立复核；不宣称全部覆盖或全部消费者执行。
- 应主审第九批提交要求，本批登记完成后冻结frontend审计目录写入；仅继续只读下一组，待解冻后核SHA再补录。产品、现有WIP和Git写操作保持未触碰。

## 批次 FE-28 · 冻结期听写全链和钩子父级生命周期补录

- 主审第九批d56d9e5f提交并解冻后，核对项目目录、同一任务分支、HEAD与空暂存区。补录冻结期8份完整读取：VoiceInput337、dictation-controller920、useVoiceService44、dictation-preferences84、protocol/voice112、ChatPane638、ComposerHooksReviewBanner.css284、realtime.css4；读取结束保存的SHA全部复算一致。CSS未视觉对照，全部保持read-not-compared。
- ComposerExtendedModals仅1–440，WorkbenchShell90–150、MainSlots530–610、ui-slice790–850、HooksTab.test335–420、VoiceInput.test510–552及既有chat-slice850–965为局部，不据关键词命中冒领全读。测试仅读未运行。ChatPane最初输出截断已通过重新分段1–100、101–280、281–479、480–638补齐。
- Hooks候选核到ChatPane→Composer→Banner没有workspace key，聊天切换实际更新workingDirectory；原版383534的ComposerHookReview按[host,cwd] key重挂。后端discovery558–564的项目key包含source_path，hook_settings_service未知key/hash均拒绝，因此旧snapshot只能先登记为UI owner候选，不能称跨项目信任写入。本批未新登记issue。
- 听写lastTranscript候选暂不认定：旧170明确要求保留上次转写字幕，VoiceInput测试510–552也明确验证权限错误中重插上次文字。已读原版132120字符22000–28000的tVIY recovery、730238字符52000–59000、852088字符502000–506000；仍需区分原版当前recording恢复与历史字幕功能，不能单凭未清零报错。
- 本批追加15记录后284 records/236 unique：204 read-not-compared、1 compared、31 partial，即205完整阅读；2166清单仍1930项无记录。前端31处未修，FE031主审独立复核通过。只写本域审计，无产品改动、Git写、构建或测试套件。

## 批次 FE-29 · 钩子审查实际工作区生命周期复现

- FE032登记旧W11UI-10遗漏的workspace生命周期：A→B加载窗口仍可新开旧A审查并用B root提交A key；旧A审批回执也会暂时替换已显示的B pending。生产后端真实coroutine未知key拒绝、0 writes，明确不主张信任绕过或永久隐藏。
- 本地完整Banner使用内存React hook/memo/JSX/fetch fixture执行，原版完整W3Gk模块只执行导出ComposerHookReview得到实际[host,cwd] key，原版XrsZ批准consumer已读。父级ChatModeShell/ChatPane/Composer无owner key、store聊天切root真实可达；没有React DOM、远端请求、设置写入、Hook执行或截图。探针初轮fixture useCallback上下文错误已修正，最终两时序及GET恢复正控通过。主审已收到待独立复核。
- 持续主清单阅读：ComposerExtendedModals续读441–840，合计仅1–840/1642，保持partial；其余802行未冒领全读。审批参考新增完整W3Gk执行边界73–2707；已有154206字符0–10000真实dialog读范围未扩为整包。
- 本批8条既有文件续证后292 records/236 unique：204 read-not-compared、1 compared、31 partial，205完整、1930无记录；最新236份SHA/ranges全部通过。前端登记32处未修。仅本域output写入，无产品修改、Git写、测试套件或构建。

## 批次 FE-30 · Composer 扩展面板和项目目标全文

- ComposerExtendedModals续完841–1642，连同既有1–840升级为完整阅读；完整读取ProjectScopePicker643、EffortTrackEffects281、PromptHistoryOverlay118，其中PromptHistoryOverlay为既有文件重读，四份SHA均已保存。全为read-not-compared，shader未实渲染对比，不以源码存在冒领视觉验收。
- memory卡当前thread显示/回执是待核：前端已存conversation.memoryMode但卡只从global/draft初始化；原版852088字符255000–264000真实dY会读thread atom且失败回滚，仍需atom真实上游producer及隔离探针。生成中后端可能拒绝的源码已读，但尚未登记issue；useMemories锁定/状态是另分支，未把关键词相近当作同一完整验证。
- 项目目标、草图导出、SSH诊断、提示条实际入口均已读，后续比较仍继续。已知设置页/旧报告验收只作为去重线索，需匹配当前真实消费者。
- 本批4记录后296 records/238 unique：207 read-not-compared、1 compared、30 partial，即208完整阅读；2166清单仍1928项无记录。前端32处未修，FE032由主审独立复核中。产品与Git写操作不变，无构建/测试套件。

### FE-30b · 第十批冻结与已读消费者补录

- 主审独立读取并复跑FE032通过；范围保持旧快照、无效审批与短暂隐藏，明确无跨工作区信任绕过、无永久隐藏。ISSUES状态已补齐，前端登记32处均未修复。
- 补录已读sessionEvents280–325、noticeEvents115–159、Composer2135–2162/2270–2315、types1545–1572、chat-slice1000–1040、Composer.test1505–1570及runtime-commands460–525；后者确认/memories实际事件producer。保留历史ranges，全部仅局部阅读，memory候选尚无定项。noticeEvents原读取请求到165而文件止于159，登记脚本有效范围检查拦下后按真实159修正；先成功的一条sessionEvents保留，未重复计数。
- 本批7记录后303 records/242 unique：207 read-not-compared、1 compared、34 partial，即208完整阅读；2166分配清单仍1924项无记录。FE30时238份最新SHA/ranges先复核无误；本批冻结前复核最新242份和diff格式。
- 按主审要求，此记录后冻结frontend/所有写入含probe结果，只读下一组，未落盘的新读取不计上述覆盖。仅本域output写入，无产品、WIP或Git写操作，无构建/测试套件。

## 批次 FE-31 · 接续第十批，记忆卡权威值与草稿生命周期全文

- 新会话接续原目标，主审重新授权本域写入；核对项目目录、任务分支、HEAD ef054c79与空暂存区，保护既有产品WIP/旧账。先恢复FE30b状态与候选，未把旧摘要计为新全文阅读。
- FE033将旧W11UI-14的当前会话值/失败结算子项重开：完整实际卡片+outbox、真实后端handler/helper/parse与active asyncio task受控probe首轮通过；原版dY/fj7z完整实际模块内存执行，创建种子真正调用点也已读。初始权威disabled却显示enabled；断连返回false、运行中拒绝0写入后，卡/全局localStorage依旧显示disabled而真实enabled。原版按thread读、失败回滚/成功保留及本地草稿正控通过。没有端到端WS/用户会话/真实UI，后端回执分离验证，边界详ISSUES和probe。等待主审独立复核。
- 新完整阅读conversation-drafts760行（四段连续1–200/201–400/401–580/581–760），noticeEvents159行由partial升级全文。覆盖草稿创建/复用、模型异步选择、偏好、删除/收养、materialize幂等、创建后激活、失败恢复与元数据转移；尚未逐分支对照参考，均read-not-compared。其它新增读取仅实际行范围合并，ws-outbox/ComposerExtended既有全文不重复计数，backend两文件只partial。
- 读旧69:211–225、150b和162真实验收范围去重；不重开草稿use_memories已修接线。原版现装852088字符256634–263158/534500–539000、337991162235–162556；只记实际模块/范围，不将bundle作为整包读完。
- 本批9记录后312 records/245 unique：209 read-not-compared、1 compared、35 partial，即210完整阅读；2166清单仍1923无记录。新增FE033后前端33处未修。仅本域output写入，无产品、Git暂存/提交、构建或测试套件。全量审计仍继续。

## 批次 FE-32 · 目标编辑器、完整既有测试及跨域交接复核

- FE033主审已独立读完整probe、卡/notice/outbox/后端及完整原版dY/fj7z与创建调用，复跑通过，ISSUES状态更新。只确认该单分支，未把整个记忆功能标为完成。
- 完整读取goal-state615、goal.css44、goal-source-icons12、goal-source-artwork30、GoalControls.chain.test820、GoalPanel160，以及既有GoalBar95全文重读。覆盖目标恢复确认、缓存/长文本文件恢复、附件归属与物化/清理、草稿修剪、保存busy/owner检查、状态动作、计时与现有测试边界；全部read-not-compared。测试只阅读未执行，CSS/SVG没有视觉渲染验收。
- 不登记仅凭await推导的目标跨会话候选：submitComposerGoal的selectionRefs仅file选段/browser_annotation，两者在实际buildContextPayload中同步产出文本；仅插入一个人为延迟fixture不能证明用户点击事件可在该微任务期间切owner。创建/附件分支已有捕获owner，继续真实入口比较。
- 按主审要求只读复核根handoff两份完整probe/JSON，并读本地service885–970、HTTP/MCP、插件217–245，以及现装400187完整f5n5 2640879–2641669、QDwu2641670–2655074、DKhY5756518–5762293。认可只preflight/无执行、operationId与自交接差异，强调参考Git/native/fork/归档是fixture、运行态/跨host未动态验证。未运行会改写域外结果的脚本，不冒领handoff全链或参考UI。
- 本批7记录后319 records/251 unique：215 read-not-compared、1 compared、35 partial，即216全文读；2166主清单仍1917无记录。前端33处未修，无新goal issue，参考逐支比较继续。仅本域output写入，无产品/Git写操作、构建或测试套件。
