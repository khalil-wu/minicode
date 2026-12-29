"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { createCommentAdjustments, rememberTarget } = require("../../browser-annotation-adjustments");

function fixture({ tag = "button", shadow = false } = {}) {
  class Document { adoptedStyleSheets = []; }
  class ShadowRoot extends Document {}
  class Text {}
  class HTMLElement {
    getRootNode() { return root; }
    matches(selectors) { return selectors.split(",").includes(tag); }
    attributes = new Map();
    hasAttribute(name) { return this.attributes.has(name); }
    setAttribute(name, value) { this.attributes.set(name, value); }
    getAttribute(name) { return this.attributes.get(name); }
    removeAttribute(name) { this.attributes.delete(name); }
  }
  class CSSStyleSheet { replaceSync(rules) { this.rules = rules; } }
  const document = new Document();
  const root = shadow ? new ShadowRoot() : document;
  const element = Object.assign(new HTMLElement(), { localName: tag, isConnected: true, ownerDocument: document });
  const text = element.firstChild = Object.assign(new Text(), { data: "Point at this", parentNode: element });
  const url = "https://fixture.test/";
  const primaryAnchor = { selector: "#target", viewportPoint: { x: 75, y: 80 } };
  const session = { primaryAnchor, url, additionalAnchors: [] };
  const environment = vm.createContext({
    location: { href: url }, document, Document, ShadowRoot, Text, window: {}, HTMLElement, CSSStyleSheet, element,
    getComputedStyle: () => ({ getPropertyValue: key => ({ width: "145px", height: "45px", opacity: "1" })[key] ?? "0px" }),
    CSS: { supports: (_property, value) => value !== "invalid" },
  });
  const contents = {
    getURL: () => environment.location.href,
    isDestroyed: () => false,
    async executeJavaScriptInIsolatedWorld(world, [{ code }], gesture) {
      assert.equal(world, 1001);
      assert.equal(gesture, false);
      return structuredClone(vm.runInContext(code, environment));
    },
  };
  const entry = { ownershipVersion: 2, documentVersion: 3, view: { webContents: contents },
    commentOverlaySessions: new Map([["id", session]]), savedComments: new Map() };
  const model = createCommentAdjustments(1001, value => typeof value === "string" && value.trim().length
    && value.length <= 256 && !/url\s*\(|[;{}]/i.test(value) ? value : null);
  vm.runInContext("(" + rememberTarget + ")(element,'private-1')", environment);
  model.picked(entry, "private-1", primaryAnchor);
  model.bind(entry, session);
  const update = (values, revision = 1, current = () => true) => model.update(entry, session, {
    action: values ? "preview-comment" : "inspect-comment", expectedUrl: url, values, revision,
  }, current);
  return { root, element, text, environment, session, entry, model, update, primaryAnchor, url };
}

test("a picked target uses the measured CSS values and declaration order in the linked comment", async () => {
  const { root, element, text, entry, model, session, update } = fixture({ shadow: true });
  assert.equal(await update({ width: "215px" }), null, "inspect before preview");
  const state = await update();
  assert.equal(state.elementTagName, "button");
  assert.equal(state.declarations.length, 19);
  assert.equal(state.text, "Point at this");
  const applying = update({ opacity: "0.57", width: "215px", "border-radius": "6px", height: "66.72px", text: "New target" });
  assert.equal(model.ready(session, { designRevision: 1 }), false);
  const preview = await applying;
  assert.deepEqual(preview.edits.text, { previousValue: "Point at this", value: "New target" });
  assert.equal(text.data, "New target");
  assert.equal(root.adoptedStyleSheets.length, 1);
  assert.match(root.adoptedStyleSheets[0].rules, /width:215px !important/);
  assert.equal(element.attributes.size, 1);
  assert.equal(model.ready(session, { designRevision: 1 }), true);
  assert.equal(model.ready(session, { designRevision: 0 }), false);
  const saved = { ...model.prepare(session, "Remember this comment"), url: session.url };
  const changes = "text: Point at this -> New target\nborder-radius: 0px -> 6px\nwidth: 145px -> 215px\nheight: 45px -> 66.72px\nopacity: 1 -> 0.57";
  assert.equal(saved.text, "Remember this comment\n" + changes);
  assert.equal(model.prepare(session, "").text, changes);
  assert.equal(JSON.stringify(saved).includes("private-1"), false);
  model.commit(entry, session, saved);
  entry.savedComments.set("id", saved);
  model.showOriginal(entry, true);
  assert.deepEqual([text.data, root.adoptedStyleSheets.length, element.attributes.size], ["Point at this", 0, 0]);
  model.showOriginal(entry, false);
  assert.equal(text.data, "New target");
  model.resume(saved, session);
  await update({ width: "300px", text: "Draft" }, 2);
  assert.equal(text.data, "Draft");
  model.release(entry, session, true);
  assert.equal(text.data, "New target");
  assert.match(root.adoptedStyleSheets[0].rules, /width:215px/);
  model.unlink(entry, saved);
  assert.deepEqual([text.data, root.adoptedStyleSheets.length, element.attributes.size], ["Point at this", 0, 0]);
});

test("reject CSS outside the editor, unsafe values, stale events and replaced DOM targets", async () => {
  const { root, element, text, session, entry, model, update } = fixture();
  assert.ok(await update());
  for (const values of [
    { filter: "none" }, { "background-color": "url(https://fixture.test/)" }, { width: "0;display:none" },
    { "font-family": "var(--secret)" }, { "font-family": "foo\\47" }, { text: "x".repeat(4097) },
    { opacity: 1 }, { width: "x".repeat(257) }, { width: "10px!important" },
  ]) assert.equal(await update(values), null);
  assert.deepEqual(await update({ width: "invalid" }), { invalid: true });
  assert.equal(root.adoptedStyleSheets.length, 0);
  assert.ok(await update({ width: "200px", text: "First" }, 3));
  assert.equal(await update({ width: "20px" }, 2), null);
  text.data = "Updated by the page";
  assert.equal(await update({ text: "Override" }, 4), null);
  element.isConnected = false;
  assert.equal(await update({ width: "300px" }, 5), null);
  model.release(entry, session, true);
  assert.equal(text.data, "Updated by the page");
  assert.equal(root.adoptedStyleSheets.length, 0);
});

test("two comments on one element can be deleted out of order without resurrecting discarded text", async () => {
  const { entry, model, session, update, environment, primaryAnchor, text, url, root } = fixture();
  await update();
  await update({ text: "First", width: "130px" });
  const saved = { ...model.prepare(session, ""), url };
  model.commit(entry, session, saved);
  vm.runInContext("(" + rememberTarget + ")(element, 'private-2')", environment);
  model.picked(entry, "private-2", primaryAnchor);
  model.bind(entry, session);
  assert.equal((await update()).text, "First");
  await update({ text: "Second", width: "200px" });
  assert.equal(root.adoptedStyleSheets.length, 2);
  model.unlink(entry, saved);
  assert.equal(root.adoptedStyleSheets.length, 1);
  assert.equal(text.data, "Second");
  model.release(entry, session, true);
  assert.equal(root.adoptedStyleSheets.length, 0);
  assert.equal(text.data, "Point at this");
});

test("new documents, a different page, missing session identity and editable fields cannot leak values", async () => {
  const { entry, model, environment, update, url, session, primaryAnchor, root } = fixture({ tag: "textarea" });
  assert.equal((await update()).text, undefined);
  assert.equal(await update({ text: "replace a form" }), null);
  assert.ok(await update({ width: "200px" }, 2));
  environment.location.href = url + "#another";
  model.navigate(entry, environment.location.href);
  assert.equal(root.adoptedStyleSheets.length, 0);
  assert.equal(await update({ width: "230px" }, 3), null);
  environment.location.href = url;
  model.navigate(entry, url);
  assert.match(root.adoptedStyleSheets[0].rules, /width:200px/);
  model.picked(entry, "id-2", primaryAnchor);
  entry.ownershipVersion++;
  const another = { ...session };
  model.bind(entry, another);
  assert.equal(model.describe(another).adjustable, false);
  entry.documentVersion++;
  assert.equal(await update({ width: "245px" }, 4), null);
  model.clear(entry);
  assert.equal(root.adoptedStyleSheets.length, 0);
  assert.equal(model.describe(session).adjustable, false);
});
