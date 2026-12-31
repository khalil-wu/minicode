import { useEffect, useMemo, useRef } from "react";
import { useI18n } from "../../i18n";

// Mirrors Codex's per-reply announcement state: an entry exists (as a string)
// from the first streaming render until completion, then becomes null until
// the completed announcement is cleared after five seconds.
const responseAnnouncementState = new Map<string, string | null>();
const ANNOUNCEMENT_WORD_LIMIT = 60;
const ANNOUNCEMENT_TEXT_LIMIT = 280;

export function resetAssistantResponseAnnouncementsForTests(): void {
  responseAnnouncementState.clear();
}

export function markdownToAnnouncementText(markdown: string): string {
  return markdown
    .replace(/```[a-zA-Z0-9_+-]*\n?/g, " ")
    .replace(/```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<((?:https?|mailto):[^>]+)>/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/^[-*+]\s+/gm, "")
    .replace(/^\d+\.\s+/gm, "")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function wordSegmenter(locale: string): Intl.Segmenter | null {
  if (typeof Intl.Segmenter !== "function") return null;
  try {
    return new Intl.Segmenter(locale, { granularity: "word" });
  } catch {
    return null;
  }
}

function announcementPrefix(text: string, locale: string): string {
  if (!text) return "";
  if (text.length <= ANNOUNCEMENT_TEXT_LIMIT) return text;
  const segmenter = wordSegmenter(locale);
  if (!segmenter) return text.slice(0, ANNOUNCEMENT_TEXT_LIMIT).trimEnd();
  let words = 0;
  let end = 0;
  for (const segment of segmenter.segment(text)) {
    if (segment.isWordLike) words += 1;
    end = segment.index + segment.segment.length;
    if (words >= ANNOUNCEMENT_WORD_LIMIT || end >= ANNOUNCEMENT_TEXT_LIMIT) break;
  }
  return text.slice(0, Math.min(end, ANNOUNCEMENT_TEXT_LIMIT)).trimEnd();
}

function addedAnnouncementText(current: string, previous: string, locale: string): string {
  let common = 0;
  while (common < current.length && common < previous.length && current[common] === previous[common]) common += 1;
  if (common < previous.length) {
    const segmenter = wordSegmenter(locale);
    if (segmenter) {
      const previousSegments = [...segmenter.segment(previous)];
      const currentSegments = [...segmenter.segment(current)];
      for (let index = 0; index < previousSegments.length; index += 1) {
        const currentSegment = currentSegments[index];
        if (!currentSegment || currentSegment.segment !== previousSegments[index].segment) break;
        common = Math.max(common, currentSegment.index + currentSegment.segment.length);
      }
    }
  }
  return current.slice(common).trim();
}

export function AssistantResponseAnnouncement({
  itemId,
  conversationId,
  content,
  completed,
}: {
  itemId: string;
  conversationId?: string;
  content: string;
  completed: boolean;
}) {
  const { locale, formatMessage } = useI18n();
  const ref = useRef<HTMLSpanElement>(null);
  const key = `${conversationId ?? ""}:${itemId}`;
  const plainText = useMemo(() => markdownToAnnouncementText(content), [content]);
  const prefix = useMemo(() => announcementPrefix(plainText, locale), [plainText, locale]);
  const latestPrefixRef = useRef(prefix);
  latestPrefixRef.current = prefix;
  const formatMessageRef = useRef(formatMessage);
  formatMessageRef.current = formatMessage;
  const localeRef = useRef(locale);
  localeRef.current = locale;

  // Announce the start while streaming, then announce completion exactly once
  // for replies that were tracked while streaming.
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const state = responseAnnouncementState.get(key);
    if (!completed) {
      if (state !== undefined && state !== null) return;
      if (responseAnnouncementState.size >= 400) {
        const oldest = responseAnnouncementState.keys().next().value;
        if (oldest !== undefined) responseAnnouncementState.delete(oldest);
      }
      responseAnnouncementState.set(key, "");
      element.textContent = formatMessageRef.current({ id: "localConversation.assistantResponse.announcement.started" });
      return;
    }
    if (state === undefined || state === null) return;
    const added = addedAnnouncementText(latestPrefixRef.current, state, localeRef.current);
    element.textContent = added.length === 0
      ? formatMessageRef.current({ id: "localConversation.assistantResponse.announcement.completed" })
      : formatMessageRef.current(
          { id: "localConversation.assistantResponse.announcement.completedWithContent" },
          { content: added },
        );
    responseAnnouncementState.set(key, null);
  }, [completed, key]);

  // While streaming, announce newly added words every 5 seconds.
  useEffect(() => {
    if (completed) return;
    const timer = window.setInterval(() => {
      const element = ref.current;
      const state = responseAnnouncementState.get(key);
      if (!element || state === undefined || state === null) return;
      const added = addedAnnouncementText(latestPrefixRef.current, state, localeRef.current);
      if (added.length === 0) return;
      element.textContent = formatMessageRef.current(
        { id: "localConversation.assistantResponse.announcement.progress" },
        { content: added },
      );
      responseAnnouncementState.set(key, latestPrefixRef.current);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [completed, key]);

  // Completed announcements are cleared after 5 seconds.
  useEffect(() => {
    if (!completed) return;
    const element = ref.current;
    if (!element || !element.textContent) return;
    const timer = window.setTimeout(() => {
      if (responseAnnouncementState.get(key) === null) responseAnnouncementState.delete(key);
      if (ref.current) ref.current.textContent = "";
    }, 5000);
    return () => {
      window.clearTimeout(timer);
      if (responseAnnouncementState.get(key) === null) responseAnnouncementState.delete(key);
    };
  }, [completed, key]);

  return <span ref={ref} data-thread-find-skip className="sr-only" aria-atomic="true" aria-live="polite" role="status" />;
}
