// Static o6lh OKLCH conversion, gamut reduction and hue-distance selection.
function c(e) {
  let t = e => e <= .04045 ? e / 12.92 : ((e + .055) / 1.055) ** 2.4,
    n = t(Number.parseInt(e.slice(1, 3), 16) / 255),
    i = t(Number.parseInt(e.slice(3, 5), 16) / 255),
    a = t(Number.parseInt(e.slice(5, 7), 16) / 255),
    r = Math.cbrt(.4122214708 * n + .5363325363 * i + .0514459929 * a),
    l = Math.cbrt(.2119034982 * n + .6806995451 * i + .1073969566 * a),
    o = Math.cbrt(.0883024619 * n + .2817188376 * i + .6299787005 * a),
    s = 1.9779984951 * r - 2.428592205 * l + .4505937099 * o,
    u = .0259040371 * r + .7827717662 * l - .808675766 * o;
  return {
    chroma: Math.hypot(s, u),
    hue: (180 * Math.atan2(u, s) / Math.PI + 360) % 360,
    lightness: .2104542553 * r + .793617785 * l - .0040720468 * o
  };
}
function p({
  chroma: e,
  hue: t,
  lightness: n
}) {
  let i = t * Math.PI / 180,
    a = e * Math.cos(i),
    r = e * Math.sin(i),
    l = (n + .3963377774 * a + .2158037573 * r) ** 3,
    o = (n - .1055613458 * a - .0638541728 * r) ** 3,
    s = (n - .0894841775 * a - 1.291485548 * r) ** 3,
    u = e => e <= .0031308 ? 12.92 * e : 1.055 * e ** (1 / 2.4) - .055;
  return [u(4.0767416621 * l - 3.3077115913 * o + .2309699292 * s), u(-1.2684380046 * l + 2.6097574011 * o - .3413193965 * s), u(-.0041960863 * l - .7034186147 * o + 1.707614701 * s)];
}
function h(e) {
  let t = {
    ...e
  };
  for (; !p(t).every(e => e >= -1e-4 && e <= 1.0001) && t.chroma > .005;) t.chroma *= .96;
  return `#${p(t).map(e => Math.round(255 * f(e, 0, 1)).toString(16).padStart(2, "0")).join("")}`;
}
function g(e, t) {
  return Math.min(Math.abs(e - t), 360 - Math.abs(e - t));
}
function f(e, t, n) {
  return Math.max(t, Math.min(n, e));
}

const palettes = { dark: ["#f08fc0", "#6aa3ff", "#74d58b", "#f59a55", "#f5d45f", "#59cbc2", "#aa91ef", "#63c7e5"], light: ["#e879b0", "#4f8df7", "#62c87a", "#f08a42", "#f2c94c", "#43b8b0", "#9a7be8", "#4fbad9"] };
export function nativeVisualizationSeries(accent, variant) {
  const anchor = c(accent), multiplier = .96 + .12 * f((anchor.chroma - .06) / .16, 0, 1);
  const colors = palettes[variant].map(c).map(color => ({ ...color, chroma: color.chroma * multiplier }));
  const candidates = [...colors.filter(color => g(color.hue, anchor.hue) >= 30), ...colors.filter(color => g(color.hue, anchor.hue) < 30)];
  const selected = [];
  while (selected.length < 5 && candidates.length > 0) {
    let index = 0, distance = -1;
    candidates.forEach((color, candidateIndex) => { const current = Math.min(g(color.hue, anchor.hue), ...selected.map(prior => g(color.hue, prior.hue))); if (current > distance) { distance = current; index = candidateIndex; } });
    const [color] = candidates.splice(index, 1); if (color != null) selected.push(color);
  }
  return selected.map(h);
}
