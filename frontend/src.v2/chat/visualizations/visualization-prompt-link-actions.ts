import type { Node } from "prosemirror-model";
import type { EditorView } from "prosemirror-view";
import { nativeRichPromptLink, nativeRichPromptNode, nativePromptThreadLink, normalizeNativeEditableLink,
  normalizeNativePromptUrl, parseNativePromptUrl } from "./visualization-prompt-references";
import { nativeVisualizationChromeRoleNames } from "./visualization-theme";
import { createSourceIconElementFactory } from "../../lib/source-icon";
import { useAppStore } from "../../stores";
import { apply as nativeApplyArtwork } from "./visualization-prompt-artwork.json";
import "./visualization-prompt.css";

const linkSelector = ":is([rich-link-display-text][rich-link-href]:not([rich-link-loading]),[text-link-href],[data-breakable-url])";
const sourceApplyIcon = createSourceIconElementFactory({ "checkmark-lg-light-12": nativeApplyArtwork });

/** eFVb.updateLink retains text marks and the library rich-link owner. */
export function updateVisualizationPromptLink(view: EditorView, element: HTMLElement, displayText: string, href: string | null): void {
  const text = displayText.trim(), url = href === null ? null : normalizeNativeEditableLink(href);
  if (text.length === 0 || href !== null && url === null || !element.isConnected || !view.dom.contains(element)) return;
  const from = view.posAtDOM(element, 0), to = view.posAtDOM(element, element.childNodes.length);
  const current = view.state.doc.nodeAt(from), linkType = view.state.schema.marks.link;
  const mark = current?.marks.find(item => item.type === linkType);
  let replacement: Node;
  if (current?.type.name === "richLink" && current.attrs.libraryFileId !== null && url === current.attrs.href) {
    view.dispatch(view.state.tr.setNodeMarkup(from, undefined, { ...current.attrs, displayText: text }));
    view.focus(); return;
  }
  const rich = url === null ? null : nativeRichPromptLink(text, url);
  if (current?.type.name === "richLink" && rich !== null) {
    replacement = nativeRichPromptNode(view.state.schema, { ...rich, serializeAsUrl: current.attrs.serializeAsUrl });
  } else {
    const retained = (current?.marks ?? []).filter(item => item.type !== linkType);
    const attrs = { ...(mark?.attrs ?? {}), href: url, isAutolink: false, isGeneratedAutolink: false,
      literalMarkdownOccurrenceId: null, literalMarkdownSource: null };
    replacement = view.state.schema.text(text, url === null ? retained : [...retained, linkType.create(attrs)]);
  }
  view.dispatch(view.state.tr.replaceWith(from, current?.type.name === "richLink" ? from + current.nodeSize : to, replacement));
  view.focus();
}

export function attachVisualizationPromptLinkActions(view: EditorView, options: {
  locale: string; openExternal: (href: string) => Promise<boolean>;
}): () => void {
  const doc = view.dom.ownerDocument, win = doc.defaultView! as Window & typeof globalThis;
  const zh = options.locale.startsWith("zh");
  const labels = zh ? { open: "打开链接", text: "编辑文本", url: "编辑链接", title: "链接选项", textInput: "文本", urlInput: "URL",
    textPlaceholder: "链接文本", saveText: "保存链接文本", saveUrl: "保存链接 URL", removeLink: "移除链接",
    invalid: "请输入 HTTP、HTTPS 或 mailto 链接" }
    : { open: "Open link", text: "Edit text", url: "Edit link", title: "Link options", textInput: "Text", urlInput: "URL",
      textPlaceholder: "Link text", saveText: "Save link text", saveUrl: "Save link URL", removeLink: "Remove link",
      invalid: "Enter an HTTP, HTTPS, or mailto link" };
  let anchor: HTMLElement | null = null, popup: HTMLDivElement | null = null;
  let displayText = "", href = "", mode: "actions" | "text" | "url" = "actions";
  let animation = 0;
  let resizeObserver: ResizeObserver | null = null;
  let repositioningAttached = false;

  function openLinkTarget(targetUrl: string) {
    const threadUrl = nativePromptThreadLink(targetUrl);
    if (threadUrl !== null) {
      const parsed = parseNativePromptUrl(threadUrl);
      const threadId = parsed?.pathname.replace(/^\/+/, "") ?? "";
      if (threadId) {
        void useAppStore.getState().requestConversationSwitch(threadId);
        return;
      }
    }
    const parsed = parseNativePromptUrl(targetUrl);
    if (parsed?.protocol === "mailto:") {
      void options.openExternal(targetUrl).then(opened => {
        if (!opened) win.open(targetUrl, "_self");
      }).catch(() => {
        win.open(targetUrl, "_self");
      });
      return;
    }
    void options.openExternal(targetUrl);
  }

  function schedulePosition() {
    if (animation || !popup || !anchor) return;
    animation = win.requestAnimationFrame(() => {
      animation = 0;
      position();
    });
  }

  function detachPositioning() {
    if (animation) {
      win.cancelAnimationFrame(animation);
      animation = 0;
    }
    resizeObserver?.disconnect();
    resizeObserver = null;
    if (repositioningAttached) {
      win.removeEventListener("resize", schedulePosition);
      doc.removeEventListener("scroll", schedulePosition, true);
      repositioningAttached = false;
    }
  }

  function attachPositioning() {
    detachPositioning();
    if (!popup || !anchor) return;
    win.addEventListener("resize", schedulePosition, { passive: true });
    doc.addEventListener("scroll", schedulePosition, { capture: true, passive: true });
    repositioningAttached = true;
    if (typeof win.ResizeObserver === "function") {
      resizeObserver = new win.ResizeObserver(schedulePosition);
      resizeObserver.observe(popup);
      resizeObserver.observe(anchor);
    }
  }

  function close(restoreFocus = true) {
    const element = anchor;
    detachPositioning();
    popup?.remove(); popup = null; anchor = null;
    element?.setAttribute("aria-expanded", "false");
    if (restoreFocus) { if (element?.isConnected) element.focus(); else if (!view.isDestroyed) view.focus(); }
  }
  function position() {
    if (!popup || !anchor) return;
    const target = anchor.getBoundingClientRect();
    if (!anchor.isConnected || target.bottom < 0 || target.top > win.innerHeight || target.right < 0 || target.left > win.innerWidth) {
      popup.style.visibility = "hidden";
    } else {
      popup.style.visibility = "";
      const zoom = Number(popup.style.zoom || "1"), width = popup.offsetWidth * zoom, height = popup.offsetHeight * zoom;
      const padding = 8 * zoom;
      const x = Math.min(win.innerWidth - padding - width, Math.max(padding, (target.left + target.right - width) / 2));
      const above = target.top - height;
      const y = above >= padding ? above : Math.min(win.innerHeight - padding - height, target.bottom);
      popup.style.left = `${x / zoom}px`; popup.style.top = `${y / zoom}px`;
    }
  }
  function button(label: string, action: () => void): HTMLButtonElement {
    const control = doc.createElement("button");
    control.type = "button"; control.className = "mc-visualization-link-action"; control.textContent = label;
    control.addEventListener("click", action);
    return control;
  }
  function render() {
    if (!popup) return;
    popup.replaceChildren(); popup.dataset.mode = mode;
    if (mode === "actions") {
      let firstButton: HTMLButtonElement | null = null;
      if (normalizeNativeEditableLink(href) !== null) {
        const openBtn = button(labels.open, () => { openLinkTarget(href); close(); });
        popup.append(openBtn);
        firstButton = openBtn;
      }
      const editText = button(labels.text, () => { mode = "text"; render(); });
      popup.append(editText, button(labels.url, () => { mode = "url"; render(); }));
      (firstButton ?? editText).focus();
      position();
      return;
    }
    const form = doc.createElement("form"), input = doc.createElement("input"), submit = doc.createElement("button");
    form.className = "mc-visualization-link-form"; input.className = "mc-visualization-link-input";
    input.type = "text"; input.autocomplete = "off"; input.value = mode === "text" ? displayText : href;
    input.placeholder = mode === "text" ? labels.textPlaceholder : "https://example.com";
    input.setAttribute("aria-label", mode === "text" ? labels.textInput : labels.urlInput);
    if (mode === "url") input.inputMode = "url";
    input.required = mode === "text";
    submit.type = "submit"; submit.className = "mc-visualization-link-submit";
    // bII7.eg → jqmc.uE → HOLv.I(XSQh.G), the authored 12px apply asset.
    submit.append(sourceApplyIcon(doc, "checkmark-lg-light-12", 12));
    const error = doc.createElement("span"); error.className = "mc-visualization-link-error";
    error.id = `mc-visualization-link-error-${Math.random().toString(36).slice(2)}`; error.textContent = labels.invalid; error.hidden = true;
    const updateDisabled = () => {
      submit.disabled = mode === "text" && input.value.trim().length === 0;
      submit.setAttribute("aria-label", mode === "text" ? labels.saveText
        : input.value.trim().length === 0 ? labels.removeLink : labels.saveUrl);
    };
    input.addEventListener("input", () => { input.removeAttribute("aria-invalid"); input.removeAttribute("aria-describedby"); error.hidden = true; updateDisabled(); });
    form.addEventListener("submit", event => {
      event.preventDefault(); event.stopPropagation();
      const value = input.value.trim();
      if (mode === "text" && value.length === 0) return;
      const nextHref = mode === "url" ? value === "" ? null : normalizeNativeEditableLink(value) : href;
      if (mode === "url" && value !== "" && nextHref === null) {
        input.setAttribute("aria-invalid", "true"); input.setAttribute("aria-describedby", error.id); error.hidden = false; return;
      }
      updateVisualizationPromptLink(view, anchor!, mode === "text" ? value : displayText, nextHref); close();
    });
    form.append(input, submit, error); popup.append(form); updateDisabled(); input.focus();
    position();
  }
  function activate(event: MouseEvent | KeyboardEvent): boolean {
    if (!(event.target instanceof win.Element)) return false;
    const element = event.target.closest<HTMLElement>(linkSelector);
    if (!element || !view.dom.contains(element)) return false;
    const text = element.getAttribute("rich-link-display-text") ?? element.textContent;
    const url = element.getAttribute("rich-link-href") ?? element.getAttribute("text-link-href") ?? normalizeNativePromptUrl(element.textContent ?? "");
    if (text === null || url === null) return false;
    if (element.hasAttribute("rich-link-href") && nativePromptThreadLink(url) !== null) {
      openLinkTarget(url); return true;
    }
    close(false); anchor = element; displayText = text; href = url; mode = "actions";
    anchor.setAttribute("aria-expanded", "true");
    popup = doc.createElement("div"); popup.className = "mc-visualization-link-popup";
    popup.setAttribute("role", "dialog"); popup.setAttribute("aria-label", labels.title);
    const styles = win.getComputedStyle(view.dom);
    for (const name of nativeVisualizationChromeRoleNames) popup.style.setProperty(name, styles.getPropertyValue(name));
    popup.style.zoom = styles.getPropertyValue("--codex-window-zoom").trim() || "1";
    popup.addEventListener("mousedown", event => { if (mode === "actions") event.preventDefault(); });
    popup.addEventListener("keydown", event => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault(); event.stopPropagation();
      if (mode === "actions") close(); else { mode = "actions"; render(); }
    });
    doc.body.append(popup); render(); attachPositioning(); return true;
  }
  const click = (event: MouseEvent) => { if (activate(event)) { event.preventDefault(); event.stopPropagation(); } };
  const key = (event: KeyboardEvent) => {
    if (event.isComposing || view.composing || event.keyCode === 229 || event.key !== "Enter" && event.key !== " ") return;
    if (activate(event)) { event.preventDefault(); event.stopPropagation(); }
  };
  const outside = (event: Event) => { if (popup && event.target instanceof win.Node && !popup.contains(event.target) && !anchor?.contains(event.target)) close(); };
  view.dom.addEventListener("click", click); view.dom.addEventListener("keydown", key, true);
  doc.addEventListener("pointerdown", outside); doc.addEventListener("focusin", outside);
  return () => { close(false); view.dom.removeEventListener("click", click); view.dom.removeEventListener("keydown", key, true);
    doc.removeEventListener("pointerdown", outside); doc.removeEventListener("focusin", outside); };
}
