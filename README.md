# MiniCode

MiniCode 是一个本地运行的 AI 编程桌面应用，目标是逐项对齐 Codex 桌面端的界面、交互和完整功能。你可以在同一工作区中与模型对话、编辑代码、运行终端命令、预览页面和审查变更。

桌面窗口和系统集成由 Electron 提供，界面使用 React 与 Vite，Python 后端负责会话、工具执行和权限管理。Code 模式使用仓库锁定的 VS Code 工作台。各项功能仍在逐项验证。

## 从源码启动桌面端

使用 `desktop-updates` 分支的源码。以下命令均从仓库根目录执行，适用于新检出的工作区。已有工作树若共享 `node_modules`，请先检查链接目标，`npm ci` 会重建依赖目录。

### 1. 准备环境

- Python 3.11 或更高版本、Git 2.36 或更高版本，以及 Node.js 和 npm。常规前端和桌面测试使用 Node.js 22。
- Linux 后端或 SSH 宿主需要对应平台的原生组件。安装方法和系统要求见 [Linux 后端安装](docs/platform/linux-backend-install.md)。
- 模型服务和运行参数可通过环境变量或本地配置设置。敏感值保存在本地 `.env` 或 `config.local.toml`，可用 [环境变量示例](.env.example) 核对配置项。

创建 Python 虚拟环境。Windows 可用 `py` 代替 `python`，macOS 和 Linux 可用 `python3`。

```sh
python -m venv .venv
```

在 Windows PowerShell 中执行 `.\.venv\Scripts\Activate.ps1`，或在 macOS 和 Linux 中执行 `source .venv/bin/activate`。激活后安装依赖。

```sh
python -m pip install -e .
npm ci --prefix frontend
npm ci --prefix desktop
```

### 2. 启动窗口

Windows 可在仓库根目录运行 `.\start.bat`。也可以在两个终端分别执行下列命令。

第一个终端启动前端并固定端口。

```sh
npm --prefix frontend run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

等前端就绪后，在第二个终端激活同一虚拟环境，再启动 Electron。桌面端会连接本机的 5173 端口并管理 Python 后端。

```sh
npm --prefix desktop run start:client:devfrontend
```

如果桌面端使用了其他 Python 环境，可将 `MINICODE_PYTHON` 设为虚拟环境中解释器的绝对路径。只需要独立的后端和网页前端时，可在 Bash 中运行 `bash start.sh`。该脚本会选择可用端口并打印日志路径，不会打开桌面窗口。

### 3. 准备 Code 模式

需要从源码构建 VS Code 工作台时，在全新工作区中初始化固定版本的子模块。如果 `vendor/vscode` 已有本地文件，先核对其来源，避免覆盖已有工作。

```sh
git -c core.autocrlf=false -c core.longpaths=true submodule update --init --depth 1 -- vendor/vscode
```

按 [工作台版本清单](desktop/vscode-workbench-source.json) 选择 Node.js，并使用 `vendor/vscode/package.json` 的 `packageManager` 指定的 pnpm 版本。以下命令安装工作台依赖并生成开发用运行文件，完成后重新启动桌面端。

```sh
npm --prefix desktop run runtime:vscode-workbench:development
```

## 构建与安装包

| 用途 | 命令或说明 |
| --- | --- |
| 构建前端 | `npm --prefix frontend run build` |
| 构建 Windows x64 桌面目录 | `npm --prefix desktop run pack:dir` |
| 生成 Windows 安装包 | `npm --prefix desktop run dist:win` |
| 测试安装包与原生构建依赖 | [Windows 测试构建](docs/platform/unsigned-windows-build.md) |
| 正式发布与签名 | [Windows 发布说明](docs/platform/windows-release-signing.md) |

Windows 打包需要先准备工作台和原生构建工具。Linux 后端可从对应 CI 构建下载 wheel，远端安装和升级由宿主单独管理。

## 许可证

项目目前未声明开源许可证。第三方组件的许可证与声明随对应源码或资源保留。
