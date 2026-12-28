import { parser as javascriptParser } from "@lezer/javascript";
import styles from "./native/visualization-styles.css?raw";
import innerKit from "./native/visualization-inner-kit.html?raw";
import calendarRuntime from "./native/visualization-calendar.js?raw";
import downloadRuntime from "./native/visualization-download.js?raw";
import { nativeTemplate_w, nativeTemplate_h, nativeTemplate_y, nativeTemplate_b, nativeTemplate_v,
  nativeTemplate_m, nativeTemplate_f, nativeTemplate_x, nativeTemplate_p, nativeTemplate_g }
  from "./native/visualization-native-templates";

export type VisualizationTheme = "light" | "dark";
export type VisualizationStyleVariables = Record<string, string>;

const script = (code: string) => `<script>${code.replaceAll("</script", "<\\/script")}</script>`;
const escapedJson = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");

/** Native vaO0.d scans executable module references, not arbitrary URL text. */
function usesWidgetModule(fragment: string, name: "calendar" | "element"): boolean {
  const prefix = "https://persistent.oaistatic.com/plugins/visualize/";
  const matches = (url: string) => url.startsWith(prefix)
    && new RegExp(`^widgets/[\\w-][\\w.+-]*/(?:${name}|element)\\.js(?:[?#].*)?$`).test(url.slice(prefix.length));
  const template = document.createElement("template");
  template.innerHTML = fragment;
  return [...template.content.querySelectorAll("script")].some(element => {
    const type = (element.getAttribute("type") ?? "").trim().toLowerCase();
    if (type !== "module" && element.hasAttribute("nomodule")
      || type !== "module" && type !== "" && !/^(?:text|application)\/(?:java|ecma)script$/.test(type)) return false;
    const src = element.getAttribute("src");
    if (src !== null) return type === "module" && matches(src.trim());
    const source = element.textContent ?? "";
    if (!source.includes(prefix)) return false;
    let found = false;
    javascriptParser.parse(source).iterate({ enter(node) {
      if (node.name !== "String" && node.name !== "TemplateString") return;
      const parent = node.node.parent?.name;
      if ((parent === "DynamicImport" ? node.node.getChild("Interpolation") === null
        : node.name === "String" && type === "module" && (parent === "ImportDeclaration" || parent === "ExportDeclaration"))
        && matches(source.slice(node.from + 1, node.to - 1))) found = true;
    } });
    return found;
  });
}

/** QZdn standalone branch using the browser's actual DOM parser. */
function synchronizeStandalone(fragment: string, initialGlobals: unknown): string {
  if (!fragment.includes("data-srcdoc") || !fragment.includes("codex-visualization-widget-state")) return fragment;
  const template = document.createElement("template");
  template.innerHTML = fragment;
  const frame = template.content.querySelector<HTMLIFrameElement>("iframe#codex-visualization[data-srcdoc]");
  if (frame?.getAttribute("sandbox") !== "allow-scripts" || frame.hasAttribute("src") || frame.hasAttribute("srcdoc")) return fragment;
  const inner = new DOMParser().parseFromString(frame.getAttribute("data-srcdoc")!, "text/html");
  const style = inner.querySelector("style");
  if (!inner.querySelector('script#codex-visualization-widget-state[type="application/json"]')
    || style === null || !style.textContent?.includes("--background") || !style.textContent.includes("--foreground")
    || inner.getElementById("codex-visualization-standalone-theme")) return fragment;
  const themeScript = inner.createElement("script");
  themeScript.id = "codex-visualization-standalone-theme";
  themeScript.textContent = nativeTemplate_p.replace("__CODEX_STANDALONE_INITIAL_THEME__", () => escapedJson(initialGlobals));
  style.after(themeScript);
  frame.setAttribute("data-srcdoc", "<!doctype html>" + inner.documentElement.outerHTML);
  const forwarding = document.createElement("script");
  forwarding.textContent = nativeTemplate_g.replace("__CODEX_STANDALONE_INITIAL_THEME__", () => escapedJson(initialGlobals));
  frame.after(forwarding);
  return template.innerHTML;
}

export function buildVisualizationDocument(fragment: string, options: {
  theme: VisualizationTheme;
  styleVariables: VisualizationStyleVariables;
  statePersistence: "host" | "none";
  downloadCapability?: string;
  lockDocumentOverflow?: boolean;
  /** The actual 3067284829 result and registered annotation controller are both required. */
  annotations?: { featureEnabled: boolean; runtime: string };
}): string {
  const initialGlobals = { statePersistence: options.statePersistence,
    stateModelContext: options.statePersistence === "none" ? "none" : "untrusted",
    visualizationTheme: options.theme, visualizationStyleVariables: options.styleVariables };
  const theme = { visualizationTheme: options.theme, visualizationStyleVariables: options.styleVariables };
  const content = synchronizeStandalone(fragment, theme);
  const download = options.downloadCapability === undefined ? "" : script(downloadRuntime.replace(
    JSON.stringify("__CODEX_INLINE_VISUALIZATION_DOWNLOAD_CAPABILITY__"), escapedJson(options.downloadCapability),
  ));
  const calendar = /\bviz-calendar(?![-\w])/i.test(fragment) && !usesWidgetModule(fragment, "calendar")
    ? script(calendarRuntime) : "";
  const annotation = options.annotations?.featureEnabled === true ? script(options.annotations.runtime) : "";
  const typography = options.styleVariables["--font-line-height-base"] === undefined ? "" : `<style>
html > body { line-height: var(--font-line-height-base); }
table, .table { font: inherit; }
small, .text-small { font-size: inherit; line-height: inherit; }
.table thead :is(th, td) { line-height: inherit; }
</style>`;
  return `<style>${styles}</style>\n` + innerKit.replace("<!--__INLINE_VISUALIZATION_FRAGMENT__-->", () =>
    script(`globalThis.__codexVisualizationInitialGlobals=${escapedJson(initialGlobals)};`)
    + nativeTemplate_w.replace("__CODEX_VISUALIZATION_SYNC_HOST_STYLES__", "true")
    + typography + nativeTemplate_h + nativeTemplate_b + nativeTemplate_v + nativeTemplate_m
    + nativeTemplate_f + nativeTemplate_x + download + annotation + calendar + content
    + nativeTemplate_y.replace("__CODEX_STREAM_CONTENT_READINESS__", "false")
    + '<style id="codex-visualization-document-scrollbar">html,body{scrollbar-width:none!important}html::-webkit-scrollbar,body::-webkit-scrollbar{display:none!important}</style>'
    + (options.lockDocumentOverflow ? '<style id="codex-visualization-document-overflow">html,body{overflow-y:hidden!important}</style>' : ""),
  );
}
