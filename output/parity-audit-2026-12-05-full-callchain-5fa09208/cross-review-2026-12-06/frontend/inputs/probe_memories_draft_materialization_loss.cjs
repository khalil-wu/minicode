/* Controlled in-memory probe for AUDIT261205-FE-036:
 * 1) materializeConversationDraft clears draftExtendedOptions (`clearDraftExtendedOptions(id)`)
 *    without migrating `useMemories` to the materialized conversation, causing `/memories` UI
 *    to flip `Use memories` back to `true` (checked & locked) immediately after the first message!
 * 2) `minicode:composer-memory-settings:v1` is read in ComposerExtendedModals.tsx:49-67 but has 0 writes repo-wide.
 * 3) WorktreeEnvPopover drops "Carry uncommitted local changes" when activeConversationDraftId is null.
 * Compared directly against Codex 26.1123 webview/assets/async/301826.075987ba00.js (`fj7z.To`).
 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");

const root = "/Volumes/D/MiniCode";
const ts = createRequire(path.join(root, "frontend/package.json"))("typescript");
const hashes = {};

function readSource(relPath) {
  const raw = fs.readFileSync(path.join(root, relPath));
  hashes[relPath] = crypto.createHash("sha256").update(raw).digest("hex");
  return raw.toString("utf8");
}

function transpile(source, fileName) {
  return ts.transpileModule(source, {
    fileName,
    compilerOptions: {
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
}

function readAsarMember(memberPath) {
  const fd = fs.openSync("/Applications/ChatGPT.app/Contents/Resources/webview.asar", "r");
  try {
    const headerBuf = Buffer.alloc(16);
    fs.readSync(fd, headerBuf, 0, 16, 0);
    const headerSize = headerBuf.readUInt32LE(4);
    const jsonSize = headerBuf.readUInt32LE(12);
    const jsonBuf = Buffer.alloc(jsonSize);
    fs.readSync(fd, jsonBuf, 0, jsonSize, 16);
    let node = JSON.parse(jsonBuf.toString("utf8"));
    for (const part of memberPath.split("/")) {
      node = node.files[part];
    }
    const raw = Buffer.alloc(Number(node.size));
    fs.readSync(fd, raw, 0, raw.length, 8 + headerSize + Number(node.offset));
    hashes[memberPath] = crypto.createHash("sha256").update(raw).digest("hex");
    return raw.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function walkJsx(node, predicate) {
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = walkJsx(item, predicate);
      if (hit) return hit;
    }
  } else if (node && typeof node === "object") {
    if (predicate(node)) return node;
    if (node.props?.children !== undefined) return walkJsx(node.props.children, predicate);
  }
  return null;
}

(async () => {
  const modalsPath = "frontend/src.v2/composer/ComposerExtendedModals.tsx";
  const draftsPath = "frontend/src.v2/stores/conversation-drafts.ts";
  const chatSlicePath = "frontend/src.v2/stores/chat-slice.ts";

  const modalsSource = readSource(modalsPath);
  const draftsSource = readSource(draftsPath);
  readSource(chatSlicePath);

  const refMember = "webview/assets/async/301826.075987ba00.js";
  const refSource = readAsarMember(refMember);
  const fj7zStart = refSource.indexOf("fj7z(e,t,r){");
  const fj7zEnd = refSource.indexOf(",YklL(", fj7zStart);
  assert.ok(fj7zStart > 0 && fj7zEnd > fj7zStart);

  // 1. Execute Codex 26.1123 fj7z.To in memory: verify thread-scoped useMemories survives materialization!
  let atomSeq = 0;
  const refStoreMap = new Map();
  const qStub = { vP: () => `atom-${atomSeq++}`, bD: () => `atom-${atomSeq++}` };
  const refRequire = (id) => ({ Q840: qStub, OWtl: { u: "store" }, BVdX: { Y: () => ({ generateMemories: true, useMemories: true }) } })[id];
  refRequire.d = (target, _getters, values) => Object.assign(target, values || {});
  const fj7zExports = {};
  vm.runInNewContext(`({${refSource.slice(fj7zStart, fj7zEnd)}}).fj7z`)({}, fj7zExports, refRequire);
  const refStore = {
    set(atom, key, val) {
      if (arguments.length === 2) {
        refStoreMap.set(`${atom}:`, key);
      } else {
        refStoreMap.set(`${atom}:${key}`, val);
      }
    },
    get(atom, key) {
      return refStoreMap.get(`${atom}:${key ?? ""}`);
    },
  };
  refStore.set(fj7zExports.bz, "draft-token-1");
  fj7zExports.To(refStore, "thread-materialized", { generateMemories: true, useMemories: false }, {}, "draft-token-1");
  const codexMaterializedUseMemories = refStore.get(fj7zExports.Wk, "thread-materialized");
  const codexClearedDraftSlot = refStore.get(fj7zExports.bz);
  assert.equal(codexMaterializedUseMemories, false); // Codex preserves false on thread-materialized!
  assert.equal(codexClearedDraftSlot, null);

  // 2. Execute MiniCode ComposerExtendedModals + real draftExtendedOptions map lifecycle
  const draftMap = new Map();
  const draftModuleExports = {
    getDraftExtendedOptions: (id) => (id ? draftMap.get(id) : undefined),
    setDraftExtendedOptions: (id, patch) => {
      if (!id) return;
      draftMap.set(id, { ...(draftMap.get(id) ?? {}), ...patch });
    },
    clearDraftExtendedOptions: (id) => {
      if (!id) return;
      draftMap.delete(id);
    },
    readSelectedLocalEnvironment: () => "",
    writeSelectedLocalEnvironment: () => {},
  };

  // Confirm conversation-drafts.ts:744 calls clearDraftExtendedOptions(id) right on adoption!
  assert.ok(draftsSource.includes("clearDraftExtendedOptions(id);"));

  const jsx = (type, props, key) => ({ type, props, key });
  let hookCursor = 0;
  const hookSlots = [];
  const reactApi = {
    useState(init) {
      const i = hookCursor++;
      if (!(i in hookSlots)) hookSlots[i] = typeof init === "function" ? init() : init;
      return [hookSlots[i], (v) => { hookSlots[i] = typeof v === "function" ? v(hookSlots[i]) : v; }];
    },
    useEffect() {},
    useMemo: (fn) => fn(),
    useRef: (v) => ({ current: v }),
    useCallback: (fn) => fn,
  };

  const storageWrites = [];
  const memoryStorage = new Map();
  const state = {
    conversationId: null,
    activeConversationDraftId: "draft-A",
    conversationDrafts: {
      "draft-A": { id: "draft-A", adopted: false, conversationId: null },
    },
    messages: [],
    conversations: [],
    currentModel: "gpt-5",
    effortLevel: "medium",
    contextUsage: null,
    mcpServers: [],
    workingDirectory: "/workspace/demo",
  };
  const useAppStore = (selector) => selector(state);
  useAppStore.getState = () => state;

  const modalsCode = transpile(modalsSource, modalsPath);
  const modalsSandbox = {
    exports: {},
    module: { exports: {} },
    require: (id) => {
      if (id === "react") return reactApi;
      if (id === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" };
      if (id.includes("i18n")) return { useI18n: () => ({ locale: "en-US", t: (k) => k }) };
      if (id.includes("icons")) return new Proxy({}, { get: (_t, k) => String(k) });
      if (id.includes("sendChatMessage")) return {};
      if (id.includes("stores/conversation-drafts")) return draftModuleExports;
      if (id.includes("stores")) return { useAppStore };
      if (id.includes("useWebSocket")) return { getWebSocket: () => ({ sessionId: "s1" }) };
      if (id.includes("settings-navigation")) return { openSettings() {} };
      if (id.includes("ToastContainer")) return { pushToast() {} };
      if (id.includes("serviceTierState")) return { useServiceTier: () => null, applyServiceTierSetting: async () => true };
      if (id.includes("ws-outbox")) return { sendClientCommandAwaitResult: async () => ({ status: "ok" }), commandResultSucceeded: () => true };
      if (id.includes("permissions")) return {};
      if (id.includes("protocol/api")) return { apiBase: () => "http://127.0.0.1:0", authHeaders: () => ({}), fetchWithTimeout: async () => ({ ok: false }) };
      if (id.includes("protocol/workspace")) return {};
      if (id.includes("useFocusTrap")) return { useEscapeKey() {} };
      throw new Error(`Unexpected import in ComposerExtendedModals: ${id}`);
    },
    localStorage: {
      getItem: (k) => memoryStorage.get(k) ?? null,
      setItem: (k, v) => {
        storageWrites.push([k, v]);
        memoryStorage.set(k, v);
      },
    },
    window: { addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {} },
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(modalsCode, modalsSandbox);

  function renderMemoriesCard() {
    hookCursor = 0;
    const tree = modalsSandbox.exports.ComposerSlashInlineCard({ kind: "memories", onClose() {} });
    const useInput = walkJsx(tree, (n) => n.type === "input" && n.props?.["aria-label"] === "Use memories");
    assert.ok(useInput);
    return { tree, checked: useInput.props.checked, disabled: Boolean(useInput.props.disabled), onChange: useInput.props.onChange };
  }

  // While on draft-A: user unchecks "Use memories" -> false
  const draftView1 = renderMemoriesCard();
  assert.equal(draftView1.checked, true);
  draftView1.onChange({ target: { checked: false } });
  const draftView2 = renderMemoriesCard();
  assert.equal(draftView2.checked, false);
  assert.equal(draftModuleExports.getDraftExtendedOptions("draft-A").useMemories, false);
  assert.equal(storageWrites.length, 0); // MEMORY_SETTINGS_STORAGE_KEY is never written!

  // Now simulate materializeConversationDraft("draft-A") -> thread-materialized (conversation-drafts.ts:738-745)
  state.conversationDrafts["draft-A"] = { id: "draft-A", adopted: true, conversationId: "thread-materialized" };
  draftModuleExports.clearDraftExtendedOptions("draft-A");
  state.activeConversationDraftId = null;
  state.conversationId = "thread-materialized";
  state.conversations = [{ id: "thread-materialized", memoryMode: "enabled" }];
  state.messages = [{ id: "m1", role: "user", content: "hi" }];

  // Reset component hook instance as when user reopens `/memories` in the newly started thread
  hookSlots.length = 0;
  const materializedView = renderMemoriesCard();
  // BUG: UI now claims Use memories === true (checked & locked), contradicting use_memories: false!
  assert.equal(materializedView.checked, true);
  assert.equal(materializedView.disabled, true);

  // 3. Blank unstarted state (conversationId === null && activeConversationDraftId === null) in WorktreeEnvPopover
  state.conversationId = null;
  state.activeConversationDraftId = null;
  state.messages = [];
  hookSlots.length = 0;
  hookCursor = 0;
  const envTree = modalsSandbox.exports.WorktreeEnvPopover({
    workspaceRoot: "/workspace/demo",
    gitIsolated: true,
    onSelectGitIsolated() {},
    onClose() {},
  });
  const carryCheckbox = walkJsx(envTree, (n) => n.type === "input" && n.props?.type === "checkbox");
  assert.ok(carryCheckbox);
  carryCheckbox.props.onChange({ target: { checked: true } });
  assert.equal(draftMap.size, 0); // Option silently dropped because activeConversationDraftId was null!

  const result = {
    issueId: "AUDIT261205-FE-036",
    hashes,
    reference: {
      asarMember: refMember,
      fj7zRange: [fj7zStart, fj7zEnd],
      codexMaterializedUseMemories,
      codexClearedDraftSlot,
    },
    findings: {
      draftUseMemoriesAfterToggleOff: draftView2.checked,
      localStorageSetItemCountForMemorySettings: storageWrites.length,
      minicodeMaterializedUseMemoriesDisplayedInCard: materializedView.checked,
      minicodeMaterializedUseMemoriesDisabledInCard: materializedView.disabled,
      blankHomeCarryUncommittedPersistedEntries: draftMap.size,
    },
    limitations:
      "Executed production ComposerExtendedModals.tsx and Codex 26.1123 301826.075987ba00.js fj7z.To in Node VM with in-memory hooks/store/localStorage. Did not open live WebSocket or browser DOM.",
  };

  const outPath = path.join(__dirname, "probe_memories_draft_materialization_loss.json");
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result, null, 2));
})();
