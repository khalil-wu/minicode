import { useI18n } from "../i18n";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { ArrowLeft, LoaderCircle } from "../lib/icons";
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
  useEffect(() => { if (active && editingInstructions && !editor.saving) void loadInstructions(hostId); }, [active, editingInstructions, hostId, editor.saving, loadInstructions]);
  const closeInstructions = () => {
    patchInstructions(hostId, { draft: undefined, saveError: "" });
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
    {editor.loadError && <div className="personalization-editor-error" role="alert"><span>{tr("自定义指令暂时不可用")}：{editor.loadError}</span><button type="button" className="settings-action-button" onClick={() => void loadInstructions(hostId)} disabled={editor.loading || editor.saving}>{tr("重试")}</button></div>}
    {editor.loading && !editor.payload ? <div className="personalization-loading" role="status"><LoaderCircle className="settings-spin" aria-hidden="true" />{tr("正在读取指令…")}</div>
      : editor.payload && <textarea className="personalization-instructions-input" aria-label={tr("自定义指令")} value={contents} onChange={event => patchInstructions(hostId, { draft: event.target.value, saveError: "" })} rows={13} spellCheck={false} disabled={editor.saving} placeholder={tr("添加自定义指令…")} autoFocus />}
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
    <Section title={tr("自定义指令")}><div className="personalization-instructions-entry">
      <span className="settings-row-copy"><span className="settings-row-title">{tr("MiniCode 指令")}</span><span className="settings-row-description">
        {(locale === "en-US" ? "Edit AGENTS.md on the selected computer. Project instructions may also apply." : "编辑所选电脑上的 AGENTS.md 文件。项目指令也可能适用。")}{" "}<a className="personalization-learn-more" href="https://developers.openai.com/codex/guides/agents-md" target="_blank" rel="noreferrer">{tr("了解更多")}</a>
      </span></span>
      <div className="settings-row-control">
        <button ref={editButtonRef} type="button" className="settings-action-button" aria-label={tr("编辑 MiniCode 自定义指令")} onClick={() => { setEditingInstructions(true); patchInstructions(hostId, { saveError: "" }); }}>{tr("编辑")}</button>
      </div>
    </div></Section>
  </div>;
};
