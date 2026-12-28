import { Marked, type Token, type TokensList, type TokenizerExtension, type TokenizerThis } from "marked";
import { z } from "zod/v4";

export const INLINE_VISUALIZATION = "codex-inline-vis";
export const LIVE_VISUALIZATION = "codex-live-vis";
const markerPrefix = "visualize";
const markerExpression = /visualize([^]+)/g;
const directivePrefixes = ["::" + INLINE_VISUALIZATION, "::" + LIVE_VISUALIZATION];
const completeLastDirective = /^::codex-(?:inline-vis|live-vis)\{(?:file|path)="[^"]+"(?:\s+(?:title="[^"]*"|mode="wide"|expandable="(?:true|false)"))*\}\s*$/;
const markerSchema = z.object({
  path: z.string().nullable(),
  title: z.string().optional(),
  type: z.enum(["inline", "live"]).optional(),
  mode: z.literal("wide").optional(),
  wide: z.boolean().optional(),
});

export interface VisualizationParserDependencies {
  /** The absolute-path predicate from the native path contract. */
  isAbsolutePath(path: string): boolean;
  /** HTML entity decoding only; it must preserve literal backslashes. */
  decodeHtmlEntities(value: string): string;
}

export interface VisualizationDirectiveToken {
  type: "codexDirective";
  raw: string;
  name: string;
  attributes: Record<string, string | true>;
  block: boolean;
  text: string;
  tokens: Token[];
}

type Level = "container" | "block" | "inline";
type AttributeState = "main" | "value";
type AttributeValue = string | number | boolean | object | null;
type AttributeKind = "space" | "shorthand" | "name" | "separator" | "boolean" | "number" | "string";
interface AttributeRule {
  kind: AttributeKind;
  expression: RegExp;
  next?: AttributeState;
}
interface ParsedDirective extends Record<string, unknown> {
  type: string;
  raw: string;
  meta: { level: Level; marker: string; name?: string };
  attrs?: Record<string, AttributeValue>;
  text: string;
  tokens: Token[];
}

const escapedDoubleQuote = "__codex_directive_escaped_double_quote__";
const escapedSingleQuote = "__codex_directive_escaped_single_quote__";
const nestedDoubleQuote = "__codex_directive_nested_double_quote__";
const nestedSingleQuote = "__codex_directive_nested_single_quote__";
const nestedColon = "__codex_directive_nested_colon__";
const quotedBackslash = "__codex_directive_quoted_backslash__";
const quotedClosingBracket = "__codex_directive_quoted_closing_bracket__";
const quotedClosingBrace = "__codex_directive_quoted_closing_brace__";
const quotedAmpersand = "__codex_directive_ampersand__";
const protectedPrefix = "__codex_directive_";

const whitespace = /^[ \t\v\f\ufeff]+/;
const shorthand = /^[.#](?:(?!-?\d)(?:[a-zA-Z0-9\xA0-\uFFFF_-])+)/;
const attributeName = /^(?:(?![\s\x00\x22\x27\x3E\x2F\x3D\x00-\x1F\x7F-\x9F])[^\s\x00-\x1F\x7F-\x9F\x22\x27\x3E\x2F\x3D])+/;
const booleanLiteral = /^(?:true|false)/;
const numericLiteral = /^-?(?:(?:0[xX][\da-fA-F](?:_?[\da-fA-F])*|0[oO][0-7](?:_?[0-7])*|0[bB][01](?:_?[01])*)n?|-?0n|-?[1-9](?:_?\d)*n|(?:(?:0(?!\d)|0\d*[89]\d*|[1-9](?:_?\d)*)(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?|-?0[0-7]+)/;
const singleQuoted = /^'(?!.*&[0-9a-zA-Z]+;)[^'\\]*(?:\\.|\\n[^"\\]*|&[^0-9a-zA-Z;]*)*'/;
const doubleQuoted = /^"(?!.*&[0-9a-zA-Z]+;)[^"\\]*(?:\\.|\\n[^"\\]*|&[^0-9a-zA-Z;]*)*"/;
const unquoted = /^[^"\s'\x60=<>\x00]+/;
const attributeRules: Record<AttributeState, AttributeRule[]> = {
  main: [
    { kind: "space", expression: whitespace },
    { kind: "shorthand", expression: shorthand },
    { kind: "name", expression: attributeName },
    { kind: "separator", expression: /^=/, next: "value" },
  ],
  value: [
    { kind: "space", expression: whitespace, next: "main" },
    { kind: "shorthand", expression: shorthand, next: "main" },
    { kind: "boolean", expression: booleanLiteral, next: "main" },
    { kind: "number", expression: numericLiteral, next: "main" },
    { kind: "string", expression: singleQuoted, next: "main" },
    { kind: "string", expression: doubleQuoted, next: "main" },
    { kind: "string", expression: unquoted, next: "main" },
    { kind: "name", expression: attributeName, next: "main" },
    { kind: "separator", expression: /^=/ },
  ],
};

const jsonRules = [
  { kind: "space", expression: /^[\t\v\f\ufeff\p{Zs}]+/u },
  { kind: "space", expression: /^(?:\r?\n|[\r\u2028\u2029])/u },
  { kind: "key", expression: /^\[?(?:\x23)?(?=[$_\p{ID_Start}\\])(?:[$_\u200C\u200D\p{ID_Continue}]|\\u[\da-fA-F]{4}|\\u\{[\da-fA-F]+\})+\]?(?=:)/u },
  { kind: "punctuator", expression: /^(?:--|\+\+|=>|\.{3}|\??\.(?!\d)|(?:&&|\|\||\?\?|[+\-%&|^]|\*{1,2}|<{1,2}|>{1,3}|!=?|={1,2}|\/(?![/*]))=?|[?~,:;[\](){}])/u },
  { kind: "boolean", expression: /^(?:true|false)/u },
  { kind: "number", expression: /^(?:(?:0[xX][\da-fA-F](?:_?[\da-fA-F])*|0[oO][0-7](?:_?[0-7])*|0[bB][01](?:_?[01])*)n?|0n|[1-9](?:_?\d)*n|(?:(?:0(?!\d)|0\d*[89]\d*|[1-9](?:_?\d)*)(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?|0[0-7]+)/u },
  { kind: "string", expression: /^(?:'(?:(?!')[^\\\n\r]|\\(?:\r\n|[^]))*'|"(?:(?!")[^\\\n\r]|\\(?:\r\n|[^]))*")/u },
  { kind: "identifier", expression: /^(?:\x23)?(?=[$_\p{ID_Start}\\])(?:[$_\u200C\u200D\p{ID_Continue}]|\\u[\da-fA-F]{4}|\\u\{[\da-fA-F]+\})+/u },
];

function relaxedJson(source: string): object | null {
  const input = source.trim().replace(/[,]+$/, "");
  if (input === "") return {};
  if (!(input.startsWith("{") && input.endsWith("}") || input.startsWith("[") && input.endsWith("]"))) {
    throw new TypeError("Unexpected input format");
  }
  let json = "";
  let offset = 0;
  while (offset < input.length) {
    const remaining = input.slice(offset);
    const rule = jsonRules.find(candidate => candidate.expression.test(remaining));
    if (!rule) throw new SyntaxError("Invalid directive JSON token");
    const value = rule.expression.exec(remaining)![0];
    offset += value.length;
    if (rule.kind === "space") continue;
    if (rule.kind === "string") json += '"' + value.slice(1, -1) + '"';
    else if (rule.kind === "identifier") json += '"' + value + '"';
    else if (rule.kind === "key") json += '"' + (value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value) + '"';
    else json += value;
  }
  return JSON.parse(json.replace(/,([}\]])/g, "$1"));
}

function attributeString(source: string): AttributeValue {
  const value = /^(['"]).*?\1$/.test(source) ? source.slice(1, -1) : source;
  return value.startsWith("[") && value.endsWith("]") || value.startsWith("{") && value.endsWith("}")
    ? relaxedJson(value) : value;
}

function parseAttributes(source: string): Record<string, AttributeValue> {
  const attributes: Record<string, AttributeValue> = {};
  // Native raw attrs reserve these non-enumerable, non-writable metadata names.
  Object.defineProperties(attributes, {
    toString: { value: undefined, writable: false, enumerable: false, configurable: false },
    getTokens: { value: undefined, writable: false, enumerable: false, configurable: false },
  });
  const classes: AttributeValue[] = [];
  let state: AttributeState = "main";
  let name: string | null = null;
  let offset = 0;
  while (offset < source.length) {
    const remaining = source.slice(offset);
    const rule: AttributeRule | undefined = attributeRules[state].find(candidate => candidate.expression.test(remaining));
    if (!rule) throw new SyntaxError("Invalid directive attribute token");
    const raw = rule.expression.exec(remaining)![0];
    offset += raw.length;
    state = rule.next ?? state;
    if (rule.kind === "name") attributes[name = raw] = raw;
    else if (rule.kind === "shorthand") {
      if (raw[0] === ".") classes.push(raw.slice(1));
      else if (raw[0] === "#") attributes.id = raw.slice(1);
    } else if (rule.kind === "boolean" || rule.kind === "number" || rule.kind === "string") {
      const value = rule.kind === "boolean" ? raw === "true"
        : rule.kind === "number" ? Number.isNaN(Number(raw)) ? Number(raw.replace(/_|n$/g, "")) : Number(raw)
        : attributeString(raw);
      if (name) {
        if (name === "class") classes.push(value);
        attributes[name] = value;
        name = null;
      }
    }
  }
  if (classes.length) attributes.class = classes.join(" ");
  return attributes;
}

function isAsciiLetter(code: number): boolean {
  return code >= 65 && code <= 90 || code >= 97 && code <= 122;
}

function attributeHeader(source: string, start: number): { name: string; attributesStart: number } | null {
  if (source[start] !== ":") return null;
  let offset = start;
  while (source[offset] === ":" && offset - start < 3) offset += 1;
  if (!isAsciiLetter(source.charCodeAt(offset))) return null;
  const nameStart = offset;
  offset += 1;
  while (isAsciiLetter(source.charCodeAt(offset)) || source.charCodeAt(offset) >= 48 && source.charCodeAt(offset) <= 57 || source[offset] === "-" || source[offset] === "_") offset += 1;
  const name = source.slice(nameStart, offset);
  if (source[offset] === "[") {
    offset += 1;
    while (offset < source.length && source[offset] !== "\n" && source[offset] !== "]") offset += 1;
    if (source[offset] !== "]") return null;
    offset += 1;
  }
  return source[offset] === "{" ? { name, attributesStart: offset } : null;
}

function attributesEnd(source: string, start: number, replace?: (start: number, end: number, value: string) => void): number | null {
  let quote: string | null = null;
  const quotes: string[] = [];
  let offset = start + 1;
  while (offset < source.length) {
    const character = source[offset];
    if (character === "\n") break;
    if (character === "&") { replace?.(offset, offset + 1, quotedAmpersand); offset += 1; continue; }
    if (quote == null) {
      const enclosing = quotes.at(-1);
      if (enclosing != null && character === "\\" && source[offset + 1] === enclosing) {
        quotes.pop(); quote = enclosing; continue;
      }
      if (character === '"' || character === "'") {
        quote = character;
        if (quotes.length) replace?.(offset, offset + 1, quote === '"' ? nestedDoubleQuote : nestedSingleQuote);
      } else if (character === "}") {
        const enclosing = quotes.pop();
        if (enclosing == null) return offset + 1;
        quote = enclosing; replace?.(offset, offset + 1, quotedClosingBrace);
      } else if (character === "]" && quotes.length) replace?.(offset, offset + 1, quotedClosingBracket);
      offset += 1; continue;
    }
    if (character === ":" && attributeHeader(source, offset) != null) {
      quotes.push(quote); quote = null; replace?.(offset, offset + 1, nestedColon); offset += 1; continue;
    }
    if (character === "\\" && source[offset + 1] === quote) {
      let protectedQuote = quote === '"' ? escapedDoubleQuote : escapedSingleQuote;
      if (quotes.length) protectedQuote = quotedBackslash + (quote === '"' ? nestedDoubleQuote : nestedSingleQuote);
      replace?.(offset, offset + 2, protectedQuote); offset += 2; continue;
    }
    if (character === "\\") { replace?.(offset, offset + 1, quotedBackslash); offset += 1; continue; }
    if (character === "]") { replace?.(offset, offset + 1, quotedClosingBracket); offset += 1; continue; }
    if (character === "}") { replace?.(offset, offset + 1, quotedClosingBrace); offset += 1; continue; }
    if (character === quote) {
      if (quotes.length) replace?.(offset, offset + 1, quote === '"' ? nestedDoubleQuote : nestedSingleQuote);
      quote = null;
    }
    offset += 1;
  }
  return null;
}

function restoreProtected(source: string, attribute = false): string {
  if (!source.includes(protectedPrefix)) return source;
  return source.replaceAll(nestedColon, ":").replaceAll(nestedDoubleQuote, '"').replaceAll(nestedSingleQuote, "'")
    .replaceAll(escapedDoubleQuote, attribute ? '"' : '\\"').replaceAll(escapedSingleQuote, attribute ? "'" : "\\'")
    .replaceAll(quotedBackslash, "\\").replaceAll(quotedClosingBracket, "]").replaceAll(quotedClosingBrace, "}").replaceAll(quotedAmpersand, "&");
}

function hasDirective(source: string): boolean {
  let start = source.indexOf(":");
  while (start !== -1) {
    let offset = start + 1;
    while (source[offset] === ":" && offset - start < 3) offset += 1;
    if (isAsciiLetter(source.charCodeAt(offset))) return true;
    start = source.indexOf(":", start + 1);
  }
  return false;
}

function protectDirectives(source: string): string {
  let protectedSource = source;
  if (source.includes("{") && hasDirective(source)) {
    let output: string | null = null;
    let copied = 0;
    let start = source.indexOf(":");
    while (start !== -1) {
      const header = attributeHeader(source, start);
      if (!header) { start = source.indexOf(":", start + 1); continue; }
      let copiedAttribute = header.attributesStart;
      let attribute = "";
      const end = attributesEnd(source, header.attributesStart, (from, to, replacement) => {
        attribute += source.slice(copiedAttribute, from) + replacement; copiedAttribute = to;
      });
      if (end == null) { start = source.indexOf(":", header.attributesStart + 1); continue; }
      output ??= "";
      output += source.slice(copied, header.attributesStart) + attribute + source.slice(copiedAttribute, end);
      copied = end; start = source.indexOf(":", end);
    }
    if (output != null) protectedSource = output + source.slice(copied);
  }
  if (!protectedSource.includes(":::")) return protectedSource;
  let container = false;
  let fence: string | null = null;
  let fenceLength = 0;
  let output: string | null = null;
  let copied = 0;
  let lineStart = 0;
  while (lineStart <= protectedSource.length) {
    const newline = protectedSource.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? protectedSource.length : newline;
    const contentEnd = lineEnd > lineStart && protectedSource.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    let contentStart = lineStart;
    while (contentStart < contentEnd && (protectedSource[contentStart] === " " || protectedSource[contentStart] === "\t")) contentStart += 1;
    const line = protectedSource.slice(contentStart, contentEnd);
    const marker = /^(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence != null) {
      if (marker?.startsWith(fence) && marker.length >= fenceLength && line.slice(marker.length).trim().length === 0) { fence = null; fenceLength = 0; }
    } else if (marker == null || marker[0] === "`" && line.slice(marker.length).includes("`")) {
      if (container && line.startsWith(":::") && /^[ \t]*$/.test(line.slice(3))) {
        container = false;
        const closing = contentEnd < lineEnd ? ":::\r" : ":::";
        if (protectedSource.slice(lineStart, lineEnd) !== closing) {
          output ??= ""; output += protectedSource.slice(copied, lineStart) + closing; copied = lineEnd;
        }
      } else if (!container && line.startsWith(":::") && isAsciiLetter(line.charCodeAt(3))) container = true;
    } else { fence = marker[0]; fenceLength = marker.length; }
    if (newline === -1) break;
    lineStart = newline + 1;
  }
  return output == null ? protectedSource : output + protectedSource.slice(copied);
}

function blockStart(source: string, marker: string): number | undefined {
  let start = source.indexOf(marker);
  while (start !== -1) {
    if (isAsciiLetter(source.charCodeAt(start + marker.length))) {
      let previous = start - 1;
      while (previous >= 0 && (source[previous] === " " || source[previous] === "\t")) previous -= 1;
      if (previous < 0) {
        const name = attributeHeader(source, start)?.name;
        if (name !== "artifact-template" && name !== "codex-file-citation") return start;
      } else if (source[previous] === "\n" || source[previous] === "\r") return start;
    }
    start = source.indexOf(marker, start + 1);
  }
}

function directiveContent(this: TokenizerThis, content: string, level: Level, marker: string, raw: string, type: string): ParsedDirective {
  let name: string | undefined;
  let attrs: Record<string, AttributeValue> | undefined;
  let text = "";
  let tokens: Token[] = [];
  let offset = 0;
  while (offset < content.length) {
    const input = content.slice(offset);
    const spaces = /^[\t\v\f\ufeff ]+/.exec(input)?.[0];
    const nextName = /^[a-zA-Z][\w-]*/.exec(input)?.[0];
    const attributes = /^\{.*\}/.exec(input)?.[0];
    const label = /^\[.*\]/.exec(input)?.[0];
    if (spaces) offset += spaces.length;
    else if (nextName) { name = nextName; offset += nextName.length; }
    else if (attributes) { attrs = parseAttributes(attributes.slice(1, -1)); offset += attributes.length; }
    else {
      const body = label ?? input;
      text = label ? body.slice(1, -1) : body;
      tokens = level === "container" ? this.lexer.blockTokens(text) : this.lexer.inlineTokens(text);
      offset += body.length;
    }
  }
  return { type, raw, meta: { level, marker, name }, attrs, text, tokens };
}

function directiveExtension(level: Level, marker: string): TokenizerExtension {
  const name = "codexDirective" + level[0].toUpperCase() + level.slice(1);
  const expression = level === "container" ? /^:::([\s\S]*?)\n:::/
    : level === "block" ? /^::((?:[a-zA-Z][\w-]*|[\{\[].*?[\}\]])+)/
    : /^:((?:[a-zA-Z][\w-]*|[\{].*?[\}]+|[\[].*?[\]])+)/;
  return {
    name,
    level: level === "inline" ? "inline" : "block",
    start: source => level === "inline" ? source.match(/:/)?.index : blockStart(source, marker),
    tokenizer(this: TokenizerThis, source: string) {
      if (!source.startsWith(":")) return;
      // Native yXbE catches invalid attribute/JSON syntax at this boundary.
      try {
        const header = source.startsWith(":::") ? null : attributeHeader(source, 0);
        const end = header == null ? null : attributesEnd(source, header.attributesStart);
        const input = end != null && isAsciiLetter(source.charCodeAt(end)) ? source.slice(0, end) : source;
        const match = expression.exec(input);
        if (match) return directiveContent.call(this, match[1] ?? "", level, marker, match[0], name);
      } catch {
        return;
      }
    },
  };
}

function parseMarker(marker: string): z.infer<typeof markerSchema> | null {
  const match = marker.matchAll(markerExpression).next().value;
  if (match?.index !== 0 || match[0].length !== marker.length) return null;
  const payload = match[1];
  let value: unknown = { path: payload };
  if (payload.startsWith("{")) {
    try { value = JSON.parse(payload); } catch { return null; }
  }
  const result = markerSchema.safeParse(value);
  return result.success ? result.data : null;
}

export function hideIncompleteVisualizationTail(content: string, isStreaming: boolean): string {
  const lineStart = content.lastIndexOf("\n") + 1;
  const tail = content.slice(lineStart).trimStart();
  const hide = tail.length > 0 && (directivePrefixes.some(prefix => isStreaming && prefix.startsWith(tail)
    || tail.startsWith(prefix) && !completeLastDirective.test(tail))
    || isStreaming && markerPrefix.startsWith(tail) || tail.startsWith(markerPrefix) && !tail.endsWith(""));
  return hide ? content.slice(0, lineStart) : content;
}

export function createVisualizationParser({ isAbsolutePath, decodeHtmlEntities }: VisualizationParserDependencies) {
  const marked = new Marked({
    gfm: true,
    breaks: true,
    tokenizer: { del: source => source.startsWith("~~") ? false : undefined },
    extensions: [directiveExtension("container", ":::"), directiveExtension("block", "::"), directiveExtension("inline", ":")],
  });

  function lex(content: string): TokensList {
    const containsDirective = hasDirective(content);
    const tokens = marked.lexer(protectDirectives(content));
    if (!containsDirective) return tokens;
    marked.walkTokens(tokens, token => {
      if ("meta" in token && token.meta != null && typeof token.meta === "object" && "level" in token.meta && "marker" in token.meta) {
        const parsed = token as unknown as ParsedDirective;
        const attributes: Record<string, string | true> = {};
        const rawAttributes = parsed.attrs ?? {};
        for (const name in rawAttributes) {
          const value = rawAttributes[name];
          if (value === name) attributes[name] = true;
          else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
            attributes[name] = decodeHtmlEntities(restoreProtected(String(value), true));
          }
        }
        Object.assign(token, { type: "codexDirective", raw: restoreProtected(parsed.raw), name: parsed.meta.name ?? "",
          attributes, block: parsed.meta.level !== "inline", text: parsed.text, tokens: parsed.tokens });
      } else if ((token.type === "code" || token.type === "codespan") && typeof token.text === "string") {
        token.raw = restoreProtected(token.raw); token.text = restoreProtected(token.text);
      }
    });
    return tokens;
  }

  function normalizeMarkers(content: string): string {
    if (!content.includes(markerPrefix)) return content;
    return lex(content).map(token => token.type === "code" ? token.raw : token.raw.replace(markerExpression, (marker: string, payload: string) => {
      const value = parseMarker(marker);
      if (value == null) return marker;
      const path = value.path;
      if (path == null) return value.type === "live" ? "::" + LIVE_VISUALIZATION + "{}" : marker;
      const basename = path.replaceAll("\\", "/").replace(/\/+$/, "").split("/").at(-1)!;
      const absolute = isAbsolutePath(path);
      if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path) || /["\n\r]/.test(path)
        || !/^[a-z0-9]+(?:-[a-z0-9]+)*\.html$/.test(basename) || !absolute && (payload.startsWith("{") || path !== basename)) return marker;
      const title = value.title == null || /["\n\r]/.test(value.title) ? "" : ' title="' + value.title + '"';
      const live = value.type === "live";
      const mode = live || value.mode !== "wide" ? "" : ' mode="wide"';
      return "::" + (live ? LIVE_VISUALIZATION : INLINE_VISUALIZATION) + "{" + (absolute ? "path" : "file") + '="' + path + '"' + title + mode + "}";
    })).join("");
  }

  function preprocess(content: string, { enabled, isStreaming }: { enabled: boolean; isStreaming: boolean }): string {
    return enabled ? hideIncompleteVisualizationTail(normalizeMarkers(content), isStreaming) : content;
  }

  return { lex, normalizeMarkers, preprocess };
}
