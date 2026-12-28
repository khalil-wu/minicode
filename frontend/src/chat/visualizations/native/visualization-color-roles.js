// Static qBrZ color derivation; no bundle wrapper or runtime module loader.
let o = {
    accent: "#339cff", contrast: 60, fonts: {
        code: null, ui: null
    }, ink: "#ffffff", opaqueWindows: !1, semanticColors: {
        diffAdded: "#40c977", diffRemoved: "#fa423e", skill: "#ad7bf9"
    }, surface: "#181818"
}, n = {
    accent: "#339cff", contrast: 45, fonts: {
        code: null, ui: null
    }, ink: "#1a1c1f", opaqueWindows: !1, semanticColors: {
        diffAdded: "#00a240", diffRemoved: "#ba2623", skill: "#924ff7"
    }, surface: "#ffffff"
}, r = {
    blue: 0, green: 0, red: 0
}, a = {
    blue: 255, green: 255, red: 255
}, h = {
    dark: o.contrast, light: n.contrast
}, C = {
    dark: .16, light: .04
}, l = {
    dark: .0015, light: .0012
}, d = {
    dark: .03, light: .18
}, c = {
    dark: .03, light: .008
};
function s(e, t) {
    var i, n, s, y, b, m, L, k, H, V, M, B, Z;
    let U, J, Y, A, F, j, S, D, T, G, R, I, q, z, E, P, O, N, $, W, K, Q, X = (i = e, n = t, j = (s = i.contrast, J = (U = h[n]) / 100, Y = s / 100 + (s - U) / 60 * .7, s <= U ? Y : J + (Y - J) * 2), S = u(i.surface), D = u(i.ink), T = u(i.accent), G = "light" === n ? f(S, a, .12) : f(S, D, .07), R = (y = i, b = S, m = D, A = h[L = n], F = C[L] + (y.contrast - A) * l[L], "light" === L ? g(b, m, F) : g(b, r, F)), {
        accent: T, contrast: j, editorBackground: G, ink: D, surface: S, surfaceUnder: R, theme: i, variant: n
    }), _ = "light" === t ? (I = .04 + .02 * (k = X).contrast, q = f(k.surface, a, .09 + .04 * k.contrast), z = f(k.surface, a, .08 + .08 * k.contrast), E = f(k.surface, a, .16 + .12 * k.contrast), {
        accentBackground: g(k.surface, k.accent, .11 + .04 * k.contrast), accentBackgroundActive: g(k.surface, k.accent, .13 + .05 * k.contrast), accentBackgroundHover: g(k.surface, k.accent, .12 + .045 * k.contrast), border: p(k.ink, .06 + .04 * k.contrast), borderFocus: k.theme.accent, borderHeavy: p(k.ink, .09 + .06 * k.contrast), borderLight: p(k.ink, .04 + .02 * k.contrast), buttonPrimaryBackground: k.theme.ink, buttonPrimaryBackgroundActive: p(k.ink, .1 + .12 * k.contrast), buttonPrimaryBackgroundHover: p(k.ink, .05 + .06 * k.contrast), buttonPrimaryBackgroundInactive: p(k.ink, .18 + .14 * k.contrast), buttonSecondaryBackground: p(k.ink, I), buttonSecondaryBackgroundActive: p(k.ink, .03 + .02 * k.contrast), buttonSecondaryBackgroundHover: p(k.ink, .04 + .03 * k.contrast), buttonSecondaryBackgroundInactive: p(k.ink, .01 + .02 * k.contrast), buttonTertiaryBackground: p(k.ink, 0), buttonTertiaryBackgroundActive: p(k.ink, .16 + .08 * k.contrast), buttonTertiaryBackgroundHover: p(k.ink, .08 + .04 * k.contrast), controlBackground: p(q, .96), controlBackgroundOpaque: v(q), elevatedPrimary: p(E, .96), elevatedPrimaryOpaque: v(E), elevatedSecondary: p(z, .96), elevatedSecondaryOpaque: v(z), elevatedTertiaryOpaque: g(z, k.ink, I), iconAccent: k.theme.accent, iconPrimary: k.theme.ink, iconSecondary: p(k.ink, .65 + .1 * k.contrast), iconTertiary: p(k.ink, .45 + .1 * k.contrast), simpleScrim: p(r, .08 + .04 * k.contrast), textAccent: k.theme.accent, textButtonPrimary: k.theme.surface, textButtonSecondary: k.theme.ink, textButtonTertiary: p(k.ink, .45 + .1 * k.contrast), textForeground: k.theme.ink, textForegroundSecondary: p(k.ink, .65 + .1 * k.contrast), textForegroundTertiary: p(k.ink, .45 + .1 * k.contrast)
    }) : (O = f((H = X).surface, H.ink, .06 + .05 * H.contrast), N = f(H.accent, a, .3 + .15 * H.contrast), $ = f(H.surface, r, .38 + .12 * H.contrast), W = f(H.surface, H.ink, .08 + .08 * H.contrast), {
        accentBackground: g(r, H.accent, .2 + .08 * H.contrast), accentBackgroundActive: g(r, H.accent, .22 + .12 * H.contrast), accentBackgroundHover: g(r, H.accent, .21 + .1 * H.contrast), border: p(H.ink, .06 + .04 * H.contrast), borderFocus: p(N, .7 + .1 * H.contrast), borderHeavy: p(H.ink, .12 + .06 * H.contrast), borderLight: p(H.ink, .03 + .02 * H.contrast), buttonPrimaryBackground: v($), buttonPrimaryBackgroundActive: p(H.ink, .07 + .05 * H.contrast), buttonPrimaryBackgroundHover: p(H.ink, .04 + .03 * H.contrast), buttonPrimaryBackgroundInactive: p(H.ink, .02 + .02 * H.contrast), buttonSecondaryBackground: p(H.ink, .04 + .02 * H.contrast), buttonSecondaryBackgroundActive: p(H.ink, .09 + .05 * H.contrast), buttonSecondaryBackgroundHover: p(H.ink, .06 + .03 * H.contrast), buttonSecondaryBackgroundInactive: p(H.ink, .02 + .03 * H.contrast), buttonTertiaryBackground: p(H.ink, .02 + .015 * H.contrast), buttonTertiaryBackgroundActive: p(H.ink, .07 + .05 * H.contrast), buttonTertiaryBackgroundHover: p(H.ink, .05 + .03 * H.contrast), controlBackground: p(O, .96), controlBackgroundOpaque: v(O), elevatedPrimary: p(W, .96), elevatedPrimaryOpaque: v(W), elevatedSecondary: p(H.ink, .02 + .02 * H.contrast), elevatedSecondaryOpaque: g(H.surface, H.ink, .04 + .05 * H.contrast), elevatedTertiaryOpaque: v(H.editorBackground), iconAccent: v(N), iconPrimary: p(H.ink, .82 + .14 * H.contrast), iconSecondary: p(H.ink, .65 + .1 * H.contrast), iconTertiary: p(H.ink, .45 + .1 * H.contrast), simpleScrim: p(H.ink, .08 + .04 * H.contrast), textAccent: v(N), textButtonPrimary: v($), textButtonSecondary: g(H.ink, H.surface, .7 + .1 * H.contrast), textButtonTertiary: p(H.ink, .45 + .1 * H.contrast), textForeground: (V = H.theme, P = o, V.accent === P.accent && V.contrast === P.contrast && V.fonts.code === P.fonts.code && null == V.fonts.codeFace && V.fonts.ui === P.fonts.ui && null == V.fonts.uiFace && null == V.fonts.content && null == V.fonts.contentFace && V.ink === P.ink && V.opaqueWindows === P.opaqueWindows && V.semanticColors.diffAdded === P.semanticColors.diffAdded && V.semanticColors.diffRemoved === P.semanticColors.diffRemoved && V.surface === P.surface) ? "var(--gray-fixed-150)" : H.theme.ink, textForegroundSecondary: p(H.ink, .65 + .1 * H.contrast), textForegroundTertiary: p(H.ink, .42 + .13 * H.contrast)
    });
    return {
        variables: (M = X, B = _, K = f(M.surface, M.ink, .02 + .02 * M.contrast), {
            "--color-background-composer-primary": "var(--color-background-primary-solid)", "--color-text-composer-primary": "var(--color-text-primary-solid)", "--color-background-user-message": "color-mix(in oklab, var(--color-text) 5%, transparent)", "--color-text-user-message": "var(--color-text)", "--color-background-text-selection": "var(--app-color-background-accent-active)", "--color-background-attribution-highlight": "var(--app-color-background-accent-active)", "--codex-base-accent": M.theme.accent, "--codex-base-contrast": String(M.theme.contrast), "--codex-base-ink": M.theme.ink, "--codex-base-surface": M.theme.surface, "--app-color-background-accent": B.accentBackground, "--app-color-background-accent-active": B.accentBackgroundActive, "--app-color-background-accent-hover": B.accentBackgroundHover, "--app-color-background-application-menu": w(K), "--app-color-background-button-primary": B.buttonPrimaryBackground, "--app-color-background-button-primary-active": B.buttonPrimaryBackgroundActive, "--app-color-background-button-primary-hover": B.buttonPrimaryBackgroundHover, "--app-color-background-button-primary-inactive": B.buttonPrimaryBackgroundInactive, "--app-color-background-button-secondary": B.buttonSecondaryBackground, "--app-color-background-button-secondary-active": B.buttonSecondaryBackgroundActive, "--app-color-background-button-secondary-hover": B.buttonSecondaryBackgroundHover, "--app-color-background-button-secondary-inactive": B.buttonSecondaryBackgroundInactive, "--app-color-background-button-tertiary": B.buttonTertiaryBackground, "--app-color-background-button-tertiary-active": B.buttonTertiaryBackgroundActive, "--app-color-background-button-tertiary-hover": B.buttonTertiaryBackgroundHover, "--color-background-callout-surface": B.elevatedPrimary, "--app-color-background-control": B.controlBackground, "--color-background-control-opaque": B.controlBackgroundOpaque, "--color-background-composer-action-bar": "light" === M.variant ? M.surfaceUnder : B.elevatedSecondaryOpaque, "--app-color-background-editor-opaque": v(M.editorBackground), "--app-color-background-elevated-primary": B.elevatedPrimary, "--app-color-background-elevated-primary-opaque": B.elevatedPrimaryOpaque, "--app-color-background-elevated-secondary": B.elevatedSecondary, "--app-color-background-elevated-secondary-opaque": B.elevatedSecondaryOpaque, "--app-color-background-elevated-tertiary-opaque": B.elevatedTertiaryOpaque, "--color-background-mode-toggle-track": "light" === M.variant ? M.surfaceUnder : B.buttonTertiaryBackgroundHover, "--color-background-mode-toggle-selected": "dark" === M.variant ? B.controlBackgroundOpaque : `color-mix(in oklab, ${B.controlBackground} 90%, transparent)`, "--color-background-panel": (Q = "light" === (Z = M).variant ? a : Z.ink, g(Z.surface, Q, d[Z.variant] + Z.contrast * c[Z.variant])), "--app-color-background-surface": M.theme.surface, "--app-color-background-surface-under": M.surfaceUnder, "--app-color-border": B.border, "--app-color-border-application-menu-separator": "dark" === M.variant ? g(K, M.ink, .28) : B.borderHeavy, "--app-color-border-focus": B.borderFocus, "--app-color-border-heavy": B.borderHeavy, "--app-color-border-light": B.borderLight, "--color-border-mode-toggle-selected": B.border, "--app-color-decoration-added": M.theme.semanticColors.diffAdded, "--app-color-decoration-deleted": M.theme.semanticColors.diffRemoved, "--app-color-editor-added": p(u(M.theme.semanticColors.diffAdded), "light" === M.variant ? .15 : .23), "--app-color-editor-deleted": p(u(M.theme.semanticColors.diffRemoved), "light" === M.variant ? .15 : .23), "--app-color-icon-accent": B.iconAccent, "--app-color-icon-primary": B.iconPrimary, "--app-color-icon-secondary": B.iconSecondary, "--app-color-icon-tertiary": B.iconTertiary, "--app-color-simple-scrim": B.simpleScrim, "--app-color-text-accent": B.textAccent, "--app-color-text-on-accent": v(x(M.accent)), "--app-color-text-button-primary": B.textButtonPrimary, "--app-color-text-button-secondary": B.textButtonSecondary, "--app-color-text-button-tertiary": B.textButtonTertiary, "--app-color-foreground-application-menu": "dark" === M.variant ? g(K, M.ink, .875) : B.textForeground, "--app-color-text-foreground": B.textForeground, "--app-color-text-foreground-secondary": B.textForegroundSecondary, "--app-color-text-foreground-tertiary": B.textForegroundTertiary, "--color-text-mode-toggle-inactive": `color-mix(in oklab, ${B.textForeground} 80%, transparent)`, "--shadow-mode-toggle-selected": "var(--shadow-md)"
        }), surfaceUnder: X.surfaceUnder, accentBackground: _.accentBackground, accentBackgroundActive: _.accentBackgroundActive, onAccentForeground: v(x(X.accent))
    };
}
function u(e) {
    let t = e.slice(1);
    return {
        blue: Number.parseInt(t.slice(4, 6), 16), green: Number.parseInt(t.slice(2, 4), 16), red: Number.parseInt(t.slice(0, 2), 16)
    };
}
function p(e, t) {
    return `rgba(${e.red}, ${e.green}, ${e.blue}, ${Math.min(1, Math.max(0, t)).toFixed(3).replace(/0+$/, "").replace(/\.$/, "")})`;
}
function g(e, t, i) {
    return w(f(e, t, i));
}
function f(e, t, i) {
    let o = Math.min(1, Math.max(0, i));
    return {
        blue: y(e.blue, t.blue, o), green: y(e.green, t.green, o), red: y(e.red, t.red, o)
    };
}
function y(e, t, i) {
    return Math.round(e + (t - e) * i);
}
function x(e) {
    if (e.blue > e.red && e.blue > e.green) {
        let t = e.blue - Math.min(e.red, e.green), i = ((e.red - e.green) / t + 4) * 60;
        if (t / e.blue >= .8 && i >= 205 && i <= 212 || t / e.blue >= .6 && i >= 218 && i <= 233 && .21 >= b(e))
            return a;
    }
    return b(e) > .179 ? r : a;
}
function b(e) {
    return .2126 * m(e.red) + .7152 * m(e.green) + .0722 * m(e.blue);
}
function m(e) {
    let t = e / 255;
    return t <= .04045 ? t / 12.92 : ((t + .055) / 1.055) ** 2.4;
}
function w(e) {
    return `#${L(e.red)}${L(e.green)}${L(e.blue)}`;
}
function v(e) {
    return `rgb(${e.red}, ${e.green}, ${e.blue})`;
}
function L(e) {
    return e.toString(16).padStart(2, "0");
}

export { s as nativeVisualizationColorTokens, b as nativeColorLuminance };
