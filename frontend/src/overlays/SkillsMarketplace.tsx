import { AlertTriangle, ArrowLeft, BookOpenText, Copy, ExternalLink, FolderOpen, Globe2, MoreHorizontal, RefreshCw, Search, Settings, Trash2, X } from "../lib/icons";
// Codex 40556 m9CU → bVeK.Aq_ → KoXI uses this exact 16px path (NOTICE.source-appearance-disclosure).
import { AppearanceDisclosureDown as SkillsAddChevron } from "../lib/appearance-disclosure-source-icons";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import type { MarketplaceSkill } from "../stores/types";
import { sendClientCommand } from "../protocol/ws-outbox";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout, LONG_HTTP_TIMEOUT_MS } from "../protocol/api";
import { SkillIcon } from "../components/SkillIcon";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { userAttachmentFileIcon } from "../chat/components/user-attachment-icons";
import { isDesktop, pickDirectory, revealRegisteredSkill } from "../desktop/runtime";
import { openRegisteredSkillPreview } from "../chat/open-attachment-preview";
import { copyText } from "../lib/clipboard";
import { safeJsonParse } from "../lib/safe-parse";
import { clearMarketplaceReturnFocus, consumeMarketplaceReturnFocus, openSettings } from "../lib/settings-navigation";
import { selectSkillForComposer } from "../lib/select-skill-for-composer";
import { readLS, writeLS } from "../stores/shared-helpers";
import { showConfirm, showPrompt } from "./DialogService";
import { PluginsTab } from "./PluginsTab";
import { InstalledSkillDetailsDialog } from "./InstalledSkillDetailsDialog";
import { SkillDetailsDialog, skillRevealMessage, type SettingsSkill } from "./SkillDetailsDialog";
import { useSkillSettings } from "./useSkillSettings";
import { pushToast } from "./ToastContainer";
import { captureExtensionSettingsOwner, extensionSettingsOwnerMatches } from "../lib/extension-settings-events";
import "../styles/shared-controls.css";
import "./SkillsMarketplace.css";

type CatalogLoadError =
  | { kind: "raw"; message: string }
  | { kind: "openai_unavailable"; detail?: string }
  | { kind: "public_disabled" }
  | null;
type PublicSkill = MarketplaceSkill & { iconAsset?: string; shortDescription?: string };

export const SkillsMarketplace = () => {
  const { t } = useI18n();
  const open = useAppStore((s) => s.skillsMarketplaceOpen);
  const tab = useAppStore((s) => s.skillsMarketplaceTab);
  const leftSidebarVisible = useAppStore(state => state.leftSidebarWidth > 0);
  const returnTarget = useAppStore((s) => s.skillsMarketplaceReturnTarget);
  const returnSettingsTab = useAppStore((s) => s.skillsMarketplaceReturnSettingsTab);
  const pageRef = useRef<HTMLElement>(null);
  const returningToSettingsRef = useRef(false);
  const [pluginTitlebar, setPluginTitlebar] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const shell = pageRef.current?.closest('.mc-desktop-shell[data-native-titlebar="true"]');
    setPluginTitlebar(open && tab === "plugins" ? shell?.querySelector<HTMLElement>(".mc-header-center") ?? null : null);
  }, [open, tab]);
  const close = useCallback(() => {
    const targetTab = returnSettingsTab ?? tab;
    const captured = consumeMarketplaceReturnFocus();
    returningToSettingsRef.current = returnTarget === "settings";
    useAppStore.getState().toggleSkillsMarketplace();
    if (returnTarget === "settings") {
      openSettings(targetTab, {
        returnFocus: captured ? { tab: captured.tab ?? targetTab, element: captured.element, selector: captured.selector, fallbackSelector: captured.fallbackSelector } : {
          tab: targetTab,
          element: null,
          selector: targetTab === "computerUse" ? '[data-settings-tab="computerUse"] .settings-computer-use-plugin-details:not(:disabled)' : undefined,
          fallbackSelector: `[data-settings-tab="${targetTab}"] button:not(:disabled), [data-settings-tab="${targetTab}"] input:not(:disabled), [data-settings-tab="${targetTab}"] select:not(:disabled)`,
        },
      });
    }
  }, [returnSettingsTab, returnTarget, tab]);
  useEffect(() => {
    if (!open) {
      returningToSettingsRef.current = false;
      clearMarketplaceReturnFocus();
      return;
    }
    const trigger = document.activeElement as HTMLElement | null;
    const page = pageRef.current;
    // A retained plugin detail may already own focus when history reopens it.
    if (!page?.contains(document.activeElement)) page?.focus();
    return () => {
      if (returningToSettingsRef.current || useAppStore.getState().settingsOpen) {
        returningToSettingsRef.current = false;
        return;
      }
      if (page?.contains(document.activeElement) || document.activeElement === document.body) trigger?.focus();
    };
  }, [open]);
  const selectTab = (next: "plugins" | "skills") => useAppStore.setState({ skillsMarketplaceTab: next });
  const showReturnToSettings = returnTarget === "settings";
  const showToolbar = !leftSidebarVisible || showReturnToSettings;
  const returnLabel = showReturnToSettings
    ? returnSettingsTab === "computerUse"
      ? t("返回电脑操控设置")
      : returnSettingsTab === "skills"
        ? t("返回技能设置")
        : returnSettingsTab === "plugins"
          ? t("返回插件设置")
          : tab === "plugins" ? t("返回插件设置") : t("返回技能设置")
    : t("返回应用");
  return <main ref={pageRef} className="skills-workspace" data-sidebar-visible={leftSidebarVisible} data-return-to-settings={showReturnToSettings ? "true" : undefined} aria-label={t("插件与技能")} tabIndex={-1} hidden={!open}
    onKeyDown={(event) => {
      if (event.defaultPrevented || event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) return;
      event.preventDefault(); event.stopPropagation(); close();
    }}>
    <header className="skills-workspace-toolbar" data-sidebar-visible={leftSidebarVisible} data-return-to-settings={showReturnToSettings ? "true" : undefined} hidden={!showToolbar}>
      <button
        type="button"
        className={showReturnToSettings && leftSidebarVisible ? "skills-return-button" : "skills-icon-button"}
        data-testid={showReturnToSettings ? "skills-return-to-settings" : undefined}
        onClick={close}
        aria-label={returnLabel}
      >
        <ArrowLeft />
        {showReturnToSettings && leftSidebarVisible && <span>{returnLabel}</span>}
      </button>
      <div className="skills-product-tabs" role="tablist" aria-label={t("扩展")} hidden={leftSidebarVisible} onKeyDown={(event) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === "Home" ? "plugins" : event.key === "End" ? "skills" : tab === "plugins" ? "skills" : "plugins";
        selectTab(next);
        event.currentTarget.querySelector<HTMLButtonElement>(`#extensions-tab-${next}`)?.focus();
      }}>
        {(["plugins", "skills"] as const).map((item) => <button key={item} type="button" role="tab" id={`extensions-tab-${item}`} aria-controls={`extensions-panel-${item}`} aria-selected={tab === item} tabIndex={tab === item ? 0 : -1} onClick={() => selectTab(item)}>{item === "plugins" ? t("插件") : t("技能")}</button>)}
      </div>
    </header>
    <div className="skills-workspace-scroll skills-workspace-plugin-panel" hidden={tab !== "plugins"} role="tabpanel" id="extensions-panel-plugins" aria-labelledby="extensions-tab-plugins">
      <PluginsTab catalog active={open && tab === "plugins"} toolbarHost={pluginTitlebar} />
    </div>
    <div className="skills-workspace-scroll" hidden={tab !== "skills"} role="tabpanel" id="extensions-panel-skills" aria-labelledby="extensions-tab-skills">
        <SkillsCatalog active={open && tab === "skills"} />
    </div>
  </main>;
};

const SkillsCatalog = ({ active }: { active: boolean }) => {
  const { t, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const tRef = useRef(t);
  tRef.current = t;
  const sourceLabels: Record<string, string> = { builtin: t("系统"), managed: t("受管"), user: t("个人"), workspace: t("工作区") };
  const marketplaceSkills = useAppStore((s) => s.marketplaceSkills) as PublicSkill[];
  const { workspaceRoot, skills: inventory, discoveryErrors, loading: skillsLoading, error: settingsError, pendingPath, reload: reloadSkills,
    toggle: toggleSkill, uninstall: uninstallSkill, settingsCommitted } = useSkillSettings(active, undefined, true, (skill, action) => {
    const id = action === "remove" ? "skills.card.removeSuccess" : action === "enable" ? "skills.card.enableSuccess" : "skills.card.disableSuccess";
    pushToast(formatMessage({ id }, { skillName: skill.display_name || skill.name }), "success");
  });
  const [scope, setScope] = useState("");
  const [query, setQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [overviewExpanded, setOverviewExpanded] = useState(false);
  const [groupExpanded, setGroupExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<CatalogLoadError>(null);
  const [operation, setOperation] = useState("");
  const pendingRef = useRef(false);
  const loadAbortRef = useRef<AbortController | null>(null);
  const catalogActiveRef = useRef(false);
  catalogActiveRef.current = active;
  const addMenuId = useId();
  const [addMenu, setAddMenu] = useState<{ anchor: HTMLButtonElement; focusFirst: boolean } | null>(null);
  const [rowMenu, setRowMenu] = useState<{ skill: SettingsSkill; anchor: HTMLElement } | null>(null);
  const [detail, setDetail] = useState<{ kind: "public"; skill: PublicSkill } | null>(null);
  const [installedDetailPath, setInstalledDetailPath] = useState<string | null>(null);
  useEffect(() => { setInstalledDetailPath(null); setRowMenu(null); }, [workspaceRoot]);
  const loadMarketplace = useCallback(async (force = false) => {
    loadAbortRef.current?.abort();
    if (!catalogActiveRef.current) return;
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const owner = captureExtensionSettingsOwner();
    setLoading(true); setLoadError(null);
    try {
      const response = await fetchWithTimeout(`${owner.base}/api/skills/marketplace${force ? "?refresh=true" : ""}`, {
        cache: "no-store", headers: authHeaders(), signal: controller.signal,
      }, { timeoutMessage: tRef.current("技能目录加载超时，请重试。") });
      if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), tRef.current("目录请求失败（{status}）", { status: response.status })));
      const payload = await response.json();
      if (controller.signal.aborted || !extensionSettingsOwnerMatches(owner)) return;
      useAppStore.getState().setMarketplaceSkills((payload.skills ?? []).map((skill: MarketplaceSkill) => ({ ...skill, triggers: skill.triggers ?? [] })));
      const status = payload.source_status?.openai_skills;
      if (status?.ok === false) setLoadError({ kind: "openai_unavailable", detail: status.error || undefined });
      else if (status?.source === "disabled") setLoadError({ kind: "public_disabled" });
    } catch (error) {
      if (!controller.signal.aborted && extensionSettingsOwnerMatches(owner)) setLoadError({ kind: "raw", message: error instanceof Error ? error.message : String(error) });
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);
  const refresh = useCallback((force = false) => {
    void loadMarketplace(force);
    sendClientCommand({ type: "skills.list" }, { silent: true });
    void reloadSkills();
  }, [loadMarketplace, reloadSkills]);
  useEffect(() => {
    if (active) void loadMarketplace();
    else setLoading(false);
    return () => loadAbortRef.current?.abort();
  }, [active, loadMarketplace]);
  useEffect(() => { if (!active) { setAddMenu(null); setRowMenu(null); } }, [active]);

  const mutate = async (kind: "install" | "import", name = "") => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setOperation(`${kind}:${name}`);
    const owner = captureExtensionSettingsOwner();
    const canContinueImport = () => {
      const state = useAppStore.getState();
      return state.skillsMarketplaceOpen && state.skillsMarketplaceTab === "skills" && extensionSettingsOwnerMatches(owner);
    };
    const headers = authHeaders({ "content-type": "application/json" });
    try {
      let sourcePath: string | null = null;
      if (kind === "import") {
        sourcePath = isDesktop() ? await pickDirectory() : await showPrompt({ title: tRef.current("导入本地技能"), message: tRef.current("输入后端所在电脑上的技能文件夹路径。"), placeholder: tRef.current("包含 SKILL.md 的文件夹"), confirmLabel: tRef.current("导入") });
        if (!sourcePath?.trim() || !canContinueImport()) return;
      }
      const trimmedPath = sourcePath?.trim() || "";
      let response = await fetchWithTimeout(`${owner.base}/api/skills/${kind}`, {
        method: "POST", headers,
        body: JSON.stringify(kind === "install" ? { skill_name: name } : { source_path: trimmedPath }),
      }, { timeoutMs: LONG_HTTP_TIMEOUT_MS, timeoutMessage: tRef.current("技能操作超时，请刷新查看安装状态。") });
      if (kind === "import" && response.status === 409) {
        const conflictText = await response.text().catch(() => "");
        if (!canContinueImport()) return;
        const conflict = safeJsonParse<{ detail?: { resolution?: string; skill_name?: string; revision?: string } } | null>(conflictText, null)?.detail;
        if (conflict?.resolution !== "UPDATE_EXISTING" || typeof conflict.skill_name !== "string" || !conflict.skill_name.trim()
          || typeof conflict.revision !== "string" || !/^[a-f0-9]{64}$/.test(conflict.revision)) {
          throw new Error(errorMessageFromResponseText(conflictText, tRef.current("技能操作失败")));
        }
        const overwriteName = conflict.skill_name;
        const confirmed = await showConfirm({
          title: isEn ? "Overwrite existing skill?" : "覆盖已有同名技能？",
          message: isEn
            ? `A personal skill named "${overwriteName}" already exists. Replace it with the contents of the selected folder?`
            : `已存在同名个人技能“${overwriteName}”。要用所选文件夹的内容替换它吗？`,
          confirmLabel: isEn ? "Overwrite skill" : "覆盖并导入",
          danger: true,
        });
        if (!confirmed || !canContinueImport()) return;
        response = await fetchWithTimeout(`${owner.base}/api/skills/import`, {
          method: "POST", headers,
          body: JSON.stringify({ source_path: trimmedPath, expected_revision: conflict.revision }),
        }, { timeoutMs: LONG_HTTP_TIMEOUT_MS, timeoutMessage: tRef.current("技能操作超时，请刷新查看安装状态。") });
      }
      if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), tRef.current("技能操作失败")));
      if (extensionSettingsOwnerMatches(owner)) {
        const store = useAppStore.getState();
        store.setMarketplaceSkills(store.marketplaceSkills.map((skill) => skill.name === name ? { ...skill, installed: kind === "install" } : skill));
        void loadMarketplace(true);
      }
      await settingsCommitted(owner);
      pushToast(kind === "import" ? tRef.current("已导入本地技能") : tRef.current("已安装技能：{name}", { name }), "success");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error");
    } finally {
      pendingRef.current = false; setOperation("");
    }
  };
  const { allInstalled, shadowedSkills, shadowedNames } = useMemo(() => {
    const priority: Record<string, number> = { workspace: 0, user: 1, builtin: 2, managed: 3 };
    const workspaceByGroup = new Map<string, SettingsSkill>();
    const byName = new Map<string, SettingsSkill>();
    for (const skill of inventory) {
      const group = skill.catalog_scope?.group_id;
      if ((skill.source_level || "") === "workspace" && group) {
        // Identity inside the workspace level is the project: two projects may
        // legitimately own same-name skills and both stay listed.
        const key = JSON.stringify([group, skill.name]);
        const previousGroup = workspaceByGroup.get(key);
        if (!previousGroup || skill.path.localeCompare(previousGroup.path) < 0) workspaceByGroup.set(key, skill);
        continue;
      }
      const previous = byName.get(skill.name);
      const rank = priority[skill.source_level || ""] ?? 4;
      const previousRank = priority[previous?.source_level || ""] ?? 4;
      if (!previous || rank < previousRank || (rank === previousRank && skill.path.localeCompare(previous.path) < 0)) byName.set(skill.name, skill);
    }
    const workspaceSkills = [...workspaceByGroup.values()];
    const shadowedByWorkspace = new Set(workspaceSkills.map((skill) => skill.name));
    const shadowed: SettingsSkill[] = [];
    const nonShadowed: SettingsSkill[] = [];
    for (const skill of byName.values()) {
      if (shadowedByWorkspace.has(skill.name)) shadowed.push(skill);
      else nonShadowed.push(skill);
    }
    const sorted = [...workspaceSkills, ...nonShadowed]
      .sort((a, b) => (a.display_name || a.name).localeCompare(b.display_name || b.name) || a.name.localeCompare(b.name));
    return {
      allInstalled: sorted,
      shadowedSkills: shadowed,
      shadowedNames: new Set(shadowed.map((skill) => skill.name)),
    };
  }, [inventory]);
  const q = query.trim().toLocaleLowerCase();
  const matches = (text: string) => !q || text.toLocaleLowerCase().includes(q);
  const selected = allInstalled.find(skill => skill.path === installedDetailPath);
  const groups = new Map<string, { title: string; skills: SettingsSkill[] }>();
  for (const skill of allInstalled) {
    const id = skill.catalog_scope?.group_id || skill.source_level || "user";
    const title = skill.catalog_scope?.group_name || sourceLabels[skill.source_level || "user"];
    const group = groups.get(id) ?? { title, skills: [] };
    group.skills.push(skill);
    groups.set(id, group);
  }
  const selectedScope = scope === "public" || groups.has(scope) ? scope : groups.keys().next().value ?? "";
  const scoped = groups.get(selectedScope)?.skills ?? [];
  const searchPool = scope && scope !== "public" && groups.has(scope) ? (groups.get(scope)?.skills ?? []) : allInstalled;
  const installed = searchPool.filter((skill) => matches(`${skill.name} ${skill.display_name ?? ""} ${skill.short_description ?? ""} ${skill.description}`));
  const catalog = marketplaceSkills.filter((skill) => matches(`${skill.name} ${skill.title} ${skill.shortDescription || ""} ${skill.description}`));
  const installedNames = new Set(allInstalled.map((skill) => skill.name));
  const detailInstalled = detail && (installedNames.has(detail.skill.name) || (marketplaceSkills.some((skill) => skill.name === detail.skill.name && skill.installed)));
  const creator = inventory.find(skill => skill.name === "skill-creator" && skill.source_level === "builtin" && skill.enabled && skill.user_invocable !== false);
  const creatorDisabledReason = isEn
    ? "Built-in skill-creator is disabled or unavailable in this environment"
    : "内置 skill-creator 技能未启用或不可用";
  const createSkill = creator ? () => {
    const state = useAppStore.getState();
    state.startConversationDraft({ forceNew: true, workspaceRoot: workspaceRoot || undefined,
      bindWorkspace: Boolean(workspaceRoot), appMode: state.appMode });
    const first = readLS("minicode.skillCreatorPrefillShown") !== "true";
    writeLS("minicode.skillCreatorPrefillShown", "true");
    selectSkillForComposer({ ...creator, default_prompt: first ? "help me create a skill" : "" }, { prefillDefaultPrompt: true });
  } : undefined;
  const showSkillDetails = (skill: SettingsSkill) => { setInstalledDetailPath(skill.path); setAddMenu(null); setRowMenu(null); };
  const copySkillMarkdown = async (skill: SettingsSkill) => {
    const root = skill.catalog_scope?.workspace_root ?? workspaceRoot;
    try {
      const qs = new URLSearchParams({ skill_path: skill.path, workspace_root: root });
      const response = await fetchWithTimeout(`${apiBase()}/api/skills/detail?${qs}`, {
        headers: authHeaders(), cache: "no-store",
      });
      if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), t("读取技能详情失败")));
      const detailPayload = await response.json() as { raw_content?: string; content?: string };
      await copyText(detailPayload.raw_content ?? detailPayload.content ?? "", "SKILL.md", t("已复制 SKILL.md"));
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error");
    }
  };
  const buildRowMenuItems = (skill: SettingsSkill): ContextMenuItem[] => {
    const root = skill.catalog_scope?.workspace_root ?? workspaceRoot;
    const isRemote = Boolean(window.__MINICODE_RUNTIME__?.remoteHost);
    const items: ContextMenuItem[] = [
      { label: isEn ? "Details" : "查看详情", icon: <BookOpenText size={14} />, onClick: () => showSkillDetails(skill) },
    ];
    if (!isRemote) {
      items.push({
        label: isEn ? "Open file" : "打开文件",
        icon: <ExternalLink size={14} />,
        onClick: () => {
          if (openRegisteredSkillPreview({ path: skill.path, workspaceRoot: root, conversationId: useAppStore.getState().conversationId })) {
            useAppStore.setState({ settingsOpen: false, skillsMarketplaceOpen: false, skillsMarketplaceReturnTarget: "app", skillsMarketplaceReturnSettingsTab: null });
          }
        },
      });
    }
    if (isDesktop() && !isRemote) {
      items.push({
        label: formatMessage(skillRevealMessage()),
        icon: <FolderOpen size={14} />,
        onClick: () => {
          void revealRegisteredSkill({ path: skill.path, workspaceRoot: root })?.catch(error =>
            pushToast(error instanceof Error ? error.message : String(error), "error"),
          );
        },
      });
    }
    items.push(
      { label: t("复制技能 Markdown"), icon: <Copy size={14} />, onClick: () => void copySkillMarkdown(skill) },
      { label: skill.enabled ? t("停用") : t("启用"), onClick: () => void toggleSkill(skill), disabled: Boolean(pendingPath || operation) || skillsLoading },
    );
    if (skill.source_level === "user" && skill.uninstall_name) {
      items.push({
        label: t("卸载"),
        icon: <Trash2 size={14} />,
        danger: true,
        disabled: Boolean(pendingPath || operation) || skillsLoading,
        onClick: () => {
          void showConfirm({
            title: isEn ? `Uninstall "${skill.display_name || skill.name}"?` : `卸载技能“${skill.display_name || skill.name}”？`,
            message: isEn ? "This removes the personal skill directory from MiniCode." : "这将从 MiniCode 中移除该个人技能目录。",
            confirmLabel: t("卸载"),
            danger: true,
          }).then((ok) => {
            if (ok) void uninstallSkill(skill);
          });
        },
      });
    }
    return items;
  };
  const menuItems: ContextMenuItem[] = [
    {
      label: t("创建技能"),
      icon: userAttachmentFileIcon("SKILL.md", { size: 16 }),
      disabled: !creator,
      onClick: createSkill,
      tooltip: !creator ? creatorDisabledReason : undefined,
    },
    { label: t("导入本地技能"), icon: <FolderOpen />, onClick: () => void mutate("import") },
    { label: t("浏览公开技能"), icon: <Globe2 />, onClick: () => setScope("public") },
  ];
  const renderedLoadError = loadError?.kind === "raw"
    ? loadError.message
    : loadError?.kind === "openai_unavailable"
      ? (loadError.detail
        ? t("OpenAI 技能目录暂不可用：{detail}", { detail: loadError.detail })
        : t("OpenAI 技能目录暂不可用"))
      : loadError?.kind === "public_disabled"
        ? t("公开技能目录已由此环境停用，可继续导入和使用本地技能。")
        : "";
  const renderInstalled = (skill: SettingsSkill) => {
    const label = skill.display_name || skill.name;
    const isWorkspaceOverride = skill.source_level === "workspace" && shadowedNames.has(skill.name);
    return <article className="skills-catalog-row" key={`${skill.source_level}:${skill.path ?? skill.name}`}>
      <SkillLogo value={label} iconUrl={skill.icon_large || skill.icon} />
      <button type="button" className="skills-item-copy skills-item-open" onClick={() => showSkillDetails(skill)} aria-label={t("查看技能详情 {name}", { name: skill.name })}>
        <span className="skills-item-title">
          <strong>{label}</strong>
          {!skill.enabled && <span>{t("已停用")}</span>}
          {isWorkspaceOverride && <span data-testid={`skill-override-badge-${skill.name}`} title={isEn ? "Overrides a personal/system skill with the same name" : "正在覆盖同名的个人或系统技能"}>{isEn ? "Overrides" : "覆盖同名"}</span>}
        </span>
        <span className="skills-item-description" title={skill.description}>{skill.short_description || skill.description}</span>
      </button>
      <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
        <button
          type="button"
          className="settings-toggle"
          role="switch"
          aria-checked={skill.enabled}
          data-active={skill.enabled}
          aria-label={`${skill.enabled ? t("停用") : t("启用")} ${label}`}
          disabled={Boolean(pendingPath || operation) || skillsLoading}
          onClick={() => void toggleSkill(skill)}
        >
          <span />
        </button>
        <button
          type="button"
          className="skills-icon-button"
          aria-label={`${t("技能更多操作")} ${label}`}
          title={t("技能更多操作")}
          aria-haspopup="menu"
          aria-expanded={rowMenu?.skill.path === skill.path}
          onClick={(event) => {
            event.stopPropagation();
            const anchor = event.currentTarget;
            setRowMenu((prev) => (prev?.skill.path === skill.path ? null : { skill, anchor }));
          }}
        >
          <MoreHorizontal size={16} />
        </button>
      </div>
    </article>;
  };
  const renderPublicCard = (skill: PublicSkill) => <article className="skills-catalog-row" key={skill.name}>
    <SkillLogo value={skill.title} iconUrl={skill.iconUrl} iconAsset={skill.iconAsset} />
    <button type="button" className="skills-item-copy skills-item-open" aria-label={t("查看公开技能详情 {name}", { name: skill.name })} onClick={() => setDetail({ kind: "public", skill })}><span className="skills-item-title"><strong>{skill.title}</strong></span><span className="skills-item-description">{skill.shortDescription || skill.description}</span></button>
    <button type="button" className="skills-text-button" disabled={Boolean(operation) || skill.installed || installedNames.has(skill.name)} onClick={() => void mutate("install", skill.name)} aria-label={t("安装技能 {name}", { name: skill.name })}>{operation === `install:${skill.name}` ? t("安装中…") : skill.installed || installedNames.has(skill.name) ? t("已安装") : t("安装")}</button>
  </article>;
  const showMore = (skills: SettingsSkill[], expanded: boolean, change: (value: boolean) => void) => {
    if (skills.length <= 6) return null;
    const hidden = skills.slice(6);
    const names = hidden.slice(0, 2).map(skill => skill.display_name || skill.name).join(", ");
    const remaining = hidden.length - 2;
    return <button type="button" className="skills-show-more" onClick={() => change(!expanded)}>{expanded ? t("收起") : remaining > 0 ? t("查看{names}，另有 {remaining} 项", { names, remaining }) : t("查看{names}", { names })}</button>;
  };
  return <div className="skills-workspace-content skills-catalog-content">
    {active && selected && <InstalledSkillDetailsDialog skill={selected} presentation="catalog" workspaceRoot={selected.catalog_scope?.workspace_root ?? workspaceRoot} pending={Boolean(pendingPath || operation) || skillsLoading} onToggle={() => void toggleSkill(selected)}
      onUninstall={() => uninstallSkill(selected)} onClose={() => setInstalledDetailPath(null)} />}
    {settingsError && <div className="skills-detail-note" role="alert">{settingsError}</div>}
    {discoveryErrors.length > 0 && <div className="skills-detail-note" role="status" data-testid="skills-discovery-errors">
      <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 4 }}>
        <AlertTriangle size={14} aria-hidden="true" />
        <strong>{isEn ? `SKILL.md discovery issues (${discoveryErrors.length})` : `SKILL.md 解析错误（${discoveryErrors.length}）`}</strong>
      </div>
      <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12 }}>
        {discoveryErrors.map((err, idx) => (
          <li key={`${err.path || "err"}-${idx}`}>
            {err.path && <code>{err.path}</code>}{err.path ? ": " : ""}{err.message}
          </li>
        ))}
      </ul>
    </div>}
    {shadowedSkills.length > 0 && <div className="skills-detail-note" role="status" data-testid="skills-shadowed-conflicts">
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <AlertTriangle size={14} aria-hidden="true" />
        <span>
          {isEn
            ? `Same-name workspace skills are overriding ${shadowedSkills.length} personal/system skill(s): ${shadowedSkills.map((s) => s.display_name || s.name).join(", ")}`
            : `以下 ${shadowedSkills.length} 个个人/系统技能已被工作区同名技能覆盖：${shadowedSkills.map((s) => s.display_name || s.name).join("、")}`}
        </span>
      </div>
    </div>}
    {active && detail && <SkillDetailsDialog skill={{ name: detail.skill.name, display_name: detail.skill.title,
      description: detail.skill.description, short_description: detail.skill.shortDescription, path: detail.skill.path || "", enabled: false }} workspaceRoot="" pending={Boolean(operation)} readOnly presentation="catalog"
      canOpen={false} canReveal={false} onOpen={() => {}} onReveal={() => {}} onToggle={() => {}} onTry={() => {}} onClose={() => setDetail(null)}
      publicPreview={{ name: detail.skill.name, iconAsset: detail.skill.iconAsset, installed: Boolean(detailInstalled), onInstall: () => void mutate("install", detail.skill.name) }} />}
    <div>
    <header className="skills-catalog-page-header">
      <div className="skills-page-heading"><h1>{t("技能")}</h1><p>{t("通过任务专用技能扩展 MiniCode")}</p></div>
      <div className="skills-catalog-actions">
        <label className="skills-search">
          <Search aria-hidden="true" />
          <input ref={searchInputRef} value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("搜索技能")} aria-label={t("搜索技能")} />
          {query.length > 0 && (
            <button
              type="button"
              className="skills-icon-button"
              data-testid="skills-search-clear"
              aria-label={t("清除搜索")}
              onClick={() => { setQuery(""); searchInputRef.current?.focus(); }}
              style={{ width: 22, height: 22 }}
            >
              <X size={14} />
            </button>
          )}
        </label>
        <button type="button" className="skills-icon-button" disabled={loading || skillsLoading} onClick={() => refresh(true)} aria-label={t("刷新技能")} title={t("刷新技能")}><RefreshCw className={loading || skillsLoading ? "settings-spin" : undefined} /></button>
        <button type="button" className="skills-icon-button" onClick={() => openSettings("skills")} aria-label={t("技能设置")} title={t("技能设置")}><Settings /></button>
        <button type="button" className="skills-create-button" disabled={Boolean(operation)} aria-label={t("添加")} aria-haspopup="menu"
          data-state={addMenu ? "open" : "closed"}
          aria-expanded={Boolean(addMenu)} aria-controls={addMenu ? addMenuId : undefined}
          onPointerDown={event => {
            // Codex 40556: emkC → m9CU → MrQ5. Open on primary press without stealing menu focus.
            if (event.defaultPrevented || event.button !== 0 || event.ctrlKey) return;
            if (!addMenu) event.preventDefault();
            setAddMenu(addMenu ? null : { anchor: event.currentTarget, focusFirst: false });
          }}
          onKeyDown={event => {
            if (event.defaultPrevented || isImeComposingEvent(event)) return;
            if (event.key !== "Enter" && event.key !== " " && event.key !== "ArrowDown") return;
            event.preventDefault();
            setAddMenu(addMenu && event.key !== "ArrowDown" ? null : { anchor: event.currentTarget, focusFirst: true });
          }}
          onClick={event => {
            // Assistive activation has no preceding pointer press.
            if (event.detail === 0) setAddMenu(addMenu ? null : { anchor: event.currentTarget, focusFirst: true });
          }}
        >{t("添加")}<SkillsAddChevron size={16} aria-hidden="true" focusable="false" /></button>
      </div>
    </header>
    {!q && <section className="skills-catalog-section skills-overview" aria-label={t("已安装技能")}><h2>{t("已安装")}</h2><div className="skills-catalog-grid">{allInstalled.slice(0, overviewExpanded ? undefined : 6).map(renderInstalled)}</div>
      {!skillsLoading && allInstalled.length === 0 && <EmptyState title={t("尚未安装技能")} hint={t("添加本地技能文件夹。")} />}
      {showMore(allInstalled, overviewExpanded, setOverviewExpanded)}
    </section>}
    <div className="skills-catalog-toolbar"><div className="skills-scope-tabs" role="group" aria-label={t("技能来源")}>
      {[...groups].map(([key, group]) => <button key={key} type="button" aria-pressed={selectedScope === key} onClick={() => { setScope(key); setGroupExpanded(false); }}>{group.title}</button>)}
      <button type="button" aria-pressed={selectedScope === "public"} onClick={() => setScope("public")}>{t("推荐")}</button>
    </div></div>
    {q && <section className="skills-catalog-section" aria-label={t("技能搜索结果")}>
      {selectedScope !== "public" && installed.length > 0 && <div className="skills-catalog-grid">{installed.map(renderInstalled)}</div>}
      {selectedScope !== "public" && catalog.length > 0 && <div style={{ marginTop: installed.length > 0 ? 16 : 0 }}>
        <h2>{t("推荐")}</h2>
        <div className="skills-catalog-grid">{catalog.map(renderPublicCard)}</div>
      </div>}
      {!skillsLoading && (selectedScope === "public" ? catalog.length === 0 : installed.length === 0 && catalog.length === 0) && (
        <EmptyState
          title={isEn ? "No skills match your filters" : t("没有匹配的技能")}
          hint={isEn ? "Try adjusting your search or scope filters." : "尝试调整搜索词或来源筛选条件。"}
        />
      )}
    </section>}
    {selectedScope === "public" ? <section className="skills-catalog-section" aria-label={t("公开技能")}>
      {renderedLoadError && <div className="skills-error" role="alert"><span>{renderedLoadError}</span><button type="button" disabled={loading} onClick={() => refresh(true)}>{t("重试")}</button></div>}
      <div className="skills-catalog-grid">{catalog.map(renderPublicCard)}</div>
      {catalog.length === 0 && !q && <EmptyState title={loading ? t("正在加载目录") : t("没有可显示的技能")} hint={t("目录状态不会影响已安装技能的使用。")} />}
    </section> : !q && <>
      {scoped.length > 0 && <section className="skills-catalog-section" aria-label={t("{title}技能", { title: groups.get(selectedScope)?.title || "" })}><div className="skills-catalog-grid">{scoped.slice(0, groupExpanded ? undefined : 6).map(renderInstalled)}</div>{showMore(scoped, groupExpanded, setGroupExpanded)}</section>}
      <section className="skills-catalog-section" aria-label={t("推荐")} data-testid="skills-recommended-section">
        <h2>{t("推荐")}</h2>
        {renderedLoadError && <div className="skills-error" role="alert"><span>{renderedLoadError}</span><button type="button" disabled={loading} onClick={() => refresh(true)}>{t("重试")}</button></div>}
        {catalog.length > 0 ? <div className="skills-catalog-grid">{catalog.slice(0, 6).map(renderPublicCard)}</div>
          : !renderedLoadError && <EmptyState title={loading ? t("正在加载目录") : t("没有可显示的技能")} hint={t("目录状态不会影响已安装技能的使用。")} />}
      </section>
    </>}
    {active && addMenu && <ContextMenu id={addMenuId} ariaLabel={t("添加")} items={menuItems} position={{ x: 0, y: 0 }}
      anchor={addMenu.anchor} focusFirst={addMenu.focusFirst} align="end" alignOffset={1}
      className="skills-add-menu" style={{ padding: 6 }} onClose={() => setAddMenu(null)} />}
    {active && rowMenu && <ContextMenu items={buildRowMenuItems(rowMenu.skill)} position={{ x: 0, y: 0 }} anchor={rowMenu.anchor} onClose={() => setRowMenu(null)} />}
    </div>
  </div>;
};

const SkillLogo = ({ value, iconUrl, iconAsset }: { value: string; iconUrl?: string; iconAsset?: string }) => <span className="skills-logo" aria-hidden="true"><SkillIcon value={value} iconUrl={iconUrl} iconAsset={iconAsset} /></span>;
const EmptyState = ({ title, hint }: { title: string; hint: string }) => <div className="skills-empty-state"><BookOpenText aria-hidden="true" /><strong>{title}</strong><span>{hint}</span></div>;
