# Browser UnknownVizError / 首次遮挡专项收尾报告

- 工作树：`/Users/wujiawei/.codex/worktrees/minicode-browser-1214/MiniCode`
- 分支：`codex/continue-browser-20261214`
- 基线：`0c1bb3559733e8e87eff70d7ac9e62c44dc480b2`
- 安装版：ChatGPT Desktop `26.1209.41427`（40556）
- 结论：**本轮没有可靠证据证明可见生产窗口存在 UnknownVizError 缺陷，因此未改生产遮挡实现；保留并提交专项测试与失败对照。**

## 已核对的生产调用链

1. `frontend/src.v2/panels/BrowserPanel.tsx:1178-1216` 在 HTML overlay 遮挡原生页面时创建 occlusion token，并调用
   `embeddedBrowserCapture({ id, conversationId, expectedUrl, purpose: "occlusion" })`。
2. `frontend/src.v2/desktop/runtime.ts:2350` → `desktop/preload.js:931` →
   `desktop/ipc-handlers.js:1863` → `desktop/embedded-browser-manager.js:5496`。
3. Manager 的 `capture()` 校验 URL、navigationVersion 和 documentVersion；遮挡用途进入
   `captureOcclusionPage()`（`desktop/embedded-browser-manager.js:3771-3822`）。该路径：
   - 只调用 `contents.capturePage()`，**无参数**；
   - 临时关闭 background throttling；
   - 使用 250ms 上限；
   - `setBounds` 要隐藏页面时先记录 deferred hide（`5014-5023`）；
   - settle 时恢复 throttling，并应用 deferred hide（`3745-3768`）。
4. `BrowserPanel.tsx:1216-1245` 对遮挡抓图失败采取 fail-closed：移除旧 snapshot、不弹原始 IPC/批注错误；成功后挂载
   `.mc-browser-occluded-snapshot`（`3155-3164`）并在图片 load 后重新同步 bounds。
5. 该链路没有按 UnknownVizError 增加重试，也没有把缩略图 `stayHidden`/`outputSize` 参数用于遮挡抓图；本轮未添加这些行为。

## 安装版只读调用链证据

`output/continue-parity-1214/browser/installed-source.json` 由只读解析 `/Applications/ChatGPT.app/Contents/Resources` 生成并复核：

- `app.asar` SHA-256：`5263f5ab0f2f08a8648e47b3b80adeada62d7718b75d894d4cca9b9044e5e86e`
- `webview.asar` SHA-256：`a2f3c118a012a47870f97351c6d2375cdceff0c477a45e439a3bca4814cb11e1`
- 主进程 bundle：`.vite/build/early-bootstrap-916-d7f9461fabeceed4.js`
  SHA-256 `4b5e948e7dd271d5968d96144a04c33656d188c99b59a53f1ef81a34304632fd`
- 原版可见 close 命令/右栏转发/host 注册与 `captureTabThumbnail` 标记均已记录在 JSON 的 UTF-8 byte offsets 中。
- 原版 `captureTabThumbnail` 使用独立缩略图选项 `{ stayHidden: true, outputSize: { width: 608, height: 320 }, fit: "cover-top" }`，而扫描未发现 `purpose:"occlusion"` 或 `UnknownVizError`。这只能证明缩略图是独立用途，不能推断关闭确认遮挡场景应复用它。

## 实测结果（独立后台 Electron，未抢用户桌面）

所有实测都使用隔离 HOME/状态目录、本地页面、不可聚焦且透明度为 0 的 Electron 窗口；报告中保留失败对照。

| 证据 | 条件 | 首次遮挡抓图 | 关键观察 |
|---|---|---|---|
| `run-41`、`run-44`、`run-52` | hidden + 未首绘 | `UnknownVizError` | DOM `visibility=hidden`，`performance` 无 first-paint；取消后再次打开成功 |
| `run-39` | hidden + 未首绘 + 额外等待约 3 秒 | `UnknownVizError` | 延时未改变结果，不能用盲目等待解释或修复 |
| `run-42`、`run-43`、`run-53` | `showInactive` 后首绘 | 成功 | 首次 PNG 哈希 `7c0f93f22720d4151cbdc0d8bc0d884eaa012e50abb70ed91ffa21f79df2a169` |
| `run-45` | hidden，但先执行页面首绘 | 成功 | hidden 不再单独导致失败；首次抓图与第二次同哈希 |
| `run-47`、`run-50` | 直接 IPC，hidden + 未首绘 | `UnknownVizError` | 无菜单、无额外 bounds；复现 manager 生产 capture 路径 |
| `run-48`、`run-49` | 直接 IPC，后台呈现且已首绘 | 成功 | 398×652，PNG 哈希与成功组一致 |
| `run-51` | 直接 IPC，hidden 但先首绘 | 成功 | 398×652，PNG 哈希与成功组一致 |
| `run-32` | 失败的宿主截图对照 | 保留失败 | 网页抓图成功但宿主全白且关闭流程超时，不能作为生产成功证据 |

代表日志与 JSON：`run-39.log/json`、`run-41.log/json`、`run-42.log/json`、`run-45.log/json`、`run-47.log/json`、`run-48.log/json`、`run-50.log/json`、`run-51.log/json`、`run-52.log/json`、`run-53.log/json`。
代表截图：`screens/run-41/02-request.png`、`screens/run-41/04-retry.png`、`screens/run-42/02-request.png`、`screens/run-42/04-retry.png`、`screens/run-48/ipc-first.png`、`screens/run-51/ipc-first.png`。

**判断：** 首次失败与页面在 hidden、未首绘、不可见 compositor surface 的组合高度相关；同一 manager/IPC 在后台呈现或已首绘页面上成功。当前证据不能把隐藏 fixture 的失败提升为可见生产窗口缺陷，也不能支持增加重试、等待轮询或错误缩略图参数。

## 本次提交的改动

仅提交两项专用测试，未修改 `desktop/embedded-browser-manager.js`、`frontend/src.v2/panels/BrowserPanel.tsx` 或 Sidebar/shared logic：

- `desktop/embedded-browser-manager.test.js`
  - 断言 occlusion `capturePage` 仍为无参数调用；
  - 断言 UnknownVizError 时 deferred hide、background throttling 和 bounds 最终恢复正确。
- `frontend/src.v2/panels/BrowserPanel.test.tsx`
  - 断言首次 UnknownVizError 不产生 toast/原始 IPC 错误；
  - 关闭遮挡后页面恢复，再次打开会重新 capture，且不触发导航。

## 验证

- `node --test desktop/embedded-browser-manager.test.js`：**41 passed / 0 failed**，见 `desktop-03.log`。
- `sh output/continue-parity-1214/browser/tests.sh panel`：**130 passed / 0 failed**，见 `panel-03.log`。
- `git diff --check`：通过。
- 所有 native 实测源码哈希均与当前生产文件一致；未改生产 manager/panel。

## 未完成项

- 没有在用户前台桌面执行系统级 Cmd/Ctrl+W；为遵守隔离要求，本轮只使用不可聚焦后台 Electron 和直接 IPC/真实菜单路径。
- 尚无足够证据判断其他 OS、不同 DPR/缩放、真实非透明前台窗口的 compositor 行为。
- 因未证明生产缺陷，未添加重试或生产修补；保留上述失败对照供后续获得真实生产窗口证据后继续。
