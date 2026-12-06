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

## 批次 06：终端、进程、远程与打开目标全文阅读；两项生产路径复现

- 新完整显示阅读：pty-manager 1–975、backend-host-contract 1–45、startup-env 1–240、backend-sidecar 1–605、remote-desktop 1–640、remote-host 1–880、utils 1–471、orphan-reaper 1–401、windows-pty 1–135、windows-sandbox-setup 1–95、open-targets 1–654、menu-popup 1–351。主分配全文阅读累计38文件，全面参考对照尚未完成，保持read-not-compared。另有跨域browser-workbench全文，不混入分配文件数。
- 主审第二批提交暂停写入时继续只读；恢复后核对cwd/分支/HEAD为5d45a99c，已有其他任务产品修改保持不动。此次只在本desktop审计目录补记。
- 新partial：remote-desktop.test 635–724；backend/services/local_environment_settings.py450–534；backend/workspace/local_environment_lifecycle.py115–165；frontend/panels/TerminalPanel.tsx915–979；frontend/desktop/runtime.ts2215–2255。main2087–2107/preload682–699/ipc2568–2605为此前全文已读文件的复核。
- 实际阅读参考main Unicode字符范围：3363679–3372679、3366835–3375835、3375800–3384800、3384800–3393300（真实terminal类）；3281000–3284500、3284500–3289000（remote认证重试）；worker420672/429410/569679周边只按实际显示片段审阅，不计完整worker。app-server-host完整显示范围1453000–1456350、1470000–1471800、1472900–1475300。
- 确认DESK005：setup成功环境写入已有，但桌面原生PTY未消费；完成从前端spawn到main依赖注入/真实utils/PTY的全链和原版实际terminal consumer。确认DESK006：REMOTE01旧退避/上限子项重开，connectHost每次删除计数；普通失败和认证/版本停止条件分开核对。
- DESK004/005/006的可重复内存探针已落在references/desk004-006-memory-probes.cjs，实际执行成功，输出留存同目录memory-results.json；不启动真实窗口/shell/SSH、不读取个人配置/环境。DESK004、005同时执行实际原版提取方法；DESK006原版以源码路径对照，本地执行完整生产模块，不夸大为E2E。
- 未确认候选保留：PTY snapshot重放控制查询、sidecar TERM-resistant子孙清理、WebMCP配额gate；没有以疑点建确认issue。前端review深链side/line消费者由frontend责任方核对，本域不重复登记。
- 下一队列：application-menu、renderer-message-router、notification、IPC依赖/原生FS及剩余desktop与skills；此前全文已读文件继续逐分支真实参考对照，不因全文已显示便报完成。


## 批次 07：MCP/visualization sandbox及辅助窗口全文阅读；旧持久分区漏清确认

- 新全文显示阅读12文件：mcp-app-sandbox117、mcp-app-preload72、mcp-annotation-runtime232、notification-sounds103、sandbox-services1174、system-settings167、native-execpolicy454、visualization-preload34、about-preload13、about-window777、startup-error-preload21、startup-error70行。主分配全文累计50文件，仍read-not-compared，不能据此宣布所有参考行为已核完。首次sandbox长输出及about中段截断均已分段补读。
- 新partial：artifact-session-host1–460，跨域ConnectorsTab1–90。旧mcp-app-sandbox模块虽然全文已读，实际main使用sandbox-services，未拿旧未接线实现冒充生产路径。
- 追到MCP/visualization权限/URL/partition/guest匹配/生命周期/annotation隔离世界/MessagePort握手、辅助窗口sender验证、启动重试、native execpolicy降级/timeout/协议结果和通知音频处理。
- DESK007确认：重启后“清除所有MCP应用数据”只覆盖当前实例Map和旧公共partition，漏掉此前持久connector/app分区。参考原版clearData枚举storagePath同级磁盘目录，且有真实设置UI消费。完整生产sandbox模块内存两实例复现已成功，脚本与JSON结果在references/desk007-memory-*，不读取个人数据、不执行真实清除。
- 新参考实际显示：当前main561000–570000、2875700–2878400、us/ua558302起、ebM2867063起1300字符、mcpAppSandbox实际注册3703025附近；旧main2853161附近clearData完整片段。旧webview623136.6836bc50cb.js28673附近真实设置UI clearData消费者已显示，未把整bundle计为已读。
- 继续artifact-session-host461起及其主服务消费者，再核其余desktop模块/测试/原生Rust与bundled-skills/skills。当前仍有大量待审范围，发现数不代表完整性。


## 批次 08：Artifact host完整阅读与真实Office导出链；辅助窗口

- 新全文显示：artifact-session-host1–1740、popout-window1–91、cua-pip-preload1–23、dictation-setup-window1–84、dictation-setup-preload1–42。主分配全文累计55文件，仍read-not-compared。
- 跨域partial：artifact-session-client990–1045、WorkbookEditor278–330、PresentationEditor415–464；真实main/IPC接线复核已在全文已读范围内。
- DESK008确认并归W11SET03导出子项重开，与FE004保存无写回和FE007放映窗口由不同消费者造成。原版UI exportFile→controller→worker→native exporter全链已追，完整读取842271.f42a59b319.js8668字符（包含运行库资源清单，不把资源清单当WASM实现已读）；实际原版exporter接完整proto且等待assets。内存探针运行完整本地模块，ZIP边界捕获真实XML，确认样式/图片/图表/坐标等未序列化；未创建真实Office文件或运行原版WASM。
- 参考实际显示范围：main3697000–3706500的实际宿主服务注册；webview757458114000–115000、130600–132000以及90629/90974/95399周边；49952251620–53000、67000–68500；47845656591起1600字符；912757382700–384100；26904257365前2000后1500字符。参考SHA和更精确consumer见DESK008。
- 反向参考服务清单已扩展：primaryRuntime、automations/git、pluginScheduledTasks、chromeNativeHost/chromiumBrowser、chatGptProjectFiles/browserSession、chronicle、pagesRealtime/artifactPageHandoffs、realtime voice/continuity、remoteConnections/login/WSL、terminal、environmentConfigs、cloud portals、MCP sandbox、visualizations、codexMicro、notifications/openIn/windowNavigation/pageWindows。仅作为反向待核队列，未将存在服务名认定所有本地应实现或已确认缺失；需继续按真实gate/平台/消费者核定。
- 继续CUA PIP、语音/dictation/quick-chat/pet等完整阅读与参考对应，再到worker/native Rust和skills，审计未完成。


## 批次 09：CUA、语音、听写、Quick Chat、托盘完整阅读

- 新完整显示阅读：cua-pip-window1–627、realtime-voice-manager1–785、dictation-hotkeys1–774、mini-quick-chat1–529、mini-quick-chat-preload1–48、task-presence1–516、dock-icon1–102。主分配全文累计62文件，全面参考对照仍未完成，保持read-not-compared。
- 追到PiP frame/state replay和会话切换、voice原始claim/transfer/capture/窗口释放与backend stop HTTP/WS退路、听写native helper handshake与hold/toggle手势/权限/快捷键回滚、Quick Chat外部焦点恢复和草稿提交、托盘多平台菜单/用量/标题更新/电源阻止器。
- 本批无新增确认问题。PiP跨会话无frame补值、helper异常终止恢复、WS命令receipt关联等只为待核候选，尚未完成原版参考/真实触发链/旧项去重，不据此立项。
- 主审准备第三批提交，完成本批落档后冻结desktop审计写入；可继续只读并另记范围，等主审通知后补档。未修改产品/测试或Git。


## 批次 10：宠物、应用工具管道、搜索和目录Store全文阅读

- 主审第三批提交58559232后已解除desktop审计写入冻结；核对cwd/分支/HEAD/工作树/暂存区，产品WIP不动。补录冻结期间与之后真实显示范围。
- 新全文13文件：pet-manager1–662、pet-window.js1–306、pet-action-bridge1–49、pet-preload1–17、pet-window.html1–3、pet-window.css1–37、presentation-slideshow-preload1–12、folder-file-count1–41、general-maintenance1–141、codex-app-pipe1–632、workspace-search-worker1–384、thread-catalog-store1–313、chat-search-worker1–459。主分配全文累计75文件；保持read-not-compared。首次聚合输出中pet-window尾部截断已独立补读；assigned-files输出截断不作任何源码阅读证明。
- 新partial：thread-catalog-worker1–460，后半待读。搜索命中旧报告仅用于去重线索，不冒充参考审阅。
- 新参考实际显示：26.1123 main字符580000–586500（h1宠物manager visibility/outside-click入口）、3937100–3938500（native PiP控件真实回调）、3950200–3951200（h1注册/偏好消费）；服务注册3697000–3700600、3703000–3706600复核。on-demand启用门禁、voice reservation、native PiP托管仍需各分支核对。
- 本批未新增确认问题。继续thread-catalog-worker与搜索worker原版实际索引/打分/分页/取消消费者对照，然后剩余desktop/native/skills。不能将全文显示数当作功能对齐完成数。


## 批次 11：目录engine全文与删除同步实证

- 新全文主分配thread-catalog-worker1–907，累计76文件仍read-not-compared。跨域useConversationSearch、conversation-search、threadCatalogSync、DeferredDesktopEffects全文已显示；Spotlight1–120、chat-slice1050–1105、sessionEvents1646–1810、conversation-delete.test1–190局部，见coverage具体SHA。长grep意外命中JSON夹具并截断，没有把夹具或截断报告计作阅读。
- DESK009确认：权威删除后桌面remote catalog没有remove同步，冷启动重新注入已删侧栏条目。执行完整TS sync与真实SQLite内存engine、原版实际通知/移除方法，结果与源码一致；探针及JSON留references。后端数据没有恢复，权威库存到达后UI可纠正，明确限定影响。
- 原版实际显示main协调器3390561–3402561、source/attach3410967–3417000、3418800–3420800、3425600–3427700、3430000–3433800、3433900–3436000、3440000–3444200，真实注册3575600–3577400。其他cron读3568900–3571600、chatSearch注册3672400–3673350仅局部参考。
- chat-search-worker当前参考SHA35237a7c07a3298b2a9aa0529fe2d3708e144c19a7f3175d981452e2920f1804，实际显示773000–780000、783500–790000、824000–829000；前两段主要包含Markdown/匹配运行库，不能当FTS索引实现证据。824000后区分本地host搜索和云端snippet。全局UI未消费native搜索已交主审/前端统一核实登记；native截断后打分疑点因UI可达性未成立不新增issue。
- desktop其余模块/native/测试/skills仍待全文与反向行为核对，本轮未宣称完成。


## 批次 12：可视化runtime、系统字体、更新和诊断全文阅读

- 新全文主分配6文件：system-fonts1–296、visualization-sandbox/bootstrap.html1–11、bootstrap.js1–226、widget-runtime1–389、updater1–1252、crash-reporter1–768。主分配累计82文件，仍read-not-compared。跨域visualization-run1–69实际全文显示，不计desktop分配数。
- DESK010确认：Windows EFS回退真实调用方updater传未声明updaterState日志回调，EFS条件下在任何流式复制开始前ReferenceError。完整两个生产模块和原版904 helper内存复现成功，证据留references；原版实际consumer是插件资源拷贝，未冒称为原版更新回滚consumer。
- 新参考完整显示当前early-bootstrap-904-7cf0df7d2b242d62.js（包括sourceMappingURL，全文1567字节），main366433前450后1050实际资源复制consumer显示。旧报告100/100b及W8DT1-13用于去重与过早闭合核验。
- 可视化候选仍待核：widget-runtime IPv6前缀未限IPv6会误拦fc/fd开头域，但现有ordinary CSP固定清单无此域，未确认实际触发不立项；ordinaryVisualizationCsp不含Tailwind域且includeDefaultDomains=false，已交frontend核原版普通分支，不依据旧报告单独判错。
- 继续appshots、native入口、构建与skills等剩余清单及反向参考功能，未宣称全量完整。


## 批次 13：构建配置、模板选择器及应用截图完整阅读

- 新全文主分配6文件：package.json1–351、release-build.config.cjs1–31、native-open-file-extensions.json1–8、reasoning-effort-options.json1–4、artifact-template-picker-mcp.mjs1–625、appshots.js1–1006。前5文件及appshots1–835在前一上下文已逐段显示，appshots836–1006本批补齐；主分配累计88文件，仍read-not-compared。修正批次12 visualization-run记载行数为实际69，coverage原记录正确。
- 追到发布include/asar unpacked配置、picker模板发现/提取/本地资源路径/stdio请求处理、Appshot原生helper和Windows截图桥/region快捷键注册/selection pending状态；当前没有新增确认问题。参考picker server.mjs/server.test.mjs已定位但尚未读，backend实际setup consumer需继续全文追踪，不以文件存在或搜索命中宣称已对照。
- 主审已独立复核DESK009和DESK010生产消费/参考方法及内存探针；DESK010仍明确原版helper实际消费者为插件复制，未冒称原版更新回滚。
- 本批只改desktop审计目录；未改产品/测试、未暂存/提交/切分支。完成本批后按主审要求冻结desktop审计写入，继续只读余下来源，待解冻再追加实际已读范围。尚未完成全量逐文件/反向参考覆盖。

## 批次 14：模板选择器真实注册/交互对照与内存行为实证

- 第四批提交c9d94d17后解冻，已核目录/分支/HEAD/暂存区。补记冻结期间及其后真实显示；主分配全文仍88，新增native/appshot-macos.swift1–240 partial，跨域backend/mcp/artifact_template_picker.py1–161全文、loop_bootstrap730–770、turn_iteration226–266局部，不混入desktop分配计数。
- 原版本机Resources/artifact-template-picker/server.mjs1–1125和server.test.mjs1–180全部显示；本地picker1–625重新按三段显示复核。真实main enT1828470及buildMcpCodexConfig1833xxx已读，feature默认值/更新事件289xxx–291xxx/4096775附近与Webview284189367000–369600原版gate已读。原Rust elicitation_client_service105–145/252–304/353–404显示。
- Webview实际显示65448 10000–19000、433422184000–195000、4001876066200–6071300、35976656000–63000；前两段是请求规范化而非UI，后两段为schema响应验证和真实文件选项/Upload消费者，不把搜索命中或整bundle当已读。参考SHA/具体范围在DESK011；不声称真实UI或跨进程E2E。
- DESK011归旧W11SET03模板选择交互子项重开：完整两版picker内存执行，原版请求用户选项/取消/上传后保存意愿，本地同步按模型templateId选定。初次VM载入因shebang前置变量产生SyntaxError，载入适配去shebang后成功；源码业务函数未改。最终脚本与结果留references/desk011-memory-*，三种原版回复已验证。
- 仍继续Swift/native/Rust/测试、bundled-skills/skills及参考反向清单，全量未完成。

## 批次 15：Apple原生辅助进程与native network全文阅读

- 新全文主分配17文件：native/appshot-macos360、native-window-support401、dictation-macos558、cua-macos860；三个prepare-appshot/dictation/native-cua-runtime各58；native-network README52/Cargo35/lib731/main92/linux entry18/read_metadata_names21/media101/source_original_image79/browser_network_test186；prepare-network-runtime.py272。累计105全文，仍read-not-compared。browser_network_test首次聚合输出尾部截断，后独立显示186行补齐；没有将截断计为全文。
- 追到Appshot外部目标/权限/原生AX树/截图、dictation快捷键状态及clipboard所有权恢复、CUA窗口身份/授权/坐标/输入释放、Swift编译入包；native network的root共享/借用释放、远端审查回传、浏览器origin allow/revoke、媒体估计器直接引用与构建来源校验。未启动原生helper、真实截图/剪贴板/输入、网络监听或Rust构建。
- 跨域native_cua_api600–735仅为partial。新候选：Swift scroll pages未经显式范围限制便转Int32，但仍需完整JS/Python生产边界及原版行为核验，未登记确认项；backend-core责任方确认未重复审此链。native network潜在清理/并发边界仍需真实参考和消费者，未以源码疑点立项。
- 继续native execpolicy/windows sandbox、其余测试/构建及bundled-skills/skills；已读量不代表参考行为覆盖完成。

## 批次 16：Native execpolicy入口、策略语义和CUA桥接完整阅读

- 新全文主分配25文件：native-execpolicy的Cargo.toml63、README72、src/main21、lib221、source_amendment211、source_prefix_format56、source_requirement602、vendor/source-config/requirements_exec_policy206；prepare-execpolicy-runtime.py106；.cargo/config2、.gitignore1、rust-toolchain2、NOTICE6、source-manifest265；tests/source_policy181、source_policy_state84、source_requirement275；vendor/execpolicy的rule317、lib34、Cargo34、decision30、executable_name29、policy595、error101、parser475。前24全文及parser1–255在前一上下文逐段显示，本批续读parser256–475；累计130全文，仍read-not-compared。
- native-execpolicy/vendor/execpolicy/src/canonical_unicode.rs只读1–170及3820–3997，保留partial，不把约4000行静态表计作全文。manifest全部记录SHA与当前vendor一致；与当前codex-src归一化换行比对，Cargo/lib/rule改为自带canonical_unicode，source-shell/bash等价语法调整，README内容较旧，其余manifest源文件一致。这是来源一致性检查，不代表所有vendor文件已逐行阅读或实际调用条件已全面对齐。
- 跨域native_cua_runtime.py、native_cua_bridge.mjs、native_cua_macos.py、native_cua_session.py全文已显示，继续追app.scroll→JS桥→Python会话/授权→Swift。原版已安装CUA的targets/mac/client.js及scroll.js各完整单行显示，Mac client对pages执行正数/有限数检查；本地巨大pages转Int32的疑点仍无原生参考结果，不登记确认issue，未实际执行鼠标/键盘/剪贴板或原生helper。
- 两个原版单行模块均来自`/Applications/ChatGPT.app/Contents/Resources/cua_node/lib/node_modules/@oai/cua/dist/project/cua/sky_js/src/targets/mac/`：client.js SHA-256 `71134f10354fe9f7be23a62df52789908a8592151685286a7965b297a81cef8f`，scroll.js `f026bbeaca656bddb8212c535690d6acbb1a969b392657368ef964a0f015fe95`。跨域全文分别195、239、224、121行；不计入desktop分配数。
- 当前所有已记录主分配文件SHA复核无漂移。bundled-skills/skills共88文件仍待逐文件审查；本轮25文件覆盖记录不包含下一批刚开始读取的vendor辅助模块。主审负责DESK011独立复核；只写本desktop审计目录，没有修改产品/测试或执行Git写操作。

## 批次 17：Execpolicy辅助模块、绝对路径和内置skills完整阅读

- 新全文37文件：vendor/execpolicy amend342、execpolicycheck95、main18、BUILD6、sandbox_migration123及tests58、README97、example78；vendor/absolute-path Cargo27、BUILD6、absolutize171、system_aliases35及tests29、lib797；skills根upstream-assets13/NOTICE6/__init__1；browser、code-review、verify的SKILL和openai.yaml；skill-installer SKILL60/yaml7/github_utils29/list121/install361；skill-creator SKILL231/yaml7/reference49/generate232/validate159/init276；plugin-creator SKILL147/yaml7/validate530。累计167全文，仍read-not-compared；无截断范围冒充全文。读取技能文件是对产品内容审计，没有调用安装、创建或浏览器技能执行其工作流。
- 原版skill-installer SKILL/github_utils/list全文显示，与本地installer/creator脚本部分diff对照。默认home/文案、本地异常处理与BOM处理等为适配；未据此把所有分支标成已对齐。原版install脚本仅差异显示，不计全文。其余技能内容/资源仍待参考对照。
- DESK012确认旧SKL04校验helper子项未闭合。跨域layout139/source_agent_manifest47全文、manifest1–115/484–585、package115–240、plugin_settings_service975–1045、PluginsTab160–275实际显示。沿创建按钮→显式skill→helper与真实安装validator双端链核对，内存执行完整Python模块证实unsupported版本/非法name误PASS与可选description误FAIL。探针不写真实插件或读取个人配置，原版Rust未执行。
- 原版参考实际显示：plugin_namespace1–240；agent_plugin_manifest全文235；manifest160–280、manifest_cache1–115；旧Desktop49792 Unicode2450000–2451500、2521300–2522700仅为成功前缀消费/产物统计，未误写为安装准入。旧18/159/159b核对去重，先前宽grep截断不算完整报告阅读。
- 继续剩余native/windows sandbox、source-shell、tests以及skills/imagegen、bundled hatch-pet与资源；本批只写desktop审计目录。167/383全文并不等价于167个文件完成参考核对，更不能宣布所有功能已覆盖。

## 批次 18：imagegen 与 hatch-pet 全文补齐（冻结期间只读）

- 主审第五批提交 8d0e08509479b538778f43576f89d6a5cb20473a 后通知解冻；落档前复核目录、任务分支、HEAD、暂存区为空，本域先前记录 SHA 无漂移。补记真实已显示内容，未把未读文件算入。
- 新全文38文件：imagegen SKILL306、yaml6、network6、API89、CLI238、prompting111、samples422、image_gen1030、remove_chroma_key449；hatch-pet全部29文件（SKILL/yaml/4 references、17 scripts、4 tests、NOTICE/LICENSE）。其中LICENSE与NOTICE作为2个文本资源审查，其余36标read-not-compared。累计205文件全文显示，参考功能/消费仍未全部核完。
- hatch脚本覆盖：combine57、validate_direction99、cardinal compose43/extract117、previews78、derive153、validate_atlas308、compose_atlas169、contact114、direction_qa172/blind177、continuity208、extract_strip411、inspect270、assemble595、prepare1101、despill311；4测试199/147/181/45。assemble470–488聚合截断后已单独补读。
- imagegen两脚本与codex-src对应脚本规范化相等。安装版hatch-pet原脚本位于/Applications/ChatGPT.app/Contents/Resources/skills/skills/.curated/hatch-pet/scripts；已显示derive/validate_atlas/contact/direction_qa/continuity/combine/validate_direction/prepare/despill差异，assemble/cardinal compose/extract/previews/compose_atlas/blind规范化相等。等值比较不冒称独立全文显示原文件或整体工作流已核完。
- 需继续真实消费：derive取消native-alpha入口检查，但下游extract/validate仍可能拒绝不透明源，未认定用户可交付错误图集；v2 neutral(0,6)与原版相同，不误报为unused-cell差异。prepare主要命名、路径与生成入口适配及同文件复制保护；despill仅废弃说明。本批无新增确认issue，未调用图像生成或宠物发布工作流。

## 批次 19：Windows原生启动与构建补丁、shell基础解析全文阅读

- 新全文12文件：native-windows-sandbox Cargo21、owner_identity181、owner_identity_tests104、desktop_pty148、environment_transport220、main371；prepare-windows-sandbox-runtime145与patch-windows-sandbox-source722；source-shell Cargo28/lib14/bash562/powershell291。累计217文件全文显示，其中215 read-not-compared、2 resource-reviewed；剩6 partial、160尚未记录，未宣称对齐完成。
- main58–133首次聚合截断后完整补读。已追踪CLI启动/owner绑定/大参数环境分块/离线proxy与临时目录/PTY控制转发；补丁的owner命名空间、ACL权限与继承、setup凭据、WFP/filter/firewall、原版wrapper注入、生成源指纹与旧本地修改保护均已实际显示。尚待真实codex-src对应consumer逐分支对照；没有执行Windows setup、ACL/firewall变更或真实子进程。
- Windows transport测试候选：environment_transport207–209使用“值”.repeat(12000)，needs_environment按UTF-16单位>24000，现断言不足以验证阈值；仅记录测试边界疑点，未把它提升成已确认生产功能缺陷。已告知backend-core，避免重复登记NAT-07。
- source-shell/bash与powershell读取含完整测试。前期已核过vendor来源差异，这批全文阅读不将“原文件等值”当作上层实际审批消费正确。继续shell_detect/command_safety和原版调用链。
- DESK012经主审独立复核收录第五批主表；补齐coverage issue关联，保留真实读取范围，不扩大成后端导入失守。只写本desktop审计文档，无产品或Git写入。

## 批次 20：shell安全模块全文与缺原生策略回退的真实执行消费者

- 补记前一上下文已实际全文显示的10个主分配文件：source-shell的shell_detect508、source_test_environment48、command_safety/mod9、is_dangerous_command332、powershell_tree_sitter482、powershell_tree_sitter_tests37、powershell_parser.rs373、powershell_parser.ps1281、fixtures/powershell_lowering.json70、windows_dangerous_commands849。累计227全文（225 read-not-compared、2 resource-reviewed）、6 partial、150未记录；已记录主分配SHA漂移0。仍未将完整阅读等同于完成参考行为核对。
- 跨域全文native_execpolicy408、exec_policy328、final_tool_request152、permissions/rules120，其他command_tool/checker/command_support/tool_execution/policy/context/test按coverage实际范围记录。先前长聚合截断未作为新增阅读证明；相关关键capture/execute/runner片段重新分段显示。旧Gate122全文24行、报告16 NAT03相关95–145行用于去重；没有假称旧报告全集都全文复审。
- DESK013确认NAT03回退语义子项未闭合。真实生产模块导入与freeze→capture→owner/runtime→PermissionChecker→execute→foreground均执行，只在最终runner替换为内存捕获，并阻断全部subprocess；未使用测试setup创建用户目录。6例正反控制确认批准前缀后复合命令漏掉managed禁止子段，整段无审批进入禁用沙箱的runner；可信source禁止规则在never下也被忽略。allow_unsandboxed=false仍挡住runner，严格列出边界。探针/结果为references/desk013-memory-probe.py及desk013-memory-result.json。
- 参考原版exec_policy.rs342–515、772–1020，executable_identity全文106，shell-command/bash1–205实际显示。真实当前Rust native消费者lib102–180、source_requirement80–250重读，原本全文件状态保持read-not-compared。原版Rust行为为源码推导，未运行原生命令、shell、网络、系统设置或真实UI；CLI语义无需伪造截图。
- 恢复时已向主审确认用户指令的实际顺序：早先“你别改你看所有的issue是否覆盖完整遵守agentmd”，随后要求“一个个仔细去看去核对，从前端后端一字不漏看，还有哪里没有对齐，记录issue，必要时提供图片参考”，再后要求“一字不漏注意对比codexsrc和codex桌面端源码行为功能交互”。当前据后续明确授权只写本desktop审计目录，仍禁止产品/测试修改和Git写操作。源码WIP未动；全量审计继续，未宣称完成。

## 批次 21：剩余桌面构建脚本与native策略测试全文阅读

- 新全文25文件：desktop/scripts剩余21文件，native-execpolicy/vendor/execpolicy/tests/basic1086，以及language-services的README22、package9、lock255。完整路径/SHA/ranges见coverage，lock按resource-reviewed；累计252全文（249 read-not-compared、3 resource-reviewed）、6 partial、125未记录。setup/dictation C#第一次聚合截断后单独两段补齐，未把截断当全文。
- 真实脚本覆盖release identity源文件/资源双端hash、发布闭包扫描、Windows owner/source/binary一致性、native execpolicy build与cold验收、network/PTY验证、Python/clangd/gh固定版本下载准备、official agent SDK安装检查、dictation Win32 hook/输入目标/快捷键冲突、沙箱交互用户owner核对、图标与第三方notice汇集。只读代码，没有执行脚本、编译、安装、下载、系统配置或真实输入。
- DESK013补强可达性：verify-release-before-pack130–146状态里degradedFallbackAllowed=true，156–158缺mac架构产物只警告Python回退，非启动偶发故障才触发。原native验证脚本实际测分段/bypass/危险命令；未验证Python回退等价性。本批没有新增独立issue。
- basic测试覆盖Starlark多来源、严格决策优先、多个命令、host_executable身份、绝对路径amendment与canonical unicode；当前tests源码已全文，不冒称测试执行通过或参考完整比较。继续桌面测试/资源与剩余unicode表、参考逆向功能对账。

## 批次 22：冻结期桌面测试与发布资源全文补记

- 第六批提交 c15514c8c1dcbdf72332f30a3131b9e49b671908 后主审解除冻结；已核目录、分支、HEAD和空暂存区，仅追加本desktop审计记录。53个此前已实际完整显示文件全部与分配清单SHA一致。累计305全文：299 read-not-compared、6 resource-reviewed；仍6 partial、72未记录。全文阅读不代表原版行为对照完成。
- 本批43个测试/夹具及10个配置、启动、构建/文本资源：覆盖CDP/preload、browser wait/policy/password/autofill存储/import、附件保存、编辑viewport、弹出窗口、侧栏、终端owner与Windows PTY、worktree信任、通知音、宠物、插件/技能菜单、系统设置、深链、mini quick chat、维护、快捷键、窗口外观/lifecycle/unload、dictation setup/hotkey/bridge、appshot桥、文件计数、dock、字体、个性化与远端settings代理、启动恢复、Windows setup。精确文件名、SHA与范围逐条见coverage；UNSIGNED_BUILD、requirements-sidecar.lock和NOTICE三项作为文本资源审查。
- notification-sounds、remaining-settings-bridge、appshots-bridge、dictation-setup-bridge以及window-unload-electron最初聚合有截断，均已独立补读相应缺段或全文，未把截断算作完整。仅阅读测试源码，没有运行会创建真实窗口、临时profile、网络监听、shell或原生初始化的测试。
- 旧测试口径存在待核边界：system-fonts旧Linux异常stub得到null与新fc-list正常结果、general-maintenance旧startup-only和新syncPreferences触发；测试上下文/桩不同，不能据陈旧断言直接反推产品不对齐。维护原版eMo真实enablement consumer仅定位/局部显示，尚待完整producer和feature gate比较。无新确认issue。
- 主审校验指出上批context.py记录上限235越过真实EOF228，已按实际显示修正为128–228并明确注释。其余未读与partial继续保留，下一步补齐partial及剩余文件、反向追踪原版功能开关/生命周期消费。

## 批次 23：剩余partial补读与WebMCP真实工具配额消费者

- 新完成全文5文件：menu-popup.test 336、multiwindow-electron.test 208、remote-desktop.test 724、startup-error.html 181、fixtures/external_backend_oracle.py 134。前三项与先前实读范围合并，后两项新全文；新增browser-capture.test 1–210和browser-lifecycle-audit.test 1–150 partial，扩展embedded-browser-manager.test至1–250、1810–1860、2260–2380。累计310全文（304 read-not-compared、6 resource-reviewed）、5 partial、68未记录；所有本域新增记录SHA与分配清单一致。只阅读测试，没有执行。
- DESK014确认旧BROWSER-03配额语义子项未闭合。browser-webmcp全文重读，manager配额生成、跨frame汇集、句柄代际和执行路径实际重读；backend真实注册/选择/调用链已读。特别核明显式browser_control不受默认CUA目录排除，默认CUA action清单本身不含WebMCP，问题限定在前者或默认CUA不可用的可达链。跨域turn_iteration_runtime当前226–266与450–485重新显示、记录最新SHA，未沿用旧版本范围。
- 当前原版browser-service-core.mjs实际显示Unicode范围390170–392090、1199700–1201840、1671200–1673619、1673500–1687000：fetchTools传输、实际command导出和nK审批→hv配额消费者，跨frame VG与注册变化生命周期。不再只根据UI库存推断模型工具路径。当前app.asar main仅重看2299634/2456081附近小段；旧26.1120 main实际显示2274200–2281900，browser-page-preload仅544547/544640附近，不把搜索或局部片段计作整bundle阅读。
- references/desk014-memory-probe.cjs和result.json保留完整真实本地manager/page helper及原版hv等配额状态消费者的内存执行结果；2工具正控、80/101/多frame120、70000字符描述符、缩回后仍禁用、11次注册变化均已验证。权限/native inventory/schema边界为fixture，没有真实窗口、网络、用户配置、shell或审批端到端验证。原版SHA及精确offset见ISSUES和探针。
- 去重实际读旧04报告243–285、92b全文，并检索12/01/12/04和各域账本；backend-core确认无重复。appshots 200–280/630–740重读发现的timer初始化疑点没有证明生产参数会同步spawn抛错，未登记为确认问题。其他文件仍需逐分支对照参考；本批不代表全量审计完成。

## 批次 24：剩余图像/声音/授权资源与维护真实消费补核

- 新完整源码2文件：browser-capture.test 211–449续齐原1–210、external-backend-electron.test 1–317全文；测试仅阅读，无Electron窗口、后端/网络服务、native输入或文件fixture执行。主分配现306 read-not-compared、43 resource-reviewed、4 partial、30未记录。43资源中31为全文显示的文本，12为二进制资源检查；因此文本全文累计337，另12资源检查，不能把349合称“逐行全文源码已读”。
- 新25个文本资源逐项全文显示：9 SVG、5 Lucide license、4 NOTICE、7 Apache license；精确路径/SHA在coverage。首次4份Apache聚合输出有截断，windows sandbox license、UPSTREAM-ASSETS、imagegen license重新单独全文显示；其余creator/installer license完整聚合显示。SVG检查几何/颜色和来源说明，不将本地Lucide与原版图标是否一致未经比较就判正确。
- 8 PNG通过view_image逐项实际查看，包含Dock深浅图1024px、app icon256px、tray44px、imagegen/creator/installer100px；ICO目录7个16–256px/32bit图像项边界有效，未逐尺寸渲染。2 WAV解析均48000Hz/16bit双声道PCM，classic1.384625s、notification0.570875s，未播放、未声称听感相同。PowerShell ModuleAnalysisCache4222字节仅签名/ASCII模块命令库存/散列检查，不把二进制标成逐行阅读。imagegen/skill-creator图片和小SVG、skill-installer PNG与codex-src相同；installer小SVG不等仅作后续格式/内容对照线索，不据此立项。
- 当前原版main实际读3384800–3390561（eRM idle scheduler）、3675800–3679900（真实background启动、设置订阅、归档producer）、3531000–3536800（每connection execution assignments与config.features.local_thread_store_compression门禁、断线重置、rollout/compress）。原先旧版eMo符号在当前版已是artifact action类，不能按名字跨版直接认同。自动归档60s检查/900s idle+间隔/50项限额、pinned和heartbeat排除已见；是否所有失败/取消/恢复语义对齐仍待核。
- 本地general-maintenance/dock-icon/notification-sounds全文重看，main2470–2535、ipc1510–1535；跨域general_maintenance.py和routes_general_maintenance.py全文、extended_handlers3090–3170、GeneralTab335–380与原Rust rollout.rs全文实际显示。压缩原版由config与账户gate触发，本地桌面独立偏好/REST调度，尚需原版设置producer、可达条件和旧账去重，保持候选未确认；前端责任方无重复项。只写本desktop审计目录，未改产品或执行Git写操作。

## 批次 25：冻结期测试全文补记与压缩设置配置源真实联动

- 第七批0f19bd10后解除冻结，已核目录/任务分支/HEAD和空暂存区；只写本desktop审计目录。补记13个真实全文显示测试：electron-smoke323、mini-quick-chat345、browser-autofill383、crash-reporter364、pty-cleanup-regressions394、task-presence409、backend-sidecar454、window-manager475、notifications-source477、embedded-browser-bridge498、desktop-read-regressions515、open-targets535、appshots556。前11为冻结期实读，后2补齐此前partial；所有SHA与分配清单一致。只有阅读，未执行Electron/原生输入/网络或真实文件fixture测试。
- 主分配现319 read-not-compared、43 resource-reviewed、4 partial、17未记录。文本全文350（319源码/文档、31文本资源），另12二进制资源检查。仍有大量原版逐分支比较未完成，不能以全文阅读数声称全量对齐。
- DESK015确认压缩设置使用独立桌面JSON，未读写实际features配置。补齐原版UI t9/s3A1→Gg2s mutation→DBCl.Bic/d5Fp.Bi→config/batchWrite，以及main eME config/read→rollout/compress与Rust thread-store builder真实消费。特意核原Rust默认false、Desktop无payload assignment默认false、正常账户gate回退，触发限定显式config/桌面偏好不一致；不称原版全用户默认开启。原UI写用户层且受requirements校验，读有效配置，未夸大为可覆盖任意高优先层。
- 新完整跨域useDesktopPreferences196、Rust thread_store_builder108；GeneralTab1–180/335–380、feature_flags1–140/190–215、Rust features1440–1475、config_processor140–200/280–325、config_manager130–215/240–375/460–560/622–675实际显示。本地main/preload/IPC/preferences/maintenance和后端REST消费者已重核，无feature同步bridge。coverage精确保存范围及SHA；未将搜索命中当全文。
- 原版实际显示UI378472 Unicode150612–152122/207606–209136及相邻重复片段、32338450500–52348、4001877996500–8000500、97618567700–71000/89400–94000/138059–141059；main3530568–3536800/714500–716100/717700–721400。后一个JlzJ模块实际为remote key错误，已明确更正先前检索误定位，真实Bic来自d5Fp。整bundle没有冒称全文阅读。
- references/desk015-memory-probe.cjs/result.json保留原版完整eME和UI真实callback/helper、本地完整preferences/maintenance及真实IPC callback的内存结果。显式true/false交叉状态、双false/双true正控和缺省账户gate两值均成功；原版UI写feature，本地仅桌面JSON+即时维护请求。无真实后端启动/磁盘压缩/窗口/网络/shell。主审已收到待独立复核，不将该证据扩大为算法或UI E2E结论。
- 旧40报告35–65、12/04主表W7DT02实际去重，前端和core责任方无重复；旧运行期触发已修，本项为配置源联动新问题。继续剩余17未记录及4partial、此前源码全部参考分支/反向功能清单；审计未完成。

## 批次 26：桌面余下平台、偏好、宿主与语音测试全文

- 新全文8测试：dictation-darwin591、packaged-smoke556、registered-settings-target561、preferences603、pet-manager628、realtime-voice-manager678、updater682、backend-host-contract809，均分段实际显示无截断，SHA与分配清单一致。只读，没有运行会启动真实窗口/服务/socket、音频、原生输入、压缩导出、应用回滚或文件fixture的测试。
- 主分配现327 read-not-compared、43 resource-reviewed、4 partial、9未记录；文本全文358（327源码/文档+31文本资源），另12二进制检查。完整阅读仍不等于已逐分支对照原版，本轮继续原版反向功能与剩余分支。
- 真实测试覆盖听写权限/手势/目标token/取消/恢复/快捷键双向同步，打包实际sidecar与媒体预览及退出，注册设置目标跨host/用户层/项目层owner，桌面偏好原子失败/发现/默认目录/终端选择，pet owner/请求/静音/状态持久化，voice claim/transfer/取消/HTTP与WS停止，update preflight/下载/备份/回滚/idle安装；host文件另含Artifact导出、template picker与app pipe。此前DESK008/011已覆盖导出语义及缺用户选择，不将“ZIP存在/模型ID选择”测试误作原版交互对齐通过。
- voice WS stop测试缺client_command_id的receipt只为关联边界候选，core责任方无重复；尚未证明生产触发/原版差异，不登记确认issue。继续剩余6个未读测试、3大资源和4partial，以及全部未完成参考对照。

## 批次 27：远程、多窗口、PTY、sandbox、安全与工具测试全文

- 新全文6测试：remote-host844、multiwindow-ownership824、pty-manager905、mcp-app-sandbox1219、security1425、utils1262。前四项及security1–500为前一上下文实际显示，续齐security501–1425与utils全文；所有SHA再次核对与分配清单一致。主分配现333 read-not-compared、43 resource-reviewed、4 partial、3未记录；文本全文364（333源码/文档、31文本资源），另12二进制资源检查。
- 只读测试，未执行真实socket/SSH、PTY、sandbox窗口、文件删除/拖拽、进程终止、数据库写入或打包步骤。核读覆盖远程登录/WSL/断开与退避、多窗口owner隔离、PTY输入/重连/resize/退出、MCP分区/URL/CSP/权限、路径空白与symlink/readonly root、深链参数、搜索worker/FTS/取消/跨host、history并发、原生策略平台降级、协议Range/HEAD和许可证生成。字符串断言及fixture通过预期不是实际原版调用链或E2E证据。
- 完整测试阅读未新增确认问题；DESK015主审已独立复核通过。仍继续4个partial与3大资源适当检查，以及所有read-not-compared生产分支的真实参考核对，未宣称全量审计完成。

## 批次 28：菜单测试续齐，语音停止真实producer/serializer/consumer闭环核验

- application-menu.test补读106–389、511–1144，与此前1–105、390–510合并为完整1144行；SHA仍与清单一致，未运行测试。主分配334 read-not-compared、43 resource-reviewed、3 partial、3未记录；文本全文365，另12二进制检查。全文测试不等于原版全部菜单功能通过。
- DESK016确认W10DW3-02回执子项重开。原初“client_command_id未校验”仅候选，没有据此立项；实际发现decoder错误降低payload层级，丢弃真实顶层command字段。已实际读本地stop调用链和后端producer→事件序列化→归属路由→outbox envelope→send_json，不只检索协议字段。HTTP200成功路径不受影响，后端成功关闭仍已执行；不把假timeout误报成必然资源泄漏。
- 跨域新全文：backend/ws/handlers/realtime.py61行、command_results.py30行。新增partial实际范围见coverage，包括AgentEvent242–244/1935–1955、permission_runtime579–596、handler路由/事件合并/serializer、event_outbox、event_log脱敏、realtime协议与session owner、routes_voice stop全段、dispatcher1–150。生产边界使用当前SHA，未把AST载入整类冒称全文阅读。
- 原版main完整eTx UTF-16[3189085,3200851)实际显示（两段连续至3204385，后续类仅按实际片段），真实注册callback3574636–3574787及其上下文、sendAppServerRequest lazy forward841893–843493实际显示；Ruststop协议/dispatcher/turn_processor实际范围见coverage。没有把整bundle或整个Rustprocessor标成已读。
- references/desk016-backend-payload.py、desk016-memory-probe.cjs和result.json：真实backend AST方法产生success/error，完整本地模块三组真实回执均pending后fake timer超时，旧wrapper与HTTP200正控成功；完整原版eTx+真实main回调成功/失败行为正确。repo/runtime/transport/RPC结果为内存fixture，无网络、音频、窗口、真实文件fixture或应用启动。主审已收到，待独立复核。
- 协助frontend核FE028去重：实际读useOfficialAgentSelection110–153、FooterRow588–622及旧36报告191–214，W6FE2-06是通知同步，未覆盖失败/blocked返回值被丢弃；由frontend维护，不重复建项。

## 批次 29：三个大型资源结构检查与浏览器生命周期测试续读

- package-lock、native-execpolicy/Cargo.lock、THIRD_PARTY_NOTICES按资源检查，全文由parser/结构脚本扫描，不冒称逐行全文显示。实际文本只显示各自头尾范围（coverage记录）。npm lock v3共330package，root与直接依赖声明一致，全部registry URL与integrity存在；Cargo lock v4共275package（271registry+4local），checksum格式/依赖名/工作区exact pin均一致。没有联网下载、重装、编译或验证所有第三方包字节。
- Notices34,451,234字节、649985行，仅UTF8/段落标题/交叉引用结构审查：591节、40bundled资源、291去重引用均存在目标，3个desktop运行时依赖有对应标题。当前快照仍嵌混合平台Rust原始notice，不能直接判当前打包遗漏/冗余：package.json16–17的release前置会重新生成；collect-third-party-notices159–256已实际复核其过滤/去重和写出逻辑。没有宣称所有第三方正文逐字或法律充分性已审，也没有运行生成器改写资源。
- 主分配现334 read-not-compared、46 resource-reviewed、3 partial、0未记录；全文显示文本仍365（334源码/文档+31全文文本资源），另3大型文本仅结构审查、12二进制检查。这是有阅读/资源审查记录的覆盖，不是全量参考对齐完成。
- browser-lifecycle-audit.test从1–150续至1–640；首次151–430输出仅28字符截断处已285–320补读，无执行。覆盖人工/agent导航授权、DNS/private网络、permission排队和重复请求、hidden/visible/导航生命周期、native child POST与referrer、站点内容策略。剩余1441行及另外两partial继续；已读production仍需逐分支参考比较。
- frontend历史ArrowUp候选去重实际读Textarea245–295、Composer855–903、旧41报告82–113与132门禁57，旧W7FE1-03范围存储/富文档，未覆盖首次召回门控；该候选仍由frontend核验维护。

## 批次 30：浏览器生命周期测试续齐与第八批提交冻结

- browser-lifecycle-audit.test641–2081已连续分段全文显示，与批次29合并为2081行全文；embedded-browser-manager.test续读251–460，仍partial（1–460、1810–1860、2260–2380）。所有本域SHA与清单一致，无执行真实HTTP/WS、native child/音频/权限/下载、进程终止或文件fixture测试。
- 主分配335 read-not-compared、46 resource-reviewed、2 partial、0未记录。全文显示文本366（335源码/文档+31文本资源），另3大型文本结构检查及12二进制检查；仍不等价于功能与原版全量对齐。其余partial为embedded-browser-manager.test及canonical_unicode.rs，中间表仍未逐行显示。
- DESK016主审已独立读两探针、完整原版class和实际生产事件链并复跑，确认success后端已close但桌面报timeout、error原因丢失、HTTP与旧wrapper正控一致；issue状态已更新。按主审要求完成本批记录后冻结desktop审计文件/probe结果供第八批提交，期间继续只读后续。

## 批次 31：冻结后续读补记与远程文件夹计数触发排除

- 第八批5017c39169effdfe3a0409e1fcb4905985aef0b2提交后主审解冻；已核目录、任务分支、HEAD和空暂存区。embedded-browser-manager.test从461连续补读至3952 EOF，结合原1–460现完整全文，SHA与原清单一致。仅读mock/fixture及断言，未运行其窗口、代理、临时数据、权限、网络或输入测试。主分配336 read-not-compared、46 resource-reviewed、1 partial、0未记录；文本全文367，另3大型文本结构审查和12二进制检查。
- 实读后半测试覆盖browser-use光标到达/viewport、扩展加载与恢复、拖图取消与超时、WebMCP变更、native代理重启/加载顺序、跨窗受管页handoff与归属、21类站点策略及inline permission。旧fixture没有替代真实参考逐分支验证，既有issue未据测试名自动核销。
- 协助frontend排除folderFileCount重试切host候选：实读frontend query及runtime、desktop preload、IPC withMainSender、RemoteDesktop.invoke/open/reconnect、window创建绑定。请求每次按sender所属window record路由；打开其他host创建新窗口，同窗口reattach仅同host，未发现候选所需原地换host生产入口，因此不登记。SHA和实际范围见coverage。
- SVC013跨域总账去重已反馈主审与frontend：实际复读旧23 W4FE1-09、30 W5FE1-07、14/总账WSSTREAM06及11/25 queue-steer应用上下文条目，分别为缓存生命周期、旧sender、rewind去重与已传入队列字段；均未覆盖普通发送采集已保存widget state。也与SVC011 variants从未保存区分，不在desktop重复立项。
- 当前仍需补canonical_unicode中间表和所有read-not-compared的实际参考分支；全量对齐审计未完成。

## 批次 32：Unicode表续齐与浏览器有限时间清理旧存储子项重开

- canonical_unicode.rs中间171–3819在压缩前已连续完整显示，合并原1–170、3820–3997现全文3997；当前SHA仍与清单一致。算法与表全部阅读，但只实际比对原Rust rule1–75调用nfd/casefold/nfd，依赖版本仅检索，没有证明自带Unicode表与原库所有字符等价，不登记推测缺陷。主分配337 read-not-compared、46 resource-reviewed、0partial、0未记录；全文显示文本368（337+31），另3大型文本结构检查及12二进制检查。所有文件有记录仍不等于全量原版行为比较完成。
- DESK017确认W5FE2-01 / W10DW2-04非Cookie存储与缓存时间子项部分重开：近期访问origin筛选后整站clearData/clearStorageData，没有存储写入时间边界。明确不重开已修cookie sidecar、联系人/站点设置和摘要恢复。当前UI全文、runtime/preload/IPC真实消费、manager实际两路径、Electron实际类型合同均已显示；旧31、76相关全项与76b全文用于去重，frontend确认无重复。
- 当前原版UI24737745500–48500实际submit带timeRange；main完整Pl1178912–1182554和lD489834–490274，以及browsingHistory实际注册3691594–3692804已显示，不把browserPreferences另一个alltime入口混用。上述显示范围以PythonUnicode codepoint计，探针另记录JS UTF16offset；本次关键Pl/lD两者数值相同，仍保留单位。
- references/desk017-memory-probe.cjs及result.json执行本地完整manager与原版完整Pl/lD，原生/fallback最近范围、allTime正控均通过参数断言。依赖与session为内存fixture，无真实Chromium、窗口、数据清理、网络、音频、输入或产品文件写入。动态证据限真实方法调用参数，旧存储被删为API合同与源码推导，未用模拟存储删除冒充原生验证；待主审独立复核。
- 跨域辅助：FE029 queue-sidechat旧W10FW3-06漏子场景已反馈；frontend hooks审批跨workspace候选与音色oscillator试听候选仅协助旧账检索，未确认为desktop新问题。旧W11UI-29明确含音色试听、170/170b闭合仅验证voice payload/Appshots，建议peer完成原版实际消费者后按部分重开处理。

## 批次 33：书签管理真实写入链与冻结期只读补记

- 第九批d56d9e5ff81578107953aa83919cac8fee8bfb6d后主审解除冻结，已重新核对目录、任务分支、HEAD、工作树和空暂存区；产品及测试WIP未触碰。仅本desktop审计目录新增DESK018记录与探针。主分配计数仍337 read-not-compared、46resource-reviewed、0partial/未记录，文本全文368，不是全量功能已比较。
- DESK017主审已独立复核真实双端链与Electron类型合同并复跑参数探针；状态已更新，原生删除仍严格标源码推导。DESK018确认书签管理编辑/JSON导入只写前端缓存，桌面同步覆盖；限定W8FE1-14管理持久化子项重开并关联W10SF2-03双存储，新增/删除和Profile导入已接线部分不重复。旧51完整相关357–374、69-self-gate117–134、174全文以及实际旧测试610–623已读，frontend确认无重复。
- 跨域全文BrowserBookmarksSettings、panels/browserBookmarks，desktop/browser-bookmarks全文重读；BrowserIntegrationTab125–158、BrowserPanel710–755、preload/IPC/main真实存储初始化与桥接已显示。原版完整xU/xq/x$/xV1143937–1153403、UI14069421800–24500/33300–39700、1359647000–11300实际gate→dispatcher→appServices消费已读。UI搜索命中不当全文；原版native文件存储内部未执行/未假称全量原生阅读。
- references/desk018-memory-probe.cjs/result.json执行精确AST生产edit/import/persist/add/delete回调、完整本地helper/store和完整原版服务/model。edit成功后重读恢复旧title、JSON导入成功后消失，add/delete正控正常；原版title编辑确实native.update且新service重读保留。依赖全部memory fixture，无真实书签文件、窗口、网络、输入。JSON导入是MiniCode现有额外入口，只作为相同丢写根因的本地复现，不声称原版也有JSON导入。
- 冻结期mini-quick-chat529、preload48全文重读，main112–143实际注入读出；继续追原版快捷键/焦点/路由生命周期，不根据旧测试名视作对齐。辅助frontend听写候选去重：旧170 W15B-HOLD-03明确可保留上次字幕，170b只核插入能力，提醒不得单凭lastTranscript未清零认定串录音缺陷；尚无desktop新项。

## 批次 34：续接会话、Quick Chat 显式快捷键与默认冲突配置核验

- 续接时核目录/分支/HEAD/工作树/暂存区，HEAD `ef054c799e873f17e121f65a3efdcf39e942fc06`，暂存区空；只写本 desktop 审计目录，产品 WIP、旧总账及其他域不动。先完整阅读本审计计划与根第十批复核记录，主分配 383 个文件虽均有记录，仍有 337 read-not-compared + 46 resource-reviewed，不能宣称全部分支比较完成。
- mini-quick-chat529与专用preload48全文重读；新增全文显示跨域 MiniQuickChat.tsx113行，实际IPC669–705/1520–1539、main90–155/1880–1920/3000–3045、preload208–228、GeneralTab730–875与mini测试1–150已核。mini焦点/route还有未完成的参考分支，本批只确认快捷键配置差异，未以测试名核销其他行为。
- 现装main真实显示Unicode codepoint588000–593000/596000–598000的focus/外部应用恢复/三态切换、1694580–1696040完整eta、1741100–1744100真实ert构造/update消费；UTF16原样probe保存eta范围。完整模块及真实detector/原版eta内存probe四组交叉+两个本地正控通过；默认冲突本地fallback原版clear，显式Alt+Space冲突本地仍改绑原版跳过检测。登记DESK019，待主审复核。外部helper、keymap文件/解析器与OS registration均边界fixture，没有读取真实用户偏好或执行外部进程。
- iframe导航候选实际读manager2710–2865/3540–3765/2240–2435/4680–4729/4760–4990及原版main2274000–2284000/2286000–2301500、完整lO490284起与2323189/2464742转发。参考404 chunk27781的V$E实际仅allow HTTP(S)/about:blank，subFrame另豁免data/about:srcdoc；不能把本地private-network子帧早退直接称为原版同策略漏洞。尚需可达输入、原生行为和其他权限层证明，保留候选未计确认。
- 原版快键真实调用链与12/04总账所有专题/门禁去重，frontend确认无同项；报告67原要求宽泛，81b/90b绿门禁未验证显式绑定豁免。只对已证分支续证部分重开，不改旧总账。没有相符真实UI截图，不制作伪参考图。

## 批次 35：Quick Chat 退出取消资源恢复与真实确认消费

- DESK019 已由主审完整读取探针、本地注册/UI/IPC链及原版 eta/ert 后复跑 6 例通过；原版 ert 仍明确仅源码，动态只为 eta 与本地完整模块。问题状态已更新。
- 实际显示 main2580–2718/2168–2201、window-manager440–515、pet-manager265–340，并回查旧40:15–45、63:46/281、67/81b/90b、全部专题/门禁检索。发现常规退出准备先注销Mini全局热键，用户取消后cancelClose只撤disposing，未恢复注册。登记 DESK020 为 W11DESK-11 的退出取消漏子场景，互参但不重开 W7DT-01 已修Promise死锁。
- probe执行真实main quit/cancel与window close三callback（AST精确范围保存）及完整mini模块，连接未发送Git评审评论取消：应用继续存活、配置保留、注册表1→0；显式重绑1为正控。原版完整before-quit callback UTF16[4105614,4106506)实际读后执行，取消只preventDefault不markAppQuitting，批准正控进入标记。所有窗口/dialog/OS是内存fixture，无真实退出、评论修改或用户设置。
- 原版webview719845对toggle-quick-chat/l8/iq键盘归属消息实际显示片段，只用于后续焦点候选；未将查询命中或bundle机械载入算全文。iframe协议限制仍缺可达性与原生证明，保留候选，未计确认。
