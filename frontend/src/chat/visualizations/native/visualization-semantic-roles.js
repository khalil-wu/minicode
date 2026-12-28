// Static gmjH derivation and nBOj palette identifiers.
import { nativeColorLuminance } from "./visualization-color-roles.js";
const o = { f: ["default", "blue", "green", "yellow", "pink", "orange", "purple", "black"], l: { blue: "var(--brand-blue-400)", green: "var(--brand-green-400)", yellow: "var(--brand-yellow-400)", pink: "var(--brand-pink-400)", orange: "var(--brand-orange-400)", purple: "var(--brand-purple-400)", black: "var(--black)" } };
function n(e, t) {
    let i = r(e), o = r(t);
    if (5e-4 > Math.abs(o - i))
        return 0;
    let n = o > i ? (o ** .56 - i ** .57) * 1.14 : (o ** .65 - i ** .62) * 1.14;
    return .1 > Math.abs(n) ? 0 : (n > 0 ? n - .027 : n + .027) * 100;
}
function r(e) {
    let t = (e.red / 255) ** 2.4 * .2126729 + (e.green / 255) ** 2.4 * .7151522 + (e.blue / 255) ** 2.4 * .072175;
    return t >= .022 ? t : t + (.022 - t) ** 1.414;
}
let a = {
    red: 0, green: 0, blue: 0
}, h = {
    red: 255, green: 255, blue: 255
}, C = [
    25, 50, 75, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950, 1e3
], l = {
    info: [
        500, 200, 600, 300
    ], danger: [
        700, 500, 600, 400
    ], success: [
        700, 400, 600, 400
    ], warning: [
        700, 500, 700, 400
    ], caution: [
        700, 500, 800, 400
    ], discovery: [
        700, 500, 600, 200
    ]
}, d = {
    info: 400, danger: 500, warning: 500, caution: 600, discovery: 400
};
function c(e, t) {
    return t < 400 ? y(e, h, (400 - t) / 400) : y(e, a, (t - 400) / 625);
}
function s({ red: e, green: t, blue: i }) {
    return "#" + [
        e, t, i
    ].map(e => Math.round(e).toString(16).padStart(2, "0")).join("");
}
function u(e, t, i) {
    return "number" == typeof e ? `var(--${t}-${e})` : "ink" === e ? s(i) : `var(--${e})`;
}
function p(e, t, i, o, r, l) {
    let d = r ? C.filter(e => e <= i).reverse() : C.filter(e => e >= i), s = i, u = -1;
    for (let i of [
        ...d, "ink", "black", "white"
    ]) {
        let r = "number" == typeof i ? c(e, i) : ({
            ink: t, black: a, white: h
        })[i], C = Math.min(...(l ? [
            ...o, y(c(e, 75), r, .1168)
        ] : o).map(e => Math.abs(n(r, e))));
        if (C >= 60)
            return i;
        C > u && (s = i, u = C);
    }
    return s;
}
let g = {
    light: {
        red: 239, green: 241, blue: 199
    }, dark: {
        red: 52, green: 53, blue: 65
    }
};
function f(e) {
    if (!/^#[\da-f]{6}$/i.test(e))
        throw TypeError("Semantic palette colors must be opaque #rrggbb values");
    return {
        red: Number.parseInt(e.slice(1, 3), 16), green: Number.parseInt(e.slice(3, 5), 16), blue: Number.parseInt(e.slice(5, 7), 16)
    };
}
function y(e, t, i) {
    return {
        red: e.red + (t.red - e.red) * i, green: e.green + (t.green - e.green) * i, blue: e.blue + (t.blue - e.blue) * i
    };
}
const x = { X: nativeColorLuminance };
let b = "#000000", m = "#ffffff";
function w(e, t, i) {
    return s(y(f(e), f(t), i));
}
function v(e, t) {
    let i = (0, x.X)(f(e)) + .05, o = (0, x.X)("string" == typeof t ? f(t) : t) + .05;
    return Math.max(i, o) / Math.min(i, o);
}
function L(e, t) {
    return Math.abs(n(f(e), "string" == typeof t ? f(t) : t));
}
function k(e) {
    return L(b, e) > L(m, e) ? b : m;
}
function H(e, t) {
    if (t && v(t, e) >= 4.5)
        return t;
    let i = k(e);
    return v(i, e) >= 4.5 ? i : i === b ? m : b;
}
let V = [
    .25, .4, .55, .75, 1
], M = [
    .5, .65, .75, .9, 1
];
function B(e) {
    return Z(e, [
        e.surface
    ], e.link);
}
function Z({ accent: e, surface: t, foreground: i, ring: o }, n, r) {
    let a = e => Math.min(...n.map(t => v(e, t))), h = e => Math.min(...n.map(t => L(e, t))), C = r?.foreground ?? e, l = V.map(e => w(C, b, e)), d = M.map(e => w(C, m, e)), c = [
        C, ...h(b) > h(m) ? [
            ...l, ...d
        ] : [
            ...d, ...l
        ], ...i ? [
            i
        ] : []
    ].filter(e => a(e) >= 4.5), s = r && a(r.foreground) >= 4.5 ? r.foreground : c.find(e => h(e) >= 60) ?? c.reduce((e, t) => h(t) > h(e) ? t : e), u = c.slice(c.indexOf(s) + 1).find(e => e !== s) ?? c.find(e => e !== s), p = r?.hover && a(r.hover) >= 4.5 ? r.hover : u ?? s, g = o ?? e;
    return {
        "--color-text-accent": s, "--color-text-accent-hover": p, "--color-ring-accent": v(g, t) >= 3 ? g : s
    };
}
function U(e) {
    let { accent: t, surface: i } = e, o = (e, t) => y(f(i), f(e), t), n = e => [
        i, ...[
            .1, .17, .25
        ].map(t => o(e, t))
    ], r = [
        t, b
    ].find(e => v(e, i) >= 1.1 && [
        b, m
    ].some(t => n(e).every(e => v(t, e) >= 4.5))) ?? m, a = Z(e, n(r)), h = a["--color-text-accent"];
    return {
        ...a, "--color-text-accent-soft": h, "--color-border-accent-outline": v(i, o(t, .45)) >= 3 ? J(t, 45) : h, ...Y(r), ...e.link && {
            ...B(e), ...A(h, a["--color-text-accent-hover"])
        }
    };
}
function J(e, t) {
    return `color-mix(in srgb, ${e} ${t}%, transparent)`;
}
function Y(e) {
    return {
        "--color-background-accent-soft-alpha": J(e, 10), "--color-background-accent-soft-alpha-hover": J(e, 17), "--color-background-accent-soft-alpha-active": J(e, 25)
    };
}
function A(e, t) {
    return {
        "--color-border-accent-outline-hover": e, "--color-text-accent-ghost": e, "--color-text-accent-ghost-hover": t, "--color-text-accent-outline": e, "--color-text-accent-outline-hover": t
    };
}
let F = {
    ...A("var(--color-text-accent)", "var(--color-text-accent-hover)"), "--color-background-accent-ghost-hover": "var(--color-background-accent-soft-alpha-hover)", "--color-background-accent-ghost-active": "var(--color-background-accent-soft-alpha-active)", "--color-background-accent-outline-hover": "var(--color-background-accent-soft-alpha-hover)", "--color-background-accent-outline-active": "var(--color-background-accent-soft-alpha-active)", "--color-background-accent-soft-alt": "var(--color-background-accent-soft-alpha)", "--color-border-accent-soft-alt": "var(--color-border-accent-outline)", "--color-text-accent-soft-alt": "var(--color-text-accent-soft)", "--checkbox-checked-background-color": "var(--color-background-accent-solid)", "--checkbox-checked-mark-color": "var(--color-text-accent-solid)", "--switch-track-color-checked": "var(--color-background-accent-solid)", "--switch-thumb-color-checked": "var(--color-text-accent-solid)", "--switch-track-color-checked-disabled": "color-mix(in srgb, var(--switch-track-color-checked) 50%, transparent)"
}, j = {
    light: {
        surface: "#f5f5f5", foreground: "#0d0d0d"
    }, dark: {
        surface: "#0e0e0e", foreground: "#fcfcfc"
    }
};
function S(e) {
    let t = e => e <= .04045 ? e / 12.92 : ((e + .055) / 1.055) ** 2.4, i = t(Number.parseInt(e.slice(1, 3), 16) / 255), o = t(Number.parseInt(e.slice(3, 5), 16) / 255), n = t(Number.parseInt(e.slice(5, 7), 16) / 255), r = Math.cbrt(.4122214708 * i + .5363325363 * o + .0514459929 * n), a = Math.cbrt(.2119034982 * i + .6806995451 * o + .1073969566 * n), h = Math.cbrt(.0883024619 * i + .2817188376 * o + .6299787005 * n);
    return {
        l: .2104542553 * r + .793617785 * a - .0040720468 * h, a: 1.9779984951 * r - 2.428592205 * a + .4505937099 * h, b: .0259040371 * r + .7827717662 * a - .808675766 * h
    };
}
let D = [
    [
        "info", "blue"
    ], [
        "danger", "red"
    ], [
        "success", "green"
    ], [
        "warning", "orange"
    ], [
        "caution", "yellow"
    ], [
        "discovery", "purple"
    ]
], T = {
    blue: {
        25: "#f6fafe", 50: "#e8f3fe", 200: "#63a8f8", 300: "#539af8", 400: "#3a83f7", 500: "#2c67c5", 600: "#1f4e94", 700: "#173e76", 800: "#133463", 900: "#0c274a"
    }, green: {
        25: "#effaf3", 50: "#def3e5", 200: "#83d197", 300: "#6bc67f", 400: "#53b559", 500: "#48a04c", 600: "#3a843f", 700: "#2c6732", 800: "#1f4e25", 900: "#14361a"
    }, yellow: {
        25: "#fefbee", 50: "#fdf6dc", 200: "#f9dc78", 300: "#f8d45d", 400: "#f6c543", 500: "#d9a337", 600: "#b8802b", 700: "#95611f", 800: "#734615", 900: "#51300c"
    }, pink: {
        25: "#fef8fb", 50: "#fdedf4", 200: "#f8a6c8", 300: "#f68ebc", 400: "#f077af", 500: "#cf6194", 600: "#ab4f7a", 700: "#873e60", 800: "#663049", 900: "#462132"
    }, orange: {
        25: "#fdf5f1", 50: "#fbe8db", 200: "#f1a275", 300: "#ef8b57", 400: "#ee7c37", 500: "#d25e28", 600: "#ac4f23", 700: "#87401d", 800: "#653218", 900: "#45240d"
    }, purple: {
        25: "#f8f5fd", 50: "#ede5fc", 200: "#b897f4", 300: "#a67df2", 400: "#8952ee", 500: "#7849d1", 600: "#643cae", 700: "#4e2f88", 800: "#3b2366", 900: "#291947"
    }
}, { blue: G, green: R, yellow: I, pink: q, orange: z, purple: E } = T, P = {
    blue: [
        G[500], G[600], G[700], "#ffffff"
    ], green: [
        R[600], R[700], R[800], "#ffffff"
    ], yellow: [
        I[400], I[300], I[200], "#000000"
    ], pink: [
        q[600], q[700], q[800], "#ffffff"
    ], orange: [
        z[600], z[700], z[800], "#ffffff"
    ], purple: [
        E[400], E[500], E[600], "#ffffff"
    ], black: [
        "#000000", "#1f1f1f", "#3d3d3d", "#ffffff"
    ]
}, O = {
    ...P, yellow: [
        I[500], I[400], I[300], "#000000"
    ], purple: [
        E[500], E[600], E[700], "#ffffff"
    ], black: [
        "#ffffff", "#e0e0e0", "#c2c2c2", "#000000"
    ]
};
function N(e, t, i = !0) {
    let o = "dark" === t, n = "default" === e || "black" === e, r = T[n ? "blue" : e], a = 500;
    "yellow" === e ? a = o ? 400 : 600 : o && ("pink" === e || "orange" === e) && (a = 400);
    let h = o ? `${r[400]}${"yellow" === e ? "80" : "99"}` : `${r[300]}59`;
    "default" === e ? h = o ? `${r[200]}66` : `${r[300]}59` : "black" === e && (h = o ? "color-mix(in srgb, var(--color-text) 32%, transparent)" : "#afafaf66");
    let C = r[o ? 700 : 50], l = r[o ? 25 : 900];
    return (n || !i) && (C = o ? "rgb(50 50 50 / 85%)" : "rgb(233 233 233 / 50%)", l = o ? "#ffffff" : "#0d0d0d"), "black" !== e || o || (C = "#000000", l = "#ffffff"), {
        accent: r["purple" === e ? 300 : 400], text: r[a], soft: r[o ? 800 : 50], submitBackground: n ? o ? "#ffffff" : "#000000" : r["blue" === e || o && "pink" !== e ? 500 : 400], submitText: n && o ? "#000000" : "#ffffff", userMessageBackground: C, userMessageText: l, selection: h, attributionHighlight: "default" === e ? o ? "#734615" : "#fcefbe" : h
    };
}
function $(e) {
    let { theme: t, variant: i } = e, o = e.effectiveAccountAccent ?? K(t.accent, "blue"), r = null == o || "default" === o || "black" === o ? "blue" : o, V = function (e) {
        let { theme: t, preset: i, selected: o } = e, n = "chatgpt" === t.accentSource, r = n && "default" !== o ? o : void 0, a = "custom" === i.accentSource, h = t.surface !== i.surface || t.ink !== i.ink || t.contrast !== i.contrast, C = {
            accent: "black" === r ? e.accountButtonFill ?? t.accent : t.accent, surface: e.surface, foreground: t.ink
        };
        if (!n && (t.accent.toLowerCase() !== i.accent.toLowerCase() || !a && "custom" === t.accentSource))
            return {
                variables: {
                    "--color-accent": C.accent, "--color-text-on-accent": H(C.accent), ...function (e, t) {
                        let i = t?.background ?? e, o = t ? H(i, t.foreground) : k(e), n = (0, x.X)(f(o)) <= (0, x.X)(f(i)) ? m : b, r = i;
                        for (let e = 1; 4.5 > v(o, r); e++)
                            r = w(i, n, e / 100);
                        let a = 3 > L(r, n);
                        a && 4.5 > v(o, w(r, o, .24)) && (o = H(r));
                        let h = a ? o : n, C = w(i, h, .12), l = C !== r && v(o, C) >= 4.5 ? i : r, d = w(l, h, .12), c = w(l, h, .24);
                        if (t?.hover && t.hover.toLowerCase() !== r.toLowerCase() && v(o, t.hover) >= 4.5) {
                            let e = t.hover.toLowerCase(), i = [
                                w(e, h, .12), c, w(e, r, .5), d
                            ].find(t => t !== e && t !== r.toLowerCase() && v(o, t) >= 4.5);
                            i && (d = e, c = i);
                        }
                        return {
                            "--color-background-accent-solid": r, "--color-background-accent-solid-hover": d, "--color-background-accent-solid-active": c, "--color-text-accent-solid": o
                        };
                    }(C.accent, C.solid), ...F, ...U(C)
                }, personalized: !0, editedSurface: h
            };
        let l = null != r || a && !n, d = h || null != r && a, c = {};
        return null != r ? c = function (e, t, i = !0) {
            if ("default" === e)
                return {};
            let o = "dark" === t, n = N(e, t), r = "black" === e, a = r ? n.submitBackground : n.accent, h = T[r ? "blue" : e], C = "purple" === e ? 500 : "blue" === e ? 600 : 700, l = "purple" === e ? 600 : "blue" === e ? 700 : 800, d = r ? a : h[o ? 200 : C], [c, s, u, p] = (o ? O : P)[e];
            return {
                "--color-accent": a, "--color-text-on-accent": r && !o ? "#ffffff" : "#000000", "--color-background-accent-solid": c, "--color-background-accent-solid-hover": s, "--color-background-accent-solid-active": u, "--color-text-accent-solid": p, "--color-text-accent": d, "--color-text-accent-hover": r ? o ? "#e0e0e0" : "#1f1f1f" : h[o ? 50 : l], "--color-text-accent-soft": o || "purple" !== e ? d : h[600], "--color-ring-accent": o || "blue" === e || r ? a : d, "--color-border-accent-outline": d, ...Y(a), ...F, ...i && {
                    "--link-primary-text-color": n.text, "--link-primary-text-color-hover": n.text
                }
            };
        }(r, e.variant, !d) : l || (a && (c = {
            "--color-accent": "var(--chatgpt-blue-400)", "--color-text-on-accent": "var(--black)", "--color-background-accent-solid": "var(--color-background-neutral-solid)", "--color-background-accent-solid-hover": "light-dark(var(--gray-700), var(--gray-900))", "--color-background-accent-solid-active": "light-dark(var(--gray-600), var(--gray-850))", "--color-text-accent-solid": "var(--color-text-neutral-solid)", "--color-background-accent-soft-alpha": "var(--color-background-neutral-soft-alpha)", "--color-background-accent-soft-alpha-hover": "var(--color-background-secondary-soft-alpha-hover)", "--color-background-accent-soft-alpha-active": "var(--color-background-secondary-soft-alpha-active)", "--color-background-accent-soft-alt": "var(--alpha-05)", "--color-border-accent-soft-alt": "var(--alpha-06)", "--color-text-accent-soft": "var(--color-text-emphasis)", "--color-text-accent-soft-alt": "var(--color-text-emphasis)", "--color-background-accent-outline-hover": "var(--color-background-secondary-outline-hover)", "--color-background-accent-outline-active": "var(--color-background-secondary-outline-active)", "--color-border-accent-outline": "var(--color-border-secondary-outline)", "--color-border-accent-outline-hover": "var(--color-border-secondary-outline-hover)", "--color-text-accent-outline": "var(--color-text-emphasis)", "--color-text-accent-outline-hover": "var(--color-text-emphasis)", "--color-background-accent-ghost-hover": "var(--color-background-secondary-ghost-hover)", "--color-background-accent-ghost-active": "var(--color-background-secondary-ghost-active)", "--color-text-accent-ghost": "var(--color-text)", "--color-text-accent-ghost-hover": "var(--color-text)", "--color-text-accent": "light-dark(var(--blue-500), var(--blue-300))", "--color-text-accent-hover": "light-dark(var(--blue-800), var(--blue-400))", "--color-ring-accent": "light-dark(var(--blue-500), var(--blue-400))", "--checkbox-checked-background-color": "var(--gray-900)", "--checkbox-checked-mark-color": "var(--gray-0)", "--switch-track-color-checked": "var(--blue-400)", "--switch-thumb-color-checked": "var(--switch-thumb-color)", "--switch-track-color-checked-disabled": "color-mix(in srgb, var(--switch-track-color-checked) 50%, transparent)"
        }), null != e.defaultAccent && (c["--color-accent"] = e.defaultAccent)), d && Object.assign(c, l ? U(C) : B(C)), {
            variables: c, personalized: l, editedSurface: h
        };
    }(e);
    return Object.assign(V.variables, function (e, t, i) {
        let o = j[i];
        if (e.toLowerCase() === o.surface && t.toLowerCase() === o.foreground)
            return {
                "--content-chromatic-channels": "l a b", "--content-neutral-channels": "l a b"
            };
        let n = S(e), r = S(t), a = S(o.surface), h = S(o.foreground), C = `clamp(0, (l - ${a.l.toFixed(8)}) / ${(h.l - a.l).toFixed(8)}, 1)`, l = e => {
            let t = n[e] - a[e], i = r[e] - h[e];
            return `${(.12 * t).toFixed(8)} + ${C} * ${(.12 * (i - t)).toFixed(8)}`;
        }, d = `clamp(0, l + clamp(-0.015, ${l("l")}, 0.015), 1)`, c = Math.min(1.03, Math.max(.97, 1 + .1 * (Math.abs(r.l - n.l) - Math.abs(h.l - a.l)))).toFixed(8), s = l("a"), u = l("b"), p = `min(1, 0.01 / max(hypot((${s}), (${u})), 0.00000001))`;
        return {
            "--content-chromatic-channels": `${d} calc(a * ${c}) calc(b * ${c})`, "--content-neutral-channels": `${d} calc(a * ${c} + (${s}) * ${p}) calc(b * ${c} + (${u}) * ${p})`
        };
    }(e.contentSurface, t.ink, i), {
        "--color-chart-sequential-1": `var(--${r}-${"light" === i ? 75 : 800})`, "--color-chart-sequential-2": `var(--${r}-${"light" === i ? 200 : 600})`, "--color-chart-sequential-3": `var(--${r}-400)`, "--color-chart-sequential-4": `var(--${r}-${"light" === i ? 600 : 200})`
    }, function ({ appearance: e, surface: t, foreground: i, palette: o }, r) {
        let x, b = {};
        if (null == o)
            return b;
        let m = f(t);
        if ("custom-surface-text" === r && (x = g[e], "light" === e ? m.red >= x.red && m.green >= x.green && m.blue >= x.blue : m.red <= x.red && m.green <= x.green && m.blue <= x.blue))
            return b;
        let w = f(i);
        for (let [t, i] of D) {
            let g = o[i];
            if (null == g)
                continue;
            let x = f(g);
            "palette" === r && Object.assign(b, function (e, t, i, o) {
                let r = {};
                for (let e of C)
                    r[`--${t}-${e}`] = s(c(i, e));
                let g = e => `var(--${t}-${e})`;
                function f(e) {
                    let t = c(i, e), o = Math.abs(n(a, t)) > Math.abs(n(h, t)), r = o ? Math.min(t.red, t.green, t.blue) > 223 : 32 > Math.max(t.red, t.green, t.blue), C = e + (o ? -200 : 200), l = r ? y(t, o ? a : h, .12) : c(i, C);
                    return {
                        text: o ? "var(--black)" : "var(--white)", active: r ? s(l) : g(C), hover: s(y(t, l, .5))
                    };
                }
                let x = `--color-background-${e}`, b = `--color-text-${e}`, m = f("success" === e ? 500 : d[e]), w = "success" === e ? f(600) : m, v = e => m[e] === w[e] ? m[e] : `light-dark(${m[e]}, ${w[e]})`;
                r[`${b}-solid`] = v("text"), r[`${x}-solid-active`] = v("active"), r[`${x}-solid-hover`] = v("hover");
                let L = c(i, 75), k = p(i, a, l[e]["dark" === o ? 3 : 2], [
                    c(i, 50), L
                ], !1, !0), H = "number" == typeof k ? c(i, k) : "white" === k ? h : a, V = y(L, H, .04);
                for (let e of (r[`${b}-soft`] = u(k, t, a), r[`${x}-soft-hover`] = s(V), r[`${x}-soft-active`] = s(y(V, H, .08)), r[`${x}-soft-alpha-active`] = `color-mix(in srgb, ${g(400)} 25%, transparent)`, r[`${x}-soft-alpha-hover`] = `color-mix(in srgb, var(--${t}-a50), var(${x}-soft-alpha-active))`, [
                    "outline", "ghost"
                ]))
                    r[`${x}-${e}-active`] = `var(${x}-soft-alpha-active)`, r[`${b}-${e}`] = `var(${b})`, r[`${b}-${e}-hover`] = `var(${b})`;
                return r[`${b}-soft-alpha`] = `var(${b})`, r[`${b}-surface`] = `var(${b})`, r;
            }(t, i, x, e)), b[`--color-text-${t}`] = function (e, t, i, o, n, r) {
                let a = "dark" === o;
                return u(p(i, r, l[e][+!!a], [
                    n, y(n, i, .25)
                ], a, !1), t, r);
            }(t, i, x, e, m, w);
        }
        return b;
    }({
        appearance: i, surface: e.surface, foreground: t.ink, palette: t.palette
    }, "custom-surface-text")), V;
}
function W(e, t) {
    return "default" === e || "black" === e ? N(e, t).submitBackground : o.l[e];
}
function K(e, t) {
    let i = e.trim();
    if (!/^#[0-9a-fA-F]{6}$/.test(i))
        return null;
    let n = Q(i), r = (n[0] + n[1] + n[2]) / 3, a = X(n, [
        r, r, r
    ]), h = null, C = 1 / 0;
    for (let e of o.f) {
        let i = "default" === e ? t : e, o = a;
        if ("default" !== i && "black" !== i) {
            o = 1 / 0;
            let e = null;
            for (let t of Object.values(T[i])) {
                let i = Q(t);
                null != e && (o = Math.min(o, function (e, t, i) {
                    let o = [
                        i[0] - t[0], i[1] - t[1], i[2] - t[2]
                    ], n = Math.min(1, Math.max(0, ((e[0] - t[0]) * o[0] + (e[1] - t[1]) * o[1] + (e[2] - t[2]) * o[2]) / (o[0] ** 2 + o[1] ** 2 + o[2] ** 2)));
                    return X(e, [
                        t[0] + n * o[0], t[1] + n * o[1], t[2] + n * o[2]
                    ]);
                }(n, e, i))), e = i;
            }
        }
        let r = "default" === h && "default" !== e;
        (o < C || o === C && r) && (h = e, C = o);
    }
    return h;
}
function Q(e) {
    return [
        Number.parseInt(e.slice(1, 3), 16), Number.parseInt(e.slice(3, 5), 16), Number.parseInt(e.slice(5, 7), 16)
    ];
}
function X(e, t) {
    return (e[0] - t[0]) ** 2 + (e[1] - t[1]) ** 2 + (e[2] - t[2]) ** 2;
}

export { $ as nativeVisualizationSemanticTokens };
