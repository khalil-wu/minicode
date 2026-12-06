# B01 阅读记录：通知设置与回合完成消费链

日期 2026-12-06（Asia/Shanghai）。开始及 probe 基线 `aff74ba2e368f13e2de5823f6d23dd53c7849e0a`；分支 `codex/wave44-dec1-parity-fixes-20261204`。产品、测试和旧审计 WIP 只读；本批文件只写在 `continuation-2026-12-06-b01/frontend/`，没有暂存或提交。

## 实际全文阅读

| 文件 | 范围 | 阅读内容及尚待对照 |
| --- | --- | --- |
| `frontend/src.v2/chat/completionNotifications.ts` | 1–243 | Dot 未读 store、投递/清空、完成通知、调度快照观察；已定位两处断链，但调度/pet 全生命周期未全部对照 |
| `frontend/src.v2/overlays/NotificationsTab.tsx` | 1–327 | 平台/权限/聚焦刷新、控件开关、声音导入与预览/错误处理；当前参考核心设置消费者已找到，全部异步失败组合未完成对照 |
| `frontend/src.v2/hooks/useDesktopPreferences.ts` | 1–196 | owner 订阅、去重读、revision、乐观写、成功/失败回滚、卸载；未重跑全部并发场景 |
| `frontend/src.v2/overlays/notificationSoundImport.ts` | 1–26 | OfflineAudioContext 解码与 24k PCM WAV 构造；未真实播放/导入 |
| `frontend/src.v2/protocol/notification-types.ts` | 1–15 | completion 字段声明；未重新核对每个后端生产者 |
| `frontend/src.v2/pets/petNotificationReceipts.ts` | 1–11 | 会话 receipt Map 与 pets activity 事件 |
| `frontend/src.v2/pets/petActivities.ts` | 1–194 | receipt 消费、状态过滤与审批/追问动作；本批未完成整个 pet 参考对账 |
| `frontend/src.v2/lib/source-assistant-text.ts` | 1–136 | heartbeat、SKIP_COMPLETION、streaming 投影；当前参考全部解析输入未重新对账 |
| `desktop/notification-sounds.js` | 1–103 | 选择、导入校验、asar 路径、系统声音与播放器；未启动播放器 |
| `frontend/src.v2/chat/completionNotifications.chain.test.ts` | 1–155 | 原测试事实、模拟 native 返回值和 fallback 预期；只读未执行该套件 |

以上 **9 个生产文件 + 1 个测试文件全文读完**，均记 `read-not-compared`。没有任何文件因局部 probe 就标整文件 `compared`。逐文件 SHA 和确切范围在 [coverage.jsonl](coverage.jsonl)。

## 相连大文件局部阅读

- `controlEvents.ts`：1–175、450–545；普通 permission/question 的可见性、身份与 fallback，非 replay 调用点。
- `chatStreamEvents.ts`：1570–1605、1675–1735；done stale/replay/metadata 守卫与完成通知调用点。中间未读区域不计覆盖。
- `peripheralEvents.ts`：430–465；scheduler.list 的工作区门控与 run snapshot 消费。
- `useDesktopEvents.ts`：1–105、410–555；共享偏好生效、native focus、隐藏已读通知、真实 Dot 回执监听；其余快捷键/深链不算已读。
- `desktop/runtime.ts`：1600–1650、2040–2072；通知 API 声明及 DOM 可见性函数。
- `desktop/main.js`：990–1265；真实 native Notification 创建、策略、去重、静音、Dot 回执/清空、点击、声音与系统权限函数。
- `desktop/preferences.js`：38–63、600–635；默认通知项及实际 shouldNotify。
- `desktop/ipc-handlers.js`：1350–1377、1540–1565；通知/权限与声音入口。
- `desktop/preload.js`：530–575；invoke 与回执原样转发。
- `ConversationsTab.tsx`：445–463、1467–1488；Dot unread store→row prop。
- `SessionRow.tsx`：665–686；实际 unread dot 渲染条件。
- `useDesktopEvents.test.tsx`：1580–1692；既有测试用 status 而不是实际 producer 的 type 注入事件。
- `desktopNotifications.chain.test.tsx`：1–80；通知身份/可见性 fixture 及初段测试。后续仅零散阅读，不计入连续范围或全文。

这些均记 `partial`。独立生产函数执行范围单列于 probe JSON，不等同完整文件阅读或完整 Electron 生命周期。

## 当前参考证据

读取 `/Applications/ChatGPT.app/Contents/Info.plist` 确认 `26.1201.41126` / `33981`；从安装包直接读取当前 `app.asar` 与 `webview.asar` 的 JSON 索引和相关内容，没有使用旧 `.tmp/26.1120` 替代。

1. 主进程 `early-bootstrap-916-3539fd2a37f1bebe.js`：`pM` 的真实显示/抑制/声音/回执类，服务包装的 show，实际实例构造与设置 key 绑定。
2. Webview `938697.dc954367ad.js`：普通 turn-completed、approval-request、user-input-request 订阅→show，Dot agent-message 独立监听，`fromDot` 来源判定，turnMode 与各开关的双重过滤。
3. Webview `550137.9fd293d853.js`：设置页真实 store 控件、平台/权限状态、turnMode 选项及独立 Dot/普通通知说明。

实际读过的字符区间、内置资源 SHA 和对应摘录保存在 [reference-read.json](reference-read.json)。区间以 Python Unicode 字符为单位；minified 文件并不因局部摘录变为全文审阅。参考 pM 的抑制方法另以原函数执行作正对照，不调用真实 app 服务。

## 验证与去重

- 执行 `node …/frontend/probe_notifications.cjs`：7 组关闭/开启/聚焦策略与正对照，以及 OS Notification 支持/不支持两种 Dot 回执场景。结果是生产函数的隔离验证；native、IPC transport、store、音频均为可审查 fixture。
- 当前参考 `pM.getSuppressionReason` 独立执行：ordinary completion/permission/question 被关闭时均返回 disabled，Dot agent-message 由独立开关决定。
- 阅读旧报告 56 的 W9FDR-16、Gate 113b 前 36 行，以及旧总账相应核销记录；搜索当前各域 issues 与 cross-review。新问题为“普通关闭策略被 fallback 绕过”，旧未读接线问题只追加重开证据，不另计净新。
- 不运行无关 build；不发真实通知、不改用户偏好、不打开用户文件、不生成模型回合。没有将 fake show 次数写成真实桌面弹窗已出现。

本批新增已确认问题 1 项；旧问题重开证据 1 项（本地断链已由 probe 确认，旧账状态由主审决定）。全量审计继续进行，声音/系统权限/多窗口/native 失败、调度及 pet 的剩余参考分支仍待核查。
