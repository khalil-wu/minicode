# 常规页控件与逐行覆盖清单

全部坐标为页面 CSS px，矩形列为 x, y, width, height。字号为 computed font-size。部分导航按钮的完整布局矩形伸出窄侧栏，实际裁剪比例单独列出；文字列是完整 DOM/ARIA 名称，不代表其全字在屏幕上可见。

矩形可见性已扣除视口和 overflow 祖先裁剪，排除了 clip/clip-path 完全隐藏的原生 select proxy；没有以 checkVisibility 单独判断可见性。未模拟复杂遮罩像素与重叠遮挡，因此弹窗截图请同时看 popovers 和原图。

## 首屏全部可见控件

| 名称 | 元素/角色 | 矩形 | 字号 | 可见面积占布局矩形 | 图标尺寸 |
| --- | --- | --- | --- | --- | --- |
| 首页 | BUTTON/- | 4, 50, 36, 36 | 16px | 1.000 | svg 20×20 |
| 定时任务 | BUTTON/- | 4, 94, 36, 36 | 16px | 1.000 | svg 20×20 |
| 插件 | BUTTON/- | 4, 138, 36, 36 | 16px | 1.000 | svg 20×20 |
| 探索 | BUTTON/- | 4, 182, 36, 36 | 16px | 1.000 | svg 20×20 |
| 打开个人资料菜单 | BUTTON/- | 4, 556, 36, 36 | 16px | 1.000 | SPAN 16×16 |
| 搜索设置 | INPUT/searchbox | 88, 99, 12.99, 18 | 14px | 1.000 | 无 SVG/img/mask 图标 |
| 常规 | BUTTON/- | 52, 174, 166, 30 | 14px | 0.367 | svg 16×16 |
| 外观 | BUTTON/- | 52, 205, 166, 30 | 14px | 0.367 | svg 16×16 |
| 通知 | BUTTON/- | 52, 236, 166, 30 | 14px | 0.367 | svg 16×16 |
| 语音 | BUTTON/- | 52, 267, 166, 30 | 14px | 0.367 | svg 16×16 |
| 配置 | BUTTON/- | 52, 298, 166, 30 | 14px | 0.367 | svg 16×16 |
| 个性化 | BUTTON/- | 52, 329, 166, 30 | 14px | 0.367 | svg 16×16 |
| 迷你界面和智能伙伴 | BUTTON/- | 52, 360, 166, 30 | 14px | 0.367 | svg 16×16 |
| 键盘快捷键 | BUTTON/- | 52, 391, 166, 30 | 14px | 0.367 | svg 16×16 |
| 导入 | BUTTON/- | 52, 471, 124, 30 | 14px | 0.492 | svg 16×16 |
| 已归档的聊天 | BUTTON/- | 52, 502, 124, 30 | 14px | 0.492 | svg 16×16 |
| 设备存储 | BUTTON/- | 52, 533, 124, 30 | 14px | 0.492 | svg 16×16 |
| 活动时间线 | BUTTON/- | 52, 564, 124, 30 | 14px | 0.459 | svg 16×16 |
| 始终显示默认权限 | BUTTON/switch | 775.12, 190.85, 32, 20 | 13px | 1.000 | 无 SVG/img/mask 图标 |
| 了解更多 | A/- | 364.96, 319.92, 52, 15 | 13px | 1.000 | 无 SVG/img/mask 图标 |
| 完整访问权限 | BUTTON/switch | 775.12, 287.85, 32, 20 | 13px | 1.000 | 无 SVG/img/mask 图标 |
| 更改 | BUTTON/- | 715.12, 466.84, 44, 28 | 13px | 1.000 | 无 SVG/img/mask 图标 |
| 重置 | BUTTON/- | 763.12, 466.84, 44, 28 | 13px | 1.000 | 无 SVG/img/mask 图标 |
| 默认文件打开位置，当前：MiniCode | BUTTON/- | 695.46, 545.27, 111.66, 28 | 12px | 1.000 | IMG 16×16；svg 14×14 |

首屏 24 个控件中有 22 个 button、1 个搜索 input、1 个“了解更多”链接。原生 select proxy 不计入可见控件。

## 全页逐行截图覆盖

| 设置标题 | 首次完整可见截图 |
| --- | --- |
| 默认权限 | [03-page-00](details/03-page-00.png) |
| 完整访问权限 | [03-page-00](details/03-page-00.png) |
| 项目外聊天文件夹 | [03-page-00](details/03-page-00.png) |
| 默认文件打开位置 | [03-page-00](details/03-page-00.png) |
| 应用语言 | [03-page-01](details/03-page-01.png) |
| 在菜单栏中显示 | [03-page-01](details/03-page-01.png) |
| 关闭窗口前确认 | [03-page-01](details/03-page-01.png) |
| 默认使用完整视图 | [03-page-01](details/03-page-01.png) |
| 底部面板 | [03-page-01](details/03-page-01.png) |
| 默认终端位置 | [03-page-01](details/03-page-01.png) |
| 运行时防止系统休眠 | [03-page-01](details/03-page-01.png) |
| 自动归档不活跃的聊天 | [03-page-02](details/03-page-02.png) |
| 压缩本地保存的聊天历史记录 | [03-page-02](details/03-page-02.png) |
| 开源许可证 | [03-page-02](details/03-page-02.png) |
| 检查更新 | [03-page-02](details/03-page-02.png) |
| 空闲时自动安装更新 | [03-page-02](details/03-page-02.png) |
| 插件 | [03-page-02](details/03-page-02.png) |
| 纯文本编辑器 | [03-page-03](details/03-page-03.png) |
| 显示上下文窗口使用情况 | [03-page-03](details/03-page-03.png) |
| 发送快捷键 | [03-page-03](details/03-page-03.png) |
| 后续消息处理方式 | [03-page-03](details/03-page-03.png) |
| 响应速度档位 | [03-page-04](details/03-page-04.png) |
| 显示教学提示 | [03-page-04](details/03-page-04.png) |
| 首页任务建议 | [03-page-04](details/03-page-04.png) |
| 显示下一条消息预测 | [03-page-04](details/03-page-04.png) |
| 弹出窗口快捷键 | [03-page-04](details/03-page-04.png) |
| 默认使用独立聊天 | [03-page-05](details/03-page-05.png) |
| 快速聊天全局热键 | [03-page-05](details/03-page-05.png) |
| 区域截图发送到当前对话 | [03-page-05](details/03-page-05.png) |
| 区域截图发送到新对话 | [03-page-05](details/03-page-05.png) |
| 关于与进程任务管理器 | [03-page-06](details/03-page-06.png) |
| 性能与启动 Trace 录制 | [03-page-06](details/03-page-06.png) |
| 发送反馈与本地诊断归档 | [03-page-06](details/03-page-06.png) |
| 彩纸礼炮 | [03-page-07](details/03-page-07.png) |

## 全页按钮（按名称、角色、文字去重）

本表仅来自滚动页截图，菜单内选项见下一表。开关、分段按钮和动作按钮均只观察，未点击。

| 名称 | 角色 | 首次可见截图 | 字号 | 图标尺寸 | disabled / checked |
| --- | --- | --- | --- | --- | --- |
| 首页 | - | [03-page-00](details/03-page-00.png) | 16px | svg 20×20 | False / - |
| 定时任务 | - | [03-page-00](details/03-page-00.png) | 16px | svg 20×20 | False / - |
| 插件 | - | [03-page-00](details/03-page-00.png) | 16px | svg 20×20 | False / - |
| 探索 | - | [03-page-00](details/03-page-00.png) | 16px | svg 20×20 | False / - |
| 打开个人资料菜单 | - | [03-page-00](details/03-page-00.png) | 16px | SPAN 16×16 | False / - |
| 常规 | - | [03-page-00](details/03-page-00.png) | 14px | svg 16×16 | False / - |
| 外观 | - | [03-page-00](details/03-page-00.png) | 14px | svg 16×16 | False / - |
| 通知 | - | [03-page-00](details/03-page-00.png) | 14px | svg 16×16 | False / - |
| 语音 | - | [03-page-00](details/03-page-00.png) | 14px | svg 16×16 | False / - |
| 配置 | - | [03-page-00](details/03-page-00.png) | 14px | svg 16×16 | False / - |
| 个性化 | - | [03-page-00](details/03-page-00.png) | 14px | svg 16×16 | False / - |
| 迷你界面和智能伙伴 | - | [03-page-00](details/03-page-00.png) | 14px | svg 16×16 | False / - |
| 键盘快捷键 | - | [03-page-00](details/03-page-00.png) | 14px | svg 16×16 | False / - |
| 导入 | - | [03-page-00](details/03-page-00.png) | 14px | svg 16×16 | False / - |
| 已归档的聊天 | - | [03-page-00](details/03-page-00.png) | 14px | svg 16×16 | False / - |
| 设备存储 | - | [03-page-00](details/03-page-00.png) | 14px | svg 16×16 | False / - |
| 活动时间线 | - | [03-page-00](details/03-page-00.png) | 14px | svg 16×16 | False / - |
| 始终显示默认权限 | switch | [03-page-00](details/03-page-00.png) | 13px | 无 SVG/img/mask 图标 | True / true |
| 完整访问权限 | switch | [03-page-00](details/03-page-00.png) | 13px | 无 SVG/img/mask 图标 | False / false |
| 更改 | - | [03-page-00](details/03-page-00.png) | 13px | 无 SVG/img/mask 图标 | False / - |
| 重置 | - | [03-page-00](details/03-page-00.png) | 13px | 无 SVG/img/mask 图标 | False / - |
| 默认文件打开位置，当前：MiniCode | - | [03-page-00](details/03-page-00.png) | 12px | IMG 16×16；svg 14×14 | False / - |
| 应用语言，当前：简体中文 | - | [03-page-01](details/03-page-01.png) | 12px | svg 14×14 | False / - |
| 在菜单栏中显示 MiniCode | switch | [03-page-01](details/03-page-01.png) | 13px | 无 SVG/img/mask 图标 | False / true |
| 关闭窗口前确认，当前：仅关闭快捷键 | - | [03-page-01](details/03-page-01.png) | 12px | svg 14×14 | False / - |
| 默认使用完整视图 | switch | [03-page-01](details/03-page-01.png) | 13px | 无 SVG/img/mask 图标 | False / false |
| 底部面板 | switch | [03-page-01](details/03-page-01.png) | 13px | 无 SVG/img/mask 图标 | False / true |
| 底部 | radio | [03-page-01](details/03-page-01.png) | 13px | 无 SVG/img/mask 图标 | False / true |
| 右侧 | radio | [03-page-01](details/03-page-01.png) | 13px | 无 SVG/img/mask 图标 | False / false |
| 运行时防止系统休眠 | switch | [03-page-01](details/03-page-01.png) | 13px | 无 SVG/img/mask 图标 | False / false |
| 自动归档不活跃的聊天，当前：从不 | - | [03-page-02](details/03-page-02.png) | 12px | svg 14×14 | False / - |
| 压缩本地保存的聊天历史记录 | switch | [03-page-02](details/03-page-02.png) | 13px | 无 SVG/img/mask 图标 | False / false |
| 查看 | - | [03-page-02](details/03-page-02.png) | 13px | 无 SVG/img/mask 图标 | False / - |
| 检查更新 | - | [03-page-02](details/03-page-02.png) | 13px | 无 SVG/img/mask 图标 | False / - |
| 空闲时自动安装更新 | switch | [03-page-02](details/03-page-02.png) | 13px | 无 SVG/img/mask 图标 | False / false |
| 启用插件 | switch | [03-page-02](details/03-page-02.png) | 13px | 无 SVG/img/mask 图标 | False / true |
| 纯文本编辑器 | switch | [03-page-03](details/03-page-03.png) | 13px | 无 SVG/img/mask 图标 | False / false |
| 显示上下文窗口使用情况 | switch | [03-page-03](details/03-page-03.png) | 13px | 无 SVG/img/mask 图标 | False / true |
| 发送快捷键，当前：按 Enter 键 | - | [03-page-03](details/03-page-03.png) | 12px | svg 14×14 | False / - |
| 排队 | radio | [03-page-03](details/03-page-03.png) | 13px | 无 SVG/img/mask 图标 | False / true |
| 引导 | radio | [03-page-03](details/03-page-03.png) | 13px | 无 SVG/img/mask 图标 | False / false |
| 标准 | radio | [03-page-04](details/03-page-04.png) | 13px | 无 SVG/img/mask 图标 | False / true |
| 快速 | radio | [03-page-04](details/03-page-04.png) | 13px | 无 SVG/img/mask 图标 | False / false |
| 弹性 | radio | [03-page-04](details/03-page-04.png) | 13px | 无 SVG/img/mask 图标 | False / false |
| 显示教学提示 | switch | [03-page-04](details/03-page-04.png) | 13px | 无 SVG/img/mask 图标 | False / true |
| 首页任务建议 | switch | [03-page-04](details/03-page-04.png) | 13px | 无 SVG/img/mask 图标 | False / true |
| 显示下一条消息预测 | switch | [03-page-04](details/03-page-04.png) | 13px | 无 SVG/img/mask 图标 | False / true |
| 为“弹出窗口快捷键”设置快捷键 | - | [03-page-04](details/03-page-04.png) | 13px | svg 16×16 | False / - |
| 重置快捷键 | - | [03-page-04](details/03-page-04.png) | 13px | 无 SVG/img/mask 图标 | True / - |
| 默认将弹出窗口设为独立聊天 | switch | [03-page-05](details/03-page-05.png) | 13px | 无 SVG/img/mask 图标 | False / false |
| 设置快速聊天全局热键 | - | [03-page-05](details/03-page-05.png) | 13px | svg 16×16 | False / - |
| 恢复默认快速聊天热键 | - | [03-page-05](details/03-page-05.png) | 13px | 无 SVG/img/mask 图标 | False / - |
| 唤起 | - | [03-page-05](details/03-page-05.png) | 13px | 无 SVG/img/mask 图标 | False / - |
| 设置区域截图到当前对话热键 | - | [03-page-05](details/03-page-05.png) | 13px | svg 16×16 | False / - |
| 清除区域截图到当前对话热键 | - | [03-page-05](details/03-page-05.png) | 13px | svg 16×16 | False / - |
| 立即截图 | - | [03-page-05](details/03-page-05.png) | 13px | 无 SVG/img/mask 图标 | False / - |
| 设置区域截图到新对话热键 | - | [03-page-05](details/03-page-05.png) | 13px | svg 16×16 | False / - |
| 清除区域截图到新对话热键 | - | [03-page-05](details/03-page-05.png) | 13px | svg 16×16 | False / - |
| 截图并新建 | - | [03-page-05](details/03-page-05.png) | 13px | 无 SVG/img/mask 图标 | False / - |
| 关于 MiniCode | - | [03-page-06](details/03-page-06.png) | 13px | 无 SVG/img/mask 图标 | False / - |
| 任务管理器 | - | [03-page-06](details/03-page-06.png) | 13px | 无 SVG/img/mask 图标 | False / - |
| 开始录制 Trace | - | [03-page-06](details/03-page-06.png) | 13px | 无 SVG/img/mask 图标 | False / - |
| 重启并录制启动 Trace | - | [03-page-06](details/03-page-06.png) | 13px | 无 SVG/img/mask 图标 | False / - |
| 发送反馈… | - | [03-page-06](details/03-page-06.png) | 13px | 无 SVG/img/mask 图标 | False / - |
| 彩纸礼炮 | switch | [03-page-06](details/03-page-06.png) | 13px | 无 SVG/img/mask 图标 | False / false |

## 下拉菜单真实展开选项

| 菜单 | 实际选项 | 弹层矩形 | 鼠标/键盘证据 |
| --- | --- | --- | --- |
| 默认文件打开位置 | MiniCode；VS Code；Devin Desktop；Default app；Finder；Terminal；Warp | 672.12, 335.27, 134.76, 207.99 | [鼠标](details/04-select-01-pointer.png) / [键盘](details/04-select-01-keyboard.png) |
| 应用语言 | 自动检测；简体中文；English | 567.12, 194.41, 240, 126.28 | [鼠标](details/04-select-02-pointer.png) / [键盘](details/04-select-02-keyboard.png) |
| 关闭窗口前确认 | 从不；仅关闭快捷键；始终 | 683.12, 332.7, 124, 93.71 | [鼠标](details/04-select-03-pointer.png) / [键盘](details/04-select-03-keyboard.png) |
| 自动归档不活跃的聊天 | 从不；1 天；7 天；14 天；30 天；90 天 | 735.12, 228.4, 72, 179.42 | [鼠标](details/04-select-04-pointer.png) / [键盘](details/04-select-04-keyboard.png) |
| 发送快捷键 | 按 Enter 键；⌘ + Enter 用于多行提示；总是使用 ⌘ + Enter | 642.12, 392.38, 164.93, 93.71 | [鼠标](details/04-select-05-pointer.png) / [键盘](details/04-select-05-keyboard.png) |

## 悬停记录

| 对象 | title 属性 | 截图 | DOM tooltip |
| --- | --- | --- | --- |
| /Volumes/D/Mi…BjzURh/tasks | /Volumes/D/MiniCode/output/parity-audit-2026-12-05-full-callchain-5fa09208/page-ui-2026-12-06/settings-general/details/runtime-BjzURh/tasks | [hover-01](details/05-hover-01.png) | [] |
| 默认文件打开位置，当前：MiniCode | MiniCode | [hover-02](details/05-hover-02.png) | [] |
| 应用语言，当前：简体中文 | 简体中文 | [hover-03](details/05-hover-03.png) | [] |
| 关闭窗口前确认，当前：仅关闭快捷键 | 仅关闭快捷键 | [hover-04](details/05-hover-04.png) | [] |
| 自动归档不活跃的聊天，当前：从不 | 从不 | [hover-05](details/05-hover-05.png) | [] |
| 发送快捷键，当前：按 Enter 键 | 按 Enter 键 | [hover-06](details/05-hover-06.png) | [] |
| 排队 | 当前任务结束后再处理新消息 | [hover-07](details/05-hover-07.png) | [] |
| 引导 | 把新消息立即加入当前任务 | [hover-08](details/05-hover-08.png) | [] |

title 属性和普通 hover 已验证；截图/DOM 没有证明 Chromium/系统原生提示框成功绘制。因此不记为 tooltip PASS，也不据此判定 tooltip 缺陷。
