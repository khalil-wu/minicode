# 前端新增报告独立复核：FE034–FE037

复核基线：`/Volumes/D/MiniCode`，`codex/wave44-dec1-parity-fixes-20261204`，`f75d7ad5d1694bbdfa096de66e25de69393c473d`。产品代码和原审计文件全部只读；本目录是本轮唯一写入范围。其他任务正在修改后端文件，本文结论绑定实际读取的文件 SHA，不把分支 HEAD 当作所有文件未变的保证。

本轮保留四项中的主要缺口，但排除 FE034 和 FE036 各一个被原报告误判的子场景，并收窄参考、探针和 UI 证据等级。原总表“103/103 已闭合”不能据此代表本轮新报告已闭合，也不能代表全量 4921 项已核完。

| 项目 | 独立复核结论 | 证据边界 |
| --- | --- | --- |
| FE034 Web 保存假同步与 CSV 重开丢修改 | 确认：实际 Save 回调返回成功、提示已保存到文件，0 后端写入；B2 从 99 重开为 10 | 完整生产 client + AST 提取的实际 Save 回调；React/网络/磁盘为明确内存边界，无真实 UI |
| FE034 App 未传 source 参数导致导入断链 | **排除**：编辑器直接从 `getArtifactEditorRoute()` 读取；xlsx/tsv/pptx 三组参数均到消费者 | 真实导航模块 + AST 提取的真实 route/effective 参数计算，不只查 JSX 属性 |
| FE034 无路径首次 Save 后未绑定路径 | 源码支持，暂不提高为本轮动态确认 | `saveBlobFile` 只返回 boolean；调用者未传/保存目标路径；真实桌面另存为未执行 |
| FE036 新草稿 `useMemories:false` 物化后卡片显示 true | 确认；这是显示/元数据归属缺口，未证实后端实际改为使用记忆 | 真实卡片 + 生产 get/set/clear 扩展选项；物化状态转换为 fixture，完整 materializer 与后端保存只读源码 |
| FE036 全局默认只读不写 | 事实成立，但**降级待证**为 parity issue | 未证明原版要求“每次会话卡片操作都更新以后草稿的全局默认”；不能从遗留读取函数反推该合同 |
| FE036 空白首页 carryUncommitted 静默失效 | **排除**：真实 local state 保留 true，点击 Create Worktree 发出 `include_uncommitted:true` | 原探针只检查 draftMap 空，漏了真实按钮消费者；本轮已执行该回调 |
| FE035 Diff 旧行号查询新内容、正则误分类、非引用面板显示过滤栏 | 当前代码及受控消费者支持；原版仅 Codex 对照，Cursor 仍未验收 | 补跑真实 Diff 两个回调到 query consumer；后端语言服务为 fixture，无 live LSP/UI |
| FE037 三个语音控件断链 | 当前源码及受控 AudioContext 支持；限制为控件未进入消费者 | 无物理扬声器、全局按键或实时服务；不能把模拟调用数写成实际音频验证 |

## FE034 更正与补强

`WorkbookEditor.tsx:181–196` 与 `PresentationEditor.tsx:100–109` 主动调用 `getArtifactEditorRoute()`，按文件路径或标题匹配当前 route，再取 `sourceBytesBase64/sourceFormat/delimiter`。`App.tsx` 不显式透传这些 props 不会在正常路由打开时丢失它们。原报告还写成 `initialSourceBase64/initialSourceFormat/delimitedFormat`，这些不是当前路由的字段名。本轮生产 getter/effective consumer 三组正控均保留参数；应删除 FE034 的第二个触发、相应根因和验收要求。

Web 保存主问题仍存在。原探针运行完整 `artifact-session-client.ts`，但没有运行 `WorkbookEditor.handleSave`；本轮补执行其真实 AST 回调：编辑 B2=99 后点击 Save，返回 true，`dirty=false`、`syncState=synced`，toast 为 `Workbook saved to file`，网络写请求仍为0。原 client CSV 关闭/重开流程仍返回 B2=10。`markSaved` 会把字节留在内存 `localPersistedFiles`，因此不应写成“没有任何保存”；准确表述是没有持久化到工作区文件，而重新打开传入 truthy `initialState` 时又跳过这份内存快照。

原文声称 `handleSave` 桌面分支调用 `saveDocument/saveDocumentAs` 不符当前代码。真实调用是：无路径桌面导出经 `saveBlobFile`，随后统一 `artifactSessionClient.markSaved`；已存在路径由主进程 `markSaved` 执行写盘。不能用错的方法名作为修复依据。

原参考 `115009.af0b666579.js` 的 K5PF.f（原偏移180774）的完整上下文是 `artifactSessions.readHandoff` 和 `artifact-shared-page` 查询，其 `null` 守卫不能证明保存成功/失败的语义。原文另引 `757458.8aed42493d.js` 不存在于本轮现装 asar，且未给版本快照/哈希，故本轮无法复核。应保留本地保存失实的确证，撤下“该引用已经证明原版保存行为”的结论，另追真实保存消费者。

建议主项标题：`Web 富编辑器 Save 仅清 dirty/保存内存快照，CSV 从文件查看器重开恢复旧值`。首次桌面另存为不回绑路径应单列源码候选或另补动态证据，不与已复现 CSV 丢修改混称同一已验证链路。

## FE036 更正与补强

主问题的真实根因是 `conversation-drafts.ts:738–745` 成功激活后清掉扩展选项；`ComposerExtendedModals.tsx:138–157` 尝试按已物化会话找 draft metadata，找不到时 `effectiveUseMemories` **直接回退 true**。原文“已有会话 draftId=null，然后回退 readMemorySettings()”不是当前实现。后端 `conversation.py:848–849` 会将创建请求 `use_memories:false` 放进 context snapshot；本轮没有证据表示该值被反向改为 true。

原 FE036 探针手写了 draftMap 的 get/set/clear，并模拟 materialization；并没有运行生产 `materializeConversationDraft()`。本轮将该 Map/三个函数替换为从生产源码精确 AST 提取后执行，卡片仍从 false 变为 checked=true/disabled=true。完整 materializer 从创建 metadata 到 `clearDraftExtendedOptions` 的链条已按本文阅读范围核实，但仍明确是源码证据，不写成完整 WS/生命周期端到端测试。

`WorktreeEnvPopover:894` 的 `setCarryUncommitted` 是组件局部 `useState` setter，不是原文声称的 chat-slice setter。选择变化先更新局部状态；`createWorktreeFromSelection:966–980` 再直接读该布尔并发命令。即使 `conversationId` 和 `activeConversationDraftId` 都是 null，勾选后重渲染的 checkbox 仍为 true，真实 Create Worktree 回调发 `include_uncommitted:true`。原 probe 仅断言 `draftMap.size===0`，该断言不能证明控件失效。应删除此子项及“必须自动创建 draft”的修复要求；关闭弹层后是否需保留选项是另一合同，尚未核对。

现装完整 fj7z.To 确实按 thread 写入 generate/use 布尔，并按 token 清除草稿状态；当前代码不是原文引用的“先清两个 null-key atom”。`MEMORY_SETTINGS_STORAGE_KEY` 实际字面量是 `minicode:composer-memory-settings:v1`。没有写入这一遗留键是可观测事实；是否应该修改用户全局默认，须另查真正设置权威源和原版卡片更新消费者，先从确认项中移除。

建议主项标题：`草稿关闭使用记忆后，成功物化清理元数据使 /memories 错显开启并锁定`。其验收应先保证会话显示取实际创建设置，而不能仅靠重新写全局 localStorage 掩盖线程归属问题。

## FE035 / FE037 续核范围

FE035 原 probe 手工给 `queryFileViewerLsp` 构造旧行号/新内容，没有执行 DiffPanel 回调。本轮增补真实 `handleDiffLineContextMenu` → `runDiffLspNavigation` → 生产 query/hydration：左栏旧第3行成为 `line:2`，读取路径为 `src/new-name.ts`，请求中的该行实际是新增 banner 注释。鼠标 symbol hit-test、workspace owner、文件预览及LSP响应仍为 fixture。正则用 `const { computeTotal } = api` 返回 `read`；原文写的对象赋值是另一输入，不能冒称本例执行过。过滤栏当前代码直接渲染5种，不存在原报告所称的 `hasClassifiedLocations` 守卫；具体控件为 All/Definitions/Read/Write/Calls，原文字面列6种却称5个也应修正。

FE037 原 probe 已独立全文读取并运行。原记录将 `voiceInputDeviceId` 等描述为 controller 已消费不准确；本轮实际调用使用 `workbenchPreferences.microphoneId`。已确认输出设备没有进入 `RealtimeAudio.open` 的接口及 `AudioContext` 构造，生产回放 `Audio` 也没有指定 sink；热键设置与 `shortcutBindings.composerStartVoiceMode` 独立，实时转写 preference 仅UI/定义引用。结果只能表述应用没有选择用户指定设备/消费相关配置；具体声音从哪个物理设备发出仍由系统路由决定，未在本轮真实听测。原版 `composer.startVoiceMode` 引用在该 offset 只展示命令分组，不能单凭此片段证明完整设置到全局监听链；应继续追真正注册/消费。

FE035 的参考是 Codex Desktop 代码导航，未读取或操作 Cursor，故保留 Cursor 对齐待验。FE037 的实时转写死开关是本地功能事实，原版是否提供同层级开关未证明；不得因此自创原版不存在的 UI/机制。

## 执行产物与版本

- [probe_cross_review.cjs](probe_cross_review.cjs) 读取 `inputs/` 中原四份 probe 的哈希一致副本，在内存中增补缺失消费者，所有结果重定向到本目录。原 probe 未改，哈希见 [original-probe-hashes.json](original-probe-hashes.json)；副本用于独立保存其他任务尚未提交的探针依赖。
- [FE034 结果](probe_artifact_web_save_loss.json)、[FE036 结果](probe_memories_draft_materialization_loss.json)、[FE035 结果](probe_diff_lsp_left_side_mismatch.json)、[FE037 结果](probe_voice_settings_dead_controls.json)。各文件 `independentReview` 记录修正结论；其余字段保留原 probe 原始观测，不能越过本文边界解释。
- 当前 `/Applications/ChatGPT.app` Info.plist 为 `26.1201.41126` / `33981`。本轮读取的115009、301826、674193、323384、422391、463330成员哈希均与原 probe 记录相符，但原报告反复写“现装26.1123”不准确。新结果的版本标签已修正。原版源码仅读列出范围，未解包落盘、未跑原版 UI。
- [reading-ranges.json](reading-ranges.json) 只登记本轮实际显示阅读范围及内容哈希；完整加载到 VM 或机械搜索不是人工全文阅读。仅原四份 probe、`artifact-editor-navigation.ts` 与 `save-blob.ts` 本轮全文阅读，其余大文件均保留 partial。

本轮没有操作真实窗口、用户会话、远端 PR、音频设备或用户文件，没有截图，没有修改产品/既有审计、暂存、提交或推送。全量目标继续；这份复核只证明列出的具体证据与纠错。
