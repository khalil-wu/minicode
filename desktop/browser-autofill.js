"use strict";
const { randomUUID } = require("node:crypto");

// Values are resolved only after the owner selects a native menu item. The
// browser bridge and guest renderer never receive a personal-data IPC surface.
function fillBrowserForm(kind, values, expectedOrigin, handle) {
  const selection = globalThis[handle];
  if (kind !== "prepare" && kind !== "check") {
    if (selection) {
      selection.document.removeEventListener("input", selection.edited, true);
      selection.document.removeEventListener("change", selection.edited, true);
    }
    delete globalThis[handle];
  }
  if (kind === "release") return true;
  if (location.origin !== expectedOrigin) return false;
  const writable = field => !field.disabled && !field.readOnly && field.type !== "hidden";
  const contactToken = field => field.autocomplete.trim().split(/\s+/).at(-1);
  const contactTokens = ["name", "given-name", "family-name", "organization", "street-address", "address-line1", "address-line2", "address-level2", "address-level1", "postal-code", "country", "country-name", "email", "tel"];
  if (kind === "prepare") {
    const active = document.activeElement;
    if (!(active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) || !writable(active)) return null;
    const scope = active.form || document;
    const inputs = Array.from(scope.querySelectorAll("input, textarea, select")).filter(field => field.form === active.form);
    const password = active.type === "password" && active.autocomplete !== "new-password" ? active
      : inputs.slice(inputs.indexOf(active) + 1).find(field => writable(field) && field.type === "password" && field.autocomplete !== "new-password");
    const username = password ? inputs.slice(0, inputs.indexOf(password)).findLast(field => writable(field)
      && (field.autocomplete === "username" || field.type === "email" || field.type === "text")) : null;
    const contacts = inputs.filter(field => writable(field) && !["password", "checkbox", "radio", "submit", "button", "file"].includes(field.type)
      && (contactTokens.includes(contactToken(field)) || field.type === "email" || field.type === "tel"));
    const choices = { password: Boolean(password && (active === password || active === username)), contact: contacts.includes(active) };
    if (!choices.password && !choices.contact) return null;
    // Keep identities and attributes only. Never snapshot values already typed
    // into a login or contact form while the native picker is open.
    const targets = new Map();
    for (const field of [password, username, ...contacts]) {
      if (field) targets.set(field, { name: field.name, type: field.type, autocomplete: field.autocomplete });
    }
    const edited = event => targets.delete(event.target);
    Object.defineProperty(globalThis, handle, { configurable: true,
      value: { document, active, scope, password, username, contacts, choices, targets, edited } });
    document.addEventListener("input", edited, true);
    document.addEventListener("change", edited, true);
    return choices;
  }
  const choice = kind === "check" ? values : kind;
  if (!selection || selection.document !== document || !selection.choices[choice]) return false;
  const owned = field => {
    const target = selection.targets.get(field);
    return target && field.isConnected && field.ownerDocument === document
      && (field.form || document) === selection.scope && writable(field)
      && field.name === target.name && field.type === target.type && field.autocomplete === target.autocomplete;
  };
  const fieldsToFill = choice === "password" ? [selection.password, selection.username].filter(Boolean) : selection.contacts;
  if (!owned(selection.active) || !fieldsToFill.every(owned)) return false;
  if (kind === "check") {
    if (choice === "password") return { username: Boolean(selection.username) };
    return { contacts: selection.contacts.map(field => ({ token: contactToken(field), type: field.type })) };
  }
  const assign = (field, value) => {
    const prototype = field instanceof HTMLSelectElement ? HTMLSelectElement.prototype
      : field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value").set.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
  };
  if (kind === "password") {
    if (selection.username) assign(selection.username, values.username);
    // Username input handlers can synchronously rebuild the login form.
    if (!owned(selection.password) || selection.password.type !== "password" || selection.password.autocomplete === "new-password") return false;
    assign(selection.password, values.password);
    return true;
  }
  let filled = false;
  for (const [index, field] of selection.contacts.entries()) {
    if (!owned(field) || ["password", "checkbox", "radio", "submit", "button", "file"].includes(field.type)) continue;
    const value = values[index];
    if (!value) continue;
    assign(field, value);
    filled = true;
  }
  return filled;
}

// Resolve the fields in the owner process. The guest gets only values in
// the original controls' order, not the full record or storage metadata.
function valuesForAutofill(kind, values, targets) {
  if (kind === "password") {
    return targets.username ? { username: values.username, password: values.password } : { password: values.password };
  }
  const nameParts = values.fullName.split(/\s+/);
  const fields = { name: values.fullName, "given-name": nameParts[0], "family-name": nameParts.slice(1).join(" "), organization: values.organization,
    "street-address": [values.addressLine1, values.addressLine2].filter(Boolean).join("\n"), "address-line1": values.addressLine1,
    "address-line2": values.addressLine2, "address-level2": values.city, "address-level1": values.region,
    "postal-code": values.postalCode, country: values.country, "country-name": values.country, email: values.email, tel: values.phone };
  return targets.contacts.map(({ token, type }) =>
    (Object.hasOwn(fields, token) && fields[token]) || (type === "email" ? values.email : type === "tel" ? values.phone : ""));
}

// A tab can keep its live WebContents through a round trip to another
// window or several tab switches. Neither restores the original decision.
// Callers that fill a specific document must also verify its frame/version.
function captureAutofillOwner(entry, contents) {
  const { window: owner, view, conversationId, ownershipVersion, presentationVersion, mountGeneration } = entry;
  const ownsView = () => entry.window === owner && !owner.isDestroyed() && entry.view === view && view?.webContents === contents
    && !contents.isDestroyed() && entry.conversationId === conversationId && entry.ownershipVersion === ownershipVersion
    && entry.mountGeneration === mountGeneration && entry.presented && entry.presentationVersion === presentationVersion
    && !entry.isSuspended && !entry.pendingTeardown && !entry.awaitingHandoff;
  return ownsView() ? ownsView : () => false;
}

function attachGuestAutofill(entry, getRepository, {
  Menu,
  dialog,
  text,
  appendDesktopLog,
  clipboard = null,
  shell = null,
  onOpenInNewTab = null,
  onOpenInNewWindow = null,
  onOpenExternal = null,
  onAttachImage = null,
}) {
  const contents = entry.view.webContents;
  const documents = new WeakMap();
  let menuSequence = 0;
  contents.on("did-start-navigation", details => {
    if (details.frame) documents.set(details.frame, (documents.get(details.frame) ?? 0) + 1);
  });
  const resolveClipboard = () => {
    if (clipboard) return clipboard;
    try { return require("electron").clipboard; } catch { return null; }
  };
  const resolveShell = () => {
    if (shell) return shell;
    try { return require("electron").shell; } catch { return null; }
  };
  const isSafeWebUrl = raw => {
    if (typeof raw !== "string" || !raw.trim()) return false;
    try {
      const parsed = new URL(raw.trim());
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  };
  const createInspectItem = (params, onSelect) => ({
    label: text("Inspect", "检查"),
    click: () => {
      onSelect?.();
      if (contents.isDestroyed()) return;
      const x = Number.isFinite(params?.x) ? Math.round(params.x) : 0;
      const y = Number.isFinite(params?.y) ? Math.round(params.y) : 0;
      if (typeof contents.inspectElement === "function") contents.inspectElement(x, y);
    },
  });
  const buildEditItems = params => {
    const flags = params?.editFlags && typeof params.editFlags === "object" ? params.editFlags : null;
    if (params?.isEditable) {
      return [
        { role: "cut", enabled: flags ? Boolean(flags.canCut) : true },
        { role: "copy", enabled: flags ? Boolean(flags.canCopy) : true },
        { role: "paste", enabled: flags ? Boolean(flags.canPaste) : true },
        { role: "selectAll", enabled: flags ? (flags.canSelectAll !== false) : true },
      ];
    }
    if (String(params?.selectionText || "").length > 0) {
      return [{ role: "copy", enabled: flags ? Boolean(flags.canCopy) : true }];
    }
    return [];
  };
  const buildContextSections = (params, onSelect) => {
    const sections = [];
    const linkURL = typeof params?.linkURL === "string" ? params.linkURL.trim() : "";
    if (linkURL && isSafeWebUrl(linkURL)) {
      const linkItems = [];
      if (typeof onOpenInNewTab === "function") {
        linkItems.push({
          label: text("Open link in new tab", "在新标签页中打开链接"),
          click: () => { onSelect?.(); onOpenInNewTab(entry, linkURL); },
        });
      }
      if (typeof onOpenInNewWindow === "function") {
        linkItems.push({
          label: text("Open link in new window", "在新窗口中打开链接"),
          click: () => { onSelect?.(); onOpenInNewWindow(entry, linkURL); },
        });
      }
      linkItems.push({
        label: text("Open link in external browser", "在外部浏览器中打开链接"),
        click: () => {
          onSelect?.();
          if (typeof onOpenExternal === "function") onOpenExternal(entry, linkURL);
          else void resolveShell()?.openExternal?.(linkURL);
        },
      });
      linkItems.push({
        label: text("Copy link address", "复制链接地址"),
        click: () => {
          onSelect?.();
          resolveClipboard()?.writeText?.(linkURL);
        },
      });
      sections.push(linkItems);
    }

    const srcURL = typeof params?.srcURL === "string" ? params.srcURL.trim() : "";
    const isImage = params?.mediaType === "image" && Boolean(srcURL);
    if (isImage) {
      const imageItems = [];
      if (typeof onAttachImage === "function" && /^(?:https?|data|blob):/i.test(srcURL)) {
        imageItems.push({
          label: text("Attach image to chat", "将图片附加到聊天"),
          click: () => {
            onSelect?.();
            onAttachImage(entry, {
              url: srcURL,
              x: Number.isFinite(params?.x) ? Math.round(params.x) : 0,
              y: Number.isFinite(params?.y) ? Math.round(params.y) : 0,
              alt: typeof params?.altText === "string" ? params.altText : "",
            });
          },
        });
      }
      if (typeof contents.copyImageAt === "function") {
        imageItems.push({
          label: text("Copy image", "复制图片"),
          enabled: params?.hasImageContents !== false,
          click: () => {
            onSelect?.();
            if (contents.isDestroyed()) return;
            const x = Number.isFinite(params?.x) ? Math.round(params.x) : 0;
            const y = Number.isFinite(params?.y) ? Math.round(params.y) : 0;
            contents.copyImageAt(x, y);
          },
        });
      }
      imageItems.push({
        label: text("Copy image address", "复制图片地址"),
        click: () => {
          onSelect?.();
          resolveClipboard()?.writeText?.(srcURL);
        },
      });
      if (isSafeWebUrl(srcURL) && typeof contents.downloadURL === "function") {
        imageItems.push({
          label: text("Save image as…", "将图片另存为…"),
          click: () => {
            onSelect?.();
            if (!contents.isDestroyed()) contents.downloadURL(srcURL);
          },
        });
      }
      if (imageItems.length > 0) sections.push(imageItems);
    }

    const editItems = buildEditItems(params);
    if (editItems.length > 0) sections.push(editItems);

    // Page navigation items when clicking blank page area (neither editable nor link/selection/image-only).
    if (!params?.isEditable && !linkURL && !isImage && String(params?.selectionText || "").length === 0) {
      const history = contents.navigationHistory;
      const canGoBack = typeof history?.canGoBack === "function" ? Boolean(history.canGoBack()) : false;
      const canGoForward = typeof history?.canGoForward === "function" ? Boolean(history.canGoForward()) : false;
      sections.push([
        {
          label: text("Back", "后退"),
          enabled: canGoBack,
          click: () => { onSelect?.(); if (!contents.isDestroyed() && history?.canGoBack?.()) history.goBack(); },
        },
        {
          label: text("Forward", "前进"),
          enabled: canGoForward,
          click: () => { onSelect?.(); if (!contents.isDestroyed() && history?.canGoForward?.()) history.goForward(); },
        },
        {
          label: text("Reload", "重新加载"),
          enabled: !contents.isDestroyed(),
          click: () => { onSelect?.(); if (!contents.isDestroyed() && typeof contents.reload === "function") contents.reload(); },
        },
      ]);
    }

    sections.push([createInspectItem(params, onSelect)]);
    return sections.flatMap((items, index) => (index === 0 ? items : [{ type: "separator" }, ...items]));
  };
  const buildFallbackTemplate = (params, onSelect) => buildContextSections(params, onSelect);
  const openMenu = async params => {
    if (entry.window.isDestroyed() || contents.isDestroyed()) return;
    const sequence = ++menuSequence;
    const frame = params?.frame;
    const frameReady = Boolean(frame && (typeof frame.isDestroyed !== "function" || !frame.isDestroyed()) && !frame.detached);
    const popupTarget = { window: entry.window, ...(frameReady ? { frame } : {}) };
    const repository = typeof getRepository === "function" ? getRepository() : null;
    let parsed = null;
    try {
      parsed = new URL(contents.getURL());
    } catch {}
    const canCheckAutofill = Boolean(
      repository
      && params?.isEditable
      && parsed
      && ["http:", "https:"].includes(parsed.protocol)
      && frameReady
      && frame.origin === parsed.origin,
    );
    if (!canCheckAutofill) {
      Menu.buildFromTemplate(buildFallbackTemplate(params)).popup(popupTarget);
      return;
    }
    const ownsView = captureAutofillOwner(entry, contents);
    const ownsMenu = () => ownsView() && getRepository() === repository;
    if (!ownsMenu()) return;
    const { window: owner, documentVersion, navigationVersion } = entry;
    const frameVersion = documents.get(frame) ?? 0;
    const handle = `__minicode_autofill_${randomUUID().replaceAll("-", "")}`;
    const current = () => ownsMenu() && !frame.isDestroyed() && !frame.detached && frame.origin === parsed.origin
      && entry.navigationVersion === navigationVersion && entry.documentVersion === documentVersion
      && (documents.get(frame) ?? 0) === frameVersion;
    const evaluate = (kind, values = null) => frame.executeJavaScript(`(${fillBrowserForm.toString()})(${JSON.stringify(kind)},${JSON.stringify(values)},${JSON.stringify(parsed.origin)},${JSON.stringify(handle)})`, kind === "password" || kind === "contact");
    let prepared = false;
    let applying = false;
    try {
      const choices = await evaluate("prepare");
      prepared = Boolean(choices);
      if (sequence !== menuSequence || !current()) return;
      const unchanged = repository.captureAutofillRevision();
      const { passwords, contacts } = choices
        ? repository.autofillChoices(parsed.origin, choices) : { passwords: [], contacts: [] };
      const selected = await new Promise(resolve => {
        if (sequence !== menuSequence || !current()) return resolve(null);
        const template = [];
        if (passwords.length) template.push({ label: text("Passwords", "密码"), submenu: passwords.map(item => ({ label: item.username || parsed.hostname, click: () => resolve({ kind: "password", id: item.id }) })) });
        if (contacts.length) template.push({ label: text("Contact info", "联系信息"), submenu: contacts.map(item => ({ label: item.label, click: () => resolve({ kind: "contact", id: item.id }) })) });
        if (template.length) template.push({ type: "separator" });
        template.push(...buildFallbackTemplate(params, () => resolve(null)));
        Menu.buildFromTemplate(template).popup({ ...popupTarget, callback: () => resolve(null) });
      });
      if (!selected || !ownsMenu()) return;
      const choiceCurrent = () => unchanged(selected.kind);
      if (!choiceCurrent()) return;
      if (!current() || sequence !== menuSequence) throw new Error(text("The browser page changed.", "浏览器页面已变化。"));
      const matches = await evaluate("check", selected.kind);
      if (sequence !== menuSequence || !current() || !choiceCurrent()) return;
      if (!matches) throw new Error(text("This form has no matching fields.", "此表单没有可填写的字段。"));
      const values = valuesForAutofill(selected.kind, selected.kind === "password"
        ? repository.passwordForFill(selected.id, parsed.origin) : repository.contactForFill(selected.id), matches);
      if (sequence !== menuSequence || !current() || !choiceCurrent()) return;
      applying = true;
      const filled = await evaluate(selected.kind, values);
      applying = false;
      prepared = false;
      if (!filled) throw new Error(text("This form has no matching fields.", "此表单没有可填写的字段。"));
    } catch (error) {
      if (!ownsMenu()) return;
      // A renderer exception may contain a complete or partial field value.
      const detail = applying ? "[redacted]" : error instanceof Error ? error.message : String(error);
      await dialog.showMessageBox(owner, { type: "error", message: text("Could not fill this form.", "无法填写此表单。"), detail, buttons: [text("OK", "好")] });
    } finally {
      if (prepared && !frame.isDestroyed() && !frame.detached) {
        try {
          await evaluate("release");
        } catch {
          appendDesktopLog("[browser-autofill] form target release failed");
        }
      }
    }
  };
  contents.on("context-menu", (_event, params) => {
    void openMenu(params).catch(error => appendDesktopLog(`[browser-autofill] ${String(error)}`));
  });
}

module.exports = { attachGuestAutofill, captureAutofillOwner, fillBrowserForm, valuesForAutofill };
