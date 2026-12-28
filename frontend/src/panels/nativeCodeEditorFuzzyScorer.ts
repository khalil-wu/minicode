// @ts-nocheck
/* Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * Installed Workbench fuzzyScorer implementation, source offsets
 * 6694090..6695454 and 6696427..6699990. Monaco 0.56 omits item scoring.
 * The cache uses structural keys because the Workbench hash writer is omitted;
 * all scores, matches and ranking use the installed implementation. */
import { sep } from "monaco-editor/base/common/path.js";
import { isLinux } from "monaco-editor/base/common/platform.js";
import { equalsIgnoreCase, isUpperAsciiLetter } from "monaco-editor/base/common/strings.js";
import { matchesPrefix } from "monaco-editor/base/common/filters.js";
import { compareAnything } from "monaco-editor/base/common/comparers.js";
const isPathSeparator = code => code === 47 || code === 92;
var NO_SCORE = 0, NO_MATCH = [NO_SCORE, []];
function scoreFuzzy(s, o, e, t) { if (!s || !o)
    return NO_MATCH; let i = s.length, n = o.length; if (i < n)
    return NO_MATCH; let r = s.toLowerCase(), a = 0; for (let l = 0; l < i && a < n; l++)
    charMatches(e[a], r[l]) && a++; return a < n ? NO_MATCH : computeScore(o, e, n, s, r, i, t); }
var LARGE_SCORE_MATRIX = 64 * 1024, scoreMatrix = { scores: new Int32Array(0), matches: new Int32Array(0) };
function allocateScoreMatrix(s) { return s > LARGE_SCORE_MATRIX ? { scores: new Float64Array(s), matches: new Int32Array(s) } : (scoreMatrix.scores.length < s && (scoreMatrix = { scores: new Int32Array(s), matches: new Int32Array(s) }), scoreMatrix); }
function computeScore(s, o, e, t, i, n, r) { let { scores: a, matches: c } = allocateScoreMatrix(e * n); for (let h = 0; h < e; h++) {
    let g = h * n, f = g - n, v = h > 0, b = s[h], S = o.charCodeAt(h), y = isPathSeparator(S);
    for (let I = 0; I < n; I++) {
        let w = I > 0, k = g + I, E = k - 1, R = f + I - 1, D = w ? a[E] : 0;
        a[k] = D, c[k] = NO_SCORE;
        let O = i.charCodeAt(I);
        if (S !== O && !(y && isPathSeparator(O)))
            continue;
        let F = v && w ? a[R] : 0;
        if (v && !F)
            continue;
        let B = v && w ? c[R] : 0, q = F + computeCharScore(b, t, I, B);
        q >= D && (r || v || i.startsWith(o, I)) && (c[k] = B + 1, a[k] = q);
    }
} let l = [], u = e - 1, p = n - 1; for (; u >= 0 && p >= 0;) {
    let h = u * n + p;
    c[h] === NO_SCORE || (l.push(p), u--), p--;
} return [a[e * n - 1], l.reverse()]; }
function computeCharScore(s, o, e, t) { let i = 0; if (i += 1, t > 0 && (i += Math.min(t, 3) * 6 + Math.max(0, t - 3) * 3), s === o[e] && (i += 1), e === 0)
    i += 8;
else {
    let n = separatorBonus(o.charCodeAt(e - 1));
    n ? i += n : isUpperAsciiLetter(o.charCodeAt(e)) && t === 0 && (i += 2);
} return i; }
function charMatches(s, o) { return s === o ? !0 : s === "/" || s === "\\" ? o === "/" || o === "\\" : !1; }
function separatorBonus(s) { switch (s) {
    case 47:
    case 92: return 5;
    case 95:
    case 45:
    case 46:
    case 32:
    case 39:
    case 34:
    case 58: return 4;
    default: return 0;
} }
var NO_ITEM_SCORE = Object.freeze({ score: 0 }), PATH_IDENTITY_SCORE = 1 << 18, LABEL_PREFIX_SCORE = 1 << 17, LABEL_SCORE = 65536;
function scoreItemFuzzy(s, o, e, t, i) { if (!s || !o.normalized)
    return NO_ITEM_SCORE; let n = t.getItemLabel(s); if (!n)
    return NO_ITEM_SCORE; let r = t.getItemDescription(s), a = JSON.stringify([n, r, e, o]), c = i[a]; if (c)
    return c; let l = doScoreItem(n, r, t.getItemPath(s), o, e); return i[a] = l, l; }
function doScoreItem(s, o, e, t, i) { let n = !e || !t.containsPathSeparator; return e && (isLinux ? t.pathNormalized === e : equalsIgnoreCase(t.pathNormalized, e)) ? { score: PATH_IDENTITY_SCORE, labelMatch: [{ start: 0, end: s.length }], descriptionMatch: o ? [{ start: 0, end: o.length }] : void 0 } : t.values && t.values.length > 1 ? scoreMultiplePieces(s, o, e, t.values, n, i) : scoreSinglePiece(s, o, e, t, n, i); }
function scoreMultiplePieces(s, o, e, t, i, n) { let r = 0, a = [], c = []; for (let l of t) {
    let { score: u, labelMatch: p, descriptionMatch: h } = scoreSinglePiece(s, o, e, l, i, n);
    if (u === NO_SCORE)
        return NO_ITEM_SCORE;
    r += u, p && a.push(...p), h && c.push(...h);
} return { score: r, labelMatch: normalizeMatches(a), descriptionMatch: normalizeMatches(c) }; }
function scoreSinglePiece(s, o, e, t, i, n) { if (i || !o) {
    let [r, a] = scoreFuzzy(s, t.normalized, t.normalizedLowercase, n && !t.expectContiguousMatch);
    if (r) {
        let c = matchesPrefix(t.normalized, s), l;
        if (c) {
            l = LABEL_PREFIX_SCORE;
            let u = Math.round(t.normalized.length / s.length * 100);
            l += u;
        }
        else
            l = LABEL_SCORE;
        return { score: l + r, labelMatch: c || positionsToMatches(a) };
    }
} if (o) {
    let r = o;
    e && (r = `${o}${sep}`);
    let a = r.length, c = `${r}${s}`, [l, u] = scoreFuzzy(c, t.normalized, t.normalizedLowercase, n && !t.expectContiguousMatch);
    if (l) {
        let p = positionsToMatches(u), h = [], g = [];
        return p.forEach(f => { f.start < a && f.end > a ? (h.push({ start: 0, end: f.end - a }), g.push({ start: f.start, end: a })) : f.start >= a ? h.push({ start: f.start - a, end: f.end - a }) : g.push(f); }), { score: l, labelMatch: h, descriptionMatch: g };
    }
} return NO_ITEM_SCORE; }
function positionsToMatches(s) { let o = []; if (!s)
    return o; let e; for (let t of s)
    e && e.end === t ? e.end += 1 : (e = { start: t, end: t + 1 }, o.push(e)); return o; }
function normalizeMatches(s) { let o = s.sort((i, n) => i.start - n.start), e = [], t; for (let i of o)
    !t || !matchOverlaps(t, i) ? (t = i, e.push(i)) : (t.start = Math.min(t.start, i.start), t.end = Math.max(t.end, i.end)); return e; }
function matchOverlaps(s, o) { return !(s.end < o.start || o.end < s.start); }
function compareItemsByFuzzyScore(s, o, e, t, i, n) { let r = scoreItemFuzzy(s, e, t, i, n), a = scoreItemFuzzy(o, e, t, i, n); return compareScoredItems(s, o, r, a, e, i); }
function compareScoredItems(s, o, e, t, i, n) { let r = e.score, a = t.score; if ((r === PATH_IDENTITY_SCORE || a === PATH_IDENTITY_SCORE) && r !== a)
    return r === PATH_IDENTITY_SCORE ? -1 : 1; if (r > LABEL_SCORE || a > LABEL_SCORE) {
    if (r !== a)
        return r > a ? -1 : 1;
    if (r < LABEL_PREFIX_SCORE && a < LABEL_PREFIX_SCORE) {
        let f = compareLabelMatches(e.labelMatch, t.labelMatch);
        if (f !== 0)
            return f;
    }
    let h = n.getItemLabel(s) || "", g = n.getItemLabel(o) || "";
    if (h.length !== g.length)
        return h.length - g.length;
} if (r !== a)
    return r > a ? -1 : 1; let c = Array.isArray(e.labelMatch) && e.labelMatch.length > 0, l = Array.isArray(t.labelMatch) && t.labelMatch.length > 0; if (c && !l)
    return -1; if (l && !c)
    return 1; let u = matchDistance(s, e, n), p = matchDistance(o, t, n); return u && p && u !== p ? p > u ? -1 : 1 : compareItemsDefault(s, o, i, n); }
function matchDistance(s, o, e) { let t = -1, i = -1; if (o.descriptionMatch?.length ? t = o.descriptionMatch[0].start : o.labelMatch?.length && (t = o.labelMatch[0].start), o.labelMatch?.length) {
    if (i = o.labelMatch[o.labelMatch.length - 1].end, o.descriptionMatch?.length) {
        let n = e.getItemDescription(s);
        n && (i += n.length);
    }
}
else
    o.descriptionMatch?.length && (i = o.descriptionMatch[o.descriptionMatch.length - 1].end); return i - t; }
function compareLabelMatches(s, o) { if (!s && !o || !s?.length && !o?.length)
    return 0; if (!o?.length)
    return -1; if (!s?.length)
    return 1; let e = s[0].start, i = s[s.length - 1].end - e, n = o[0].start, a = o[o.length - 1].end - n; return i === a ? 0 : a < i ? 1 : -1; }
function compareItemsDefault(s, o, e, t) { let i = t.getItemLabel(s) || "", n = t.getItemLabel(o) || "", r = t.getItemDescription(s), a = t.getItemDescription(o), c = i.length + (r ? r.length : 0), l = n.length + (a ? a.length : 0); if (c !== l)
    return c - l; let u = t.getItemPath(s), p = t.getItemPath(o); return u && p && u.length !== p.length ? u.length - p.length : i !== n ? compareAnything(i, n, e.normalized) : r && a && r !== a ? compareAnything(r, a, e.normalized) : u && p && u !== p ? compareAnything(u, p, e.normalized) : 0; }
export { scoreItemFuzzy, compareItemsByFuzzyScore };
