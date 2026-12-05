# Desktop 阅读记录（进行中）

## 有效任务与连续性

- 主审在当前恢复点再次明确：有效用户 external_goal 是“一个个仔细去看去核对，从前端后端一字不漏看，还有哪里没有对齐，记录 issue，必要时提供图片参考”，最新强调“一字不漏注意对比 codexsrc 和 codex 桌面端源码行为功能交互”。后续授权取代早期只看不改；本域仅允许写审计文档。压缩后继续此目标，不再返回仅统计旧 checkbox。
- 主审在本次上下文续接后确认，当前有效目标是用户后续要求“一个个仔细去看去核对，从前端后端，一字不漏看，还有哪里没有对齐，记录 issue，必要时提供图片参考”，并强调“开多 agent 干活”“一字不漏注意对比 codexsrc 和 codex 桌面端源码行为功能交互”。这不是早期只统计 checkbox 的任务。
- 继续只写本域审计目录，产品、测试、其他审计目录与 Git 状态均不修改。完整阅读与完整对照分开计数；持续到主审调整任务，不因若干已发现项自行结束。

## 批次 00：范围与已知遗漏落档

- 已读项目 `AGENTS.md` 与上级 `AUDIT_PLAN.md`，核对 cwd、分支、HEAD、工作树。主审清单 `desktop/assigned-files.json` 共 383 文件。清单不是已读证明。
- `frontend/src.v2/stores/browser-workbench.ts:1-127` 完整阅读（跨域只读），对照原版页面恢复链；具体遗漏见 `AUDIT261205-DESK-001`。归属转换、关闭事件投影、媒体活动集合的全部参考分支尚未核完，文件状态仍为 `read-not-compared`。
- `desktop/embedded-browser-bridge.js:1-487` 分两段完整阅读：认证→window binding→capture signer→operation admission→approval暂停计时→cancel/wait/receipt→remote URL mapping→start/stop/releaseWindow。原版等价 HTTP bridge 非直接同构，正在向原版 BrowserUse/runtime consumer 追踪；标记 `read-not-compared`。
- `desktop/embedded-browser-manager.js:1-520` 已分段阅读，另读 `3250-3278,3915-3951,6167-6210` 复核生命周期。最初长输出发生截断的中段以 `280-520` 补读，不把未显示内容计作已读。
- 已在当前 26.1123 asar 只读核验预算/挂起/恢复真实消费，并用旧版前端的实际恢复/ACK 消费补齐前后端链；参考定位和 SHA 见 issue。
- 历史去重覆盖主账与分域、output 全部 issue 命名 Markdown；未把 live 跨窗迁移或关闭清理误当作冷恢复覆盖。
- 未执行动态复现，未修改任何产品文件或其他审计目录。下一段从 manager 521 开始，优先读完浏览器设置、权限、会话、创建、迁移、关闭以及 shutdown 导出消费。

## 批次 01：browser manager 4640 行与 bridge/workbench 614 行

- manager 实读范围扩展为 `1-2050,3250-3278,3915-6475`，合计 4640 行；bridge 487 行、跨域 workbench 127 行保持原 SHA。所有段落有实际显示审阅，未用搜索/统计冒充全读。
- 调用链已追到：create 的 owner 校验/异步批准/DNS 后 request identity、live view handoff；viewport/occlusion deferred hide；按时间清 browsing data；captured BrowserUse admission/原页面校验；file chooser/CDP/WebMCP/下载授权；评论/设计覆层；恢复代际；跨窗口 handoff TTL；disposeAll/releaseWindow。
- 已核实 browser workbench 的 URL 持久化与 live WebContentsView 转移和原版 cold/suspended 持久导航状态不同，DESK-001 结论保持。
- 尚未核完的风险候选不登记为确认 issue：handoff ID 生成长度与 assertViewId 限制、跨窗在途请求归属、权限/清理时间范围、扩展加载失败反馈。需读完生产入口和真实参考，再语义去重既有修复。
- 当前未新增第二项：本批以完整阅读建立真实调用链，不把源码疑点直接等同原版差异。下一队列 `2051-3249,3279-3914`，然后 native-browser-proxy / browser-use-permissions / browser-cdp-policy / browser-command-capture / browser-webmcp / browser-history。

## 批次 02：manager 全读完成；浏览器依赖完整阅读

- `embedded-browser-manager.js:1-6475` 已分段逐行显示审阅。文件从 partial 更新为 read-not-compared，避免仅一个生命周期对照便误报所有分支已核完。
- 新完整阅读：browser-use-permissions 330、browser-cdp-policy 91、browser-command-capture 53、browser-webmcp 103、native-browser-proxy 400、browser-history 420、browser-bookmarks 216、browser-personal-data 199、browser-password-preload 660、browser-autofill 317、browser-profile-import 374 行。含之前bridge，主分配已完整阅读13文件；另跨域workbench完整，主入口main/ipc仅partial。
- Rust参考完整阅读：config/src/browser_use.rs 1–26、browser_computer_use_requirements.rs 1–141、in_app_browser_requirements.rs 1–14、in_app_browser_requirements_tests.rs 1–144、app-server-protocol/src/protocol/v2/browser_use_config.rs 1–25；app-server/src/request_processors/config_processor.rs只读560–607。不以协议字段存在当作消费者证明，继续追到Desktop真实isImportAllowed。
- 新落档两条旧问题部分重开：DESK-002正式导入deny键未消费；DESK-003新窗口未登记受管contents被onBeforeRequest取消。两项各用Node vm执行真实生产函数，仅内存替身依赖复现，未启动或操作用户浏览器/网络。准确复现边界见issue。
- WebMCP候选尚未结论：原版host UI inventory汇总frames后按65536bytes/all-or-empty处理，本地每frame最多64/262144截取。原版webMcp gate默认false、工具消费者与UI inventory是否同一路径仍需对照，暂不新增确认项。旧BROWSER-03已包含配额，若证实应局部重开。
- 同步审阅旧门禁81/81b与实际测试，确认new-window旧单测仅记录回调，不经过main.js真实popup/shared session。
- 下一队列：main/preload/ipc浏览器入口剩余范围；cdp-bridge与codex-rs网络/配置真实消费；browser tests与profile/autofill参考；随后窗口、MCP sandbox、skills。清单383文件，全量仍在进行。

## 批次 03：CDP与主进程、preload全文阅读

- `cdp-bridge.js:1-692`、`main.js:1-3045`、`preload.js:1-1003` 均已完整显示阅读；主清单完整阅读增至16文件，尚未逐分支全面对照，继续标read-not-compared。`ipc-handlers.js`新增1–450，先前1570–1665、2100–2190为局部跨域验证；测试2270–2305截断段已完整补读。
- 追踪了从真实main注入依赖到preload暴露、主窗口导航/崩溃/关闭资源清理、原生菜单快捷键让渡、通知静音与dot生命周期、深链队列、sidecar启动/恢复/退出与托管session策略。无新增确认issue，疑点需跟到真实消费者与Codex相应行为后再落档。
- 此批未运行构建或写产品文件。下一段ipc451开始完成真实IPC所有入口，再沿window-manager/security/平台与Codex host对应状态机核对。

## 批次 04：IPC与窗口、安全完整阅读

- 补齐 `ipc-handlers.js:1–2848`；完整阅读 `window-manager.js:1–1049`、`window-lifecycle.js:1–116`、`window-appearance.js:1–114`、`security.js:1–578`。主分配全文阅读至21文件，当前版本均read-not-compared，不能宣称21文件所有分支对齐。主审首批提交6f61bab1期间暂停审计写入，以上只读继续后现补记。
- 追到Main IPC sender/mainFrame鉴权、remote转发、session/host作用域、file/URL handoff、原生目录选择与信任ledger、系统路径保护、所有窗口和辅助窗口创建关闭/未保存评论/草稿unload屏障、跨窗Slideshow与renderer导航守卫。
- 关闭快捷键来源候选已读frontend实际consumer、旧application-menu测试的真实MenuItem包装语义、原版Reflect.apply调用与closeWindow keyboardRequests控制器。调用参数经Electron包装传到回调第三参，不能仅凭execute调用形式断言来源丢失，未立项。旧test仅部分阅读并明记范围。
- 放映HTML对elements仅以div/textContent重建、丢弃定位/图片等已发前端责任方交叉核实，其将结合PresentationEditor及原版renderer统一处理，避免重复登记。
- 下一步完整读preferences/managed-network/worktree-trust/deep-link/平台依赖并与原版真实window/菜单/权限消费比对；审计继续。

## 批次 05：配置、深链、平台完整阅读；最后 macOS 主窗差异确认

- 新完整显示阅读 preferences 1–666、managed-network-policy 1–132、worktree-trust 1–54、deep-link 1–779、platform-resilience 1–520；deep-link 401–549 的首次聚合输出截断后已独立补读，550–779 已显示。主分配全文阅读累计 26 文件，全面参考对照尚未完成，保持 read-not-compared。
- 源码追踪 macOS 主窗 close→closed→onMainWindowClosed→releaseWindowResources→browser/PTY 释放→activate 重新 startup；对照当前 26.1123 和旧 26.1120 真实 primary 窗口 close、activate、showLastActivePrimaryWindow、ensureWindow 消费者，确认 DESK-004。使用 Node vm 执行本地完整生产模块及原版真实 close closure，依赖仅内存替身；未操作真实窗口/文件/终端。
- 参考实际显示审阅（26.1123 main chunk Unicode 字符范围）：3834800–3835600、3845000–3846900、3884400–3889000、3840050–3841150、3963800–3964650、4105400–4107200、3828884–3830084。宽搜索存在输出截断，只有明确显示/补读范围计为已读，未将整 chunk 计作已审。旧 26.1120 close 分支 3817234–3819434 已显示。
- pty-manager 为新 partial：770–850、930–970；完整读 browser manager 的 releaseWindow 再次核对。未借上述局部读数宣称 PTY 全文件对照完成。
- 前端责任方已将放映链确认并登记 FE-007：由其统一维护，desktop 不重复建项。其 LSP regex 疑点继续由前端追真实 consumer。
- 下一队列：完整读 PTY、启动 sidecar/host contract/startup-env、进程资源与 remote-desktop；配置/深链/平台仍要补真实参考各分支。
