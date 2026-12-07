import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { setGitBasedReviewEnabled, validateGitBranchPrefix, type GitPreferences } from "../protocol/git-preferences";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { GitInstructionField } from "./GitInstructionField";
import "./GitPreferencesSettings.css";

export function GitPreferencesSettings({ active = true, searchTarget }: { active?: boolean; searchTarget?: string }) {
  const { t } = useI18n();
  const showGitBasedReview = Boolean(searchTarget && /变更审查|git_based_review|git-based|review/i.test(searchTarget));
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
    if (fields.some(field => pendingFields.current.has(field))) return false;
    fields.forEach(field => pendingFields.current.add(field));
    setSaving(new Set(pendingFields.current));
    readOperation.current?.abort();
    setError("");
    try {
      const response = await fetchWithTimeout(new URL("/api/settings/git", apiBase()), {
        method: "PUT", headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify(updates),
      });
      if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      savedRevision.current += 1;
      // Each response acknowledges one setting patch. Replacing the complete
      // form with that response can undo another instruction field's newer save.
      setPreferences((current) => ({ ...current!, ...updates }));
      if ("branch_prefix" in updates) setPrefix((draft) => draft === updates.branch_prefix ? null : draft);
      if ("git_based_review" in updates && typeof updates.git_based_review === "boolean") {
        setGitBasedReviewEnabled(updates.git_based_review);
      }
      if ("branch_prefix" in updates || "always_force_push" in updates || "create_draft_pull_requests" in updates || "git_based_review" in updates) window.dispatchEvent(new Event("minicode-git-preferences-changed"));
      return true;
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); return false; }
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
      <div className="settings-row settings-row-compact"><div className="settings-row-copy"><div className="settings-row-title">{t("分支前缀")}</div>
        <div className="settings-row-description">{t("MiniCode 创建新分支时使用的前缀")}</div></div>
        <div className="settings-row-control"><input className="settings-git-prefix" aria-label={t("分支前缀")} aria-invalid={prefixInvalid} placeholder="codex/" value={prefix ?? preferences?.branch_prefix ?? ""} disabled={!preferences || saving.has("branch_prefix")}
          onChange={(event) => { setPrefix(event.target.value); setPrefixError(""); }} onBlur={savePrefix} onKeyDown={(event) => {
            if (isImeComposingEvent(event)) return;
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { event.preventDefault(); savePrefix(); }
          }} /></div></div>
      <div className="settings-row settings-row-compact"><div className="settings-row-copy"><div className="settings-row-title">{t("Pull Request 合并方式")}</div>
        <div className="settings-row-description">{t("选择 MiniCode 合并 Pull Request 的方式")}</div></div>
        <div className="settings-row-control"><div role="group" aria-label={t("Pull Request 合并方式")} className="settings-git-segments">
          {([['merge', t("合并")], ['squash', t("压缩合并")]] as const).map(([method, label]) => <button type="button" key={method}
            aria-pressed={preferences?.pull_request_merge_method === method} disabled={!preferences || saving.has("pull_request_merge_method")}
            onClick={() => { if (preferences?.pull_request_merge_method !== method) void save({ pull_request_merge_method: method }); }}>{label}</button>)}
        </div></div></div>
      <div className="settings-row settings-row-compact"><div className="settings-row-copy"><div className="settings-row-title">{t("始终强制推送")}</div>
        <div className="settings-row-description">{t("从 MiniCode 推送时使用 --force-with-lease")}</div></div>
        <div className="settings-row-control"><button type="button" className="settings-toggle" role="switch" aria-label={t("始终强制推送")} aria-checked={preferences?.always_force_push ?? false} data-active={preferences?.always_force_push ?? false} disabled={!preferences || saving.has("always_force_push")}
          onClick={() => void save({ always_force_push: !preferences!.always_force_push })}><span /></button></div></div>
      <div className="settings-row settings-row-compact"><div className="settings-row-copy"><div className="settings-row-title">{t("创建草稿 Pull Request")}</div>
        <div className="settings-row-description">{t("从 MiniCode 创建 PR 时默认使用草稿")}</div></div>
        <div className="settings-row-control"><button type="button" className="settings-toggle" role="switch" aria-label={t("创建草稿 Pull Request")} aria-checked={preferences?.create_draft_pull_requests ?? true} data-active={preferences?.create_draft_pull_requests ?? true} disabled={!preferences || saving.has("create_draft_pull_requests")}
          onClick={() => void save({ create_draft_pull_requests: !preferences!.create_draft_pull_requests })}><span /></button></div></div>
      <div className="settings-row settings-row-compact"><div className="settings-row-copy"><div className="settings-row-title">{t("审查结果呈现方式")}</div>
        <div className="settings-row-description">{t("尽可能在当前聊天中启动 /review，或启动单独的审查聊天")}</div></div>
        <div className="settings-row-control"><div role="group" aria-label={t("审查结果呈现方式")} className="settings-git-segments">
          {([['inline', t("内联")], ['detached', t("单独")]] as const).map(([delivery, label]) => <button type="button" key={delivery}
            aria-pressed={preferences?.review_delivery === delivery} disabled={!preferences || saving.has("review_delivery")}
            onClick={() => { if (preferences?.review_delivery !== delivery) void save({ review_delivery: delivery }); }}>{label}</button>)}
        </div></div></div>
      {showGitBasedReview && (
        <div className="settings-row settings-row-compact"><div className="settings-row-copy"><div className="settings-row-title">{t("基于 Git 的变更审查")}</div>
          <div className="settings-row-description">{t("关闭后不在变更列表后台轮询 Git，仅展示当前或最近一轮修改")}</div></div>
          <div className="settings-row-control"><button type="button" className="settings-toggle" role="switch" aria-label={t("基于 Git 的变更审查")} aria-checked={preferences?.git_based_review ?? true} data-active={preferences?.git_based_review ?? true} disabled={!preferences || saving.has("git_based_review")}
            onClick={() => void save({ git_based_review: !(preferences?.git_based_review ?? true) })}><span /></button></div></div>
      )}
    </div>
    {activeError && <p className="settings-inline-error" role="alert">{activeError}</p>}
  </section>
    {preferences && <>
      <GitInstructionField field="commit_instructions" title={t("提交指令")} subtitle={t("添加到提交说明生成提示词中")} placeholder={t("添加提交说明指引…")} value={preferences.commit_instructions} onSave={save} />
      <GitInstructionField field="pull_request_instructions" title={t("Pull Request 指令")} subtitle={t("添加到 PR 标题和说明生成提示词中")} placeholder={t("添加 Pull Request 指引…")} value={preferences.pull_request_instructions} onSave={save} />
    </>}
  </div>;
}
