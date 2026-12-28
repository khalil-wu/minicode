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

## 从入口追到实际结果

| 改动范围 | 源码入口 | 复验重点 |
| --- | --- | --- |
| 对话、侧栏、设置、预览 | `frontend/src.v2/` | 实际操作、可见状态、快捷键和同条件截图 |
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
python scripts/check-repository.py
```

检查脚本从 Git 索引读取文件与子模块声明，结合工作树的 `.gitignore` 查找误跟踪的路径。它还会比对 VS Code 子模块和桌面构建清单中的仓库地址、提交号。检查不下载工作台，不修改暂存区。修改忽略规则时，核对已暂存内容和当前文件是否一致。

通过相关测试后，在任务分支提交。在 `git worktree list` 标明的集成工作树中核对变更范围并合入 `desktop-updates`，随后在合入后的同一份代码上重新构建、验证。记录提交号、已验证的结果和未覆盖的范围。只有明确要求时才推送或创建 PR。

## 清理 Python 缓存

运行 `bash scripts/clean.sh` 预览候选文件。确认这些缓存归本次任务所有、相关进程已退出后，用 `bash scripts/clean.sh --apply` 移除预览范围内的缓存。执行时会重新扫描工作树。

脚本只处理仓库根目录、`backend/`、`scripts/` 和 `tests/` 下已跟踪 Python 源文件对应的、被 Git 忽略的字节码。依赖、日志、备份、验收资料和嵌套工作树由创建它们的任务单独核对。

## 保留和恢复工作

- 清理前检查 `git branch --no-merged desktop-updates`、`git stash list` 和各工作树的已修改、未跟踪及忽略文件。分支已经合入也要核对共享依赖、子模块和运行进程。
- `git cherry desktop-updates <分支名>` 可辅助判断补丁是否等价。合并或删除前，还需确认实际功能和独有数据。
- 本地已归档的任务分支可用 `git for-each-ref --format='%(refname:strip=3) %(objectname:short)' refs/archive/merged/` 查看。要恢复一个分支，用 `git branch codex/<任务名> refs/archive/merged/codex/<任务名>`，将两处占位符替换成同一个任务名。原归档继续保留。
- 归档引用仅存在于本机。检查远端时可用 `git ls-remote origin refs/heads/desktop-updates` 核对远端实际提交号。
