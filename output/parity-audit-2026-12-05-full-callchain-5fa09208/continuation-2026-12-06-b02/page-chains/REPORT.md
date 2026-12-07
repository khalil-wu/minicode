# 查看器设置与文件打开链续审（B02）

本批确认 **1 个未登记的文件预览消费者缺口**，另补充旧 `AUDIT261204-W5FE1-16` 的 Web 存储失败反馈退化。产品代码未修改。真实 Electron/浏览器 UI **未运行**，没有截图，也没有把“查看器”整页标成已验收。

## 基线与方法

- 目录 `/Volumes/D/MiniCode`，分支 `codex/wave44-dec1-parity-fixes-20261204`，HEAD `4421928fb217e25618f4fb1745fcebbb411fa8a8`。存在其他任务产品 WIP，仅本报告目录与页面清单目录由本 agent 写入。
- 当前安装版 `/Applications/ChatGPT.app`：`26.1201.41126` / build `33981`，实际 plist 已读取。使用现装 `webview.asar` 的真实模块，没有把历史 `26.1123` 参考标签当当前版本。
- [探针](probe_viewer_chain.cjs)和[结果](probe_viewer_chain.json)共 **13 个受控场景通过**。实际执行当前 TS 生产模块、原版完整模块、源码提取的原样工作区文件开启动作；catalog、storage、宿主、网络/MCP 和 JSX/hooks 是明确内存 fixture。没有真实插件工具、模型、网络、文件打开或用户设置写入。
- [reading-evidence.json](reading-evidence.json)记录实际阅读范围和 SHA。完整读文件也统一保留 `read-not-compared`，因为仅核了本报告相关行为，不能将局部链路对照升级成整文件对齐。

## AUDIT261206-B02-FE-001 · P2 · 查看器偏好只接在外部打开分支，普通侧栏文件预览始终跳过插件

**触发**：已有合法 `.csv` 插件查看器，在“设置 → 查看器”选择该插件；聊天文件链接走侧栏预览（`openFileLinksInSidePanel`）时普通单击文件。当前真实 `GenericFileReferenceChip` / `FileReferenceChip` 都有这个分支。

**当前结果**：侧栏入口直接建立普通 `workspaceFileTabs`，最终挂载 `FileViewerPanel`，不读取已保存的 `preferredViewers`，也不请求查看器 catalog 或 `open-plugin-viewer`。同一已保存选择直接调用另一分支 `openPreferredFile` 时能正确打开插件，因此问题是生产入口分流遗漏，不能写成“插件查看器完全没实现”。

实际调用链：

1. [SettingsCenter.tsx](/Volumes/D/MiniCode/frontend/src.v2/overlays/SettingsCenter.tsx:434)注册“查看器”，`:1017`挂载；[FileTypeHandlersTab.tsx](/Volumes/D/MiniCode/frontend/src.v2/overlays/FileTypeHandlersTab.tsx:83)的选择 handler 等待 `savePreferredFileViewer`。
2. [plugin-viewer-store.ts](/Volumes/D/MiniCode/frontend/src.v2/lib/plugin-viewer-store.ts:111)按 `[hostId, extension]` 序列化写桌面 preferences；[preload.js](/Volumes/D/MiniCode/desktop/preload.js:493) → [ipc-handlers.js](/Volumes/D/MiniCode/desktop/ipc-handlers.js:1571) → [preferences.js](/Volumes/D/MiniCode/desktop/preferences.js:374)在原子写盘成功后更新内存。持久化链本批只读源码，未模拟磁盘故障。
3. [MarkdownRenderer.tsx](/Volumes/D/MiniCode/frontend/src.v2/chat/messages/MarkdownRenderer.tsx:2623)、`:2744`的侧栏预览调用 [openAttachmentPreview.ts](/Volumes/D/MiniCode/frontend/src.v2/chat/openAttachmentPreview.ts:362) `openWorkspaceFileLink`；非 HTML 普通点击在 `:394`直接进入 `openWorkspaceFilePreview`，`:338`直接调用 store。
4. [workspace-slice.ts](/Volumes/D/MiniCode/frontend/src.v2/stores/workspace-slice.ts:445)建立普通文件 tab、激活 `file:<id>`；[SidebarRight.tsx](/Volumes/D/MiniCode/frontend/src.v2/shell/SidebarRight.tsx:1701)直接挂 `LazyFileViewerPanel`。这些实际消费者没有选择插件的分支。报告收尾时 SidebarRight 被并发修改，原 `:1688`读取 SHA 保留为 stale，重新读取当前 `1682–1712`挂载片段，行为仍相同；没有将旧局部阅读范围自动迁移到新 SHA。
5. 真正已有的插件消费者在 [open-preferred-target.ts](/Volumes/D/MiniCode/frontend/src.v2/lib/open-preferred-target.ts:38)，由另一个 `openWorkspaceFileTarget` / 原生目标分支调用。它能读有效偏好并经过 `settingsRequest`、`read-viewer-catalog`、`open-plugin-viewer` → [routes_mcp_apps.py](/Volumes/D/MiniCode/backend/api/routes_mcp_apps.py:330)实际调用 MCP `client.call_tool`；本批没有重开该已存在的工具调用能力或权限防线。

**当前参考**：`668163.b008e69f5e.js` 完整 `coFq` 模块 UTF-16 `[46334,55620)`：侧栏打开器 `U`先按 `uRNh.Ze`匹配文件查看器，按真实 `nTsp.Bd`读取保存选择；有效选择走 `openMcpExtensionFileViewerSidePanelTab`。未设置/已卸载选择时还会选择首个匹配项；`fileViewer:"default"`、行号等明确绕过条件保留内置行为。实际模块和上述两 helper 均已全文读取和执行，SHA/范围在结果中。

**受控证据**：`side-panel-saved-plugin`在本地向宿主暴露同一保存偏好，实际 `openWorkspaceFileLink → openWorkspaceFilePreview → openWorkspaceFileTab`只生成普通文件 tab；参考真实 `coFq`调用插件侧栏函数。`side-panel-no-saved-preference`也有差异。另 7 个打开分支探针用于核对“有效保存/显式插件/内置/行号”等控制条件，**不把本地原生目标函数与参考侧栏函数当成同一个 UI 入口来扩大结论**。

**去重/验收**：旧 `W5PL-13`是后端 catalog 资格、四类 entrypoint 和图标，`W5SV-01`是 viewer 权限/资源保护；旧测试 `FileTypeHandlersTab.test.tsx:460–521`只直接调用 `openPreferredFile`，没有覆盖实际侧栏链接分流。此项是其 UI 消费入口缺口，不能凭该测试通过关闭。验收应从真实聊天文件链接在隔离 profile 重放：有效插件、未设置、不可用插件、显式内置、行号导航各分支，并验证插件失败时的明确反馈、工作区/会话所有权；当前无真实截图。

## AUDIT261204-W5FE1-16（Web 查看器保存失败反馈）· P3 · 异常保护吞掉失败，已有错误与重试 UI 永不出现

**触发/结果**：Web 模式 `localStorage.setItem`因为配额或访问限制抛错时，`writeWebStringMap`在 [plugin-viewer-store.ts](/Volumes/D/MiniCode/frontend/src.v2/lib/plugin-viewer-store.ts:75)捕获后不返回失败，`:111–132`继续返回新映射并通知监听者。完整 `FileExtensionRow`因此进入成功分支、清空 pending，`saveFailed`仍为 false。监听者再次读存储后恢复旧选项，用户看不到“无法保存”和“重试”。**不是声称界面永久保持新值**：本探针实测从插件选择回到旧 `default`，错误区域 0 个。

**证据**：实际 store + 完整行组件（仅注入 hooks/JSX）在写入抛错后返回成功、权威重读旧值、`[pendingSelection,saving,saveFailed] = [null,false,false]`；正常写入恢复为正控。原版完整 `GWdg`序列化写模块在相同“存储适配器拒绝”的边界向调用者传播 reject，后续写入仍可成功；完整 `qV5Y`源码 `G`消费 mutation 的 `isError/variables`，显示 attempted selection/错误/重试。参考 UI未实际挂载，未模拟真实磁盘配额。

**旧账收窄**：旧报告 30 的 `W5FE1-16`要求 Web 写异常容错，后续修复加入空 catch；不重开同单的引用、cURL、桌面双刷新子项，也不将本证据误算为全新功能。现有 `FileTypeHandlersTab.test.tsx:394–421`只模拟桌面 `.preferences.set`拒绝，不能覆盖 Web helper 吞错。

## 页面逐控件展开与未验边界

当前完整页面源码已展开以下控件：主机选择、文件扩展名、内置/插件下拉选项、保存失败/重试、URL 来源选择/移除/失败重试、catalog 加载/错误/重试、无查看器空态。CSS 全文读取，仅记录字号 token、间距、宽度与 hover/disabled规则，**没有实际像素比较**。

参考 `qV5Y`文件列表仅来自已保存扩展名（`zwDP.G`）；本地合并已安装扩展名。参考插件选项传入真实 icon，本地 option 只有 title。它们保留为源码差异待 UI 验证，不在本批另外立已确认视觉问题。

尚未验证：两个真实 UI 的同 viewport/DPR/zoom截图、字体/图标/每项文字、键盘/焦点/Tooltip、长列表滚动、远端 host 切换、URL 真实插件打开、catalog 动态安装/卸载、真实权限/后端/MCP 生命周期、跨窗口偏好同步。当前页面清单的 `actual_ui_status=not-run`维持不变。

## 复跑

`node output/parity-audit-2026-12-05-full-callchain-5fa09208/continuation-2026-12-06-b02/page-chains/probe_viewer_chain.cjs`

开发探针时修正过错误根路径、缺失 VM crypto fixture、AST片段未去除 TS非空断言，均为探针自身问题，没有计入产品 issue。最终 13/13；未启动进程或残留临时 profile。产品源码未修改，因此没有用产品构建/单测通过代替本批对齐证据。
