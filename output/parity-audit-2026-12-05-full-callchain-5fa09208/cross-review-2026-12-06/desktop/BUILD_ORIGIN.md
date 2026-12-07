# 当前源码、前端 bundle 与审计截图的来源核对

只读检查，不切分支、不构建、不启动任何应用、不改产品。核对时间：2026-12-06（Asia/Shanghai）。

**当前证据不支持“任务分支混入旧版本，因而落后于 desktop-updates”。两分支提交快照的整个 Git tree 完全相同。已发现的菜单阴影和 Composer 负偏移样式同时存在于当前源码与本地 dist，不能归因于误开旧安装包。**

## Git 源码快照

| 项目 | 实际值 |
| --- | --- |
| 工作目录 | `/Volumes/D/MiniCode` |
| 当前分支 | `codex/wave44-dec1-parity-fixes-20261204` |
| HEAD | `f75d7ad5d1694bbdfa096de66e25de69393c473d` |
| `desktop-updates` | `e9a3a17e20682a30805f8dd1acc840585da684e8` |
| 两者 tree | **`2816cbd2146a9b3e35edb7b517b5472d5ccfc957`** |
| `git diff --stat desktop-updates HEAD` | 空 |
| `git rev-list --left-right --count HEAD...desktop-updates` | `0 2`：集成分支多两个历史提交，文件快照相同 |

`desktop-updates` 最新提交时间为 2026-12-06 14:24:20 +0800，提交标题为 `Merge branch 'codex/wave44-dec1-parity-fixes-20261204' into desktop-updates`。上述结论仅针对当前已提交快照；工作树另有他人的后端 WIP 和审计 WIP，未覆盖它们，也未把它们算作旧版本。

## 实际 renderer 加载链

- `desktop/main.js:338–340`：开发运行的 `getAppRoot()` 是项目根；打包运行是 `process.resourcesPath`。
- `desktop/window-manager.js:288–316`：优先使用明确配置的 frontendDevUrl；否则 `MINICODE_FRONTEND_DIST_FILE` 或 `<appRoot>/frontend/dist/index.html`。若缺失直接报错；打包模式可用 `app://-/index.html`，它仍指向同一个 dist 文件。
- `desktop/main.js:3091–3093`：`app://` handler 的 distDir 来源是该 `getFrontendDistFile()` 的父目录，不另选旧目录。
- `desktop/package.json:250–253`：正式打包复制 `frontend/.tmp/desktop-release` 至应用 resources 的 `frontend/dist`。本次检查 `frontend/.tmp/desktop-release` 和 `desktop/release` 均不存在；不能把开发 `frontend/dist` 等同已打包应用。

另一个审计者的 `capture-minicode-live.mjs:162–175`、`capture-minicode-code-mode.mjs:83–94` 和 exhaustive 脚本均使用项目 `desktop/node_modules` 里的 Electron，参数为项目的 `desktop/main.js`，显式设 `MINICODE_FRONTEND_URL: ""`。因此其声明的启动方式是本项目源码主进程 + dist renderer，**不是从 `/Applications/MiniCode.app` 启动旧安装包**。脚本继承了其他环境变量，而现有 report 没保存启动时 `MINICODE_FRONTEND_DIST_FILE` 或已加载资产 SHA，所以历史每张截图究竟加载哪次 dist 仍不能仅靠脚本完全追溯。

## 当前 dist 与两处可见差异

`frontend/dist/index.html`、主 JS 和主 CSS 的修改时间均为 **2026-12-06 12:35:03 +0800**。它们为未跟踪构建产物，未找到 build-commit/manifest 元数据，因此修改时间不是精确 commit 证明。

| 产物 | SHA-256 |
| --- | --- |
| `frontend/dist/index.html` | `58d4fe1f39d7b870c06fe82ebf6ae72fc0194161ae75ba5a5526aa196a170b14` |
| `frontend/dist/assets/main-DrgfCe7s.js` | `f94aff8d37aa9ffaf59063cf03714da9c381a616fc135fa4866e37b3bdec67ba` |
| `frontend/dist/assets/main-CHNEothn.css` | `426d903e9af358bd19b86ff96377e99fe61777c23d292bbd8b0fb9d83f8bf2d2` |
| `frontend/dist/assets/composer-vk0-3bKi.css` | `ca935823818e027a5faca543f7e7f5c5df970dec2953e986664176680a9a65c2` |

当前源码 `frontend/src.v2/styles/ui-polish.css:934–942` 对 `.composer-add-menu/.composer-menu-list` 设 `box-shadow: none; backdrop-filter: none;`；当前 main CSS 内存在相同选择器和声明。当前 `composer/composer.css:52–55` 对 `.composer-project-scope` 设 `top: -28px`；当前 composer CSS 同样含 `position:absolute; top:-28px`。这两处来源明确是现行源码规则，不能解释成“只有旧 dist 才有”。它们是否与当前实机具体状态造成碰撞仍须 DOM/截图核验。

最近生产前端修改提交 `1defa843` 在 12:29:38，早于 dist 的 12:35。其后至当前 HEAD 的 frontend 变更仅为测试/测试环境文件（`f75d7ad5`）；排除 `*.test.*`、`*.spec.*` 后 `git diff --name-only 1defa843 HEAD -- frontend/src.v2` 无输出。故当前未发现“最新生产前端提交晚于这次 dist”的证据，但未执行确定性重建比对，不能宣称整个 bundle 字节已与源码逐一匹配。

## 当前进程与安装包范围

- 当前 `ps` 未发现 MiniCode、项目 Vite 或 `/Electron.app/Contents/MacOS/Electron` 运行进程。没有可附着的当前 MiniCode 窗口来读取其真实 URL/资产哈希。
- `/Applications/MiniCode.app`、`/Applications/MiniCode Dev.app` 不存在；`/Applications` 与 `~/Applications` 没有名称包含 MiniCode 的应用。项目 `desktop/release` 不存在。该检查不宣称全磁盘任意位置不存在改名安装包。
- `output/build-open-2026-12-04-latest/launch.json` 确实是旧启动记录：HEAD `25f3a1b1...`、PID `58773`；但 `ps -p 58773` 已无进程，且当前 dist 修改时间更新到12月6日。不能拿这份旧日志作为当前仍运行旧版本的证据。

需要在后续实机比对时把启动时 HEAD、工作树摘要、绝对 dist 路径、加载 URL 和 bundle SHA 一并记录，才能将具体截图绑定到准确版本。这是证据补全，不需要重置或合并覆盖任何源码。
