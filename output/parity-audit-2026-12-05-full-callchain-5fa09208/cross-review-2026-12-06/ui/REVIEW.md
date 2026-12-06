# 真实 Electron 页面独立复测

基线 `f75d7ad5d1694bbdfa096de66e25de69393c473d`，产品代码只读。使用当前前端源码经 Vite 加载、真实 Electron 窗口与真实 Python 后端，配置、缓存和数据库全部隔离在本次临时目录；未发送模型回合，未注入 Zustand 状态，未强制点击被遮挡按钮。结束后关闭本次进程并清理本次临时目录。

可复跑脚本：[recheck-layout.mjs](recheck-layout.mjs)，包含当前源文件 SHA、尺寸与实际点击结果的证据：[layout-result.json](layout-result.json)。本次是开发资源加载的真实 UI 验证，不标为生产安装包或全流程验收。

| 关联项 | 独立结果 | 实际证据与边界 |
| --- | --- | --- |
| LIVE261206-UI-01 | 确认点击遮挡 | 1090×744 窗口中 `.mc-sidebar-heading` 与 `.header-bar` 都位于 y=0、高46；模式按钮中心 `elementFromPoint` 命中“收起左侧栏”。正常 Playwright click 持续被该按钮拦截并超时，未使用 force 点击。见 [首页](01-home.png)。 |
| LIVE261206-UI-03 | 确认布局回归 | 1090×744 与1440×900两种视口中 Grid 第一列都是231px，但侧栏自身宽76.9921875px，搜索输入宽12.9921875px。`SettingsCenter.css:75` 的 `max-width:min(33.333%,275px)` 对231px轨道再次取三分之一。`git show 3f3e6cda` 证实该行由该提交新增。见 [1090窗口](03-settings-1090.png)、[1440窗口](04-settings-1440.png)。 |
| LIVE261206-UI-02/05及其余UI项 | 本轮不作独立验收结论 | 本次记录了首页与附件菜单截图，但没有完成全部横幅状态、准确菜单容器与每一处参考消费者对照，不以截图存在替代全量结论。 |

源码实际阅读范围：`SettingsCenter.css:1–100`；`HeaderBar.tsx:250–310`；`shell.css:330–352`；`ui-polish.css:180–220`；`desktop/main.js:195–225`；`backend-sidecar.js:100–180`；`dev-backend.ts:1–36`全文；`postcss.config.js`全文与`tailwind.config.js:1–35`。捕获脚本参考读取另一审计的`capture-minicode-live.mjs:1–210,210–300,310–345,340–490,495–550`，并非整文件已读。

参考图来自另一审计者的[Codex常规设置原图](../../../parity-audit-2026-12-06-live-full-914c2f27/screenshots/codex-live/06-codex-settings-general.png)，根已实际查看。其 [原始报告](../../../parity-audit-2026-12-06-live-full-914c2f27/screenshots/codex-live/codex-live-report.json) 记录初始参考视口847×600、DPR2；对应原图1694×1200。本次MiniCode视口1090×744/1440×900。可比较侧栏是否完整及交互，但不能将宽度归一化拼图称为相同视口下的1:1像素验收。现有编辑器截图是VS Code，不能据此认定Cursor外观已对齐。

探针修正记录：首次启动前因哈希列表写错`shell.css`目录而退出；第二次从项目根启动Vite导致Tailwind内容扫描警告，顶栏位置不可信。已改为从frontend目录加载，与生产构建相同地解析PostCSS/Tailwind配置后完整复跑；当前JSON/截图仅保留此轮有效结果，无页面错误或CSS配置警告。首次错误遗留的本任务临时目录已删除。这两次是探针问题，不计产品问题。
