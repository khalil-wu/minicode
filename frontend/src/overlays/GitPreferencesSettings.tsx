import { useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { Tip } from "../components/Tooltip";
import { useI18n } from "../i18n";
import { MenuControlSourceIcon } from "../lib/menu-control-source-icons";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { setGitBasedReviewEnabled, validateGitBranchPrefix, type GitPreferences } from "../protocol/git-preferences";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { GitInstructionField } from "./GitInstructionField";
import { pushToast } from "./ToastContainer";
import "./GitPreferencesSettings.css";

// 49173 webview 421309.ab7384f36e.js, kMVD.E/P/z and xgwy.x.
type GitMessage = readonly [id: string, english: string, chinese: string];
const instructionsError: GitMessage = ["settings.git.instructions.autoSave.error", "Failed to save instructions", "未能保存说明"];
const saveErrors: Record<keyof GitPreferences, GitMessage> = {
  branch_prefix: ["settings.git.branchPrefix.save.error", "Failed to save branch prefix", "保存分支前缀失败"],
  always_force_push: ["settings.git.forcePush.save.error", "Failed to save force push setting", "无法保存强制推送设置"],
  create_draft_pull_requests: ["settings.git.createDraftPullRequest.save.error", "Failed to save the draft pull request setting. Try again.", "未成功保存草稿 Pull Request 设置。请重试。"],
  pull_request_merge_method: ["settings.git.pullRequestMergeMethod.save.error", "Failed to save the pull request merge method. Try again.", "未成功保存 Pull Request 合并方法。请重试。"],
  git_based_review: ["settings.git.reviewMode.saveError", "Could not save Git diff setting", "无法保存 Git 差异对比设置"],
  review_delivery: ["settings.general.reviewDelivery.saveError", "Could not save review delivery preference", "代码审查呈现方式的偏好设置保存失败"],
  commit_instructions: instructionsError,
  pull_request_instructions: instructionsError,
};

// kMVD.L keeps a separate deadline for each control. A second mutation
// clears its own feedback immediately, even while the first timer is live.
function GitSavedControl({ active, label, savedUntil, setSavedUntil, children }: {
  active: boolean; label: string; savedUntil: number | null;
  setSavedUntil: Dispatch<SetStateAction<number | null>>; children: ReactNode;
}) {
  const { t } = useI18n();
  useEffect(() => {
    if (savedUntil === null) return;
    const timer = window.setTimeout(() => setSavedUntil(current => current === savedUntil ? null : current),
      Math.max(0, savedUntil - performance.now()));
    return () => window.clearTimeout(timer);
  }, [savedUntil, setSavedUntil]);
  const visible = active && savedUntil !== null;
  const saved = t("已保存");
  return <Tip open={visible} side="top" sideOffset={6} contentClassName="settings-git-saved-tooltip"
    content={<span className="settings-git-saved-content"><MenuControlSourceIcon icon="check" />{saved}</span>}>
    <div className="settings-git-saved-control">
      <span className="settings-git-status" role="status" aria-label={label}>{visible && saved}</span>
      {children}
    </div>
  </Tip>;
}

export function GitPreferencesSettings({ active = true }: { active?: boolean }) {
  const { t, locale, formatMessage } = useI18n();
  const message = ([id, english, chinese]: GitMessage) =>
    formatMessage({ id, defaultMessage: locale === "zh-CN" ? chinese : english });
  const mergeLabel = formatMessage({ id: "settings.git.pullRequestMergeMethod.label" });
  const draftLabel = formatMessage({ id: "settings.git.createDraftPullRequest.label" });
  const [mergeSavedUntil, setMergeSavedUntil] = useState<number | null>(null);
  const [draftSavedUntil, setDraftSavedUntil] = useState<number | null>(null);
  const [preferences, setPreferences] = useState<GitPreferences | null>(null);
  const [prefix, setPrefix] = useState<string | null>(null);
  const [saving, setSaving] = useState<Set<keyof GitPreferences>>(new Set());
  const pendingFields = useRef(new Set<keyof GitPreferences>());
  const readOperation = useRef<AbortController | null>(null);
  const [error, setError] = useState("");
  const [prefixError, setPrefixError] = useState("");
  const savedRevision = useRef(0);
  useEffect(() => {
    if (!active) return;
    const controller = readOperation.current = new AbortController();
    const revision = savedRevision.current;
    void fetchWithTimeout(new URL("/api/settings/git", apiBase()), { headers: authHeaders(), signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
        return response.json() as Promise<GitPreferences>;
      }).then((next) => {
        if (!controller.signal.aborted && revision === savedRevision.current) {
          setError("");
          setPreferences(next);
          if (typeof next.git_based_review === "boolean") {
            setGitBasedReviewEnabled(next.git_based_review);
          }
        }
      })
      .catch((reason) => { if (!controller.signal.aborted && revision === savedRevision.current) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => controller.abort();
  }, [active]);
  const save = async (updates: Partial<GitPreferences>) => {
    const fields = Object.keys(updates) as (keyof GitPreferences)[];
    if (!fields.length || fields.some(field => pendingFields.current.has(field))) return false;
    const feedback = fields[0] === "pull_request_merge_method" ? setMergeSavedUntil
      : fields[0] === "create_draft_pull_requests" ? setDraftSavedUntil : undefined;
    feedback?.(null);
    fields.forEach(field => pendingFields.current.add(field));
    setSaving(new Set(pendingFields.current));
    readOperation.current?.abort();
    setError("");
    try {
      const response = await fetchWithTimeout(new URL("/api/settings/git", apiBase()), {
        method: "PUT", headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify(updates),
      });
      if (!response.ok) throw new Error(response.statusText);
      const confirmed = await response.json() as GitPreferences;
      if (!fields.every(key => confirmed?.[key] === updates[key])) throw new Error("Unconfirmed Git preference");
      savedRevision.current += 1;
      // Each response acknowledges one setting patch. Replacing the complete
      // form with that response can undo another instruction field's newer save.
      setPreferences((current) => ({ ...current!, ...updates }));
      if ("branch_prefix" in updates) setPrefix((draft) => draft === updates.branch_prefix ? null : draft);
      if ("git_based_review" in updates && typeof updates.git_based_review === "boolean") {
        setGitBasedReviewEnabled(updates.git_based_review);
      }
      if ("branch_prefix" in updates || "always_force_push" in updates || "create_draft_pull_requests" in updates || "git_based_review" in updates) window.dispatchEvent(new Event("minicode-git-preferences-changed"));
      feedback?.(performance.now() + 3000);
      if ("branch_prefix" in updates) {
        pushToast(message(["settings.git.branchPrefix.save.success", "Saved branch prefix", "已保存分支前缀"]), "success");
      }
      if ("always_force_push" in updates) {
        pushToast(message(updates.always_force_push
          ? ["settings.git.forcePush.save.enabled", "Always force push enabled", "始终强制推送已启用"]
          : ["settings.git.forcePush.save.disabled", "Always force push disabled", "始终强制推送已禁用"]), "success");
      }
      return true;
    } catch {
      pushToast(message(saveErrors[fields[0]]), "error");
      return false;
    }
    finally {
      fields.forEach(field => pendingFields.current.delete(field));
      setSaving(new Set(pendingFields.current));
    }
  };
  const savePrefix = () => {
    if (prefix === null || pendingFields.current.has("branch_prefix")) return;
    if (validateGitBranchPrefix(prefix)) {
      setPrefixError(t("分支前缀无法生成有效的 Git 分支名。不能包含空格、连续点（..）、连续斜杠（//）、.lock 段或 Git 保留字符。"));
      return;
    }
    setPrefixError("");
    if (prefix !== preferences?.branch_prefix) void save({ branch_prefix: prefix });
  };
  const loadedPrefixInvalid = Boolean(preferences && prefix === null && validateGitBranchPrefix(preferences.branch_prefix));
  const prefixInvalid = Boolean(prefixError) || loadedPrefixInvalid;
  const activeError = prefixError || error || (loadedPrefixInvalid ? t("分支前缀无法生成有效的 Git 分支名。不能包含空格、连续点（..）、连续斜杠（//）、.lock 段或 Git 保留字符。") : "");
  return <div className="settings-git-groups"><section className="settings-group settings-git-preferences" aria-label={t("Git 偏好")}>
    <div className="settings-card">
      {typeof preferences?.git_based_review === "boolean" && (
        <div className="settings-row settings-row-compact"><div className="settings-row-copy"><div className="settings-row-title">{t("基于 Git 的审查")}</div>
          <div className="settings-row-description">{t("关闭时，“更改”面板仅显示“最近一轮”，且不会在后台执行 Git 操作")}</div></div>
          <div className="settings-row-control"><button type="button" className="settings-toggle" role="switch" aria-label={t("基于 Git 的审查")} aria-checked={preferences.git_based_review} data-active={preferences.git_based_review} disabled={saving.has("git_based_review")}
            onClick={() => void save({ git_based_review: !preferences.git_based_review })}><span /></button></div></div>
      )}
      <div className="settings-row settings-row-compact"><div className="settings-row-copy"><div className="settings-row-title">{t("分支前缀")}</div>
        <div className="settings-row-description">{t("MiniCode 创建新分支时使用的前缀")}</div></div>
        <div className="settings-row-control"><input className="settings-git-prefix" aria-label={t("分支前缀")} aria-invalid={prefixInvalid} placeholder="codex/" value={prefix ?? preferences?.branch_prefix ?? ""} disabled={!preferences || saving.has("branch_prefix")}
          onChange={(event) => { setPrefix(event.target.value); setPrefixError(""); }} onBlur={savePrefix} onKeyDown={(event) => {
            if (isImeComposingEvent(event)) return;
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { event.preventDefault(); savePrefix(); }
          }} /></div></div>
      <div className="settings-row settings-row-compact"><div className="settings-row-copy"><div className="settings-row-title">{mergeLabel}</div>
        <div className="settings-row-description">{t("选择 MiniCode 合并 Pull Request 的方式")}</div></div>
        <div className="settings-row-control">
          <GitSavedControl active={active} label={mergeLabel} savedUntil={mergeSavedUntil} setSavedUntil={setMergeSavedUntil}>
            <div role="group" aria-label={mergeLabel} className="settings-git-segments">
              {([['merge', t("合并")], ['squash', t("压缩合并")]] as const).map(([method, label]) => <button type="button" key={method}
                aria-pressed={preferences?.pull_request_merge_method === method} disabled={!preferences || saving.has("pull_request_merge_method")}
                onClick={() => { if (preferences?.pull_request_merge_method !== method) void save({ pull_request_merge_method: method }); }}>{label}</button>)}
            </div>
          </GitSavedControl>
        </div></div>
      <div className="settings-row settings-row-compact"><div className="settings-row-copy"><div className="settings-row-title">{t("始终强制推送")}</div>
        <div className="settings-row-description">{t("从 MiniCode 推送时使用 --force-with-lease")}</div></div>
        <div className="settings-row-control"><button type="button" className="settings-toggle" role="switch" aria-label={t("始终强制推送")} aria-checked={preferences?.always_force_push ?? false} data-active={preferences?.always_force_push ?? false} disabled={!preferences || saving.has("always_force_push")}
          onClick={() => void save({ always_force_push: !preferences!.always_force_push })}><span /></button></div></div>
      <div className="settings-row settings-row-compact"><div className="settings-row-copy"><div className="settings-row-title">{draftLabel}</div>
        <div className="settings-row-description">{message(["settings.git.createDraftPullRequest.description", "Use draft pull requests by default when creating PRs from MiniCode", "从 MiniCode 创建 PR 时默认使用草稿 Pull Request"])}</div></div>
        <div className="settings-row-control">
          <GitSavedControl active={active} label={draftLabel} savedUntil={draftSavedUntil} setSavedUntil={setDraftSavedUntil}>
            <button type="button" className="settings-toggle" role="switch" aria-label={draftLabel} aria-checked={preferences?.create_draft_pull_requests ?? true} data-active={preferences?.create_draft_pull_requests ?? true} disabled={!preferences || saving.has("create_draft_pull_requests")}
              onClick={() => void save({ create_draft_pull_requests: !preferences!.create_draft_pull_requests })}><span /></button>
          </GitSavedControl>
        </div></div>
      <div className="settings-row settings-row-compact"><div className="settings-row-copy"><div className="settings-row-title">{t("审查结果呈现方式")}</div>
        <div className="settings-row-description">{t("尽可能在当前聊天中启动 /review，或启动单独的审查聊天")}</div></div>
        <div className="settings-row-control"><div role="group" aria-label={t("审查结果呈现方式")} className="settings-git-segments">
          {([['inline', t("内联")], ['detached', t("单独")]] as const).map(([delivery, label]) => <button type="button" key={delivery}
            aria-pressed={preferences?.review_delivery === delivery} disabled={!preferences || saving.has("review_delivery")}
            onClick={() => { if (preferences?.review_delivery !== delivery) void save({ review_delivery: delivery }); }}>{label}</button>)}
        </div></div></div>
    </div>
    {activeError && <p className="settings-inline-error" role="alert">{activeError}</p>}
  </section>
    {preferences && <>
      <GitInstructionField field="commit_instructions" title={t("提交指令")} subtitle={t("添加到提交说明生成提示词中")} placeholder={t("添加提交说明指引…")} value={preferences.commit_instructions} onSave={save} />
      <GitInstructionField field="pull_request_instructions" title={t("Pull Request 指令")} subtitle={t("添加到 PR 标题和说明生成提示词中")} placeholder={t("添加 Pull Request 指引…")} value={preferences.pull_request_instructions} onSave={save} />
    </>}
  </div>;
}
