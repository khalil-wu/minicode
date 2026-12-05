import { useI18n, type TranslationKey } from "../i18n";
import { useEffect, useRef, useState } from "react";
import { CheckCircle2, CircleSlash2, FolderGit2, RefreshCw, FileOutput, FolderOpen } from "../lib/icons";
import { useAppStore } from "../stores";
import { pushToast } from "./ToastContainer";
import { envDetect, exportDiagnostics, isDesktop, type DesktopEnvInfo } from "../desktop/runtime";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { inputStyle, preStyle } from "./settingsShared";
import { openRightPanelFromSettings } from "../lib/settings-navigation";
import { showConfirm } from "./DialogService";
import { ProjectEnvironmentSettings } from "./ProjectEnvironmentSettings";
import { SandboxSettings } from "./SandboxSettings";

const TOOLS: { key: keyof Pick<DesktopEnvInfo, "git" | "python" | "node" | "docker" | "ollama">; label: string; detail: TranslationKey }[] = [
  { key: "git", label: "Git", detail: "版本控制和 Worktree" },
  { key: "python", label: "Python", detail: "后端与 Python 工具" },
  { key: "node", label: "Node.js", detail: "前端、插件与本地服务" },
  { key: "docker", label: "Docker", detail: "容器化运行环境" },
  { key: "ollama", label: "Ollama", detail: "本地模型服务" },
];

const POSIX_ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

const sanitizeEnvNameInput = (raw: string): string =>
  raw.toUpperCase().replace(/[^A-Z0-9_]/g, "").replace(/^[0-9]+/, "");

export const AdvancedTab = ({ active = true }: { active?: boolean }) => {
  const { t: tr } = useI18n();
  const envVars = useAppStore((s) => s.envVars);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const workspaceGit = useAppStore((s) => s.workspaceGit);
  const isConnected = useAppStore((s) => s.isConnected);
  const [environment, setEnvironment] = useState<DesktopEnvInfo | null>(null);
  const [environmentLoading, setEnvironmentLoading] = useState(false);
  const [environmentError, setEnvironmentError] = useState("");
  const [newEnvName, setNewEnvName] = useState("");
  const [newEnvValue, setNewEnvValue] = useState("");
  const [newEnvDescription, setNewEnvDescription] = useState("");
  const [newEnvScopeMode, setNewEnvScopeMode] = useState<"global" | "custom">("global");
  const [newEnvCustomScope, setNewEnvCustomScope] = useState("");
  const envValueInputRef = useRef<HTMLInputElement>(null);
  const [savingEnvName, setSavingEnvName] = useState("");
  const [deletingEnvNames, setDeletingEnvNames] = useState<Record<string, boolean>>({});
  const [diagResult, setDiagResult] = useState<Record<string, unknown> | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const mountedRef = useRef(true);
  const environmentRequestRef = useRef(0);
  const envDraftRef = useRef({
    name: newEnvName,
    value: newEnvValue,
    description: newEnvDescription,
    scopeMode: newEnvScopeMode,
    customScope: newEnvCustomScope,
  });
  envDraftRef.current = {
    name: newEnvName,
    value: newEnvValue,
    description: newEnvDescription,
    scopeMode: newEnvScopeMode,
    customScope: newEnvCustomScope,
  };
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const [envListState, setEnvListState] = useState<"loading" | "ready" | "error">("loading");
  const [envListError, setEnvListError] = useState("");
  const [envRefresh, setEnvRefresh] = useState(0);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    if (!isConnected) {
      setEnvListState("error");
      setEnvListError(tr("后端连接尚未就绪，恢复连接后将重新读取。"));
      return;
    }
    setEnvListState("loading");
    setEnvListError("");
    void sendClientCommandAwaitResult({ type: "env.list" }, "env.list").then((result) => {
      if (cancelled) return;
      if (!commandResultSucceeded(result)) throw new Error(result.message || tr("无法读取环境变量。"));
      setEnvListState("ready");
    }).catch((error) => {
      if (cancelled) return;
      setEnvListState("error");
      setEnvListError(error instanceof Error ? error.message : tr("无法读取环境变量。"));
    });
    return () => { cancelled = true; };
  }, [active, isConnected, envRefresh]);

  const refreshEnvironment = async (showFeedback = false) => {
    if (!isDesktop()) return;
    const request = ++environmentRequestRef.current;
    setEnvironmentLoading(true);
    setEnvironmentError("");
    try {
      const detected = await envDetect();
      if (request !== environmentRequestRef.current) return;
      setEnvironment(detected);
      if (showFeedback) pushToast(tr("运行环境检测完成"), "success");
    } catch (error) {
      if (request !== environmentRequestRef.current) return;
      const message = error instanceof Error ? error.message : String(error || tr("未知错误"));
      setEnvironment(null);
      setEnvironmentError(message);
      if (showFeedback) pushToast(tr("运行环境检测失败：{v0}", { v0: message }), "error");
    } finally {
      if (request === environmentRequestRef.current) setEnvironmentLoading(false);
    }
  };

  const resolvedEnvScope = newEnvScopeMode === "custom" ? newEnvCustomScope.trim() : "global";
  const envNameValid = POSIX_ENV_NAME_RE.test(newEnvName.trim());
  const canSubmitEnv = envNameValid
    && Boolean(newEnvValue)
    && (newEnvScopeMode === "global" || Boolean(newEnvCustomScope.trim()))
    && !savingEnvName
    && !deletingEnvNames[newEnvName.trim()];

  const addEnvironmentVariable = async () => {
    const name = newEnvName.trim();
    const value = newEnvValue;
    const description = newEnvDescription.trim();
    const existingScope = envVars.find((variable) => variable.name === name)?.scope;
    const scope = newEnvScopeMode === "custom"
      ? newEnvCustomScope.trim()
      : (existingScope && existingScope !== "global" ? existingScope : "global");
    if (!POSIX_ENV_NAME_RE.test(name) || !value || !scope || savingEnvName || deletingEnvNames[name]) return;
    const submittedDraft = envDraftRef.current;
    setSavingEnvName(name);
    try {
      const result = await sendClientCommandAwaitResult(
        { type: "env.set", name, value, description, scope },
        "env.set",
      );
      if (!commandResultSucceeded(result)) {
        pushToast(tr("保存环境变量失败：{v0}", { v0: result.message || tr("后端未返回具体原因") }), "error");
        return;
      }
      if (envDraftRef.current.name === submittedDraft.name
        && envDraftRef.current.value === submittedDraft.value
        && envDraftRef.current.description === submittedDraft.description
        && envDraftRef.current.scopeMode === submittedDraft.scopeMode
        && envDraftRef.current.customScope === submittedDraft.customScope) {
        setNewEnvName("");
        setNewEnvValue("");
        setNewEnvDescription("");
        setNewEnvScopeMode("global");
        setNewEnvCustomScope("");
      }
      pushToast(tr("已保存环境变量：{v0}", { v0: name }), "success");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error || tr("未知错误"));
      pushToast(tr("保存环境变量失败：{v0}", { v0: message }), "error");
    } finally {
      setSavingEnvName("");
    }
  };

  const deleteEnvironmentVariable = async (name: string) => {
    if (deletingEnvNames[name] || savingEnvName === name) return;
    setDeletingEnvNames((current) => ({ ...current, [name]: true }));
    try {
      const confirmed = await showConfirm({
        title: tr("删除环境变量"),
        message: tr("确定删除“{v0}”？依赖该变量的工具可能无法继续工作。", { v0: name }),
        confirmLabel: tr("删除"),
        danger: true,
      });
      if (!confirmed) return;
      const result = await sendClientCommandAwaitResult(
        { type: "env.delete", name },
        "env.delete",
      );
      if (!commandResultSucceeded(result)) {
        pushToast(tr("删除环境变量失败：{v0}", { v0: result.message || tr("后端未返回具体原因") }), "error");
        return;
      }
      pushToast(tr("已删除环境变量：{v0}", { v0: name }), "success");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error || tr("未知错误"));
      pushToast(tr("删除环境变量失败：{v0}", { v0: message }), "error");
    } finally {
      setDeletingEnvNames((current) => {
        const next = { ...current };
        delete next[name];
        return next;
      });
    }
  };

  useEffect(() => {
    if (!active) return;
    void refreshEnvironment();
    return () => { environmentRequestRef.current += 1; };
  }, [active]);

  return (
    <div className="settings-group" style={{ gap: 40 }}>
      <ProjectEnvironmentSettings key={workingDirectory} workspaceRoot={workingDirectory} />
      <SandboxSettings active={active} />
      <section className="settings-group">
        <div className="settings-section-heading settings-section-heading-row">
          <div>
            <h3 className="settings-group-title">{tr("运行环境")}</h3>
            <p className="settings-section-description">{tr("MiniCode 实际检测到的本机开发工具；这些状态来自桌面运行时。")}</p>
          </div>
          {isDesktop() && (
            <button type="button" className="settings-icon-button" onClick={() => void refreshEnvironment(true)} disabled={environmentLoading} aria-label={tr("重新检测运行环境")} title={tr("重新检测")}>
              <RefreshCw className={environmentLoading ? "spin" : undefined} />
            </button>
          )}
        </div>
        <div className="settings-runtime-grid">
          {TOOLS.map((tool) => {
            const available = environment?.[tool.key] === true;
            return (
              <div className="settings-runtime-item" key={tool.key} data-available={available ? "true" : "false"}>
                <span className="settings-runtime-icon" aria-hidden="true">{available ? <CheckCircle2 /> : <CircleSlash2 />}</span>
                <span><strong>{tool.label}</strong><small>{tr(tool.detail)}</small></span>
                <em>{environment == null ? tr("未检测") : available ? tr("可用") : tr("未找到")}</em>
              </div>
            );
          })}
        </div>
        {environmentError && <p className="settings-page-note" role="alert">{tr("检测失败：")}{environmentError}</p>}
      </section>

      <section className="settings-group">
        <h3 className="settings-group-title">{tr("工作区")}</h3>
        <div className="settings-card">
          <div className="settings-row settings-row-compact">
            <div className="settings-row-copy">
              <div className="settings-row-title">{tr("当前目录")}</div>
              <div className="settings-row-description settings-path-description" title={workingDirectory || undefined}>{workingDirectory || tr("尚未打开项目")}</div>
            </div>
            <div className="settings-row-control">
              <span className="settings-state-pill"><FolderOpen aria-hidden="true" />{workingDirectory ? tr("已打开") : tr("未打开")}</span>
            </div>
          </div>
          <div className="settings-row settings-row-compact">
            <div className="settings-row-copy">
              <div className="settings-row-title">{tr("Git 工作树")}</div>
              <div className="settings-row-description">{workspaceGit?.isWorktree ? tr("当前任务运行在独立 Worktree 中。") : tr("当前任务直接使用项目工作区。")}</div>
            </div>
            <div className="settings-row-control">
              <span className="settings-state-pill" data-tone={workspaceGit?.error ? "danger" : "neutral"}><FolderGit2 aria-hidden="true" />{workspaceGit?.branch || tr("未检测分支")}</span>
            </div>
          </div>
        </div>
      </section>

      <section className="settings-group">
        <div className="settings-section-heading">
          <h3 className="settings-group-title">{tr("环境变量")}</h3>
          <p className="settings-section-description">{tr("全局变量用于命令与 MCP 的下一次启动；专用变量只用于对应命令或服务。显式环境配置优先，模型登录凭据不自动注入。")}</p>
        </div>
        <div className="settings-card settings-env-card">
          {envListState === "loading" && <p className="settings-page-note" style={{ margin: 0, padding: "12px 16px" }} role="status">{tr("正在读取环境变量…")}</p>}
          {envListError && <div role="alert" className="settings-row settings-row-compact">
            <div className="settings-row-copy"><div className="settings-row-description">{tr("读取环境变量失败：")}{envListError}</div></div>
            <div className="settings-row-control"><button type="button" className="settings-action-button" onClick={() => setEnvRefresh((value) => value + 1)}>{tr("重试")}</button></div>
          </div>}
          {envVars.map((variable) => (
            <div key={variable.name} className="settings-env-row">
              <code title={variable.name}>{variable.name}</code>
              <span>{variable.description || tr("没有说明")}
                <small className="settings-env-credential-state" data-missing={variable.credential_status === "missing"}>{variable.credential_status === "missing" ? tr("未存储／已失效 · 不会注入命令") : variable.credential_status === "stored" ? tr("已存储") : tr("存储状态待确认")}</small></span>
              <em>{variable.scope}</em>
              <div className="settings-env-actions">
              <button type="button" disabled={Boolean(deletingEnvNames[variable.name]) || Boolean(savingEnvName)}
                aria-label={tr("重新保存环境变量 {v0}", { v0: variable.name })} onClick={() => {
                  setNewEnvName(variable.name);
                  setNewEnvDescription(variable.description);
                  setNewEnvValue("");
                  if (variable.scope && variable.scope !== "global") {
                    setNewEnvScopeMode("custom");
                    setNewEnvCustomScope(variable.scope);
                  } else {
                    setNewEnvScopeMode("global");
                    setNewEnvCustomScope("");
                  }
                  queueMicrotask(() => envValueInputRef.current?.focus());
                }}>{tr("重新保存")}</button>
              <button
                type="button"
                disabled={Boolean(deletingEnvNames[variable.name]) || savingEnvName === variable.name}
                onClick={() => void deleteEnvironmentVariable(variable.name)}
                aria-label={tr("删除环境变量 {v0}", { v0: variable.name })}
                title={tr("删除环境变量 {v0}", { v0: variable.name })}
              >
                {deletingEnvNames[variable.name] ? tr("正在删除…") : tr("删除")}
              </button>
              </div>
            </div>
          ))}
          {envVars.length === 0 && envListState === "ready" && <div className="settings-empty-inline">{tr("尚未配置环境变量。")}</div>}
          <form
            className="settings-env-editor"
            onSubmit={(event) => {
              event.preventDefault();
              void addEnvironmentVariable();
            }}
          >
            <input
              aria-label={tr("变量名")}
              placeholder={tr("变量名")}
              title={tr("变量名需以字母或下划线开头，仅含大写字母、数字和下划线")}
              value={newEnvName}
              aria-invalid={Boolean(newEnvName) && !envNameValid ? "true" : undefined}
              onChange={(event) => setNewEnvName(sanitizeEnvNameInput(event.target.value))}
              style={inputStyle}
            />
            <input
              ref={envValueInputRef}
              aria-label={tr("变量值")}
              placeholder={tr("变量值")}
              type="password"
              value={newEnvValue}
              onChange={(event) => setNewEnvValue(event.target.value)}
              style={inputStyle}
            />
            <input
              aria-label={tr("说明（可选）")}
              placeholder={tr("说明（可选）")}
              value={newEnvDescription}
              onChange={(event) => setNewEnvDescription(event.target.value)}
              style={inputStyle}
            />
            <select
              aria-label={tr("环境变量作用域")}
              value={newEnvScopeMode}
              onChange={(event) => {
                const nextMode = event.target.value === "custom" ? "custom" : "global";
                setNewEnvScopeMode(nextMode);
                if (nextMode === "global") setNewEnvCustomScope("");
              }}
              style={inputStyle}
            >
              <option value="global">{tr("全局 (global)")}</option>
              <option value="custom">{tr("专用作用域")}</option>
            </select>
            {newEnvScopeMode === "custom" && (
              <input
                aria-label={tr("自定义作用域（如 mcp:search）")}
                placeholder={tr("自定义作用域（如 mcp:search）")}
                value={newEnvCustomScope}
                onChange={(event) => setNewEnvCustomScope(event.target.value)}
                style={inputStyle}
              />
            )}
            <button
              type="submit"
              className="settings-action-button"
              disabled={!canSubmitEnv}
              data-scope={resolvedEnvScope}
            >
              {savingEnvName ? tr("正在保存…") : envVars.some((variable) => variable.name === newEnvName.trim()) ? tr("重新保存") : tr("添加")}
            </button>
          </form>
        </div>
      </section>

      <section className="settings-group">
        <h3 className="settings-group-title">{tr("运行状态")}</h3>
        <div className="settings-card">
          <div className="settings-row settings-row-compact">
            <div className="settings-row-copy">
              <div className="settings-row-title">{tr("后端、模型与 MCP")}</div>
              <div className="settings-row-description">{tr("查看连接状态、当前模型和服务错误。")}</div>
            </div>
            <div className="settings-row-control">
              <button type="button" className="settings-action-button" onClick={() => openRightPanelFromSettings("diagnostics")}>{tr("打开运行状态")}</button>
              <button type="button" className="settings-action-button" onClick={() => openRightPanelFromSettings("inspector")}>{tr("查看执行记录")}</button>
            </div>
          </div>
        </div>
      </section>

      {isDesktop() && (
        <section className="settings-group">
          <div className="settings-section-heading">
            <h3 className="settings-group-title">{tr("诊断")}</h3>
            <p className="settings-section-description">{tr("导出桌面日志和运行环境摘要，用于排查启动、后端或工具问题。")}</p>
          </div>
          <div className="settings-card">
            <div className="settings-row settings-row-compact">
              <div className="settings-row-copy">
                <div className="settings-row-title">{tr("导出诊断信息")}</div>
                <div className="settings-row-description">{tr("生成可以本地检查的诊断包，不会自动发送给第三方。")}</div>
              </div>
              <div className="settings-row-control">
                <button type="button" className="settings-action-button" onClick={async () => {
                  setDiagLoading(true);
                  try {
                    const result = await exportDiagnostics();
                    if (!mountedRef.current) return;
                    if (!result) throw new Error(tr("桌面诊断服务不可用"));
                    setDiagResult(result as Record<string, unknown>);
                    pushToast(tr("诊断信息已导出"), "success");
                  } catch (error) {
                    if (!mountedRef.current) return;
                    const message = error instanceof Error ? error.message : String(error || tr("未知错误"));
                    pushToast(tr("导出失败：{v0}", { v0: message }), "error");
                  } finally {
                    if (mountedRef.current) setDiagLoading(false);
                  }
                }} disabled={diagLoading}><FileOutput aria-hidden="true" />{diagLoading ? tr("正在导出…") : tr("导出")}</button>
              </div>
            </div>
          </div>
          {diagResult && <pre style={preStyle}>{JSON.stringify(diagResult, null, 2)}</pre>}
        </section>
      )}
    </div>
  );
};
