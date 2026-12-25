// Port of FmcO.W and its sRGB conversion in webview/assets/async/509236.9d5822ab29.js.
// See overlays/NOTICE.source-connection-editor for the source build and adaptation.
function channel(value: number) {
  const srgb = value <= .0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - .055;
  return Math.round(255 * Math.min(1, Math.max(0, srgb))).toString(16).padStart(2, "0");
}

function hostColor(chroma: number, hue: number) {
  const radians = hue * Math.PI / 180;
  const a = chroma * Math.cos(radians);
  const b = chroma * Math.sin(radians);
  const l = (.74 + .3963377774 * a + .2158037573 * b) ** 3;
  const m = (.74 - .1055613458 * a - .0638541728 * b) ** 3;
  const s = (.74 - .0894841775 * a - 1.291485548 * b) ** 3;
  return "#" + [
    4.0767416621 * l - 3.3077115913 * m + .2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - .3413193965 * s,
    -.0041960863 * l - .7034186147 * m + 1.707614701 * s,
  ].map(channel).join("");
}

export function remoteHostColors(ids: readonly string[]): Record<string, string> {
  const hosts = [...new Set(ids)].sort((a, b) => a.localeCompare(b));
  // FmcO excludes 330°–45° and 95°–165°, leaving 50° + 165° of usable hue.
  return Object.fromEntries(hosts.map((id, index) => {
    const offset = (index + .5) * 215 / hosts.length;
    const hue = offset <= 50 ? 45 + offset : 165 + (offset - 50);
    const chroma = hosts.length <= 1 ? .135 : .09 + .09 / (hosts.length - 1) * index;
    return [id, hostColor(chroma, hue)];
  }));
}
