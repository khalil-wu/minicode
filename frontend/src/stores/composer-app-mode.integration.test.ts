/* @vitest-environment jsdom */
// Imports the actual index bootstrap, composer DB, ws-outbox and session consumer.
// This fixture supplies transport replies; it never substitutes those owners.
import { File as NativeFile } from "node:buffer";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppStore, ConversationDraftContext } from "./types";
import type { ClientCommand, ServerEvent } from "../protocol/events";

type Storage = typeof import("./composer-drafts");
type StoreModule = typeof import("./index");
type Boot = {
  store: StoreModule;
  storage: Storage;
  outbox: typeof import("../protocol/ws-outbox");
  projection: typeof import("../protocol/command-projection");
  events: typeof import("../chat/session-events");
  sent: ClientCommand[];
  release: () => void;
  listeners: [string, EventListenerOrEventListenerObject, boolean | AddEventListenerOptions | undefined][];
  retired: boolean;
};
const boots: Boot[] = [];
const owner = "primary";
const root = "C:/mode-project";
const bytes = new Uint8Array([0, 128, 255]);
const buffers = () => ({
  textStreamBuffer: { destroy: vi.fn(), flush: vi.fn(), push: vi.fn() },
  thinkingStreamBuffer: { destroy: vi.fn(), flush: vi.fn(), push: vi.fn() },
  toolOutputBuffer: { destroy: vi.fn(), flush: vi.fn(), push: vi.fn() },
}) as never;
const fixtureState = (patch: Partial<AppStore> = {}): AppStore => ({
  draft: "", attachments: [], quotedMessage: null, selectedMentions: [], selectedSkills: [], allowedRemoteImageDomains: [],
  appMode: "code", conversationId: null, workingDirectory: root, conversations: [], workspaceComposerDrafts: {},
  activeConversationDraftId: null, conversationDrafts: {}, homeConversationDraftIds: {},
  conversationWorkbenchStates: {}, sideChats: {}, retainedComposerInputs: {}, ...patch,
} as AppStore);
const body = (storage: Storage, text: string) => ({ ...storage.emptyComposerDraft(), draft: text,
  attachments: [{ id: "mode-original-file", name: "original.bin", type: "application/octet-stream", size: bytes.length,
    status: "ready" as const, localFile: new File([bytes], "original.bin", { lastModified: 42 }) }] });
const seedDirect = async (storage: Storage, includeB = false) => {
  const original = body(storage, "A original authored body");
  storage.persistComposerDrafts(storage.collectComposerDrafts(fixtureState({ conversationId: "owner-A", ...original }), 1));
  await storage.flushComposerDrafts();
  if (includeB) {
    storage.persistComposerDrafts(storage.collectComposerDrafts(fixtureState({ conversationId: "owner-B", draft: "B original body",
      conversationWorkbenchStates: { "owner-A": original as never } }), 2));
    await storage.flushComposerDrafts();
  }
};
const adoptedContext = (): ConversationDraftContext => ({
  id: "adopted-draft", workspaceRoot: root, bindWorkspace: true, appMode: "code", permissionMode: "confirm", permissionEdited: false,
  modelSelection: { mode: "default" }, selectionLoading: false, selectionError: null,
  adopted: true, conversationId: "owner-A", executionCwd: root,
});

const bootstrap = async (options: { seed?: (storage: Storage) => Promise<void>; activeId?: string; adopted?: boolean; delayRead?: boolean } = {}): Promise<Boot> => {
  vi.resetModules();
  window.__MINICODE_RUNTIME__ = { windowOwnerId: owner };
  // These are the existing LS.conversation.activeId and activeDraftStorageKey
  // keys. The real index/draft selector reads them during module bootstrap.
  if (options.activeId) localStorage.setItem("minicode.conversation.active-id", options.activeId);
  if (options.adopted) localStorage.setItem("minicode.conversationDraft.active:primary", "adopted-draft");
  const storage = await import("./composer-drafts");
  if (options.seed) await options.seed(storage);
  let release = () => {};
  if (options.delayRead) {
    const load = storage.loadComposerDrafts;
    const gate = new Promise<void>(done => { release = done; });
    vi.spyOn(storage, "loadComposerDrafts").mockImplementation(async () => { await gate; return load(); });
  }
  const listeners: Boot["listeners"] = [];
  const originalAdd = window.addEventListener;
  const add = vi.spyOn(window, "addEventListener").mockImplementation(((type: string, listener: EventListenerOrEventListenerObject,
    listenerOptions?: boolean | AddEventListenerOptions) => {
    listeners.push([type, listener, listenerOptions]);
    originalAdd.call(window, type, listener, listenerOptions);
  }) as typeof window.addEventListener);
  const store = await import("./index");
  add.mockRestore();
  const outbox = await import("../protocol/ws-outbox");
  const projection = await import("../protocol/command-projection");
  const events = await import("../chat/session-events");
  const sent: ClientCommand[] = [];
  outbox.registerWebSocketSender(command => {
    sent.push(command);
    if (command.type === "conversation.create") queueMicrotask(() => {
      outbox.resolveClientCommandResult({ type: "command.result", client_command_id: command.client_command_id,
        command: "conversation.create", level: "success", message: "", data: { conversation_id: command.conversation_id, created: true } });
    });
    return true;
  });
  const boot = { store, storage, outbox, projection, events, sent, release, listeners, retired: false };
  boots.push(boot);
  return boot;
};
const retire = async (boot: Boot) => {
  if (boot.retired) return;
  boot.release();
  await boot.store.waitComposerDraftRecovery();
  await boot.store.waitEditorDraftRecovery();
  await boot.storage.flushComposerDrafts();
  await (await import("./editor-drafts")).flushEditorDrafts();
  boot.outbox.resetPendingCommandResultsForTests();
  boot.outbox.registerWebSocketSender(null);
  for (const [type, listener, options] of boot.listeners) window.removeEventListener(type, listener, options);
  delete (window as Window & { __zustandStore?: unknown }).__zustandStore;
  await boot.storage.resetComposerDraftStorageForTests(true);
  boot.retired = true;
};
const conversation = (id: string, workspaceRoot = root) => ({ id, title: id, workspace_root: workspaceRoot, execution_cwd: workspaceRoot,
  revision: 2, messages: [{ id: `message-${id}`, role: "user", content: `${id} durable transcript`, timestamp: 2000 }] });
const synced = (boot: Boot, id: string | null) => {
  const command = { type: "session.sync", locale: "zh-CN", client_command_id: `sync-${boot.sent.length}` } as ClientCommand;
  boot.projection.rememberSentCommandProjection(command, command.client_command_id!);
  expect(boot.outbox.sendClientCommand(command)).toBe(true);
  expect(boot.events.handleSessionEvent({ type: "session.synced", client_command_id: command.client_command_id,
    client_command_type: "session.sync", active_conversation_id: id ?? "", active_conversation: id ? conversation(id) : null,
    session: { active_conversation_id: id ?? "", workspace_root: id ? root : "", active_stream_conversation_ids: [] },
  } as ServerEvent, buffers())).toBe(true);
};
const switched = (boot: Boot, id: string, command: ClientCommand, workspaceRoot = root) => {
  expect(boot.events.handleSessionEvent({ type: "conversation.switched", conversation_id: id,
    client_command_id: command.client_command_id, client_command_type: command.type,
    conversation: conversation(id, workspaceRoot), context_pending: false,
    session: { active_conversation_id: id, workspace_root: workspaceRoot, active_stream_conversation_ids: [], capabilities: { skills: [] } },
  } as ServerEvent, buffers())).toBe(true);
};
const expectOriginalA = async (boot: Boot) => {
  const state = boot.store.useAppStore.getState();
  expect(state.conversationId).toBe("owner-A");
  expect(state.workingDirectory).toBe(root);
  expect(state.draft).toBe("A original authored body");
  expect(new Uint8Array(await state.attachments[0].localFile!.arrayBuffer())).toEqual(bytes);
};

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("File", NativeFile);
  localStorage.clear(); sessionStorage.clear();
  delete (window as Window & { __zustandStore?: unknown }).__zustandStore;
});
afterEach(async () => {
  for (const boot of boots.splice(0).reverse()) await retire(boot);
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  delete window.__MINICODE_RUNTIME__;
});

describe("actual index composer mode bootstrap and canonical session consumers", () => {
  it("cold restores a task made by the real direct createConversation action with no adopted context", async () => {
    const first = await bootstrap();
    await first.store.waitComposerDraftRecovery();
    expect(await first.store.useAppStore.getState().createConversation({ conversationId: "direct-created", appMode: "cowork",
      bindWorkspace: false, preferences: null })).toBe(true);
    const created = first.sent.find(command => command.type === "conversation.create")!;
    expect(created).not.toHaveProperty("app_mode"); expect(created).not.toHaveProperty("appMode");
    switched(first, "direct-created", created, "");
    const state = first.store.useAppStore.getState();
    expect(state.conversationId).toBe("direct-created");
    expect(Object.values(state.conversationDrafts).some(context => context.adopted && context.conversationId === "direct-created")).toBe(false);
    state.setDraft("direct body"); state.setAppMode("code");
    await first.storage.flushComposerDrafts();
    const record = (await first.storage.loadComposerDrafts()).find(record => record.owner.id === "direct-created")!;
    expect(record.appMode).toBe("code"); expect(record.draftContext).toBeUndefined();
    await retire(first);
    const cold = await bootstrap();
    await cold.store.waitComposerDraftRecovery();
    expect(cold.store.useAppStore.getState().appMode).toBe("cowork");
    const command = { type: "session.sync", locale: "zh-CN", client_command_id: "direct-cold-sync" } as ClientCommand;
    cold.projection.rememberSentCommandProjection(command, command.client_command_id!);
    expect(cold.outbox.sendClientCommand(command)).toBe(true);
    expect(cold.events.handleSessionEvent({ type: "session.synced", client_command_type: "session.sync", client_command_id: command.client_command_id,
      active_conversation_id: "direct-created", active_conversation: conversation("direct-created", ""),
      session: { active_conversation_id: "direct-created", workspace_root: "", active_stream_conversation_ids: [] },
    } as ServerEvent, buffers())).toBe(true);
    expect(cold.store.useAppStore.getState()).toMatchObject({ conversationId: "direct-created", workingDirectory: "", appMode: "code", draft: "direct body" });
    expect(cold.sent.some(command => command.type === "conversation.create")).toBe(false);
  });

  it("session.sync with no active task does not grant saved mode; matching authoritative hydration restores it", async () => {
    const boot = await bootstrap({ seed: seedDirect, activeId: "owner-A" });
    await boot.store.waitComposerDraftRecovery();
    expect(boot.store.useAppStore.getState().appMode).toBe("cowork");
    synced(boot, null);
    expect(boot.store.useAppStore.getState().conversationId).toBeNull();
    expect(boot.store.useAppStore.getState().appMode).toBe("cowork");
    synced(boot, "owner-A");
    expect(boot.store.useAppStore.getState().appMode).toBe("code");
    await expectOriginalA(boot);
    expect(boot.sent.some(command => command.type === "conversation.create")).toBe(false);
  });

  it("the adopted connection delay sends its existing switch, protects saved Code during writes, and waits for canonical authority", async () => {
    const boot = await bootstrap({ adopted: true, seed: async storage => {
      const context = adoptedContext();
      storage.persistComposerDrafts(storage.collectComposerDrafts(fixtureState({ activeConversationDraftId: context.id,
        conversationDrafts: { [context.id]: context }, ...body(storage, "A original authored body") }), 1));
      await storage.flushComposerDrafts();
    } });
    await boot.store.waitComposerDraftRecovery();
    expect(boot.store.useAppStore.getState()).toMatchObject({ appMode: "cowork", activeConversationDraftId: "adopted-draft", conversationId: null });
    expect(boot.sent.filter(command => command.type === "conversation.switch")).toEqual([]);
    boot.store.useAppStore.getState().setConnected(true);
    const switches = boot.sent.filter(command => command.type === "conversation.switch");
    expect(switches).toHaveLength(1); expect(switches[0]).toMatchObject({ conversation_id: "owner-A" });
    expect(boot.store.useAppStore.getState()).toMatchObject({ appMode: "cowork", pendingConversationSwitchId: "owner-A" });
    await boot.storage.flushComposerDrafts();
    const record = (await boot.storage.loadComposerDrafts()).find(record => record.owner.id === "owner-A")!;
    expect(record).toMatchObject({ appMode: "code", draftContext: { id: "adopted-draft", appMode: "code" } });
    expect(record.draft.draft).toBe("A original authored body");
    expect(new Uint8Array(await record.draft.attachments[0].localFile!.arrayBuffer())).toEqual(bytes);
    synced(boot, "owner-A");
    expect(boot.store.useAppStore.getState()).toMatchObject({ appMode: "cowork", activeConversationDraftId: "adopted-draft", pendingConversationSwitchId: "owner-A" });
    switched(boot, "owner-A", switches[0]);
    expect(boot.store.useAppStore.getState()).toMatchObject({ appMode: "code", activeConversationDraftId: null, pendingConversationSwitchId: null });
    await expectOriginalA(boot);
    expect(boot.sent.filter(command => command.type === "conversation.switch")).toHaveLength(1);
  });

  it("a real same-value cowork action during delayed load cancels old Code while retaining the recovered body and bytes", async () => {
    const boot = await bootstrap({ seed: seedDirect, activeId: "owner-A", delayRead: true });
    expect(boot.store.useAppStore.getState()).toMatchObject({ appMode: "cowork", composerDraftsReady: false });
    boot.store.useAppStore.getState().setAppMode("cowork");
    boot.release(); await boot.store.waitComposerDraftRecovery();
    synced(boot, "owner-A");
    expect(boot.store.useAppStore.getState().appMode).toBe("cowork");
    await expectOriginalA(boot);
    await boot.storage.flushComposerDrafts();
    expect((await boot.storage.loadComposerDrafts()).find(record => record.owner.id === "owner-A")!.appMode).toBe("cowork");
  });

  it("a same-value cowork choice after adopted recovery remains newer than the recovery's later self-issued switch", async () => {
    const boot = await bootstrap({ adopted: true, seed: async storage => {
      const context = adoptedContext();
      storage.persistComposerDrafts(storage.collectComposerDrafts(fixtureState({ activeConversationDraftId: context.id,
        conversationDrafts: { [context.id]: context }, ...body(storage, "A original authored body") }), 1));
      await storage.flushComposerDrafts();
    } });
    await boot.store.waitComposerDraftRecovery();
    expect(boot.store.useAppStore.getState().appMode).toBe("cowork");
    boot.store.useAppStore.getState().setAppMode("cowork");
    await boot.storage.flushComposerDrafts();
    expect((await boot.storage.loadComposerDrafts()).find(record => record.owner.id === "owner-A")!.appMode).toBe("cowork");
    boot.store.useAppStore.getState().setConnected(true);
    const command = boot.sent.find(command => command.type === "conversation.switch")!;
    expect(command).toMatchObject({ conversation_id: "owner-A" });
    switched(boot, "owner-A", command);
    expect(boot.store.useAppStore.getState().appMode).toBe("cowork");
    await expectOriginalA(boot);
    expect(boot.sent.filter(command => command.type === "conversation.switch")).toHaveLength(1);
  });

  it("a real newer task switch during delayed load cancels stored Code even when B also has a saved Code row", async () => {
    const boot = await bootstrap({ seed: storage => seedDirect(storage, true), activeId: "owner-A", delayRead: true });
    boot.store.useAppStore.getState().requestConversationSwitch("owner-B");
    const command = boot.sent.find(command => command.type === "conversation.switch")!;
    boot.release(); await boot.store.waitComposerDraftRecovery();
    switched(boot, "owner-B", command);
    const current = boot.store.useAppStore.getState();
    expect(current).toMatchObject({ conversationId: "owner-B", appMode: "cowork", draft: "B original body" });
    expect(boot.projection.foregroundNavigationIntent()).toBe(command.client_command_id);
    await boot.storage.flushComposerDrafts();
    expect((await boot.storage.loadComposerDrafts()).find(record => record.owner.id === "owner-B")!.appMode).toBe("cowork");
    expect(boot.sent.filter(command => command.type === "conversation.switch")).toHaveLength(1);
  });

  it("wrong authoritative owner receives no mode from A's record and keeps A's original body and bytes dormant", async () => {
    const boot = await bootstrap({ seed: seedDirect, activeId: "owner-A" });
    await boot.store.waitComposerDraftRecovery();
    synced(boot, "owner-B");
    expect(boot.store.useAppStore.getState()).toMatchObject({ conversationId: "owner-B", appMode: "cowork", draft: "" });
    await boot.storage.flushComposerDrafts();
    const original = (await boot.storage.loadComposerDrafts()).find(record => record.owner.id === "owner-A")!;
    expect(original).toMatchObject({ appMode: "code", draft: { draft: "A original authored body" } });
    expect(new Uint8Array(await original.draft.attachments[0].localFile!.arrayBuffer())).toEqual(bytes);
    expect(boot.sent.some(command => command.type === "conversation.create" || command.type === "conversation.switch")).toBe(false);
  });
});
