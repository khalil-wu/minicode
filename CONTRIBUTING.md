# 参与 MiniCode 开发

MiniCode 以 Codex 桌面端的真实行为为验收依据。先看 [项目协作约定](AGENTS.md)，按其中的磁盘隔离、运行和清理要求准备环境。安装和启动命令见 [README](README.md)。

## 找到正确的工作树

本地集成分支是 `desktop-updates`。远端默认分支、当前目录和集成分支可能分别指向不同提交。开始前先确认所在目录、分支和暂存区。

```sh
git status --short --branch
git worktree list
git log -1 --oneline desktop-updates
git rev-list --left-right --count HEAD...desktop-updates
```

最后一行的左列是当前分支独有的提交数，右列是集成分支独有的提交数。两列都为零时，两端指向同一提交。工作区是否还有修改要另看 `git status`。

从最新本地 `desktop-updates` 创建 `codex/<任务名>` 分支。使用隔离工作树时，把它建在 `/Volumes/D/MiniCode-worktrees/` 下。一次提交只解决一个可以独立验证的问题。集成前再次核对分支头，避免覆盖并行开发的成果。

## 新文件放在哪里

前端源码统一放在 [frontend/src/](frontend/src/)。按功能组织目录。例如，[文件查看器](frontend/src/panels/file-viewer/) 的组件、样式和测试放在一起，编辑器和查看器共用的 [CSV、TSV 解析器](frontend/src/lib/delimited-table.ts) 放在 `lib/`。工具模块使用小写连字符，例如 `chat/send-chat-message.ts`。React Hook 以导出的 `use` 函数命名，例如 `useDiffPalette.ts`。React 组件与配套样式、测试共用文件名，例如 `BrowserPanel.tsx`、`BrowserPanel.css` 和 `BrowserPanel.test.tsx`。测试场景用小写连字符标明，例如 `modal-routing-and-layering.spec.ts`。

前端源码、前端测试和桌面测试的目录用小写字母和连字符，如 `file-viewer/`。Python 测试和项目脚本的目录用小写字母和下划线，如 `app_server/`。样本、资源和第三方代码保留原有内部目录名。

后端 WebSocket 命令按功能放在 [backend/ws/handlers/](backend/ws/handlers/)，例如检查点用 `checkpoint.py`，用户消息队列用 `user_message_queue.py`。每个模块用 `HANDLERS` 声明命令。新增模块时，在 [`__init__.py`](backend/ws/handlers/__init__.py) 注册，并运行[命令注册测试](backend/tests/ws/test_command_handler_registration.py)。

新增测试时，先在对应套件里找同一功能的用例。回归测试也按被测功能归档。涉及多个模块时，按主要验证的行为选择目录，例如中断后恢复对话记录的测试放在 `backend/tests/app_server/`。测试数据放在 `fixtures/`，共用的辅助代码放在 `support/`。只供单个测试使用的辅助函数可以留在该测试文件里。

测试文件名写明被测对象和行为，例如 `test_browser_target_lookup.py`。跨套件的同名测试用场景区分，开发批次和日期留在 Git 历史中。协议版本、处理阶段和固定样本版本有实际含义时保留。

| 内容 | 目录与约定 |
| --- | --- |
| Python 集成、打包和跨模块测试 | [tests/](tests/) 下按功能放置 `test_*.py`。需单独运行的验收脚本放在 `tests/acceptance/`。 |
| 后端模块测试 | 在 [backend/tests/](backend/tests/) 选择对应功能目录，例如 `tools/`、`ws/`。套件级 pytest 配置留在各自的 `conftest.py`。 |
| 前端测试 | 组件测试与 `frontend/src/` 中的源码同目录。独立单测放在 [frontend/tests/unit/](frontend/tests/unit/)，Playwright 用例放在 [frontend/tests/e2e/](frontend/tests/e2e/)，专用夹具放在该目录下的 [fixtures/](frontend/tests/e2e/fixtures/)。 |
| 桌面端测试 | [desktop/tests/](desktop/tests/) 按浏览器、窗口、工作区等功能分组。测试进程使用的样本程序放在 [fixtures/](desktop/tests/fixtures/)，共用的 JavaScript 辅助代码放在 [support/](desktop/tests/support/)。端到端用例放在 `e2e/`，安装包冒烟测试放在 `packaged/`。更新 `desktop/package.json` 中对应的测试命令。 |

在 `desktop/` 运行 `npm run test:unit` 和 `npm run test:e2e`。深链接冷启动使用 `npm run test:e2e:deep-link`。可视化生命周期测试使用 `npm run test:e2e:visualization`，需要在 D 盘设置独占的短临时路径。`npm run test:webview` 使用 `vendor/vscode/out/` 中的原版 Webview 资源。新增桌面测试时，把文件列入对应命令，仓库快速检查会报告缺失的路径和未登记的测试。

[项目脚本](scripts/) 按用途分为 `checks/`（检查）、`platform/`（平台准备与验证）、`audit/`（审计与录制）、`evals/`（评测）和 `catalogs/`（插件与技能目录更新）。仓库检查、版本同步、Git 备份和缓存清理的入口保留在 `scripts/` 根目录。该目录及子目录下的 Python 文件统一用小写字母和下划线命名，例如 `check_repository.py` 和 `checks/check_ci_test_paths.py`。

安装、构建和发布说明放在 [docs/platform/](docs/platform/)，功能说明放在 [docs/features/](docs/features/)，文档配图放在 [docs/assets/](docs/assets/)。移动文件时一并更新导入、命令、工作流和文档链接。

## 从入口追到实际结果

| 改动范围 | 源码入口 | 复验重点 |
| --- | --- | --- |
| 对话、侧栏、设置、预览 | `frontend/src/` | 实际操作、可见状态、快捷键和同条件截图 |
| 窗口、菜单、系统集成 | `desktop/` | 事件处理、IPC、窗口归属与重启恢复 |
| 会话、工具、权限 | `backend/` | 请求、消费者、执行、事件回传和持久化 |
| Code 模式 | `vendor/vscode`、`desktop/vscode-workbench-source.json` | 对应工作台版本、文件读写、撤销和恢复 |

每次对照前重新核实 Codex 正式通道的版本和构建号，在本次验证记录中写明实际使用的版本。界面对照固定窗口尺寸、缩放、主题、语言与交互状态，记录原版入口、MiniCode 调用链和像素差异。按改动范围覆盖正常、空状态、取消、失败、重试、并发和重启场景。证据不全的项目标为未完成。

截图、差异图和必要日志留在本地 `output/`。提交说明只引用可复验的步骤和脱敏结果，保留上游来源、许可声明及版本固定信息。

## 提交与集成

只暂存本批文件或代码块。检查暂存内容后，使用项目的 Python 环境执行仓库检查。

```sh
git diff --cached --stat
git diff --cached --check
git diff --cached
python scripts/check_repository.py
```

快速检查会报告带版本后缀的前端源码目录、未按约定命名的目录或文件、位置不对的桌面测试样本，以及 Python 测试重名。桌面端和 Playwright 场景名使用小写连字符，例如 `site-permissions.test.js` 和 `browser-history.spec.ts`。

检查脚本从 Git 索引读取文件与子模块声明，结合工作树的 `.gitignore` 查找误跟踪的路径。它还会比对 VS Code 子模块和桌面构建清单中的仓库地址、提交号。检查不下载工作台，不修改暂存区。修改忽略规则时，核对已暂存内容和当前文件是否一致。

通过相关测试后，在任务分支提交。在 `git worktree list` 标明的集成工作树中核对变更范围并合入 `desktop-updates`，随后在合入后的同一份代码上重新构建、验证。记录提交号、已验证的结果和未覆盖的范围。只有明确要求时才推送或创建 PR。

## 持续集成与 Windows 发布

在 GitHub Actions 手动运行 **MiniCode quick checks**，可以先检查仓库内容、版本、测试路径、协议、工具注册与后端模块边界。它只读仓库，无需安装项目依赖。完整 CI 会先调用同一组检查，通过后再启动跨平台构建和测试。同一分支或 PR 有新提交时，旧的普通 CI 会取消，发布验证独立运行。

Windows 上的 Python 用例列在 `.github/windows-harness.txt`，每行一个文件。移动测试时，同步更新这份清单或 `desktop/package.json` 中的测试命令。可在本地复验。

```sh
python scripts/checks/check_ci_test_paths.py
python -m pytest "@.github/windows-harness.txt" --collect-only -q
```

**MiniCode Windows unsigned test build** 只生成测试安装包。正式发布工作流要求版本标签严格等于 `v` 加 `desktop/package.json` 的版本号。推送该标签会自动启动发布流程。手动运行还需选择对应标签并勾选 `publish`。只有完整验证、打包、安装包冒烟测试和校验都通过后，独立发布任务才获得写入权限。

## 清理 Python 缓存

运行 `bash scripts/clean.sh` 预览候选文件。确认这些缓存归本次任务所有、相关进程已退出后，用 `bash scripts/clean.sh --apply` 移除预览范围内的缓存。执行时会重新扫描工作树。

脚本只处理仓库根目录、`backend/`、`scripts/` 和 `tests/` 下已跟踪 Python 源文件对应的、被 Git 忽略的字节码。依赖、日志、备份、验收资料和嵌套工作树由创建它们的任务单独核对。

## 保留和恢复工作

- 清理前检查 `git branch --no-merged desktop-updates`、`git stash list` 和各工作树的已修改、未跟踪及忽略文件。分支已经合入也要核对共享依赖、子模块和运行进程。
- `git cherry desktop-updates <分支名>` 可辅助判断补丁是否等价。合并或删除前，还需确认实际功能和独有数据。
- 本地已归档的任务分支可用 `git for-each-ref --format='%(refname:strip=3) %(objectname:short)' refs/archive/merged/` 查看。要恢复一个分支，用 `git branch codex/<任务名> refs/archive/merged/codex/<任务名>`，将两处占位符替换成同一个任务名。原归档继续保留。
- 普通推送不会包含本地归档。私有备份将 `refs/archive/merged/*` 保存为 `refs/tags/archive/merged/*`。恢复时用 `refs/tags/archive/merged/*:refs/archive/merged/*` 还原原名。不要把备份标签推到发布仓库。检查远端时可用 `git ls-remote origin refs/heads/desktop-updates` 核对远端实际提交号。

### 私有增量备份

在 macOS 上，先用已登录的 GitHub CLI 核实自己的 `minicode-backup` 仓库名和数字 ID。仓库须已完成首次备份、仅所有者可访问、关闭 Actions，默认分支为 `desktop-updates`。以下命令从 D 盘主仓库的共享 Git 数据读取所有工作树的分支。将 `OWNER` 和 `REPO_ID` 替换为已核对的值。

```sh
/usr/bin/python3 -I -B scripts/backup_git.py --owner OWNER --repository-id REPO_ID
```

默认只预览。检查 `updates` 并确认已获推送授权后，在同一条命令末尾加 `--apply`。脚本会重新检查新增对象、分支和目标权限，再一次性推送并回读远端逐项比对。只允许新增引用和快进分支。分叉、标签冲突、可疑凭据或过大文件会中止操作。`remote_only` 中的远端历史会保留。若 `changed_during_run` 为真，先重新预览本地新增的提交。

范围包括本地分支、`codex/` 已合并归档和版本标签。未提交文件、stash、救援标签、子模块源码及本地配置需另行保管。远端引用一致只说明指向相同提交，恢复演练还要检查实际对象。

恢复时，先进入 D 盘独立运行目录中新建的空目录，确认当前目录不在任何 Git 工作树内。初始化时使用临时分支名，避免覆盖当前分支。

```sh
git init -b restore-check
git fetch --atomic --no-tags --no-recurse-submodules https://github.com/OWNER/minicode-backup.git \
  'refs/heads/*:refs/heads/*' 'refs/tags/v*:refs/tags/v*' \
  'refs/tags/archive/merged/*:refs/archive/merged/*'
git fsck --full
git switch desktop-updates
git status --short --branch
/usr/bin/python3 -I -B scripts/check_repository.py
```

核对分支、归档和版本标签的完整对象 ID，确认需要的提交和文件都已取回。演练完成后，按项目约定清理演练副本。
