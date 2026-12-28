import type { RefObject } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { useI18n } from "../i18n";

export function MarkdownSplitPreview({
  content,
  components,
  urlTransform,
  scrollRef,
}: {
  content: string;
  components: Components;
  urlTransform: (url: string) => string;
  scrollRef: RefObject<HTMLDivElement>;
}) {
  const { t: tr } = useI18n();
  return (
    <div
      ref={scrollRef}
      className="mc-md-split-preview"
      aria-label={tr("Markdown 实时预览")}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={components}
        urlTransform={urlTransform}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
