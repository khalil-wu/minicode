# 参考截图的缩放与配置来源复核

本记录仅纠正截图证据口径，不新增产品缺陷，也不修改原图。主审实际查看了旧 Codex General 原图和本批 MiniCode 首屏原图。两张均为 1694×1200，但这个条件不足以认定它们采用相同 UI 缩放。

读取现装 `/Applications/ChatGPT.app` 的 app.asar/webview.asar，确认如下真实消费路径（完整 SHA、UTF-16 范围与可重跑的只读提取脚本见 [evidence.json](evidence.json) 和 [inspect-reference.cjs](inspect-reference.cjs)）：

1. webview `710843.f4148803f3.js` 的主题 Q 读取 XKwH 模块；后者保存 `electron:window-zoom`。Q 的 layout effect 在 zoom≠1 时将值写到 documentElement 的 `--codex-window-zoom`，等于1时移除该变量。
2. webview `938697.dc954367ad.js` 的应用 shell 将宽高除以该变量，并设置 `zoom: var(--codex-window-zoom)`。所以 html/body 自身 computed zoom=1、Electron native zoom=1，仍不足以排除 shell 祖先的 CSS zoom。
3. main bundle 在 `did-finish-load` 将 native zoom level 设为0；这和上面的 CSS 缩放是独立机制。不能据 native zoom 或 DPR 推断 CSS 缩放。
4. 历史 `codex-live-report.json` 的 home 数据：header 36.8/46、导航轨道41.6/52、composer最小高度32/40，三个比例均为0.8。源码与度量支持首页使用0.8 CSS缩放的解释；General截图当时的变量、祖先样式及zoom没有直接记录。General metadata中的h1=null、rowDividers=[]也不能作为这些元素不存在的证据，原采集脚本的定位过滤条件排除了其位置。

另一个证据限制：旧 `capture-codex-live.mjs` 仅传 `--user-data-dir=/tmp/...`，同时继承整个 `process.env`。现装 early-bootstrap-719 的 `app.setPath("userData", ...)` 从 `CODEX_ELECTRON_USER_DATA_PATH` 或 appData默认目录决定最终路径，没有在该选择函数中使用该CLI参数。旧脚本没有保存该环境变量或最终app.getPath结果，因此原作者“隔离browser profile”的声明没有得到证明。本轮没有重跑该脚本、没有启动Codex，也没有读取或修改真实用户偏好来反推历史值。

结论边界：保留原图作为真实外观与可见文案参考；不缩放图片制造等价，不把字体像素、间距、换行差异直接升级为已确认缺陷。MiniCode侧栏77px/搜索框13px的本端布局异常具有独立的源码及实际DOM证据，不依赖参考缩放相同。后续需要重新采集参考时，应先证明实际数据目录隔离，并记录内容视口、DPR、native zoom、CSS变量、shell及控件祖先currentCSSZoom、字体、locale、theme和当时设置状态。

本批记录的安装版源码只是上述片段，状态为partial；没有将四个bundle记为全文阅读。一次初始提取将shell文件hash后缀写错，读取失败后已按ASAR实际列表纠正；最终脚本成功提取四个片段。该失败没有产生页面或运行行为证据。
