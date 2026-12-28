// Native UN1G workspace path matcher. Keep its separator, wildcard and camel-case semantics.
let r = ["/", "\\"];
class i {
    mainMatcher;
    fallbackMatcher;
    constructor(e, t) { this.mainMatcher = e, this.fallbackMatcher = t; }
    matchingDegree(e) {
        let t = this.mainMatcher.match(e);
        if (null != t)
            return d(this.mainMatcher.matchingDegree(e, !1, t), t);
        if (null == this.fallbackMatcher)
            return -0x80000000;
        let n = this.fallbackMatcher.match(e);
        return null == n ? -0x80000000 : d(this.fallbackMatcher.matchingDegree(e, !1, n), n);
    }
    matchingFragments(e) { return this.mainMatcher.match(e) ?? this.fallbackMatcher?.match(e) ?? null; }
}
class a {
    myPattern;
    isLowerCase;
    isUpperCase;
    isWordSeparator;
    toUpperCase;
    toLowerCase;
    hardSeparators;
    matchingMode;
    mixedCase;
    hasDots;
    meaningfulCharacters;
    minNameLength;
    failedMatchStates;
    constructor(e, t, n) {
        let r = e.endsWith("* ") ? e.slice(0, -2) : e;
        this.myPattern = r.split(""), this.isLowerCase = Array.from({ length: this.myPattern.length }, () => !1), this.isUpperCase = Array.from({ length: this.myPattern.length }, () => !1), this.isWordSeparator = Array.from({ length: this.myPattern.length }, () => !1), this.toUpperCase = Array.from({ length: this.myPattern.length }, () => ""), this.toLowerCase = Array.from({ length: this.myPattern.length }, () => ""), this.hardSeparators = Array.from(n), this.matchingMode = t;
        let i = [], a = !1, s = !1, o = !1, l = !1;
        for (let e = 0; e < this.myPattern.length; e += 1) {
            var u;
            let t = this.myPattern[e], n = 0 === (u = t).trim().length || "_" === u || "-" === u || ":" === u || "+" === u || "." === u || "/" === u || "\\" === u, r = f(t), d = m(t), c = t.toUpperCase(), h = t.toLowerCase();
            d && (s = !0), "." === t && (l = !0), a && r && (o = !0), p(t) || (a = !0, i.push(h), i.push(c)), this.isWordSeparator[e] = n, this.isUpperCase[e] = r, this.isLowerCase[e] = d, this.toUpperCase[e] = c, this.toLowerCase[e] = h;
        }
        this.hasDots = l, this.mixedCase = s && o, this.meaningfulCharacters = i, this.minNameLength = i.length / 2;
    }
    get pattern() { return this.myPattern.join(""); }
    matchingDegree(e, t = !1, n = this.match(e)) {
        if (null == n)
            return -0x80000000;
        if (0 === n.length)
            return 0;
        let r = n[0], i = 0 === r.startOffset, a = i && t, s = 0, o = -1, l = 0, u = 0, d = !1;
        for (let t of n)
            for (let n = t.startOffset; n < t.endOffset; n += 1) {
                let i = n === t.startOffset && t !== r, f = !1;
                for (; u <= n;) {
                    var p, h;
                    u === n ? f = !0 : i && (l += 1), p = e, u = (h = u) < p.length && g(p[h]) ? h + 1 : function (e, t) {
                        for (let n = t + 1; n <= e.length && !(n >= e.length); n += 1)
                            if (c(e, n))
                                return n;
                        return e.length + 1;
                    }(p, h);
                }
                let m = e[n];
                if ((o = function (e, t, n, r, i) {
                    if (!i) {
                        for (let i = n; i < r; i += 1)
                            if (e[i] === t)
                                return i;
                        return -1;
                    }
                    let a = t.toLowerCase(), s = t.toUpperCase();
                    for (let t = n; t < r; t += 1) {
                        let n = e[t];
                        if (n === a || n === s)
                            return t;
                    }
                    return -1;
                }(this.myPattern, m, o + 1, this.myPattern.length, !0)) < 0)
                    break;
                f && (d = m === this.myPattern[o] && this.isUpperCase[o]), s += this.evaluateCaseMatching(a, o, d, n, i, f, m);
            }
        let f = r.startOffset, m = function (e, t, n) {
            for (let r = 0; r < n; r += 1)
                if (t.includes(e[r]))
                    return r;
            return -1;
        }(e, this.hardSeparators, f) >= 0, _ = 0 === f || c(e, f) && !c(e, f - 1), v = n[n.length - 1].endOffset === e.length;
        return 1e3 * !!_ + s - n.length + -(10 * l) + 2 * !m + +!!i + +!!v;
    }
    match(e) {
        if (e.length < this.minNameLength)
            return null;
        if (this.myPattern.length > 100)
            return this.matchBySubstring(e);
        let t = 0;
        for (let n = 0; n < e.length && t < this.meaningfulCharacters.length; n += 1) {
            let r = e[n];
            if (r === this.meaningfulCharacters[t] || r === this.meaningfulCharacters[t + 1]) {
                let r = this.myPattern.length - 2;
                if (t === this.meaningfulCharacters.length - 2 && r >= 0 && _(this.myPattern[r + 1]) && !this.isWildcard(r) && (0 === n || !this.charEquals(this.myPattern[r], r, e[n - 1], "MATCH_CASE" !== this.matchingMode)) && !c(e, n))
                    continue;
                t += 2;
            }
        }
        if (t < 2 * this.minNameLength)
            return null;
        this.failedMatchStates?.clear();
        let n = this.matchWildcards(e, 0, 0);
        return null == n ? null : n.reverse();
    }
    evaluateCaseMatching(e, t, n, r, i, a, s) { return i && a && this.isLowerCase[t] ? -10 : s === this.myPattern[t] ? this.isUpperCase[t] ? 50 : 0 === r && e ? 150 : +!!a : a || this.isLowerCase[t] && n ? -1 : 0; }
    matchBySubstring(e) {
        var t, n, r, i, a, s;
        let o = this.isPatternChar(0, "*"), l = function (e) {
            let t = "";
            for (let n of e)
                "*" !== n && (t += n);
            return t;
        }(this.myPattern);
        if (e.length < l.length)
            return null;
        if (o) {
            let i, a, s, o = (t = e, n = l, r = e.length, i = t.toLowerCase(), a = n.toLowerCase(), (s = i.indexOf(a, 0)) < 0 || s + n.length > r ? -1 : s);
            return o >= 0 ? [{ startOffset: o, endOffset: o + l.length }] : null;
        }
        return (i = e, a = l.length, s = l, 0 + a > i.length || i.slice(0, 0 + a).toLowerCase() !== s.toLowerCase()) ? null : [{ startOffset: 0, endOffset: l.length }];
    }
    matchWildcards(e, t, n) {
        let r = t;
        if (n < 0)
            return null;
        if (!this.isWildcard(r))
            return r === this.myPattern.length ? [] : this.matchFragment(e, r, n);
        do
            r += 1;
        while (this.isWildcard(r));
        if (r === this.myPattern.length) {
            if (this.isTrailingSpacePattern() && n !== e.length && (r < 2 || !this.isUpperCaseOrDigit(r - 2))) {
                let t = e.indexOf(" ", n);
                return t >= 0 ? [{ startOffset: t, endOffset: t + 1 }] : null;
            }
            return [];
        }
        return this.matchSkippingWords(e, r, this.findNextPatternCharOccurrence(e, n, r), !0);
    }
    isTrailingSpacePattern() { return this.isPatternChar(this.myPattern.length - 1, " "); }
    isUpperCaseOrDigit(e) { return this.isUpperCase[e] || g(this.myPattern[e]); }
    matchSkippingWords(e, t, n, r) {
        if (n < 0)
            return null;
        let i = (t * (e.length + 1) + n) * 2 + +!!r;
        if (this.failedMatchStates?.has(i))
            return null;
        let a = n, s = 0;
        for (; a >= 0;) {
            let n = this.seemsLikeFragmentStart(e, t, a) ? this.maxMatchingFragment(e, t, a) : 0;
            if (n > s || a + n === e.length && this.isTrailingSpacePattern()) {
                this.isMiddleMatch(e, t, a) || (s = n);
                let r = this.matchInsideFragment(e, t, a, n);
                if (null != r)
                    return r;
            }
            let i = this.findNextPatternCharOccurrence(e, a + 1, t);
            a = r ? i : this.checkForSpecialChars(e, a + 1, i, t);
        }
        return (this.failedMatchStates ?? (this.failedMatchStates = new Set)).add(i), null;
    }
    findNextPatternCharOccurrence(e, t, n) { return this.isPatternChar(n - 1, "*") || this.isWordSeparator[n] ? this.indexOfIgnoreCase(e, t, n) : this.indexOfWordStart(e, n, t); }
    checkForSpecialChars(e, t, n, r) {
        return n < 0 || this.hasDots && !this.isPatternChar(r - 1, ".") && -1 !== function (e, t, n) {
            for (let r = t; r < n; r += 1)
                if ("." === e[r])
                    return r;
            return -1;
        }(e, t, n) ? -1 : n;
    }
    seemsLikeFragmentStart(e, t, n) { return !!(!this.isUpperCase[t] || f(e[n]) || c(e, n)) || !this.mixedCase && "MATCH_CASE" !== this.matchingMode; }
    charEquals(e, t, n, r) { return e === n || !!r && (this.toLowerCase[t] === n || this.toUpperCase[t] === n); }
    matchFragment(e, t, n) { let r = this.maxMatchingFragment(e, t, n); return 0 === r ? null : this.matchInsideFragment(e, t, n, r); }
    maxMatchingFragment(e, t, n) {
        if (!this.isFirstCharMatching(e, n, t))
            return 0;
        let r = 1, i = "MATCH_CASE" !== this.matchingMode;
        for (; n + r < e.length && t + r < this.myPattern.length;) {
            let a = e[n + r];
            if (!this.charEquals(this.myPattern[t + r], t + r, a, i)) {
                if (this.isSkippingDigitBetweenPatternDigits(t + r, a))
                    return 0;
                break;
            }
            r += 1;
        }
        return r;
    }
    isSkippingDigitBetweenPatternDigits(e, t) { return g(this.myPattern[e]) && g(this.myPattern[e - 1]) && g(t); }
    matchInsideFragment(e, t, n, r) { let i = this.isMiddleMatch(e, t, n) ? 3 : 1, a = this.improveCamelHumps(e, t, n, r, i); return null != a ? a : this.findLongestMatchingPrefix(e, t, n, r, i); }
    isMiddleMatch(e, t, n) { return !(!this.isPatternChar(t - 1, "*") || this.isWildcard(t + 1)) && !!_(e[n]) && !c(e, n); }
    findLongestMatchingPrefix(e, t, n, r, i) {
        if (t + r >= this.myPattern.length)
            return [{ startOffset: n, endOffset: n + r }];
        let a = r;
        for (; a >= i || a > 0 && this.isWildcard(t + a);) {
            let r = null;
            if (this.isWildcard(t + a))
                r = this.matchWildcards(e, t + a, n + a);
            else {
                let i = this.findNextPatternCharOccurrence(e, n + a + 1, t + a);
                (i = this.checkForSpecialChars(e, n + a, i, t + a)) >= 0 && (r = this.matchSkippingWords(e, t + a, i, !1));
            }
            if (null != r)
                return h(r, n, a);
            a -= 1;
        }
        return null;
    }
    improveCamelHumps(e, t, n, r, i) {
        for (let a = i; a < r; a += 1)
            if (this.isUppercasePatternVsLowercaseNameChar(e, t + a, n + a)) {
                let r = this.findUppercaseMatchFurther(e, t + a, n + a);
                if (null != r)
                    return h(r, n, a);
            }
        return null;
    }
    isUppercasePatternVsLowercaseNameChar(e, t, n) { return this.isUpperCase[t] && this.myPattern[t] !== e[n]; }
    findUppercaseMatchFurther(e, t, n) { let r = this.indexOfWordStart(e, t, n); return this.matchWildcards(e, t, r); }
    isFirstCharMatching(e, t, n) {
        if (t >= e.length)
            return !1;
        let r = "MATCH_CASE" !== this.matchingMode, i = this.myPattern[n];
        return !!this.charEquals(i, n, e[t], r) && ("FIRST_LETTER" !== this.matchingMode || !((0 === n || 1 === n && this.isWildcard(0)) && this.hasCase(n)) || this.isUpperCase[n] === f(e[0]));
    }
    hasCase(e) { return this.isUpperCase[e] || this.isLowerCase[e]; }
    isWildcard(e) { return e >= 0 && e < this.myPattern.length && p(this.myPattern[e]); }
    isPatternChar(e, t) { return !(e < 0) && !(e >= this.myPattern.length) && this.myPattern[e] === t; }
    indexOfWordStart(e, t, n) {
        let r = this.myPattern[t];
        if (n >= e.length || this.mixedCase && this.isLowerCase[t] && !(t > 0 && this.isWordSeparator[t - 1]))
            return -1;
        let i = n, a = !_(r);
        for (;;) {
            if ((i = this.indexOfIgnoreCase(e, i, t)) < 0)
                return -1;
            if (a || c(e, i))
                return i;
            i += 1;
        }
    }
    indexOfIgnoreCase(e, t, n) {
        let r = this.toUpperCase[n], i = this.toLowerCase[n];
        for (let n = t; n < e.length; n += 1) {
            let t = e[n];
            if (t === r || t === i)
                return n;
        }
        return -1;
    }
}
function s(e, t, n) {
    let r = n ? l(e) : e, i = t.matchingDegree(r);
    if (-0x80000000 === i)
        return 0;
    let a = 10 * i - e.length;
    return a <= 0 ? 1 : a;
}
function o(e) {
    let t = u(e), n = t ? function (e) {
        let t = `*${e}`;
        for (let e of r)
            t = t.split(e).join("*\0*");
        return t;
    }(e) : `*${e}`, s = function (e) {
        let t = -1;
        for (let n of r) {
            let r = e.lastIndexOf(n);
            r >= 0 && r < e.length - 1 && (t = Math.max(t, r));
        }
        return e.slice(t + 1);
    }(e);
    return new i(new a(n, "IGNORE_CASE", r.join("")), t && e !== s ? new a(s, "IGNORE_CASE", r.join("")) : null);
}
function l(e) {
    let t = e;
    for (let e of r)
        t = t.split(e).join("\0");
    return t;
}
function u(e) {
    for (let t of r)
        if (e.includes(t))
            return !0;
    return !1;
}
function d(e, t) { return 0 === t.length ? e : 0 === t[0].startOffset ? e + 1e4 : e; }
function c(e, t) {
    if (t < 0 || t >= e.length)
        return !1;
    let n = e[t];
    if (!_(n))
        return !1;
    if (0 === t)
        return !0;
    let r = e[t - 1];
    return !_(r) || (f(n) ? !f(r) || t + 1 < e.length && m(e[t + 1]) : !!g(n));
}
function p(e) { return " " === e || "*" === e; }
function h(e, t, n) {
    if (0 === e.length)
        return [{ startOffset: t, endOffset: t + n }];
    let r = e[e.length - 1];
    return r.startOffset === t + n ? e[e.length - 1] = { startOffset: t, endOffset: r.endOffset } : e.push({ startOffset: t, endOffset: t + n }), e;
}
function f(e) { return e.toUpperCase() === e && e.toLowerCase() !== e; }
function m(e) { return e.toLowerCase() === e && e.toUpperCase() !== e; }
function g(e) { return e >= "0" && e <= "9"; }
function _(e) { return /[a-z0-9]/i.test(e); }

export function createFilePathMatcher(query) {
  const trimmed = query.trim();
  if (!trimmed.length) return () => 0;
  const matcher = o(trimmed), separatesPaths = u(trimmed);
  return value => s(value, matcher, separatesPaths);
}
