import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import { MoreHorizontal, X } from "../lib/icons";
import { SkillIcon } from "../components/SkillIcon";
import { ContextMenu } from "../components/ContextMenu";
import { MarkdownRenderer } from "../chat/messages/MarkdownRenderer";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useI18n } from "../i18n";
import { desktop } from "../desktop/runtime";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import type { SkillInfo } from "../stores/types";
import { copyText } from "../lib/clipboard";
import "./SkillDetailsDialog.css";

export type SettingsSkill = SkillInfo & { path: string; enabled: boolean; uninstall_name?: string | null;
  catalog_scope?: { workspace_root: string; group_id: string; group_name: string } };

export function skillRevealMessage() {
  switch (desktop()?.platformInfo.platform) {
    case "darwin": return { id: "skills.card.revealInFinder" };
    case "linux": return { id: "skills.card.revealInFileManager" };
    default: return { id: "skills.card.revealInFileExplorer" };
  }
}

type SkillDetailResponse = {
  content: string;
  raw_content: string;
  display_name?: string;
  description?: string;
  included_files?: Array<{ relative_path: string }>;
};

export function SkillDetailsDialog({ skill, workspaceRoot, pending, readOnly = false, canToggle = true, canOpen, canReveal, onOpen, onReveal, onToggle, onUninstall, onTry, onClose, publicPreview, catalogPluginSkill, presentation = "settings" }: {
  skill: SettingsSkill; workspaceRoot: string; pending: boolean;
  canOpen: boolean; canReveal: boolean; onOpen: () => void; onReveal: () => void;
  readOnly?: boolean;
  presentation?: "settings" | "catalog";
  canToggle?: boolean;
  onToggle: () => void; onTry: () => void; onClose: () => void;
  onUninstall?: () => void;
  publicPreview?: { name: string; iconAsset?: string; installed: boolean; onInstall: () => void };
  catalogPluginSkill?: {
    marketplace: string;
    pluginName: string;
    skillName: string;
    iconUrl?: string;
    iconAsset?: string;
    installed: boolean;
    installDisabled?: boolean;
    onInstall: () => void;
  };
}) {
  const { t, formatMessage } = useI18n();
  const titleId = useId();
  const dialog = useFocusTrap(true);
  const [detail, setDetail] = useState<SkillDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setDetail(null); setError("");
    const load = async () => {
      try {
        const query = new URLSearchParams({ skill_path: skill.path, workspace_root: workspaceRoot });
        const catalogQuery = catalogPluginSkill ? new URLSearchParams({
          marketplace: catalogPluginSkill.marketplace,
          plugin_name: catalogPluginSkill.pluginName,
          skill_name: catalogPluginSkill.skillName,
          workspace_root: workspaceRoot,
        }) : null;
        const url = catalogQuery
          ? `${apiBase()}/api/plugins/catalog/skill-detail?${catalogQuery}`
          : publicPreview
            ? `${apiBase()}/api/skills/marketplace/${encodeURIComponent(publicPreview.name)}`
            : `${apiBase()}/api/skills/detail?${query}`;
        const response = await fetchWithTimeout(url, {
          headers: authHeaders(), cache: "no-store", signal: controller.signal,
        });
        if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), t("读取技能详情失败")));
        const payload = await response.json() as SkillDetailResponse;
        if (!controller.signal.aborted) setDetail(payload);
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
      } finally { if (!controller.signal.aborted) setLoading(false); }
    };
    void load();
    return () => controller.abort();
  }, [
    skill.path,
    workspaceRoot,
    publicPreview?.name,
    catalogPluginSkill?.marketplace,
    catalogPluginSkill?.pluginName,
    catalogPluginSkill?.skillName,
    t,
    reload,
  ]);
  const name = detail?.display_name || skill.display_name || skill.name;
  const description = detail?.description || skill.description;
  const strippedContent = detail ? detail.content.replace(/^# [^\r\n]*(?:\r?\n|$)/, "") : "";
  const includedFiles = presentation === "catalog" && Array.isArray(detail?.included_files)
    ? detail.included_files.filter((item) => Boolean(item?.relative_path))
    : [];
  return createPortal(<div className="skill-details-backdrop" onClick={onClose}>
    <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="skill-details-dialog" data-presentation={presentation}
      onClick={event => event.stopPropagation()} onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
      }}>
      <header className="skill-details-toolbar">
        <div className="skill-details-heading"><SkillIcon value={name} size={40} iconUrl={catalogPluginSkill?.iconUrl || skill.icon_large || skill.icon} iconAsset={catalogPluginSkill?.iconAsset || publicPreview?.iconAsset} /><h2 id={titleId}>{name}</h2></div>
        <div className="skill-details-header-actions">{!readOnly && <>{canToggle && <button type="button" className="settings-toggle" role="switch" aria-checked={skill.enabled} data-active={skill.enabled}
          disabled={pending} aria-label={`${skill.enabled ? t("停用") : t("启用")} ${name}`} onClick={onToggle}><span /></button>}
          <button type="button" className="skill-details-more" aria-label={t("技能更多操作")} title={t("技能更多操作")}
            aria-haspopup="menu" aria-expanded={Boolean(menu)} onClick={event => setMenu(menu ? null : event.currentTarget)}><MoreHorizontal size={18} /></button></>}
          <button type="button" className="skill-details-close" aria-label={t("关闭技能详情")} onClick={onClose}><X size={18} /></button></div>
      </header>
      <div className="skill-details-scroll">
        {presentation === "settings" ? <dl className="skill-details-metadata"><dt>{t("名称")}</dt><dd>{skill.name}</dd><dt>{t("描述")}</dt><dd>{description}</dd></dl>
          : <p className="skill-details-description">{description}</p>}
        {loading && <p className="skill-details-loading" aria-live="polite">{t("正在读取技能…")}</p>}
        {error && <div role="alert"><p>{error}</p><button type="button" className="settings-action-button" onClick={() => setReload(value => value + 1)}>{t("重试")}</button></div>}
        {detail && (strippedContent.trim()
          ? <div className="md-prose skill-details-body"><MarkdownRenderer content={strippedContent} workspaceRoot={skill.path.replace(/[/\\][^/\\]+$/, "")} /></div>
          : <p className="skill-details-empty">{t("暂无可用指令")}</p>)}
        {includedFiles.length > 0 && <section className="skill-details-included-files" aria-label={t("包含的文件")}>
          <h3>{t("包含的文件")}</h3>
          <ul>{includedFiles.map((item) => <li key={item.relative_path}>{item.relative_path}</li>)}</ul>
        </section>}
      </div>
      <footer>{!readOnly && onUninstall && <button type="button" className="skill-details-uninstall settings-action-button" disabled={pending} onClick={onUninstall}>{t("卸载")}</button>}
        {catalogPluginSkill ? <button type="button" className="plugin-primary-button" disabled={pending || catalogPluginSkill.installed || Boolean(catalogPluginSkill.installDisabled)} onClick={catalogPluginSkill.onInstall}>{catalogPluginSkill.installed ? t("已安装") : t("安装")}</button>
        : publicPreview ? <button type="button" className="plugin-primary-button" disabled={pending || publicPreview.installed} onClick={publicPreview.onInstall}>{publicPreview.installed ? t("已安装") : t("安装")}</button>
        : readOnly ? <button type="button" className="plugin-primary-button" onClick={onClose}>{t("关闭")}</button>
        : <button type="button" className="plugin-primary-button" disabled={!skill.enabled || skill.user_invocable === false || pending} onClick={onTry}>{t("立即试用")}</button>}</footer>
      {!readOnly && menu && <ContextMenu position={{ x: 0, y: 0 }} anchor={menu} onClose={() => setMenu(null)} ariaLabel={t("技能更多操作")} items={[
        { label: t("打开"), disabled: !canOpen, onClick: onOpen },
        { label: formatMessage(skillRevealMessage()), disabled: !canReveal, onClick: onReveal },
        { label: t("复制技能 Markdown"), disabled: detail === null, onClick: () => void copyText(detail!.raw_content, "SKILL.md", t("已复制 SKILL.md")) },
      ]} />}
    </div>
  </div>, document.body);
}
