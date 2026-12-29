"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { attachGuestAutofill, fillBrowserForm, valuesForAutofill } = require("../../browser-autofill");

function formFixture(origin = "https://example.test") {
  class Input {
    constructor(type, autocomplete = "") { this.type = type; this.autocomplete = autocomplete; this.events = []; this.disabled = false; this.readOnly = false; this.isConnected = true; }
    set value(value) { this.currentValue = value; }
    get value() { return this.currentValue || ""; }
    dispatchEvent(event) { this.events.push(event.type); }
  }
  class Textarea extends Input {}
  class Select extends Input {}
  const username = new Input("text", "username");
  const password = new Input("password", "current-password");
  const email = new Input("email", "email");
  const address = new Input("text", "address-line1");
  const hidden = new Input("hidden", "address-line1");
  const fields = [username, password, email, address, hidden];
  const form = { querySelectorAll: () => fields };
  for (const field of fields) field.form = form;
  const listeners = new Map();
  const document = { activeElement: password, querySelectorAll: () => fields,
    addEventListener(type, listener) { listeners.set(type, listener); },
    removeEventListener(type, listener) { if (listeners.get(type) === listener) listeners.delete(type); } };
  for (const field of fields) field.ownerDocument = document;
  const globals = { location: { origin }, document, HTMLInputElement: Input, HTMLTextAreaElement: Textarea, HTMLSelectElement: Select,
    Event: class { constructor(type) { this.type = type; } } };
  const run = (kind, values, expectedOrigin = origin, handle = "fixture-form") => vm.runInNewContext(`(${fillBrowserForm.toString()})(${JSON.stringify(kind)},${JSON.stringify(values)},${JSON.stringify(expectedOrigin)},${JSON.stringify(handle)})`, globals);
  return { globals, username, password, email, address, hidden, run,
    changed: (type, target) => listeners.get(type)?.({ target }), pending: () => listeners.size,
    fill: (kind, values, expectedOrigin = origin) => {
      run("prepare", null, expectedOrigin);
      const targets = run("check", kind, expectedOrigin);
      return targets ? run(kind, valuesForAutofill(kind, values, targets), expectedOrigin) : false;
    } };
}

function menuFixture(form = formFixture(), { chinese = false } = {}) {
  const templates = [], prompts = [], logs = [], selections = [], inspected = [];
  let destroyed = false;
  const frame = { url: "https://example.test/login", detached: false, isDestroyed: () => false,
    get origin() { return new URL(this.url).origin; },
    async executeJavaScript(expression) { selections.push(expression); return vm.runInNewContext(expression, form.globals); } };
  const contents = Object.assign(new EventEmitter(), { url: "https://example.test/login", getURL() { return this.url; }, isDestroyed: () => destroyed,
    inspectElement(x, y) { inspected.push({ x, y }); },
    executeJavaScript() { assert.fail("autofill must never execute in the main WebContents instead of its captured frame"); } });
  let resolved = 0;
  const repository = { listPasswords: () => ({ available: true }), captureAutofillRevision: () => () => true,
    autofillChoices(_origin, { password, contact }) {
      return { passwords: password ? [{ id: "saved", username: "test-user" }] : [],
        contacts: contact ? [{ id: "contact", label: "Test Person" }] : [] };
    },
    passwordForFill(id, origin) { resolved++; assert.equal(id, "saved"); assert.equal(origin, "https://example.test"); return { username: "test-user", password: "test-secret" }; },
    contactForFill() { return { fullName: "Test Person", email: "test@example.test", addressLine1: "123 Test St" }; } };
  const entry = { presented: true, navigationVersion: 0, view: { webContents: contents }, window: { isDestroyed: () => false } };
  let current = repository;
  attachGuestAutofill(entry, () => current, { text: (en, zh) => chinese ? zh : en, appendDesktopLog: message => logs.push(message),
    Menu: { buildFromTemplate(items) { templates.push(items); return { popup(options) { this.options = options; selections.push(options); } }; } },
    dialog: { async showMessageBox(_owner, prompt) { prompts.push(prompt); } } });
  return { form, frame, contents, entry, templates, prompts, logs, selections, inspected, repository,
    replaceRepository: () => { current = { ...repository }; },
    destroyContents: () => { destroyed = true; },
    resolved: () => resolved,
    async open(target = frame, extra = {}) { contents.emit("context-menu", {}, { isEditable: true, frame: target, frameURL: target?.url, ...extra }); await new Promise(resolve => setImmediate(resolve)); return templates.at(-1); },
    async choose(kind = "password") { const template = templates.at(-1); const label = kind === "password" ? (chinese ? "密码" : "Passwords") : (chinese ? "联系信息" : "Contact info"); template.find(item => item.label === label).submenu[0].click(); await new Promise(resolve => setImmediate(resolve)); },
  };
}

test("credential fill changes the selected form and dispatches input events without submitting", () => {
  const form = formFixture();
  assert.equal(form.fill("password", { username: "test-user", password: "test-password" }), true);
  assert.equal(form.username.value, "test-user");
  assert.equal(form.password.value, "test-password");
  assert.deepEqual(form.password.events, ["input", "change"]);
  assert.equal(form.email.value, "");
  const changed = formFixture("https://other.test");
  assert.equal(changed.fill("password", { username: "test-user", password: "test-password" }, "https://example.test"), false);
  assert.equal(changed.password.value, "");
});

test("contact fill consumes recognized autocomplete fields without touching passwords or hidden inputs", () => {
  const form = formFixture();
  form.globals.document.activeElement = form.email;
  assert.equal(form.fill("contact", { fullName: "Test Person", email: "test@example.test", addressLine1: "123 Test St" }), true);
  assert.equal(form.email.value, "test@example.test");
  assert.equal(form.address.value, "123 Test St");
  assert.equal(form.password.value, "");
  assert.equal(form.hidden.value, "");
});

test("a login email requests both menu sections together and checks access again on selection", async () => {
  const h = menuFixture();
  h.form.username.type = "email";
  h.form.globals.document.activeElement = h.form.username;
  const calls = [];
  const choices = h.repository.autofillChoices;
  h.repository.autofillChoices = (origin, fields) => {
    calls.push({ origin, ...fields });
    return choices(origin, fields);
  };
  const menu = await h.open();
  assert.deepEqual(calls, [{ origin: "https://example.test", password: true, contact: true }]);
  assert.deepEqual(menu.slice(0, 2).map(item => item.label), ["Passwords", "Contact info"]);
  assert.equal(h.resolved(), 0);
  h.repository.passwordForFill = () => { throw new Error("Secure storage unavailable"); };
  await h.choose();
  assert.equal(h.prompts[0].detail, "Secure storage unavailable");
  assert.equal(h.form.username.value, "");
  assert.equal(h.form.password.value, "");
  assert.equal(Object.getOwnPropertyNames(h.form.globals).some(key => key.startsWith("__minicode_autofill_")), false);
});

test("opening an editable guest menu does not query the password inventory", async () => {
  const h = menuFixture();
  let inventoryCalls = 0;
  h.repository.listPasswords = () => { inventoryCalls++; return { available: true }; };
  h.repository.autofillChoices = () => ({ passwords: [], contacts: [] });
  const menu = await h.open();
  assert.equal(inventoryCalls, 0);
  assert.equal(menu.some(item => item.label === "Passwords" || item.label === "Contact info"), false);
  assert.equal(h.prompts.length, 0);
});

test("native choices contain metadata only and resolve credentials after explicit owner selection", async () => {
  const h = menuFixture();
  const template = await h.open();
  assert.equal(h.resolved(), 0);
  assert.equal(JSON.stringify(template).includes("test-secret"), false);
  await h.choose();
  assert.equal(h.resolved(), 1);
  assert.equal(h.form.password.value, "test-secret");
  assert.equal(h.prompts.length, 0); assert.equal(h.logs.length, 0);
  assert.equal(Object.getOwnPropertyNames(h.form.globals).some(key => key.startsWith("__minicode_autofill_")), false);
});

test("contact values preserve aliases, compound names, address lines, and email and phone type fallbacks", () => {
  const record = { fullName: "Lee Van Stone", organization: "Test Org", addressLine1: "10 Test Rd", addressLine2: "Floor 2",
    city: "Test City", region: "Test Region", postalCode: "10001", country: "Test Country", email: "test@example.invalid", phone: "555" };
  const tokens = ["name", "given-name", "family-name", "organization", "street-address", "address-line1", "address-line2",
    "address-level2", "address-level1", "postal-code", "country", "country-name", "email", "tel"];
  const contacts = tokens.map(token => ({ token, type: "text" }));
  contacts.push({ token: "username", type: "email" }, { token: "", type: "tel" });
  assert.deepEqual(valuesForAutofill("contact", record, { contacts }), [
    "Lee Van Stone", "Lee", "Van Stone", "Test Org", "10 Test Rd\nFloor 2", "10 Test Rd", "Floor 2",
    "Test City", "Test Region", "10001", "Test Country", "Test Country", "test@example.invalid", "555",
    "test@example.invalid", "555",
  ]);
});

test("an explicit fill sends only values for the matched controls to its original guest", async () => {
  const h = menuFixture();
  h.form.globals.document.activeElement = h.form.email;
  h.form.address.autocomplete = "given-name";
  h.repository.contactForFill = () => ({ id: "private-record-id", createdAt: 123456, updatedAt: 123457,
    fullName: "Sam UnusedFamily", email: "sam@example.invalid", phone: "unused-phone", addressLine1: "Unused Street" });
  await h.open();
  await h.choose("contact");
  assert.equal(h.form.email.value, "sam@example.invalid");
  assert.equal(h.form.address.value, "Sam");
  const command = h.selections.at(-1);
  assert.match(command, /sam@example\.invalid/);
  for (const unused of ["private-record-id", "123456", "123457", "UnusedFamily", "unused-phone", "Unused Street"]) {
    assert.equal(command.includes(unused), false);
  }

  const passwordOnly = menuFixture();
  passwordOnly.form.username.type = "hidden";
  await passwordOnly.open();
  await passwordOnly.choose();
  assert.equal(passwordOnly.form.password.value, "test-secret");
  assert.equal(passwordOnly.form.username.value, "");
  assert.equal(passwordOnly.selections.at(-1).includes("test-user"), false);
});

test("contact assignment and cleanup errors never echo supplied values in the dialog or logs", async () => {
  const h = menuFixture();
  h.form.globals.document.activeElement = h.form.email;
  await h.open();
  const execute = h.frame.executeJavaScript;
  h.frame.executeJavaScript = async (script, userGesture) => {
    if (userGesture) throw new Error("test@example.test synthetic assignment failure");
    const result = await execute(script);
    if (script.includes(')("release",null,')) throw new Error("test@example.test synthetic release failure");
    return result;
  };
  await h.choose("contact");
  assert.equal(h.prompts[0].detail.includes("test@example.test"), false);
  assert.ok(h.logs.some(message => message.includes("release failed")));
  assert.equal(h.logs.some(message => message.includes("test@example.test")), false);
  assert.equal(h.form.pending(), 0);
});

test("cross-origin frames and navigation while the owner menu is open cannot receive saved data", async () => {
  const h = menuFixture();
  const crossOrigin = await h.open({ ...h.frame, url: "https://other.test/form", origin: "https://other.test" });
  assert.equal(crossOrigin.some(item => ["Passwords", "Contact info"].includes(item.label)), false);
  assert.equal(crossOrigin.some(item => item.label === "Inspect"), true);
  assert.equal(h.resolved(), 0);
  await h.open();
  h.contents.emit("did-start-navigation", { frame: h.frame, isSameDocument: false });
  h.contents.url = "https://other.test/";
  await h.choose();
  assert.equal(h.resolved(), 0);
  assert.equal(h.prompts.length, 1);
});

test("late menu choices require the same guest, owner, and uninterrupted active tab", async () => {
  for (const [reason, change] of [
    ["window", { window: { isDestroyed: () => false } }],
    ["conversation", { conversationId: "different" }],
    ["returned to original window", { ownershipVersion: 2 }],
    ["hidden tab", { presented: false }],
    ["reactivated tab", { presentationVersion: 1 }],
    ["suspended", { isSuspended: true }],
    ["remounted", { mountGeneration: 2 }],
    ["handoff", { awaitingHandoff: true }],
    ["closing", { pendingTeardown: { reason: "closed" } }],
    ["replacement view", { view: {} }],
  ]) {
    const h = menuFixture();
    h.form.globals.document.activeElement = h.form.email;
    let lookups = 0;
    h.repository.contactForFill = () => { lookups++; return { fullName: "Test", email: "fixture@example.invalid" }; };
    await h.open();
    Object.assign(h.entry, change);
    await h.choose("contact");
    assert.equal(lookups, 0, reason);
    assert.equal(h.form.email.value, "", reason);
    assert.equal(h.prompts.length, 0, reason);
    assert.equal(Object.getOwnPropertyNames(h.form.globals).some(key => key.startsWith("__minicode_autofill_")), false, reason);
  }
});

test("an owner change during form preparation releases the target without opening a menu", async () => {
  const h = menuFixture();
  const pending = h.open();
  h.entry.ownershipVersion = 1;
  await pending;
  assert.equal(h.templates.length, 0);
  assert.equal(h.prompts.length, 0);
  assert.equal(Object.getOwnPropertyNames(h.form.globals).some(key => key.startsWith("__minicode_autofill_")), false);
});

test("main document navigation also expires an embedded frame's form selection", async () => {
  const h = menuFixture();
  h.frame.url = "https://example.test/embedded-form";
  await h.open();
  h.entry.documentVersion = 1;
  await h.choose();
  assert.equal(h.resolved(), 0);
  assert.equal(h.form.password.value, "");
  assert.match(h.prompts[0].detail, /page changed/);
});

test("an owner change during contact lookup releases the form without writing to the new owner", async () => {
  const h = menuFixture();
  h.form.globals.document.activeElement = h.form.email;
  h.repository.contactForFill = () => {
    h.entry.ownershipVersion = 1;
    return { fullName: "Test", email: "fixture@example.invalid" };
  };
  await h.open();
  await h.choose("contact");
  assert.equal(h.form.email.value, "");
  assert.equal(h.prompts.length, 0);
  assert.equal(Object.getOwnPropertyNames(h.form.globals).some(key => key.startsWith("__minicode_autofill_")), false);
});

test("a late choice must still belong to the same repository and unchanged selection", async () => {
  for (const during of ["replacement", "open", "validation", "lookup"]) {
    const h = menuFixture();
    let valid = true;
    h.repository.captureAutofillRevision = () => kind => kind === "password" && valid;
    await h.open();
    if (during === "replacement") h.replaceRepository();
    if (during === "open") valid = false;
    if (during === "validation") {
      const evaluate = h.frame.executeJavaScript;
      h.frame.executeJavaScript = async script => {
        valid = false;
        return evaluate(script);
      };
    }
    if (during === "lookup") {
      const lookup = h.repository.passwordForFill;
      h.repository.passwordForFill = (...args) => { valid = false; return lookup(...args); };
    }
    await h.choose();
    assert.equal(h.resolved(), during === "lookup" ? 1 : 0);
    assert.equal(h.form.password.value, "");
    assert.equal(h.form.pending(), 0);
    assert.equal(h.prompts.length, 0);
  }
});

test("same-origin iframe fill uses the original frame and native menu frame target", async () => {
  const h = menuFixture(); h.frame.url = "https://example.test/embedded-form";
  await h.open();
  assert.equal(h.selections.find(value => typeof value === "object").frame, h.frame);
  await h.choose();
  assert.equal(h.form.username.value, "test-user"); assert.equal(h.form.password.value, "test-secret");
});

test("same-origin same-URL navigation invalidates an open fill menu before credential lookup", async () => {
  const h = menuFixture(); await h.open();
  h.contents.emit("did-start-navigation", { frame: h.frame, isSameDocument: false });
  await h.choose();
  assert.equal(h.resolved(), 0); assert.equal(h.form.password.value, "");
  assert.match(h.prompts[0].detail, /page changed/);
});

test("form target identity survives focus changes and refuses a replaced form or document", () => {
  const form = formFixture();
  form.run("prepare", null);
  form.globals.document.activeElement = form.email;
  assert.equal(form.run("password", { username: "u", password: "secret" }), true);
  assert.equal(form.password.value, "secret");
  form.run("prepare", null);
  form.email.form = { querySelectorAll: () => [] };
  assert.equal(form.run("contact", { fullName: "P", email: "new@example.test" }), false);
  const another = formFixture(); another.run("prepare", null);
  another.globals.document = { activeElement: another.password };
  assert.equal(another.run("password", { username: "u", password: "new-secret" }), false);
  assert.equal(another.password.value, "");
});

test("changing a prepared form expires the selection before contact lookup", async () => {
  for (const mutate of [
    h => { h.form.email.isConnected = false; },
    h => { h.form.email.autocomplete = "username"; },
    h => { h.form.address.name = "other-address"; },
    h => { h.form.address.disabled = true; },
    h => { h.form.address.form = {}; },
    h => { h.form.address.value = "Keep me"; h.form.changed("input", h.form.address); },
  ]) {
    const h = menuFixture();
    h.form.globals.document.activeElement = h.form.email;
    let lookups = 0;
    h.repository.contactForFill = () => { lookups++; return { fullName: "Test", email: "fixture@example.invalid" }; };
    await h.open();
    mutate(h);
    await h.choose("contact");
    assert.equal(lookups, 0);
    assert.equal(h.form.email.value, "");
    assert.equal(h.form.pending(), 0);
    assert.match(h.prompts[0].detail, /no matching fields/);
  }
});

test("credential fill refuses edits to the paired login controls without snapshotting their values", async () => {
  const h = menuFixture();
  await h.open();
  h.form.username.value = "New login";
  h.form.changed("input", h.form.username);
  await h.choose();
  assert.equal(h.resolved(), 0);
  assert.equal(h.form.username.value, "New login");
  assert.equal(h.form.password.value, "");
  assert.equal(h.form.pending(), 0);

  // Edits to separate contact fields leave the login pair eligible.
  await h.open();
  h.form.changed("input", h.form.address);
  await h.choose();
  assert.equal(h.resolved(), 1);
  assert.equal(h.form.pending(), 0);
});

test("an input event that removes the paired password field interrupts the fill", () => {
  const h = formFixture();
  h.username.dispatchEvent = () => { h.password.isConnected = false; };
  assert.equal(h.fill("password", { username: "demo", password: "synthetic" }), false);
  assert.equal(h.password.value, "");
  assert.equal(h.pending(), 0);
});

test("changes while resolving a contact do not overwrite the new form values", async () => {
  const h = menuFixture();
  h.form.globals.document.activeElement = h.form.email;
  h.repository.contactForFill = () => {
    h.form.address.value = "Keep me";
    h.form.changed("change", h.form.address);
    return { fullName: "Test", email: "fixture@example.invalid", addressLine1: "Test address" };
  };
  await h.open();
  await h.choose("contact");
  assert.equal(h.form.address.value, "Keep me");
  assert.equal(h.form.email.value, "");
  assert.equal(h.form.pending(), 0);
});

test("new-password-only and unrelated editable fields do not get saved-credential menu entries", async () => {
  const h = menuFixture(); h.form.password.autocomplete = "new-password";
  const first = await h.open();
  assert.equal(first.some(item => ["Passwords", "Contact info"].includes(item.label)), false);
  assert.equal(first.some(item => item.label === "Inspect"), true);
  assert.equal(h.resolved(), 0);
  h.form.globals.document.activeElement = h.form.hidden;
  const second = await h.open();
  assert.equal(second.some(item => ["Passwords", "Contact info"].includes(item.label)), false);
  assert.equal(second.some(item => item.label === "Inspect"), true);
  assert.equal(h.resolved(), 0);
});

test("cancel closes the menu target and Chinese errors retain no password value", async () => {
  const h = menuFixture(undefined, { chinese: true }); await h.open();
  assert.equal(h.templates[0][0].label, "密码");
  h.selections.find(value => typeof value === "object").callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.form.pending(), 0);
  assert.equal(Object.getOwnPropertyNames(h.form.globals).some(key => key.startsWith("__minicode_autofill_")), false);
  await h.open();
  const evaluate = h.frame.executeJavaScript;
  h.frame.executeJavaScript = async (script, userGesture) => {
    if (userGesture) throw new Error("target failure test-secret");
    return evaluate(script);
  };
  await h.choose();
  assert.equal(h.prompts[0].message, "无法填写此表单。");
  assert.equal(h.prompts[0].detail.includes("test-secret"), false);
  assert.equal(h.prompts[0].detail.includes("[redacted]"), true);
  assert.equal(h.logs.join("\n").includes("test-secret"), false);
});

test("page context menu offers localized Inspect on non-editable and editable pages and releases autofill targets", async () => {
  const h = menuFixture();
  const nonEditable = await h.open(h.frame, { isEditable: false, selectionText: "", x: 124.6, y: 88.2 });
  assert.deepEqual(nonEditable.map(item => item.label), ["Back", "Forward", "Reload", undefined, "Inspect"]);
  nonEditable.at(-1).click();
  assert.deepEqual(h.inspected, [{ x: 125, y: 88 }]);
  assert.equal(h.resolved(), 0);

  const selectedTextMenu = await h.open(h.frame, { isEditable: false, selectionText: "hello", x: 10, y: 20 });
  assert.deepEqual(selectedTextMenu.map(item => item.label ?? item.role ?? item.type), ["copy", "separator", "Inspect"]);

  const formMenu = await h.open(h.frame, { isEditable: true, x: 42, y: 99 });
  assert.equal(formMenu.at(-1).label, "Inspect");
  formMenu.at(-1).click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.inspected, [{ x: 125, y: 88 }, { x: 42, y: 99 }]);
  assert.equal(h.resolved(), 0);
  assert.equal(Object.getOwnPropertyNames(h.form.globals).some(key => key.startsWith("__minicode_autofill_")), false);

  const zh = menuFixture(undefined, { chinese: true });
  const zhMenu = await zh.open(zh.frame, { isEditable: false, selectionText: "", x: 15, y: 25 });
  assert.deepEqual(zhMenu.map(item => item.label), ["后退", "前进", "重新加载", undefined, "检查"]);
  zh.destroyContents();
  zhMenu.at(-1).click();
  assert.deepEqual(zh.inspected, []);
  const afterDestroyCount = zh.templates.length;
  await zh.open(zh.frame, { isEditable: false, x: 1, y: 2 });
  assert.equal(zh.templates.length, afterDestroyCount);
});

test("DTX-07 & W11DESK-08: browser context menu exposes full link, image (attach/copy/save), navigation, and editFlags actions", async () => {
  const { EventEmitter } = require("node:events");
  const { attachGuestAutofill } = require("../../browser-autofill");
  const templates = [];
  const copiedText = [];
  const openedExternal = [];
  const openedTabs = [];
  const openedWindows = [];
  const attachedImages = [];
  const copiedImageAt = [];
  const downloadedUrls = [];
  let reloaded = 0, wentBack = 0, wentForward = 0;

  const contents = Object.assign(new EventEmitter(), {
    id: 501,
    isDestroyed: () => false,
    navigationHistory: {
      canGoBack: () => true,
      canGoForward: () => false,
      goBack: () => { wentBack++; },
      goForward: () => { wentForward++; },
    },
    reload: () => { reloaded++; },
    copyImageAt: (x, y) => { copiedImageAt.push({ x, y }); },
    downloadURL: (url) => { downloadedUrls.push(url); },
    inspectElement: () => {},
  });
  const entry = {
    view: { webContents: contents },
    window: { isDestroyed: () => false },
    navigationVersion: 1,
    documentVersion: 1,
  };
  attachGuestAutofill(entry, () => null, {
    Menu: {
      buildFromTemplate(template) {
        templates.push(template);
        return { popup({ callback }) { callback?.(); } };
      },
    },
    dialog: {},
    clipboard: { writeText: (value) => copiedText.push(value) },
    shell: { openExternal: (url) => openedExternal.push(url) },
    text: (en) => en,
    onOpenInNewTab: (_entry, url) => openedTabs.push(url),
    onOpenInNewWindow: (_entry, url) => openedWindows.push(url),
    onOpenExternal: (_entry, url) => openedExternal.push(url),
    onAttachImage: (_entry, info) => attachedImages.push(info),
  });

  // 1) Link context menu (4 items + Inspect)
  contents.emit("context-menu", {}, { linkURL: "https://docs.example/guide", isEditable: false, selectionText: "", x: 10, y: 20 });
  const linkMenu = templates.at(-1);
  const linkLabels = linkMenu.map(i => i.label).filter(Boolean);
  assert.deepEqual(linkLabels, [
    "Open link in new tab",
    "Open link in new window",
    "Open link in external browser",
    "Copy link address",
    "Inspect",
  ]);
  linkMenu[0].click();
  linkMenu[1].click();
  linkMenu[2].click();
  linkMenu[3].click();
  assert.deepEqual(openedTabs, ["https://docs.example/guide"]);
  assert.deepEqual(openedWindows, ["https://docs.example/guide"]);
  assert.deepEqual(openedExternal, ["https://docs.example/guide"]);
  assert.deepEqual(copiedText, ["https://docs.example/guide"]);

  // 2) Image context menu (Attach image to chat, Copy image, Copy image address, Save image as)
  contents.emit("context-menu", {}, {
    mediaType: "image",
    srcURL: "https://cdn.example/pic.png",
    altText: "diagram",
    hasImageContents: true,
    isEditable: false,
    selectionText: "",
    x: 33,
    y: 44,
  });
  const imageMenu = templates.at(-1);
  assert.deepEqual(imageMenu.map(i => i.label).filter(Boolean), [
    "Attach image to chat",
    "Copy image",
    "Copy image address",
    "Save image as…",
    "Inspect",
  ]);
  imageMenu[0].click();
  imageMenu[1].click();
  imageMenu[2].click();
  imageMenu[3].click();
  assert.deepEqual(attachedImages, [{ url: "https://cdn.example/pic.png", x: 33, y: 44, alt: "diagram" }]);
  assert.deepEqual(copiedImageAt, [{ x: 33, y: 44 }]);
  assert.equal(copiedText.at(-1), "https://cdn.example/pic.png");
  assert.deepEqual(downloadedUrls, ["https://cdn.example/pic.png"]);

  // 3) Editable editFlags strictly respected
  contents.emit("context-menu", {}, {
    isEditable: true,
    editFlags: { canCut: false, canCopy: false, canPaste: true, canSelectAll: false },
    x: 5,
    y: 5,
  });
  const editMenu = templates.at(-1);
  const byRole = Object.fromEntries(editMenu.filter(i => i.role).map(i => [i.role, i.enabled]));
  assert.deepEqual(byRole, { cut: false, copy: false, paste: true, selectAll: false });

  // 4) Page navigation items reflect history state and fire real navigation
  contents.emit("context-menu", {}, { isEditable: false, selectionText: "", x: 5, y: 5 });
  const navMenu = templates.at(-1);
  assert.equal(navMenu[0].label, "Back");
  assert.equal(navMenu[0].enabled, true);
  assert.equal(navMenu[1].label, "Forward");
  assert.equal(navMenu[1].enabled, false);
  assert.equal(navMenu[2].label, "Reload");
  navMenu[0].click();
  navMenu[2].click();
  assert.equal(wentBack, 1);
  assert.equal(wentForward, 0);
  assert.equal(reloaded, 1);
});

test("contact autofill submenus use recognizable non-empty labels for single-field partial contacts from real storage", async t => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { createCipheriv, createDecipheriv, randomBytes } = require("node:crypto");
  const { createBrowserPersonalData } = require("../../browser-personal-data");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "minicode-autofill-contacts-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const key = randomBytes(32);
  const repository = createBrowserPersonalData({
    filePath: path.join(directory, "personal.enc"),
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString(text) {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const encrypted = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
      },
      decryptString(bytes) {
        const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
        decipher.setAuthTag(bytes.subarray(12, 28));
        return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
      },
    },
  });
  const baseContact = { fullName: "", organization: "", addressLine1: "", addressLine2: "", city: "", region: "", postalCode: "", country: "", email: "", phone: "" };
  repository.saveContact({ ...baseContact, organization: "Partial Org" });
  repository.saveContact({ ...baseContact, addressLine2: "Floor 8" });
  repository.saveContact({ ...baseContact, city: "Hangzhou" });
  repository.saveContact({ ...baseContact, postalCode: "310000" });

  const form = formFixture();
  form.globals.document.activeElement = form.email;
  const templates = [];
  const frame = {
    url: "https://example.test/form",
    detached: false,
    isDestroyed: () => false,
    get origin() { return new URL(this.url).origin; },
    async executeJavaScript(expression) { return vm.runInNewContext(expression, form.globals); },
  };
  const contents = Object.assign(new EventEmitter(), {
    url: "https://example.test/form",
    getURL() { return this.url; },
    isDestroyed: () => false,
    executeJavaScript() { assert.fail("unexpected main-frame fill"); },
  });
  attachGuestAutofill(
    { presented: true, navigationVersion: 0, view: { webContents: contents }, window: { isDestroyed: () => false } },
    () => repository,
    {
      text: en => en,
      appendDesktopLog: () => {},
      Menu: { buildFromTemplate(items) { templates.push(items); return { popup() {} }; } },
      dialog: { async showMessageBox() {} },
    },
  );
  contents.emit("context-menu", {}, { isEditable: true, frame, frameURL: frame.url });
  await new Promise(resolve => setImmediate(resolve));
  const contactSubmenu = templates.at(-1).find(item => item.label === "Contact info").submenu;
  assert.deepEqual(contactSubmenu.map(item => item.label), ["Partial Org", "Floor 8", "Hangzhou", "310000"]);
});
