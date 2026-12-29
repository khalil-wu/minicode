import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

// Called only by the isolated production-desktop CI audit. Fixtures are real
// files; renderer setup uses existing public actions, never injected snapshots.
export async function auditProjectConfig({ page, app, workspace, profile, capture, checks, wire, trace }) {
  assert.equal(process.env.CI, "true");
  const projectFile = path.join(workspace, ".minicode", "config.toml");
  const userFile = path.join(profile, "settings.json");
  const trustFile = path.join(profile, "data", "trusted_workspaces.json");
  const initialProject = await readFile(projectFile, "utf8");
  const initialUser = await readFile(userFile, "utf8");
  const comments = initialProject.split(/\r?\n/).filter(line => line.trimStart().startsWith("#"));
  assert(comments.length > 0, "The real project fixture must contain preserved comments");
  const scope = page.getByRole("button", { name: /^配置范围，当前：/ });
  const verbosity = page.getByRole("button", { name: /^输出详细程度，当前：/ });
  const currentId = () => page.locator(".config-scope-select select").inputValue();
  const assertProjectFormatting = text => {
    for (const comment of comments) assert(text.includes(comment), `Project comment was lost: ${comment}`);
    assert(/^\s*network_access\s*=\s*true\b/m.test(text), "Unrelated project network access must survive verbosity edits");
  };
  const readCanonicalConfig = async (ownerWorkspace) => {
    const runtime = await page.evaluate(() => ({
      apiBaseUrl: window.__MINICODE_RUNTIME__.apiBaseUrl,
      runtimeToken: window.__MINICODE_RUNTIME__.runtimeToken,
    }));
    const url = new URL("/api/settings/agent-config", runtime.apiBaseUrl);
    if (ownerWorkspace) url.searchParams.set("workspace_root", ownerWorkspace);
    const res = await page.request.get(url.href, { headers: { "x-minicode-token": runtime.runtimeToken } });
    assert.equal(res.status(), 200);
    return res.json();
  };
  const writeVerbosity = async (label, _scopeId) => {
    await verbosity.click();
    await page.getByRole("option", { name: label, exact: true }).click();
    await page.getByRole("button", { name: `输出详细程度，当前：${label}`, exact: true }).waitFor();
    await page.waitForFunction(expected => {
      const btn = document.querySelector(`[aria-label="输出详细程度，当前：${expected}"]`);
      return Boolean(btn && !btn.disabled);
    }, label);
    return readCanonicalConfig(workspace);
  };
  const showConfig = async () => {
    const owner = await page.evaluate(() => window.__zustandStore.getState().workingDirectory);
    trace("config:reopen:request", { owner });
    await page.evaluate(() => {
      const state = window.__zustandStore.getState();
      state.setSettingsTab("config");
      if (!state.settingsOpen) state.toggleSettings();
    });
    await scope.waitFor();
    await page.waitForFunction(() => {
      const btn = document.querySelector('[aria-label^="输出详细程度，当前："]');
      return Boolean(btn && !btn.disabled);
    });
    assert.equal(await page.locator('[data-settings-tab="config"] p[role="alert"]').count(), 0,
      "Reopen must not accept a cached snapshot after a real config-load failure");
    trace("config:reopen:ready", { owner });
  };
  const hideSettings = () => page.evaluate(() => {
    const state = window.__zustandStore.getState();
    if (state.settingsOpen) state.toggleSettings();
  });
  const readWorkspaceFile = async ({ ownerWorkspace, sessionId, conversationId = "", file }) => {
    const runtime = await page.evaluate(() => ({
      apiBaseUrl: window.__MINICODE_RUNTIME__.apiBaseUrl,
      runtimeToken: window.__MINICODE_RUNTIME__.runtimeToken,
    }));
    const url = new URL("/api/workspace/file", runtime.apiBaseUrl);
    url.searchParams.set("workspace_root", ownerWorkspace);
    url.searchParams.set("session_id", sessionId);
    url.searchParams.set("conversation_id", conversationId);
    url.searchParams.set("path", file);
    const res = await page.request.get(url.href, { headers: { "x-minicode-token": runtime.runtimeToken } });
    assert.equal(res.status(), 200, await res.text());
    return res.json();
  };
  const compareWriteWorkspaceFile = async ({ ownerWorkspace, sessionId, conversationId = "", file, expectedHash, content }) => {
    const runtime = await page.evaluate(() => ({
      apiBaseUrl: window.__MINICODE_RUNTIME__.apiBaseUrl,
      runtimeToken: window.__MINICODE_RUNTIME__.runtimeToken,
    }));
    const url = new URL("/api/workspace/file/compare-write", runtime.apiBaseUrl);
    url.searchParams.set("workspace_root", ownerWorkspace);
    url.searchParams.set("session_id", sessionId);
    url.searchParams.set("conversation_id", conversationId);
    const res = await page.request.put(url.href, {
      headers: { "x-minicode-token": runtime.runtimeToken, "content-type": "application/json" },
      data: { path: file, expected_hash: expectedHash, content },
    });
    assert.equal(res.status(), 200, await res.text());
    return res.json();
  };
  const waitForFile = async file => {
    await page.waitForFunction(target => {
      const normalize = value => value.replaceAll("\\", "/");
      const targetNorm = normalize(target);
      const state = window.__zustandStore.getState();
      if (state.editorTabs.some(tab => normalize(tab.path) === targetNorm && !tab.loading)) return true;
      if (document.querySelector('[data-source-workbench="vscode"]')
          && state.editorOpenRequests.some(req => normalize(req.path) === targetNorm)) return true;
      return false;
    }, file);
    const result = await page.evaluate(target => {
      const normalize = value => value.replaceAll("\\", "/");
      const targetNorm = normalize(target);
      const state = window.__zustandStore.getState();
      const tab = state.editorTabs.find(item => normalize(item.path) === targetNorm);
      if (tab) return { mode: "tabs", tab };
      const request = state.editorOpenRequests.find(item => normalize(item.path) === targetNorm);
      return { mode: "vscode", request };
    }, file);
    if (result.mode === "tabs") assert.equal(result.tab.error ?? null, null);
    return result;
  };
  const snapshot = () => page.evaluate(() => {
    const state = window.__zustandStore.getState();
    return { workspace: state.workingDirectory, conversation: state.conversationId, draft: state.draft,
      attachments: state.attachments, hiddenDrafts: state.workspaceComposerDrafts,
      tabs: state.editorTabs.map(({ id, path, content, original, contentHash }) => ({ id, path, content, original, contentHash })),
      openRequests: state.editorOpenRequests.map(({ id, path, exact, preview, workspaceOwner }) => ({ id, path, exact, preview, workspaceOwner })) };
  });
  const assertRetained = (before, after) => {
    assert.equal(after.workspace, before.workspace);
    assert.equal(after.conversation, before.conversation);
    assert.equal(after.draft, before.draft);
    assert.deepEqual(after.attachments, before.attachments);
    assert.deepEqual(after.hiddenDrafts, before.hiddenDrafts);
    for (const tab of before.tabs) assert.deepEqual(after.tabs.find(item => item.id === tab.id), tab);
    for (const req of before.openRequests) assert.deepEqual(after.openRequests.find(item => item.id === req.id), req);
  };

  await scope.click();
  await page.getByRole("option", { name: path.basename(workspace), exact: true }).waitFor();
  const scopeMenu = page.getByRole("listbox", { name: "配置范围", exact: true });
  assert.equal(await scopeMenu.getByText("项目配置", { exact: true }).count(), 1);
  assert.equal(await scopeMenu.getByText("全局配置", { exact: true }).count(), 1);
  await capture("settings-06-project-scope-menu");
  await page.getByRole("option", { name: path.basename(workspace), exact: true }).click();
  const projectId = await currentId();
  const saved = await writeVerbosity("高", projectId);
  assert.equal(saved.scopes.find(item => item.id === projectId).values.model_verbosity, "high");
  let projectText = await readFile(projectFile, "utf8");
  assert(/^\s*model_verbosity\s*=\s*["']high["']/m.test(projectText));
  assertProjectFormatting(projectText);
  assert.equal(await readFile(userFile, "utf8"), initialUser);
  await page.getByRole("button", { name: "输出详细程度，当前：高", exact: true }).waitFor();
  await capture("settings-06-project-saved", { scopeId: projectId, file: projectFile });
  const unset = await writeVerbosity("模型默认", projectId);
  assert.equal(Object.hasOwn(unset.scopes.find(item => item.id === projectId).values, "model_verbosity"), false);
  projectText = await readFile(projectFile, "utf8");
  assert.equal(/^\s*model_verbosity\s*=/m.test(projectText), false);
  assertProjectFormatting(projectText);
  assert.equal(await readFile(userFile, "utf8"), initialUser);
  await page.getByRole("button", { name: "输出详细程度，当前：模型默认", exact: true }).waitFor();
  await capture("settings-06-project-unset");
  checks.push("Project scope writes and unsets the actual TOML field, retains comments and unrelated network access, and leaves the real User file unchanged");

  const initialTrust = await readFile(trustFile, "utf8");
  await writeFile(trustFile, JSON.stringify({ ...JSON.parse(initialTrust), roots: [] }));
  await page.locator(".settings-center-tabs").getByRole("button", { name: "常规", exact: true }).click();
  trace("config:disabled:request");
  await page.locator(".settings-center-tabs").getByRole("button", { name: "配置", exact: true }).click();
  const canonicalPayload = await readCanonicalConfig(workspace);
  const disabled = canonicalPayload.scopes.find(item => item.id === projectId);
  trace("config:disabled:canonical-read");
  assert(disabled.disabled_reason);
  const warning = page.locator(".config-scope-warning:not([data-diagnostic-code])");
  await warning.waitFor();
  assert.equal(await warning.innerText(), disabled.disabled_reason);
  for (const name of ["批准策略", "沙箱设置", "网页搜索", "输出详细程度", "推理摘要"]) {
    assert.equal(await page.getByRole("button", { name: new RegExp(`^${name}，当前：`) }).isDisabled(), true);
  }
  assert.equal(await page.getByRole("switch", { name: "允许网络访问" }).isDisabled(), true);
  assert.equal(await page.locator(".config-open-button").isDisabled(), false);
  await capture("settings-06-project-disabled", { disabledReason: disabled.disabled_reason });
  await writeFile(trustFile, initialTrust);
  trace("config:trust-restored:navigate");
  await page.locator(".settings-center-tabs").getByRole("button", { name: "常规", exact: true }).click();
  await page.locator(".settings-center-tabs").getByRole("button", { name: "配置", exact: true }).click();
  await warning.waitFor({ state: "hidden" });
  trace("config:trust-restored:ready");
  checks.push("An actual revoked CI trust ledger produces the original project disabled reason and disabled controls while the registered file opener remains available; the ledger is restored");

  const originalConversation = await page.evaluate(() => window.__zustandStore.getState().conversationId);
  const child = path.join(workspace, "project-child"), childConfig = path.join(child, ".minicode", "config.toml");
  const dirtyFile = path.join(child, "keep-unsaved.txt");
  await mkdir(path.dirname(childConfig), { recursive: true });
  await writeFile(childConfig, "# Child project config for the actual ancestor-open flow\n[sandbox_workspace_write]\nnetwork_access = true\n");
  await writeFile(dirtyFile, "CI disk content must remain unchanged\n");
  await hideSettings();
  trace("config:child:create");
  await page.evaluate(workspaceRoot => window.__zustandStore.getState().createConversation({ bindWorkspace: true, workspaceRoot, appMode: "cowork" }), child);
  await page.waitForFunction(({ root, previous }) => {
    const state = window.__zustandStore.getState();
    return state.conversationId !== previous && state.workingDirectory.replaceAll("\\", "/") === root.replaceAll("\\", "/");
  }, { root: child, previous: originalConversation });
  await page.locator(".composer-input-region [data-composer-input]:visible").first().fill("KEEP_CHILD_PROJECT_DRAFT");
  trace("config:child:editor-open");
  await page.evaluate(file => window.__zustandStore.getState().openEditorFile(file, undefined, { exact: true, preview: false }), dirtyFile);
  const dirtyOpened = await waitForFile(path.relative(child, dirtyFile));
  if (dirtyOpened.mode === "tabs") {
    await page.evaluate(({ file, content }) => window.__zustandStore.getState().updateTabContent(file, content), { file: dirtyOpened.tab.path, content: "CI unsaved editor buffer must survive registered opening\n" });
  } else {
    assert.equal(dirtyOpened.request.exact, true);
    assert.equal(dirtyOpened.request.preview, false);
  }
  await showConfig();
  assert.equal(await scope.innerText(), path.basename(child));
  await scope.click();
  await capture("settings-06-project-ancestor-menu");
  const ancestor = page.getByRole("option", { name: path.basename(workspace), exact: true });
  assert.equal(path.resolve(await ancestor.getAttribute("title")), projectFile);
  await ancestor.click();
  const beforeOpen = await snapshot();
  await page.locator(".config-open-button").click();
  await hideSettings();
  const openedResult = await waitForFile(projectFile);
  let saveEditor;
  if (openedResult.mode === "tabs") {
    const opened = openedResult.tab;
    assert.equal(opened.content, projectText);
    assert(opened.workspaceOwner.session_id, "The registered config must retain its actual backend session");
    assert.deepEqual(opened.workspaceOwner, { session_id: opened.workspaceOwner.session_id, conversation_id: "" });
    assertRetained(beforeOpen, await snapshot());
    assert.equal(await readFile(dirtyFile, "utf8"), "CI disk content must remain unchanged\n");
    await capture("settings-06-project-ancestor-open", { ownerWorkspace: child, fileWorkspace: workspace, file: projectFile });
    saveEditor = async contents => {
      await page.evaluate(({ file, content }) => window.__zustandStore.getState().updateTabContent(file, content), { file: opened.path, content: contents });
      const [response] = await Promise.all([
        page.waitForResponse(response => response.url().includes("/api/workspace/file/compare-write") && response.request().method() === "PUT"),
        page.evaluate(() => window.dispatchEvent(new Event("editor:save"))),
      ]);
      assert(response.ok(), await response.text());
      const request = new URL(response.url());
      assert.equal(request.searchParams.get("conversation_id"), "");
      assert.equal(request.searchParams.get("session_id"), opened.workspaceOwner.session_id);
      await page.waitForFunction(({ file, content }) => window.__zustandStore.getState().editorTabs.some(tab => tab.path === file && tab.original === content), { file: opened.path, content: contents });
      assert.equal(await readFile(projectFile, "utf8"), contents);
    };
  } else {
    const openedReq = openedResult.request;
    assert.equal(openedReq.exact, true);
    assert.equal(openedReq.preview, false);
    assert(openedReq.workspaceOwner?.session_id, "The registered config must retain its actual backend session");
    assert.deepEqual(openedReq.workspaceOwner, { session_id: openedReq.workspaceOwner.session_id, conversation_id: "" });
    assertRetained(beforeOpen, await snapshot());
    assert.equal(await readFile(dirtyFile, "utf8"), "CI disk content must remain unchanged\n");
    const backendFile = await readWorkspaceFile({
      ownerWorkspace: child,
      sessionId: openedReq.workspaceOwner.session_id,
      conversationId: "",
      file: projectFile,
    });
    assert.equal(backendFile.content, projectText);
    let currentHash = backendFile.content_hash;
    await capture("settings-06-project-ancestor-open", { ownerWorkspace: child, fileWorkspace: workspace, file: projectFile });
    saveEditor = async contents => {
      const savedFile = await compareWriteWorkspaceFile({
        ownerWorkspace: child,
        sessionId: openedReq.workspaceOwner.session_id,
        conversationId: "",
        file: projectFile,
        expectedHash: currentHash,
        content: contents,
      });
      currentHash = savedFile.content_hash;
      assert.equal(await readFile(projectFile, "utf8"), contents);
    };
  }
  await saveEditor("[ # temporary invalid project TOML to verify editor repair\n");
  await capture("settings-06-project-editor-invalid");
  await saveEditor(projectText);
  await capture("settings-06-project-editor-repaired");
  assert.equal(await readFile(userFile, "utf8"), initialUser);
  assert.equal(await readFile(dirtyFile, "utf8"), "CI disk content must remain unchanged\n");
  checks.push({ scenario: "Registered ancestor config opens and repairs invalid TOML through its real session editor context, without switching workspace or changing the existing dirty buffer and chat draft", file: projectFile, workspace: child, processId: app.process().pid });
  const restoreAt = wire.length;
  await page.evaluate(id => window.__zustandStore.getState().requestConversationSwitch(id), originalConversation);
  await page.waitForFunction(({ id, root }) => {
    const state = window.__zustandStore.getState();
    return state.conversationId === id && state.pendingConversationSwitchId === null
      && state.workingDirectory.replaceAll("\\", "/") === root.replaceAll("\\", "/");
  }, { id: originalConversation, root: workspace });
  assert(wire.slice(restoreAt).some(row => row.direction === "server" && row.message.type === "conversation.switched"
    && row.message.conversation_id === originalConversation && row.message.client_command_type === "conversation.switch"));
  // Source's compact settings fit the tall audit window. Use a real smaller
  // viewport for the parent-scroll case instead of adding synthetic content.
  const previousViewport = page.viewportSize();
  await page.setViewportSize({ width: previousViewport.width, height: 560 });
  // Observe the real final reopen without retries: a prior run lost its scope
  // menu here. Keep the event order to distinguish focus/scroll from config load.
  await page.evaluate(() => {
    const events = [];
    const describe = node => node instanceof Element ? { tag: node.tagName, className: node.className,
      role: node.getAttribute("role"), label: node.getAttribute("aria-label") } : { name: node?.constructor.name };
    const record = (kind, details = {}) => events.push({ at: performance.now(), kind, ...details,
      active: describe(document.activeElement), scrollTop: document.querySelector(".settings-center-main").scrollTop,
      open: document.querySelector(".config-scope-select").dataset.open,
      triggerDisabled: document.querySelector(".config-scope-select .mc-select-trigger").disabled,
      fieldDisabled: document.querySelector('[aria-label^="输出详细程度，当前："]').disabled });
    const onEvent = event => record(event.type, { target: describe(event.target), related: describe(event.relatedTarget),
      path: event.composedPath().slice(0, 5).map(describe) });
    const kinds = ["pointerdown", "pointerup", "click", "focusin", "focusout", "scroll", "resize"];
    for (const kind of kinds) window.addEventListener(kind, onEvent, true);
    const observer = new MutationObserver(changes => {
      for (const change of changes) if (change.target.matches(".config-scope-select, .config-scope-select .mc-select-trigger")) {
        record("mutation", { target: describe(change.target), attribute: change.attributeName,
          before: change.oldValue, after: change.target.getAttribute(change.attributeName) });
      }
    });
    observer.observe(document.querySelector(".config-scope-select"), { attributes: true, subtree: true,
      attributeOldValue: true, attributeFilter: ["data-open", "disabled"] });
    record("before-reopen");
    window.__finishConfigReopenAudit = () => {
      record("finished");
      for (const kind of kinds) window.removeEventListener(kind, onEvent, true);
      observer.disconnect();
      delete window.__finishConfigReopenAudit;
      return events;
    };
  });
  try {
    await showConfig();
    await scope.click();
    const reopened = page.getByRole("listbox", { name: "配置范围", exact: true });
    await page.waitForFunction(() => document.activeElement === document.querySelector('.mc-select-popover[aria-label="配置范围"]'));
    const initialScroll = await page.locator(".settings-center-main").evaluate(element => {
      const before = element.scrollTop;
      element.scrollTop += 40;
      return { before, delta: element.scrollTop - before };
    });
    assert.equal(initialScroll.delta, 40);
    await page.waitForFunction(() => {
      const menu = document.querySelector('.mc-select-popover[aria-label="配置范围"]');
      const trigger = document.querySelector(".config-scope-select .mc-select-trigger");
      return menu && Math.abs(menu.getBoundingClientRect().top - trigger.getBoundingClientRect().bottom - 6) <= 1;
    });
    assert.equal(await reopened.isVisible(), true);
    await capture("settings-06-project-reopen-scrolled-menu", { initialScroll });
    await page.getByRole("option", { name: "用户配置", exact: true }).click();
    await page.getByRole("button", { name: "配置范围，当前：用户配置", exact: true }).waitFor();
    await page.locator(".settings-center-main").evaluate((element, top) => { element.scrollTop = top; }, initialScroll.before);
    checks.push("Reopening Configuration observes its own real workspace GET headers and loaded controls; the mouse-open scope menu retains container focus, follows an actual 40px parent scroll and selects User without a retry");
  } finally {
    checks.push({ scenario: "Actual final Configuration reopen and scope selection event order",
      events: await page.evaluate(() => window.__finishConfigReopenAudit()) });
    await page.setViewportSize(previousViewport);
  }
}
