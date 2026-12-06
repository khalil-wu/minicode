/* Controlled in-memory probe for AUDIT261205-FE-035:
 * 1) DiffPanel left/deleted-line LSP navigation pairs oldLine with new worktree file content & ignores oldPath.
 * 2) file-viewer-extras.ts fabricates "read" for unknown LSP reference kinds via regex fallback,
 *    and FileViewerLspReferences.tsx unconditionally renders reference-kind filters on non-references queries,
 *    diverging from Codex 26.1123 webview/assets/async/674193.d0196a3384.js.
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

function walkJsx(node, predicate, acc = []) {
  if (Array.isArray(node)) {
    for (const child of node) walkJsx(child, predicate, acc);
  } else if (node && typeof node === "object") {
    if (predicate(node)) acc.push(node);
    if (node.props?.children !== undefined) walkJsx(node.props.children, predicate, acc);
  }
  return acc;
}

(async () => {
  const diffPath = "frontend/src.v2/panels/DiffPanel.tsx";
  const extrasPath = "frontend/src.v2/panels/file-viewer-extras.ts";
  const refsPanelPath = "frontend/src.v2/panels/FileViewerLspReferences.tsx";

  const diffSource = readSource(diffPath);
  const extrasSource = readSource(extrasPath);
  const refsPanelSource = readSource(refsPanelPath);

  const refMember = "webview/assets/async/674193.d0196a3384.js";
  const refSource = readAsarMember(refMember);
  const filterGateOffset = refSource.indexOf('let eV="references"===ex.kind,eQ=eV&&eK.length>1');
  assert.ok(filterGateOffset > 0);

  // Execute real file-viewer-extras.ts in memory with a controlled LSP fetch response (no server referenceType).
  let capturedLspRequests = [];
  const oldFileContent = [
    "import { legacyHelper } from './legacy';",
    "export function computeTotal(items) {",
    "  return legacyHelper(items);",
    "}",
  ].join("\n");
  const newFileContent = [
    "// Added banner line 1",
    "// Added banner line 2",
    "// Added banner line 3",
    "// Added banner line 4",
    "import { modernHelper } from './modern';",
    "export function computeTotal(items) {",
    "  return modernHelper(items);",
    "}",
  ].join("\n");

  const extrasCode = transpile(extrasSource, extrasPath);
  const extrasSandbox = {
    exports: {},
    module: { exports: {} },
    require: (id) => {
      if (id.includes("protocol/api")) {
        return {
          apiBase: () => "http://127.0.0.1:0",
          authHeaders: (h = {}) => h,
          fetchWithTimeout: async (_url, init) => {
            const body = JSON.parse(init.body);
            capturedLspRequests.push(body);
            return {
              ok: true,
              json: async () => ({
                status: "ok",
                result: [
                  {
                    uri: "file:///workspace/src/consumer.ts",
                    range: {
                      start: { line: 1, character: 8 },
                      end: { line: 1, character: 20 },
                    },
                    // Standard LSP Location without proprietary referenceType!
                  },
                  {
                    uri: "file:///workspace/src/other.ts",
                    range: {
                      start: { line: 1, character: 8 },
                      end: { line: 1, character: 20 },
                    },
                  },
                ],
              }),
            };
          },
        };
      }
      if (id.includes("file-workspace")) {
        return {
          readFileWorkspacePreview: async () => ({
            content: "import { api } from './api';\nconst { computeTotal } = api;\n",
          }),
        };
      }
      if (id.includes("workspace-owner")) {
        return { appendWorkspaceOwner() {}, workspaceRequestOwner: () => null };
      }
      if (id.includes("desktop/runtime")) {
        return { runtime: () => undefined };
      }
      if (id.includes("workspace-path")) {
        return { normalizeWorkspacePath: (p) => p };
      }
      throw new Error(`Unexpected import in file-viewer-extras: ${id}`);
    },
    URL,
    Set,
    Map,
    Promise,
    Math,
    Date,
  };
  vm.runInNewContext(extrasCode, extrasSandbox);
  const { classifyReferenceKindAtRange, queryFileViewerLsp, hydrateCrossFileLspPreviews } = extrasSandbox.exports;

  // Part A: Reproduce DiffPanel.tsx:1942-2021 left-side context menu -> runDiffLspNavigation
  // On left side (deleted line `  return legacyHelper(items);`), line.oldLine === 3 (0-based line 2), character === 9 ("legacyHelper").
  // DiffPanel reads current worktree preview (newFileContent) and passes line = 2 to queryFileViewerLsp!
  const intendedOldToken = oldFileContent.split("\n")[2].slice(9, 21);
  const actualNewLine3Text = newFileContent.split("\n")[2];
  const mismatchedNewToken = actualNewLine3Text.slice(9, 21);
  assert.equal(intendedOldToken, "legacyHelper");
  assert.notEqual(mismatchedNewToken, "legacyHelper");

  const outcome = await queryFileViewerLsp({
    workspaceRoot: "/workspace",
    filePath: "src/calc.ts",
    content: newFileContent, // DiffPanel.tsx:1995 reads current file content even when side === "left"
    language: "typescript",
    method: "definition",
    line: 3, // DiffPanel.tsx:1944,2017 passes 1-based lineNumber = line.oldLine === 3
    character: 9,
    symbolName: "legacyHelper",
  });
  assert.equal(outcome.ok, true);
  const lspLocations = await hydrateCrossFileLspPreviews({
    owner: { scopeId: "w", conversationId: null, environmentId: "", executionCwd: "/workspace", browserRoot: "/workspace" },
    locations: outcome.locations,
    symbolName: "computeTotal",
  });

  // Verify DiffPanel.tsx source lines 1942-2016 confirm left side uses oldLine + readFileWorkspacePreview(targetOwner, targetPath)
  const diffLines = diffSource.split(/\r?\n/);
  const leftSideSnippet = diffLines.slice(1941, 1956).join("\n");
  const navSnippet = diffLines.slice(1989, 2020).join("\n");
  assert.ok(leftSideSnippet.includes('side === "left" ? (line.oldLine ?? line.newLine) : (line.newLine ?? line.oldLine)'));
  assert.ok(navSnippet.includes("readFileWorkspacePreview(targetOwner, targetPath, controller.signal)"));
  assert.equal(navSnippet.includes("oldPath"), false);

  // Part B: Unknown reference kind is fabricated as "read" & filter bar renders on "definition"
  const destructureKind = classifyReferenceKindAtRange(
    "const { computeTotal } = api;",
    { start: { line: 1, character: 8 }, end: { line: 1, character: 20 } },
    "computeTotal",
  );
  assert.equal(destructureKind, "read");
  assert.equal(lspLocations[0].kind, "read");

  // Render production FileViewerLspReferences with action = "definition"
  const jsx = (type, props, key) => ({ type, props, key });
  let stateCursor = 0;
  const stateSlots = [];
  const reactStub = {
    useState(init) {
      const idx = stateCursor++;
      if (!(idx in stateSlots)) stateSlots[idx] = typeof init === "function" ? init() : init;
      return [stateSlots[idx], (v) => { stateSlots[idx] = typeof v === "function" ? v(stateSlots[idx]) : v; }];
    },
    useMemo: (fn) => fn(),
    useEffect() {},
    useRef: (v) => ({ current: v }),
  };
  const refsPanelCode = transpile(refsPanelSource, refsPanelPath);
  const panelSandbox = {
    exports: {},
    module: { exports: {} },
    require: (id) => {
      if (id === "react") return reactStub;
      if (id === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" };
      if (id.includes("i18n")) return { useI18n: () => ({ locale: "en-US", t: (k) => k }) };
      if (id.includes("icons")) return new Proxy({}, { get: (_t, k) => String(k) });
      if (id.includes("file-viewer-extras")) return extrasSandbox.exports;
      throw new Error(`Unexpected import in FileViewerLspReferences: ${id}`);
    },
  };
  vm.runInNewContext(refsPanelCode, panelSandbox);
  const tree = panelSandbox.exports.FileViewerLspReferences({
    method: "definition",
    symbolName: "computeTotal",
    language: "typescript",
    locations: lspLocations,
    loading: false,
    error: "",
    onSelectLocation() {},
    onClose() {},
  });
  const filterTabs = walkJsx(tree, (n) => n.props?.role === "tab");
  assert.equal(filterTabs.length, 5); // All, Definition, Read, Write, Calls rendered even when action === "definition"!

  const result = {
    issueId: "AUDIT261205-FE-035",
    hashes,
    reference: {
      asarMember: refMember,
      filterGateOffset,
      filterGateSnippet: refSource.slice(filterGateOffset - 40, filterGateOffset + 120),
    },
    findings: {
      leftSideOldLine: 3,
      intendedOldSymbol: intendedOldToken,
      actualNewLine3AtSameLineNumber: actualNewLine3Text,
      mismatchedSymbolResolvedOnNewContent: mismatchedNewToken,
      sentLspPayloadLine: capturedLspRequests[0].line,
      sentLspPayloadFirstLineOfContent: capturedLspRequests[0].documents[0].content.split("\n")[0],
      diffNavUsesOldPath: navSnippet.includes("oldPath"),
      fabricatedReferenceKindForDestructuringWithoutServerType: destructureKind,
      renderedFilterTabCountOnDefinitionAction: filterTabs.length,
    },
    limitations:
      "Executed production file-viewer-extras.ts and FileViewerLspReferences.tsx in Node VM with in-memory LSP response and verified DiffPanel.tsx lines 1942-2021 plus Codex 26.1123 674193.d0196a3384.js in memory. No browser DOM or live language server process.",
  };

  const outPath = path.join(__dirname, "probe_diff_lsp_left_side_mismatch.json");
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result, null, 2));
})();
