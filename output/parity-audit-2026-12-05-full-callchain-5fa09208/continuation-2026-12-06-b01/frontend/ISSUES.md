# B01 前端通知调用链审计

基线：`aff74ba2e368f13e2de5823f6d23dd53c7849e0a`，`codex/wave44-dec1-parity-fixes-20261204`。参考：现装 Codex Desktop `26.1201.41126 / 33981`。产品与已有分域审计文件只读。本批确认一个新问题，另补一项旧账重开证据；没有产品修复。

动态证据见 [probe_notifications.json](probe_notifications.json)，复跑脚本 [probe_notifications.cjs](probe_notifications.cjs)。脚本执行当前生产源函数和真实 preload 回执适配器，使用明确的内存 store、fake Electron Notification/IPC/focus/audio 边界；没有操作系统通知、真实设置、真实页面或模型回合。参考方法同样从现装 ASAR 提取后在隔离 VM 执行，来源 SHA 与范围见 JSON。

## AUDIT261206-B01-FE-001 [P2] 普通通知被用户关闭后仍改走 Dot 通道投递

**状态：确认；净新设置语义缺陷。** 关联旧 `AUDIT261204-W9FDR-16` / `W10FW9B-01` 的降级实现，但不重复登记其“零触发”问题。

**触发：** 保持默认 `dotNotifications=true`，让普通会话在后台完成回合，并将“轮次完成通知”设为“从不”；或关闭权限/问题通知后，后台普通会话收到相应请求。另一个触发是选“仅在应用未聚焦时”，应用聚焦但正在查看其他会话。

**参考期望：** 当前 `webview.asar!/webview/assets/async/938697.dc954367ad.js` 字符偏移 `404950–413600` 的真实通知服务中，普通 `turn-completed` 创建 `kind:"turn-complete"`，`g()` / `y()` 根据 turnMode 直接抑制；权限/问题由各自开关控制。`m()` 根据真实 agent-message、durable/Dot 来源判定 `fromDot`，并非因为普通通知被拒就换通道。现装 `app.asar!/.vite/build/early-bootstrap-916-3539fd2a37f1bebe.js` 的 `pM.getSuppressionReason`（`688481–689207`）再次检查相同开关；实例在 `4029683` 创建，`getTurnMode/getRequestEnabled/getDotEnabled` 读取独立 settings key。该真实方法的隔离执行结果：普通 completion/permission/question 均返回 `disabled`，独立 agent-message 在 Dot 开启时返回 `null`。设置 UI 的实际消费者与标签也见 `550137.9fd293d853.js` 的 `2500–8000`、`23000–26500`，没有把“从不”描述为“其他开关开着就允许”。

**当前真实调用链：**

1. `NotificationsTab.tsx:230` / `:243` 的控件更新 `turnCompletionNotifications`、`permissionNotifications`、`questionNotifications`，`useDesktopPreferences.ts` 负责写入和错误回滚。
2. `chatStreamEvents.ts:1720` 的非 replay done 调 `notifyCompletedTurn`；`controlEvents.ts:488`、`:508`、`:517` 的非 replay 请求调 `notifyControlRequest`。
3. `completionNotifications.ts:202`、`controlEvents.ts:112` 首次 `api.notify` 到 `desktop/preload.js:538` → `ipc-handlers.js:1360` → `main.js:1095`。
4. `desktop/preferences.js:620` 的真实 `shouldNotify` 正确拒绝已关闭的普通类别，`main.js:1101` 返回 `false`。
5. 两个前端函数将任何 `false` 都视为应走 Dot 的原因；当目标不可见且 Dot 开启，分别在 `completionNotifications.ts:213`、`controlEvents.ts:126` 调 `notifyDotAlert`，发出 `kind:"dot"`。
6. `main.js` 重新检查 Dot 开关，允许通知；普通通知关闭设置因此被绕过。这里没有校验原请求是否来自 Dot，也没有区分 `disabled` 与通道不支持、去重等拒绝原因。

**受控动态结果：**

| 条件 | 真实源函数调用序列 | fake native show 次数 |
| --- | --- | ---: |
| completion=never，Dot=true，后台普通会话 | completion → false；dot → true | 1 |
| permission=false，Dot=true | permission → false；dot → true | 1 |
| question=false，Dot=true | question → false；dot → true | 1 |
| completion=onlyWhenUnfocused，窗口聚焦、目标会话在后台 | completion → false；dot → true | 1 |
| completion=never，Dot=false | completion → false | 0 |
| completion=never，目标会话可见 | completion → false | 0 |
| completion=always，主通知已投递 | completion → true | 1，未重复发 Dot |

**影响：** “从不”和关闭权限/问题通知不能控制后台普通会话的桌面弹窗；聚焦条件也被绕过。声音函数会跟随已允许的通知执行，但本轮将其替换为 fake、偏好设为 none，未声称听到实际提示音。

**去重：** 旧报告 56 的 W9FDR-16 要求对应 Dot 事件真正进入消费链；Gate 113b 只验证普通通知成功时不重复，以及 false 后能投递 Dot，并把该实现判 PASS。未发现旧账登记“已关闭普通通知被 false fallback 绕过”这一条件，故独立编号；不要求复刻第一方 Dot 云协议，不把名称差异作为缺失。

**验收边界：** 普通完成/审批/问题的关闭及聚焦策略应保留到最终投递消费者；Dot 通道由真实来源决定。当前只验证源函数与 fake host 的组合，没有在系统通知权限/DND/真实多窗口下验收。

## AUDIT261204-W9FDR-16 重开证据 B01-DOT-RECEIPT [P2] 主进程回执字段与前端未读消费者不一致

**状态：本地断链已确认；旧账重开候选，不另加净新 issue 数。** Gate 113b 曾明确核销“真实侧栏红点消费闭环”，本轮反证的是该子范围。

**触发：** 向后台会话投递 Dot 通知；无论平台是否支持原生 OS Notification，主进程都会广播投递回执。若后台会话尚无普通 `hasUnreadTurn` 标记，应由 Dot 回执单独建立侧栏未读状态。

**预期与参考边界：** 这里核对 MiniCode 已实现/旧门禁已承诺的本地通知→未读消费合同。现装参考将 Dot agent-message 与普通完成分离（上项引用），但没有证据要求 MiniCode 必须复用原版第一方 Dot 未读 schema。此项不是新增原版功能要求，也不声称 Codex 使用相同 IPC 字段。

**真实链与根因：**

1. `desktop/main.js:1021` 的 `syncDotBadgeAndBroadcast` 在 `:1037` 发 `{type:"delivered"|"cleared", unreadDotCount, ...}`。
2. `desktop/preload.js:549` 的真实 `onDotNotification` 直接转发 payload，没有重命名；`useDesktopEvents.ts:487` 也直接送入 `applyDesktopDotNotificationEvent`。
3. `completionNotifications.ts:92` 的消费者只读 `payload.status`，批量清空只认 `payload.activeCount===0`，于是实际 type/unreadDotCount 两类事件均不命中。
4. `ConversationsTab.tsx:457`、`:1481` 把该 store 的 Set 映射为 `hasDotUnread`；`SessionRow.tsx:676` 仅在 `hasUnreadTurn || hasDotUnread` 时渲染未读标记。普通回合未读可能掩盖这个问题，不能据此说全部侧栏未读功能都坏了。

**受控动态结果：** 使用实际 `showDesktopNotification`、广播函数、preload `onDotNotification` 属性、完整 `completionNotifications.ts` 串联。`Notification.isSupported=true` 和 false 两组均实际产生 `{type:"delivered", unreadDotCount:1}`，前端 Set 都保持空。仅在明确的正对照步骤里把同一 payload 转为 `status/activeCount` 后，Set 才出现目标会话；随后实际 `{type:"cleared", unreadDotCount:0}` 无法清空这份正对照状态，转换后的清空事件可清空。后半例是受控预置状态验证，不冒称自然生产投递曾成功建立了这个红点。

**影响：** 主进程 Dock badge/flash 仍可更新，新增的前端 Dot 未读 store 没有消费实际事件；后台会话缺少独立的 Dot 未读提示，原生通知 API 不支持时尤为明显。

**旧验收为什么没捕获：** `useDesktopEvents.test.tsx:1662` 直接注入 `{status:"delivered"...}`，`1665` 注入 `{status:"cleared"...}`，跳过真实 main/preload 生产字段。当前生产 probe 的原始回执是从 main 广播得到，没有手写为消费者期望形状。

**验收边界：** 对齐生产两端合同并通过真实 producer→preload→前端 store 的投递/清空验证；保留 ordinary unread 与 Dot unread 的区别。本轮没有启动 Electron UI，未拍摄红点截图，未修改任何产品代码。

## 未升级为确认差距的范围

声音导入/预览、系统权限读取失败/刷新竞争、原生通知失败回调与 macOS 系统静音行为，已经阅读相关本地消费者，但未完成全部当前参考分支与真实 host 对照；不凭局部 API 名或过滤器值登记缺失。调度快照缓存、pet receipts 的完整生命周期，以及 CompletionNotification 所有后端字段的产生逻辑也未在本批重新核全。上述文件即使全文已读，仍标 `read-not-compared`，不以两项 probe 代表通知链全部对齐。
