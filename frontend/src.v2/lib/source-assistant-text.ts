export interface HeartbeatStructuredOutput {
  decision: "NOTIFY" | "DONT_NOTIFY";
  visibleText: string;
  notificationMessage: string | null;
}

export interface ProjectSourceAssistantOutputOptions {
  content: string;
  isFinalPhase: boolean;
  isStreaming?: boolean;
  isHeartbeatAutomationTurn?: boolean;
  isHeartbeatAutomationRequest?: boolean;
}

export interface ProjectedAssistantOutput {
  displayContent: string;
  artifactScanContent: string;
  isSkippedCompletion: boolean;
  structuredOutput: HeartbeatStructuredOutput | null;
}

function stripHeartbeatMarkup(text: string): string | null {
  const trimmed = text.trim();
  const stripped = trimmed
    .replace(/```(?:xml)?\s*<heartbeat>[\s\S]*?<\/heartbeat>\s*```/gi, "")
    .replace(/<heartbeat>[\s\S]*?<\/heartbeat>/gi, "")
    .trim();
  return stripped === trimmed ? null : stripped;
}

function lastHeartbeatBlock(text: string): string | null {
  return Array.from(text.trim().matchAll(/<heartbeat>[\s\S]*?<\/heartbeat>/gi)).at(-1)?.[0] ?? null;
}

function extractHeartbeatMessage(block: string): string {
  const inner = block.match(/<message>\s*([\s\S]*?)\s*<\/message>/i)?.[1]?.trim() ?? "";
  return inner.match(/^<!\[CDATA\[([\s\S]*)\]\]>$/)?.[1]?.trim() ?? inner;
}

export function parseHeartbeatAssistantMessage(text: string): HeartbeatStructuredOutput | null {
  const visibleText = stripHeartbeatMarkup(text);
  const block = lastHeartbeatBlock(text);
  if (visibleText == null || block == null) return null;
  const decisionMatch = block.match(/<decision>\s*(NOTIFY|DONT_NOTIFY)\s*<\/decision>/i);
  if (!decisionMatch) return null;
  const message = extractHeartbeatMessage(block);
  return {
    decision: decisionMatch[1].toUpperCase() === "NOTIFY" ? "NOTIFY" : "DONT_NOTIFY",
    visibleText,
    notificationMessage: message.length > 0 ? message : null,
  };
}

export function parseHeartbeatAutomationMessage(text: string): HeartbeatStructuredOutput | null {
  const unwrapped = (text.match(/^<!\[CDATA\[ ([\s\S]*) \]\]>$/)?.[1] ?? text).trim();
  if (unwrapped === "DONT_NOTIFY") {
    return { decision: "DONT_NOTIFY", visibleText: "", notificationMessage: null };
  }
  return parseHeartbeatAssistantMessage(text);
}

function fallbackHeartbeatDisplay(text: string): string | null {
  const stripped = stripHeartbeatMarkup(text);
  if (stripped !== "") return stripped;
  const block = lastHeartbeatBlock(text);
  return block == null ? "" : extractHeartbeatMessage(block);
}

function stripIncompleteStreamingHeartbeatTail(text: string): string {
  const openTagIndex = text.toLowerCase().indexOf("<heartbeat>");
  let cutIndex = openTagIndex;
  if (cutIndex === -1) {
    const lastOpenBracket = text.lastIndexOf("<");
    if (lastOpenBracket !== -1 && "<heartbeat>".startsWith(text.slice(lastOpenBracket).toLowerCase())) {
      cutIndex = lastOpenBracket;
    } else {
      cutIndex = text.length;
    }
  }
  if (cutIndex === text.length) {
    const trailingFenceIndex = text.search(/```(?:x(?:m(?:l)?)?)?\s*$/i);
    if (trailingFenceIndex === -1) return text;
    const fenceCountBefore = text.slice(0, trailingFenceIndex).match(/```/g)?.length ?? 0;
    return fenceCountBefore % 2 !== 0 ? text : text.slice(0, trailingFenceIndex).trim();
  }
  return text.slice(0, cutIndex).replace(/```(?:xml)?\s*$/i, "").trim();
}

export function projectSourceAssistantOutput({
  content,
  isFinalPhase,
  isStreaming = false,
  isHeartbeatAutomationTurn = false,
  isHeartbeatAutomationRequest = false,
}: ProjectSourceAssistantOutputOptions): ProjectedAssistantOutput {
  const envelope = isFinalPhase ? content.match(/^<!\[CDATA\[ ([\s\S]*) \]\]>$/) : null;
  if (/^::\s*SKIP_COMPLETION\s*::$/.test((envelope?.[1] ?? content).trim())) {
    return {
      displayContent: "",
      artifactScanContent: "",
      isSkippedCompletion: true,
      structuredOutput: null,
    };
  }

  const parsedHeartbeat = isHeartbeatAutomationTurn
    ? parseHeartbeatAutomationMessage(content)
    : parseHeartbeatAssistantMessage(content);

  let displayContent = parsedHeartbeat
    ? parsedHeartbeat.visibleText
    : (isHeartbeatAutomationTurn ? (fallbackHeartbeatDisplay(content) ?? content) : content);

  if (
    isStreaming
    && (isHeartbeatAutomationTurn || isHeartbeatAutomationRequest || displayContent.toLowerCase().includes("<heartbeat"))
  ) {
    displayContent = stripIncompleteStreamingHeartbeatTail(displayContent);
  }

  const notificationMessage = parsedHeartbeat?.notificationMessage ?? null;
  const artifactScanContent = notificationMessage == null || displayContent.includes(notificationMessage)
    ? displayContent
    : [displayContent, notificationMessage].filter(Boolean).join("\n");

  return {
    displayContent,
    artifactScanContent,
    isSkippedCompletion: false,
    structuredOutput: parsedHeartbeat,
  };
}

/** A whole assistant-message control marker, never a substring filter. */
export const projectSourceAssistantText = (text: string, isFinalPhase: boolean): string =>
  projectSourceAssistantOutput({ content: text, isFinalPhase }).displayContent;
