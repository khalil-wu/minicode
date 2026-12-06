import { useI18n } from "../i18n";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { ArrowLeft, AlertTriangle, LoaderCircle } from "../lib/icons";
import { SelectMenu } from "../components/SelectMenu";
import { SettingsHostIcon } from "./SettingsHostIcon";
import { pushToast } from "./ToastContainer";
import { Section } from "./settingsShared";
import { showConfirm } from "./DialogService";
import { type MemorySettingsPayload, type MemorySettingsUpdate, type PersonalizationPayload } from "../protocol/memory-settings";
import { settingsRequest } from "../protocol/settings-host";
import { useSettingsHost } from "../hooks/useSettingsHost";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import "./PersonalizationTab.css";

type InstructionsState = { payload?: PersonalizationPayload; draft?: string; loading?: boolean; saving?: boolean; loadError?: string; saveError?: string };
type MemoryState = { payload?: MemorySettingsPayload; loading?: boolean; pending?: boolean; loadError?: string; error?: string; resetting?: boolean };
const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

function renderInstructionsPreview(markdown: string, emptyText: string) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  if (!markdown.trim()) {
    return <p style={{ color: "var(--text-muted)", margin: 0 }}>{emptyText}</p>;
  }
  const nodes: React.ReactNode[] = [];
  let inCode = false;
  let codeLines: string[] = [];
  let listItems: string[] = [];
  const flushList = (key: string) => {
    if (listItems.length === 0) return;
    nodes.push(
      <ul key={key} style={{ margin: "6px 0", paddingLeft: 20 }}>
        {listItems.map((item, idx) => <li key={idx}>{item}</li>)}
      </ul>,
    );
    listItems = [];
  };
  lines.forEach((rawLine, index) => {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```")) {
      flushList(`list-before-code-${index}`);
      if (inCode) {
        nodes.push(
          <pre key={`code-${index}`} style={{ padding: "8px 10px", borderRadius: 6, background: "var(--surface-soft)", overflowX: "auto", fontSize: 12 }}>
            <code>{codeLines.join("\n")}</code>
          </pre>,
        );
        codeLines = [];
        inCode = false;
      } else {
        inCode = true;
      }
      return;
    }
    if (inCode) {
      codeLines.push(rawLine);
      return;
    }
    if (!trimmed) {
      flushList(`list-blank-${index}`);
      return;
    }
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      flushList(`list-heading-${index}`);
      const level = headingMatch[1].length;
      const fontSize = level === 1 ? 18 : level === 2 ? 15 : 13;
      nodes.push(<div key={`h-${index}`} style={{ fontWeight: 600, fontSize, margin: "8px 0 4px" }}>{headingMatch[2]}</div>);
      return;
    }
    const listMatch = trimmed.match(/^[-*+]\s+(.+)$/);
    if (listMatch) {
      listItems.push(listMatch[1]);
      return;
    }
    flushList(`list-para-${index}`);
    nodes.push(<p key={`p-${index}`} style={{ margin: "4px 0", lineHeight: 1.55 }}>{rawLine}</p>);
  });
  flushList("list-end");
  if (inCode && codeLines.length > 0) {
    nodes.push(
      <pre key="code-unclosed" style={{ padding: "8px 10px", borderRadius: 6, background: "var(--surface-soft)", overflowX: "auto", fontSize: 12 }}>
        <code>{codeLines.join("\n")}</code>
      </pre>,
    );
  }
  return nodes;
}

export const PersonalizationTab = ({ active = true }: { active?: boolean }) => {
  const { t: tr, locale } = useI18n();
  const { selectedHost, hostId, hosts, error: hostError, selectHost, loadHosts } = useSettingsHost(active);
  const currentHost = useRef(hostId);
  currentHost.current = hostId;
  const [memories, setMemories] = useState<Record<string, MemoryState>>({});
  const memoryEpoch = useRef<Record<string, number>>({});
  const [instructions, setInstructions] = useState<Record<string, InstructionsState>>({});
  const instructionEpoch = useRef<Record<string, number>>({});
  const [editingInstructions, setEditingInstructions] = useState(false);
  const [editorMode, setEditorMode] = useState<"source" | "preview">("source");
  const editButtonRef = useRef<HTMLButtonElement | null>(null);
  const restoreEditFocusRef = useRef(false);
  useLayoutEffect(() => {
    if (!active || editingInstructions || !restoreEditFocusRef.current) return;
    restoreEditFocusRef.current = false;
    editButtonRef.current?.focus();
  }, [active, editingInstructions]);
  const memory = memories[hostId] ?? {};
  const editor = instructions[hostId] ?? {};
  const contents = editor.draft ?? editor.payload?.instructions ?? "";
  const dirty = editor.payload !== undefined && editor.draft !== undefined && editor.draft !== editor.payload.instructions;
  const patchMemory = (id: string, patch: Partial<MemoryState>) => setMemories(current => ({ ...current, [id]: { ...current[id], ...patch } }));
  const patchInstructions = (id: string, patch: Partial<InstructionsState>) => setInstructions(current => ({ ...current, [id]: { ...current[id], ...patch } }));

  const loadMemory = useCallback(async (id: string) => {
    const epoch = (memoryEpoch.current[id] ?? 0) + 1;
    memoryEpoch.current[id] = epoch;
    patchMemory(id, { loading: true, loadError: "", error: "" });
    try {
      const payload = await settingsRequest<MemorySettingsPayload>(id, "read-memory");
      if (memoryEpoch.current[id] === epoch) patchMemory(id, { payload });
    } catch (error) {
      if (memoryEpoch.current[id] === epoch) patchMemory(id, { loadError: errorMessage(error) });
    } finally {
      if (memoryEpoch.current[id] === epoch) patchMemory(id, { loading: false });
    }
  }, []);
  useEffect(() => { if (active) void loadMemory(hostId); }, [active, hostId, loadMemory]);

  const loadInstructions = useCallback(async (id: string) => {
    const epoch = (instructionEpoch.current[id] ?? 0) + 1;
    instructionEpoch.current[id] = epoch;
    patchInstructions(id, { loading: true, loadError: "" });
    try {
      const payload = await settingsRequest<PersonalizationPayload>(id, "read-instructions");
      if (instructionEpoch.current[id] === epoch) patchInstructions(id, { payload });
    } catch (error) {
      if (instructionEpoch.current[id] === epoch) patchInstructions(id, { loadError: errorMessage(error) });
    } finally {
      if (instructionEpoch.current[id] === epoch) patchInstructions(id, { loading: false });
    }
  }, []);
  useEffect(() => { if (active && !editor.saving) void loadInstructions(hostId); }, [active, editingInstructions, hostId, editor.saving, loadInstructions]);
  const closeInstructions = () => {
    patchInstructions(hostId, { draft: undefined, saveError: "" });
    setEditorMode("source");
    restoreEditFocusRef.current = true;
    setEditingInstructions(false);
  };
  const backToPersonalization = async () => {
    if (editor.saving) return;
    if (dirty && !await showConfirm({ title: tr("放弃未保存的更改？"), message: tr("返回后将放弃对自定义指令的更改。"), confirmLabel: tr("放弃更改"), cancelLabel: tr("继续编辑") })) return;
    closeInstructions();
  };
  const save = async () => {
    if (!dirty || editor.saving) return;
    const owner = hostId, submitted = contents;
    instructionEpoch.current[owner] = (instructionEpoch.current[owner] ?? 0) + 1;
    patchInstructions(owner, { loading: false, saving: true, saveError: "" });
    try {
      const payload = await settingsRequest<PersonalizationPayload>(owner, "update-instructions", { instructions: submitted });
      patchInstructions(owner, { payload, draft: undefined });
      if (currentHost.current === owner) { restoreEditFocusRef.current = true; setEditingInstructions(false); pushToast(tr("自定义指令已保存"), "success"); }
    } catch (error) {
      console.error("[personalization] instructions_save_failed", { hostId: owner, error });
      const localizedError = tr("无法保存自定义指令");
      patchInstructions(owner, { saveError: localizedError });
      if (currentHost.current === owner) pushToast(localizedError, "error");
    } finally { patchInstructions(owner, { saving: false }); }
  };
  const onEditorKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!active || isImeComposingEvent(event) || !(event.metaKey || event.ctrlKey) || !["s", "Enter"].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation(); void save();
  };
  const updateMemory = async (updates: MemorySettingsUpdate) => {
    const owner = hostId;
    memoryEpoch.current[owner] = (memoryEpoch.current[owner] ?? 0) + 1;
    patchMemory(owner, { pending: true, loading: false, error: "" });
    try {
      const payload = await settingsRequest<MemorySettingsPayload>(owner, "update-memory", updates);
      // Revisiting this host may have started another read while the write
      // was pending. Its older snapshot must not replace the saved value.
      memoryEpoch.current[owner] = (memoryEpoch.current[owner] ?? 0) + 1;
      patchMemory(owner, { payload, loading: false, loadError: "" });
    }
    catch (error) { patchMemory(owner, { error: errorMessage(error) }); }
    finally { patchMemory(owner, { pending: false }); }
  };
  const resetMemory = async () => {
    const owner = hostId;
    const ownerDisplayName = selectedHost.displayName;
    await showConfirm({
      title: tr("删除全部 MiniCode 记忆？"),
      message: tr("这会删除 {v0} 上的全部 MiniCode 记忆。", { v0: ownerDisplayName }),
      confirmLabel: tr("删除"),
      cancelLabel: tr("取消"),
      danger: true,
      onConfirm: async () => {
        patchMemory(owner, { resetting: true, error: "" });
        try {
          await settingsRequest(owner, "reset-memory", { confirmed: true });
          if (currentHost.current === owner) pushToast(tr("MiniCode 记忆已删除"), "success");
        } catch (error) {
          console.error("[personalization] memory_reset_failed", { hostId: owner, error });
          return tr("无法删除 MiniCode 记忆");
        } finally {
          patchMemory(owner, { resetting: false });
        }
      },
    });
  };

  const isEn = locale === "en-US";
  const overrideActive = Boolean(editor.payload?.hasOverride || editor.payload?.has_override || editor.payload?.override_active);
  const overridePath = editor.payload?.overridePath || editor.payload?.override_path || "";
  const overrideWarningBanner = overrideActive ? (
    <div
      className="personalization-editor-error"
      role="alert"
      data-testid="personalization-override-warning"
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 8,
        padding: "8px 12px",
        borderRadius: "var(--radius-md, 8px)",
        background: "color-mix(in oklch, var(--state-warning, #f59e0b) 12%, var(--surface-elevated))",
        border: "1px solid color-mix(in oklch, var(--state-warning, #f59e0b) 35%, var(--border-subtle))",
        marginBottom: 10,
        fontSize: 12,
      }}
    >
      <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} aria-hidden="true" />
      <span>
        {isEn
          ? `AGENTS.override.md is active (${overridePath || "$HOME/AGENTS.override.md"}) and takes precedence over AGENTS.md. Edits to AGENTS.md will not apply until the override file is removed.`
          : `检测到用户覆盖文件 ${overridePath || "$HOME/AGENTS.override.md"} 正在生效并优先于 AGENTS.md。移除覆盖文件前，对 AGENTS.md 的更改不会覆盖它。`}
      </span>
    </div>
  ) : null;

  if (editingInstructions) return <section className="personalization-instructions-page" aria-labelledby="personalization-instructions-title" onKeyDown={onEditorKeyDown}>
    <header className="settings-page-heading personalization-editor-heading">
      <button type="button" className="personalization-back" onClick={() => void backToPersonalization()} disabled={editor.saving}><ArrowLeft aria-hidden="true" />{tr("返回")}</button>
      <div className="personalization-editor-actions">
        <button type="button" className="settings-action-button" onClick={() => void backToPersonalization()} disabled={editor.saving}>{tr("取消")}</button>
        <button type="button" className="settings-action-button" data-primary="true" onClick={() => void save()} disabled={!dirty || editor.saving}>{editor.saving && <LoaderCircle className="settings-spin" aria-hidden="true" />}{editor.saving ? tr("保存中") : tr("保存")}</button>
      </div>
      <h2 id="personalization-instructions-title">{tr("自定义指令")}</h2>
      <p>{editor.payload ? tr("编辑 {v0} 上的 {v1}。项目指令也可能适用。", { v0: selectedHost.displayName, v1: editor.payload.path.split(/[\\/]/).pop()! }) : tr("编辑所选电脑上的自定义指令，项目指令也可能适用。")}</p>
    </header>
    {overrideWarningBanner}
    {editor.loadError && <div className="personalization-editor-error" role="alert"><span>{tr("自定义指令暂时不可用")}：{editor.loadError}</span><button type="button" className="settings-action-button" onClick={() => void loadInstructions(hostId)} disabled={editor.loading || editor.saving}>{tr("重试")}</button></div>}
    {editor.loading && !editor.payload ? <div className="personalization-loading" role="status"><LoaderCircle className="settings-spin" aria-hidden="true" />{tr("正在读取指令…")}</div>
      : editor.payload && <>
        <div role="tablist" aria-label={isEn ? "Instructions view mode" : "自定义指令视图模式"} data-testid="personalization-editor-tabs" style={{ display: "inline-flex", gap: 4, marginBottom: 8 }}>
          <button
            type="button"
            role="tab"
            aria-selected={editorMode === "source"}
            className="settings-action-button"
            data-primary={editorMode === "source" ? "true" : undefined}
            onClick={() => setEditorMode("source")}
          >
            {isEn ? "Source" : "源码"}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={editorMode === "preview"}
            className="settings-action-button"
            data-primary={editorMode === "preview" ? "true" : undefined}
            onClick={() => setEditorMode("preview")}
          >
            {isEn ? "Preview" : "预览"}
          </button>
        </div>
        {editorMode === "source" ? (
          <textarea className="personalization-instructions-input" aria-label={tr("自定义指令")} value={contents} onChange={event => patchInstructions(hostId, { draft: event.target.value, saveError: "" })} rows={13} spellCheck={false} disabled={editor.saving} placeholder={tr("添加自定义指令…")} autoFocus />
        ) : (
          <div
            role="region"
            aria-label={isEn ? "Markdown preview" : "Markdown 预览"}
            data-testid="personalization-instructions-preview"
            className="personalization-instructions-input"
            style={{ minHeight: 220, overflowY: "auto", padding: "12px 14px", whiteSpace: "normal" }}
          >
            {renderInstructionsPreview(contents, isEn ? "No custom instructions yet." : "暂无自定义指令内容。")}
          </div>
        )}
      </>}
    {editor.saveError && <p className="personalization-inline-error" role="alert">{editor.saveError}</p>}
  </section>;

  const payload = memory.payload;
  const lockedFields = Array.isArray(payload?.locked_fields) ? payload.locked_fields : [];
  const memoriesConfig = payload?.memories;
  const enabled = payload?.feature_enabled === true && Boolean(memoriesConfig?.generate_memories) && Boolean(memoriesConfig?.use_memories);
  const busy = memory.loading || memory.pending || memory.resetting;
  return <div className="personalization-tab">
    <section className="settings-section personalization-memory-section">
      <header className="settings-section-heading-row personalization-memory-heading">
        <div className="personalization-memory-heading-copy">
          <div className="settings-section-title">{tr("MiniCode 记忆")}</div>
          <p className="settings-section-description">{tr("配置 MiniCode 在 {v0} 上管理记忆的方式。", { v0: selectedHost.displayName })}{" "}<a className="personalization-memory-learn-more" href="https://developers.openai.com/codex/memories" target="_blank" rel="noreferrer">{tr("了解更多")}</a></p>
        </div>
        <SelectMenu className="settings-select personalization-host-selector" ariaLabel={tr("选择记忆主机")}
          value={hostId} align="end" menuWidth={240} sideOffset={6} menuTitle={tr("主机")} optionListMaxHeight={160}
          disabled={!active} onOpen={() => { void loadHosts(); }} onValueChange={selectHost}
          renderOptionIcon={value => <SettingsHostIcon host={hosts.find(host => host.id === value)!} />}>
          {hosts.map(host => <option key={host.id} value={host.id}>{host.kind === "local" ? tr("本地主机") : host.displayName}</option>)}
        </SelectMenu>
      </header>
      {hostError && <p role="alert" className="personalization-inline-error">{hostError}</p>}
      {!payload && memory.loading && <div className="personalization-loading" role="status"><LoaderCircle className="settings-spin" aria-hidden="true" />{tr("正在读取记忆设置…")}</div>}
      {memory.loadError && <div className="personalization-editor-error" role="alert"><span>{memory.loadError}</span><button type="button" className="settings-action-button" onClick={() => void loadMemory(hostId)} disabled={busy}>{tr("重试")}</button></div>}
      {memory.error && <p className="personalization-inline-error" role="alert">{memory.error}</p>}
      {payload && memoriesConfig && !memory.loadError && <div className="personalization-memory-card">
        <div className="personalization-memory-row"><div className="settings-row-copy"><div className="settings-row-title">{tr("启用 MiniCode 记忆功能")}</div><div className="settings-row-description">{tr("根据 {v0} 上的聊天创建记忆，并使用这些记忆为今后在 {v0} 上的聊天提供个性化体验。", { v0: selectedHost.displayName })}</div></div>
          <button type="button" className="settings-toggle" role="switch" aria-label={tr("启用 MiniCode 记忆")} aria-checked={enabled} data-active={enabled} disabled={busy || payload.feature_locked || lockedFields.some(field => field === "generate_memories" || field === "use_memories")} onClick={() => void updateMemory({ enabled: !enabled })}><span /></button></div>
        <div className="personalization-memory-row"><div className="settings-row-copy"><div className="settings-row-title">{tr("允许从使用工具的聊天中生成记忆")}</div><div className="settings-row-description">{tr("从使用过 MCP 工具或网页搜索的聊天生成记忆")}</div></div>
          <button type="button" className="settings-toggle" role="switch" aria-label={tr("允许从使用工具的聊天中生成记忆")} aria-checked={!memoriesConfig.disable_on_external_context} data-active={!memoriesConfig.disable_on_external_context} disabled={busy || !payload.feature_enabled || lockedFields.includes("disable_on_external_context")} onClick={() => void updateMemory({ disable_on_external_context: !memoriesConfig.disable_on_external_context })}><span /></button></div>
        <div className="personalization-memory-row"><div className="settings-row-copy"><div className="settings-row-title">{tr("删除 MiniCode 记忆")}</div><div className="settings-row-description">{tr("删除 {v0} 上的全部 MiniCode 记忆", { v0: selectedHost.displayName })}</div></div><button type="button" className="settings-action-button" data-danger="true" disabled={busy} onClick={() => void resetMemory()}>{memory.resetting && <LoaderCircle className="settings-spin" aria-hidden="true" />}{tr("删除")}</button></div>
      </div>}
    </section>
    <Section title={tr("自定义指令")}>
      {overrideWarningBanner}
      <div className="personalization-instructions-entry">
      <span className="settings-row-copy"><span className="settings-row-title">{tr("MiniCode 指令")}</span><span className="settings-row-description">
        {(locale === "en-US" ? "Edit AGENTS.md on the selected computer. Project instructions may also apply." : "编辑所选电脑上的 AGENTS.md 文件。项目指令也可能适用。")}{" "}<a className="personalization-learn-more" href="https://developers.openai.com/codex/guides/agents-md" target="_blank" rel="noreferrer">{tr("了解更多")}</a>
      </span></span>
      <div className="settings-row-control">
        <button ref={editButtonRef} type="button" className="settings-action-button" aria-label={tr("编辑 MiniCode 自定义指令")} onClick={() => { setEditingInstructions(true); patchInstructions(hostId, { saveError: "" }); }}>{tr("编辑")}</button>
      </div>
    </div></Section>
  </div>;
};
