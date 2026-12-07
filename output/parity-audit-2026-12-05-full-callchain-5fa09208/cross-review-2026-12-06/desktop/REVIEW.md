# 桌面新增审计的独立交叉复核（2026-12-06）

核对工作区 `/Volumes/D/MiniCode`、分支 `codex/wave44-dec1-parity-fixes-20261204`、HEAD `f75d7ad5d1694bbdfa096de66e25de69393c473d`。只写本目录，不改产品、旧报告或他人探针结果，不暂存、不提交。核验过程中另有任务修改 `backend/conversations/public_projection.py` 和 `backend/ws/event_outbox.py`，不纳入本次写入。源文件 SHA 与实际读取范围见 [reading-evidence.json](reading-evidence.json)。

原报告的四个问题均含有值得保留的证据，但 DESK021 与 DESK024 有重要过度结论；DESK022 的两个具体事实也写错。下表中的“执行”均为内存依赖边界执行生产代码，不是 Electron/Chromium 真机或 UI 验收。

| 条目 | 独立结论 | 应保留或修正 |
| --- | --- | --- |
| DESK021 | **部分确认，撤销“无 ACK、32 页预算失效”** | 保留 BrowserPanel 持久化投影丢字段、未调用冷恢复 helper、挂起页 Agent 控制失败。按已证影响建议 P2；没有用真实内存耗尽证明 P1。 |
| DESK022 | **P1 核心路径边界缺口确认，收窄入口** | 主窗口 IPC 可越界导入/保存，已持有 viewer token 者可对已有会话改路径保存。viewer 无权 `session.create`；父目录不存在时保存失败。 |
| DESK023 | **P2 主场景确认，避免“时间门禁反置”的修复暗示** | 首次追踪及全量清空后，有限时间清理可返回成功但跳过非 Cookie 存储/缓存；不能简单翻转比较符而误删未知旧数据。 |
| DESK024 | **受管窗口/导航呈现差异确认；安全后果需降级待验** | 裸弹窗、无独立导航 listener、孙子窗口无显式 handler 是事实；“无任何守卫”“安全偏好丢失”“原版所有手动私网都需审批”未成立。 |

## DESK021：漏掉实际全局消费者的检索制造了错误根因

`frontend/src.v2/App.tsx:59–74,253` 实际挂载 `DeferredDesktopEffectsHost`；`desktop/DeferredDesktopEffects.tsx:14` 执行 `startBrowserTabLifecycleBridge()`。后者在 `stores/browser-workbench.ts:309–358` 实际订阅 `onTeardownRequest`，调用 `acknowledgeTeardown`，并投影 suspended snapshot。`desktop/preload.js:868–877`、`ipc-handlers.js:2314–2325` 均有真实接线；宿主 `embedded-browser-manager.js:3342–3425` 复核 generation/重新激活保护后销毁底层 view。

原 `desk021-memory-probe.cjs:45–80` 从 caller scan 排除了整个 `browser-workbench.ts`，又没有搜真正导出的 `startBrowserTabLifecycleBridge`，所以“七个名字在定义文件之外零命中”不能证明 bridge 未运行。宿主探针不挂这个 bridge，34→35 views 不释放只是人为省略消费者的结果。

独立 [desk021-cross-review-probe.cjs](desk021-cross-review-probe.cjs) 保留“省略 bridge”负控后，再转译并运行完整当前 `browser-workbench.ts`，连接它实际导出的 bridge 与真实 manager ACK。结果 [desk021-cross-review-result.json](desk021-cross-review-result.json)：35 个 live views 自动释放到 **33 个（32 detached + 1 presented）**，保存了 suspended snapshot；不再手工调用单个 ACK 冒充生产链。

仍确认的两个分支：`BrowserPanel.tsx:1047–1052` 的真实投影只保留 id/title/url/draftUrl/faviconUrl，覆盖时剥离 `browserStorageId/navigation/isSuspended` 等；`:1334–1341` 冷激活仍按 URL 重新导航，未调用已有 restore helper。真实 bridge 挂起 tab-1 后，`executeControlCommand` 的 `get_text` 与 `close_tab` 均因 `selectEntry` 默认拒绝 `view == null` 失败。后者是当前可到达的生产生命周期，不再依赖手工造 suspended 状态。

可替换标题：**“浏览器持久化投影丢弃快照元数据，挂起标签的 Agent 控制未恢复页面”**。删除“前端零 ACK”“32 页预算完全失效”“renderer 永不销毁”；保留剩余真实复验缺口，不把整个 DESK001 标闭合。

## DESK022：主窗口路径边界缺失成立，viewer create 与 mkdir 说法错误

`ipc-handlers.js:550–595` 的 `withMainSender` 验证主窗口与 mainFrame；这不是任意第三方网页能直接调的 IPC。独立 probe 给 fake WebContents 真实唯一 mainFrame 对象并传入相同 senderFrame，保留该认证正控，不靠两个 `undefined` 相等进入处理器。`preload.js:903–912` 暴露正常主窗口 API；`:2893–2913` 的 create/markSaved 无路径信任校验，而标准 fs 接口调用安全守卫。

`artifact-session-host.js:3200–3285` 直接读取 `filePath`，`:3497–3537` 可按新 `filePath` 导出并落盘；`force` 跳过源 hash 冲突检查。真实 `security.js` 明确拒绝相同未信任目标。独立 [desk022-cross-review-probe.cjs](desk022-cross-review-probe.cjs) 仍复现跨根 CSV 单元格读取、IPC 写新文件与 viewer socket 覆写已有目标。所有文件/socket 均为内存，不读取用户文件。

需修正文案：

- `session.create` 在 `ADMIN_ONLY_METHODS`（64–70），不在 `SHARED_READ_WRITE_METHODS`。新增正控使用 viewer token 调真实 `handleRpcRequest`，结果 `ERR_FORBIDDEN`；原 probe 的 create 实际走主窗口 IPC。可写“主窗口 IPC 创建会话后，viewer token 可对该会话发 markSaved 越界改路径”，不能写“viewer 可创建并读取任意文件”。
- `writeBufferAtomically:3093–3112` 明确要求父目录已存在，不自动 `mkdirSync`。新增缺父目录正控为 `ERR_SAVE_FAILED`。范围应是“进程有写权限且父目录已存在的路径”，内容是工件导出字节，不是任意指定原始字节。
- “受不可信内容/XSS 影响”只是攻击前提，没有探针证明存在 XSS、token 泄漏或从普通网页跨到主窗口。保留同权限 IPC 内部路径授权不一致这一实际证据即可。

现装参考完整 `eRC` UTF-16 `[3337121,3344331)` 与注册 `[3609470,3611070)` 实际读取：未绑定实例先核允许工作区/realpath/包含关系，绑定实例核 exact-file；materialize 核 hash 后原子替换。参考探针只动态跑 find 授权三个分支，materialize 写入仍为源码核对。

## DESK023：新增全量清空后的真实方法顺序正控

独立 [desk023-cross-review-probe.cjs](desk023-cross-review-probe.cjs) 在原四时间范围 fixture 外，追加同一生产 manager 实例先执行 `clearBrowsingData(allTime, siteData+cache)`、确认真实 session clear 调用返回成功，再记录新 origin，10 分钟后执行 `lastHour`。结果 [desk023-cross-review-result.json](desk023-cross-review-result.json) 的 `afterFullClearIndependentCase` 仍返回 true、session 清理调用 0。该场景已由真实全量清理消除了未知旧数据前提，比只调用私有 record helper 更直接证明残余问题。

当前 `storageTrackingSince > cutoff` 的早退是为了对未知历史保守处理，不能凭新分区情形把比较符叫作“反置”并建议直接反转。每一范围分别受其自身 1 小时/1 天/7 天/28 天追踪窗口影响；不要写成所有有限范围都会连续 4 周失效。Cookie 单独删除、history/downloads 等分支不在此缺口。本探针没有真实创建 IndexedDB、缓存或执行 Chromium 删除。

可替换标题：**“全量清空后的新站点，有限时间清理仍可跳过非 Cookie 存储与缓存并返回成功”**。

## DESK024：单窗口监听器与共享网络守卫必须分别描述

确实存在裸弹窗路由：`main.js:2233–2254` 用 BrowserWindow 直接 loadURL，源码没有浏览器地址栏壳层；现装原版 `[2331500,2332500)` 发 `open-browser-tab`、`presentationIntent` 交给受管生命周期。MiniCode `registerStandaloneBrowserWindow:4111–4168` 没调用正常 view 的 `attachNavigationInterceptors`，孙子窗口也无显式 setWindowOpenHandler。上述是具体实现差异。

但该函数会调用 `configureGuestSession(contents.session)`；共享 `onBeforeRequest:2905–2968` 会查登记 entry、调用 `confirmNavigationUrl`，并有 managed network block 与异常拒绝。因此原 probe 只 emit `will-redirect` 事件未被 preventDefault，不能宣称重定向“无人拦截”。独立 [desk024-cross-review-probe.cjs](desk024-cross-review-probe.cjs) 捕获并运行真实共享 request callback，确认其存在且本例因 manual mode 返回 `cancel:false`；这是有守卫但按手动策略放行。

现装原版 `lP` 完整 UTF-16 `[490689,491844)` 明确只有 `threadState.isBrowserUseNavigationRestrictionActive` 时执行 Browser Use URL 限制。独立执行该完整 class，在标记 false 时 loopback/file 结果都 false（不受该类限制），且 URL predicate 未被调用。这不证明原版最终能打开 file，因为可能还有其他协议层；却足以推翻仅凭 `isRestrictedBrowserNavigation` 名称声称“原版手动私网必审批”的依据。

此外 `desktop/node_modules/electron/electron.d.ts:21686–21691` 明确 child webPreferences 合并包括“security-related webPreferences inherited from the parent”；当前主 popup 明确配置 contextIsolation=true、nodeIntegration=false、sandbox=true。裸 `{action:'allow'}` 不等于丢掉这些偏好。probe 用 `new FakeBrowserWindow({})` 人造孙子窗口，完全没有模拟 Electron 偏好继承；只能证明应用没有显式 override/handler，不能据此声称原生 sandbox 关闭。

可替换标题：**“上下文链接的新窗口未进入受管浏览器壳层，子窗口缺少显式导航生命周期接线”**。安全影响暂标“需结合原生 Chromium 导航、继承偏好、参考手动权限合同继续验证”；删除“零确认私网必为绕过”“无任何守卫”“sandbox 等安全选项已丢失”。没有真实加载 file://、访问本机服务或打开任何窗口。

## 覆盖状态与并发报告边界

原 desktop 最新 coverage 有11个 `compared`。其中多数 notes 只引用单个旧 issue 的闭合（例如 realtime-voice-manager 只说明 stop 回执、remote-desktop 只说明重连），这不足以由本次交叉复核独立证成整文件所有行为已完成对照。此次只读取相关范围，未替原作者冒领大文件全文或将这11个状态自动视为全量通过。DESK021 的错误说明即便全文已读，仍需验证真实调用者。

`output/parity-audit-2026-12-06-live-full-914c2f27/ISSUES.md` 中已检索上述 lifecycle/artifact/path 关键词，未发现相同四条具体根因；其 CLI/feature 清单差集不构成本次安全结论证据。没有以 VS Code 图片证明 Cursor 对齐。

四份独立 probe 均保留原生产函数，仅改审计输出/root 与明确说明的 fixture/正控接线；本目录结果不会覆盖原作者文件。源码/参考 SHA、范围及 probe 哈希可供主审复核；真实 UI、OS 注册、原生文件与网络效果均未验证。
