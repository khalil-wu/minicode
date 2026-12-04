"use strict";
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
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "browser-password-preload.js"), "utf8"), {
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
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "browser-password-preload.js"), "utf8"), {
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
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "browser-password-preload.js"), "utf8"), {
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
