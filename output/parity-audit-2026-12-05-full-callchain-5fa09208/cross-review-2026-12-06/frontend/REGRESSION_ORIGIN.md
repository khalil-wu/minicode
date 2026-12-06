# 前端视觉异常的提交来源复核

日期：2026-12-06（Asia/Shanghai）。范围：只读 Git 父子差异、现有源码调用关系、历史审计依据；本轮仅写本文件，未修改或暂存产品源码、测试及已有审计报告。未在本轮操作实际页面，因此以下严格区分源码因果与实际像素验收。

## 核心结论

当前任务分支的已提交源码与最新本地 `desktop-updates` 完全一致。已确认的异常来自已合入的局部反向修改和样式交互；目前没有证据支持“旧 worktree 将整套界面文件覆盖回来”。确有沿用 26.1120 设置对话框参考并误放百分比约束的证据，但新增的旧式居中对话框 CSS 没有组件使用，不能据此宣称整个旧版设置界面恢复了。

| 位置 | 已核实来源 | 能确认的原因 | 尚需实际页面确认的部分 |
| --- | --- | --- | --- |
| 设置侧栏异常窄 | `3f3e6cda` 新增 `max-width: min(33.333%, 275px)` | 百分比约束作用于已有固定网格列内的子元素，再把侧栏压到列宽约三分之一 | 当前窗口侧栏具体像素与文字截断范围 |
| 原生顶栏与侧栏标题重叠 | `4b3a9d4f` 将顶栏改成 absolute；侧栏已有 inline `padding: 0` | 同次新增的 CSS `padding-top` 被内联 shorthand 覆盖，顶栏脱离文档流后没有为侧栏内容留出高度 | 各页面/窗口状态实际重叠范围 |
| Composer 菜单失去阴影和模糊 | `c8eefb1f` 直接反转其父提交 `3f3e6cda` 的菜单表面改动 | 子提交将 `box-shadow`/`backdrop-filter` 重新写为 `none`，最新集成分支保留此值 | 按现装 26.1201 消费链判定最终应采用的菜单样式 |
| Composer tip 与项目作用域条碰撞 | 旧 `top: -28px` + `12f0a33af` 增高作用域条 + `bab757996` 新增 tip 横幅 | 作用域条向上溢出，而横幅只留 6px 下间距；更高优先级规则使 Composer 上间距仍为 0 | 无中间状态条/队列/Goal 等内容时的实际 DOM 距离与遮挡 |

## Git 基线与集成顺序

- 目录：`/Volumes/D/MiniCode`。
- 当前分支：`codex/wave44-dec1-parity-fixes-20261204`。
- `HEAD`：`f75d7ad5d1694bbdfa096de66e25de69393c473d`。
- `desktop-updates`：`e9a3a17e20682a30805f8dd1acc840585da684e8`。
- `git diff HEAD desktop-updates` 为空，即两个提交的完整文件树相同。协调者另外核对了远端 `desktop-updates` 也是 `e9a3a17e`；本子审查独立核对本地引用及 tree。
- 工作区已有后端和审计文件的并行修改；本轮开始与复核时前端产品路径无未提交修改，暂存区为空。tree 一致仅证明源码基线一致，不证明运行中的 MiniCode 二进制由该 tree 构建。

| 集成提交 | 第一父提交 | 第二父提交 | 与本次视觉源文件的关系 |
| --- | --- | --- | --- |
| `8866be5d`（12-04 04:02） | `c94ee28f` | `c0680e21` | 上一批集成基线；已有固定 settings grid 和 SidebarLeft inline padding 0 |
| `69079106`（12-06 12:49） | `8866be5d` | `914c2f27` | 本批视觉修改已经合入 |
| `e9a3a17e`（12-06 14:24） | `69079106` | `f75d7ad5` | 相对第一父提交有 CI/后端/测试等 12 文件修改；前端只改 3 个测试与 test setup，未改视觉产品源码 |

`69079106^..69079106` 的重点文件增删行：`composer.css` +302/-5，`SettingsCenter.css` +180/-18，`HeaderBar.tsx` +269/-45，`shell.css` +454/-36，`ui-polish.css` +132/-62。单凭行数不能排除所有历史覆盖，但本轮逐段追踪的四处异常都有明确的增量提交来源。

## 设置侧栏：旧参考的百分比被放进不同布局

真实消费者在 `frontend/src.v2/overlays/SettingsCenter.tsx:604`：`main.settings-workspace.settings-center` 通过内联 `--settings-sidebar-width` 设置当前侧栏宽度（含全局 Rail 时扣除 Rail），`aside.settings-workspace-sidebar` 是其直接子元素。

`SettingsCenter.css:32` 已有：

```css
.settings-workspace.settings-center {
  display: grid;
  grid-template-columns: var(--settings-sidebar-width) minmax(0, 1fr);
}
```

`3f3e6cda79333b1077d8d54c1657cabfb2528df1` 的父提交是 `2c6413c5b2593c1bebacd2c68793d69b49d855d0`。该父子 diff 在 `SettingsCenter.css:71` 已有侧栏规则内新增：

```diff
 .settings-workspace-sidebar {
   grid-column: 1;
   grid-row: 1;
   min-width: 0;
+  max-width: min(33.333%, 275px);
```

这里的百分比参照已经确定的第 1 网格列，不是整个设置页面。例如列宽为 275px，侧栏 max-width 约为 91.67px；网格列本身仍占 275px，因此会同时出现狭窄导航和空余列宽。

历史依据见 `output/parity-audit-2026-12-04-6553db59/09-ui-css-tokens-layout-icons.md:278` 的 UI-11：它明确引用 **26.1120.50957-30866** 的 `.settings-dialog-sidebar { width: min(33.333%, var(--spacing-token-sidebar)); }`，侧栏上限 275px。该比例属于原参考对话框的布局关系，不能直接成为现有固定 grid 列子元素的 max-width。

同一提交还在文件末尾新增注释 `Codex v26.1120 centered modal settings dialog surface` 和 `.settings-dialog-backdrop` / `.settings-dialog` 两组规则。全前端 TS/TSX/CSS 搜索仅找到这两组 CSS 定义，没有 JSX 使用这些类。它们还写成 920×680 上限、4px backdrop blur，与历史报告写的 1200×784 上限、3px blur 并不相同。这些新增规则不能用作已复刻真实旧式对话框或已改变当前页面结构的证据。

## 原生顶栏：absolute 改动没有生效的侧栏补偿

`4b3a9d4f42edb869a7606175393595420d16d4a0`（父 `7497b5f0`）在 12-04 18:02 新增：

```css
.mc-desktop-shell[data-native-titlebar="true"] > .mc-header {
  position: absolute;
  inset: 0 0 auto 0;
  z-index: var(--z-header);
}
.mc-desktop-shell[data-native-titlebar="true"] .mc-sidebar-left:not([data-embedded="true"]) {
  padding-top: var(--header-height);
}
```

当前行号分别为 `frontend/src.v2/shell/shell.css:198` 和 `:202`。但是 `frontend/src.v2/shell/SidebarLeft.tsx:107` 的 `<aside style={{ ... padding: 0 ... }}>` 内联简写覆盖普通 CSS 的 `padding-top`。`git blame` 表明 padding 0 来自既有 `e5d7cb6e2`，上一集成基线 `8866be5d` 中就存在。故引入条件是顶栏从正常布局流变成 absolute，同时补偿没有战胜现有内联样式；不是近期把 SidebarLeft 整文件改回旧内容。

同一 `4b3a9d4f` 还把原生 header height 44→46、rail 52→44，去掉 4px 外侧留白、12px 壳圆角和壳阴影。对应历史 `53-codex-desktop-vs-minicode-visual-comparison.md:77` 的 W8VIS-01 使用 26.1120 实拍，提出通顶布局。历史建议本身不要求让侧栏内容被顶栏盖住；缺陷在实际层叠实现。

容易误归因的 `63785ebd` 对 HeaderBar 的真实 diff 只是把导航组门控从 `!settingsOpen` 改为 `!(nativeTitlebar && settingsOpen)`，不改变顶栏布局或侧栏 padding，不能根据“HeaderBar regression”类提交措辞把它视为此次重叠的根源。

## Composer 菜单：紧邻提交将父提交修复反转

`c8eefb1fc9e0808cb54350032cc82ae7e5d65b93`（12-05 11:57）的**直接父提交就是 `3f3e6cda`**（11:13）。在 `frontend/src.v2/styles/ui-polish.css:934` 两个选择器 `.mc-dropdown-menu.composer-add-menu` 和 `.mc-dropdown-menu.composer-menu-list` 中：

```diff
- border: 0;
- border-radius: var(--radius-lg);
- background: var(--menu-background-color, color-mix(in oklab, var(--codex-surface-elevated-secondary) 90%, transparent));
+ border: 1px solid var(--codex-border-default);
+ border-radius: var(--radius-2xl);
+ background: var(--codex-surface-elevated-secondary);
- box-shadow: 0 0 0 .5px var(--codex-border-default), var(--codex-shadow-xl);
- backdrop-filter: var(--menu-backdrop-filter, blur(8px));
+ box-shadow: none;
+ backdrop-filter: none;
```

这证明取消阴影/模糊发生在该增量子提交中，无需假设旧分支覆盖。后续 `0062dc20` 将 Wave 14a 合并回任务主线；其第二父提交是 `e5c9bd46`，`git diff 0062dc20^2 0062dc20 -- ui-polish.css SettingsCenter.css` 为空，说明该次合并直接保留侧分支这两个文件，没有合并解决冲突时再改菜单或设置侧栏。

旧报告 UI-11 不仅要求 90% 背景、blur8 和阴影，还把原先的 `box-shadow:none; backdrop-filter:none` 明确列为缺陷。`c8eefb1f` 的 radius-2xl 与其半径建议相符，但 none 阴影/模糊与其余建议相反。提交 diff 未给出取消的原因，因此**不能认定是“按旧参考要求恢复旧样式”**，只能确认既有修复在直接子提交中被局部撤销。

旧门禁 `150-self-gate-frontend-w14a-c8eefb1f.md:13` 仍将父提交 UI-04..12 全部判为 PASS；后续 `150b-self-gate-frontend-w14a-e5c9bd46.md:7` 明确只做源码与已有 dist 静态检查，本审计会话未运行 vitest/构建。报告未提供这两类菜单在最终子提交上的实际样式测量，不能以“无文本冲突”或旧 PASS 排除此类层叠/反向改动。

## Composer tip：旧定位与新增兄弟节点的空间冲突

`frontend/src.v2/composer/composer.css:52` 项目作用域条原本就采用 `position:absolute; top:-28px`；`top:-28px` 的 blame 是 `219ff8ae2`（11-27）。`12f0a33af`（12-05 06:48）保留 top 值，把高度 28→44，加上 `padding-bottom:16px`、`z-index:-1`，superellipse 分支高度 48/padding-bottom 20。作用域条向上伸出 28px 的事实没有被消除。

`bab757996`（12-05 09:12）创建 `ComposerTipsBanner.tsx` 并将横幅插到 Composer 前方：`!minimal && !isStreaming && emptyConversation` 时挂载（当前 `Composer.tsx:2820`）。当前横幅 `ComposerTipsBanner.tsx:243` 内联 margin 为 `0 auto 6px`，没有为上伸的作用域条留出 28px 空间。

`composer.css:22` 虽然定义 `.composer-container { margin-top:16px }`，`ui-polish.css:643` 的 `#root .chat-pane .composer-container` / `#root .workbench-home-composer .composer-container` 用更高优先级保持 `margin-top:0`。`3f3e6cda` 只去掉该规则的 `!important`，未消除 ID 选择器带来的覆盖，因此不能把“移除了 important”当作空间已恢复。

当横幅与作用域条同时显示，且中间没有占位的状态横幅、队列或 Goal 等内容时，作用域条可能伸进横幅区域。这里已查实相互作用的代码来源，但本轮没有测量当前页面实际矩形；最终定位应由真实页面上的相邻节点与 computed style 验收。

## 参考版本边界与复现命令

- 上述历史视觉报告 09 和 53 明确使用 26.1120.50957-30866。
- 当前全调用链旧批次 `frontend/READ_LOG.md:12` 等还保留当时的 26.1123 “现装”描述，这些是历史快照。
- 本轮实际读取 `/Applications/ChatGPT.app/Contents/Info.plist`：`CFBundleShortVersionString = 26.1201.41126`，`CFBundleVersion = 33981`。后续视觉判断需读该现装版本的真实消费者并与实际页面对照，不能把历史报告的“现装”当作今天的版本。
- 当前安装版本变化不能单独证明某个视觉细节已经改变；本轮没有以版本号替代样式消费者证据。

主要只读复现命令（在项目目录运行）：

```sh
git status --short
git branch --show-current
git rev-parse HEAD desktop-updates
git diff HEAD desktop-updates
git show -s --format='%H %P %cI %s' e9a3a17e 69079106 8866be5d 3f3e6cda c8eefb1f 4b3a9d4f 12f0a33af bab757996 0062dc20
git diff 3f3e6cda^ 3f3e6cda -- frontend/src.v2/overlays/SettingsCenter.css
git diff c8eefb1f^ c8eefb1f -- frontend/src.v2/styles/ui-polish.css
git diff 4b3a9d4f^ 4b3a9d4f -- frontend/src.v2/shell/shell.css
git diff 12f0a33af^ 12f0a33af -- frontend/src.v2/composer/composer.css
git blame -L 104,116 -- frontend/src.v2/shell/SidebarLeft.tsx
git blame -L 52,70 -- frontend/src.v2/composer/composer.css
git diff 0062dc20^2 0062dc20 -- frontend/src.v2/styles/ui-polish.css frontend/src.v2/overlays/SettingsCenter.css
rg -n 'settings-dialog' frontend/src.v2 --glob '*.{css,tsx,ts}'
plutil -extract CFBundleShortVersionString raw /Applications/ChatGPT.app/Contents/Info.plist
plutil -extract CFBundleVersion raw /Applications/ChatGPT.app/Contents/Info.plist
```
