/* Controlled in-memory probe for AUDIT261205-FE-034:
 * WorkbookEditor / PresentationEditor fake save in non-Electron Web mode,
 * stale initialCsvContent overwrite on reopen, missing App.tsx route props,
 * and unbound filePath after first desktop Save As.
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

(async () => {
  const clientPath = "frontend/src.v2/lib/artifact-session-client.ts";
  const workbookPath = "frontend/src.v2/editors/WorkbookEditor.tsx";
  const presentationPath = "frontend/src.v2/editors/PresentationEditor.tsx";
  const viewerPath = "frontend/src.v2/panels/FileViewerPanel.tsx";
  const appPath = "frontend/src.v2/App.tsx";

  const clientSource = readSource(clientPath);
  const workbookSource = readSource(workbookPath);
  const presentationSource = readSource(presentationPath);
  const viewerSource = readSource(viewerPath);
  const appSource = readSource(appPath);

  const refMember = "webview/assets/async/115009.af0b666579.js";
  const refSource = readAsarMember(refMember);
  const refSessionOffset = refSource.indexOf("c.appServices?.artifactSessions");
  assert.ok(refSessionOffset > 0);

  const extrasPath = "frontend/src.v2/panels/file-viewer-extras.ts";
  const navPath = "frontend/src.v2/lib/artifact-editor-navigation.ts";
  const extrasSource = readSource(extrasPath);
  const navSource = readSource(navPath);

  // Compile real file-viewer-extras and artifact-editor-navigation in memory
  const extrasSandbox = {
    exports: {},
    module: { exports: {} },
    require: () => ({}),
    URL,
    Set,
    Map,
    Promise,
    Math,
    Date,
  };
  vm.runInNewContext(transpile(extrasSource, extrasPath), extrasSandbox);

  const navSandbox = {
    exports: {},
    module: { exports: {} },
    require: (id) => {
      if (id === "react") return { useSyncExternalStore: () => null };
      return {};
    },
    Set,
    Map,
  };
  vm.runInNewContext(transpile(navSource, navPath), navSandbox);

  // Compile and execute production artifactSessionClient in non-Electron Web mode (no desktop bridge).
  const backendWrites = [];
  const clientCode = transpile(clientSource, clientPath);
  const sandbox = {
    exports: {},
    module: { exports: {} },
    require: (id) => {
      if (id === "../desktop/runtime") return { desktop: () => undefined, isDesktop: () => false };
      if (id === "../panels/file-viewer-extras") return extrasSandbox.exports;
      if (id === "./artifact-editor-navigation") return navSandbox.exports;
      throw new Error(`Unexpected import in artifact-session-client: ${id}`);
    },
    window: { __MINICODE_RUNTIME__: {} },
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    DataView,
    Blob,
    atob,
    btoa,
    crypto,
    Math,
    Date,
    Set,
    Map,
    Promise,
    fetch: async (...args) => {
      backendWrites.push(args);
      throw new Error("Unexpected network fetch");
    },
  };
  vm.runInNewContext(clientCode, sandbox);
  const { artifactSessionClient, buildInitialSpreadsheetFromCsv } = sandbox.exports;

  assert.equal(artifactSessionClient.hasDesktopHost(), false);

  // Step 1: Open workspace CSV from FileViewerPanel (passes initialCsvContent = stale preview.content).
  const staleDiskCsv = "name,score\nAlice,10\n";
  const initialState1 = buildInitialSpreadsheetFromCsv(staleDiskCsv, "scores", { delimiter: "," });
  const handle1 = await artifactSessionClient.create({
    artifactType: "spreadsheet",
    filePath: "/workspace/scores.csv",
    title: "scores.csv",
    initialState: initialState1,
  });
  const opened1 = handle1.snapshot;
  const sheetId1 = opened1.state.sheets[0].id;
  assert.equal(opened1.state.sheets[0].cells.B2.value, 10);

  // Step 2: User edits B2 -> 99 and clicks Save in WorkbookEditor (calls markSaved(sessionId) with NO writeLocalFile).
  const editedRes = await artifactSessionClient.applyOps(opened1.sessionId, [
    { type: "cell.set", sheetId: sheetId1, cell: "B2", value: 99 },
  ]);
  assert.equal(editedRes.snapshot.dirty, true);
  assert.equal(editedRes.snapshot.state.sheets[0].cells.B2.value, 99);

  const savedSnapshot = await artifactSessionClient.markSaved(opened1.sessionId);
  // markSaved clears dirty & sets syncState="synced" without persistLocalBytes, triggering pushToast("Workbook saved to file", "success") in WorkbookEditor.tsx:715!
  assert.equal(savedSnapshot.dirty, false);
  assert.equal(savedSnapshot.syncState, "synced");
  assert.equal(backendWrites.length, 0);

  // Step 3: User closes WorkbookEditor (close) and clicks "Open in Workbook Editor" again from FileViewerPanel.
  // Because nothing was written to backend disk, FileViewerPanel still passes initialCsvContent = staleDiskCsv,
  // so WorkbookEditor constructs a truthy initialState and artifactSessionClient.create skips localPersistedFiles!
  await artifactSessionClient.close(opened1.sessionId);
  const initialState2 = buildInitialSpreadsheetFromCsv(staleDiskCsv, "scores", { delimiter: "," });
  const handle2 = await artifactSessionClient.create({
    artifactType: "spreadsheet",
    filePath: "/workspace/scores.csv",
    title: "scores.csv",
    initialState: initialState2,
  });
  const reopenedValue = handle2.snapshot.state.sheets[0].cells.B2.value;
  assert.equal(reopenedValue, 10); // User's "saved" 99 is silently lost on reopen!

  // AST check on App.tsx JSX props passed to <WorkbookEditor /> and <PresentationEditor />
  const appAst = ts.createSourceFile(appPath, appSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const passedProps = {};
  function visit(node) {
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
      const tag = node.tagName.getText(appAst);
      if (tag === "WorkbookEditor" || tag === "PresentationEditor") {
        passedProps[tag] = node.attributes.properties
          .filter(ts.isJsxAttribute)
          .map((attr) => attr.name.getText(appAst));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(appAst);

  assert.equal(passedProps.WorkbookEditor.includes("delimiter"), false);
  assert.equal(passedProps.WorkbookEditor.includes("sourceFormat"), false);
  assert.equal(passedProps.WorkbookEditor.includes("sourceBytesBase64"), false);
  assert.equal(passedProps.PresentationEditor.includes("sourceBytesBase64"), false);

  // Verify WorkbookEditor & PresentationEditor call markSaved without writeWorkspaceFile / writeLocalFile
  const workbookCallsWriteWorkspaceFile = workbookSource.includes("writeWorkspaceFile");
  const presentationCallsWriteWorkspaceFile = presentationSource.includes("writeWorkspaceFile");
  assert.equal(workbookCallsWriteWorkspaceFile, false);
  assert.equal(presentationCallsWriteWorkspaceFile, false);

  const result = {
    issueId: "AUDIT261205-FE-034",
    hashes,
    reference: {
      asarMember: refMember,
      artifactSessionsOffset: refSessionOffset,
      returnsNullWhenServiceUnavailable: refSource.slice(refSessionOffset - 30, refSessionOffset + 95),
    },
    findings: {
      hasDesktopHostInWebMode: artifactSessionClient.hasDesktopHost(),
      markSavedReturnedSyncedWithoutDiskWrite: savedSnapshot.syncState === "synced" && savedSnapshot.dirty === false,
      backendWriteRequestsCount: backendWrites.length,
      valueBeforeCloseAfterSave: editedRes.snapshot.state.sheets[0].cells.B2.value,
      valueAfterCloseAndReopenFromFileViewer: reopenedValue,
      workbookCallsWriteWorkspaceFile,
      presentationCallsWriteWorkspaceFile,
      appJsxProps: passedProps,
      viewerPassesStalePreviewContent: viewerSource.includes('initialCsvContent: preview?.content ?? ""'),
    },
    limitations:
      "Executed production artifact-session-client.ts in Node VM without Electron desktop bridge and AST-parsed App.tsx/WorkbookEditor.tsx/PresentationEditor.tsx/FileViewerPanel.tsx. Did not launch browser DOM or Electron.",
  };

  const outPath = path.join(__dirname, "probe_artifact_web_save_loss.json");
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result, null, 2));
})();
