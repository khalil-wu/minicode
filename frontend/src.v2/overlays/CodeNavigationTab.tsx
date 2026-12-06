import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { useSettingsHost } from "../hooks/useSettingsHost";
import { currentSettingsHost } from "../protocol/settings-host";
import {
  CODE_NAVIGATION_STATUS_REFRESH_EVENT,
  fetchCodeNavigationSettings,
  removeCodeNavigationServer,
  stopCodeNavigationServer,
  updateCodeNavigationSettings,
  type CodeNavigationLanguageId,
  type CodeNavigationServerId,
  type CodeNavigationSnapshot,
  type CodeNavigationUpdatePayload,
} from "../protocol/code-navigation-settings";

interface CodeNavigationPageState {
  snapshot: CodeNavigationSnapshot | null;
  loading: boolean;
  loadError: string;
  saveError: string;
  pendingKeys: string[];
}

const emptyPageState = (): CodeNavigationPageState => ({
  snapshot: null,
  loading: false,
  loadError: "",
  saveError: "",
  pendingKeys: [],
});

const errorText = (reason: unknown): string => (reason instanceof Error ? reason.message : String(reason));
const normalizeCodeNavigationErrorDetail = (reason: unknown): string =>
  errorText(reason).replace(/^(?:无法保存代码导航设置：|无法停止语言服务器：)\s*/, "");

const pendingCodeNavigationWrites = new Map<string, Promise<void>>();

export const CodeNavigationTab = ({ active = true }: { active?: boolean }) => {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const prefs = useAppStore((s) => s.workbenchPreferences);
  const setWorkbenchPreferences = useAppStore((s) => s.setWorkbenchPreferences);
  const { hostId, selectedHost, selectHost } = useSettingsHost(active);
  const effectiveWorkspace = hostId === currentSettingsHost().id ? workingDirectory || "" : "";
  const pageId = JSON.stringify([hostId, effectiveWorkspace]);
  const [pages, setPages] = useState<Record<string, CodeNavigationPageState>>({});
  const [reloadNonce, setReloadNonce] = useState(0);
  const reads = useRef(new Map<string, AbortController>());

  const updatePage = (owner: string, updater: (page: CodeNavigationPageState) => CodeNavigationPageState) => {
    setPages((current) => ({ ...current, [owner]: updater(current[owner] ?? emptyPageState()) }));
  };

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    reads.current.set(pageId, controller);
    updatePage(pageId, (current) => ({ ...current, loading: true, loadError: "" }));
    void fetchCodeNavigationSettings(hostId, effectiveWorkspace, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) {
          updatePage(pageId, (current) => ({ ...current, snapshot: next, loadError: "" }));
        }
      })
      .catch((reason) => {
        if (!controller.signal.aborted) {
          updatePage(pageId, (current) => ({ ...current, loadError: errorText(reason) }));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          updatePage(pageId, (current) => ({ ...current, loading: false }));
        }
      });
    return () => {
      controller.abort();
      if (reads.current.get(pageId) === controller) reads.current.delete(pageId);
    };
  }, [active, hostId, effectiveWorkspace, pageId, reloadNonce]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onRefresh = () => {
      if (!active || hostId !== currentSettingsHost().id) return;
      setReloadNonce((n) => n + 1);
    };
    window.addEventListener(CODE_NAVIGATION_STATUS_REFRESH_EVENT, onRefresh);
    return () => window.removeEventListener(CODE_NAVIGATION_STATUS_REFRESH_EVENT, onRefresh);
  }, [active, hostId]);

  const enqueueWrite = (
    pendingKey: string,
    operation: () => Promise<CodeNavigationSnapshot>,
    errorKey: "无法保存代码导航设置：{error}" | "无法停止语言服务器：{error}" = "无法保存代码导航设置：{error}",
  ) => {
    const owner = pageId;
    const requestHost = hostId;
    reads.current.get(owner)?.abort();
    updatePage(owner, (current) => ({
      ...current,
      loading: false,
      saveError: "",
      pendingKeys: current.pendingKeys.includes(pendingKey) ? current.pendingKeys : [...current.pendingKeys, pendingKey],
    }));

    const queued = (pendingCodeNavigationWrites.get(requestHost) ?? Promise.resolve()).then(async () => {
      try {
        const next = await operation();
        reads.current.get(owner)?.abort();
        updatePage(owner, (current) => ({ ...current, snapshot: next, loading: false, loadError: "", saveError: "" }));
      } catch (reason) {
        updatePage(owner, (current) => ({
          ...current,
          saveError: t(errorKey, { error: normalizeCodeNavigationErrorDetail(reason) }),
        }));
      } finally {
        updatePage(owner, (current) => ({
          ...current,
          pendingKeys: current.pendingKeys.filter((item) => item !== pendingKey),
        }));
      }
    });
    pendingCodeNavigationWrites.set(requestHost, queued);
    return queued;
  };

  const page = pages[pageId] ?? emptyPageState();
  const snapshot = page.snapshot;
  const busy = !snapshot || page.loading || page.pendingKeys.length > 0;
  const globalEnabled = snapshot?.enabled ?? true;

  const saveToggle = (pendingKey: string, patch: Omit<CodeNavigationUpdatePayload, "host_id" | "workspace_root">) => {
    const requestHost = hostId;
    const workspaceRoot = effectiveWorkspace;
    void enqueueWrite(pendingKey, () => updateCodeNavigationSettings({
      host_id: requestHost,
      workspace_root: workspaceRoot,
      ...patch,
    }));
  };

  const stopServer = (serverId: CodeNavigationServerId) => {
    const requestHost = hostId;
    const workspaceRoot = effectiveWorkspace;
    void enqueueWrite(
      `server:${serverId}`,
      () => stopCodeNavigationServer(serverId, requestHost, workspaceRoot),
      "无法停止语言服务器：{error}",
    );
  };

  const removeServer = (serverId: CodeNavigationServerId) => {
    const requestHost = hostId;
    const workspaceRoot = effectiveWorkspace;
    void enqueueWrite(
      `remove:${serverId}`,
      () => removeCodeNavigationServer(serverId, requestHost, workspaceRoot),
      "无法保存代码导航设置：{error}",
    );
  };

  const formatServerTitle = (name: string, version: string): string => {
    if (!version) return name;
    return /^v?\d+(?:[.+-]|$)/i.test(version) ? `${name}@${version}` : `${name} (${version})`;
  };

    const openInstructionFile = (fileName: string) => {
    const base = effectiveWorkspace.replace(/[\\/]+$/, "");
    if (!base) return;
    const sep = base.includes("\\") ? "\\" : "/";
    useAppStore.getState().openEditorFile(`${base}${sep}${fileName}`, fileName, { exact: true });
    useAppStore.setState({ settingsOpen: false });
  };

  return (
    <div className="settings-general-groups">
      {selectedHost && selectedHost.kind !== "local" && (
        <div className="settings-host-scope-banner" role="status" data-testid="code-nav-remote-host-banner">
          <span className="settings-host-scope-banner-copy">
            <span className="settings-host-scope-dot" aria-hidden="true" />
            <span>
              {locale === "en-US"
                ? `Managing code navigation on remote host: ${selectedHost.displayName}`
                : `当前正在管理远程主机「${selectedHost.displayName}」的代码导航设置`}
            </span>
          </span>
          <button type="button" className="settings-action-button" onClick={() => selectHost?.("local")}>
            {locale === "en-US" ? "Switch to Local" : "切回本地"}
          </button>
        </div>
      )}
      <section className="settings-group">
        <h3 className="settings-group-title">{t("审查指令")}</h3>
        <div className="settings-card">
          <div className="settings-row settings-row-compact">
            <div className="settings-row-copy">
              <div className="settings-row-title">{t("项目审查指引")}</div>
              <div className="settings-row-description">
                {t("通过工作区根目录下的 AGENTS.md 与 SECURITY.md 自定义代码审查规则与安全准则。")}
              </div>
            </div>
            <div className="settings-row-control">
              <button
                type="button"
                className="settings-action-button"
                disabled={!active || !effectiveWorkspace}
                onClick={() => openInstructionFile("AGENTS.md")}
              >
                {t("打开 AGENTS.md")}
              </button>
              <button
                type="button"
                className="settings-action-button"
                disabled={!active || !effectiveWorkspace}
                onClick={() => openInstructionFile("SECURITY.md")}
              >
                {t("打开 SECURITY.md")}
              </button>
            </div>
          </div>
          <div className="settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
            <div className="settings-row-copy">
              <div className="settings-row-title">{isEn ? "Global local review instructions" : "全局本地代码审查指引"}</div>
              <div className="settings-row-description">
                {isEn
                  ? "Custom instructions applied alongside repository AGENTS.md during local code reviews."
                  : "本地代码审查时附加的全局自定义规则（与项目 AGENTS.md 一并生效）。"}
              </div>
            </div>
            <textarea
              data-testid="code-review-local-instructions"
              aria-label={isEn ? "Global local review instructions" : "全局本地代码审查指引"}
              rows={3}
              disabled={!active}
              value={prefs.codeReviewLocalInstructions ?? ""}
              placeholder={isEn ? "e.g., Flag unbounded allocations, missing permission checks, or unguarded IPC." : "例如：重点检查越界读写、未校验权限边界或未捕获的 IPC 拒绝。"}
              onChange={(event) => setWorkbenchPreferences({ codeReviewLocalInstructions: event.target.value })}
              style={{ width: "100%", resize: "vertical" }}
            />
          </div>
          <div className="settings-row settings-row-compact">
            <div className="settings-row-copy">
              <div className="settings-row-title">{isEn ? "Code review host provider" : "代码审查托管平台"}</div>
              <div className="settings-row-description">
                {isEn ? "Choose GitHub or GitLab and configure your host domain." : "选择 Pull Request / Merge Request 提供商与域名实例。"}
              </div>
            </div>
            <div className="settings-row-control" style={{ display: "flex", gap: 6 }}>
              <select
                data-testid="code-review-provider"
                aria-label={isEn ? "Code review host provider" : "代码审查托管平台"}
                className="settings-select"
                disabled={!active}
                value={prefs.codeReviewProvider ?? "github"}
                onChange={(event) => {
                  const provider = event.target.value as "github" | "gitlab";
                  setWorkbenchPreferences({
                    codeReviewProvider: provider,
                    codeReviewInstance: provider === "gitlab" && prefs.codeReviewInstance === "github.com"
                      ? "gitlab.com"
                      : provider === "github" && prefs.codeReviewInstance === "gitlab.com"
                        ? "github.com"
                        : prefs.codeReviewInstance,
                  });
                }}
              >
                <option value="github">GitHub</option>
                <option value="gitlab">GitLab</option>
              </select>
              <input
                type="text"
                data-testid="code-review-instance"
                aria-label={isEn ? "Review provider host" : "托管实例域名"}
                disabled={!active}
                value={prefs.codeReviewInstance ?? "github.com"}
                onChange={(event) => setWorkbenchPreferences({ codeReviewInstance: event.target.value })}
                style={{ width: 150 }}
              />
            </div>
          </div>
          <div className="settings-row settings-row-compact">
            <div className="settings-row-copy">
              <div className="settings-row-title">{isEn ? "Review link opening preference" : "审查链接打开偏好"}</div>
              <div className="settings-row-description">
                {isEn ? "Choose where review links open and how Copy Link formats them." : "设置点击 PR/Diff 链接时的打开方式以及复制链接格式。"}
              </div>
            </div>
            <div className="settings-row-control" style={{ display: "flex", gap: 6 }}>
              <select
                data-testid="code-review-open-links"
                aria-label={isEn ? "Open review links in" : "打开方式"}
                className="settings-select"
                disabled={!active}
                value={prefs.codeReviewOpenLinksIn ?? "browser-settings"}
                onChange={(event) => setWorkbenchPreferences({ codeReviewOpenLinksIn: event.target.value as "browser-settings" | "code-review" | "provider" })}
              >
                <option value="browser-settings">{isEn ? "Default browser" : "随浏览器设置"}</option>
                <option value="code-review">{isEn ? "In-app Code Review" : "应用内代码审阅"}</option>
                <option value="provider">{isEn ? "Remote host page" : "外部托管页面"}</option>
              </select>
              <select
                data-testid="code-review-copy-links"
                aria-label={isEn ? "Copy review links as" : "复制链接格式"}
                className="settings-select"
                disabled={!active}
                value={prefs.codeReviewCopyLinksAs ?? "app"}
                onChange={(event) => setWorkbenchPreferences({ codeReviewCopyLinksAs: event.target.value as "app" | "provider" })}
              >
                <option value="app">{isEn ? "MiniCode deep link" : "MiniCode 深链"}</option>
                <option value="provider">{isEn ? "Web URL" : "网页 URL"}</option>
              </select>
            </div>
          </div>
        </div>
      </section>

      {page.saveError && <p className="settings-inline-error" role="alert">{page.saveError}</p>}
      {snapshot && page.loadError && <section className="settings-group">
        <div className="settings-card">
          <div className="settings-row settings-row-compact">
            <div className="settings-row-copy">
              <div className="settings-row-title">{t("无法加载代码导航设置")}</div>
              <div className="settings-row-description" role="alert">{page.loadError}</div>
              <div className="settings-row-description">{t("显示上次成功加载的状态，尚未刷新。")}</div>
            </div>
            <div className="settings-row-control">
              <button type="button" className="settings-action-button" onClick={() => setReloadNonce((n) => n + 1)}>
                {t("重试")}
              </button>
            </div>
          </div>
        </div>
      </section>}

      <section className="settings-group">
        <div className="settings-card">
          <div className="settings-row settings-row-compact">
            <div className="settings-row-copy">
              <div className="settings-row-title">{t("启用代码导航")}</div>
              <div className="settings-row-description">
                {t("在编辑器中启用跳转到定义、查找引用、悬停提示与语言服务器诊断。")}
              </div>
            </div>
            <div className="settings-row-control">
              <button
                type="button"
                className="settings-toggle"
                role="switch"
                aria-label={t("启用代码导航")}
                aria-checked={globalEnabled}
                data-active={globalEnabled}
                disabled={!active || busy}
                onClick={() => saveToggle("global", { enabled: !globalEnabled })}
              >
                <span />
              </button>
            </div>
          </div>
        </div>
      </section>

      <section className="settings-group">
        <h3 className="settings-group-title">{t("项目")}</h3>
        <div className="settings-card">
          {!snapshot && page.loading ? (
            <div className="settings-row settings-row-compact" role="status">
              <div className="settings-row-copy">
                <div className="settings-row-description">{t("正在加载代码导航设置…")}</div>
              </div>
            </div>
          ) : !snapshot && page.loadError ? (
            <div className="settings-row settings-row-compact">
              <div className="settings-row-copy">
                <div className="settings-row-title">{t("无法加载代码导航设置")}</div>
                <div className="settings-row-description" role="alert">{page.loadError}</div>
              </div>
              <div className="settings-row-control">
                <button
                  type="button"
                  className="settings-action-button"
                  onClick={() => setReloadNonce((n) => n + 1)}
                >
                  {t("重试")}
                </button>
              </div>
            </div>
          ) : !snapshot || snapshot.projects.length === 0 ? (
            <div className="settings-row settings-row-compact">
              <div className="settings-row-copy">
                <div className="settings-row-title">{t("没有已保存的项目")}</div>
              </div>
            </div>
          ) : (
            snapshot.projects.map((project) => {
              const inheritedNotice = !project.enabled && (project.disabled_by_label || project.disabled_by)
                ? t("已随上级项目「{parent}」禁用", { parent: project.disabled_by_label || project.disabled_by || "" })
                : "";
              const description = [project.is_current ? t("当前工作区") : "", inheritedNotice, project.path]
                .filter(Boolean)
                .join(" · ");
              return (
              <div className="settings-row settings-row-compact" key={project.key}>
                <div className="settings-row-copy">
                  <div className="settings-row-title">{project.label}</div>
                  <div className="settings-row-description">
                    {description}
                  </div>
                </div>
                <div className="settings-row-control">
                  <button
                    type="button"
                    className="settings-toggle"
                    role="switch"
                    aria-label={t("为 {project} 启用代码导航", { project: project.label })}
                    aria-checked={project.enabled}
                    data-active={project.enabled}
                    disabled={!active || busy || !globalEnabled}
                    onClick={() => saveToggle(`project:${project.key}`, {
                      project: { key: project.key, enabled: !project.enabled },
                    })}
                  >
                    <span />
                  </button>
                </div>
              </div>
              );
            })
          )}
        </div>
      </section>

      <section className="settings-group">
        <h3 className="settings-group-title">{t("settings.codeNavigation.languages")}</h3>
        <div className="settings-card">
          {(snapshot?.languages ?? []).map((language) => (
            <div className="settings-row settings-row-compact" key={language.id}>
              <div className="settings-row-copy">
                <div className="settings-row-title">{language.label}</div>
                <div className="settings-row-description">{language.server_name}</div>
              </div>
              <div className="settings-row-control">
                <button
                  type="button"
                  className="settings-toggle"
                  role="switch"
                  aria-label={t("为 {language} 启用代码导航", { language: language.label })}
                  aria-checked={language.enabled}
                  data-active={language.enabled}
                  disabled={!active || busy || !globalEnabled}
                  onClick={() => saveToggle(`language:${language.id}`, {
                    language: { id: language.id as CodeNavigationLanguageId, enabled: !language.enabled },
                  })}
                >
                  <span />
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="settings-group">
        <h3 className="settings-group-title">{t("已安装的服务器")}</h3>
        <div className="settings-card">
          {!snapshot && page.loading ? (
            <div className="settings-row settings-row-compact" role="status">
              <div className="settings-row-copy">
                <div className="settings-row-description">{t("正在加载已安装的服务器…")}</div>
              </div>
            </div>
          ) : !snapshot && page.loadError ? (
            <div className="settings-row settings-row-compact">
              <div className="settings-row-copy">
                <div className="settings-row-title">{t("无法加载代码导航设置")}</div>
              </div>
              <div className="settings-row-control">
                <button
                  type="button"
                  className="settings-action-button"
                  onClick={() => setReloadNonce((n) => n + 1)}
                >
                  {t("重试")}
                </button>
              </div>
            </div>
          ) : !snapshot || snapshot.servers.filter((server) => server.installed || server.status === "running").length === 0 ? (
            <div className="settings-row settings-row-compact">
              <div className="settings-row-copy">
                <div className="settings-row-title">{t("未安装任何语言服务器")}</div>
              </div>
            </div>
          ) : (
            snapshot.servers.filter((server) => server.installed || server.status === "running").map((server) => {
              const statusText = server.status === "running"
                ? t("运行中（{count}）", { count: server.running_count })
                : t("已安装");
              return (
                <div className="settings-row settings-row-compact" key={server.id}>
                  <div className="settings-row-copy">
                    <div className="settings-row-title">{formatServerTitle(server.name, server.version)}</div>
                    <div className="settings-row-description">
                      {[server.languages.join(" / "), statusText].filter(Boolean).join(" · ")}
                    </div>
                  </div>
                  {(server.status === "running" || server.can_remove) && (
                    <div className="settings-row-control">
                      {server.status === "running" && (
                        <button
                          type="button"
                          className="settings-action-button"
                          aria-label={t("停止 {server}", { server: server.name })}
                          disabled={!active || busy}
                          onClick={() => stopServer(server.id)}
                        >
                          {t("停止")}
                        </button>
                      )}
                      {server.can_remove && (
                        <button
                          type="button"
                          className="settings-action-button"
                          aria-label={locale === "en-US" ? `Remove ${server.name}` : `移除 ${server.name}`}
                          disabled={!active || busy}
                          onClick={() => removeServer(server.id)}
                        >
                          {locale === "en-US" ? "Remove" : "移除"}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
        {snapshot && snapshot.servers.some((server) => server.installed || server.status === "running") && (
          <p className="settings-page-note">{t("内置或系统链接的语言服务器无法从设置中删除。")}</p>
        )}
      </section>
    </div>
  );
};
