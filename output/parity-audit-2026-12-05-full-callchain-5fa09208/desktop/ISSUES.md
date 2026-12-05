# Desktop / bundled skills / skills 全量调用链审计（进行中）

基线 HEAD：`5fa092081aec7786d25860deb4340742090954b2`；分支：`codex/wave44-dec1-parity-fixes-20261204`。只修改本审计目录，不改产品、测试、其他审计目录，不执行 Git 写操作。当前发现数不表示全量完成；逐文件状态见 `coverage.jsonl`。

## AUDIT261205-DESK-001 — 浏览器缺少保留标签的 renderer 预算挂起和完整导航历史恢复

- 状态：确认缺失；P2；源码调用链证据，尚未动态复现。该组共同缺失页面快照与 cold/suspended 生命周期，合为一项。
- 触发：启用内置浏览器，在同一原版窗口积累超过 32 个仍有存活 renderer 的 `live-detached` 页面（不是总标签数）；存在符合释放条件的闲置页面。另一可见场景是已保存页面的 renderer 被释放或应用重新启动后恢复标签，仍需保留后退/前进历史。
- 原版期望：预算控制器筛出未受保护候选，按 `inactive-secondary` → `inactive-selected` → `current-thread-secondary`，再按最近活动选取。当前活动、展示中、BrowserUse、标签捕获、发声、媒体采集、加载、恢复及活跃下载受保护；其他会话保留的 selected tab 在 `selectedAt` 后 30 分钟内受保护，切离会话时刷新其时间。有恢复或挂起销毁在途时暂缓。挂起先 flush 页面快照，再向前端发送带 generation / teardown ID 的销毁请求，ACK 时复核是否重新激活；释放 renderer 但保留标签。恢复区分 `owned-by-another-window`、`already-live`、`missing`、`snapshot-ready`，恢复导航 entries 和 currentIndex。
- 真实原版入口与消费者：当前 `/Applications/ChatGPT.app/Contents/Resources/app.asar` 内 `.vite/build/early-bootstrap-916-a10132c76362bf99.js`（26.1123，SHA-256 `8cf69aecc1b09a8796ae3608ae5843594b2cce7bf2e3a9682527273f20774520`），字符 offset 2383027 构造并接入 `tabBudget`，2349391 预算执行，2351012 保护条件，2337152 生命周期状态，2337696 挂起，2339191 ACK 复核，2342428 恢复结果，2305951 `navigationHistory.restore({entries,index})`。offset 均为 UTF-8 解码后 Python 字符位置，不冒充行号。
- 前端真实消费：`.tmp/codex-desktop-reference-26.1120.50957-30866/webview/assets/async/49792.d8d33ace73.js`（SHA-256 `c08e14256566537b430f8c35ea52287e363305711254a1b327b64d1023bf1b0e`）offset 3143690 调用 `getPageRestoreResults` 并分支消费上述四种状态；offset 3092573 订阅宿主销毁请求；同版 `532588.40f8be5902.js` offset 95677 复核宿主请求、销毁并 ACK。26.1120 宿主相同机制位于 `early-bootstrap-916-5cf181a62de3d3c8.js` offset 2327952、2362448。
- gate / 平台 / 默认：从已启用内置浏览器的宿主实际构造进入，预算本身未发现附加 rollout gate 或操作系统限制；不推断每个用户账号的内置浏览器总开关默认值。只有满足 live-detached 数量及保护条件才触发。
- MiniCode 当前：`desktop/embedded-browser-manager.js:3262` 的 `syncViewPresentation` 只切换显示；`:3915` 的 `createViewEntry` 创建或接管 live WebContentsView，`:6167` 的 `closeEntry` 删除映射、销毁 contents、发送 `closed`。没有保留标签的 suspended 状态或闲置 renderer 预算。`frontend/src.v2/stores/browser-workbench.ts:7-20,34-42,54-72` 保存标题/URL/活动标签/布局，未保存完整导航 entries/index 或 durable browserStorageId；`persist:minicode-browser` 保存站点数据不等价于标签导航历史。生产源码检索 `suspendDetached|live-detached|tabBudget|navigationHistory.restore|browserStorageId|getAllEntries|getActiveIndex` 无命中。
- 用户影响：大量后台页继续保留 renderer；恢复标签仅有 URL/标签壳，无法提供原版持久导航栈及恢复归属状态。已有 live 标签跨窗口迁移保留 DOM/history 的机制不能解决冷恢复。
- 根因：当前模型仅有 live view 的显示/关闭路径和轻量 workbench JSON，缺少原版的页面快照、预算控制器以及 frontend/host teardown/restore 状态协议。
- 去重：已复查 `output/parity-audit-2026-12-04-6553db59/` 主账 880 项和全部分域报告；`DESKTOP-03` 覆盖 live contents 跨窗转移，`PERF-13` 覆盖日志/下载历史 I/O 上限，`W4FE2-16` 覆盖关闭时清理页面映射，均不覆盖本行为。另在全部 1249 份 issue 命名历史 Markdown 中精确检索上述标识和中文同义语义，无同义条目；侧聊卸载/冷恢复不相关。
- 当前源码版本：manager SHA-256 `c4b06e7eecc64835d37e21b39ed72edb4735c5772132ac3d5c553cac8d0590b1`；browser-workbench SHA-256 `a914671e7a75fa9aea88191fce44303b70fd32cc8dd5f2431f4c38f34b61830a`。共享工作树后续变更需按 SHA 重新核对。
- 图片：本项是后台生命周期差异，无伪造参考截图；以真实源码消费者为依据。未运行应用、测试或构建。

## AUDIT261205-DESK-002 — 旧 BROWSER-02 部分重开：正式 in_app_browser 导入禁用要求被忽略

- 状态：确认；P2；旧 `AUDIT261204-BROWSER-02` 的托管策略分支部分重开，相关 `W9FDR-08`。不计为新的未登记功能。
- 触发：桌面配置 `MINICODE_REQUIREMENTS_FILE` 指向包含 `[in_app_browser]` / `allow_external_browser_settings_import = false` 的正式要求文件，打开浏览器导入设置或调用其导入 IPC。
- 原版期望及完整语义链：`.tmp/codex-src/codex-rs/config/src/in_app_browser_requirements.rs:3-9` 定义正式字段，说明只有 `Some(false)` 拒绝，缺省允许但合并时保持 unset；同目录 `in_app_browser_requirements_tests.rs:1-144` 验证该键、分层优先级及无效值拒绝。`app-server/src/request_processors/config_processor.rs:592-597` 映射到 `InAppBrowserRequirements`；当前 26.1123 Desktop app.asar `early-bootstrap-916-a10132c76362bf99.js` offset 1177654 的实际 `isImportAllowed()` 读取 `getConfigRequirements()` 的 `requirements.inAppBrowser.allowExternalBrowserSettingsImport !== false`。该限制不是只能依赖 OpenAI 云端的能力，本地 requirements 也存在真实输入路径。
- 本地入口：`desktop/main.js:2296-2300` 构造 `createBrowserProfileImporter`，`isImportAllowed` 注入 `isExternalBrowserImportAllowed({ preferences: ... })`；`desktop/ipc-handlers.js:1614-1616` 的 list/import/isAllowed 均消费该导入器。`desktop/browser-profile-import.js:121-181` 策略函数仅识别 `allow_browser_profile_import` / `allow_external_browser_import` 等自定义拼写；未识别正式 `allow_external_browser_settings_import`，也未读取正式 camelCase `inAppBrowser.allowExternalBrowserSettingsImport`。因此标准 deny 返回允许，list/import 守卫无法拒绝。
- 最小行为复现：使用 Node `vm.runInNewContext` 执行完整生产 `desktop/browser-profile-import.js`，只将 fs 替换为内存只读 requirements fixture，`node:sqlite` 替换为空构造器且从未调用。正式 deny 返回 `allowed:true`；同样文件内旧别名 `allow_external_browser_import=false` 返回 `allowed:false`；正式 allow 返回 `allowed:true`。没有读取个人浏览器配置，没有创建或导入任何真实数据。此为生产策略函数动态复现，不宣称 Electron UI 端到端复现。
- 影响：配置了原版正式本地托管禁用规则时，仍可探测和导入浏览器资料；现有“策略支持已闭合”结论过宽。
- 去重：旧报告 04 的 BROWSER-02 明确要求正式 `requirements.inAppBrowser.allowExternalBrowserSettingsImport`，主账现为 `[x]` 并指向报告 92b / `619e1ddf`。本项只重开该正式键消费，不重复多浏览器探测/书签已接线部分；不将 Cookie/密码系统解密边界混入。
- gate / 平台：仅配置正式 deny 时触发；无需云端账户，跨平台策略解析。没有配置 deny 时允许符合原版缺省语义。
- 图片：策略解析问题，以原版 Rust、Desktop 消费及内存复现为证，无截图需求。源码 SHA 记录在 coverage.jsonl。

## AUDIT261205-DESK-003 — 旧 W10DW3-07 部分重开：链接“在新窗口打开”被共享会话请求守卫取消

- 状态：确认；P2；旧 `AUDIT261204-W10DW3-07` 的新窗口链路部分重开，关联 `W11DESK-08`，不重复创建新的功能缺失单。
- 触发：在正常已经打开的内置浏览器页上，右键一个 HTTP(S) 链接，选择“在新窗口中打开链接”。
- 原版期望及入口：26.1123 app.asar 内 `early-bootstrap-916-a10132c76362bf99.js` offset 2291317 的原生菜单执行 `p(url,"new-window")`；offset 2294068 将其交给已有 `open-browser-tab` 路由，保留 `conversationId` / `initialUrl` / `presentationIntent:"new-window"` / `source:"manual"`，由正常浏览器页宿主管理导航。26.1120 对应 offset 2270808、2273554。无此菜单动作的额外平台条件；前提是内置浏览器及合法链接。
- 当前完整链：`desktop/browser-autofill.js` 的 context-menu → `onOpenInNewWindow` → `desktop/embedded-browser-manager.js:3528` `openContextLinkInNewWindow` → 注入的 `desktop/main.js:2211-2231` 回调。回调创建独立 `BrowserWindow`，使用同一个 `partition:"persist:minicode-browser"` 并直接 `popup.loadURL(linkURL)`，但没有进入 `createViewEntry` / `entriesByWebContentsId` 登记。该共享 session 早已在源内置页创建时被 `configureGuestSession` 安装 `onBeforeRequest`；manager `:2796-2799` 对所有未知 `webContentsId` 的 mainFrame 请求直接 `callback({cancel:true})`。所以窗口虽创建，目标主导航被本应用自己的守卫取消。
- 生产函数动态证据：Node vm 执行完整当前 manager，在内存 Electron session 上捕获真实 `configureGuestSession` 安装的 handler。向 handler 传入代表未登记 popup 的 HTTP(S) mainFrame 请求，返回 `{"cancel":true}`；相同未登记 contents 的 image 控制返回 `{"cancel":false}`。无真实窗口/网络/用户资料写入；这是生产请求守卫的函数复现，加上实际 main.js 创建链证明，未宣称 Electron 端到端运行。
- 根因与影响：main.js 的消费者绕过受管页生命周期，所有同 partition 主导航仍受 manager ownership 检查；用户看到新窗口但无法加载所选链接。需复核实际受管浏览器新窗口链，而不能以“调用回调一次”作为闭合证明。
- 旧测试与去重：报告 81 已登记 W10DW3-07 的无消费者问题，81b 将其标 PASS。`desktop/embedded-browser-manager.test.js:2298,2342-2356` 使用收集数组的 `onOpenLinkInNewWindow` mock，只断言回调次数/URL，未连接 main.js 的真实 BrowserWindow 与共享 session；因此旧验证未覆盖本阻断。该条仅重开链接新窗口部分，不重开同条的密码按钮/拖图大小修复。
- 图片：未启动用户应用、无真实运行截图；依据真实参考菜单/route 和本地生产回调/请求守卫。相关文件 SHA 见 coverage.jsonl。

## AUDIT261205-DESK-004 — macOS 关闭最后一个主窗口会销毁会话资源，缺少原版隐藏再唤回生命周期

- 状态：确认；P2；新增未覆盖项。源码完整链与生产 close handler 内存行为复现；未操作真实 Electron 窗口。
- 触发：macOS 上仅剩一个普通主窗口，应用未退出，用户点击窗口关闭按钮或执行关闭窗口命令；关闭确认关闭或用户已确认，且没有阻止关闭的未保存内容。全屏和非全屏都受影响。
- 原版期望：当前 26.1123 app.asar 的 `early-bootstrap-916-a10132c76362bf99.js` offset 3884900 附近 `createPrimaryWindow` → 3840065 `createWindow` → `createNativeWindow`。`appearance=primary` 的实际 close listener 位于 3846178 附近，完成关闭确认/保存几何后，判断没有其他 primary window、`!isAppQuitting` 且 darwin，执行 `preventDefault()` / `hide()`；全屏时先退出全屏，在 `leave-full-screen` 后 hide。窗口仍登记、renderer 不销毁。activate 的实际消费者 4106514 调用 `showLastActivePrimaryWindow()`，3828884 复用并 show/focus 原窗口；3963896 的 `ensureWindow` 同样优先复用已有窗口。旧 26.1120 main chunk 在 3817934 前后含相同关闭分支，因此不是仅新版新增行为。
- gate / 边界：本条只覆盖 macOS 普通最后主窗，不覆盖 quit、多个主窗、独立辅助窗或页面窗。macOS hide 分支没有 Windows/Linux 的 `canHideLastWindowToTray` gate；不将其他平台托盘行为推断成已确认差异。
- MiniCode 当前：`desktop/window-manager.js:450-503` 的真实 close listener 只有确认和保存几何，随后放行关闭；`:505-508` 删除主窗记录并调用 `onMainWindowClosed`。`desktop/main.js:2153-2165` 进入 `releaseWindowResources`，`:805-815` 清理 browser bridge、voice、embedded browser、PTY 和 editor；`desktop/embedded-browser-manager.js:6371-6388` 对该窗口的全部 view 执行 closeEntry；`desktop/pty-manager.js:946-949` kill 其全部 PTY session。`:2703-2714` 在 macOS 仅让进程继续存活，activate 时因为窗口清单为空而重新 attemptAppStartup；并未保留刚才的 live 窗口。
- 最小动态证据：Node vm 执行未改动的完整 `window-manager.js`，Electron BrowserWindow 用 EventEmitter 内存替身，关闭确认 fixture=false，文件持久化替换为计数器，没有读写用户数据。实际 `createNewWindow` → close 输出 `closePrevented:false, hidden:false, destroyed:true, registered:0, closedCallbacks:1`。同一替身执行从原版 main chunk 提取的真实 close closure，非全屏和全屏均输出 `closePrevented:true, hidden:true, destroyed:false`，全屏退出后隐藏。此为真实生产 handler 对照，不宣称运行真实应用或完成端到端复现。
- 用户影响：关闭最后窗口后再次从 Dock 激活需要创建新 renderer；原先窗口的浏览器 live DOM/导航现场、仍运行的窗口 PTY 等被释放。持久化草稿或会话数据各有恢复机制，本条不声称所有草稿或对话丢失。
- 根因：本地窗口关闭只建模销毁/资源回收，macOS `window-all-closed` 不退出进程并不等于原版“隐藏最后窗口”。修复时需同时处理正常 close、确认重入、全屏退出、activate 和 quit 的状态边界。
- 去重：12/04 主账及全部分域报告，另全部 issue 命名历史 Markdown 检索 `canHideLastWindow|hideLastWindow|last[- ](main |primary )?window|最后(一个)?(主)?窗口|关闭最后` 并核对命中。报告76的启动失败窗口销毁/autoquit race、报告17的 dictation setup hide、编辑器最后文件关闭、browser renderer预算均不是普通最后主窗生命周期；未找到已登记同项。
- 源码版本：window-manager SHA-256 `21af94693b09e94d4539782a1973ca502009f91c1bb77380cee08f9a48e2f575`，main SHA-256 `826fef9b06eea20cd4d3d7f6579766f9f8ce2474be884e647d8eefa06f38f9df`；参考 main SHA 同 DESK-001。offset 为 Python Unicode 字符位置。
- 图片：窗口隐藏与销毁生命周期以真实源码和 handler 对照为据，没有生成示意图冒充原版截图。

## 待核对队列

继续完整阅读 browser manager、bridge 及 native browser 依赖，再扩展窗口、权限、代理、MCP、技能。尚未完成文件不得因本项确认而标记全量已审。
