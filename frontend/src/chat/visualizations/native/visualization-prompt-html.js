/** wON9 basic clipboard → HOOG.Af / Ah6R.c$.
 * Native pure DOM implementations from desktop async/907538.0572f09d40.js.
 * Kept independent of the rich Markdown schema and composer controllers.
 */
function i() { return String.raw `(?:<br\b[^>]*>|${String.raw `<(?:p|div)\b[^>]*>(?:\s|&nbsp;|&#160;|&#xa0;|<\/?span\b[^>]*>|<br\b[^>]*>)*<\/(?:p|div)>`})`; }

function a() { return String.raw `<hr\b[^>]*>`; }

function u(e) { var t; let n = /\bdocs-internal-guid/i.test(e), r = (t = e, /\bdocs-internal-guid/i.test(t)) ? (function (e) { let t = /<b(?=[^>]*\bid=["']docs-internal-guid[^"']*["'])[^>]*>/i.exec(e); if (null == t)
    return e; let n = t.index, r = n + t[0].length, i = 1; for (let t of e.slice(r).matchAll(/<\/?b\b[^>]*>/gi)) {
    let a = t.index;
    if (null != a && (t[0].startsWith("</") ? i -= 1 : t[0].endsWith("/>") || (i += 1), 0 === i)) {
        let i = r + a;
        return e.slice(0, n) + e.slice(r, i) + e.slice(i + t[0].length);
    }
} return e; })(e).replace(/<meta\b[^>]*>\s*/gi, "").replace(/<br\b[^>]*class=["']Apple-interchange-newline["'][^>]*>\s*/gi, "").replace(/<div\b[^>]*>\s*(<table\b[\s\S]*?<\/table>)\s*<\/div>(?:\s*<br\b[^>]*>)+\s*$/gi, "$1").replace(/(<\/table>(?:\s*<\/div>)?)(?:\s*<br\b[^>]*>)+\s*$/gi, "$1").replace(RegExp(String.raw `<(?:p|div)\b[^>]*>\s*${a()}\s*<\/(?:p|div)>`, "gi"), "<hr>").replace(RegExp(String.raw `(<\/(?:ul|ol)>)(?:\s*${i()})+\s*` + String.raw `${a()}\s*` + String.raw `(?:${i()}\s*)+` + String.raw `(<(?:(?:ul|ol)\b))`, "gi"), "$1<hr>$2").replace(RegExp(String.raw `(<\/(?:ul|ol)>)(?:\s*` + String.raw `${i()})+\s*` + String.raw `(<(?:(?:ul|ol)\b))`, "gi"), "$1<p></p>$2").replace(/<\/p>\s*<br\s*\/?>\s*<p/gi, "</p><p></p><p") : e, s = new DOMParser().parseFromString(r, "text/html"); return n && (function (e) { for (let t of Array.from(e.querySelectorAll("p"))) {
    if (!t.isConnected || null != t.closest("td, th") || !_(t))
        continue;
    let n = function (e) { let t = [e], n = e.nextElementSibling; for (; n instanceof HTMLParagraphElement;) {
        if (_(n)) {
            t.push(n), n = n.nextElementSibling;
            continue;
        }
        let e = [];
        for (; n instanceof HTMLParagraphElement && m(n);)
            e.push(n), n = n.nextElementSibling;
        if (!(n instanceof HTMLParagraphElement) || !_(n))
            break;
        t.push(...e, n), n = n.nextElementSibling;
    } return t; }(t), r = e.ownerDocument.createElement("pre"), i = e.ownerDocument.createElement("code");
    for (let e of (i.textContent = n.map(h).join("\n"), r.append(i), n[0].replaceWith(r), n.slice(1)))
        e.remove();
} }(s.body), function (e) { for (let t of e.querySelectorAll("p")) {
    if (null != t.closest("blockquote, td, th") || "30pt" !== t.style.marginLeft || "30pt" !== t.style.marginRight)
        continue;
    let e = document.createElement("blockquote");
    t.replaceWith(e), e.append(t);
} }(s.body), function (e) { for (let t of e.querySelectorAll("span")) {
    let e = t.closest("p");
    if (!function (e) { let t = e.split(",", 1)[0]?.trim().replace(/^(['"])(.*)\1$/, "$2"); return t?.toLowerCase() === "roboto mono"; }(t.style.fontFamily) || null != e && _(e) || !function (e) { return Array.from(e.parentNode?.childNodes ?? []).some(t => t !== e && (t.textContent?.trim().length ?? 0) > 0); }(t))
        continue;
    let n = t.ownerDocument.createElement("code");
    n.style.fontWeight = t.style.fontWeight, n.style.fontStyle = t.style.fontStyle, n.append(...Array.from(t.childNodes)), t.replaceWith(n);
} }(s.body), function (e) { for (let n of e.querySelectorAll("td, th")) {
    let e = !1;
    for (let r of Array.from(n.childNodes)) {
        var t;
        if (!(r instanceof HTMLParagraphElement)) {
            e ||= r.textContent?.trim() !== "";
            continue;
        }
        for (t = r, t.textContent?.trim() === "" && null != t.querySelector("br") && Array.from(t.querySelectorAll("*")).every(e => "SPAN" === e.tagName || "BR" === e.tagName) && r.replaceChildren(), e && n.insertBefore(document.createElement("br"), r); null != r.firstChild;)
            n.insertBefore(r.firstChild, r);
        r.remove(), e = !0;
    }
} }(s.body)), function (e) { let t = document.createTreeWalker(e, NodeFilter.SHOW_ELEMENT), n = []; for (; t.nextNode();) {
    let e = t.currentNode;
    e instanceof HTMLElement && (e.style.color = "", e.style.backgroundColor = "", e.style.fontFamily = "", e.style.fontSize = "", e.style.lineHeight = "", e.style.textDecoration = "", e.style.textShadow = "", null != e.closest("h1, h2, h3, h4, h5, h6") && (e.style.fontWeight = ""), "" === e.getAttribute("style") && e.removeAttribute("style"), "SPAN" !== e.tagName && "FONT" !== e.tagName || e.hasAttributes() || n.push(e));
} for (let e of n.reverse()) {
    let t = e.parentNode;
    if (null != t) {
        for (; e.firstChild;)
            t.insertBefore(e.firstChild, e);
        t.removeChild(e);
    }
} }(s.body), s.body.innerHTML; }

function h(e) { if (m(e))
    return ""; let t = e.cloneNode(!0); for (let n of t.querySelectorAll("br"))
    n.replaceWith(e.ownerDocument.createTextNode("\n")); return t.textContent ?? ""; }

function _(e) { let t = e.ownerDocument.createTreeWalker(e, NodeFilter.SHOW_TEXT), n = !1; for (; t.nextNode();) {
    let r = t.currentNode;
    if (r.textContent?.trim() === "")
        continue;
    n = !0;
    let i = r.parentElement;
    for (; null != i;) {
        if ("" !== i.style.fontFamily.trim()) {
            if (!function (e) { let t = e.style.fontFamily.split(",", 1)[0]?.trim().replace(/^(['"])(.*)\1$/, "$2"); return t?.toLowerCase() === "roboto mono"; }(i))
                return !1;
            break;
        }
        if (i === e)
            return !1;
        i = i.parentElement;
    }
    if (null == i)
        return !1;
} return n; }

function m(e) { return e.textContent?.trim() === ""; }

function J(e) { return ee(e).document; }

function ee(e) { let t = new DOMParser().parseFromString(e, "text/html"); for (let e of t.body.querySelectorAll('script, style, template, noscript, [hidden], [aria-hidden="true"]')) {
    if (e.matches("br:not([hidden])")) {
        let t = e.closest("blockquote, h1, h2, h3, h4, h5, h6, li, p, pre, td, th");
        if (null == t || t.matches("p, blockquote"))
            continue;
    }
    e.remove();
} for (let e of t.body.querySelectorAll("[style]"))
    (e instanceof HTMLElement || e instanceof SVGElement) && ("none" === e.style.display || "hidden" === e.style.visibility || 0 === Number.parseFloat(e.style.opacity)) && e.remove(); for (let e of t.body.querySelectorAll('[data-prompt-link-href^="chatgpt-library-file://"], [chatgpt-library-file-mention-id], [data-inline-selection-pill][data-symbol="documentReference"][data-id^="file-library:"]'))
    e.style.fontWeight = ""; for (let e of Array.from(t.body.querySelectorAll("math"))) {
    let n = e.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? e.getAttribute("alttext") ?? e.textContent;
    if (null == n || "" === n.trim())
        continue;
    let r = e.closest(".katex-display") ?? e.closest(".katex") ?? e, i = t.createElement("code");
    if (i.textContent = n, "block" === e.getAttribute("display") || r.matches(".katex-display, .math-display")) {
        i.className = "language-math";
        let e = t.createElement("pre");
        e.append(i), r.replaceWith(e);
    }
    else
        r.replaceWith(i);
} let n = !1, r = new Map; for (let e of Array.from(t.body.querySelectorAll("img, svg, video, audio, canvas, iframe, object, embed"))) {
    n = !0;
    let i = e.getAttribute("src") || e.getAttribute("data") || e.querySelector('source[src]:not([src=""])')?.getAttribute("src"), a = e.getAttribute("alt")?.trim() || e.getAttribute("aria-label")?.trim() || e.getAttribute("title")?.trim() || e.textContent?.trim() || ("img" === e.localName ? "image" : e.localName), s = null;
    if (null != i && "" !== i) {
        let e = t.createElement("a");
        e.href = i, "data:" !== e.protocol && (s = e);
    }
    let o = e.closest("a[href]");
    if (o?.protocol === "data:" && (o.replaceWith(...Array.from(o.childNodes)), o = null), null != o) {
        if (e.replaceWith(t.createTextNode(a)), null != s && i !== o.getAttribute("href")) {
            s.textContent = "img" === e.localName ? "image" : e.localName;
            let n = t.createTextNode(")");
            (r.get(o) ?? o).after(t.createTextNode(" ("), s, n), r.set(o, n);
        }
        continue;
    }
    if (null == s) {
        e.replaceWith(t.createTextNode(a));
        continue;
    }
    s.textContent = a, e.replaceWith(s);
} return { document: t, didNormalizeMedia: n }; }

export { u as normalizeNativePromptHTML, J as readNativePromptHTML };
