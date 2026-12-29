"use strict";
const { desktopRoot } = require("../support/desktop");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

test("the sandbox preload captures only a trusted edited password and trusted form submission without exporting page APIs", () => {
  const listeners = new Map(); const sent = [];
  class Input { constructor(type, value, autocomplete = "") { this.type = type; this.value = value; this.autocomplete = autocomplete; } }
  const username = new Input("text", "fixture-user", "username"); const password = new Input("password", "fixture-secret");
  let inputs = [username, password];
  class Form { querySelectorAll() { return inputs; } }
  const form = new Form();
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "browser-password-preload.js"), "utf8"), {
    document: { addEventListener: (name, callback) => listeners.set(name, callback) }, HTMLInputElement: Input, HTMLFormElement: Form,
    location: { protocol: "https:", origin: "https://example.test", href: "https://example.test/login" },
    require(name) { assert.equal(name, "electron"); return { ipcRenderer: { send: (channel, payload) => sent.push({ channel, payload }) } }; },
  });
  listeners.get("input")({ isTrusted: false, target: password }); listeners.get("submit")({ isTrusted: true, target: form }); assert.equal(sent.length, 0);
  listeners.get("input")({ isTrusted: true, target: password }); listeners.get("submit")({ isTrusted: false, target: form }); assert.equal(sent.length, 0);
  listeners.get("submit")({ isTrusted: true, target: form });
  assert.equal(sent.length, 1); assert.equal(sent[0].channel, "minicode:browserPassword:submitted");
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0].payload)), { origin: "https://example.test", documentUrl: "https://example.test/login", username: "fixture-user", password: "fixture-secret" });
  password.autocomplete = "current-password";
  const replacement = new Input("password", "replacement-secret", "new-password"); inputs = [password, replacement];
  listeners.get("input")({ isTrusted: true, target: replacement }); listeners.get("submit")({ isTrusted: true, target: form });
  assert.equal(sent[1].payload.password, "replacement-secret"); assert.equal(sent[1].payload.oldPassword, "fixture-secret");
  assert.equal(sent[1].payload.username, "");
});

test("side mouse button navigation suppresses mousedown/auxclick and emits exactly once on mouseup", () => {
  const winListeners = new Map();
  const sent = [];
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "browser-password-preload.js"), "utf8"), {
    document: { addEventListener() {} },
    window: { addEventListener: (name, callback) => winListeners.set(name, callback) },
    location: { protocol: "https:", origin: "https://example.test", href: "https://example.test/page" },
    require(name) {
      assert.equal(name, "electron");
      return {
        ipcRenderer: {
          send: (channel, payload) => sent.push({ channel, payload }),
          sendSync: () => ({ enabled: false }),
          on() {},
        },
      };
    },
  });
  for (const [button, expectedDirection] of [[3, "back"], [4, "forward"]]) {
    const startCount = sent.length;
    for (const type of ["mousedown", "mouseup", "auxclick"]) {
      let prevented = false, stopped = false;
      winListeners.get(type)({
        type,
        button,
        isTrusted: true,
        preventDefault() { prevented = true; },
        stopImmediatePropagation() { stopped = true; },
      });
      assert.equal(prevented, true, `${type} button ${button}`);
      assert.equal(stopped, true, `${type} button ${button}`);
    }
    const emitted = sent.slice(startCount);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].channel, "minicode:browserNav:mouseNavigation");
    assert.equal(emitted[0].payload.direction, expectedDirection);
  }
});

test("DTX-07 & W10DW3-07: SPA password submission captures trusted Enter and genuine submit buttons while excluding type=button, type=reset, and show-password toggles", () => {
  const listeners = new Map();
  const sent = [];
  class Input {
    constructor(type, value, autocomplete = "") {
      this.type = type;
      this.value = value;
      this.autocomplete = autocomplete;
      this.form = null;
    }
    closest() { return null; }
  }
  class Form { querySelectorAll() { return []; } }
  const userInput = new Input("email", "spa@example.test", "username");
  const passInput = new Input("password", "spa-secret-123");
  const makeButton = (props) => ({
    tagName: "BUTTON",
    type: "submit",
    attrs: {},
    textContent: "Sign in",
    getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
    hasAttribute(name) { return name in this.attrs; },
    closest(sel) { return sel.includes("button") ? this : null; },
    ...props,
  });
  const submitBtn = makeButton({ type: "submit", attrs: { type: "submit" }, textContent: "Sign in" });
  const plainBtn = makeButton({ type: "button", attrs: { type: "button" }, textContent: "Next" });
  const resetBtn = makeButton({ type: "reset", attrs: { type: "reset" }, textContent: "Clear" });
  const eyeToggleBtn = makeButton({ type: "", attrs: { "aria-label": "Show password", "aria-pressed": "false" }, textContent: "" });
  const fakeDoc = {
    addEventListener: (name, cb) => listeners.set(name, cb),
    querySelectorAll: () => [userInput, passInput],
  };
  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "browser-password-preload.js"), "utf8"), {
    document: fakeDoc,
    HTMLInputElement: Input,
    HTMLFormElement: Form,
    location: { protocol: "https:", origin: "https://spa.example", href: "https://spa.example/signin" },
    setTimeout: (fn) => { fn(); return 0; },
    require: () => ({
      ipcRenderer: {
        send: (channel, payload) => sent.push({ channel, payload }),
        sendSync: () => ({ enabled: false }),
        on() {},
      },
    }),
  });

  // Untrusted Enter does not capture
  listeners.get("input")({ isTrusted: true, target: passInput });
  listeners.get("keydown")({ isTrusted: false, key: "Enter", target: passInput });
  assert.equal(sent.length, 0);

  // W10DW3-07: Non-submit buttons (type="button", type="reset", eye/show-password toggle) must NOT trigger password save
  listeners.get("click")({ isTrusted: true, button: 0, target: plainBtn });
  listeners.get("click")({ isTrusted: true, button: 0, target: resetBtn });
  listeners.get("click")({ isTrusted: true, button: 0, target: eyeToggleBtn });
  assert.equal(sent.length, 0, "type=button, type=reset, and password visibility toggle must not capture password");

  // Trusted Enter captures SPA credentials
  listeners.get("keydown")({ isTrusted: true, key: "Enter", target: passInput });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].channel, "minicode:browserPassword:submitted");
  assert.equal(sent[0].payload.username, "spa@example.test");
  assert.equal(sent[0].payload.password, "spa-secret-123");

  // Immediate duplicate submit-button click for identical credentials is deduplicated
  listeners.get("click")({ isTrusted: true, button: 0, target: submitBtn });
  assert.equal(sent.length, 1);

  // Updated password + trusted submit-button click emits again
  passInput.value = "spa-secret-456";
  listeners.get("input")({ isTrusted: true, target: passInput });
  listeners.get("click")({ isTrusted: true, button: 0, target: submitBtn });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].payload.password, "spa-secret-456");
});

test("BROWSER-01, W8DT1-03 & W8DT1-04: preload pierces ShadowDOM for annotations, captures inline image dragId/dataUrl, and relays WebMCP toolchange", () => {
  const docListeners = new Map();
  const modelContextListeners = new Map();
  const ipcListeners = new Map();
  const sent = [];

  class FakeElement {
    constructor(tagName, { id = "", classList = [], attrs = {}, parentElement = null, rootNode = null, textContent = "" } = {}) {
      this.tagName = tagName;
      this.id = id;
      this.classList = classList;
      this.attrs = { ...attrs };
      this.parentElement = parentElement;
      this._rootNode = rootNode;
      this.textContent = textContent;
      this.children = [];
      this.style = {};
      this.dataset = {};
      this.isConnected = true;
    }
    getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; }
    hasAttribute(name) { return name in this.attrs; }
    setAttribute(name, val) { this.attrs[name] = String(val); }
    getRootNode() { return this._rootNode || fakeDocument; }
    getBoundingClientRect() { return { left: 10, top: 20, right: 130, bottom: 60, width: 120, height: 40 }; }
    appendChild(child) { this.children.push(child); child.parentElement = this; return child; }
    append(...items) { for (const item of items) this.appendChild(item); }
    attachShadow() { this.closedRoot = new FakeElement("SHADOW-ROOT"); return this.closedRoot; }
    addEventListener(type, listener) { (this.handlers ??= {})[type] = listener; }
  }

  class FakeImage extends FakeElement {
    constructor(props) {
      super("IMG");
      Object.assign(this, props);
    }
  }

  const fakeDocument = {
    documentElement: new FakeElement("HTML"),
    addEventListener(name, cb) {
      if (!docListeners.has(name)) docListeners.set(name, []);
      docListeners.get(name).push(cb);
    },
    dispatchEvent(ev) {
      for (const cb of docListeners.get(ev.type) || []) cb(ev);
    },
    createElement(tag) {
      if (tag === "canvas") {
        return {
          width: 0,
          height: 0,
          getContext: () => ({ drawImage() {} }),
          toDataURL: () => "data:image/png;base64,iVBORw0KGgo=",
        };
      }
      return new FakeElement(String(tag).toUpperCase());
    },
  };

  const fakeModelContext = {
    addEventListener(name, cb) { modelContextListeners.set(name, cb); },
  };

  vm.runInNewContext(fs.readFileSync(path.join(desktopRoot, "browser-password-preload.js"), "utf8"), {
    document: fakeDocument,
    window: {
      innerWidth: 800, innerHeight: 600,
      addEventListener() {},
      getSelection: () => null,
    },
    navigator: { modelContext: fakeModelContext },
    Element: FakeElement,
    HTMLImageElement: FakeImage,
    CustomEvent: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    location: { protocol: "https:", origin: "https://shadow.example", href: "https://shadow.example/app" },
    Date,
    require: () => ({
      ipcRenderer: {
        send: (channel, payload) => sent.push({ channel, payload }),
        sendSync: (channel) => {
          if (channel === "minicode:browserAnnotation:getPolicy") {
            return { enabled: true, allowSiteApi: true, canUseAnnotationMultiSelect: true };
          }
          if (channel === "minicode:browserWebMcp:getPolicy") {
            return { enabled: true, limits: { maxTools: 64, maxTotalDescriptorBytes: 262144 } };
          }
          return null;
        },
        on: (channel, cb) => ipcListeners.set(channel, cb),
      },
    }),
  });

  // 1) Enable comment mode and click an element nested inside an open ShadowRoot
  ipcListeners.get("minicode:browserAnnotation:command")(null, { type: "set-state", mode: "comment" });
  const shadowHost = new FakeElement("MY-WIDGET", {
    id: "card-host",
    attrs: {
      "oai-annotatable": "true",
      "oai-annotation-metadata": JSON.stringify({ component: "PricingCard" }),
    },
  });
  const shadowRoot = { host: shadowHost };
  const innerButton = new FakeElement("BUTTON", {
    classList: ["cta"],
    rootNode: shadowRoot,
    textContent: "Upgrade",
  });

  for (const cb of docListeners.get("click") || []) {
    cb({
      isTrusted: true,
      button: 0,
      clientX: 45,
      clientY: 35,
      shiftKey: true,
      target: shadowHost,
      composedPath: () => [innerButton, shadowRoot, shadowHost],
      preventDefault() {},
      stopImmediatePropagation() {},
    });
  }
  const annotationEv = sent.find(item => item.channel === "minicode:browserAnnotation:event");
  assert.ok(annotationEv, "ShadowDOM click must emit browser annotation event");
  assert.equal(annotationEv.payload.tagName, "button");
  assert.equal(annotationEv.payload.selector, "#card-host >>> button.cta");
  assert.equal(annotationEv.payload.annotatable, true);
  assert.deepEqual({ ...annotationEv.payload.metadata }, { component: "PricingCard" });
  assert.equal(annotationEv.payload.multiSelect, true);

  const markerState = ipcListeners.get("minicode:browserAnnotation:command");
  markerState(null, {
    type: "set-state", markerContext: "visible-mount", markersVisible: true,
    markers: [{ id: "note-id", anchorId: "target-id", index: 1, label: "浏览器评论 1",
      rect: { x: 32, y: 60, width: 145, height: 45 }, viewportPoint: { x: 75, y: 80 } }],
  });
  const layer = fakeDocument.documentElement.children.at(-1).closedRoot.children.at(-1);
  const marker = layer.children.at(-1);
  assert.equal(marker.getAttribute("aria-label"), "浏览器评论 1");
  assert.equal(marker.style.left, "75px");
  assert.equal(marker.style.top, "80px");
  const markerClicks = () => sent.filter(item => item.payload?.type === "annotation-marker-clicked");
  const click = { isTrusted: true, preventDefault() {}, stopPropagation() {} };
  const previews = () => sent.filter(item => item.payload?.type?.endsWith("-comment-preview"));
  marker.handlers.mouseenter({ isTrusted: false });
  marker.handlers.mouseleave({ isTrusted: false });
  assert.equal(previews().length, 0);
  marker.handlers.mouseenter({ isTrusted: true });
  marker.handlers.mouseleave({ isTrusted: true });
  const [opened, closed] = previews();
  assert.deepEqual({ ...opened.payload, point: { ...opened.payload.point } }, {
    type: "browser-sidebar-runtime-open-comment-preview", id: "note-id", anchorId: "target-id",
    markerContext: "visible-mount", documentUrl: "https://shadow.example/app",
    point: { x: 10, y: 60, width: 800, height: 600 },
  });
  assert.deepEqual({ ...closed.payload }, {
    ...opened.payload, type: "browser-sidebar-runtime-close-comment-preview", point: null,
  });
  marker.handlers.click({ ...click, isTrusted: false });
  assert.equal(markerClicks().length, 0);
  marker.handlers.click(click);
  assert.equal(markerClicks().length, 1);
  assert.deepEqual({ ...markerClicks()[0].payload }, {
    type: "annotation-marker-clicked", id: "note-id", anchorId: "target-id",
    markerContext: "visible-mount", documentUrl: "https://shadow.example/app",
  });
  markerState(null, { type: "prepare-comment-screenshot" });
  marker.handlers.mouseenter({ isTrusted: true });
  marker.handlers.click(click);
  markerState(null, { type: "clear-comment-screenshot" });
  markerState(null, { type: "set-state", markersVisible: false, markers: [] });
  marker.handlers.click(click);
  marker.handlers.mouseenter({ isTrusted: true });
  assert.equal(previews().length, 2, "invisible and obsolete markers have no hover preview");
  assert.equal(markerClicks().length, 1, "invisible and obsolete markers are inert");

  // 2) Image dragstart captures inline dataUrl & monotonic dragId, dragend sends matching dragId
  const img = new FakeImage({
    currentSrc: "https://shadow.example/pic.png",
    alt: "Hero",
    complete: true,
    naturalWidth: 64,
    naturalHeight: 64,
  });
  for (const cb of docListeners.get("dragstart") || []) {
    cb({ isTrusted: true, target: img, composedPath: () => [img] });
  }
  for (const cb of docListeners.get("dragend") || []) {
    cb({ isTrusted: true });
  }
  const dragStart = sent.find(item => item.channel === "minicode:browserImageDrag:started");
  const dragEnd = sent.find(item => item.channel === "minicode:browserImageDrag:ended");
  assert.ok(dragStart?.payload?.dragId);
  assert.equal(dragStart.payload.dataUrl, "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(dragEnd?.payload?.dragId, dragStart.payload.dragId);

  // 3) WebMCP toolchange CustomEvent from main world relays minicode:browserWebMcp:toolChange to main
  fakeDocument.dispatchEvent({
    type: "minicode:webmcp-toolchange",
    detail: { origin: "https://shadow.example", documentUrl: "https://shadow.example/app" },
  });
  const webMcpRelay = sent.find(item => item.channel === "minicode:browserWebMcp:toolChange");
  assert.ok(webMcpRelay);
  assert.equal(webMcpRelay.payload.origin, "https://shadow.example");
});
