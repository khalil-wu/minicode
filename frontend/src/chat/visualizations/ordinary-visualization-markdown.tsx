import { createContext, useContext, type ComponentType, type ReactNode } from "react";
import { diffChars } from "diff";
import type { Token, Tokens } from "marked";
import type { Root, RootContent, PhrasingContent, Paragraph } from "mdast";
import { visualizationParser } from "./visualization-primitives";
import { INLINE_VISUALIZATION, LIVE_VISUALIZATION, type VisualizationDirectiveToken } from "./visualization-reference";

export interface OrdinaryVisualizationOwner {
  displayThreadId?: string;
  turnId?: string;
  sourceThreadId?: string;
}

export interface OrdinaryVisualizationReference {
  attributes: VisualizationDirectiveToken["attributes"];
  sourceOffset: number;
  block: boolean;
  live: boolean;
}

export interface OrdinaryVisualizationRenderProps extends OrdinaryVisualizationOwner {
  reference: OrdinaryVisualizationReference;
  isStreaming: boolean;
  allowInteractions: boolean;
}

export type OrdinaryVisualizationRenderer = ComponentType<OrdinaryVisualizationRenderProps>;

type ReferenceRange = OrdinaryVisualizationReference & { start: number; end: number; id: string };
export interface PreparedVisualizationMarkdown {
  content: string;
  references: ReadonlyMap<string, ReferenceRange>;
}

/** Map native lexical text back to its input, including stripped list prefixes. */
export function sourceOffsets(source: string, target: string): number[] {
  const offsets = new Array<number>(target.length + 1);
  if (source === target) {
    for (let index = 0; index <= target.length; index += 1) {
      offsets[index] = index;
    }
    return offsets;
  }
  let sourceOffset = 0;
  let targetOffset = 0;
  let removedStart: number | undefined;
  for (const change of diffChars(source, target)) {
    if (change.removed) {
      removedStart ??= sourceOffset;
      sourceOffset += change.value.length;
    } else if (change.added) {
      offsets.fill(removedStart ?? sourceOffset, targetOffset, targetOffset + change.value.length);
      targetOffset += change.value.length;
      offsets[targetOffset] = sourceOffset;
      removedStart = undefined;
    } else {
      for (let index = 0; index <= change.value.length; index += 1) {
        offsets[targetOffset + index] = sourceOffset + index;
      }
      sourceOffset += change.value.length;
      targetOffset += change.value.length;
      removedStart = undefined;
    }
  }
  offsets[target.length] = source.length;
  return offsets;
}

type ScopedToken = Token | Tokens.ListItem;
function childTokens(token: ScopedToken): ScopedToken[] {
  if (token.type === "list") return token.items;
  if (token.type === "table") {
    return [...token.header, ...token.rows.flat()].flatMap(cell => cell.tokens);
  }
  return "tokens" in token && token.tokens ? token.tokens : [];
}

function referenceRanges(content: string, original: string, partStart: number): ReferenceRange[] {
  const originalOffsets = sourceOffsets(original, content);
  const ranges: ReferenceRange[] = [];
  const visit = (tokens: ScopedToken[], parentSource: string, parentOffsets: number[]): void => {
    const source = tokens.map(token => token.raw).join("");
    const offsets = sourceOffsets(parentSource, source).map(offset => parentOffsets[offset]);
    let offset = 0;
    for (const token of tokens) {
      const end = offset + token.raw.length;
      if (token.type === "codexDirective" && "name" in token
        && (token.name === INLINE_VISUALIZATION || token.name === LIVE_VISUALIZATION)) {
        const directive = token as unknown as VisualizationDirectiveToken;
        const start = offsets[offset];
        const sourceOffset = partStart + originalOffsets[start];
        ranges.push({ attributes: directive.attributes, block: directive.block,
          live: directive.name === LIVE_VISUALIZATION, sourceOffset,
          start, end: offsets[end], id: String(sourceOffset) });
      } else if (token.type !== "code" && token.type !== "codespan") {
        const children = childTokens(token);
        if (children.length) visit(children, token.raw, offsets.slice(offset, end + 1));
      }
      offset = end;
    }
  };
  visit(visualizationParser.lex(content), content, Array.from({ length: content.length + 1 }, (_, index) => index));
  return ranges.sort((left, right) => left.start - right.start);
}

/** Only visualization tokens are projected; the existing Markdown engine stays in charge. */
export function prepareOrdinaryVisualizationMarkdown(content: string, {
  enabled, isStreaming, partStart, original = content,
}: { enabled: boolean; isStreaming: boolean; partStart: number; original?: string }): PreparedVisualizationMarkdown {
  if (!enabled) return { content, references: new Map() };
  const prepared = visualizationParser.preprocess(content, { enabled, isStreaming });
  if (!prepared.includes(INLINE_VISUALIZATION) && !prepared.includes(LIVE_VISUALIZATION)) {
    return { content: prepared, references: new Map() };
  }
  const ranges = referenceRanges(prepared, original, partStart);
  const references = new Map<string, ReferenceRange>();
  let output = "";
  let offset = 0;
  for (const [index, reference] of ranges.entries()) {
    const url = `v:${index.toString(36)}`;
    references.set(url, reference);
    const placeholder = `![](${url})`;
    const raw = prepared.slice(reference.start, reference.end);
    output += prepared.slice(offset, reference.start) + placeholder
      + raw.slice(placeholder.length).replace(/[^\r\n]/g, " ");
    offset = reference.end;
  }
  return { content: output + prepared.slice(offset), references };
}

type VisualizationNode = { type: "ordinaryVisualization"; data: {
  hName: "div" | "span"; hProperties: { "data-minicode-visualization": string };
} };
type MarkdownChild = RootContent | PhrasingContent | VisualizationNode;
type MarkdownParent = { children: MarkdownChild[]; type: string };

export function remarkOrdinaryVisualizations(references: PreparedVisualizationMarkdown["references"]) {
  return (tree: Root): void => {
    const visit = (parent: MarkdownParent): void => {
      const children: MarkdownChild[] = [];
      for (const child of parent.children) {
        if (child.type === "image" && references.has(child.url)
          && child.position?.start.offset === references.get(child.url)!.start) {
          const reference = references.get(child.url)!;
          children.push({ type: "ordinaryVisualization", data: {
            hName: reference.block ? "div" : "span",
            hProperties: { "data-minicode-visualization": reference.id },
          } });
        } else {
          if ("children" in child) visit(child as MarkdownParent);
          if (child.type === "paragraph" && (child.children as MarkdownChild[]).some(node =>
            node.type === "ordinaryVisualization" && node.data.hName === "div")) {
            let paragraph: PhrasingContent[] = [];
            const flush = () => {
              if (paragraph.some(node => node.type !== "text" || node.value.trim())) {
                children.push({ ...child, children: paragraph } as Paragraph);
              }
              paragraph = [];
            };
            for (const node of child.children as MarkdownChild[]) {
              if (node.type === "ordinaryVisualization" && node.data.hName === "div") {
                flush(); children.push(node);
              } else paragraph.push(node as PhrasingContent);
            }
            flush();
          } else children.push(child);
        }
      }
      parent.children = children;
    };
    visit(tree as unknown as MarkdownParent);
  };
}

const OrdinaryVisualizationContext = createContext<{
  references: PreparedVisualizationMarkdown["references"];
  owner: OrdinaryVisualizationOwner;
  renderer?: OrdinaryVisualizationRenderer;
  isStreaming: boolean;
  allowInteractions: boolean;
} | null>(null);

export function OrdinaryVisualizationScope({ children, ...value }: {
  children: ReactNode;
  references: PreparedVisualizationMarkdown["references"];
  owner: OrdinaryVisualizationOwner;
  renderer?: OrdinaryVisualizationRenderer;
  isStreaming: boolean;
  allowInteractions: boolean;
}) {
  return <OrdinaryVisualizationContext.Provider value={value}>{children}</OrdinaryVisualizationContext.Provider>;
}

export function OrdinaryVisualizationElement({ id }: { id: string }) {
  const context = useContext(OrdinaryVisualizationContext)!;
  const reference = [...context.references.values()].find(item => item.id === id)!;
  const Renderer = context.renderer!;
  return reference.live ? null : <Renderer {...context.owner} reference={reference}
    isStreaming={context.isStreaming} allowInteractions={context.allowInteractions} />;
}
