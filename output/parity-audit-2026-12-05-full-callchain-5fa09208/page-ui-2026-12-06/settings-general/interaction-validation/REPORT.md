# 常规设置：真实修改、重启读取与恢复

2026-12-06 16:27:03–16:27:19（Asia/Shanghai），HEAD `4421928f`。沿用真实 Electron → IPC → desktop preferences → 磁盘 JSON → 新 Electron 实例读取的产品调用链；只在本目录临时 profile 中操作，不修改产品代码或真实用户偏好。

**四项设置通过真实 UI 修改、关闭重启读取、恢复原值再重启确认。完整访问弹窗的确认只开放菜单选项，实际权限模式始终为 `confirm`。** 这组证据补足本地持久化与具体交互状态，不宣称参考应用的对应全部交互已逐项比对。

[执行脚本](validate-interactions.mjs)、[完整结果](interaction-result.json.gz)、[独立校验](validation.json)、[实际源码阅读范围](reading-evidence.json)。

| 设置 | 初始值 | 修改后及首次重启 | 恢复后及第二次重启 | 额外验证 |
| --- | --- | --- | --- | --- |
| 完整访问选项 `showFullAccess` | false | true | false | 开弹窗未写盘，取消后仍 false；确认后实际 `permissionMode=confirm` |
| 默认使用完整视图 `defaultWorkspaceFullView` | false | true | false | 真实开关、JSON 与重启回显 |
| 上下文使用显示 `showContextWindowUsage` | true | false | true | 真实开关、JSON 与重启回显 |
| 发送快捷键 `sendShortcut` | enter | mod-enter | enter | 真实菜单选择、重启回显；真实编辑器普通 Enter 插入换行 |

弹窗实际截图：[完整访问提示](01-full-access-dialog.png)。正常点击“取消”后未写入；再次打开并点击“确认”后 JSON 中 `showFullAccess=true`，运行时权限未切到 bypass，未执行任何命令。确认与取消均为正常 Playwright 可操作性点击。

发送键修改后的编辑器为真实 ProseMirror contenteditable，`data-enter-behavior=cmdAlways`。正常 fill 草稿后按 Enter，DOM `innerText` 因段落/占位换行呈 `local audit draft\n\n\n`，生产 store 草稿为 **`local audit draft\n`**；`conversationId=null`、`isStreaming=false`。因此这里确认的是实际换行分支，不把 DOM 三个视觉换行误报为保存了三行。随后通过正常输入清空草稿并等待保存，未提交回合。截图见 [输入后的换行](03-composer-enter-newline.png)。

首次重启后读取到修改值，所有目标控件同步回显；恢复四项并再重启后回到初始值。过程截图：[编辑器设置已改](02-changed-editor-settings.png)、[第一次重启](04-reopened-full-access-enabled.png)、[恢复后重启](05-reopened-restored.png)。

## 调用链与未验证边界

- GeneralTab 的真实 handler 经 `useDesktopPreferences.update` 调用 preload IPC；`ipc-handlers.js:1571–1660` 验证 sender、调用 `setPreferences` 并广播完整快照；`preferences.js:373–410` 校验字段后原子写盘。三次启动均直接检查 `app.getPath('userData')` 为同一隔离目录。
- 发送键再经 `useDesktopBehaviorPreferences.ts:32–33` 同步到 store，`ComposerTextarea.tsx:315–316,398` 和 RichComposerEditor 实际消费 `cmdAlways`，本次运行覆盖了该换行分支。
- `defaultWorkspaceFullView` 的新会话消费者是 `conversation-drafts.ts:678` 与 `chat-slice.ts:1013`。本次不创建真实会话，**没有动态验证新聊天内容标签页的完整视图**。
- `showContextWindowUsage` 的后续 gate 为 `FooterRow.tsx:1132`；`UsageRing.tsx:69–72` 在没有 usage/quota 时本身返回 null。本次没有 usage/配额，**没有把圆环缺席当作隐藏偏好已完整生效的运行证据**。
- 无配置模型的隔离实例无法证明 Ctrl/Cmd+Enter 的真实发送成功、生成中 steer/queue、IME 或多行 `cmdIfMultiline` 行为；上述保持待验证。
- 没有点击系统热键、启动项、安装更新、外部链接或全局系统设置；没有操作既有 Codex 用户窗口。参考消费者与截图的独立审计见上级页面记录。

## 快照、校验及采集修正

最终 4335 个 Git 跟踪或未跟踪的 frontend/src.v2、desktop、backend 文件起止 SHA 完全一致，聚合 SHA-256 为 `bc29a4c2dac436dad4d03f0cc53ccceff062af8390a63748c6eb3022f4fd687f`。此清单并非所有构建工具/依赖的完整供应链快照。5 张原尺寸 PNG 的 hash 和 1694×1200 尺寸已校验；页面异常为 0。

初始尝试记录保留，未计为产品缺陷：

1. [第一次](initial-attempt.json)：脚本误选 textarea，实际 UI 为 rich contenteditable；改为产品已有 `data-composer-input`。
2. [第二次](second-attempt.json)：自动滚动后的菜单 option 发生 detach，改为先正常滚动使触发器可见、等待视口停稳再点击；没有 force 或 DOM 状态注入。单次时序失败不足以断言产品根因。
3. [第三次](third-attempt.json)：Playwright 自动处理关闭对话框与 Electron 退出竞态导致 `No dialog is showing`；最终脚本显式登记有错误捕获的 dialog handler，清空草稿后等待保存再退出。最终运行没有出现 dialog 事件或该异常。

最终三次 app PID 69602、69892、70134 均退出；后端端口 65047 不再监听；临时 profile 已删除，无携带其路径的残留进程。只清理本次目录与自己启动的实例。
