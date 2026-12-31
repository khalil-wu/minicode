import { useI18n } from "../i18n";
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { LoaderCircle } from "../lib/icons";
import { SettingsSourceIcon } from "./SettingsSourceIcon";
import { SelectMenu } from "../components/SelectMenu";
import { SettingsHostIcon } from "./SettingsHostIcon";
import { pushToast } from "./ToastContainer";
import { Section } from "./settings-shared";
import { PERSONALIZATION_SETTING_IDS } from "./settings-search";
import { showConfirm } from "./DialogService";
import { type MemorySettingsPayload, type MemorySettingsUpdate, type PersonalizationPayload } from "../protocol/memory-settings";
import { settingsRequest } from "../protocol/settings-host";
import { useSettingsHost } from "../hooks/useSettingsHost";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import "./PersonalizationTab.css";

type InstructionsState = { payload?: PersonalizationPayload; draft?: string; loading?: boolean; saving?: boolean; loadError?: boolean; saveError?: string };
type MemoryState = { payload?: MemorySettingsPayload; loading?: boolean; pending?: boolean; loadError?: string; error?: string; resetting?: boolean };
const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

// Keep the source ICU message and its rich link intact, adapting only the product name.
const instructionsCopy = (value: ReactNode): ReactNode =>
  typeof value === "string" ? value.replaceAll("Codex", "MiniCode")
    : Array.isArray(value) ? value.map(instructionsCopy) : value;

function searchEntry(key: keyof typeof PERSONALIZATION_SETTING_IDS) {
  const id = PERSONALIZATION_SETTING_IDS[key];
  return { id, "data-settings-search-entry": id, tabIndex: -1 };
}

export type InstructionsNavigation = {
  request: (navigate: () => void, destination?: "page" | "host") => void;
  onSaveShortcut: (event: KeyboardEvent<HTMLElement>) => void;
};

type PersonalizationTabProps = {
  active?: boolean;
  searchAvailabilityEnabled?: boolean;
  instructionsRequest?: number;
  instructionsNavigation?: Ref<InstructionsNavigation | null>;
  onMemorySearchAvailability?: (hostId: string, available: boolean) => void;
};

export const PersonalizationTab = ({ active = true, searchAvailabilityEnabled = false, instructionsRequest = 0, instructionsNavigation, onMemorySearchAvailability }: PersonalizationTabProps) => {
  const { t: tr, formatMessage, formatRichMessage } = useI18n();
  const { selectedHost, hostId, hosts, error: hostError, selectHost, loadHosts } = useSettingsHost(active);
  const currentHost = useRef(hostId);
  currentHost.current = hostId;
  const [memories, setMemories] = useState<Record<string, MemoryState>>({});
  const memoryEpoch = useRef<Record<string, number>>({});
  const [instructions, setInstructions] = useState<Record<string, InstructionsState>>({});
  const instructionEpoch = useRef<Record<string, number>>({});
  const pendingWrites = useRef(new Set<string>());
  const [editingInstructions, setEditingInstructions] = useState(false);
  const handledInstructionsRequest = useRef(0);
  useEffect(() => {
    if (!active || !instructionsRequest || handledInstructionsRequest.current === instructionsRequest) return;
    handledInstructionsRequest.current = instructionsRequest;
    setEditingInstructions(true);
  }, [active, instructionsRequest]);
  const editButtonRef = useRef<HTMLButtonElement | null>(null);
  const restoreEditFocusRef = useRef(false);
  useLayoutEffect(() => {
    if (!active || editingInstructions || !restoreEditFocusRef.current) return;
    restoreEditFocusRef.current = false;
    editButtonRef.current?.focus();
  }, [active, editingInstructions]);
  const memory = memories[hostId] ?? {};
  const editor = instructions[hostId] ?? {};
  useEffect(() => {
    onMemorySearchAvailability?.(hostId, !memory.loading && !memory.loadError && Boolean(memory.payload?.memories));
  }, [hostId, memory.loading, memory.loadError, memory.payload, onMemorySearchAvailability]);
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
  useEffect(() => { if (active || searchAvailabilityEnabled) void loadMemory(hostId); }, [active, hostId, loadMemory, searchAvailabilityEnabled]);

  const loadInstructions = useCallback(async (id: string) => {
    const epoch = (instructionEpoch.current[id] ?? 0) + 1;
    instructionEpoch.current[id] = epoch;
    patchInstructions(id, { loading: true, loadError: false });
    try {
      const payload = await settingsRequest<PersonalizationPayload>(id, "read-instructions");
      if (instructionEpoch.current[id] === epoch) patchInstructions(id, { payload });
    } catch {
      if (instructionEpoch.current[id] === epoch) patchInstructions(id, { loadError: true });
    } finally {
      if (instructionEpoch.current[id] === epoch) patchInstructions(id, { loading: false });
    }
  }, []);
  // The local query belongs to the editor, not to the personalization overview.
  useEffect(() => {
    if (active && editingInstructions && !pendingWrites.current.has(hostId)) void loadInstructions(hostId);
  }, [active, editingInstructions, hostId, loadInstructions]);
  const closeInstructions = (restoreFocus = true) => {
    instructionEpoch.current[hostId] = (instructionEpoch.current[hostId] ?? 0) + 1;
    patchInstructions(hostId, { payload: undefined, draft: undefined, saveError: "", loadError: false, loading: false });
    restoreEditFocusRef.current = restoreFocus;
    setEditingInstructions(false);
  };
  // 49173 eW / GxHV register a dirty editor with the settings navigation
  // guard. Only the host and draft that opened the dialog can be discarded.
  const pendingDiscard = useRef<symbol | null>(null);
  useLayoutEffect(() => () => { pendingDiscard.current = null; }, [active, editingInstructions, hostId, contents]);
  const backToPersonalization = async (navigate?: () => void, destination: "page" | "host" = "page") => {
    if (pendingWrites.current.has(hostId) || pendingDiscard.current) return;
    if (dirty) {
      const title = formatMessage({ id: "settings.unsavedChanges.discardTitle" });
      const token = Symbol();
      pendingDiscard.current = token;
      try {
        const discard = await showConfirm({
          title,
          titleContent: <span className="personalization-discard-dialog-title">{title}</span>,
          message: formatMessage({ id: "settings.unsavedChanges.discardDescription" }),
          confirmLabel: formatMessage({ id: "settings.unsavedChanges.discard" }),
          cancelLabel: formatMessage({ id: "settings.unsavedChanges.keepEditing" }),
          danger: true,
        });
        if (!discard || pendingDiscard.current !== token) return;
      } finally {
        if (pendingDiscard.current === token) pendingDiscard.current = null;
      }
    }
    if (destination === "host") patchInstructions(hostId, { draft: undefined, saveError: "" });
    else closeInstructions(!navigate);
    navigate?.();
  };
  const save = async () => {
    if (!dirty || pendingWrites.current.has(hostId) || pendingDiscard.current) return;
    const owner = hostId, submitted = contents;
    pendingWrites.current.add(owner);
    instructionEpoch.current[owner] = (instructionEpoch.current[owner] ?? 0) + 1;
    patchInstructions(owner, { loading: false, saving: true, saveError: "" });
    try {
      await settingsRequest<PersonalizationPayload>(owner, "update-instructions", { instructions: submitted });
      if (currentHost.current === owner) {
        closeInstructions();
        pushToast(formatMessage({ id: "settings.personalization.instructions.save.success" }), "success");
      } else {
        patchInstructions(owner, { payload: undefined, draft: undefined });
      }
    } catch (error) {
      console.error("[personalization] instructions_save_failed", { hostId: owner, error });
      const localizedError = tr("无法保存自定义指令");
      patchInstructions(owner, { saveError: localizedError });
      if (currentHost.current === owner) pushToast(localizedError, "error");
    } finally {
      pendingWrites.current.delete(owner);
      patchInstructions(owner, { saving: false });
    }
  };
  const onEditorKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || !active || !dirty || editor.saving || isImeComposingEvent(event) || !(event.metaKey || event.ctrlKey)) return;
    if (event.key !== "Enter" && (event.key.toLowerCase() !== "s" || event.altKey || event.shiftKey)) return;
    event.preventDefault(); event.stopPropagation(); void save();
  };
  useImperativeHandle(instructionsNavigation, () => active && editingInstructions ? {
    request: backToPersonalization,
    onSaveShortcut: onEditorKeyDown,
  } : null);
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

  const description = instructionsCopy(formatRichMessage({ id: "settings.personalization.agents.fileDescription" }, {
    a: chunks => <a className="personalization-learn-more" href="https://developers.openai.com/codex/guides/agents-md/#create-global-guidance" target="_blank" rel="noreferrer">{chunks}</a>,
  }));
  const overrideActive = editor.payload?.hasOverride || editor.payload?.has_override || editor.payload?.override_active;

  // Wxn8.eY selects local-custom-instructions here. The separate unified
  // agents-md route owns AgentsMdEditor and its source/preview action.
  if (editingInstructions) return <section className="personalization-instructions-page" aria-labelledby="personalization-instructions-title" onKeyDown={onEditorKeyDown}>
    <header className="personalization-instructions-toolbar">
      <button type="button" className="personalization-back" onClick={() => void backToPersonalization()} disabled={editor.saving}>
        <SettingsSourceIcon icon="instructionsBack" />{tr("返回")}
      </button>
      <div className="personalization-editor-actions">
        <button type="button" className="settings-action-button" onClick={() => void backToPersonalization()} disabled={editor.saving}>{tr("取消")}</button>
        <button type="button" className="settings-action-button" data-primary="true" onClick={() => void save()}
          aria-label={editor.saving ? tr("保存中") : undefined} aria-busy={editor.saving || undefined} disabled={!dirty || editor.saving}>
          {editor.saving && <span className="settings-spin" data-loading-indicator=""><SettingsSourceIcon icon="spinner" size={12} /></span>}{tr("保存")}
        </button>
      </div>
    </header>
    <div className="personalization-instructions-scroll">
      <div className="personalization-instructions-content">
        <header className="personalization-editor-heading">
          <h1 id="personalization-instructions-title">{tr("MiniCode 指令")}</h1>
          <p>{description}</p>
        </header>
        <div className="personalization-editor-fields">
          {overrideActive && <aside className="personalization-override-warning" role="alert" data-testid="personalization-override-warning">
            <div>
              <SettingsSourceIcon icon="warning" size={18} />
              <span>{formatMessage({ id: "settings.personalization.agents.overrideNotice" })}</span>
            </div>
          </aside>}
          {editor.loadError && !editor.payload && <div className="personalization-load-error" role="alert">
            <span>{formatMessage({ id: "settings.personalization.instructions.loadError" })}</span>
            <button type="button" className="settings-action-button" onClick={() => void loadInstructions(hostId)} disabled={editor.loading || editor.saving}>{tr("重试")}</button>
          </div>}
          {editor.loading && !editor.payload && <div className="personalization-loading" role="status">
            <LoaderCircle className="settings-spin" aria-hidden="true" />{formatMessage({ id: "settings.personalization.instructions.loading" })}
          </div>}
          {editor.payload && <textarea id="local-custom-instructions" className="personalization-instructions-input" aria-label={tr("自定义指令")}
            value={contents} onChange={event => patchInstructions(hostId, { draft: event.target.value, saveError: "" })}
            rows={13} disabled={editor.saving} placeholder={tr("添加自定义指令…")} autoFocus />}
          {editor.saveError && <p className="personalization-inline-error" role="alert">{editor.saveError}</p>}
        </div>
      </div>
    </div>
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
      {payload && memoriesConfig && !memory.loadError && <div className="settings-card">
        <div className="settings-row personalization-memory-row" {...searchEntry("enable")}>
          <div className="settings-row-copy"><div className="settings-row-title">{tr("启用 MiniCode 记忆功能")}</div><div className="settings-row-description">{tr("根据 {v0} 上的聊天创建记忆，并使用这些记忆为今后在 {v0} 上的聊天提供个性化体验", { v0: selectedHost.displayName })}</div></div>
          <div className="settings-row-control">
            <button type="button" className="settings-toggle" role="switch" aria-label={tr("启用 MiniCode 记忆")} aria-checked={enabled} data-active={enabled} disabled={busy || payload.feature_locked || lockedFields.some(field => field === "generate_memories" || field === "use_memories")} onClick={() => void updateMemory({ enabled: !enabled })}><span /></button>
          </div>
        </div>
        <div className="settings-row personalization-memory-row" {...searchEntry("toolAssisted")}>
          <div className="settings-row-copy"><div className="settings-row-title">{tr("允许从使用工具的聊天中生成记忆")}</div><div className="settings-row-description">{tr("从使用过 MCP 工具或网页搜索的聊天生成记忆")}</div></div>
          <div className="settings-row-control">
            <button type="button" className="settings-toggle" role="switch" aria-label={tr("允许从使用工具的聊天中生成记忆")} aria-checked={!memoriesConfig.disable_on_external_context} data-active={!memoriesConfig.disable_on_external_context} disabled={busy || !payload.feature_enabled || lockedFields.includes("disable_on_external_context")} onClick={() => void updateMemory({ disable_on_external_context: !memoriesConfig.disable_on_external_context })}><span /></button>
          </div>
        </div>
        <div className="settings-row personalization-memory-row" {...searchEntry("reset")}>
          <div className="settings-row-copy"><div className="settings-row-title">{tr("删除 MiniCode 记忆")}</div><div className="settings-row-description">{tr("删除 {v0} 上的全部 MiniCode 记忆", { v0: selectedHost.displayName })}</div></div>
          <div className="settings-row-control">
            <button type="button" className="settings-action-button" data-danger="true" disabled={busy} onClick={() => void resetMemory()}>{memory.resetting && <LoaderCircle className="settings-spin" aria-hidden="true" />}{tr("删除")}</button>
          </div>
        </div>
      </div>}
    </section>
    <Section title={tr("自定义指令")}>
      <div className="settings-card">
        <div className="settings-row personalization-instructions-entry" {...searchEntry("localInstructions")}>
          <div className="settings-row-copy"><div className="settings-row-title">{tr("MiniCode 指令")}</div><div className="settings-row-description">{description}</div></div>
          <div className="settings-row-control">
            <button ref={editButtonRef} type="button" className="settings-action-button" aria-label={tr("编辑 MiniCode 自定义指令")} onClick={() => { setEditingInstructions(true); patchInstructions(hostId, { saveError: "" }); }}>{tr("编辑")}</button>
          </div>
        </div>
      </div>
    </Section>
  </div>;
};
