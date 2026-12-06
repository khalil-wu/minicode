# desktop-updates 与当前任务分支来源核对

结论：**当前任务分支的已提交源码与本地最新 `desktop-updates` 完全相同。此次观察不支持“因为审计停在旧源码、或者最近合并丢掉集成分支独有修改，所以页面变旧”的解释。** 具体界面差异仍须继续追源文件变更和实际加载的构建产物；树相同不证明 UI 没有回归。

本检查只读 Git refs/log/diff/reflog，没有 fetch、切分支、改文件（本审计文件除外）、暂存、提交或网络操作。远端分支的实时状态由主审另外执行 ls-remote 核对；下表 `origin/*` 是本机缓存 ref，不能冒称已联网验证。

## 当前引用与源码树

| 引用 | commit | tree |
| --- | --- | --- |
| 当前 HEAD / `codex/wave44-dec1-parity-fixes-20261204` | `f75d7ad5d1694bbdfa096de66e25de69393c473d` | `2816cbd2146a9b3e35edb7b517b5472d5ccfc957` |
| 本地 `desktop-updates` | `e9a3a17e20682a30805f8dd1acc840585da684e8` | `2816cbd2146a9b3e35edb7b517b5472d5ccfc957` |
| 本地缓存 `origin/desktop-updates` | `e9a3a17e20682a30805f8dd1acc840585da684e8` | `2816cbd2146a9b3e35edb7b517b5472d5ccfc957` |

- `git merge-base desktop-updates HEAD` 为 `f75d7ad5…`，即当前 HEAD 是集成分支祖先。
- `git rev-list --left-right --count desktop-updates...HEAD` 为 `2 0`。集成分支多2条合并记录，任务分支没有未合入的已提交提交。
- `git diff --name-status HEAD desktop-updates` 为空；差异不只产品文件为空，整个已提交 tree 都相同。
- `origin/HEAD` 在本地未设置/不能解析。这不代表远端没有默认分支，仅是该符号引用未保存。
- 以上只覆盖 committed tree；工作树仍有其他任务的 `public_projection.py`、`event_outbox.py` 及审计 WIP，本检查没有覆盖或回退它们。

## 最近集成来源与是否丢独有改动

| 集成提交 | 第一父（原集成分支） | 第二父（合入端） | 两父 merge-base | 核对结果 |
| --- | --- | --- | --- | --- |
| `e9a3a17e`，2026-12-06 14:24:20 +08:00 | `69079106` | `f75d7ad5`，wave44 | `914c2f27` | 第一父 tree 等于 merge-base；merge tree 等于第二父。没有第一父独有文件变化被舍弃。 |
| `69079106`，2026-12-06 12:49:58 +08:00 | `8866be5d` | `914c2f27`，wave44 | `8866be5d` | 第一父就是 merge-base；第二父已包含该集成基线，并新增303个可达提交。merge tree 等于第二父。 |
| `8866be5d`，2026-12-04 04:02:17 +08:00 | `c94ee28f` | `c0680e21`，wave43 | `c94ee28f` | 同样第一父已是合入端祖先；合入端新增28个可达提交，merge tree 等于第二父。 |

命令核验均比较实际 Git 对象，未凭提交标题判断内容：各行执行 `merge-base`、两父 `rev-list --left-right --count`、`git diff merge-base first-parent` 与 `git diff second-parent merge`。所列三个 merge 的两份 tree diff 均为空。

这能排除上述 merge **合并冲突解法**丢弃第一父独有修改的路径；不能排除合入分支内部的某个普通提交改坏/撤销过既有界面行为。后者必须逐文件追 `log -p` / blame，不能用“旧分支”笼统归因。

## UI 改动来自哪一批

- 12:49 的 `69079106` 从 `codex/wave44-dec1-parity-fixes-20261204` 合入截至 `914c2f27` 的开发记录。其最近相关提交包括 `9c4ab4af`（composer）、`30da8d7f`（PR review）、`809dfd70`（i18n）、`74ba8531`（settings/standalone/shortcuts/voice）、`e5430271`（overlays/panels/shell tests）。这是该分支对原集成基线的新增变更，不能只因分支名带 `20261204` 就称为更老源码。
- 14:24 的 `e9a3a17e` 只再合入 `f75d7ad5`。`git diff 69079106 e9a3a17e -- frontend desktop` 涉及5个测试/测试基础设施文件：`desktop/mcp-app-sandbox.test.js`、`BrowserRequestInput.chain.test.ts`、`BrowserPanel.test.tsx`、`SidebarRight.test.tsx`、`frontend/test/setup-browser.ts`；这次最新 merge 没有更改 frontend/desktop 生产 UI 文件。
- 当前分支和 `desktop-updates` 相同 tree，切换到该集成分支本身不会改变已提交 UI 源码。若用户实际看到的页面不同，需要核正在运行的 app 路径、renderer URL、dist/build 哈希和主题/状态，不能靠分支切换推断页面已换新。

全量行为审计仍未结束；本文件仅证明此次分支拓扑与源码树关系，不声称全部303个新增提交已逐一验收。
