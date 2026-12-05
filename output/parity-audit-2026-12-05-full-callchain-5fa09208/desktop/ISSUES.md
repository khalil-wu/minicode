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

## AUDIT261205-DESK-005 — worktree setup 捕获的环境未进入桌面集成终端

- 状态：确认；P2；新增未覆盖项。完整生产 PTY / utils 模块及原版真实 `buildTerminalEnv` 方法内存对照；未启动真实 shell。
- 触发：本地 worktree setup 成功改变 PATH / VIRTUAL_ENV 或 unset 环境变量，捕获的环境增量已成功持久化，然后从该 worktree 或其子目录打开桌面集成终端。
- 原版实际入口：当前 26.1123 main chunk（SHA 同 DESK-001）offset 3586027 注入 terminal manager，3701625 的宿主服务构造 `terminal:new eRC(...)`；`eRC` / `eRT` 实际类在 3363679 / 3366835。`buildTerminalEnv` 3380392–3381124 对 local terminal 调用 `getWorktreeShellEnvironmentForCwd(cwd)`，对 `exclude` 逐键 delete，再合并 `set`，随后交给真实 PTY 创建路径；保留独立的 locale / TERM 处理。旧 26.1120 的同方法在 3355289，行为一致。
- 原版写入端：当前 app.asar `.vite/build/worker.js`，SHA-256 `2e0a4facd11b1dfb04e9f34b1d89fcd64bd89ef7a44b62f30be744c28bfc322b`，offset 420586 环境 schema、420672 的 `codex-shell-environment.json` 路径、429410/429496 的 setup 环境持久化、569679 请求 dispatch，构成 setup→持久增量→terminal consumer。offset 为 Python Unicode 字符位置。
- MiniCode 写入端已存在：`backend/workspace/local_environment_lifecycle.py:127-154` 在成功 setup 后持久化 captured environment；`backend/services/local_environment_settings.py:514-534` 按规范化 worktree 路径保存 `set/exclude`，同文件 `worktree_shell_policy` 可按 cwd/祖先查询，文件名常量为 `local-environment-shell.json`。本条不是说环境捕获整体未实现。
- MiniCode 实际终端调用链：`frontend/src.v2/panels/TerminalPanel.tsx:966` → `frontend/src.v2/desktop/runtime.ts:2236-2243` → `desktop/preload.js:688-691` → `desktop/ipc-handlers.js:2578-2579` → `desktop/pty-manager.js:440-485`，最终 `pty.spawn` 的 env 仅为 `sanitizedPtyEnv()`。`desktop/main.js:2094-2101` 注入 `desktop/utils.js:177-188` 的真实函数，函数仅复制进程环境/设置TERM/删除敏感变量，无 cwd 参数、setup 增量或对应读取端。完整桌面生产源码检索未发现另一条实际增量注入路径。
- 最小复现：fixture 继承 PATH=`/base/bin`、VIRTUAL_ENV=`/previous/venv`、REMOVE_AFTER_SETUP=`old`；setup delta 把前两项改为 worktree venv 并 exclude 第三项。本地真实 utils+pty-manager 生产模块经 fake `pty.spawn` 捕获的 env 仍是旧值；原版真实方法得到 venv PATH/VIRTUAL_ENV 且删除第三项。fixture 不读个人环境或用户配置，不创建 shell、不写持久数据，不能代替 Electron 端到端测试。
- 影响与根因：setup 显示成功，但随后桌面终端仍以应用启动环境运行，可能调用错误依赖/解释器；现有 backend 环境持久层与桌面原生 PTY 消费者断开。本条限定本地桌面 PTY，不推断其他 agent/backend 工具均受影响。
- 去重：12/01、12/04 主账及全部 issue 命名历史 Markdown 检索 `worktree shell environment|shell-environment|worktree_shell_policy|persist_worktree_shell_environment` 与 setup 环境/增量同义语义。12/04 报告03第348行将 setup capture 列为已对齐，但未覆盖 terminal consumer；W5EX-12 shell snapshot、TERMINAL-08 shell profile、NAT-09 Windows helper env、W8DT1-02 login shell 都不包含这条增量消费链。
- 可复现证据：`references/desk004-006-memory-probes.cjs`，从项目根运行 `node output/parity-audit-2026-12-05-full-callchain-5fa09208/desktop/references/desk004-006-memory-probes.cjs`；结果留存 `references/desk004-006-memory-results.json`。其中 DESK004 同时补存原版和本地 close handler 的可复现证据。模块 SHA 由探针和 coverage.jsonl 记录。
- 图片：环境注入属于进程启动行为，以真实源码和内存捕获值为证，无伪造参考截图。

## AUDIT261205-DESK-006 — 旧 REMOTE-01 部分重开：自动重连开始时清空计数，退避和次数上限失效

- 状态：确认；P2；旧 `AUDIT261204-REMOTE-01` 的指数退避/重试上限子项重开；不重复登记新远程功能。
- 触发：已登记远程连接断开后进入自动重连，连续出现普通可重试连接错误，例如 ECONNREFUSED；不是 SSH 认证失败、远程需登录或版本不兼容。
- 原版实际消费者：当前 app.asar `.vite/build/app-server-host.js`，SHA-256 `5e72246c660bd415d03d105e8e6c72e7e405ae0fca670e3446e09aa04b7b1018`。offset 1470269 的 `scheduleReconnect` 递增 delay，至20秒上限；1473070 附近 `startScheduledReconnect` 在开始前递增 `reconnectAttempt`，失败保留并再次调度；14534xx `shouldStopRetryingRemoteConnection` 检查配置的重试次数，14555xx `completeInitialization` 仅在初始化成功后重置。已显示阅读 1453000–1456350、1470000–1471800、1472900–1475300，未把另一个 remote-control websocket 的固定间隔重连类当作本链。
- MiniCode 实际链：`desktop/remote-desktop.js:163-211` 的 `scheduleReconnect` 名义上按之前 attempts 计算 `initial * 2^(attempts-1)`，并检查 maxReconnectAttempts；timer 的真实回调188行进入 `connectHost(id,{isReconnect:true})`。`:298-309` 的 connectHost 在 transport 连接之前无条件 `clearReconnect(id)`，删除整个状态；失败返回 timer catch 后再次 schedule 时只读到 attempts=0。因此每轮重新从 attempt1 / initial delay 开始，永远到不了 nominal max。缺省 initial=1000ms、max=30000ms、maxAttempts=10。
- 生产模块动态复现：完整未改动的 remote-desktop 模块，RemoteHosts.connect 内存替身每次只抛 ECONNREFUSED，timer 以数组手动触发，不产生网络或系统 timer。设置 maxReconnectAttempts=3，连续触发5次仍得到 transportFailures=5，6个已安排 delay 全为1000，nextAttempt=1，stillScheduled=true。探针及输出见上述 `references/desk004-006-memory-*`。
- 用户影响：不可达远程连接持续按初始间隔重试，配置次数上限和退避不起作用，断线提示/连接负载不符合已登记语义。认证与版本错误的停止分支仍工作，本项不重开它们。
- 去重与旧验证：报告04 的 REMOTE-01 明确包括 exponential backoff 与 max retry，旧报告63/69闭合；报告105 / W10DW7-03 的近期测试只核版本/登录终止条件。实际 `desktop/remote-desktop.test.js:635-724` 尤其678行后的 fixture 未覆盖普通连续失败计数，因此不能证明本状态循环正确。
- 图片：重试状态机以真实消费者和生产模块内存探针为证，没有运行真实 SSH 或改变用户远程连接。

## AUDIT261205-DESK-007 — MCP“清除所有应用数据”漏掉重启前的持久分区

- 状态：确认；P2；新增未覆盖项。真实UI→IPC→生产清理模块追踪及两次服务实例的内存session复现。
- 触发：此前打开过MCP应用并保存站点数据/缓存，退出并重新启动MiniCode；尚未在本次进程重新打开该应用时，设置→MCP应用→“清除所有应用数据”。
- 原版期望与真实入口：26.1120 webview `async/623136.6836bc50cb.js` offset28673附近的eB组件，从 `appServices.mcpAppSandbox` 调用 `x.clearData()`，说明为“Clear site data and cache from all MCP apps”。当前26.1123 main chunk offset3703025实际注册 `mcpAppSandbox:new ebM(...)`，ebM类从2867063开始，`clearData`实际方法2877579–2878114读取持久session的storagePath，readdir其父目录，对同前缀目录用us判定合法connection/connector分区，再构建session并全部clearData(cache,siteData)。因此未在当前进程加载的旧持久分区也覆盖。us实际过滤558302，ua session构造558430；旧26.1120对应clearData片段在2853161前后，语义相同。main版本/SHA同DESK001。
- MiniCode实际链：`frontend/src.v2/overlays/ConnectorsTab.tsx:37-59`使用同样“清除所有”语义，成功后显示“MCP应用数据已清除”；`desktop/preload.js:365`→`desktop/ipc-handlers.js:1678`→`desktop/sandbox-services.js:1141-1144`。函数仅遍历当前服务实例的 `mcpSessions.values()`，再加旧公共 `persist:minicode-mcp-apps`，没有枚举此前持久分区。`:509-512`实际创建的partition是 `persist:minicode-mcp-conn-${connectorHash}` 或 `persist:minicode-mcp-app-${hash}`；重新启动后Map为空，旧站点数据未被清理。
- 最小生产模块复现：Node vm加载完整未改动sandbox-services，Electron session依赖全为内存Map；第一次服务实例分别prepare connector/app两种持久partition并模拟保存数据，第二次实例代表新进程空mcpSessions，直接执行clearData。输出clear调用仅含旧公共partition，两个旧partition的savedSiteData均仍为true。未读取真实Electron storage目录、未建立真实窗口/连接、未清除用户数据。脚本 `references/desk007-memory-probe.cjs`，结果 `references/desk007-memory-result.json`；sandbox-services SHA-256 `41c1544a22202af4aea477de0bf46300019eba4054957996b9e0f662c52e7c85`。
- 根因与影响：将“当前已实例化session集合”误当“全部持久MCP分区集合”；用户得到全部清理成功反馈，但此前应用的站点数据和缓存仍在。重新打开应用可能继续复用这些数据。
- 去重：12/01、12/04所有报告及全部历史issue命名Markdown检索 `clearMcpAppData|clearAllAppData|clearAllMcp|清除所有.*应用|MCP.*持久.*分区|MCP.*清.*重启` 等。06a第292行仅称“MCP应用数据清除均已对齐”，无已登记同义issue；BROWSER数据清理、MCP连接租约/目录缓存不是本项。按新遗漏登记，不重复计旧已登记功能。
- 边界与图片：只断言旧持久分区被漏清，不断言每种应用都必然写入敏感数据。后台存储覆盖差异以实际源码与内存执行结果为证，没有伪造参考截图；未进行真实应用重启/E2E。

## AUDIT261205-DESK-008 — W11SET-03 导出子项重开：XLSX/PPTX 导出成功但丢失富内容

- 状态：确认；P2；旧 `AUDIT261204-W11SET-03` 的 Office 导出保真子项部分重开，不作为新增功能重复计数。与FE004“保存无写回”、FE007“放映窗口仅文字”属于不同实际消费者。
- 触发：在富工作簿中设置单元格格式并添加图表/图片/对象，点击Export XLSX；或在演示稿添加图片、形状、图表并调整位置/背景，点击Export PPTX。导出后打开文件。
- 本地实际链：`frontend/src.v2/editors/WorkbookEditor.tsx:308-318` / `PresentationEditor.tsx:442-453` → `artifact-session-client.ts:1006-1012` → desktop preload artifactSession.export → `desktop/ipc-handlers.js:2774-2775` → `desktop/artifact-session-host.js:1383-1440` exportSession。返回的bytes随后真实进入 `saveBlobFile`，UI显示导出成功；不是仅未使用的备用serializer。
- 本地实际根因：`buildXlsxExportBuffer`从926行开始，仅序列化sheet cells的值/公式，styles.xml固定为一个空font/fill/border/xf，没有使用cell.style，也完全没有sheet.charts/objects的drawing/chart/media part及relationship。`buildPptxExportBuffer`从1025行开始，对每个element只取 `text||title||alt||[kind]`生成p:sp文字，丢弃图片数据、图表/形状类型、x/y/width/height、背景等；speakerNotes虽有notes关系，不能弥补可见内容。HTML导出同样仅文字div，但本条主要验收Office格式。
- 原版真实导出消费（现装26.1123 webview.asar）：`757458.8aed42493d.js` offset90629/90974将文件动作注册到实际编辑器 `exportFile({format:office?pptx/xlsx:...})`；不是Save的markSaved。`499522.7153631695.js:51641`实际presentation controller等待export-file响应，先hydrate images/HTML资产并复核generation，未就绪时报错；`912757.f94870c2f3.js:382700-384100`的worker从真实presentation对象export。Workbook controller为 `478456.d5900736ad.js:56591`，同样等待image hydration；worker `26904.23b3d2e7e1.js:257365`附近调用真实workbook.export。
- 原版实际serializer安装：`842271.f42a59b319.js`完整8668字符已读，`installPopcornArtifactNativeExport`注册presentation/workbook exporter。Presentation对完整toProto（含slides/elements/layouts/threads和connector references）只做溢出ID重映射后 `Presentation.encode(...).finish()`→`PptxExport.ExportProtoToPptx`；Workbook将完整toProto编码交给 `XlsxExport.ExportProtoToXlsx`。无本地这种把所有element压成文字的分支。原版底层WASM未在本轮执行，不宣称跨Office应用实际渲染测试。
- 参考SHA-256：757458 `53fa6d32452a44797af3721a14f7f2544340c4a5bd3682f8bb5e14bf855e060c`；478456 `3391d26994697754c9574d9857702dca98e98d41e522398945aa75728608b302`；499522 `b8b13126de3d31615622b3c22c99a650cb3bd457f781b587c6757e4fc0a5e053`；912757 `622a1e8c02d830296a11713cf25a6881d7056aeecb48c7cf8f22c285709eced9`；842271 `48d670a31879862f0362907ed8de0c02c56b01649c092a5684597520c640201c`；26904 `4e9c0801789085c5544b55c6cfb5f77d218293ba2ac6744e81855a45f742d5d6`。offset为Unicode字符，非行号。
- 最小生产模块复现：完整artifact-session-host在Node vm运行，filesystem/net替换为空对象，未启动host socket；实际createSession→exportSession，ZIP builder替换为只捕获传入XML entries的内存函数。含加粗/红填充/图表/图片的工作簿仅输出6个基础part，cell文字存在，但bold/fill/chart/drawing/media均不存在；含图片/椭圆/图表的PPTX只有slide/notes基础part，image/chart media、p:pic、a:xfrm、p:bg均不存在，图片alt和`[shape]`变成文字。脚本 `references/desk008-memory-probe.cjs` 和结果 `references/desk008-memory-result.json`。此探针证明真实serializer遗漏，不声称生成真实ZIP后完成Office往返。
- 源码SHA：artifact-session-host `03016890b7298ed7c63af0ea8e103371045448e0aa70061d193bfee1baaa74a2`。该文件1740行已全文显示阅读；其他CRDT/公式等分支仍待全面参考对照。
- 用户影响：界面提供的富对象/样式在导出文件中无可恢复表示，成功反馈不能代表编辑结果已完整导出。仅能保留单元格基础值/公式和演示文字等子集。
- 去重与验证缺口：报告68 W11SET-03明确要求xlsx/pptx读写/导出；110b只核XLSX公式仍可导出及PPTX ZIP/XML可解析/notes关系，并未验证图片/图表/样式/几何。前端责任方确认现有FE004/007未登记该导出serializer；两个历史审计目录相关关键词检索无同义条目，按旧W11SET03独立未闭合子项归档。
- 图片：此轮没有真实Office渲染截图；以两端真实export入口、原版完整proto consumer和本地XML捕获为依据，不生成假参考图。

## AUDIT261205-DESK-009 — 删除的远程会话仍留在桌面目录缓存，下次冷启动重新出现在侧栏

- 状态：确认；P2；新增删除同步遗漏，关联旧`W8DT1-05`/`WORKER-01`的持久目录与冷启动水合。源码链和真实生产模块内存复现；未跑Electron端到端。
- 触发：SSH/WSL远程窗口已有会话写入桌面SQLite目录；删除会话并收到成功的权威库存更新后，关闭并重开该远程窗口，服务端库存尚未到达或连接暂不可用。删除最后一个会话是最小触发；删除部分会话也没有删除同步。此处不声称后端会话内容被恢复。
- MiniCode实际入口：`frontend/src.v2/desktop/DeferredDesktopEffects.tsx:12`启动`startThreadCatalogSync`；`stores/chat-slice.ts:1071–1079`发真实conversation.delete；`chat/sessionEvents.ts:1646–1810`把权威库存/removed_conversation_ids消费为新conversations并更新revision。`threadCatalogSync.ts:176–200`只upsert仍在列表的线程，权威空列表也被length===0守卫直接跳过；payload没有removed IDs。`desktop/preload.js:463–465`和`ipc-handlers.js:1245–1268`仅暴露upsert/list，没有删除消费者。
- 持久层：`desktop/thread-catalog-worker.js:416–503`的upsert只INSERT/UPDATE，`:524–544`removeThread本身确能删除；但是全生产调用仅`:805`启动文件扫描消费本地manifest.deleted。`desktop/main.js:2533–2541`扫描hostId固定local，不能清理远程host缓存；前端消费者和主进程没有接入store.removeThread。
- 重新显示：`threadCatalogSync.ts:90–119,126–148`在conversations为空且revision为0时，从sidebar.getInitialBootstrap或threadCatalog.list按hostId注入缓存；因此远程已删记录被重新放入侧栏。收到后端权威库存会再次纠正当前UI，但旧SQLite记录仍保留，下次冷启仍可能重现。影响限定侧栏缓存陈旧和误导的已删记录，不扩大成后端数据复活/真实搜索命中。
- 原版参考：当前app.asar main chunk SHA`8cf69aecc1b09a8796ae3608ae5843594b2cce7bf2e3a9682527273f20774520`。实际构造`threadCatalogSyncManager`3576062、`eRY.attachSource`3410967起通过3413130订阅source；本地/远程appserver source `subscribeNotifications`3434967包含thread/deleted/archived。`eRN.applyNotification`3394189收到两类通知即调用`removeThreadFromCatalog`3396565，取消刷新并执行`store.applyAuthoritativeRemoval`，发布目录删除mutation；不等下一次本地磁盘扫描。offset均为Python Unicode字符。
- 动态证据：`references/desk009-memory-probe.cjs`执行完整真实`threadCatalogSync.ts`（TypeScript仅转译）及完整`thread-catalog-worker.js`，SQLite真实`:memory:`；store订阅/runtime/native传输为内存替身。初始远程1条→权威空库存revision2→upsertCalls仍仅1次→catalog仍1条→新renderer冷启动hydrate返回1并重现deleted-thread。另执行原版未修改的实际applyNotification和removeThreadFromCatalog方法，store替身连接同一个内存engine，真实thread/deleted调用后0条。输出在`references/desk009-memory-result.json`。不建真实窗口、连接远程、读取用户数据或写磁盘数据库。
- 去重：历史12/01、12/04及当前账本检索threadCatalogSync、catalog删除/冷启动已删缓存等；旧报告83只验证upsert/list/bootstrap已接线，76b只验证本地启动扫描可写库，均未覆盖删除增量。此项与全局搜索未消费native chatSearch（主审/前端另外核对）不同；不重复登记搜索或离线投影器缺失。
- 修复边界：应消费真实删除/权威removed IDs或完整快照语义；不能把分页库存中未出现的线程一律删除。现有partial_inventory语义必须保留。
- 图片：缓存删除是状态同步差异，本轮提供源码与内存快照，不伪造参考截图。

## AUDIT261205-DESK-010 — Windows更新备份的EFS回退在日志回调处抛ReferenceError，尚未开始流式复制就失败

- 状态：确认；P2；旧`AUDIT261204-W8DT1-13`的Windows EFS回退子项重开，不重开Mac搬移/Rosetta/深链续传。
- 触发：Windows已打包应用下载更新后通过预检，需创建当前版本回滚备份；首次`fs.promises.cp`遇到`errno===6000`或`ERROR_ENCRYPTION_FAILED`，且没有可复用备份。普通成功复制不触发本缺陷。
- 实际MiniCode链：`desktop/preload.js:620`→`ipc-handlers.js:2630`→`updater.install:1146–1194`→`executeInstallTransaction:1132–1143`→`createRollbackBackup:356–402`。`:392`向实际`copyDirectoryAllowDecryptedDestinationOnEncryptionFailure`传`logger:(...args)=>updaterState.logger?.(...args)`，但updaterState在整个模块从未声明；真实日志函数是顶层appendDesktopLog。`platform-resilience.js:147–155`识别EFS后先调用logger，因此ReferenceError先于创建AbortController/读取目录/流式管道，安装catch返回install_failed。
- 原版参考：当前app.asar `.vite/build/early-bootstrap-904-7cf0df7d2b242d62.js`全文，SHA`2e5e79d050f1861dff8484d9aaf4057a8da43b3d165b9eda004fefdc9580cfae`；真实helper在Windows errno6000时记录日志后以60秒AbortController预算执行stream-copy，拒绝reparse points。当前main366433附近有真实插件资源复制消费者使用该helper。本条以helper行为和本地实际更新消费者为证，**不将原版插件安装消费者伪称为原版更新器回滚链**。
- 动态证据：`references/desk010-memory-probe.cjs`执行完整真实updater+platform-resilience模块，模拟Windows平台和EFS复制错误，所有fs/stream/process依赖都是内存替身。结果ReferenceError `updaterState is not defined`，nativeCopy=1、readdir=0、pipeline=0。对照同一真实本地helper配有效logger，fallbackUsed=true且streamedFiles=1；运行原版904完整实际module同样streamedFiles=1，无错误。结果`references/desk010-memory-result.json`。不执行真实Windows/EFS操作、不安装更新、不写用户文件或目录。
- 用户影响：原本可由已实现流式回退处理的EFS复制错误，被错误日志绑定变成安装失败；更新停留在可重试状态。没有证据称现有安装内容丢失或原有应用不可用。
- 去重/旧门禁：12/04报告100第247/279行把EFS回退“已接入updater”列为对齐，主账W8DT1-13经100/100b打勾；旧条目包含泛化EFS能力，未检查此真实消费者logger。源码检索updaterState只有392行，不是可选注入或平台global。
- 图片：错误发生于更新备份调用链，以可重复内存异常和两端真实helper为证，无伪造界面截图。

## AUDIT261205-DESK-011 — W11SET-03 模板选择交互子项重开：同名 choose 工具由模型直接选定，未请求用户选择、上传或取消

- 状态：确认；P2；旧 `AUDIT261204-W11SET-03` 模板选择器交互子项重开，与 DESK008 导出、FE004 保存和 FE007 放映为不同消费者。前端责任方确认未另建重复条目。
- 触发：本地桌面会话已注册模板 MCP，模型在文档/表格/演示任务中调用 `choose_artifact_template`。本条针对原版模板选择功能启用、非 WSL 的 local 场景；不将尚未启用该 gate 的账户视为必然具备选择器。
- 原版真实注册链：26.1123 app.asar main chunk 的 `enT` 从 Unicode offset1828470 起检查非WSL、运行时与 `artifact-template-picker/server.mjs` 资源存在，构造 `mcp_servers.openai_artifact_template_picker`；实际 `buildMcpCodexConfig` 1833xxx 的local分支检查 `desktopFeatureAvailability.artifactTemplatePicker` 并从 `listSkills` 注入启用模板。Webview `284189.39adf92c76.js` 368419附近实际发送 feature 事件，条件含 `template_elicitation_enabled`。main SHA 同 DESK009，不把单独工具脚本当未消费死代码。
- 原版实际行为：`/Applications/ChatGPT.app/Contents/Resources/artifact-template-picker/server.mjs:581–726` 的 choose 接 `artifactKind/templates`，验证候选并按模型排序提供至多10项，构造带预览图的 `x-openai-input` 文件选项及 Office 扩展名上传入口；调用 `requestClient` 等待 `openai/elicitation/create`（兼容 `openai/form`）答复，或经 MCP2026 input_required continuation 等待。`:728–852` 只在用户 accept 后返回 selected；cancel/decline返回对应状态；上传引用后再次询问是否保存为复用模板。缺少客户端扩展时明确返回 unsupported，不静默代用户选定。
- 原版接收消费者：Rust `rmcp-client/src/elicitation_client_service.rs:278–298` 将实际 openai/form 和 openai/elicitation/create request 交给 create_elicitation；当前 Webview `359766.191c3313b2.js` 56000–63000实际 e3 文件选项组件消费 `x-openai-input`、渲染选项与Upload、以 workspaceFiles.getMetadata/accept 限制本地文件。`400187.2ef54b8a93.js` 6066200–6071300的 q475/K0rn校验文件选项和旧imagePicker响应。此轮只读这些实际范围，未宣称整前端bundle已读或真实UI运行。
- MiniCode真实生产链：`desktop/main.js:1938–1944,1972` 把本地picker脚本注入backend env；`backend/mcp/artifact_template_picker.py:89–161` 在本地环境、MCP未禁用、策略允许时注册，`loop_bootstrap.py:752–754` 与 `turn_iteration_runtime.py:247–249` 实际调用。`desktop/artifact-template-picker-mcp.mjs:317–338` 的同名工具schema仅接模型给定 templateId；`:408–469` 同步扫描、匹配、返回 `{selected}`，不发任何服务器向客户端的表单请求。完整stdio实现只写工具响应，没有选择/取消/上传状态机。一般MCP调用审批不能替代模板预览选择。
- 动态证据：`references/desk011-memory-probe.cjs` 将两端完整真实模块加载进Node vm，仅适配ES模块载入语法，所有模板、fs、process/stdin/stdout均为内存fixture。原版真实choose发1个预览选项及.docx上传请求，分别验证 cancel→cancelled、accept选项→selected、accept上传→第二次保存询问→decline→uploaded/saveForFutureUse=false。本地真实choose成功立即selected，clientRequestCount=0；直接传原版规范参数则Invalid templateId。结果在 `references/desk011-memory-result.json`。原版测试范围为非Work的有状态stdio扩展；未运行MCP2026 continuation、真实MCP宿主/UI或用户文件操作。
- 根因与影响：同名工具被实现为模型可调用的目录查找，省略用户决策往返与参考上传流程；用户无法在该功能内查看候选预览、自行选择/取消或上传自己的Office参考。此处没有推断所有普通附件上传失效，也不把参数差异本身当唯一用户缺陷。
- 去重/旧验证：报告68 W11SET-03明确交互选择模板，主账经110b/117b/128闭合；报告128的Template Picker探针只执行 initialize→tools/list→list_artifact_templates，未调用choose或回答form。110b W10DW8-03验证header framing/路径防逃逸，未覆盖用户选择。新问题只是旧条目尚未闭合的选择交互子项。
- 参考SHA：原picker `c2d883df35d49679d23eb6e15be4ae476d157dd75b77fe9a3fe9686186a84811`；本地picker `7d8a3047b13ae2f30e0eb9218e99c32622bb52b69dfbe4a10772a1ab84b4e26e`；webview284189 `5cc4a9e2c30190470a49b5f7ada84ac49ccd1c6066317848ba29fb797bb9af37`；359766 `d12f5f3300d8bb948868b8cc340820e879542f82d8cfd7add09f7737fc3b1a61`；400187 `90bd1238254ebca0fc275a885175682f0015d2fbc624953d68968f604b2fbd55`。bundle offset均为Python Unicode字符位置。
- 图片：本轮未操作用户应用打开选择器，未产出真实截图；预览/上传/取消依据原版实际schema与组件源码和服务器请求探针，不生成示意图冒充参考。

## AUDIT261205-DESK-012 — SKL-04 校验脚本子项重开：插件创建器对 Agent Plugins 根清单误报通过，实际导入拒绝

- 状态：确认；P2；旧 `AUDIT261204-SKL-04` 的plugin-creator确定性校验子项部分重开。问题仅限创建工作流的独立helper，不将已存在的后端导入守卫判作失效。
- 触发：用户通过“创建插件”或显式plugin-creator创建/校验根`plugin.json`格式的Agent Plugins包，然后按照技能要求运行`skills/plugin-creator/scripts/validate_plugin.py`。根清单使用不支持的schema版本或Agent Plugins不允许的下划线名称时，helper仍输出成功；后续导入/打包被生产解析器拒绝。
- 真实本地入口：`frontend/src.v2/overlays/PluginsTab.tsx:192–214,235–241`的“创建插件”按钮生成含`$plugin-creator`的会话草稿；`skills/plugin-creator/SKILL.md:24–27,116–147`明确支持根Agent Plugins清单并要求运行helper。真实后端`plugin_settings_service.py:1014–1020`在安装前调用`validate_plugin_directory`，`backend/plugins/package.py:188–218`调用`_validate_plugin_manifest`，后者位于`backend/plugins/manifest.py:484–514`，其中`:510`使用`_resolve_plugin_manifest`，根清单进入`source_agent_manifest.resolve_agent_manifest`并执行正确版本/名称检查。因此helper成功不意味着包可导入。
- 根因：helper的`_find_manifest:86–101`只检查`$schema`是字符串，不要求Agent Plugins前缀/受支持版本；`validate_plugin:451`丢弃`_manifest_format`，随后按旧格式使用允许下划线的名称规则和必填description。真实根清单reader区分schema并使用Agent Plugins名称规则，description可省略；helper因此既有错误放行，也会误拒合法的省略description清单。相同未分格式设计还使helper只找`.mcp.json`、不检查Agent Plugins固定`mcp.json`及`extensions.com.openai`，其中MCP缺检已作内存证据，不扩大成任意插件执行绕过。
- 原版真实规则与消费者：`.tmp/codex-src/codex-rs/utils/plugins/src/plugin_namespace.rs:27–81`区分Supported/Unsupported/Unrelated并按前缀选择根清单；`core-plugins/src/manifest/manifest_cache.rs:60–102`实际load→`manifest.rs:250–264`按根路径dispatch→`agent_plugin_manifest.rs:64–235`校验schema/name、可选description并设置`./skills`、`./mcp.json`及com.openai扩展。agent_plugin_manifest全文235行已显示，其他文件仅上述实际范围。原版Desktop旧26.1120 webview `49792.d8d33ace73.js` Unicode2450000–2451500/2521300–2522700会实际消费plugin-creator工具命令exitCode0和`Plugin validation passed: `前缀进行产物统计；这证明成功协议有消费者，不冒称该统计是导入验收或已读到原版helper实现。
- 动态证据：`references/desk012-memory-probe.py`加载完整真实validator、layout与source_agent_manifest，只将Path/os filesystem依赖替换为内存实现，实际调用helper main。有效根包正控exit0；schema9.0.0、`sample_bad`均exit0/成功文案，但生产resolver分别抛unsupported/invalid；合法省略description根包helper exit1，生产resolver接受。无关schema同时有有效legacy清单时，helper检查错误根文件，真实layout选择legacy；畸形`mcp.json`也未阻止helper成功。结果留`references/desk012-memory-result.json`。没有创建真实插件目录、读个人配置、导入/安装或运行UI；Rust原版规则为源码对照，未声称执行原版Rust或helper。
- 去重：12/04主账SKL04经159/159b闭合；159只验证有效legacy包、扁平skills越界、绝对mcpServers和软链，不含根Agent Plugins格式。当前各域和12/01/12/04主账未登记此helper与真实reader的格式分歧。W4MP16覆盖的是后端清单路径验证，与本项的模型工作流helper不同。
- SHA-256：helper `4b9eb722eb729ce506f6a556cb69e5801a9c8e9682349d205fd31887690f2db9`；本地resolver `7252aaaab0bbbebf4c72acd6e4ec3726e19edc131df272bcb9d143261853e649`；layout `1136ca4a3b55798c5675a5be3fb8f37f1c1e824ac5060a9afc561014663e9d93`；原版agent_plugin_manifest `b348afc392160d9711f6deef8bafacb9d826be900bd4abfdf3a33897d0de2b7b`，plugin_namespace `b67fb409ff1fb0f3d9ac716127ea41db4432a3adde51e9d24cfd76f899b08e14`。
- 图片：CLI校验与真实解析规则差异，提供源码和内存stdout证据，未制造参考截图。等待主审独立复核，不将本条计作全量审计完成。

## AUDIT261205-DESK-013 — NAT-03 回退语义子项重开：缺原生引擎时，已批准前缀放行后续禁令并解除整个复合命令的沙箱

- 状态：确认；P1；旧 `AUDIT261204-NAT-03` 的缺原生引擎回退语义部分重开。原二进制缺失导致启动崩溃、超时/解码修复仍然存在，本项不重报这些已修复行为。
- 触发：原生execpolicy不可用，进入Python fallback；会话已经批准某个可复用前缀，例如`["echo"]`，之后请求`echo ok; printf second`。该请求不需要显式提权，甚至第二段存在managed `printf forbidden`规则也会漏过。仓库实际只带arm64 macOS和x64 Windows产物；Linux、Intel Mac、ARM64 Windows未另配`MINICODE_EXECPOLICY_DIR`或PATH引擎时真实可达。`desktop/scripts/verify-release-before-pack.js:130–146`明确`degradedFallbackAllowed:true`，`:156–158`缺mac架构引擎只警告Python回退，发布入口没有要求此路径必须停用。当前macOS探针以不存在的runtime目录模拟同一分支，不宣称已跨平台运行。
- 原版期望：`.tmp/codex-src/codex-rs/shell-command/src/bash.rs:24–128`按真实语法拆解`sh/bash/zsh -c/-lc`中的`;`、`&&`等纯命令序列；`core/src/exec_policy.rs:342–407,492–506,971–1001`对全部子命令求值，只有每一段明确命中allow规则才允许bypass。第二段命中forbidden必须拒绝；未命中allow的安全第二段即使允许执行也继续受原沙箱约束。原版`:772–795`读取并解析实际`.rules`来源。MiniCode已打包Rust生产路径`desktop/native-execpolicy/src/lib.rs:102–130,168–175`正确加载sources/环境overlay，`src/source_requirement.rs:126–247`也保留逐段决策和all判断，差异集中于Python回退分支。
- 本地根因：`backend/permissions/native_execpolicy.py:144–157`对整个shell脚本仅做`shlex.split`，得到`["echo","ok;","printf","second"]`这一个伪argv；`:212–226`只检查其首个前缀，漏掉后续managed禁止命令，`:253–270`再用已批准的echo前缀把整段脚本标成`skip,bypass_sandbox=True`。同一fallback完全不消费`sources`/`environment_sources`，`:275–279`在never/use_default下无条件skip；因此即使单独`printf second`在可信`.rules`里被禁止，也会绕过该规则按原沙箱继续运行。此源规则场景独立于分号解析，并归同一回退语义问题。
- 真实消费者链：`ExecPolicyOwner.command_requirement`（`backend/permissions/exec_policy.py:259–285`）携带全部policy输入并直接消费fallback结果；`RunCommandTool.capture_exec_policy`（`backend/tools/command_tool.py:608–716`）通过`command_support.py:528–588`冻结完整shell argv，未预先拆解。`backend/agent/tool_execution.py:353–380,392–400`把真实capture交给checker；`backend/permissions/checker.py:1278–1409`在无其他deny/ask/strict review时将skip映射AUTO。execute`:763–778`校验原请求digest后按`first_attempt_override`升级；foreground`:1324–1379`将同一完整脚本和升级后policy交给最终runner。`SandboxPolicy.escalated_preserving_denied_reads`（`backend/sandbox/policy.py:503–519`）在没有denied-read约束时切为unrestricted。
- 最小动态证据：`references/desk013-memory-probe.py`直接导入未修改的生产模块，运行真实freeze→capture→owner/runtime→PermissionChecker.evaluate→execute→foreground。仅将最终command_runner替换成内存捕获，所有subprocess创建都抛错；worktree环境持久配置读取换成identity函数，批准前缀/sources作为已有owner状态fixture，未调用持久化批准。6例结果保存在`references/desk013-memory-result.json`：简单已批准echo正常通过；单独managed禁止printf被deny；echo加后续禁止/未批准printf均AUTO、当前请求批准数0，原完整argv到达runner，profile由restricted变unrestricted、disable_os_sandbox=true、network=true；可信source禁止printf配never仍到达受限runner；allow_unsandboxed_commands=false正控在runner前被拒绝。没有执行任何shell或原生求值器，Rust期望是源码对照，不是动态执行原版。
- 边界：静态/会话deny、内容deny/ask、strict_auto_review仍可阻止此路径；denied-read限制和`allow_unsandboxed_commands=false`继续限制升级。本项不声称这些独立防线失效。危险命令heuristics在fallback也缺失，但尚未另作真实consumer探针，不混入已实证场景。
- 去重/旧门禁：12/04主账NAT03标`[x]`并指向`c4bf9025`+`923622a7`/Gate122；`122-peer-gate-923622a7.md:18`只证明简单forbidden/needs_human_approval/needs_approval和进程超时/编码，未覆盖批准前缀后的复合命令、bypass条件、可信source规则。已检索主账与当前各域，backend-core确认无重复；作为NAT03回退语义部分重开，不计新平台功能。
- SHA与图片：本地6个直接生产文件SHA存于探针结果；原版Rust实际读取范围和SHA存coverage。行为是策略/执行边界差异，以源码和内存参数捕获为证，没有生成参考截图或操作真实用户应用。等待主审独立复核。

## AUDIT261205-DESK-014 — BROWSER-03 配额语义子项重开：WebMCP 按 frame 截断后合并，缺少页面总限额与反复注册停用

- 状态：确认；P2；旧 `AUDIT261204-BROWSER-03` 的 WebMCP 配额子项重开。不重开鼠标侧键、拖图、toolchange 通知等已修复分支。
- 触发与可达性：内置浏览器和 WebMCP 已启用，且会话显式启用 `browser_control`，或没有可用的默认原生 CUA 浏览器工具，调用 `webmcp_list_tools`。`backend/services/tool_registry_factory.py:273–274` 按 browser_use 注册真实工具；`backend/mcp/cua_selection.py:74–89` 在 requested policy 明确启用工具时不把它从目录剔除；`browser_control_tool.py:368–421` 准备后通过 `EmbeddedBrowserService`，后者`:443–476` 发往已认证 `/v1/command`。默认原生 CUA 的 `CUA_BROWSER_ACTIONS` 排除这两个 WebMCP action，因此本项不声称默认 CUA 自动触发，也不把默认工具暴露缺失混入。
- 原版真实工具消费者：当前 `/Applications/ChatGPT.app/Contents/Resources/cua_node/lib/node_modules/@oai/browser-desktop/scripts/browser-service-core.mjs`，SHA-256 `9768c9624dfab3f67f8bf121e6a5b96295bf866fdb4c1d37b48fd1a51efe512a`。`fetchTools`（Unicode offset390170–392090）调用真实 WebMcpListTools command，注册导出在1199700–1201840；`nK`1679481起先审批再调用`hv`。`VG`1671371起跨全部frame汇集工具，`hv`1673619–1678392读取动态limits（缺省100工具、65536描述符字节、10次注册内容变化）。超数量或超总字节时把页面`disabled=true`并抛明确错误，不返回部分列表；注册内容第11次变化也禁用，此后同页面缩回限额仍拒绝，主frame导航才重置。独立原版UI inventory也在当前app.asar main2299634附近执行跨frame总限额，但本项以真实工具消费者为准，没有把UI库存当模型执行路径。
- 本地实际行为：`desktop/browser-webmcp.js:3–17,64–77` 固定每frame64工具/262144字节，对超量工具break、超字节单项continue，静默返回部分列表；`desktop/embedded-browser-manager.js:2096–2103`总返回该固定policy，`:5113–5135`逐frame调用helper并把结果合并入registrations，没有页面总量/字节检查。`:2106–2110`仅递增generation并清除句柄，没有原版注册变化计数与页面禁用状态。权限deny与原document守卫仍有效，不是权限绕过。
- 动态证据：`references/desk014-memory-probe.cjs`执行完整未修改的本地manager和page helper，window/frame/settings为纯内存fixture；执行原版未修改的limits/hv/rK/bv等真实consumer，native inventory、权限及合法schema解析用受控fixture。结果`references/desk014-memory-result.json`：2工具正控两端都返回2；80个合法工具原版返回80、本地仅64；单frame101原版停用、本地返回64；两个frame各60原版停用、本地返回120；单个70000字符描述符原版停用、本地返回1（响应70326字节）；缩小后原版继续禁用、本地立即返回；12次注册内容变化本地每次均返回，原版第11次起因registration_changes禁用。没有真实浏览器、网络、用户配置、shell或端到端审批执行。
- 根因与影响：原版的页面级完整性/限额状态机被实现成独立frame的宽松过滤，合法65–100工具可能静默缺失，多frame目录总量可以随frame数量继续增长，频繁改变注册的页面不受原版停用约束。界面已有WebMCP开关不能替代该配额规则。
- 去重与旧门禁：12/04主账BROWSER-03在261行标已完成，指向92b/619e1ddf。92b全文只复验相关拖图超时条目，未覆盖跨frame总量、65536字节和注册变化；旧04报告243–255明确要求原版配额，现实现仍有上述语义差异。检索12/01/12/04/当前分域主账未找到这些边界的新条目，backend-core确认无重复。按旧配额子项重开，不将固定常量差异孤立成另一条issue。
- 参考边界与图片：两端函数的内存行为已核；原版完整bundle没有全部逐字审阅，仅上述实际consumer范围。无真实UI截图，采用源码及可重复目录结果，不制作参考示意图。主审已独立全文复核探针、实际helper/manager/可达性与原版hv/VG/nK，并复跑成功，确认此配额子项未闭合。

## 待核对队列

主分配截至批次24为306 read-not-compared、43 resource-reviewed、4 partial、30未记录。已逐行全文显示337文本文件（306源码/文档、31文本资源），另外12二进制仅完成资源检查，不冒充源码全文阅读。仍需逐分支对照真实参考，继续其余desktop文件、测试及配置；压缩历史配置/触发链仅候选待核。尚未完成文件不得因本项确认而标记全量已审。
