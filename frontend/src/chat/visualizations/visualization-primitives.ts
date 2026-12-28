import { decodeHTMLStrict } from "entities/decode";
import { createVisualizationParser } from "./visualization-reference";

/** Native DBCl.cxl / ZIaK.cx path syntax, independent of the display host. */
export function isAbsoluteVisualizationPath(value: string): boolean {
  return value.startsWith("/") && !value.startsWith("//")
    || /^[A-Za-z]:[\\/]/.test(value)
    || /^\\\\[^\\]+\\[^\\]+/.test(value)
    || /^\/\/[^/]+\/[^/]+/.test(value);
}

/** Native oFaO.hl uses strict HTML decoding and keeps literal backslashes. */
export const decodeVisualizationHtmlEntities = decodeHTMLStrict;

export const visualizationParser = createVisualizationParser({
  isAbsolutePath: isAbsoluteVisualizationPath,
  decodeHtmlEntities: decodeVisualizationHtmlEntities,
});
