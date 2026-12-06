# 常规设置：当前未提交源码的真实复测

2026-12-06 16:08:32–16:09:01（Asia/Shanghai），HEAD `4421928f`，分支 `codex/wave44-dec1-parity-fixes-20261204`。产品源码只读；本批只写本审计目录。

**原侧栏压缩回归在当前未提交 CSS 中已不复现：真实宽度从历史的 76.992px 恢复为 231px，搜索输入从 12.992px 恢复为 167px。该结果只对应下列源码快照，不能把历史截图说成当前界面，也不等于常规页已经 1:1 对齐。**

[当前首屏原图](01-minicode-general-firstscreen.png)与[历史原图](../01-minicode-general-firstscreen.png)保持各自原始 PNG，不覆盖、不缩放。[完整测量](general-result.json.gz)、[校验摘要](validation.json)、[逐行清单](INVENTORY.md)、[实际采集脚本](capture-general.mjs)均可复核。

## 当前结果

| 元素 | 历史实测 | 当前实测 |
| --- | --- | --- |
| Grid 第一列 | 231px | 231px |
| 侧栏 aside | 76.992px | 231px |
| 搜索外框 | 60.992px | 215px |
| 搜索输入 | 12.992px | 167px |
| 首屏应用组导航按钮可见面积 | 约 36.7% | 100% |

当前 `SettingsCenter.css:78–90` 为 `width:100%; max-width:275px`，历史 `max-width:min(33.333%,275px)` 已被其他任务修改。此变动解释了同一 231px grid 列内的宽度恢复。首屏应用组八项标签包括“迷你界面和智能伙伴”均完整显示，右侧主区仍从 x=275 开始。

重新滚动到页底，34 个设置标题全部至少在一张原图中完整可见。5 个下拉菜单均实际经过鼠标打开、Escape、ArrowDown 打开并移动、Escape、Tab/Shift+Tab；0 个操作失败，选择值与独立偏好 JSON 前后不变。8 次 hover 只证明鼠标输入与 title 属性，不证明原生 tooltip 绘制。28 张 MiniCode PNG 的 SHA、1694×1200 尺寸、847×600 CSS 视口、DPR 2、native zoom 1 校验通过，页面异常为 0。

本次额外记录每个节点与所有祖先的 computed `zoom`、`currentCSSZoom`、transform，并从 Electron 直接读取 `app.getPath('userData')`，确认指向本目录临时 profile。`app.getVersion()` 返回 43.8.6，系开发启动的 Electron runtime 版本，**不是 MiniCode 产品版本**。

## 版本与证据边界

| 关键源码 | 采集起止一致的 SHA-256 |
| --- | --- |
| SettingsCenter.css | `cf4de8572b05da6d429a68a44b29d1001cf46a714b0bb556922fee7789a238d4` |
| SettingsCenter.tsx | `22382a4506e4cc0fe8274ea4dcdd2f8d707b068fa40ef3c5f2c980c75672846f` |
| GeneralTab.tsx | `aba71994b32000dfa620670f80c318d48e2b8d4f0d7a411d52bb62a33bddace1` |
| GeneralTab.css | `479742f1d0253ad620da840f2ad1b095e450b40f8f2632ad8ec73de7ac89d3e2` |

沿用旧脚本的 4334 个 Git 跟踪文件快照；采集期间其他任务修改了 `ConfigTab.test.tsx` 与 `SourcePetsTab.size.chain.test.tsx`，没有跟踪产品文件变化。新 `composerDraftOptionsState.ts` 为未跟踪文件，旧脚本未在采集前纳入快照；本批仅补采结束后的 SHA 并在 `validation.json` 明示。**不声称全量构建输入起止完全一致，也不把两项测试变化忽略成空列表。**

旧 Codex General 原图和本次图已实际查看。参考仍为真实已保存状态的旧图：其 General 当时 shell CSS zoom/用户 profile 隔离没有直接记录，不能从首页 0.8 比例替它补填。现装 `/Applications/ChatGPT.app` 只读版本核对仍为 26.1201.41126 / 33981；本批没有启动参考应用、操作现有用户窗口或读取真实用户偏好。原图哈希与来源复核参见 [旧报告](../REPORT.md)及[参考来源复核](../../reference-provenance/REVIEW.md)。

仍待验证：同缩放参考截图、参考下半页/菜单相同状态、设置写入/重启、完整访问提示及开关、外部路径/更新/热键/系统动作等。此次只收窄了当前侧栏回归状态，没有关闭 General 全部验收项。

## 清理

app PID 57935 已退出；后端端口 61133 无监听；临时 profile 已删除；无带该 fixture 路径的残留进程。仅清理本次创建的进程与文件，保留他人 WIP。
