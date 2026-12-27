/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findStableSplitPoint, MarkdownRenderer } from "./MarkdownRenderer";
import { useAppStore } from "../../stores";
import { registerWebSocketSender } from "../../protocol/ws-outbox";
import {
  __resetOpenWebInBrowserForTests,
  subscribeBrowserRequests,
} from "../openWebInBrowser";
import { workspaceRawResourceUrlWithToken } from "../../protocol/api";
import mermaid from "mermaid";
import { openWebInBrowser } from "../openWebInBrowser";
import { FileViewerPanel } from "../../panels/FileViewerPanel";
import { readFileWorkspacePreview, workspaceFileAbsolutePath } from "../../protocol/file-workspace";
import * as protocolApi from "../../protocol/api";
import type { WorkspaceFileOwner } from "../../stores/types";
import * as clipboard from "../../lib/clipboard";
import { MARKDOWN_CODE_BLOCK_WORD_WRAP_KEY } from "./code-block-presentation";
import { hasOtherActiveFocusTrap } from "../../hooks/useFocusTrap";

it.each([
  { kind: "plain paragraph", content: "Already rendered words stay selected.", selector: "p" },
  { kind: "formatted paragraph", content: "**Already rendered** words stay selected.", selector: "p strong" },
  { kind: "heading", content: "## Already rendered heading", selector: "h2" },
  { kind: "link", content: "[Already rendered](https://example.com) words stay selected.", selector: "p a" },
  { kind: "inline code", content: "`Already_rendered` words stay selected.", selector: "p code" },
])("retains the $kind and selected text through later tail updates, commitment and settlement", ({ content, selector }) => {
  const view = render(<MarkdownRenderer content={content} isStreaming />);
  const element = view.container.querySelector(selector)!;
  const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()!;
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(text, 7);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  try {
    for (const next of [`${content}\n`, `${content}\n\nA later paragraph.`, `${content}\n\nA later paragraph grows.`]) {
      view.rerender(<MarkdownRenderer content={next} isStreaming />);
      expect(view.container.querySelector(selector)).toBe(element);
      expect(document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()).toBe(text);
      expect(selection.anchorNode).toBe(text);
      expect(selection.toString()).toBe("Already");
    }
    view.rerender(<MarkdownRenderer content={`${content}\n\nA later paragraph grows.`} isStreaming={false} />);
    expect(view.container.querySelector(selector)).toBe(element);
    expect(document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()).toBe(text);
    expect(selection.anchorNode).toBe(text);
    expect(selection.toString()).toBe("Already");
  } finally {
    selection.removeAllRanges();
  }
});

const { sendMock, openPathMock, revealPathMock, socketState } = vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
  return { sendMock: vi.fn(), openPathMock: vi.fn(), revealPathMock: vi.fn(), socketState: { sessionId: "session-markdown" } };
});

vi.mock("../../hooks/useWebSocket", () => ({
  getWebSocket: () => ({ send: sendMock, sessionId: socketState.sessionId }),
}));

vi.mock("../../desktop/runtime", () => ({
  openPath: openPathMock,
  revealPath: revealPathMock,
  // These specs exercise the desktop shell path (default-app open / reveal),
  // which is only offered when a desktop runtime is present.
  isDesktop: () => true,
  desktop: () => null,
  runtime: () => null,
}));
vi.mock("../../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: null }) }));
vi.mock("../../shell/tabs/ConversationFilesTree", () => ({
  ConversationFilesTree: ({ renderFrame }: { renderFrame?: (tree: null, navigation: null) => import("react").ReactNode }) => renderFrame?.(null, null) ?? null,
}));
vi.mock("../../lib/monaco-colorize", () => ({ guessLanguageFromPath: () => "plaintext", useColorizedLines: () => null }));

// These tests exercise link parsing and owner binding. Native preference and
// asynchronous open contracts are exercised in the preference chain suite.
vi.mock("../../lib/open-preferred-target", () => ({
  tryOpenWithPluginFileViewer: async () => false,
  openPreferredFile: (_path: string, _root?: string, _line?: number, openInApp?: () => void) => openInApp?.(),
  openPreferredWebLink: (url: string) => openWebInBrowser(url),
}));

vi.mock("mermaid", () => ({
  default: {
    initialize: vi.fn(),
    registerLayoutLoaders: vi.fn(),
    render: vi.fn(async (id: string) => ({
      svg: `<svg id="${id}" viewBox="0 0 100 60" role="img"><text>Rendered Mermaid</text></svg>`,
    })),
  },
}));

afterEach(() => {
  cleanup();
  registerWebSocketSender(null);
  sendMock.mockClear();
  openPathMock.mockClear();
  revealPathMock.mockClear();
  __resetOpenWebInBrowserForTests();
  socketState.sessionId = "session-markdown";
  useAppStore.setState({
    isConnected: false,
    conversationId: null,
    remoteImagePolicy: "ask",
    allowedRemoteImageDomains: [],
    previewArtifact: null,
    workspaceFileTabs: [],
    fileBrowserRoots: {},
    pendingWorkspaceFileTabId: null,
    pendingConversationSwitchId: null,
  });
});

describe("native details and soft breaks", () => {
  it("renders closed and open disclosures with their own Markdown bodies and chevrons", () => {
    const view = render(<MarkdownRenderer content={'<details>\n<summary>Closed &amp; title</summary>\n\n**Bold body**\n\n- child\n\n</details>\n\n<details open>\n<summary>Open</summary>\n\nVisible body\n\n</details>'} conversationId="owner" />);
    const details = [...view.container.querySelectorAll("details")];
    expect(details).toHaveLength(2);
    expect(details.map(node => node.open)).toEqual([false, true]);
    expect(details[0].querySelector("summary")?.textContent).toBe("Closed & title");
    expect(details[0].querySelector(".md-details-chevron")?.getAttribute("aria-hidden")).toBe("false");
    expect(details[0].querySelector(".md-details-content strong")?.textContent).toBe("Bold body");
    expect(details[0].querySelector(".md-details-content li")?.textContent).toBe("child");
    expect(details[1].querySelector(".md-details-content")?.textContent).toContain("Visible body");
  });

  it("retains a disclosure opened by the browser through streamed tails and resets on owner change", () => {
    const source = '<details>\n<summary>Stable</summary>\n\nBody\n\n</details>';
    const view = render(<MarkdownRenderer content={source} isStreaming conversationId="owner-a" turnId="turn-a" />);
    const node = view.container.querySelector("details")!;
    node.open = true;
    for (const content of [source + "\n", source + "\n\nLater paragraph", source + "\n\nLater paragraph grows."]) {
      view.rerender(<MarkdownRenderer content={content} isStreaming conversationId="owner-a" turnId="turn-a" />);
      expect(view.container.querySelector("details")).toBe(node);
      expect(node.open).toBe(true);
    }
    view.rerender(<MarkdownRenderer content={source + "\n\nLater paragraph grows."} conversationId="owner-a" turnId="turn-a" />);
    expect(view.container.querySelector("details")).toBe(node);
    expect(node.open).toBe(true);
    view.rerender(<MarkdownRenderer content={source} conversationId="owner-b" turnId="turn-b" />);
    expect(view.container.querySelector("details")).not.toBe(node);
    expect(view.container.querySelector("details")?.open).toBe(false);
  });

  it("converts a streamed disclosure only when its supported closing tag arrives", () => {
    const source = '<details>\n<summary>Streaming</summary>\n\nBody';
    const view = render(<MarkdownRenderer content={source} isStreaming />);
    expect(view.container.querySelector("details")).toBeNull();
    view.rerender(<MarkdownRenderer content={source + "\n\n</details>"} isStreaming />);
    expect(view.container.querySelector("summary")?.textContent).toBe("Streaming");
    expect(view.container.querySelector("details")?.open).toBe(false);
  });

  it.each([
    '`<details><summary>Code</summary>body</details>`',
    '```html\n<details><summary>Code</summary>body</details>\n```',
    '    <details><summary>Code</summary>body</details>',
    '<!-- <details><summary>Comment</summary>body</details> -->',
    '<details><summary>Outer</summary><details><summary>Nested</summary>body</details></details>',
    '<details><summary> </summary>body</details>',
    '<details><summary>Incomplete</summary>body',
    '<u>literal</u> :sparkles: [[note]]',
  ])("leaves unsupported or masked HTML as content: %s", content => {
    const view = render(<MarkdownRenderer content={content} />);
    expect(view.container.querySelector("details, summary, u")).toBeNull();
    expect(view.container.textContent).not.toBe("");
  });

  it.each(["\n", "\r\n", "\r"])("preserves single %j soft breaks in paragraphs, quotes and list items", separator => {
    const view = render(<MarkdownRenderer content={["first", "second", "", "> quote one", "> quote two", "", "- list one", "  list two"].join(separator)} />);
    expect(view.container.querySelectorAll("p br")).toHaveLength(2);
    expect(view.container.querySelectorAll("li br")).toHaveLength(1);
    expect(view.container.querySelectorAll("blockquote")).toHaveLength(1);
    expect(view.container.querySelectorAll("li")).toHaveLength(1);
  });

  it("keeps hard breaks, tables and code/math line sources separate from paragraph breaks", () => {
    const source = 'hard  \nbreak\n\n```text\nfirst\nsecond\n```\n\n$$\na+b\\\\\nc+d\n$$\n\n| A | B |\n| - | - |\n| one | two |';
    const view = render(<MarkdownRenderer content={source} />);
    expect(view.container.querySelectorAll("p br")).toHaveLength(1);
    expect(view.container.querySelector("pre")?.getAttribute("data-markdown-copy-text")).toBe("first\nsecond");
    expect(view.container.querySelectorAll("pre br, table br, .katex br")).toHaveLength(0);
    expect(view.container.querySelector(".katex-display")).toBeTruthy();
    expect(view.container.querySelector("td")?.textContent).toBe("one");
  });
});

describe("remote image confirmation", () => {
  it.each(["cancel", "escape", "close", "outside"])("keeps the image unmounted on %s and restores the load trigger", async action => {
    const url = "https://assets.example/image.png?owner=one&token=exact#fragment";
    const view = render(<MarkdownRenderer content={`![chart](${url})`} conversationId="one" turnId="turn" />);
    const trigger = screen.getByRole("button", { name: "加载图片" });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "从 assets.example 加载图片？" });
    expect(within(dialog).getByText(url)).toBeTruthy();
    expect(view.container.querySelector("img")).toBeNull();
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "取消" }));
    if (action === "cancel") fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    if (action === "escape") fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    if (action === "close") fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    if (action === "outside") fireEvent.pointerDown(document.querySelector(".md-image-consent-backdrop")!);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(view.container.querySelector("img")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it.each(["conversation", "turn", "source-thread", "session", "url"])("revokes a single-image approval on %s change", kind => {
    const base = { content: "![chart](https://assets.example/one.png)", conversationId: "one", turnId: "turn-one", sourceThreadId: "source-one" };
    const view = render(<MarkdownRenderer {...base} />);
    fireEvent.click(screen.getByRole("button", { name: "加载图片" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "加载图片" }));
    expect(screen.getByRole("img", { name: "chart" }).getAttribute("src")).toBe("https://assets.example/one.png");
    view.rerender(<MarkdownRenderer {...base} isStreaming />);
    expect(screen.getByRole("img", { name: "chart" })).toBeTruthy();
    const changed = { ...base };
    if (kind === "conversation") changed.conversationId = "two";
    if (kind === "turn") changed.turnId = "turn-two";
    if (kind === "source-thread") changed.sourceThreadId = "source-two";
    if (kind === "session") socketState.sessionId = "session-two";
    if (kind === "url") changed.content = "![chart](https://assets.example/two.png)";
    view.rerender(<MarkdownRenderer {...changed} />);
    expect(screen.queryByRole("img", { name: "chart" })).toBeNull();
    expect(screen.getByRole("button", { name: "加载图片" }).getAttribute("aria-haspopup")).toBe("dialog");
  });

  it("discards pending confirmation on URL changes and prevents a captured submit from bypassing block", () => {
    const view = render(<MarkdownRenderer content="![chart](https://assets.example/one.png)" conversationId="one" />);
    fireEvent.click(screen.getByRole("button", { name: "加载图片" }));
    view.rerender(<MarkdownRenderer content="![chart](https://assets.example/two.png)" conversationId="one" />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(view.container.querySelector("img")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "加载图片" }));
    const submit = within(screen.getByRole("dialog")).getByRole("button", { name: "加载图片" });
    act(() => useAppStore.setState({ remoteImagePolicy: "block" }));
    fireEvent.click(submit);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(view.container.querySelector("img")).toBeNull();
    expect(screen.queryByRole("button", { name: "加载图片" })).toBeNull();
  });

  it("preserves exact verified domains while block remains authoritative", () => {
    useAppStore.setState({ allowedRemoteImageDomains: ["assets.example"] });
    const view = render(<MarkdownRenderer content="![verified](https://assets.example/one.png)\n\n![unverified](https://sub.assets.example/two.png)" />);
    expect(screen.getByRole("img", { name: "verified" })).toBeTruthy();
    expect(screen.queryByRole("img", { name: "unverified" })).toBeNull();
    act(() => useAppStore.setState({ remoteImagePolicy: "block" }));
    expect(view.container.querySelector("img")).toBeNull();
  });
});

describe("MarkdownRenderer", () => {
  it("copies a projectless transcript path and reads the same task file through its browser root", async () => {
    const { workingDirectory, conversations } = useAppStore.getState();
    const cwd = "/tasks/2026-12-25/report";
    useAppStore.setState({ conversationId: "task", workingDirectory: cwd,
      conversations: [{ id: "task", title: "Task", updatedAt: "", executionCwd: cwd, projectlessBrowserRoot: "/tasks" }] });
    const fetch = vi.spyOn(protocolApi, "fetchWithTimeout").mockResolvedValue(new Response("task file"));
    const copy = vi.spyOn(clipboard, "copyText").mockResolvedValue(true);
    try {
      render(<MarkdownRenderer content="[Source](outputs/app.ts)" workspaceRoot={cwd} conversationId="task" openFileLinksInSidePanel />);
      const chip = screen.getByRole("button", { name: "Source" });
      fireEvent.contextMenu(chip);
      fireEvent.click(screen.getByRole("menuitem", { name: "复制文件内容" }));
      await waitFor(() => expect(copy).toHaveBeenCalledWith("task file", "文件内容", "文件内容已复制。"));
      const raw = new URL(String(fetch.mock.calls.at(-1)![0]));
      expect(Object.fromEntries(raw.searchParams)).toMatchObject({ conversation_id: "task", execution_cwd: cwd,
        browser_root: "/tasks", path: "2026-12-25/report/outputs/app.ts" });
      fireEvent.contextMenu(chip);
      fireEvent.click(screen.getByRole("menuitem", { name: "复制路径" }));
      expect(copy).toHaveBeenCalledWith(cwd + "/outputs/app.ts", "路径");
    } finally {
      fetch.mockRestore();
      copy.mockRestore();
      act(() => useAppStore.setState({ workingDirectory, conversations }));
    }
  });

  it.each(["absolute", "base-relative"] as const)("keeps a projectless file-viewer %s link and local image with its captured execution owner", async location => {
    const base = "C:/tasks", cwd = `${base}/2026-10-25/report`;
    const owner: WorkspaceFileOwner = { scopeId: "conversation:file-owner", conversationId: "file-owner", executionCwd: cwd, browserRoot: base, environmentId: "local" };
    const file = `${cwd}/outputs/linked.md`, image = `${cwd}/outputs/pixel.png`;
    const link = location === "absolute" ? file : "2026-10-25/report/outputs/linked.md";
    const source = location === "absolute" ? image : "2026-10-25/report/outputs/pixel.png";
    useAppStore.setState({ conversationId: "file-owner", workingDirectory: cwd, isConnected: true, workspaceFileTabs: [], pendingConversationSwitchId: null,
      conversations: [{ id: "file-owner", title: "File owner", updatedAt: "", executionCwd: cwd, projectlessBrowserRoot: base }], draft: "retained file-view draft" });
    const fetch = vi.spyOn(protocolApi, "fetchWithTimeout").mockResolvedValue(Response.json({ content: "exact linked file" }));
    try {
      render(<MarkdownRenderer content={`[Linked](<${link}>)\n\n![Local](<${source}>)`} workspaceRoot={base} conversationId="file-owner" fileOwner={owner} />);
      fireEvent.click(screen.getByRole("button", { name: "Linked" }));
      const linked = useAppStore.getState().workspaceFileTabs[0];
      expect(linked.owner).toEqual(owner);
      expect(workspaceFileAbsolutePath(linked.owner, linked.path)).toBe(file);
      await readFileWorkspacePreview(linked.owner, linked.path);
      const preview = new URL(String(fetch.mock.calls.at(-1)![0]));
      expect(Object.fromEntries(preview.searchParams)).toMatchObject({ conversation_id: "file-owner", execution_cwd: cwd,
        environment_id: "local", path: "2026-10-25/report/outputs/linked.md" });
      const img = screen.getByRole("img", { name: "Local" });
      const raw = new URL(img.getAttribute("src")!);
      expect(raw.pathname).toBe("/api/workspace/browser-raw");
      expect(Object.fromEntries(raw.searchParams)).toMatchObject({ session_id: "session-markdown", conversation_id: "file-owner", execution_cwd: cwd,
        environment_id: "local", path: "2026-10-25/report/outputs/pixel.png" });
      expect(raw.searchParams.has("workspace_root")).toBe(false);
      fireEvent.click(img.closest("button")!);
      const openedImage = useAppStore.getState().workspaceFileTabs.at(-1)!;
      expect(openedImage.owner).toEqual(owner);
      expect(workspaceFileAbsolutePath(openedImage.owner, openedImage.path)).toBe(image);
      expect(useAppStore.getState()).toMatchObject({ conversationId: "file-owner", workingDirectory: cwd, draft: "retained file-view draft" });
    } finally { fetch.mockRestore(); }
  });

  it("keeps an explicit Home file-viewer scope out of the current chat for links and local image bytes", () => {
    const home: WorkspaceFileOwner = { scopeId: "home:C:/home-files", conversationId: null, executionCwd: "C:/home-files", browserRoot: "C:/home-files" };
    useAppStore.setState({ conversationId: "current-chat", workingDirectory: "C:/chat", isConnected: true, workspaceFileTabs: [], pendingConversationSwitchId: null,
      conversations: [{ id: "current-chat", title: "Current", updatedAt: "", executionCwd: "C:/chat" }], draft: "chat draft" });
    render(<MarkdownRenderer content="[Home report](notes/report.md)\n\n![Home image](images/pixel.png)" workspaceRoot={home.browserRoot} fileOwner={home} />);
    fireEvent.click(screen.getByRole("button", { name: "Home report" }));
    expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ owner: home, path: "notes/report.md" });
    const img = screen.getByRole("img", { name: "Home image" });
    const raw = new URL(img.getAttribute("src")!);
    expect(raw.pathname).toBe("/api/workspace/raw");
    expect(raw.searchParams.get("workspace_root")).toBe(home.browserRoot);
    expect(raw.searchParams.has("conversation_id")).toBe(false);
    expect(raw.searchParams.has("session_id")).toBe(false);
    fireEvent.click(img.closest("button")!);
    expect(useAppStore.getState().workspaceFileTabs.at(-1)).toMatchObject({ owner: home, path: "images/pixel.png" });
    expect(useAppStore.getState()).toMatchObject({ conversationId: "current-chat", workingDirectory: "C:/chat", draft: "chat draft" });
  });

  it("keeps an external browsing owner in its conversation layout and carries the referenced line", async () => {
    const owner: WorkspaceFileOwner = { scopeId: "conversation:current-chat", conversationId: null,
      executionCwd: "C:/external-files", browserRoot: "C:/external-files" };
    useAppStore.setState({ conversationId: "current-chat", workingDirectory: "C:/chat", isConnected: true, workspaceFileTabs: [], pendingConversationSwitchId: null,
      conversations: [{ id: "current-chat", title: "Current", updatedAt: "", executionCwd: "C:/chat" }], draft: "chat draft" });
    const fetch = vi.spyOn(protocolApi, "fetchWithTimeout").mockResolvedValue(Response.json({ content: "external report" }));
    try {
      render(<MarkdownRenderer content="[External report](notes/report.md#L7)\n\n![External image](images/pixel.png)" workspaceRoot={owner.browserRoot} fileOwner={owner} />);
      fireEvent.click(screen.getByRole("button", { name: "External report" }));
      const linked = useAppStore.getState().workspaceFileTabs[0];
      expect(linked).toMatchObject({ owner, path: "notes/report.md", line: 7, pane: "right" });
      expect(workspaceFileAbsolutePath(linked.owner, linked.path)).toBe("C:/external-files/notes/report.md");
      expect(useAppStore.getState().rightStackTab).toBe(`file:${linked.id}`);
      await readFileWorkspacePreview(linked.owner, linked.path);
      const preview = new URL(String(fetch.mock.calls.at(-1)![0]));
      expect(preview.pathname).toBe("/api/workspace/preview");
      expect(Object.fromEntries(preview.searchParams)).toMatchObject({ workspace_root: owner.browserRoot, path: "notes/report.md" });
      expect(preview.searchParams.has("conversation_id")).toBe(false);
      expect(preview.searchParams.has("session_id")).toBe(false);
      const img = screen.getByRole("img", { name: "External image" });
      const raw = new URL(img.getAttribute("src")!);
      expect(raw.pathname).toBe("/api/workspace/raw");
      expect(Object.fromEntries(raw.searchParams)).toMatchObject({ workspace_root: owner.browserRoot, path: "images/pixel.png" });
      expect(raw.searchParams.has("conversation_id")).toBe(false);
      fireEvent.click(img.closest("button")!);
      const image = useAppStore.getState().workspaceFileTabs.at(-1)!;
      expect(image).toMatchObject({ owner, path: "images/pixel.png", pane: "right" });
      expect(useAppStore.getState()).toMatchObject({ conversationId: "current-chat", workingDirectory: "C:/chat", draft: "chat draft",
        pendingConversationSwitchId: null, rightStackTab: `file:${image.id}` });
    } finally { fetch.mockRestore(); }
  });

  it("opens assistant code and document links in the owner's right pane without changing its draft or editor", async () => {
    useAppStore.setState({ conversationId: "reply-owner", activeConversationDraftId: null,
      workingDirectory: "C:/reply", workspaceFileTabs: [], editorTabs: [], rightPanelOpen: false,
      conversations: [{ id: "reply-owner", title: "Reply", updatedAt: "", executionCwd: "C:/reply" }], draft: "Keep this draft" });
    render(<MarkdownRenderer content="[Source](src/report.ts#L7)\n\n[Report](outputs/report.pdf)"
      workspaceRoot="C:/reply" conversationId="reply-owner" openFileLinksInSidePanel />);
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    const source = useAppStore.getState().workspaceFileTabs.at(-1)!;
    expect(source).toMatchObject({ owner: { conversationId: "reply-owner" }, path: "src/report.ts", line: 7, pane: "right" });
    expect(useAppStore.getState().rightStackTab).toBe(`file:${source.id}`);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Report" })); });
    const document = useAppStore.getState().workspaceFileTabs.at(-1)!;
    expect(document).toMatchObject({ owner: { conversationId: "reply-owner" }, path: "outputs/report.pdf", pane: "right" });
    expect(useAppStore.getState()).toMatchObject({ conversationId: "reply-owner", workingDirectory: "C:/reply",
      rightPanelOpen: true, rightStackTab: `file:${document.id}`, draft: "Keep this draft", editorTabs: [] });
  });

  it("keeps a regular file-view owner unchanged and does not repair a genuinely stale execution owner", async () => {
    const current = "C:/regular", stale = "C:/old-regular";
    const owner: WorkspaceFileOwner = { scopeId: "conversation:regular", conversationId: "regular", executionCwd: current, browserRoot: current };
    useAppStore.setState({ conversationId: "regular", workingDirectory: current, isConnected: true, workspaceFileTabs: [], pendingConversationSwitchId: null,
      conversations: [{ id: "regular", title: "Regular", updatedAt: "", executionCwd: current, workspaceRoot: current }] });
    const view = render(<MarkdownRenderer content="[Regular](outputs/report.md)" workspaceRoot={current} conversationId="regular" fileOwner={owner} />);
    fireEvent.click(screen.getByRole("button", { name: "Regular" }));
    expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ owner, path: "outputs/report.md" });
    view.rerender(<MarkdownRenderer content="[Stale](outputs/report.md)" workspaceRoot={stale} conversationId="regular" fileOwner={{ ...owner, executionCwd: stale, browserRoot: stale }} />);
    fireEvent.click(screen.getByRole("button", { name: "Stale" }));
    const tab = useAppStore.getState().workspaceFileTabs.at(-1)!;
    expect(tab.owner.executionCwd).toBe(stale);
    const fetch = vi.spyOn(protocolApi, "fetchWithTimeout").mockResolvedValue(Response.json({ detail: "Workspace execution owner is stale." }, { status: 409 }));
    try {
      await expect(readFileWorkspacePreview(tab.owner, tab.path)).rejects.toMatchObject({ status: 409 });
      expect(new URL(String(fetch.mock.calls[0][0])).searchParams.get("execution_cwd")).toBe(stale);
      expect(useAppStore.getState()).toMatchObject({ conversationId: "regular", workingDirectory: current });
    } finally { fetch.mockRestore(); }
  });

  it("uses the native natural viewBox sizing and supported colors without discarding alpha", async () => {
    const style = document.documentElement.style;
    style.setProperty("--text-primary", "oklch(93% .002 250)");
    style.setProperty("--text-secondary", "oklch(80% .003 250)");
    const chart = "```mermaid\nflowchart TD\n A[读取订单] --> B[按 id 去重]\n```";
    const svg = '<svg viewBox="-8 -8 900 1200" width="100%"><text>订单</text></svg>';
    vi.mocked(mermaid.render).mockResolvedValueOnce({ svg });
    useAppStore.setState({ resolvedTheme: "dark" });
    const view = render(<MarkdownRenderer content={chart} />);
    await waitFor(() => expect(view.container.querySelector('.md-mermaid svg')?.getAttribute('width')).toBe('900'));
    expect(view.container.querySelector('.md-mermaid svg')?.getAttribute('height')).toBe('1200');
    expect(screen.getByRole('img', { name: 'Mermaid 图表' }).style.width).toBe('900px');
    expect(screen.getByRole('img', { name: 'Mermaid 图表' }).style.maxWidth).toBe('100%');
    expect(screen.queryByRole('region', { name: 'Mermaid 图表，可上下和左右滚动' })).toBeNull();
    for (const key of ['textColor', 'primaryTextColor', 'lineColor']) {
      expect(vi.mocked(mermaid.initialize).mock.calls.at(-1)![0]!.themeVariables![key]).toMatch(/^#[0-9a-f]{6}$/i);
    }
    expect(vi.mocked(mermaid.initialize).mock.calls.at(-1)![0]!.themeVariables!.flowchartNodeBorderColor).toBe('rgba(255, 255, 255, 0.1)');
    style.setProperty("--text-primary", "oklch(26% .004 250)");
    style.setProperty("--text-secondary", "oklch(43% .006 250)");
    vi.mocked(mermaid.render).mockResolvedValueOnce({ svg });
    const previousRenders = vi.mocked(mermaid.render).mock.calls.length;
    act(() => useAppStore.setState({ resolvedTheme: "light" }));
    await waitFor(() => expect(vi.mocked(mermaid.render).mock.calls.length).toBeGreaterThan(previousRenders));
    for (const key of ['textColor', 'primaryTextColor', 'lineColor']) {
      expect(vi.mocked(mermaid.initialize).mock.calls.at(-1)![0]!.themeVariables![key]).toMatch(/^#[0-9a-f]{6}$/i);
    }
    expect(vi.mocked(mermaid.initialize).mock.calls.at(-1)![0]!.themeVariables!.flowchartNodeBorderColor).toBe('rgba(0, 0, 0, 0.1)');
    style.removeProperty("--text-primary");
    style.removeProperty("--text-secondary");
  });
  it("does not guess ambiguous bare names or rewrite explicit link targets", () => {
    const root = "E:/记得日记";
    const knownFilePaths = [`${root}/one/backup.ts`, `${root}/two/backup.ts`];
    const { rerender } = render(<MarkdownRenderer content={"依据 `backup.ts`。"} workspaceRoot={root} knownFilePaths={knownFilePaths} />);
    expect(screen.queryByRole("button", { name: "backup.ts" })).toBeNull();
    rerender(<MarkdownRenderer content={"[backup.ts](one/backup.ts)"} workspaceRoot={root} knownFilePaths={knownFilePaths} />);
    expect(screen.getByRole("button", { name: "backup.ts" }).title).toContain(`${root}/one/backup.ts`);
  });

  it("resolves unique Windows suffixes with their line target but respects POSIX case", () => {
    const { rerender } = render(<MarkdownRenderer content={"依据 `src/Backup.ts:12`。"} workspaceRoot="E:/记得日记" knownFilePaths={["E:\\记得日记\\remember-diary\\src\\backup.ts"]} />);
    expect(screen.getByRole("button", { name: "src/Backup.ts:12" }).title).toContain("remember-diary/src/backup.ts");
    rerender(<MarkdownRenderer content={"依据 `Backup.ts`。"} workspaceRoot="/project" knownFilePaths={["/project/sub/backup.ts"]} />);
    expect(screen.queryByRole("button", { name: "Backup.ts" })).toBeNull();
    expect(screen.getByText("Backup.ts", { selector: "code" })).toBeTruthy();
  });

  it("uses the plain streaming code path when a fence has no preceding paragraph", () => {
    const { container, rerender } = render(<MarkdownRenderer content={"```ts\nconst value = 1;"} isStreaming />);
    const pre = container.querySelector("pre");
    expect(pre).toBeTruthy();
    expect(pre?.textContent).toContain("const value = 1;");
    expect(container.querySelector(".token")).toBeNull();
    rerender(<MarkdownRenderer content={"```ts\nconst value = 1;\nconst next = 2;"} isStreaming />);
    expect(container.querySelector("pre")).toBe(pre);
    expect(pre?.textContent).toContain("const next = 2;");
  });

  it("keeps rendered nodes mounted while streamed text grows", () => {
    // The first line flickered because appending a delta rebuilt the component
    // table, which remounts every element React had already committed. Identity
    // of an already-rendered node is the observable contract here.
    const { container, rerender } = render(
      <MarkdownRenderer content={"## 标题\n\n第一行"} isStreaming />,
    );
    const heading = container.querySelector("h2");
    const headingId = heading?.getAttribute("id");
    expect(heading).toBeTruthy();
    expect(headingId).toBeTruthy();

    rerender(<MarkdownRenderer content={"## 标题\n\n第一行，继续写下去"} isStreaming />);

    expect(container.querySelector("h2")).toBe(heading);
    expect(container.querySelector("h2")?.getAttribute("id")).toBe(headingId);
  });

  it("keeps streamed paragraphs mounted when tool paths are projected into a new array", () => {
    const content = "## 结果\n\n依据 `README.md`。";
    const { container, rerender } = render(<MarkdownRenderer content={content} isStreaming knownFilePaths={["README.md"]} />);
    const heading = container.querySelector("h2");
    rerender(<MarkdownRenderer content={`${content}继续核对。`} isStreaming knownFilePaths={["README.md"]} />);
    expect(container.querySelector("h2")).toBe(heading);
  });

  it("gives repeated heading text stable distinct anchors across re-renders", () => {
    const content = "## 概览\n\n一段文字\n\n## 概览\n\n另一段文字";
    const { container, rerender } = render(<MarkdownRenderer content={content} />);
    const ids = [...container.querySelectorAll("h2")].map((node) => node.getAttribute("id"));

    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);

    rerender(<MarkdownRenderer content={content} />);

    expect([...container.querySelectorAll("h2")].map((node) => node.getAttribute("id"))).toEqual(ids);
  });

  it("keeps split stable and streaming heading IDs unique when only the tail rerenders", () => {
    const prefix = "A".repeat(130);
    const first = `${prefix}\n\n## Duplicate\n\nStable body\n\n## Duplicate`;
    const second = `${first}\n<!-- tail update -->`;
    const { container, rerender } = render(<MarkdownRenderer content={first} isStreaming />);
    const firstHeadings = [...container.querySelectorAll("h2")];
    const firstIds = firstHeadings.map((node) => node.getAttribute("id"));
    expect(firstIds).toHaveLength(2);
    expect(new Set(firstIds).size).toBe(2);

    rerender(<MarkdownRenderer content={second} isStreaming />);

    const secondIds = [...container.querySelectorAll("h2")].map((node) => node.getAttribute("id"));
    expect(new Set(secondIds).size).toBe(2);
    expect(secondIds).toEqual(firstIds);
    expect(container.querySelectorAll("h2")[0]).toBe(firstHeadings[0]);
  });

  it("does not reuse a stable heading ID when a heading-only tail rerenders", () => {
    const prefix = `${"A".repeat(220)}\n\n## Duplicate\n\nStable body\n\n`;
    const first = `${prefix}## Duplicate`;
    const second = `${prefix}## **Duplicate**`;
    const { container, rerender } = render(<MarkdownRenderer content={first} isStreaming />);
    const firstIds = [...container.querySelectorAll("h2")].map((node) => node.getAttribute("id"));

    expect(firstIds).toHaveLength(2);
    expect(new Set(firstIds).size).toBe(2);

    rerender(<MarkdownRenderer content={second} isStreaming />);

    const secondIds = [...container.querySelectorAll("h2")].map((node) => node.getAttribute("id"));
    expect(secondIds).toEqual(firstIds);
    expect(new Set(secondIds).size).toBe(2);
  });

  it("keeps malformed percent-encoded heading links renderable", () => {
    expect(() => render(
      <MarkdownRenderer content={["[Jump](#broken%fragment)", "", "## Broken%fragment"].join("\n")} />,
    )).not.toThrow();

    expect(screen.getByRole("heading", { name: "Broken%fragment" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Jump" }).getAttribute("href")).toContain("brokenfragment");
  });

  it("never promotes blank lines inside an unclosed fenced block into the stable prefix", () => {
    const prefix = `${"A".repeat(140)}\n\n`;
    const content = `${prefix}\`\`\`ts\nconst first = 1;\n\nconst second = 2;\n`;

    expect(findStableSplitPoint(content)).toBe(prefix.length);
    expect(findStableSplitPoint(`${"x".repeat(120)}\n\`\`\`ts\nline one\n\nline two`)).toBe(0);
  });

  it("promotes a fenced block only after the closing fence arrives", () => {
    const prefix = `${"A".repeat(140)}\n\n`;
    const open = `${prefix}\`\`\`ts\nconst value = 1;\n\nconst next = 2;`;
    const closed = `${open}\n\`\`\``;

    expect(findStableSplitPoint(open)).toBe(prefix.length);
    expect(findStableSplitPoint(closed)).toBe(closed.length);
  });

  it("keeps an unclosed tilde fence out of the stable prefix", () => {
    const prefix = `${"A".repeat(140)}\n\n`;
    const content = `${prefix}~~~ts\nconst first = 1;\n\nconst second = 2;`;

    expect(findStableSplitPoint(content)).toBe(prefix.length);
  });

  it("requires a closing fence to match the marker and opening length", () => {
    const prefix = `${"A".repeat(140)}\n\n`;
    const shortClose = `${prefix}\`\`\`\`ts\nconst value = 1;\n\`\`\`\n\nnot stable`;
    const wrongMarker = `${prefix}~~~~ts\nconst value = 1;\n\`\`\`\`\n\nnot stable`;
    const closed = `${prefix}\`\`\`\`ts\nconst value = 1;\n\`\`\`\``;

    expect(findStableSplitPoint(shortClose)).toBe(prefix.length);
    expect(findStableSplitPoint(wrongMarker)).toBe(prefix.length);
    expect(findStableSplitPoint(closed)).toBe(closed.length);
  });

  it("does not treat inline triple markers as a block fence", () => {
    const content = `${"A".repeat(140)} uses \`\`\`inline\`\`\` markers.\n\nNext paragraph`;
    const expected = content.indexOf("\n\n") + 2;

    expect(findStableSplitPoint(content)).toBe(expected);
  });

  it("renders markdown that begins after a long plain-text prefix", () => {
    const { container } = render(
      <MarkdownRenderer content={`${"A".repeat(501)}\n\n## Late heading`} />,
    );

    expect(container.querySelector("h2")?.textContent).toBe("Late heading");
  });

  it("renders code block text while syntax highlighting loads lazily", () => {
    const { container } = render(<MarkdownRenderer content={"```ts\nconst value = 1;\n```"} />);

    expect(screen.getByText("TypeScript")).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制代码" })).toBeTruthy();
    expect(screen.getByText("const value = 1;")).toBeTruthy();
    expect(container.querySelector(".code-theme-line-number")).toBeNull();
  });

  it("renders Mermaid fenced code blocks as diagrams", async () => {
    const { container } = render(
      <MarkdownRenderer content={"```mermaid\ngraph TD\n  A-->B\n```"} />,
    );

    expect(screen.queryByText("mermaid")).toBeNull();
    await screen.findByRole("img", { name: "Mermaid 图表" });
    expect(container.querySelector(".md-mermaid svg")).toBeTruthy();
    expect(document.body.textContent).toContain("Rendered Mermaid");
    expect(screen.getByRole("button", { name: "图表选项" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "展开图表" })).toBeTruthy();
    expect(container.querySelector('.md-mermaid-block')?.getAttribute('data-markdown-copy-text')).toBe('```mermaid\ngraph TD\n  A-->B\n```');
  });

  it("sanitizes Mermaid SVG before injecting it into the DOM", async () => {
    vi.mocked(mermaid.render).mockResolvedValueOnce({
      svg: [
        `<svg role="img">`,
        `<script>alert("x")</script>`,
        `<style>@import url("https://evil.example/x.css")</style>`,
        `<foreignObject><div>bad</div></foreignObject>`,
        `<a href="javascript:alert(1)"><text onclick="evil()">Safe Mermaid</text></a>`,
        `<rect style="fill:#eef2ff;stroke-width:1;position:fixed;background-image:url(https://evil.example/x.png)"/>`,
        `<marker id="safe-pointEnd"><path style="fill:none;stroke-width:1;stroke-linecap:round"/></marker>`,
        `<set attributeName="href" to="javascript:alert(1)"/>`,
        `</svg>`,
      ].join(""),
    });

    const { container } = render(
      <MarkdownRenderer content={"```mermaid\ngraph TD\n  A-->B\n```"} />,
    );

    await screen.findByRole("img", { name: "Mermaid 图表" });
    expect(container.querySelector(".md-mermaid svg")).toBeTruthy();
    expect(container.querySelector(".md-mermaid script")).toBeNull();
    expect(container.querySelector(".md-mermaid style")).toBeNull();
    expect(container.querySelector(".md-mermaid foreignObject")).toBeNull();
    expect(container.querySelector(".md-mermaid text")?.getAttribute("onclick")).toBeNull();
    expect(container.querySelector(".md-mermaid a")?.getAttribute("href")).toBeNull();
    expect(container.querySelector(".md-mermaid set")).toBeNull();
    expect(container.querySelector<SVGRectElement>(".md-mermaid rect")?.style.fill).toBe("rgb(238, 242, 255)");
    expect(container.querySelector<SVGRectElement>(".md-mermaid rect")?.style.position).toBe("");
    expect(container.querySelector<SVGRectElement>(".md-mermaid rect")?.style.backgroundImage).toBe("");
    expect(container.querySelector<SVGPathElement>(".md-mermaid marker path")?.style.fill).toBe("none");
    expect(container.querySelector<SVGPathElement>(".md-mermaid marker path")?.style.strokeLinecap).toBe("round");
    expect(document.body.textContent).toContain("Safe Mermaid");
    expect(document.body.textContent).not.toContain("bad");
  });

  it("preserves safe Mermaid theme CSS so diagram nodes keep their colors", async () => {
    vi.mocked(mermaid.render).mockResolvedValueOnce({
      svg: [
        `<svg role="img">`,
        `<style>.node rect { fill: #eef2ff; stroke: #334155; } .nodeLabel { color: #111827; }</style>`,
        `<g class="node"><rect width="40" height="20"/><text class="nodeLabel">Safe</text></g>`,
        `</svg>`,
      ].join(""),
    });

    const { container } = render(
      <MarkdownRenderer content={"```mermaid\ngraph TD\n  A-->B\n```"} />,
    );

    await screen.findByRole("img", { name: "Mermaid 图表" });
    expect(mermaid.initialize).toHaveBeenCalledWith(expect.objectContaining({
      theme: "base",
      suppressErrorRendering: true,
      htmlLabels: false,
      layout: "chatgpt-flowchart",
      flowchart: { htmlLabels: false, useMaxWidth: false },
    }));
    expect(container.querySelector(".md-mermaid style")?.textContent).toContain("fill: #eef2ff");
  });

  it("separates explicit chat palettes from computed accents and keeps muted arrows", async () => {
    const { mermaidThemeVariables } = await import("./MarkdownRenderer");
    const style = document.documentElement.style;
    const tokens = { "--accent-primary": "#a020b0", "--text-on-accent": "#fafafa", "--surface-base": "#f6f5f4", "--accent-border": "rgba(120, 40, 140, .3)", "--text-secondary": "rgba(20, 22, 24, .65)" };
    const previous = Object.fromEntries(Object.keys(tokens).map(token => [token, style.getPropertyValue(token)]));
    try {
      for (const [token, value] of Object.entries(tokens)) style.setProperty(token, value);
      const custom = mermaidThemeVariables("light");
      expect(custom).toMatchObject({ flowchartNodeColor: "#a020b0", flowchartDecisionColor: "#f6f5f4", flowchartTextColor: "#fafafa" });
      expect(custom.flowchartLineColor).toBe("rgba(120, 40, 140, 0.3)");
      expect(custom.lineColor).toBe("rgba(20, 22, 24, 0.65)");
      expect(mermaidThemeVariables("light", "default")).toMatchObject({ flowchartNodeColor: "#e5f3ff", flowchartDecisionColor: "#f5faff", flowchartTextColor: "#004f99", flowchartLineColor: "#cedbe5" });
      expect(mermaidThemeVariables("dark", "default")).toMatchObject({ flowchartNodeColor: "#00284d", flowchartDecisionColor: "#000e1a", flowchartTextColor: "#99ceff", flowchartLineColor: "#1a3e5f" });
    } finally {
      for (const [token, value] of Object.entries(previous)) value ? style.setProperty(token, value) : style.removeProperty(token);
    }
  });

  it("projects the resolved native accent and chart series into all Mermaid theme fields", async () => {
    const { mermaidThemeVariables } = await import("./MarkdownRenderer");
    const variables = {
      "--background": "#f9fafb", "--secondary": "rgba(10, 20, 30, .03)", "--foreground": "#102030",
      "--muted-foreground": "rgba(10, 20, 30, .5)", "--border": "rgba(10, 20, 30, .08)",
      "--accent": "#e5f3ff", "--accent-foreground": "#339cff", "--font-sans": "Native Sans",
      "--font-size-base": "14.5px", "--viz-series-1": "#339cff", "--viz-series-2": "#ee8844",
      "--viz-series-3": "#44aa66", "--viz-series-4": "#ee88aa", "--viz-series-5": "#8877ee", "--viz-series-6": "#44aaaa",
    };
    const theme = mermaidThemeVariables("light", undefined, variables);
    expect(theme).toMatchObject({ fontFamily: "Native Sans", fontSize: "14.5px", surfaceColor: "#f9fafb",
      primaryColor: "#e5f3ff", primaryBorderColor: "#339cff", flowchartNodeColor: "#e5f3ff",
      flowchartDecisionColor: "#f9fafb", flowchartTextColor: "#339cff", flowchartLineColor: "#339cff",
      secondaryBorderColor: "#ee8844", noteBorderColor: "#ee8844", critBorderColor: "#ee8844",
      cScale0: "#339cff", cScale6: "#339cff", pie12: "#44aaaa", fillType7: "#ee8844", git7: "#ee8844",
      taskBorderColor: "#339cff", doneTaskBorderColor: "rgba(10, 20, 30, 0.08)", quadrantTitleFill: "#102030" });
    expect(theme.lineColor).toBe("rgba(10, 20, 30, 0.5)");
    const property = "--mermaid-chart-color-2", previous = document.documentElement.style.getPropertyValue(property);
    try {
      document.documentElement.style.setProperty(property, "#aa44ee");
      expect(mermaidThemeVariables("light", undefined, variables)).toMatchObject({ cScale1: "#aa44ee", pie2: "#aa44ee",
        fillType1: "#aa44ee", git1: "#aa44ee", noteBorderColor: "#aa44ee", secondaryBorderColor: "#aa44ee" });
    } finally { previous ? document.documentElement.style.setProperty(property, previous) : document.documentElement.style.removeProperty(property); }
  });

  it("filters init theme CSS through top-level CSSStyleRule objects and rejects malformed directive schemas", async () => {
    const { renderMermaidDiagram, mermaidThemeVariables } = await import("./MarkdownRenderer");
    const descriptor = Object.getOwnPropertyDescriptor(CSSStyleSheet.prototype, "replaceSync");
    // jsdom has a real CSSOM parser but no constructable stylesheet replaceSync.
    if (!descriptor) Object.defineProperty(CSSStyleSheet.prototype, "replaceSync", { configurable: true, value: function (this: CSSStyleSheet, css: string) {
      const style = document.createElement("style");
      style.textContent = css;
      document.head.append(style);
      try { Object.defineProperty(this, "cssRules", { configurable: true, value: [...style.sheet!.cssRules] }); }
      finally { style.remove(); }
    } });
    const engine = { initialize: vi.fn(), registerLayoutLoaders: vi.fn(), render: vi.fn(async (_id: string, _source: string) => ({
      svg: '<svg viewBox="0 0 100 60"><text>CSS rules</text></svg>',
    })) } as unknown as typeof mermaid;
    const options = { theme: mermaidThemeVariables("light", "default"), resolvedTheme: "light" as const };
    const css = "/* authored comment */ .node.custom rect { fill: #aabbcc; stroke: rgb(10, 20, 30); opacity: .5 }\n"
      + "@media print { .node.nested rect { fill: #112233 } } @supports (display: grid) { .node.supported path { stroke: #334455 } }\n"
      + ".node.valid text { fill: rgba(1, 2, 3, .5) } .node.unsafe rect { fill: url(https://unsafe.example/x) }";
    try {
      const source = `%%{init: ${JSON.stringify({ theme: "base", themeCSS: css, themeVariables: { sequenceNumberColor: "#abc" } })}}%%\nflowchart TD\nA-->B`;
      expect(await renderMermaidDiagram(engine, { ...options, diagramId: "cssom-valid", source })).toContain("CSS rules");
      const sanitized = vi.mocked(engine.render).mock.calls.at(-1)![1];
      const init = JSON.parse(/^%%\{init: (.*)\}%%/.exec(sanitized)![1]);
      expect(init.themeVariables).toEqual({ sequenceNumberColor: "#abc" });
      expect(init.themeCSS).toContain(".node.custom rect{fill:rgb(170, 187, 204);stroke:rgb(10, 20, 30)}");
      expect(init.themeCSS).toContain(".node.valid text{fill:rgba(1, 2, 3, 0.5)}");
      expect(init.themeCSS).not.toMatch(/nested|supported|unsafe|opacity|comment/);
      const invalid = [
        { theme: "default", themeCSS: css }, { themeCSS: css, themeVariables: null }, { themeCSS: css, themeVariables: [] },
        { themeCSS: css, themeVariables: {} }, { themeCSS: css, themeVariables: { sequenceNumberColor: "red" } },
        { themeCSS: css, themeVariables: { sequenceNumberColor: "#abc", extra: true } },
        { themeCSS: false, themeVariables: { sequenceNumberColor: "#abc" } },
      ];
      for (const [index, directive] of invalid.entries()) {
        await renderMermaidDiagram(engine, { ...options, diagramId: `cssom-invalid-${index}`, source: `%%{init: ${JSON.stringify(directive)}}%%\nflowchart TD\nA-->B` });
        expect(vi.mocked(engine.render).mock.calls.at(-1)![1]).toBe("flowchart TD\nA-->B");
      }
      const calls = vi.mocked(engine.render).mock.calls.length;
      expect(await renderMermaidDiagram(engine, { ...options, diagramId: "cssom-security", source: "%%{init: {'securityLevel':'strict'}}%%\nflowchart TD\nA-->B" })).toBeNull();
      expect(vi.mocked(engine.render).mock.calls).toHaveLength(calls);
    } finally {
      if (descriptor) Object.defineProperty(CSSStyleSheet.prototype, "replaceSync", descriptor);
      else delete (CSSStyleSheet.prototype as unknown as { replaceSync?: unknown }).replaceSync;
    }
  });

  it.each(["light", "dark"] as const)("uses the native authored node class palette in %s while preserving transparent shapes", async resolvedTheme => {
    const { renderMermaidDiagram, mermaidThemeVariables } = await import("./MarkdownRenderer");
    const escape = vi.fn((value: string) => value);
    vi.stubGlobal("CSS", { escape, supports: () => true });
    const engine = { initialize: vi.fn(), registerLayoutLoaders: vi.fn(), render: vi.fn(async () => ({
      svg: '<svg viewBox="0 0 100 60"><style>.node rect{stroke-width:1px}</style><g class="node alpha-12 unrecognized"><rect fill="none" stroke="none"/><text>Palette</text></g></svg>',
    })) } as unknown as typeof mermaid;
    try {
      const diagramId = `node-palette-${resolvedTheme}`;
      const rendered = await renderMermaidDiagram(engine, { source: "flowchart TD\nA[Palette]:::alpha-12", diagramId,
        theme: mermaidThemeVariables(resolvedTheme, "default"), resolvedTheme });
      const svg = new DOMParser().parseFromString(rendered!, "image/svg+xml").documentElement;
      const styles = svg.querySelectorAll("style");
      expect(styles).toHaveLength(2);
      expect(styles[0].textContent).toContain(resolvedTheme === "light" ? "fill:#e2e2e2;stroke:#cccccc" : "fill:#3c3c3c;stroke:#545454");
      expect(styles[0].textContent).toContain(resolvedTheme === "light" ? "fill:#0d0d0d;color:#0d0d0d" : "fill:#ffffff;color:#ffffff");
      expect(styles[0].textContent).toContain('[fill="none"]:where(:not(.label *)) {fill:none}');
      expect(styles[0].textContent).toContain('[stroke="none"]:where(:not(.label *)) {stroke:none}');
      expect(styles[0].textContent).not.toContain("unrecognized");
      expect(escape).toHaveBeenCalledWith(diagramId);
      expect(svg.querySelector("rect")?.getAttribute("fill")).toBe("none");
    } finally { vi.unstubAllGlobals(); }
  });

  it("adapts authored dark node fills at 22 percent and leaves transparent fills intact", async () => {
    const { renderMermaidDiagram } = await import("./MarkdownRenderer");
    vi.stubGlobal("CSS", { supports: () => true, escape: (value: string) => value });
    const engine = { initialize: vi.fn(), registerLayoutLoaders: vi.fn(), render: vi.fn(async () => ({
      svg: '<svg viewBox="0 0 100 60"><g class="node"><rect class="label-container" style="fill:#fac864"/><text>Styled node</text></g>'
        + '<g class="node"><rect class="label-container" style="fill:transparent"/><text>Transparent node</text></g>'
        + '<rect class="unrelated" style="fill:#102030"/></svg>',
    })) } as unknown as typeof mermaid;
    try {
      const rendered = await renderMermaidDiagram(engine, { source: "flowchart TD\nA[Styled]", diagramId: "dark-authored-fill",
        theme: { surfaceColor: "#181818", textColor: "#dddddd" }, resolvedTheme: "dark" });
      const svg = new DOMParser().parseFromString(rendered!, "image/svg+xml").documentElement;
      const shapes = svg.querySelectorAll<SVGRectElement>(".label-container");
      expect(shapes[0].style.fill).toContain("22%");
      expect(shapes[0].style.fill).toBe("color-mix(in oklab, rgb(250, 200, 100) 22%, rgb(24, 24, 24))");
      expect(shapes[0].style.getPropertyPriority("fill")).toBe("important");
      expect(shapes[1].style.fill).toBe("transparent");
      expect([...svg.querySelectorAll<SVGTextElement>("text")].every(text => text.style.getPropertyPriority("fill") === "important")).toBe(true);
      expect(svg.querySelector<SVGRectElement>(".unrelated")?.style.fill).toBe("rgb(16, 32, 48)");
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([
    '<svg><style>.node rect{fill:red}</style><style>.node text{fill:black}</style></svg>',
    '<svg><g><style>.node rect{fill:red}</style></g></svg>',
    '<svg><style><g/></style></svg>',
  ])("rejects Mermaid output with a non-native style structure", async svg => {
    const { renderMermaidDiagram, mermaidThemeVariables } = await import("./MarkdownRenderer");
    const engine = { initialize: vi.fn(), registerLayoutLoaders: vi.fn(), render: vi.fn(async () => ({ svg })) } as unknown as typeof mermaid;
    expect(await renderMermaidDiagram(engine, { source: "flowchart TD\nA-->B", diagramId: `invalid-style-${svg.length}`,
      theme: mermaidThemeVariables("light", "default"), resolvedTheme: "light" })).toBeNull();
  });

  it("serializes initialize and render together and confines errors to their staging", async () => {
    const { renderMermaidDiagram, mermaidThemeVariables } = await import("./MarkdownRenderer");
    const calls: string[] = [], removed: Element[] = [];
    let finishFirst!: (value: { svg: string }) => void;
    const engine = { registerLayoutLoaders: vi.fn(), initialize: vi.fn(config => { calls.push(`init:${config.darkMode}`); }),
      render: vi.fn((id: string, _code: string, staging: HTMLElement) => {
        calls.push(`render:${id}`);
        expect(staging.parentElement).toBe(document.body);
        expect(staging.inert).toBe(true);
        expect(staging.getAttribute("aria-hidden")).toBe("true");
        expect(staging.style.visibility).toBe("hidden");
        const displaced = document.createElement("div");
        displaced.innerHTML = '<svg><text>Detached error</text></svg>';
        staging.append(displaced);
        displaced.remove();
        removed.push(displaced);
        if (id === "fifo-light") return new Promise<{ svg: string }>(resolve => { finishFirst = resolve; });
        return Promise.resolve({ svg: `<svg id="${id}" viewBox="0 0 40 60"><text>Owner B</text></svg>` });
      }),
    } as unknown as typeof mermaid;
    const first = renderMermaidDiagram(engine, { source: "flowchart TD\nA-->B", diagramId: "fifo-light", theme: mermaidThemeVariables("light", "default"), resolvedTheme: "light" });
    const second = renderMermaidDiagram(engine, { source: "sequenceDiagram\nA->>B:OK", diagramId: "fifo-dark", theme: mermaidThemeVariables("dark", "default"), resolvedTheme: "dark" });
    await waitFor(() => expect(calls).toEqual(["init:false", "render:fifo-light"]));
    finishFirst({ svg: '<svg viewBox="0 0 40 60"><text>Owner A</text></svg>' });
    expect(await first).toContain("Owner A");
    expect(await second).toContain("Owner B");
    expect(calls).toEqual(["init:false", "render:fifo-light", "init:true", "render:fifo-dark"]);
    expect(document.querySelector("[data-mermaid-render-staging]")).toBeNull();
    expect(removed.every(element => element.childNodes.length === 0)).toBe(true);
    const configurations = vi.mocked(engine.initialize).mock.calls;
    expect(configurations[0][0]).toMatchObject({ layout: "chatgpt-flowchart", securityLevel: "strict", suppressErrorRendering: true });
    expect(configurations[0][0]?.themeCSS).toContain("stroke-dasharray:2 2");
    expect(configurations[0][0]?.themeCSS).toContain("letter-spacing:-0.08px");
    expect(configurations[1][0]).toMatchObject({ layout: "elk", sequence: { useMaxWidth: false }, requirement: { useMaxWidth: false },
      mindmap: { useMaxWidth: false }, kanban: { useMaxWidth: false }, timeline: { useMaxWidth: false }, gitGraph: { useMaxWidth: false },
      c4: { useMaxWidth: false }, sankey: { useMaxWidth: false }, radar: { useMaxWidth: false } });
  });

  it("cleans real Mermaid parser failures and still renders another diagram without clearing an unrelated SVG", async () => {
    const actual = (await vi.importActual<typeof import("mermaid")>("mermaid")).default;
    const { renderMermaidDiagram, mermaidThemeVariables } = await import("./MarkdownRenderer");
    const survivor = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    survivor.id = "unrelated-owner-diagram";
    survivor.innerHTML = "<text>Unrelated owner</text>";
    document.body.append(survivor);
    const descriptor = Object.getOwnPropertyDescriptor(SVGElement.prototype, "getBBox");
    const lengthDescriptor = Object.getOwnPropertyDescriptor(SVGElement.prototype, "getComputedTextLength");
    Object.defineProperty(SVGElement.prototype, "getBBox", { configurable: true, value: function (this: SVGElement) {
      return { x: 0, y: 0, width: Number(this.getAttribute("width")) || (this.textContent?.length ?? 1) * 8, height: Number(this.getAttribute("height")) || 16 };
    } });
    Object.defineProperty(SVGElement.prototype, "getComputedTextLength", { configurable: true, value: function (this: SVGElement) { return (this.textContent?.length ?? 1) * 8; } });
    try {
      const options = { theme: mermaidThemeVariables("light", "default"), resolvedTheme: "light" as const };
      expect(await renderMermaidDiagram(actual, { ...options, diagramId: "actual-bad-1", source: "flowchart TD\nA[" })).toBeNull();
      const [bad, good] = await Promise.all([
        renderMermaidDiagram(actual, { ...options, diagramId: "actual-bad-2", source: "flowchart TD\nB{" }),
        renderMermaidDiagram(actual, { ...options, diagramId: "actual-good", source: "sequenceDiagram\nAlice->>Bob:OK" }),
      ]);
      expect(bad).toBeNull();
      expect(good).toContain("Alice");
      expect(document.querySelector("[data-mermaid-render-staging]")).toBeNull();
      expect(document.querySelector('[id^="actual-bad"], [id^="dactual-bad"], #actual-good, #dactual-good')).toBeNull();
      expect(survivor.isConnected).toBe(true);
      expect(survivor.textContent).toBe("Unrelated owner");
      expect(document.body.textContent).not.toContain("Syntax error");
    } finally {
      survivor.remove();
      descriptor ? Object.defineProperty(SVGElement.prototype, "getBBox", descriptor) : delete (SVGElement.prototype as unknown as { getBBox?: unknown }).getBBox;
      lengthDescriptor ? Object.defineProperty(SVGElement.prototype, "getComputedTextLength", lengthDescriptor) : delete (SVGElement.prototype as unknown as { getComputedTextLength?: unknown }).getComputedTextLength;
    }
  });

  it("retains code actions after failure and hides broken diagram controls on fallback", async () => {
    vi.mocked(mermaid.render).mockRejectedValueOnce(new Error("Invalid graph"));
    const copy = vi.spyOn(await import("../../lib/clipboard"), "copyText").mockResolvedValue(true);
    const source = "flowchart TD\nA[";
    try {
      const view = render(<MarkdownRenderer content={`\`\`\`mermaid\n${source}\n\`\`\``} />);
      await waitFor(() => {
        expect(view.container.querySelector("pre")?.getAttribute("data-markdown-copy-text")).toBe(source);
      });
      // FE8-06: failed Mermaid fallback must NOT overlay broken diagram controls on CodeBlockFrame.
      expect(screen.queryByRole("button", { name: "图表选项" })).toBeNull();
      expect(screen.queryByRole("button", { name: "展开图表" })).toBeNull();
      expect(view.container.querySelector(".md-mermaid-controls")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "复制代码" }));
      expect(copy).toHaveBeenCalled();
      expect(await screen.findByRole("button", { name: "已复制" })).toBeTruthy();
    } finally { copy.mockRestore(); }
  });

  it("applies TRyd's node, branch-label and open-arrow transforms inside an isolated ELK measurement root", async () => {
    const { renderMermaidDiagram, mermaidThemeVariables } = await import("./MarkdownRenderer");
    const layouts = (await import("@mermaid-js/layout-elk")).default;
    const { select } = await import("d3");
    const holder = document.createElement("div");
    holder.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg"><defs><marker id="contract-pointEnd"><path/></marker><marker id="contract-pointStart"><path/></marker></defs></svg>';
    document.body.append(holder);
    const svg = holder.querySelector("svg")!;
    const labelParent = document.createElementNS(svg.namespaceURI, "g"), label = document.createElementNS(svg.namespaceURI, "g");
    label.innerHTML = '<rect class="background" style="stroke:red"/><text>Yes</text>';
    labelParent.append(label);
    svg.append(labelParent);
    Object.defineProperty(label.querySelector("text"), "getBBox", { value: () => ({ x: 0, y: 0, width: 40, height: 18 }) });
    Object.defineProperty(label, "getBBox", { value: () => ({ x: -12, y: -4, width: 64, height: 26 }) });
    const nodes = [{ id: "A", shape: "rect", height: 20 }, { id: "Q", shape: "diamond", height: 10 }, { id: "group", shape: "rect", height: 20, isGroup: true }];
    const edge = { label: "Yes", points: [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 100, y: 0 }], arrowTypeStart: "arrow_point", arrowTypeEnd: "arrow_point" };
    const insertEdge = vi.fn((_element: unknown, _edge: { points: { x: number; y: number }[] }, ..._rest: unknown[]) => ({ updatedPath: null, originalPath: null }));
    const helpers = { insertMarkers: vi.fn(), insertEdge, insertEdgeLabel: vi.fn(async () => label) } as unknown as import("mermaid").InternalHelpers;
    const loader = vi.spyOn(layouts.find(layout => layout.name === "elk")!, "loader").mockResolvedValue({ render: async (_data, selection, wrapped) => {
      expect(selection.node()?.getRootNode()).toBeInstanceOf(ShadowRoot);
      wrapped.insertMarkers(selection, ["point"], "flowchart", "contract");
      wrapped.insertEdge(selection, edge, {}, "flowchart", {}, {}, "contract");
      await wrapped.insertEdgeLabel(selection, edge);
    } });
    const engine = { registerLayoutLoaders: vi.fn(), initialize: vi.fn(), render: vi.fn(async () => ({ svg: '<svg viewBox="0 0 40 60"><text>registered</text></svg>' })) } as unknown as typeof mermaid;
    try {
      await renderMermaidDiagram(engine, { source: "flowchart TD\nA-->Q", diagramId: "layout-contract", theme: mermaidThemeVariables("light", "default"), resolvedTheme: "light" });
      const definitions = vi.mocked(engine.registerLayoutLoaders).mock.calls[0][0];
      const custom = await definitions.find(layout => layout.name === "chatgpt-flowchart")!.loader();
      await custom.render({ nodes } as unknown as import("mermaid").LayoutData, select(svg) as unknown as import("mermaid").SVG, helpers, { algorithm: "elk.layered" });
      expect(nodes[0]).toMatchObject({ shape: "rect", padding: 16, labelPaddingX: 36, height: 60 });
      expect(nodes[1]).toMatchObject({ shape: "rect", cssClasses: " mermaid-decision", padding: 16, labelPaddingX: 36, height: 60 });
      expect(nodes[2]).toEqual({ id: "group", shape: "rect", height: 20, isGroup: true });
      expect(insertEdge.mock.calls[0][1].points).toEqual([{ x: 8, y: 0 }, { x: 50, y: 0 }, { x: 92, y: 0 }]);
      expect(edge.points).toEqual([{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 100, y: 0 }]);
      expect(label.querySelector("rect")?.getAttribute("width")).toBe("64");
      expect(label.querySelector("rect")?.getAttribute("height")).toBe("26");
      expect(label.querySelector("rect")?.getAttribute("x")).toBe("-12");
      expect(labelParent.getAttribute("transform")).toBe("translate(-20,-9)");
      expect(svg.querySelector("marker")?.getAttribute("viewBox")).toBe("-5 -5 10 10");
      expect(svg.querySelector("marker")?.getAttribute("markerWidth")).toBe("10");
      expect(svg.querySelector<SVGPathElement>("marker path")?.style.fill).toBe("none");
      expect(svg.querySelector<SVGPathElement>("marker path")?.style.strokeWidth).toBe("1");
      expect(svg.querySelector("marker path")?.getAttribute("d")).toMatch(/^M 0 0 L 4 0 M /);
      expect(svg.parentElement).toBe(holder);
      expect(holder.children).toHaveLength(1);
    } finally { loader.mockRestore(); holder.remove(); }
  });

  it("copies original Mermaid code, opens a zoomable preview, exports 2x PNG bytes and returns focus", async () => {
    const copy = vi.spyOn(await import("../../lib/clipboard"), "copyText").mockResolvedValue(true);
    const save = vi.spyOn(await import("../../lib/save-blob"), "saveBlobFile").mockResolvedValue(false);
    const toast = vi.spyOn(await import("../../overlays/ToastContainer"), "pushToast");
    const images: { src: string; naturalWidth: number; naturalHeight: number }[] = [], canvases: HTMLCanvasElement[] = [];
    vi.stubGlobal("Image", class {
      src = ""; naturalWidth = 100; naturalHeight = 80;
      constructor() { images.push(this); }
      async decode() {
        const markup = decodeURIComponent(this.src.slice(this.src.indexOf(",") + 1));
        const box = new DOMParser().parseFromString(markup, "image/svg+xml").documentElement.getAttribute("viewBox")!.split(" ").map(Number);
        this.naturalWidth = box[2]; this.naturalHeight = box[3];
      }
    });
    const context = { fillStyle: "", fillRect: vi.fn(), drawImage: vi.fn() };
    const canvasContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
      canvases.push(this);
      return context as unknown as CanvasRenderingContext2D;
    });
    const dataUrl = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,AAECAw==");
    const originalBounds = HTMLElement.prototype.getBoundingClientRect;
    const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === "mermaid-preview-viewport") return { x: 0, y: 0, left: 0, top: 0, right: 400, bottom: 200, width: 400, height: 200, toJSON() {} };
      if (this.classList.contains("md-mermaid-preview-svg")) {
        const width = Number.parseFloat(this.style.width) || 100, height = Number.parseFloat(this.style.height) || 80;
        return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: height, width, height, toJSON() {} };
      }
      return originalBounds.call(this);
    });
    const code = "flowchart TD\nA[保存订单] --> B[完成]";
    vi.mocked(mermaid.render).mockResolvedValueOnce({ svg: '<svg viewBox="0 0 100 80"><text>保存订单</text></svg>' });
    try {
      render(<MarkdownRenderer content={`\`\`\`mermaid\n${code}\n\`\`\``} />);
      await screen.findByRole("img", { name: "Mermaid 图表" });
      fireEvent.click(screen.getByRole("button", { name: "图表选项" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "复制为代码" }));
      expect(copy).toHaveBeenCalledWith(code, "代码");
      const expand = screen.getByRole("button", { name: "展开图表" });
      expand.focus();
      fireEvent.click(expand);
      const dialog = await screen.findByRole("dialog", { name: "图表预览" });
      const content = dialog.querySelector<HTMLElement>(".md-mermaid-preview-svg")!;
      expect(dialog.querySelector(".md-mermaid-preview-card")).toBeTruthy();
      await waitFor(() => expect(content.getAttribute("data-zoom-percent")).toBe("100"));
      fireEvent.click(screen.getByRole("button", { name: "放大图像" }));
      expect(content.getAttribute("data-zoom-percent")).toBe("110");
      expect(content.style.width).toBe("110px");
      const download = dialog.querySelector<HTMLButtonElement>('button[aria-label="下载图像"]')!;
      fireEvent.click(download);
      await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
      expect(save.mock.calls[0][1]).toBe("mermaid-diagram.png");
      expect(save.mock.calls[0][0].type).toBe("image/png");
      const bytes = await new Promise<ArrayBuffer>(resolve => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.readAsArrayBuffer(save.mock.calls[0][0]);
      });
      expect([...new Uint8Array(bytes)]).toEqual([0, 1, 2, 3]);
      expect(canvases[0].width).toBe(200);
      expect(canvases[0].height).toBe(160);
      expect(context.fillRect).toHaveBeenCalledWith(0, 0, 200, 160);
      expect(context.drawImage).toHaveBeenCalledWith(images[0], 0, 0, 200, 160);
      expect(toast).not.toHaveBeenCalled();
      save.mockRejectedValueOnce(new Error("disk unavailable"));
      fireEvent.click(download);
      await waitFor(() => expect(toast).toHaveBeenCalledWith("无法下载预览", "error"));
      fireEvent.keyDown(dialog, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "图表预览" })).toBeNull());
      expect(document.activeElement).toBe(expand);
    } finally {
      copy.mockRestore(); save.mockRestore(); toast.mockRestore(); canvasContext.mockRestore(); dataUrl.mockRestore(); bounds.mockRestore(); vi.unstubAllGlobals();
    }
  });

  it("uses Ctrl wheel and native window zoom, resets to adaptive fit, and continues single-touch pan after a pinch", async () => {
    const { dispatchImagePreviewZoomCommand } = await import("../../lib/image-preview-zoom");
    const observers: ResizeObserverCallback[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) { observers.push(callback); }
      observe() {} unobserve() {} disconnect() {}
    });
    let width = 400, height = 200;
    const originalBounds = HTMLElement.prototype.getBoundingClientRect;
    const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === "mermaid-preview-viewport") return new DOMRect(0, 0, width, height);
      if (this.classList.contains("md-mermaid-preview-svg")) return new DOMRect(0, 0,
        (Number.parseFloat(this.style.width) || 100) * 2, (Number.parseFloat(this.style.height) || 80) * 2);
      return originalBounds.call(this);
    });
    const pointer = (target: Element, type: string, pointerId: number, clientX: number, clientY: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { pointerType: "touch", pointerId, clientX, clientY });
      fireEvent(target, event);
    };
    vi.mocked(mermaid.render).mockResolvedValueOnce({ svg: '<svg viewBox="0 0 100 80"><text>Gesture diagram</text></svg>' });
    const view = render(<MarkdownRenderer content={"```mermaid\nflowchart TD\nGESTURE_A-->GESTURE_B\n```"} />);
    try {
      await screen.findByRole("img", { name: "Mermaid 图表" });
      fireEvent.click(screen.getByRole("button", { name: "展开图表" }));
      const dialog = await screen.findByRole("dialog", { name: "图表预览" });
      const content = dialog.querySelector<HTMLElement>(".md-mermaid-preview-svg")!;
      const area = screen.getByTestId("mermaid-preview-viewport");
      Object.defineProperty(area, "currentCSSZoom", { configurable: true, value: 2 });
      await waitFor(() => expect(content.getAttribute("data-zoom-percent")).toBe("100"));
      expect(within(dialog).getAllByRole("button").map(button => button.getAttribute("aria-label")))
        .toEqual(["下载图像", "关闭图表预览", "缩小图像", "放大图像"]);
      expect(dialog.querySelector(".mc-image-view-dialog-zoom-value")?.tagName).toBe("DIV");
      fireEvent.wheel(area, { metaKey: true, deltaY: -100 });
      expect(content.getAttribute("data-zoom-percent")).toBe("100");
      fireEvent.wheel(area, { ctrlKey: true, deltaY: -200 * Math.log(2), clientX: 50, clientY: 40 });
      expect(Number(content.getAttribute("data-zoom-percent"))).toBeCloseTo(200);
      expect(area.scrollLeft).toBeCloseTo(25);
      expect(area.scrollTop).toBeCloseTo(20);
      area.scrollLeft = 44; area.scrollTop = 55;
      act(() => dispatchImagePreviewZoomCommand({ type: "reset-zoom" }));
      expect(content.getAttribute("data-zoom-percent")).toBe("100");
      expect(area.scrollLeft).toBe(0); expect(area.scrollTop).toBe(0);
      width = 80; height = 40;
      act(() => { observers.forEach(callback => callback([], {} as ResizeObserver)); });
      expect(content.getAttribute("data-zoom-percent")).toBe("25");
      expect(content.style.width).toBe("25px");
      width = 400; height = 200;
      act(() => { observers.forEach(callback => callback([], {} as ResizeObserver)); });
      expect(content.getAttribute("data-zoom-percent")).toBe("100");
      pointer(content, "pointerdown", 1, 100, 100);
      pointer(content, "pointerdown", 2, 200, 100);
      pointer(area, "pointermove", 2, 300, 100);
      expect(content.getAttribute("data-zoom-percent")).toBe("200");
      const scrollLeft = area.scrollLeft, scrollTop = area.scrollTop;
      pointer(area, "pointerup", 2, 300, 100);
      pointer(area, "pointermove", 1, 120, 80);
      expect(area.scrollLeft).toBe(scrollLeft - 20);
      expect(area.scrollTop).toBe(scrollTop + 20);
      pointer(area, "pointercancel", 1, 120, 80);
    } finally { view.unmount(); bounds.mockRestore(); vi.unstubAllGlobals(); }
  });

  it("preserves authored slash-separated text as inline code", () => {
    const { container } = render(
      <MarkdownRenderer content={"可以按 `国内 / 国际 / 财经 / 科技` 展开。"} />,
    );

    expect(container.querySelector(".md-inline-option-list")).toBeNull();
    expect(container.querySelector('code[data-markdown-copy="inline-code"]')?.textContent).toBe("国内 / 国际 / 财经 / 科技");
  });

  it("preserves Unicode words and timestamps inside authored backticks", () => {
    const { container } = render(
      <MarkdownRenderer content={"我会核实 `豆包` 在 `2026-06-26 01:24 CST` 的价格。"} />,
    );

    expect([...container.querySelectorAll("code")].map(code => code.textContent)).toEqual(["豆包", "2026-06-26 01:24 CST"]);
    expect(container.querySelectorAll(".md-inline-code-prose")).toHaveLength(0);
    expect(screen.getByText(/豆包/)).toBeTruthy();
    expect(screen.getByText(/2026-06-26 01:24 CST/)).toBeTruthy();
  });

  it("keeps real inline code as code", () => {
    const { container } = render(<MarkdownRenderer content={"Use `const value = 1` here."} />);

    expect(container.querySelector("code")?.textContent).toBe("const value = 1");
    expect(container.querySelector(".md-inline-option-list")).toBeNull();
    expect(container.querySelector(".md-file-link-icon")).toBeNull();
  });

  it("turns bare file references with line numbers into editor links", () => {
    const originalOpenEditorFile = useAppStore.getState().openEditorFile;
    const openEditorFile = vi.fn();
    useAppStore.setState({ openEditorFile });

    try {
      render(<MarkdownRenderer content={"Check frontend/src.v2/model/transformer.ts:42:7 before training."} knownFilePaths={["frontend/src.v2/model/transformer.ts"]} />);

      fireEvent.click(screen.getByRole("button", { name: "frontend/src.v2/model/transformer.ts:42:7" }));

      expect(openEditorFile).toHaveBeenCalledWith(
        "frontend/src.v2/model/transformer.ts",
        undefined,
        { line: 42, column: 7 },
      );
      expect(screen.getByRole("button", { name: "frontend/src.v2/model/transformer.ts:42:7" }).className).toContain("md-file-chip");
    } finally {
      useAppStore.setState({ openEditorFile: originalOpenEditorFile });
    }
  });

  it("keeps unverified file names as prose instead of opening a missing editor tab", () => {
    const content = "项目内未找到 .minicode/INSTRUCTIONS.md；请查看 `missing.md`。";
    const { container } = render(<MarkdownRenderer content={content} knownFilePaths={["项目内容概览.md"]} />);
    expect(container.textContent).toContain(".minicode/INSTRUCTIONS.md");
    expect(screen.queryByRole("button", { name: ".minicode/INSTRUCTIONS.md" })).toBeNull();
    expect(screen.queryByRole("button", { name: "missing.md" })).toBeNull();
    expect(screen.getByText("missing.md", { selector: "code" })).toBeTruthy();
  });

  it.each(["[file](calculator.py)", "[file](C:/side-project/calculator.py)"])(
    "keeps a side-chat file bound to its owner after the main workspace changes: %s",
    async (content) => {
      const original = useAppStore.getState().openEditorFile;
      const openEditorFile = vi.fn();
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async input => new Response(JSON.stringify(
        new URL(String(input)).pathname.endsWith("git/branches") ? { is_git_repo: false, branches: [], commits: [] }
          : { path: "calculator.py", content: "return a + b", media_type: "text/x-python", kind: "text" }), { headers: { "content-type": "application/json" } }));
      useAppStore.setState({ workingDirectory: "C:/main-project", conversationId: "main-owner", openEditorFile, isConnected: true,
        workspaceFileTabs: [], pendingConversationSwitchId: null, pendingWorkspaceFileTabId: null, draft: "main unsent draft",
        editorTabs: [{ id: "main-editor", path: "C:/main-project/unsaved.ts", content: "unsaved main editor", original: "saved", loading: false }],
        conversations: [{ id: "main-owner", title: "Main", updatedAt: "", executionCwd: "C:/main-project" },
          { id: "side-owner", title: "Side", updatedAt: "", conversationType: "side_chat", executionCwd: "C:/side-project" }] });
      try {
        render(<MarkdownRenderer content={content} workspaceRoot="C:/side-project" conversationId="side-owner" />);
        fireEvent.click(screen.getByRole("button", { name: "file" }));
        expect(openEditorFile).not.toHaveBeenCalled();
        const tab = useAppStore.getState().workspaceFileTabs[0];
        expect(tab).toMatchObject({ path: "calculator.py", owner: { scopeId: "conversation:side-owner", conversationId: "side-owner", executionCwd: "C:/side-project", browserRoot: "C:/side-project" } });
        expect(fetchMock).not.toHaveBeenCalled();
        const viewer = render(<FileViewerPanel tabId={tab.id} />);
        await waitFor(() => expect(viewer.container.querySelector(".mc-file-viewer-render-scope")!.shadowRoot!.querySelector("code")!.textContent).toBe("return a + b"));
        const request = fetchMock.mock.calls.find(call => new URL(String(call[0])).pathname.endsWith("browser-preview"))!;
        const url = new URL(String(request[0]));
        expect(Object.fromEntries(url.searchParams)).toMatchObject({ session_id: "session-markdown", conversation_id: "side-owner", execution_cwd: "C:/side-project", path: "calculator.py" });
        expect(useAppStore.getState()).toMatchObject({ conversationId: "main-owner", workingDirectory: "C:/main-project", draft: "main unsent draft" });
        expect(useAppStore.getState().editorTabs[0].content).toBe("unsaved main editor");
      } finally {
        fetchMock.mockRestore();
        useAppStore.setState({ openEditorFile: original });
      }
    },
  );

  it("resolves side-chat images in their own workspace", () => {
    useAppStore.setState({ workingDirectory: "C:/main-project", conversationId: "main-owner" });
    render(<MarkdownRenderer content="![plot](output/plot.png)" workspaceRoot="C:/side-project" conversationId="side-owner" />);
    expect(screen.getByRole("img", { name: "plot" }).getAttribute("src")).toContain(encodeURIComponent("C:/side-project"));
  });

  it.each(["。", "，", "；", "：", "！", "？", ",", ";", "!", "?"])(
    "keeps prose separated by %s outside a bare file reference",
    (separator) => {
      const original = useAppStore.getState().openEditorFile;
      const openEditorFile = vi.fn();
      useAppStore.setState({ openEditorFile });
      try {
        const { container } = render(<MarkdownRenderer content={`任务完成${separator}资料/calculator.py:2 已修复。`} knownFilePaths={["资料/calculator.py"]} />);
        fireEvent.click(screen.getByRole("button", { name: "资料/calculator.py:2" }));
        expect(openEditorFile).toHaveBeenCalledWith("资料/calculator.py", undefined, { line: 2, column: undefined });
        expect(container.textContent).toContain(`任务完成${separator}`);
      } finally {
        useAppStore.setState({ openEditorFile: original });
      }
    },
  );

  it("keeps punctuation in explicitly quoted file names", () => {
    const original = useAppStore.getState().openEditorFile;
    const openEditorFile = vi.fn();
    useAppStore.setState({ openEditorFile });
    try {
      render(<MarkdownRenderer content={"读取 `任务完成。calculator.py:2`。"} knownFilePaths={["任务完成。calculator.py"]} />);
      fireEvent.click(screen.getByRole("button", { name: "任务完成。calculator.py:2" }));
      expect(openEditorFile).toHaveBeenCalledWith("任务完成。calculator.py", undefined, { line: 2, column: undefined });
    } finally {
      useAppStore.setState({ openEditorFile: original });
    }
  });

  it("turns bare file references without line numbers into editor chips", () => {
    const originalOpenEditorFile = useAppStore.getState().openEditorFile;
    const openEditorFile = vi.fn();
    useAppStore.setState({ openEditorFile });

    try {
      render(
        <MarkdownRenderer
          content={[
            "几个关键文件：",
            "",
            "- backend/agent/loop.py：主循环。",
            "- backend/agent/loop_process_events.py：事件整理。",
          ].join("\n")}
          knownFilePaths={["backend/agent/loop.py", "backend/agent/loop_process_events.py"]}
        />,
      );

      const first = screen.getByRole("button", { name: "backend/agent/loop.py" });
      const second = screen.getByRole("button", { name: "backend/agent/loop_process_events.py" });
      expect(first.className).toContain("md-file-chip");
      expect(second.className).toContain("md-file-chip");

      fireEvent.click(first);

      expect(openEditorFile).toHaveBeenCalledWith(
        "backend/agent/loop.py",
        undefined,
        { line: undefined, column: undefined },
      );
    } finally {
      useAppStore.setState({ openEditorFile: originalOpenEditorFile });
    }
  });

  it("renders inline-code file references as editor chips", () => {
    const originalOpenEditorFile = useAppStore.getState().openEditorFile;
    const openEditorFile = vi.fn();
    useAppStore.setState({ openEditorFile });

    try {
      render(<MarkdownRenderer content={"- `backend/main.py`, `backend/bootstrap/app.py`：启动入口。"} knownFilePaths={["backend/main.py", "backend/bootstrap/app.py"]} />);

      const chip = screen.getByRole("button", { name: "backend/main.py" });
      expect(chip.className).toContain("md-file-chip");
      expect(document.querySelector("code")).toBeNull();

      fireEvent.click(chip);

      expect(openEditorFile).toHaveBeenCalledWith(
        "backend/main.py",
        undefined,
        { line: undefined, column: undefined },
      );
    } finally {
      useAppStore.setState({ openEditorFile: originalOpenEditorFile });
    }
  });

  it("preserves inline code appearance while keeping known file targets actionable", () => {
    render(<MarkdownRenderer content={"Open `frontend/src.v2/chat/noticeEvents.ts` and `README.md`."} knownFilePaths={["frontend/src.v2/chat/noticeEvents.ts", "README.md"]} />);

    const tsChip = screen.getByRole("button", { name: "frontend/src.v2/chat/noticeEvents.ts" });
    const mdChip = screen.getByRole("button", { name: "README.md" });
    expect(tsChip.getAttribute("data-ext")).toBe("ts");
    expect(mdChip.getAttribute("data-ext")).toBe("md");
    expect(tsChip.getAttribute("data-presentation")).toBe("code");
    expect(tsChip.querySelector('svg.md-file-link-icon[data-file-kind="code"]')).toBeTruthy();
    expect(mdChip.getAttribute("data-presentation")).toBe("code");
    expect(mdChip.querySelector('svg.md-file-link-icon[data-file-kind="document"]')).toBeTruthy();
    expect(tsChip.querySelector(".md-file-chip-name")?.textContent).toBe("noticeEvents.ts");
  });

  it("keeps file line labels in the same inline reference", () => {
    render(<MarkdownRenderer content={"[noticeEvents.ts (line 35)](frontend/src.v2/chat/noticeEvents.ts)"} />);

    const chip = screen.getByRole("button", { name: "noticeEvents.ts (line 35)" });
    expect(chip.querySelector(".md-file-chip-name")?.textContent).toBe("noticeEvents.ts");
    expect(chip.querySelector(".md-file-chip-meta")?.textContent).toBe("(line 35)");
    expect(chip.querySelector(".md-file-chip-label")?.textContent).toBe("noticeEvents.ts (line 35)");
  });

  it("renders localhost workspace file markdown links as editor chips", () => {
    const originalOpenEditorFile = useAppStore.getState().openEditorFile;
    const originalWorkingDirectory = useAppStore.getState().workingDirectory;
    const openEditorFile = vi.fn();
    useAppStore.setState({
      openEditorFile,
      workingDirectory: "C:/Desktop/MiniCode",
    });

    try {
      render(
        <MarkdownRenderer content={`- [backend/agent/loop.py](${window.location.origin}/C:/Desktop/MiniCode/backend/agent/loop.py)：主循环。`} />,
      );

      const chip = screen.getByRole("button", { name: "backend/agent/loop.py" });
      expect(chip.className).toContain("md-file-chip");
      expect(chip.getAttribute("title")).toBe("C:/Desktop/MiniCode/backend/agent/loop.py");
      expect(document.querySelector('a[href*="backend/agent/loop.py"]')).toBeNull();

      fireEvent.click(chip);

      expect(openEditorFile).toHaveBeenCalledWith(
        "C:/Desktop/MiniCode/backend/agent/loop.py",
        undefined,
        { line: undefined, column: undefined },
      );
    } finally {
      act(() => useAppStore.setState({
        openEditorFile: originalOpenEditorFile,
        workingDirectory: originalWorkingDirectory,
      }));
    }
  });

  it("renders root-relative localhost file links as workspace editor chips", () => {
    const originalOpenEditorFile = useAppStore.getState().openEditorFile;
    const originalWorkingDirectory = useAppStore.getState().workingDirectory;
    const openEditorFile = vi.fn();
    useAppStore.setState({
      openEditorFile,
      workingDirectory: "C:/Desktop/MiniCode",
    });

    try {
      render(
        <MarkdownRenderer content={`[backend/agent/loop.py](${window.location.origin}/backend/agent/loop.py), 继续。`} />,
      );

      const chip = screen.getByRole("button", { name: "backend/agent/loop.py" });
      expect(chip.className).toContain("md-file-chip");
      expect(document.querySelector('a[href*="backend/agent/loop.py"]')).toBeNull();

      fireEvent.click(chip);

      expect(openEditorFile).toHaveBeenCalledWith(
        "backend/agent/loop.py",
        undefined,
        { line: undefined, column: undefined },
      );
    } finally {
      act(() => useAppStore.setState({
        openEditorFile: originalOpenEditorFile,
        workingDirectory: originalWorkingDirectory,
      }));
    }
  });

  it("renders localhost workspace paths marked as directories as revealable folder chips", () => {
    const originalRequestFileTreeReveal = useAppStore.getState().requestFileTreeReveal;
    const originalWorkingDirectory = useAppStore.getState().workingDirectory;
    const requestFileTreeReveal = vi.fn();
    useAppStore.setState({
      requestFileTreeReveal,
      workingDirectory: "C:/Desktop/MiniCode",
    });

    try {
      render(
        <MarkdownRenderer content={`- [backend](${window.location.origin}/C:/Desktop/MiniCode/backend/)：后端。`} />,
      );

      const chip = screen.getByRole("button", { name: "backend" });
      expect(chip.className).toContain("md-folder-chip");
      expect(chip.querySelector(".md-folder-chip-icon")).toBeTruthy();

      fireEvent.click(chip);

      expect(requestFileTreeReveal).toHaveBeenCalledWith("C:/Desktop/MiniCode/backend", "folder");
      expect(document.querySelector('a[href*="backend"]')).toBeNull();
    } finally {
      act(() => useAppStore.setState({
        requestFileTreeReveal: originalRequestFileTreeReveal,
        workingDirectory: originalWorkingDirectory,
      }));
    }
  });

  it("opens another localhost port as a web page even when its path resembles a workspace folder or file", () => {
    useAppStore.setState({ conversationId: "conv-local-web", workingDirectory: "C:/Desktop/MiniCode" });
    const requests: string[] = [];
    const unsubscribe = subscribeBrowserRequests((request) => requests.push(request.url));
    const origin = "http://localhost:53821";
    render(<MarkdownRenderer content={`[Dashboard](${origin}/dashboard) and [Report](${origin}/report.pdf)`} />);

    expect(screen.queryByRole("button", { name: "Dashboard" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Report" })).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "Dashboard" }));
    fireEvent.click(screen.getByRole("link", { name: "Report" }));

    expect(requests).toEqual([`${origin}/dashboard`, `${origin}/report.pdf`]);
    unsubscribe();
  });

  it("uses the configured API origin for workspace raw links", () => {
    const workspaceRoot = "C:/Desktop/MiniCode";
    useAppStore.setState({ conversationId: "conv-raw-link", workingDirectory: workspaceRoot });
    const raw = workspaceRawResourceUrlWithToken("docs/report.pdf", workspaceRoot);
    const other = "http://localhost:53821/api/workspace/raw?path=docs%2Freport.pdf";
    render(<MarkdownRenderer content={`[Local report](${raw}) and [Other service](${other})`} />);

    expect(screen.getByRole("button", { name: "Local report" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Other service" })).toBeTruthy();
  });

  it("opens action-style Markdown file links instead of revealing a made-up folder", () => {
    const root = "C:/Desktop/harness测试";
    const original = useAppStore.getState();
    const openEditorFile = vi.fn();
    const requestFileTreeReveal = vi.fn();
    useAppStore.setState({ workingDirectory: root, openEditorFile, requestFileTreeReveal });

    try {
      render(
        <MarkdownRenderer
          content="[打开《项目内容概览.md》](下载/打开《项目内容概览.md》)"
          knownFilePaths={[`${root}/项目内容概览.md`]}
        />,
      );
      const chip = screen.getByRole("button", { name: "打开《项目内容概览.md》" });
      expect(chip.className).toContain("md-file-chip");
      expect(chip.className).not.toContain("md-folder-chip");
      fireEvent.click(chip);
      expect(openEditorFile).toHaveBeenCalledWith(
        `${root}/项目内容概览.md`, undefined, { line: undefined, column: undefined },
      );
      expect(requestFileTreeReveal).not.toHaveBeenCalled();
    } finally {
      act(() => useAppStore.setState({
        workingDirectory: original.workingDirectory,
        openEditorFile: original.openEditorFile,
        requestFileTreeReveal: original.requestFileTreeReveal,
      }));
    }
  });

  it("renders generated PDF links as files instead of folders", () => {
    const originalWorkingDirectory = useAppStore.getState().workingDirectory;
    useAppStore.setState({ workingDirectory: "C:/Desktop/MiniCode" });

    try {
      render(
        <MarkdownRenderer content={"[report.pdf](C:\\Desktop\\MiniCode\\outputs\\report.pdf)"} />,
      );

      const chip = screen.getByRole("button", { name: "report.pdf" });
      expect(chip.getAttribute("data-ext")).toBe("pdf");
      expect(chip.getAttribute("data-kind")).not.toBe("folder");
      expect(chip.querySelector(".md-file-link-icon")).toBeTruthy();
      expect(chip.querySelector('.md-file-link-icon[data-source-icon="pdf"]')).toBeTruthy();

      fireEvent.click(chip);
      expect(openPathMock).not.toHaveBeenCalled();
      const tab = useAppStore.getState().workspaceFileTabs[0];
      expect(tab).toMatchObject({ title: "report.pdf", path: "outputs/report.pdf", owner: {
        scopeId: "home:C:/Desktop/MiniCode", conversationId: null, executionCwd: "C:/Desktop/MiniCode", browserRoot: "C:/Desktop/MiniCode" } });
      expect(useAppStore.getState().rightStackTab).toBe(`file:${tab.id}`);

      fireEvent.contextMenu(chip, { clientX: 20, clientY: 20 });
      fireEvent.click(screen.getByText("在资源管理器中显示"));
      expect(revealPathMock).toHaveBeenCalledWith("C:/Desktop/MiniCode/outputs/report.pdf");
    } finally {
      act(() => useAppStore.setState({ workingDirectory: originalWorkingDirectory }));
    }
  });

  it("preserves the full Windows path for generated file links", () => {
    useAppStore.setState({ workingDirectory: "C:/Desktop/MiniCode" });
    render(
      <MarkdownRenderer content={"[WorldCup2026_Semifinal.pdf](C:\\Desktop\\MiniCode\\desktop\\release\\win-unpacked\\resources\\WorldCup2026_Semifinal.pdf)"} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "WorldCup2026_Semifinal.pdf" }));
    expect(openPathMock).not.toHaveBeenCalled();
    const tab = useAppStore.getState().workspaceFileTabs[0];
    expect(tab.title).toBe("WorldCup2026_Semifinal.pdf");
    expect(workspaceFileAbsolutePath(tab.owner, tab.path)).toBe("C:/Desktop/MiniCode/desktop/release/win-unpacked/resources/WorldCup2026_Semifinal.pdf");
    expect(tab.owner).toMatchObject({ conversationId: null, browserRoot: "C:/Desktop/MiniCode" });
  });

  it("opens a generated document outside the workspace with the default app", () => {
    useAppStore.setState({ workingDirectory: "C:/Desktop/MiniCode" });
    render(<MarkdownRenderer content={"[test.docx](C:\\Desktop\\test.docx)"} />);

    const chip = screen.getByRole("button", { name: "test.docx" });
    expect(chip.getAttribute("data-ext")).toBe("docx");
    fireEvent.click(chip);
    expect(openPathMock).toHaveBeenCalledWith("C:/Desktop/test.docx");

    fireEvent.contextMenu(chip, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByText("在资源管理器中显示"));
    expect(revealPathMock).toHaveBeenCalledWith("C:/Desktop/test.docx");
  });

  it("turns an inline-code external document path into an openable file chip", () => {
    useAppStore.setState({ workingDirectory: "C:/Desktop/MiniCode" });
    render(<MarkdownRenderer content={"文档位于 `C:\\Desktop\\test.docx`。"} knownFilePaths={["C:/Desktop/test.docx"]} />);

    const chip = screen.getByRole("button", { name: "C:\\Desktop\\test.docx" });
    fireEvent.click(chip);
    expect(openPathMock).toHaveBeenCalledWith("C:/Desktop/test.docx");
  });

  it("opens persisted read-only tool-result txt links through the desktop path gate", () => {
    const originalWorkingDirectory = useAppStore.getState().workingDirectory;
    useAppStore.setState({ workingDirectory: "C:/Desktop/MiniCode" });

    try {
      const path = "C:/Users/ago/AppData/Roaming/minicode-desktop/data/tool-results/mc_web_fetch_example.txt";
      const href = `minicode-local-file:${encodeURIComponent(path)}`;
      render(<MarkdownRenderer content={`Full output path: [${path}](${href})`} />);

      const chip = screen.getByRole("button", { name: path });
      expect(chip.getAttribute("data-ext")).toBe("txt");
      fireEvent.click(chip);
      expect(openPathMock).toHaveBeenCalledWith(path);
    } finally {
      act(() => useAppStore.setState({ workingDirectory: originalWorkingDirectory }));
    }
  });

  it("renders the persisted cleanup PDF link as a file chip", () => {
    useAppStore.setState({ workingDirectory: "C:/Desktop/MiniCode/desktop/release/win-unpacked/resources" });
    render(
      <MarkdownRenderer content={"已清理 `worldcup_report.py`。PDF 报告 [WorldCup2026_Semifinal.pdf](C:\\Desktop\\MiniCode\\desktop\\release\\win-unpacked\\resources\\WorldCup2026_Semifinal.pdf) 保留。"} />,
    );

    expect(screen.getByRole("button", { name: "WorldCup2026_Semifinal.pdf" })).toBeTruthy();
  });

  it("does not hijack external web links just because the label looks like a file", () => {
    const originalOpenEditorFile = useAppStore.getState().openEditorFile;
    const openEditorFile = vi.fn();
    useAppStore.setState({ openEditorFile });

    try {
      render(<MarkdownRenderer content={"[backend/agent/loop.py](https://example.com/backend/agent/loop.py)"} />);

      expect(screen.queryByRole("button", { name: "backend/agent/loop.py" })).toBeNull();
      expect(screen.getByRole("link", { name: "backend/agent/loop.py" })).toBeTruthy();
      expect(openEditorFile).not.toHaveBeenCalled();
    } finally {
      useAppStore.setState({ openEditorFile: originalOpenEditorFile });
    }
  });

  it("does not hijack external web links just because the label looks like a folder", () => {
    const requestFileTreeReveal = vi.fn();
    const originalRequestFileTreeReveal = useAppStore.getState().requestFileTreeReveal;
    useAppStore.setState({ requestFileTreeReveal });

    try {
      render(<MarkdownRenderer content={"[backend](https://example.com/backend)"} />);

      expect(screen.queryByRole("button", { name: "backend" })).toBeNull();
      expect(screen.getByRole("link", { name: "backend" })).toBeTruthy();
      expect(requestFileTreeReveal).not.toHaveBeenCalled();
    } finally {
      useAppStore.setState({ requestFileTreeReveal: originalRequestFileTreeReveal });
    }
  });

  it("opens ordinary web links inside the Browser panel", () => {
    useAppStore.setState({ conversationId: "conv-markdown-link" });
    const requests: string[] = [];
    const unsubscribe = subscribeBrowserRequests((request) => requests.push(request.url));
    render(<MarkdownRenderer content={"Open [docs](https://docs.example/guide)."} />);

    const link = screen.getByRole("link", { name: "docs" });
    expect(link.getAttribute("target")).toBeNull();
    fireEvent.click(link);

    expect(useAppStore.getState().rightStackTab).toBe("browser");
    expect(requests).toEqual(["https://docs.example/guide"]);
    expect(sendMock).not.toHaveBeenCalledWith({ type: "preview.navigate", url: "https://docs.example/guide" });
    unsubscribe();
  });

  it("shows a local website icon without guessing a resource from the article URL", () => {
    vi.useFakeTimers();
    try {
      render(<MarkdownRenderer content={"[OpenAI article](https://unknown.example/articles/github)"} />);
      const link = screen.getByRole("link", { name: "OpenAI article" });
      expect(link.classList.contains("md-web-link")).toBe(true);
      expect(link.querySelector(".brand-icon, .md-web-link-icon")).toBeNull();
      fireEvent.pointerEnter(link.parentElement!);
      act(() => vi.advanceTimersByTime(700));
      const preview = screen.getByRole("tooltip", { name: "https://unknown.example/articles/github" });
      expect(preview.querySelector('.md-website-preview-icon[data-brand="generic"] svg')).toBeTruthy();
      expect(preview.querySelector('.brand-icon-remote')?.getAttribute('src'))
        .toBe('https://www.google.com/s2/favicons?domain=unknown.example&sz=32');
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("keeps mail and heading links as text links without website or file icons", () => {
    render(<MarkdownRenderer content={"[Email](mailto:team@example.com) · [Jump](#details)\n\n## Details"} />);
    for (const name of ["Email", "Jump"]) {
      const link = screen.getByRole("link", { name });
      expect(link.querySelector('.md-web-link-icon, .md-file-link-icon')).toBeNull();
    }
    expect(screen.getByRole("link", { name: "Email" }).getAttribute("href")).toBe("mailto:team@example.com");
  });

  it("renders descriptive external links with a website icon in preview and keeps their label", () => {
    vi.useFakeTimers();
    try {
      render(
        <MarkdownRenderer
          content={"[NeurIPS 2026 官方时间表](https://neurips.cc/Conferences/2026/Dates)"}
        />,
      );

      const link = screen.getByRole("link", { name: "NeurIPS 2026 官方时间表" });
      expect(link.getAttribute("href")).toBe("https://neurips.cc/Conferences/2026/Dates");
      expect(link.classList.contains("md-web-link")).toBe(true);
      expect(link.querySelector(".md-web-link-label")?.textContent).toBe("NeurIPS 2026 官方时间表");
      expect(link.querySelector(".brand-icon")).toBeNull();

      fireEvent.pointerEnter(link.parentElement!);
      act(() => vi.advanceTimersByTime(700));
      const preview = screen.getByRole("tooltip", { name: "https://neurips.cc/Conferences/2026/Dates" });
      expect(preview.querySelector(".md-website-preview-icon.brand-icon")).toBeTruthy();
      expect(preview.textContent).toContain("neurips.cc");
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("delivers each explicit Browser click for the same URL", () => {
    useAppStore.setState({ conversationId: "conv-markdown-browser-clicks" });
    const requests: string[] = [];
    const unsubscribe = subscribeBrowserRequests((request) => requests.push(request.url));
    render(<MarkdownRenderer content={"Open [docs](https://docs.example/guide)."} />);

    const link = screen.getByRole("link", { name: "docs" });
    fireEvent.click(link);
    expect(requests).toEqual(["https://docs.example/guide"]);
    fireEvent.click(link);

    expect(requests).toEqual(["https://docs.example/guide", "https://docs.example/guide"]);
    expect(useAppStore.getState().rightStackTab).toBe("browser");
    unsubscribe();
  });

  it("opens loaded http images in the in-app image preview dialog instead of Browser or window.open", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const boundsSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("mc-image-view-dialog-viewport")) return new DOMRect(0, 0, 800, 600);
      if (this instanceof HTMLImageElement) {
        return new DOMRect(0, 0, parseFloat(this.style.width) || 800, parseFloat(this.style.height) || 600);
      }
      return new DOMRect();
    });
    useAppStore.setState({
      conversationId: "conv-markdown-image",
      draft: "UNSENT_REMOTE_IMAGE_DRAFT_RETAIN",
      rightPanelOpen: false,
      rightStackTab: "files",
    });
    const requests: string[] = [];
    const unsubscribe = subscribeBrowserRequests((request) => requests.push(request.url));

    try {
      render(<MarkdownRenderer content={"![chart](https://assets.example/chart.png)"} conversationId="conv-markdown-image" />);

      expect(screen.queryByRole("img", { name: "chart" })).toBeNull();
      expect(screen.getByText("未验证的图片")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "加载图片" }));
      const confirmation = screen.getByRole("dialog", { name: "从 assets.example 加载图片？" });
      expect(screen.queryByRole("img", { name: "chart" })).toBeNull();
      expect(within(confirmation).getByText("https://assets.example/chart.png")).toBeTruthy();
      fireEvent.click(within(confirmation).getByRole("button", { name: "加载图片" }));

      const trigger = screen.getByRole("button", { name: "在预览中打开 chart" });
      fireEvent.click(trigger);

      expect(openSpy).not.toHaveBeenCalled();
      expect(requests).toEqual([]);
      expect(useAppStore.getState().rightPanelOpen).toBe(false);
      expect(useAppStore.getState().rightStackTab).toBe("files");
      expect(useAppStore.getState().previewArtifact).toBeNull();

      const previewDialog = screen.getByRole("dialog", { name: "图片预览" });
      const previewImage = within(previewDialog).getByRole("img", { name: "chart" });
      expect(previewImage.getAttribute("src")).toBe("https://assets.example/chart.png");
      Object.defineProperties(previewImage, {
        naturalWidth: { configurable: true, value: 1600 },
        naturalHeight: { configurable: true, value: 1200 },
      });
      fireEvent.load(previewImage);
      expect(previewDialog.textContent).toContain("50%");

      fireEvent.click(within(previewDialog).getByRole("button", { name: "放大图片" }));
      expect(previewDialog.textContent).toContain("67%");

      fireEvent.click(within(previewDialog).getByRole("button", { name: "关闭图片预览" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "图片预览" })).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(trigger));
      expect(useAppStore.getState().conversationId).toBe("conv-markdown-image");
      expect(useAppStore.getState().draft).toBe("UNSENT_REMOTE_IMAGE_DRAFT_RETAIN");
    } finally {
      unsubscribe();
      boundsSpy.mockRestore();
      openSpy.mockRestore();
      useAppStore.setState({ rightPanelOpen: false, rightStackTab: "files", draft: "" });
    }
  });

  it("navigates between approved remote images in the same markdown message without browser targets", async () => {
    useAppStore.setState({
      conversationId: "conv-gallery",
      remoteImagePolicy: "allow",
      rightPanelOpen: false,
      rightStackTab: "files",
    });
    const requests: string[] = [];
    const unsubscribe = subscribeBrowserRequests((request) => requests.push(request.url));

    try {
      render(
        <MarkdownRenderer
          content={"![first](https://assets.example/first.png)\n\n![second](https://assets.example/second.png)"}
          conversationId="conv-gallery"
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "在预览中打开 first" }));
      const previewDialog = screen.getByRole("dialog", { name: "图片预览" });
      expect(within(previewDialog).getByRole("img", { name: "first" }).getAttribute("src")).toBe("https://assets.example/first.png");
      expect(within(previewDialog).queryByRole("button", { name: "上一张图片" })).toBeNull();

      fireEvent.click(within(previewDialog).getByRole("button", { name: "下一张图片" }));
      expect(within(previewDialog).getByRole("img", { name: "second" }).getAttribute("src")).toBe("https://assets.example/second.png");
      expect(within(previewDialog).getByRole("button", { name: "上一张图片" })).toBeTruthy();

      fireEvent.keyDown(previewDialog, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "图片预览" })).toBeNull());
      expect(requests).toEqual([]);
      expect(useAppStore.getState().rightPanelOpen).toBe(false);
    } finally {
      unsubscribe();
      useAppStore.setState({ rightPanelOpen: false, rightStackTab: "files" });
    }
  });

  it("opens side-chat remote markdown images in the lightbox while preserving active conversation and draft", () => {
    useAppStore.setState({
      conversationId: "main-conv",
      draft: "MAIN_DRAFT_KEEP",
      remoteImagePolicy: "allow",
      rightPanelOpen: false,
      rightStackTab: "files",
    });
    const requests: string[] = [];
    const unsubscribe = subscribeBrowserRequests((request) => requests.push(request.url));

    try {
      render(
        <MarkdownRenderer
          content={"![side shot](https://assets.example/side.png)"}
          conversationId="side-conv"
          sourceThreadId="side-conv"
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "在预览中打开 side shot" }));
      const dialog = screen.getByRole("dialog", { name: "图片预览" });
      expect(within(dialog).getByRole("img", { name: "side shot" }).getAttribute("src")).toBe("https://assets.example/side.png");
      expect(requests).toEqual([]);
      expect(useAppStore.getState().conversationId).toBe("main-conv");
      expect(useAppStore.getState().draft).toBe("MAIN_DRAFT_KEEP");
    } finally {
      unsubscribe();
      useAppStore.setState({ rightPanelOpen: false, rightStackTab: "files", draft: "" });
    }
  });

  it("keeps linked markdown images as links instead of wrapping a nested image preview button", () => {
    useAppStore.setState({ conversationId: "conv-linked-image", remoteImagePolicy: "allow" });
    render(<MarkdownRenderer content={"[![badge](https://assets.example/badge.png)](https://docs.example/guide)"} conversationId="conv-linked-image" />);

    expect(screen.getByRole("img", { name: "badge" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "在预览中打开 badge" })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "图片预览" })).toBeNull();
  });

  it("retains the original source link and native photo placeholder when an approved remote image fails", () => {
    useAppStore.setState({ conversationId: "conv-failed-image", remoteImagePolicy: "allow" });
    const requests: string[] = [];
    const unsubscribe = subscribeBrowserRequests((request) => requests.push(request.url));

    try {
      render(<MarkdownRenderer content={"![broken](https://assets.example/broken.png)"} conversationId="conv-failed-image" />);
      fireEvent.error(screen.getByRole("img", { name: "broken" }));

      expect(screen.queryByRole("button", { name: "在预览中打开 broken" })).toBeNull();
      const source = screen.getByRole("link", { name: "broken" });
      expect(source.getAttribute("href")).toBe("https://assets.example/broken.png");
      expect(source.querySelector("svg")?.getAttribute("data-source-icon")).toBe("photo-light-28");
      expect(source.textContent?.trim()).toBe("");
      expect(requests).toEqual([]);
      fireEvent.click(source);
      expect(requests).toEqual(["https://assets.example/broken.png"]);
    } finally {
      unsubscribe();
    }
  });

  it("requires separate permission when a streamed remote image URL changes", () => {
    const { rerender } = render(<MarkdownRenderer content={"![chart](https://assets.example/a.png)"} />);

    fireEvent.click(screen.getByRole("button", { name: "加载图片" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "加载图片" }));
    expect(screen.getByRole("img", { name: "chart" }).getAttribute("src")).toBe("https://assets.example/a.png");

    rerender(<MarkdownRenderer content={"![chart](https://cdn.example/b.png)"} />);

    expect(screen.queryByRole("img", { name: "chart" })).toBeNull();
    expect(screen.getByText("未验证的图片")).toBeTruthy();
    expect(screen.getByRole("button", { name: "加载图片" })).toBeTruthy();
  });

  it("approves only the confirmed image without introducing a domain approval action", () => {
    render(<MarkdownRenderer content={"![one](https://assets.example/a.png)\n\n![two](https://assets.example/b.png)"} />);

    expect(screen.queryByRole("button", { name: "本任务允许 assets.example" })).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "加载图片" })[0]);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "加载图片" }));

    expect(screen.getByRole("img", { name: "one" })).toBeTruthy();
    expect(screen.queryByRole("img", { name: "two" })).toBeNull();
    expect(useAppStore.getState().allowedRemoteImageDomains).toEqual([]);
  });

  it("honors global allow and block policies", () => {
    useAppStore.setState({ remoteImagePolicy: "allow" });
    const { rerender } = render(<MarkdownRenderer content={"![chart](https://assets.example/a.png)"} />);
    expect(screen.getByRole("img", { name: "chart" })).toBeTruthy();

    act(() => useAppStore.setState({ remoteImagePolicy: "block" }));
    rerender(<MarkdownRenderer content={"![chart](https://assets.example/a.png)"} />);
    expect(screen.queryByRole("img", { name: "chart" })).toBeNull();
    expect(screen.getByText("设置中已禁止加载远程图片。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "加载图片" })).toBeNull();
  });

  it("renders a generated artifact reference with the message owner and opens its shared preview", () => {
    useAppStore.setState({ conversationId: "other-owner", isConnected: true, remoteImagePolicy: "block" });
    render(<MarkdownRenderer content="![Browser screenshot](artifact://art_screenshot)" conversationId="image-owner" />);
    const img = screen.getByRole("img", { name: "Browser screenshot" });
    const resource = new URL(img.getAttribute("src")!);
    expect(resource.pathname).toBe("/api/artifacts/raw");
    expect(resource.searchParams.get("artifact_id")).toBe("art_screenshot");
    expect(resource.searchParams.get("conversation_id")).toBe("image-owner");
    expect(resource.searchParams.get("session_id")).toBe("session-markdown");
    expect(screen.queryByText("本地图片不可用")).toBeNull();
    expect(screen.queryByRole("button", { name: "加载图片" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "在预览中打开 Browser screenshot" }));
    expect(useAppStore.getState().previewOwnerConversationId).toBe("image-owner");
    expect(useAppStore.getState().conversationWorkbenchStates["image-owner"].previewArtifact).toMatchObject({
      artifactId: "art_screenshot", source: "artifact", kind: "image", loading: false,
    });
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("rebuilds artifact image resources after reconnect without using a stale session", () => {
    useAppStore.setState({ isConnected: true });
    render(<MarkdownRenderer content="![capture](artifact://art_capture)" conversationId="owner" />);
    expect(new URL(screen.getByRole("img", { name: "capture" }).getAttribute("src")!).searchParams.get("session_id")).toBe("session-markdown");
    act(() => useAppStore.setState({ isConnected: false }));
    expect(screen.getByText("连接恢复后可预览图片。")).toBeTruthy();
    socketState.sessionId = "reconnected-session";
    act(() => useAppStore.setState({ isConnected: true }));
    expect(new URL(screen.getByRole("img", { name: "capture" }).getAttribute("src")!).searchParams.get("session_id")).toBe("reconnected-session");
  });

  it("does not borrow the active conversation for an artifact image lacking a message owner", () => {
    useAppStore.setState({ conversationId: "unrelated-conversation", isConnected: true });
    render(<MarkdownRenderer content="![unowned](artifact://art_screenshot)" />);
    expect(screen.getByText("图片未关联到会话，暂时无法预览。")).toBeTruthy();
    expect(document.querySelector("img")).toBeNull();
  });

  it.each(["artifact://art_image/../secret", "artifact://user@host", "artifact://art_image?conversation_id=other", "artifact://art_image#other"])(
    "rejects noncanonical artifact image reference %s", (reference) => {
      useAppStore.setState({ isConnected: true, remoteImagePolicy: "allow" });
      render(<MarkdownRenderer content={`![invalid](${reference})`} conversationId="owner" />);
      expect(document.querySelector("img")).toBeNull();
      expect(screen.queryByRole("button", { name: "在预览中打开 invalid" })).toBeNull();
    },
  );

  it("opens data images in the shared file preview", () => {
    render(<MarkdownRenderer content={"![inline](data:image/png;base64,AAAA)"} />);

    fireEvent.click(screen.getByRole("img", { name: "inline" }));

    expect(useAppStore.getState().previewArtifact).toMatchObject({
      name: "inline",
      source: "local",
      mediaType: "image/png",
      url: "data:image/png;base64,AAAA",
    });
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("does not allow SVG data image URLs", () => {
    render(<MarkdownRenderer content={"![svg](data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+)"} />);

    const img = screen.getByRole("img", { name: "svg" });
    expect(img.getAttribute("src") || "").not.toContain("data:image/svg+xml");
  });

  it("does not open non-http images in an external browser", () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    try {
      render(<MarkdownRenderer content={"![inline](data:image/png;base64,AAAA)"} />);

      fireEvent.click(screen.getByRole("img", { name: "inline" }));

      expect(openSpy).not.toHaveBeenCalled();
      expect(sendMock).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
    }
  });

  it("serves workspace Windows absolute image paths through the signed raw endpoint", () => {
    const originalWorkingDirectory = useAppStore.getState().workingDirectory;
    useAppStore.setState({ workingDirectory: "C:/Desktop/MiniCode" });

    try {
      render(<MarkdownRenderer content={String.raw`![local](C:\Desktop\MiniCode\tmp\shot.png)`} />);

      const img = screen.getByRole("img", { name: "local" });
      const src = img.getAttribute("src") || "";
      expect(src).toContain("/api/workspace/raw");
      expect(src).toContain("path=tmp%2Fshot.png");
    } finally {
      act(() => useAppStore.setState({ workingDirectory: originalWorkingDirectory }));
    }
  });

  it("serves POSIX absolute image paths only when they are inside the active workspace", () => {
    const originalWorkingDirectory = useAppStore.getState().workingDirectory;
    useAppStore.setState({ workingDirectory: "/tmp/Project" });

    try {
      render(<MarkdownRenderer content={"![local](/tmp/Project/assets/shot.png)"} />);

      const img = screen.getByRole("img", { name: "local" });
      const src = img.getAttribute("src") || "";
      expect(src).toContain("/api/workspace/raw");
      expect(src).toContain("path=assets%2Fshot.png");
    } finally {
      act(() => useAppStore.setState({ workingDirectory: originalWorkingDirectory }));
    }
  });

  it("blocks a differently-cased POSIX absolute image path", () => {
    const originalWorkingDirectory = useAppStore.getState().workingDirectory;
    useAppStore.setState({ workingDirectory: "/tmp/Project" });

    try {
      render(<MarkdownRenderer content={"![local](/tmp/project/assets/shot.png)"} />);

      const placeholder = screen.getByRole("img", { name: "local" });
      expect(placeholder.tagName.toLowerCase()).toBe("span");
      expect(placeholder.getAttribute("src")).toBeNull();
      expect(document.querySelector("img")).toBeNull();
    } finally {
      act(() => useAppStore.setState({ workingDirectory: originalWorkingDirectory }));
    }
  });

  it("blocks local image paths outside the workspace", () => {
    const originalWorkingDirectory = useAppStore.getState().workingDirectory;
    useAppStore.setState({ workingDirectory: "C:/Desktop/MiniCode" });

    try {
      render(<MarkdownRenderer content={String.raw`![local](C:\Users\ago\AppData\Local\Temp\shot.png)`} />);

      const placeholder = screen.getByRole("img", { name: "local" });
      expect(placeholder.tagName.toLowerCase()).toBe("span");
      expect(placeholder.getAttribute("src")).toBeNull();
      expect(document.querySelector("img")).toBeNull();
    } finally {
      act(() => useAppStore.setState({ workingDirectory: originalWorkingDirectory }));
    }
  });

  it("does not turn absolute or traversal file references into editor links", () => {
    const originalOpenEditorFile = useAppStore.getState().openEditorFile;
    const openEditorFile = vi.fn();
    useAppStore.setState({ openEditorFile });

    try {
      render(<MarkdownRenderer content={String.raw`Check C:\Users\ago\secret.ts:1 and ../secret.ts:2.`} />);

      expect(screen.queryByRole("button", { name: String.raw`C:\Users\ago\secret.ts:1` })).toBeNull();
      expect(screen.queryByRole("button", { name: "../secret.ts:2" })).toBeNull();
      expect(openEditorFile).not.toHaveBeenCalled();
    } finally {
      useAppStore.setState({ openEditorFile: originalOpenEditorFile });
    }
  });

  it("renders unordered lists with disc markers", () => {
    const { container } = render(<MarkdownRenderer content={"- one\n- two"} />);

    const ul = container.querySelector("ul");
    expect(ul).toBeTruthy();
    expect(ul?.className).toContain("md-unordered-list");
    expect(screen.getByText("one")).toBeTruthy();
    expect(screen.getByText("two")).toBeTruthy();
  });

  it("does not leak react-markdown node metadata into DOM attributes", () => {
    const { container } = render(<MarkdownRenderer content={"## Heading\n\nParagraph"} />);

    expect(container.querySelector("h2")?.hasAttribute("node")).toBe(false);
    expect(container.querySelector("p")?.hasAttribute("node")).toBe(false);
  });

  it("renders ordered lists with decimal markers", () => {
    const { container } = render(<MarkdownRenderer content={"7. first\n8. second"} />);

    const ol = container.querySelector("ol");
    expect(ol).toBeTruthy();
    expect(ol?.className).toContain("md-ordered-list");
    expect(ol?.getAttribute("start")).toBe("7");
    expect(screen.getByText("first")).toBeTruthy();
  });

  it("renders GFM tables with wrapped horizontal scrolling", () => {
    const { container } = render(
      <MarkdownRenderer content={"| Name | Value |\n| --- | ---: |\n| alpha | 42 |"} />,
    );

    expect(container.querySelector("table")).toBeTruthy();
    expect(container.querySelector("th")?.textContent).toBe("Name");
    expect(screen.getByText("alpha")).toBeTruthy();
    expect(screen.getByText("42")).toBeTruthy();
  });

  it.each(["", "> ", "  "])("copies the authored table without its %j container prefix", async prefix => {
    const source = "| **Name** | Value |\n| :--- | ---: |\n| alpha | 42 |";
    const content = prefix === "  " ? `- Item\n\n${source.split("\n").map(line => prefix + line).join("\n")}`
      : source.split("\n").map(line => prefix + line).join("\n");
    const copy = vi.spyOn(clipboard, "copyContent").mockResolvedValue(true);
    try {
      const { container } = render(<MarkdownRenderer content={content} allowWideBlocks />);
      fireEvent.click(screen.getByRole("button", { name: "复制表格" }));
      await waitFor(() => expect(copy).toHaveBeenCalledTimes(1));
      const copied = copy.mock.calls[0][0] as Record<string, string>;
      expect(copied["text/plain"]).toBe(source);
      expect(copied["text/html"]).toContain("<strong>Name</strong>");
      expect(copied["text/html"]).toContain('align="right"');
      expect(copied["text/html"]).not.toMatch(/button|复制|展开|data-markdown/);
      expect(container.querySelector("td:last-child")?.classList.contains("md-table-numeric")).toBe(true);
      expect(container.querySelector("th")?.getAttribute("data-col-size")).toBe("sm");
    } finally { copy.mockRestore(); }
  });

  it("exposes overflow actions, previews the complete table and returns focus on close", async () => {
    const widths = vi.spyOn(Element.prototype, "scrollWidth", "get").mockReturnValue(900);
    const client = vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(300);
    try {
      const view = render(<MarkdownRenderer content={"| Name | Value |\n| --- | ---: |\n| alpha | 42 |"} />);
      const region = screen.getByRole("region", { name: "可横向滚动的表格" });
      expect(region.tabIndex).toBe(0);
      const scroll = vi.fn();
      Object.defineProperty(region, "scrollBy", { configurable: true, value: scroll });
      const copy = screen.getByRole("button", { name: "复制表格" });
      fireEvent.keyDown(copy, { key: "ArrowRight" });
      expect(scroll).toHaveBeenCalledWith({ left: 40 });
      const expand = screen.getByRole("button", { name: "展开表格" });
      expect(expand.getAttribute("aria-expanded")).toBe("false");
      expand.focus();
      fireEvent.click(expand);
      const dialog = screen.getByRole("dialog", { name: "表格预览" });
      expect(within(dialog).getByRole("region").tabIndex).toBe(0);
      expect(within(dialog).getByText("alpha")).toBeTruthy();
      const close = within(dialog).getByRole("button", { name: "关闭表格预览" });
      await waitFor(() => expect(document.activeElement).toBe(close));
      fireEvent.keyDown(close, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(expand);
      fireEvent.click(expand);
      fireEvent.click(screen.getByRole("button", { name: "关闭表格预览" }));
      expect(document.activeElement).toBe(expand);
      view.unmount();
    } finally { widths.mockRestore(); client.mockRestore(); }
  });

  it("FE-MARKDOWN-TABLE-PREVIEW-BACKDROP-CLOSE: closes classic table preview on backdrop pointerdown while keeping content interactions and streaming open", async () => {
    const initial = "| Name | Link |\n| --- | --- |\n| alpha | [Docs](https://docs.example.test) |";
    const updated = `${initial}\n| beta | [Guide](https://guide.example.test) |`;
    const outerClick = vi.fn();
    const view = render(
      <div onClick={outerClick}>
        <MarkdownRenderer content={initial} allowWideBlocks isStreaming />
      </div>,
    );
    const expand = screen.getByRole("button", { name: "展开表格" });
    expand.focus();
    fireEvent.click(expand);
    outerClick.mockClear();

    const dialog = () => screen.getByRole("dialog", { name: "表格预览" });
    expect(dialog().getAttribute("data-presentation")).toBe("classic");
    const closeBtn = within(dialog()).getByRole("button", { name: "关闭表格预览" });
    await waitFor(() => expect(document.activeElement).toBe(closeBtn));

    // Interacting with inner preview surfaces, cells, or links must never trigger backdrop close.
    for (const target of [
      dialog().querySelector(".md-table-preview")!,
      dialog().querySelector(".md-table-preview-scroller")!,
      within(dialog()).getByText("alpha"),
      within(dialog()).getByRole("link", { name: "Docs" }),
    ]) {
      fireEvent.pointerDown(target);
      fireEvent.click(target);
      expect(screen.getByRole("dialog", { name: "表格预览" })).toBeTruthy();
    }
    expect(outerClick).not.toHaveBeenCalled();

    // Streaming table row additions preserve the open preview dialog.
    view.rerender(
      <div onClick={outerClick}>
        <MarkdownRenderer content={updated} allowWideBlocks isStreaming={false} />
      </div>,
    );
    expect(within(dialog()).getByText("beta")).toBeTruthy();

    // Classic frame backdrop pointerdown closes and returns focus to the trigger.
    const frame = dialog().querySelector(".mc-image-view-dialog-frame")!;
    fireEvent.pointerDown(frame);
    expect(screen.queryByRole("dialog", { name: "表格预览" })).toBeNull();
    expect(document.activeElement).toBe(expand);

    // Outer dialog backdrop pointerdown closes as well, and Escape / close button keep working.
    fireEvent.click(expand);
    fireEvent.pointerDown(dialog());
    expect(screen.queryByRole("dialog", { name: "表格预览" })).toBeNull();
    expect(document.activeElement).toBe(expand);

    fireEvent.click(expand);
    await waitFor(() => expect(document.activeElement).toBe(within(dialog()).getByRole("button", { name: "关闭表格预览" })));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "表格预览" })).toBeNull();
    expect(document.activeElement).toBe(expand);

    fireEvent.click(expand);
    fireEvent.click(within(dialog()).getByRole("button", { name: "关闭表格预览" }));
    expect(screen.queryByRole("dialog", { name: "表格预览" })).toBeNull();
    expect(document.activeElement).toBe(expand);
    view.unmount();
  });

  it("links nested MarkdownImageConsent portal inside MarkdownTablePreview via FocusTrapParentContext", async () => {
    const prevPolicy = useAppStore.getState().remoteImagePolicy;
    const prevDomains = useAppStore.getState().allowedRemoteImageDomains;
    useAppStore.setState({ remoteImagePolicy: "ask", allowedRemoteImageDomains: [] });
    const content = "| Preview |\n| --- |\n| ![Remote diagram](https://assets.example/table-pic.png) |";
    const view = render(<MarkdownRenderer content={content} allowWideBlocks />);
    try {
      const expand = screen.getByRole("button", { name: "展开表格" });
      expand.focus();
      fireEvent.click(expand);

      const tableDialog = screen.getByRole("dialog", { name: "表格预览" });
      const loadTrigger = within(tableDialog).getByRole("button", { name: "加载图片" });
      loadTrigger.focus();
      fireEvent.click(loadTrigger);

      const consentDialog = screen.getByRole("dialog", { name: "从 assets.example 加载图片？" });
      // Both dialogs portal directly to document.body, so DOM containment is false.
      expect(tableDialog.contains(consentDialog)).toBe(false);
      // FocusTrapParentContext links consentDialog to tableDialog, so tableDialog is treated
      // as a dormant logical ancestor rather than an unrelated blocking focus trap.
      expect(hasOtherActiveFocusTrap(consentDialog)).toBe(false);
      expect(hasOtherActiveFocusTrap(tableDialog)).toBe(true);

      const cancelButton = within(consentDialog).getByRole("button", { name: "取消" });
      await waitFor(() => expect(document.activeElement).toBe(cancelButton));

      // First Escape closes only the consent dialog and restores focus to the trigger inside the table preview.
      fireEvent.keyDown(cancelButton, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "从 assets.example 加载图片？" })).toBeNull();
      expect(screen.getByRole("dialog", { name: "表格预览" })).toBe(tableDialog);
      expect(document.activeElement).toBe(loadTrigger);

      // Second Escape closes the table preview and restores focus to the expand button.
      fireEvent.keyDown(loadTrigger, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "表格预览" })).toBeNull();
      expect(document.activeElement).toBe(expand);
    } finally {
      view.unmount();
      useAppStore.setState({ remoteImagePolicy: prevPolicy, allowedRemoteImageDomains: prevDomains });
    }
  });

  it("links gallery ImageViewDialog opened from inside MarkdownTablePreview via FocusTrapParentContext", async () => {
    const prevPolicy = useAppStore.getState().remoteImagePolicy;
    const prevDomains = useAppStore.getState().allowedRemoteImageDomains;
    useAppStore.setState({ remoteImagePolicy: "allow", allowedRemoteImageDomains: [] });
    const content = [
      "| First | Second |",
      "| --- | --- |",
      "| ![Table A](https://assets.example/table-a.png) | ![Table B](https://assets.example/table-b.png) |",
    ].join("\n");
    const view = render(<MarkdownRenderer content={content} allowWideBlocks />);
    try {
      const expand = screen.getByRole("button", { name: "展开表格" });
      expand.focus();
      fireEvent.click(expand);

      const tableDialog = screen.getByRole("dialog", { name: "表格预览" });
      const tableATrigger = within(tableDialog).getByRole("button", { name: "在预览中打开 Table A" });
      const tableBTrigger = within(tableDialog).getByRole("button", { name: "在预览中打开 Table B" });
      fireEvent.load(within(tableATrigger).getByRole("img", { name: "Table A" }));
      fireEvent.load(within(tableBTrigger).getByRole("img", { name: "Table B" }));

      tableATrigger.focus();
      fireEvent.click(tableATrigger);

      const imageDialog = screen.getByRole("dialog", { name: "图片预览" });
      expect(tableDialog.contains(imageDialog)).toBe(false);
      expect(hasOtherActiveFocusTrap(imageDialog)).toBe(false);
      expect(hasOtherActiveFocusTrap(tableDialog)).toBe(true);

      // Navigate inside the gallery and confirm parent trap linkage stays intact.
      fireEvent.keyDown(imageDialog, { key: "ArrowRight" });
      expect(within(imageDialog).getByRole("img", { name: "Table B" })).toBeTruthy();
      expect(hasOtherActiveFocusTrap(imageDialog)).toBe(false);
      expect(hasOtherActiveFocusTrap(tableDialog)).toBe(true);

      // First Escape closes only ImageViewDialog and restores focus to the trigger inside MarkdownTablePreview.
      fireEvent.keyDown(imageDialog, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "图片预览" })).toBeNull());
      expect(screen.getByRole("dialog", { name: "表格预览" })).toBe(tableDialog);
      expect(document.activeElement).toBe(tableATrigger);

      // Second Escape closes MarkdownTablePreview and restores focus to the expand button.
      fireEvent.keyDown(tableATrigger, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "表格预览" })).toBeNull());
      expect(document.activeElement).toBe(expand);
    } finally {
      view.unmount();
      useAppStore.setState({ remoteImagePolicy: prevPolicy, allowedRemoteImageDomains: prevDomains });
    }
  });

  it.each(["- > ", "1. > ", "> - "])("copies a table within alternating list/quote containers %j", async prefix => {
    const source = "| A | B |\n| --- | --- |\n| x | y |";
    const continuation = prefix.replace(/(?:[-+*]|\d+[.)]) /g, marker => " ".repeat(marker.length));
    const content = source.split("\n").map((line, index) => (index ? continuation : prefix) + line).join("\n");
    const copy = vi.spyOn(clipboard, "copyContent").mockResolvedValue(true);
    try {
      render(<MarkdownRenderer content={content} allowWideBlocks />);
      fireEvent.click(screen.getByRole("button", { name: "复制表格" }));
      await waitFor(() => expect(copy).toHaveBeenCalled());
      expect((copy.mock.calls[0][0] as Record<string, string>)["text/plain"]).toBe(source);
    } finally { copy.mockRestore(); }
  });

  it("leaves a fitting table out of the scroll tab order while retaining copy and wide expansion", () => {
    const { container } = render(<MarkdownRenderer content={"| A |\n| --- |\n| x |"} allowWideBlocks />);
    const region = container.querySelector<HTMLElement>(".md-table-scroller")!;
    expect(region.getAttribute("role")).toBeNull();
    expect(region.getAttribute("tabindex")).toBeNull();
    expect(screen.getByRole("button", { name: "复制表格" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "展开表格" })).toBeTruthy();
  });

  it("synchronizes code wrap across blocks, stream settlement and a fresh mount", () => {
    localStorage.removeItem(MARKDOWN_CODE_BLOCK_WORD_WRAP_KEY);
    const content = "```ts\nconst first = 1;\n```\n\n```sh\necho second\n```";
    const view = render(<MarkdownRenderer content={content} isStreaming />);
    expect([...view.container.querySelectorAll("pre")].map(pre => pre.style.whiteSpace)).toEqual(["pre", "pre"]);
    fireEvent.click(screen.getAllByRole("button", { name: "启用自动换行" })[0]);
    expect(screen.getAllByRole("button", { name: "禁用自动换行" }).every(button => button.getAttribute("aria-pressed") === "true")).toBe(true);
    expect([...view.container.querySelectorAll("pre")].map(pre => pre.style.whiteSpace)).toEqual(["pre-wrap", "pre-wrap"]);
    view.rerender(<MarkdownRenderer content={content} isStreaming={false} />);
    view.unmount();
    const restored = render(<MarkdownRenderer content={content} />);
    expect([...restored.container.querySelectorAll("pre")].every(pre => pre.style.whiteSpace === "pre-wrap")).toBe(true);
    fireEvent.click(screen.getAllByRole("button", { name: "禁用自动换行" })[0]);
    expect(localStorage.getItem(MARKDOWN_CODE_BLOCK_WORD_WRAP_KEY)).toBe("false");
  });

  it("keeps same-name footnotes and both return references scoped through settlement and recovery", () => {
    const content = "First[^demo] and second[^demo].\n\n[Go](#end)\n\n## End\n\n[^demo]: Footnote body.";
    const view = render(<><MarkdownRenderer content={content} isStreaming /><MarkdownRenderer content={content} /></>);
    const check = () => {
      const roots = [...view.container.querySelectorAll<HTMLElement>(".md-body")];
      const ids = [...view.container.querySelectorAll("[id]")].map(element => element.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const root of roots) {
        const refs = [...root.querySelectorAll<HTMLAnchorElement>("a[data-footnote-ref]")];
        const backs = [...root.querySelectorAll<HTMLAnchorElement>("a[data-footnote-backref]")];
        expect(refs).toHaveLength(2);
        expect(backs).toHaveLength(2);
        for (const anchor of [...refs, ...backs]) {
          const target = document.getElementById(anchor.hash.slice(1))!;
          expect(root.contains(target)).toBe(true);
          fireEvent.click(anchor);
          expect(document.activeElement).toBe(target);
          expect(target.scrollIntoView).toHaveBeenCalled();
        }
        const describedBy = refs[0].getAttribute("aria-describedby")!;
        expect(root.contains(document.getElementById(describedBy))).toBe(true);
        fireEvent.click(within(root).getByRole("link", { name: "Go" }));
        expect(document.activeElement).toBe(root.querySelector("h2[data-markdown-heading=end]"));
      }
    };
    check();
    view.rerender(<><MarkdownRenderer content={content} isStreaming={false} /><MarkdownRenderer content={content} /></>);
    check();
    view.rerender(<><MarkdownRenderer key="cold-a" content={content} /><MarkdownRenderer key="cold-b" content={content} /></>);
    check();
  });

  it("renders streaming tail markdown instead of exposing raw markers", () => {
    const stablePrefix = `${"A".repeat(220)}\n\n`;
    render(<MarkdownRenderer content={`${stablePrefix}**tail bold**\n\n## Tail Heading`} isStreaming />);

    expect(document.body.textContent).not.toContain("**tail bold**");
    expect(screen.getByText("tail bold").tagName.toLowerCase()).toBe("strong");
    expect(screen.getByRole("heading", { name: "Tail Heading", level: 2 })).toBeTruthy();
  });

  const ordinaryMath = (container: ParentNode) => Array.from(container.querySelectorAll<HTMLElement>("span[data-math-source]")).map(node => ({
    source: node.dataset.mathSource,
    display: node.dataset.mathDisplay === "true",
  }));

  it("renders single-line bracket-delimited LaTeX as native inline math", () => {
    const { container } = render(
      <MarkdownRenderer content={String.raw`已知 \[ a_1=3,\qquad a_{n+1}=\frac{a_n}{n}+\frac1{n(n+1)}. \]`} />,
    );

    expect(container.querySelector(".katex-display")).toBeNull();
    expect(container.querySelector(".katex")).toBeTruthy();
    expect(ordinaryMath(container)).toEqual([{ source: String.raw`a_1=3,\qquad a_{n+1}=\frac{a_n}{n}+\frac1{n(n+1)}.`, display: false }]);
    expect(document.body.textContent).not.toContain(String.raw`\[`);
    expect(document.body.textContent).not.toContain("[ a_1=3");
  });

  it("renders parenthesized LaTeX as inline math", () => {
    const { container } = render(
      <MarkdownRenderer content={String.raw`通项为 \(a_n=1+\frac2n\)，所以不是等差数列。`} />,
    );

    expect(container.querySelector(".katex")).toBeTruthy();
    expect(container.querySelector(".katex-display")).toBeNull();
    expect(ordinaryMath(container)).toEqual([{ source: String.raw`a_n=1+\frac2n`, display: false }]);
    expect(document.body.textContent).not.toContain(String.raw`\(`);
    expect(document.body.textContent).not.toContain("(a_n=1");
  });

  it("renders native display-math blocks without turning them into code snippets", () => {
    const content = [
      "搞定，精确值是",
      "",
      "$$",
      "\\boxed{I=\\frac{7}{2}\\,\\zeta(3)\\ln 2-\\frac{19}{8}\\zeta(4)}",
      "$$",
      "",
      "**2. 先对 $k$ 求和。**",
      "$$",
      "\\frac{I}{2}=\\zeta(3)\\ln2-C",
      "=\\zeta(3)\\ln2-C .",
      "$$",
      "",
      "**3. 线性交错 Euler 和 $C$ 的标准值。**",
      "\\[",
      "\\sum_{n\\ge1}\\frac{(-1)^{n-1}H_n^{(3)}}{n}=C=\\frac{19}{16}\\zeta(4)-\\frac{3}{4}\\zeta(3)\\ln2 .",
      "\\]",
    ].join("\n");

    const { container } = render(<MarkdownRenderer content={content} />);

    expect(container.querySelectorAll(".katex-error")).toHaveLength(0);
    expect(container.querySelectorAll(".katex-display")).toHaveLength(3);
    expect(container.querySelectorAll("span.md-math-display[data-math-display=true]")).toHaveLength(3);
    expect(container.querySelector(".code-snippet, .code-toolbar, pre")).toBeNull();
    expect(screen.getByText(/2\. 先对/)).toBeTruthy();
    expect(document.body.textContent).toContain("线性交错 Euler 和");
    expect(document.body.textContent).not.toContain("**3. 线性交错 Euler");
  });

  it.each(["$$ x+y $$", "$$$x+y$$$", String.raw`\[ x+y \]`])("keeps same-line multiple delimiters inline: %s", content => {
    const { container } = render(<MarkdownRenderer content={content} />);
    expect(ordinaryMath(container)).toEqual([{ source: "x+y", display: false }]);
    expect(container.querySelector(".katex-display, .md-math-display, pre")).toBeNull();
  });

  it.each(["$$", String.raw`\[`])("retains native unclosed block math through streaming and closing: %s", opening => {
    const closing = opening === "$$" ? "$$" : String.raw`\]`;
    const partial = `> BEFORE\n> ${opening}\n> x+y`;
    const final = `${partial}\n> ${closing}\n> AFTER`;
    const view = render(<MarkdownRenderer content={partial} isStreaming />);
    expect(ordinaryMath(view.container)).toEqual([{ source: "x+y", display: true }]);
    for (const streaming of [true, false]) {
      view.rerender(<MarkdownRenderer content={final} isStreaming={streaming} />);
      expect(ordinaryMath(view.container)).toEqual([{ source: "x+y", display: true }]);
      const quote = view.container.querySelector("blockquote")!;
      expect(quote.contains(view.container.querySelector("[data-math-source]"))).toBe(true);
      expect(within(quote).getByText("BEFORE")).toBeTruthy();
      expect(within(quote).getByText("AFTER")).toBeTruthy();
    }
    view.rerender(<MarkdownRenderer key="cold-math" content={final} />);
    expect(ordinaryMath(view.container)).toEqual([{ source: "x+y", display: true }]);
    expect(within(view.container.querySelector("blockquote")!).getByText("AFTER")).toBeTruthy();
  });

  const mathContainers = [
    { kind: "blockquote", source: "> BEFORE\n> OPEN\n> q_1+q_2=q_3\n> CLOSE\n> AFTER", owner: "blockquote", formula: "q_1+q_2=q_3", quoted: true, list: false },
    { kind: "ordered list", source: "1. BEFORE\n\n   OPEN\n   l_1+l_2=l_3\n   CLOSE\n\n   AFTER\n\n2. NEXT", owner: "li", formula: "l_1+l_2=l_3", quoted: false, list: true },
    { kind: "quoted ordered list", source: "> 1. BEFORE\n>\n>    OPEN\n>    b_1+b_2=b_3\n>    CLOSE\n>\n>    AFTER\n>\n> 2. NEXT", owner: "li", formula: "b_1+b_2=b_3", quoted: true, list: true },
  ];
  it.each(mathContainers.flatMap(fixture => ["$$", String.raw`\[`].map(opening => ({ ...fixture, opening }))))(
    "keeps $opening display math and following prose in their $kind container", fixture => {
      const closing = fixture.opening === "$$" ? "$$" : String.raw`\]`;
      const content = fixture.source.replace("OPEN", () => fixture.opening).replace("CLOSE", () => closing);
      const { container } = render(<MarkdownRenderer content={content} />);
      expect(ordinaryMath(container)).toEqual([{ source: fixture.formula, display: true }]);
      expect(container.querySelectorAll(".katex-display")).toHaveLength(1);
      expect(container.querySelector(".katex-error")).toBeNull();
      const math = container.querySelector("[data-math-source]")!;
      const owner = math.closest(fixture.owner)!;
      expect(owner).toBeTruthy();
      expect(within(owner).getByText("BEFORE")).toBeTruthy();
      expect(within(owner).getByText("AFTER")).toBeTruthy();
      expect(Boolean(math.closest("blockquote"))).toBe(fixture.quoted);
      if (fixture.list) {
        expect(container.querySelectorAll("ol > li")).toHaveLength(2);
        expect(within(container.querySelectorAll("ol > li")[1] as HTMLElement).getByText("NEXT")).toBeTruthy();
      }
    },
  );

  // Expected math values come from the current XpUB + Wwdm caller, including
  // its first-closer, currency/link and escaped-delimiter boundaries.
  it.each([
    { content: "$5 和 $10", sources: [] },
    { content: "$5 and $10", sources: [] },
    { content: "$E=mc^2$", sources: ["E=mc^2"] },
    { content: "$R41_SINGLE_DOLLAR$", sources: ["R41_SINGLE_DOLLAR"] },
    { content: "$5, ($E=mc^2$)", sources: ["E=mc^2"] },
    { content: "$5 \"$E=mc^2$\"", sources: ["E=mc^2"] },
    { content: "$5 *$E=mc^2$*", sources: ["E=mc^2"] },
    { content: "$5 and ($.5$)", sources: [".5"] },
    { content: "$ x$", sources: [] },
    { content: "$x $", sources: [] },
    { content: "$x\t$", sources: [] },
    { content: "$x$2", sources: [] },
    { content: "$a$$b$", sources: [] },
    { content: "$x/$y", sources: [] },
    { content: "$x/$_y$", sources: ["_y"] },
    { content: "$x\n\n+y$", sources: [] },
    { content: String.raw`$x\$+y$`, sources: [String.raw`x\$+y`] },
    { content: "$x\n+y$", sources: ["x\n+y"] },
    { content: "$x\r\n+y$", sources: ["x\n+y"] },
    { content: "$x\t+y$", sources: ["x\t+y"] },
    { content: String.raw`\$x$`, sources: [] },
    { content: String.raw`\\$x$`, sources: ["x"] },
    { content: String.raw`\$$x$`, sources: ["x"] },
    { content: "[a $x$](https://example.test)", sources: [] },
    { content: "[a $$x$$](https://example.test)", sources: ["x"] },
    { content: "[unmatched $x$", sources: ["x"] },
    { content: "[a $x$][r]\n\n[r]: https://example.test", sources: [] },
    { content: '<a href="https://example.test">$x$</a> $y$', sources: ["y"] },
    { content: "<https://example.test/$x$>", sources: [] },
    { content: "$5 [x](https://example.test/$)", sources: [] },
    { content: "$5 ![x](https://example.test/$)", sources: [] },
    { content: "$5 <https://example.test/$x>", sources: [] },
    { content: "$5 [x][r$]\n\n[r$]: https://example.test", sources: [] },
    { content: "$5 [[x](u)v$](w)", sources: ["5 [[x](u)v"] },
    { content: "$5 [a ![b](u)z$](v)", sources: [] },
    { content: "[a [b](u) $x$](v)", sources: ["x"] },
  ])("uses native inline math boundaries for $content", ({ content, sources }) => {
    const { container } = render(<MarkdownRenderer content={content} />);
    expect(ordinaryMath(container)).toEqual(sources.map(source => ({ source, display: false })));
    expect(container.querySelector(".katex-display")).toBeNull();
    if (content === "$5 和 $10" || content === "$5 and $10") {
      expect(container.textContent).toBe(content);
      expect(container.querySelector(".katex")).toBeNull();
    }
  });

  it.each(["$x$", "$$x$$", String.raw`\(x\)`, String.raw`\[x\]`])("preserves authored math delimiters in image alt text: %s", formula => {
    const { container } = render(<MarkdownRenderer content={`![alt ${formula}](data:image/png;base64,aGVsbG8=)`} />);
    expect(ordinaryMath(container)).toEqual([]);
    expect(container.querySelector(".katex")).toBeNull();
    expect(container.querySelector("img")?.getAttribute("alt")).toBe(`alt ${formula === String.raw`\[x\]` ? "[x]" : formula}`);
  });

  it("keeps reference-image math as native label text using this reply's definitions", () => {
    const { container } = render(<MarkdownRenderer content={String.raw`![alt \(x\)][r]` + "\n\n[r]: data:image/png;base64,aGVsbG8="} />);
    expect(ordinaryMath(container)).toEqual([]);
    expect(container.querySelector("img")?.getAttribute("alt")).toBe(String.raw`alt \(x\)`);
  });

  it("keeps math link definitions isolated across replies and task-heading reparses", () => {
    const linked = render(<MarkdownRenderer content={"- [ ] ## [a $x$][r]\n\n[r]: https://example.test"} />);
    const unlinked = render(<MarkdownRenderer content={"[a $x$][r]"} />);
    expect(ordinaryMath(linked.container)).toEqual([]);
    expect(linked.container.querySelector("h2")).toBeTruthy();
    expect(ordinaryMath(unlinked.container)).toEqual([{ source: "x", display: false }]);
    linked.rerender(<MarkdownRenderer content={"- [ ] ## [a $y$][r]\n\n[r]: https://example.test"} />);
    expect(ordinaryMath(linked.container)).toEqual([]);
    expect(ordinaryMath(unlinked.container)).toEqual([{ source: "x", display: false }]);
  });

  it("normalizes only formula newlines while keeping code and escaped math literal", () => {
    const content = [
      "Code: `$literal$` and `\\(literal\\)` and \\$escaped$",
      "",
      "```text",
      String.raw`$fenced$ \[fenced\]`,
      "```",
      "",
      "> $$\r\n> x+y\r\n> $$",
    ].join("\n");
    const { container } = render(<MarkdownRenderer content={content} />);
    expect(ordinaryMath(container)).toEqual([{ source: "x+y", display: true }]);
    expect(Array.from(container.querySelectorAll("p > code")).map(node => node.textContent)).toEqual(["$literal$", String.raw`\(literal\)`]);
    expect(container.querySelector("pre code")?.textContent).toBe(String.raw`$fenced$ \[fenced\]`);
    expect(container.textContent).toContain("$escaped$");
  });

  it("settles streamed valid single-dollar math without consuming an earlier currency pair", () => {
    const prefix = `${"A".repeat(240)}\n\n`;
    const partial = `${prefix}$5 和 $10。公式 $E=mc^`;
    const final = `${partial}2$。`;
    const view = render(<MarkdownRenderer content={partial} isStreaming />);
    expect(ordinaryMath(view.container)).toEqual([]);
    for (const streaming of [true, false]) {
      view.rerender(<MarkdownRenderer content={final} isStreaming={streaming} />);
      expect(ordinaryMath(view.container)).toEqual([{ source: "E=mc^2", display: false }]);
      expect(view.container.textContent).toContain("$5 和 $10");
    }
    view.rerender(<MarkdownRenderer key="cold-single-dollar" content={final} />);
    expect(ordinaryMath(view.container)).toEqual([{ source: "E=mc^2", display: false }]);
    expect(view.container.textContent).toContain("$5 和 $10");
  });

  it("keeps many invalid currency and backslash triggers literal across one multiline paragraph", () => {
    const prices = Array.from({ length: 800 }, () => String.raw`$5 和 $10 \notMath`).join("\n");
    const content = `${prices}\n$E=mc^2$ and \\(x+y\\)\n\n> \\[\n> q+r\n> \\]`;
    const { container } = render(<MarkdownRenderer content={content} />);
    expect(ordinaryMath(container)).toEqual([
      { source: "E=mc^2", display: false },
      { source: "x+y", display: false },
      { source: "q+r", display: true },
    ]);
    expect(container.textContent?.match(/\$5 和 \$10/g)).toHaveLength(800);
    expect(container.textContent).toContain(String.raw`\notMath`);
    expect(container.querySelector("blockquote [data-math-source]")?.getAttribute("data-math-source")).toBe("q+r");
  });

  it("renders GFM task lists with checkboxes and preserves marker-suppression classes", () => {
    const { container } = render(<MarkdownRenderer content={"- [ ] todo\n- [x] done"} />);

    // The native read-only checkbox replaces the task marker.
    const checkboxes = container.querySelectorAll('button[role="checkbox"]');
    expect(checkboxes.length).toBe(2);
    // The GFM class names must survive className merging so the CSS can strip markers
    expect(container.querySelector("ul.contains-task-list")).toBeTruthy();
    expect(container.querySelector("li.task-list-item")).toBeTruthy();
  });

  it("does not render Chinese range text with single tildes as strikethrough", () => {
    const { container } = render(
      <MarkdownRenderer content={"北转南风 2~3级，雷雨时短时阵风 6~7级。"} />,
    );

    expect(screen.getByText("北转南风 2~3级，雷雨时短时阵风 6~7级。")).toBeTruthy();
    expect(container.querySelector("del")).toBeNull();
  });

  it("preserves model-authored source lines with bare domains", () => {
    const { container } = render(
      <MarkdownRenderer content={"北京今天阴。\n\n数据来源：中央气象台 nmc.cn"} />,
    );

    expect(screen.getByText("北京今天阴。")).toBeTruthy();
    expect(document.body.textContent).toContain("数据来源：中央气象台 nmc.cn");
    expect(container.querySelector('a[href*="nmc.cn"]')).toBeNull();
  });

  it("preserves source footers, standalone markdown links, and model markers", async () => {
    const { container } = render(
      <MarkdownRenderer
        content={[
          "北京今天晴，气温舒适。",
          "",
          "来源：中国天气网",
          "",
          "[weather.com.cn](https://www.weather.com.cn/weather/101010100.shtml)",
          "、中央气象台 [2]",
        ].join("\n")}
      />,
    );

    expect(screen.getByText("北京今天晴，气温舒适。")).toBeTruthy();
    expect(document.body.textContent).toContain("来源：中国天气网");
    expect(document.body.textContent).toContain("weather.com.cn");
    expect(document.body.textContent).toContain("[2]");
    expect(container.querySelectorAll("a")).toHaveLength(1);
    expect(container.querySelector("a.md-web-link .md-web-link-label")?.textContent).toBe("weather.com.cn");
    expect(container.querySelector("a.md-web-link .brand-icon")).toBeNull();
    const link = screen.getByRole("link", { name: "weather.com.cn" });
    expect(link.getAttribute("href")).toBe("https://www.weather.com.cn/weather/101010100.shtml");
    fireEvent.pointerEnter(link.parentElement!);
    const preview = await screen.findByRole("tooltip", { name: "https://www.weather.com.cn/weather/101010100.shtml" });
    expect(preview.querySelector(".brand-icon")).toBeTruthy();
  });

  it("preserves source text even when a domain suffix is split by whitespace", () => {
    render(
      <MarkdownRenderer
        content={[
          "北京今天晴，风力不大。",
          "",
          "来源：中国天气网 weather.com.c n",
        ].join("\n")}
      />,
    );

    expect(screen.getByText("北京今天晴，风力不大。")).toBeTruthy();
    expect(document.body.textContent).toContain("来源：中国天气网 weather.com.c n");
  });

  it("resolves workspace-relative image paths from the workspace root", () => {
    const originalWorkingDirectory = useAppStore.getState().workingDirectory;
    useAppStore.setState({ workingDirectory: "C:/Desktop/MiniCode" });

    try {
      render(<MarkdownRenderer content={"![local](docs/images/diagram.png)"} />);

      const img = screen.getByRole("img", { name: "local" });
      const src = img.getAttribute("src") || "";
      expect(src).toContain("/api/workspace/raw");
      expect(src).toContain("path=docs%2Fimages%2Fdiagram.png");
      expect(screen.queryByRole("button", { name: "加载图片" })).toBeNull();
    } finally {
      act(() => useAppStore.setState({ workingDirectory: originalWorkingDirectory }));
    }
  });

  it("wraps previewable images in a semantic activation button", () => {
    render(<MarkdownRenderer content={"![inline](data:image/png;base64,AAAA)"} />);

    fireEvent.click(screen.getByRole("button", { name: "在预览中打开 inline" }));

    expect(useAppStore.getState().previewArtifact).toMatchObject({ source: "local", name: "inline" });
  });

  it("preserves bold source footers without treating a country-code domain as a C file", () => {
    const { container } = render(
      <MarkdownRenderer
        content={[
          "北京今天小雨转多云。",
          "",
          "**数据来源：** 中国天气网（weather.com.cn），数据更新时间 2026-07-12 18:00。",
        ].join("\n")}
      />,
    );

    expect(screen.getByText("北京今天小雨转多云。")).toBeTruthy();
    expect(document.body.textContent).toContain("数据来源：");
    expect(document.body.textContent).toContain("weather.com.cn");
    expect(container.querySelector(".md-file-chip")).toBeNull();
  });

  it("preserves compact indexed source footers with titles and URLs", () => {
    const { container } = render(
      <MarkdownRenderer
        content={[
          "今天的主要新闻如下：",
          "",
          "[1] 新浪国际热点小时报 https://news.example/a [2] SBS中文 https://sbs.example/b [3] 新浪英超热点小时报 https://sports.example/c",
        ].join("\n")}
      />,
    );

    expect(screen.getByText("今天的主要新闻如下：")).toBeTruthy();
    expect(document.body.textContent).toContain("新浪国际热点小时报");
    expect(document.body.textContent).toContain("SBS中文");
    expect(document.body.textContent).toContain("news.example");
    expect(container.querySelectorAll("a").length).toBeGreaterThanOrEqual(3);
  });

  it("preserves mixed markdown source footers with escaped citation labels", () => {
    const { container } = render(
      <MarkdownRenderer
        content={[
          "今天的主要新闻如下：",
          "",
          String.raw`[[1\]](https://cj.sina.cn/articles/view/7857201856/1d45362c0019074efw?froms=ggmp) 新浪国际热点小时报 [https://cj.sina.cn/articles/view/7857201856/1d45362c0019074efw](https://cj.sina.cn/articles/view/7857201856/1d45362c0019074efw) [[2\]](https://sports.sina.cn/2026-06-21/detail-iniecryz8006849.d.html?vt=4&cid=72264&node_id=72264) SBS中文 [https://www.sbs.com.au/language/chinese/zh-hans/article/sbs-news-in-chinese/7gz51ti8v](https://www.sbs.com.au/language/chinese/zh-hans/article/sbs-news-in-chinese/7gz51ti8v) [[3\]](https://www.usvigers.com/calendar-of-events/tag/countdown/day/2026-06-21) 新浪英超热点小时报 [https://sports.sina.cn/2026-06-21/detail-iniecryz8006849.d.html](https://sports.sina.cn/2026-06-21/detail-iniecryz8006849.d.html)`,
        ].join("\n")}
      />,
    );

    expect(screen.getByText("今天的主要新闻如下：")).toBeTruthy();
    expect(document.body.textContent).toContain("新浪国际热点小时报");
    expect(document.body.textContent).toContain("SBS中文");
    expect(document.body.textContent).toContain("sina.cn");
    expect(container.querySelectorAll("a").length).toBeGreaterThan(0);
  });

  it("preserves inline domain-only source links and answer prose", () => {
    const { container } = render(
      <MarkdownRenderer
        content={"北半球迎来全年最长白昼[democracynow.org](https://www.democracynow.org/2026/6/19/headlines)。"}
      />,
    );

    expect(document.body.textContent).toContain("北半球迎来全年最长白昼");
    expect(document.body.textContent).toContain("democracynow.org");
    expect(container.querySelectorAll("a")).toHaveLength(1);
  });

  it("keeps source-like markdown links inside fenced code blocks", () => {
    render(
      <MarkdownRenderer
        content={"```md\n[example.com](https://example.com)\n```"}
      />,
    );

    expect(document.body.textContent).toContain("[example.com](https://example.com)");
  });

  it("does not silently delete truncation-looking model text", () => {
    render(
      <MarkdownRenderer
        content={[
          "已检查 `frontend/src.v2/chat/messages/MarkdownRenderer.tsx`。",
          "",
          "...[内容截断]...",
          "",
          "继续看 `frontend/src.v2/chat/messages/citationText.ts`。",
        ].join("\n")}
      />,
    );

    expect(document.body.textContent).toContain("已检查");
    expect(document.body.textContent).toContain("继续看");
    expect(document.body.textContent).toContain("内容截断");
  });

  it("keeps truncation-looking text inside fenced code blocks", () => {
    render(
      <MarkdownRenderer
        content={"```txt\n...[内容截断]...\n[truncated 120 chars]\n```"}
      />,
    );

    expect(document.body.textContent).toContain("...[内容截断]...");
    expect(document.body.textContent).toContain("[truncated 120 chars]");
  });

  it("preserves model-authored citation summary footers without URLs", () => {
    render(
      <MarkdownRenderer
        content={[
          "谈判预计于6月21日上午正式开始。",
          "",
          "来源：[1] 证券时报；[2] 新京报；[3] 纽约时报中文网。信息截至北京时间2026年6月21日21:50。",
        ].join("\n")}
      />,
    );

    expect(screen.getByText("谈判预计于6月21日上午正式开始。")).toBeTruthy();
    expect(document.body.textContent).toContain("来源：[1] 证券时报；[2] 新京报；[3] 纽约时报中文网");
    expect(document.body.textContent).toContain("信息截至");
  });

  it("keeps model-authored inline citation markers without structured citations", () => {
    render(
      <MarkdownRenderer
        content={[
          "第一条新闻来自官方通报 [1]，第二条来自现场发布 [2]。",
          "",
          "来源：[1] 证券时报；[2] 新京报。",
        ].join("\n")}
      />,
    );

    expect(document.body.textContent).toContain("第一条新闻来自官方通报 [1]，第二条来自现场发布 [2]。");
    expect(document.body.textContent).toContain("来源：[1] 证券时报；[2] 新京报。");
  });

  it("keeps bracketed numbers when there is no model-authored source footer", () => {
    render(<MarkdownRenderer content={"数组 arr[1] 是第二个元素，备注 [12] 保留。"} />);

    expect(screen.getByText("数组 arr[1] 是第二个元素，备注 [12] 保留。")).toBeTruthy();
  });

  it("removes structured inline citation markers from answer prose", () => {
    render(
      <MarkdownRenderer
        content={"北京天气参考 [1]，备用来源 [2]。"}
        citations={[{
          source: "https://www.nmc.cn/publish/forecast/ABJ/beijing.html",
          url: "https://www.nmc.cn/publish/forecast/ABJ/beijing.html",
          label: "中央气象台",
          range: [0, 0],
        }]}
      />,
    );

    expect(screen.getByText(/北京天气参考/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "[1]" })).toBeNull();
    expect(document.body.textContent).not.toContain("[1]");
    expect(document.body.textContent).toContain("[2]");
    expect(screen.queryByRole("link", { name: "中央气象台" })).toBeNull();
    expect(document.querySelector(".assistant-inline-source-chip")).toBeNull();
  });

  it("FE-MARKDOWN-GALLERY-CLOSE-RETURNS-ACTIVE-IMAGE: returns focus to the opening image trigger after navigating the gallery, and prevents focus theft across owner switches", async () => {
    useAppStore.setState({
      conversationId: "conv-gallery",
      draft: "KEEP_GALLERY_DRAFT",
      remoteImagePolicy: "allow",
      rightPanelOpen: false,
      rightStackTab: "files",
    });
    const content = "![first](https://assets.example/first.png)\n\n![second](https://assets.example/second.png)";
    const focusinTargets: EventTarget[] = [];
    const recordFocusin = (event: FocusEvent) => {
      if (event.target) focusinTargets.push(event.target);
    };
    document.addEventListener("focusin", recordFocusin);

    try {
      const view = render(<MarkdownRenderer content={content} conversationId="conv-gallery" />);
      const buttonA = screen.getByRole("button", { name: "在预览中打开 first" });
      const buttonB = screen.getByRole("button", { name: "在预览中打开 second" });
      fireEvent.load(within(buttonA).getByRole("img", { name: "first" }));
      fireEvent.load(within(buttonB).getByRole("img", { name: "second" }));

      // 1. Forward: A -> ArrowLeft boundary -> ArrowRight -> B -> ArrowRight boundary -> Escape returns focus to A
      fireEvent.click(buttonA);
      let dialog = screen.getByRole("dialog", { name: "图片预览" });
      focusinTargets.length = 0;

      fireEvent.keyDown(dialog, { key: "ArrowLeft" });
      expect(within(dialog).getByRole("img", { name: "first" })).toBeTruthy();

      fireEvent.keyDown(dialog, { key: "ArrowRight" });
      expect(within(dialog).getByRole("img", { name: "second" }).getAttribute("src")).toBe("https://assets.example/second.png");

      fireEvent.keyDown(dialog, { key: "ArrowRight" });
      expect(within(dialog).getByRole("img", { name: "second" })).toBeTruthy();

      fireEvent.keyDown(dialog, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "图片预览" })).toBeNull());
      await act(async () => { await Promise.resolve(); });
      expect(document.activeElement).toBe(buttonA);
      expect(focusinTargets).not.toContain(buttonB);
      expect(useAppStore.getState().draft).toBe("KEEP_GALLERY_DRAFT");
      expect(useAppStore.getState().conversationId).toBe("conv-gallery");

      // 2. Close button: A -> ArrowRight -> B -> close button returns focus to A
      fireEvent.click(buttonA);
      dialog = screen.getByRole("dialog", { name: "图片预览" });
      focusinTargets.length = 0;
      fireEvent.keyDown(dialog, { key: "ArrowRight" });
      expect(within(dialog).getByRole("img", { name: "second" })).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "关闭图片预览" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "图片预览" })).toBeNull());
      await act(async () => { await Promise.resolve(); });
      expect(document.activeElement).toBe(buttonA);
      expect(focusinTargets).not.toContain(buttonB);

      // 3. Reverse: B -> ArrowLeft -> A -> Escape returns focus to B
      fireEvent.click(buttonB);
      dialog = screen.getByRole("dialog", { name: "图片预览" });
      focusinTargets.length = 0;
      fireEvent.keyDown(dialog, { key: "ArrowLeft" });
      expect(within(dialog).getByRole("img", { name: "first" }).getAttribute("src")).toBe("https://assets.example/first.png");
      fireEvent.keyDown(dialog, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "图片预览" })).toBeNull());
      await act(async () => { await Promise.resolve(); });
      expect(document.activeElement).toBe(buttonB);
      expect(focusinTargets).not.toContain(buttonA);

      // 4. Owner switch / detached trigger guard: switching conversation closes gallery without returning focus to old buttonA
      fireEvent.click(buttonA);
      expect(screen.getByRole("dialog", { name: "图片预览" })).toBeTruthy();
      focusinTargets.length = 0;
      view.rerender(<MarkdownRenderer content={content} conversationId="conv-other" />);
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "图片预览" })).toBeNull());
      await act(async () => { await Promise.resolve(); });
      expect(document.activeElement).not.toBe(buttonA);
      expect(focusinTargets).not.toContain(buttonA);
    } finally {
      document.removeEventListener("focusin", recordFocusin);
      useAppStore.setState({ rightPanelOpen: false, rightStackTab: "files", draft: "" });
    }
  });

  it("FE-MARKDOWN-GALLERY-SOURCE-SNAPSHOT-STALE: closes open gallery when registered image snapshot changes, while preserving state on text-only updates and unapproved placeholders", async () => {
    const first = "https://assets.example/snap-a.png";
    const second = "https://assets.example/snap-b.png";
    const third = "https://assets.example/snap-c.png";
    const unapproved = "https://untrusted.example/snap-pending.png";
    const twoImages = `![snap-a](${first})\n\n![snap-b](${second})`;

    useAppStore.setState({
      conversationId: "conv-snapshot",
      remoteImagePolicy: "ask",
      allowedRemoteImageDomains: ["assets.example"],
    });

    const approveAndLoad = (alt: string) => {
      const btn = screen.getByRole("button", { name: `在预览中打开 ${alt}` });
      fireEvent.load(within(btn).getByRole("img", { name: alt }));
      return btn;
    };

    const view = render(<MarkdownRenderer content={twoImages} conversationId="conv-snapshot" isStreaming />);
    const btnA = approveAndLoad("snap-a");
    const btnB = approveAndLoad("snap-b");

    // 1. Open from A, navigate to B, zoom in, then perform text-only update + streaming finalization -> gallery stays open at B with zoom intact
    fireEvent.click(btnA);
    let dialog = screen.getByRole("dialog", { name: "图片预览" });
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    const dialogImg = within(dialog).getByRole("img", { name: "snap-b" }) as HTMLImageElement;
    const viewport = within(dialog).getByTestId("image-preview-dismiss-area") as HTMLElement;
    viewport.getBoundingClientRect = () => ({
      width: 800, height: 600, top: 0, left: 0, right: 800, bottom: 600, x: 0, y: 0, toJSON: () => ({}),
    });
    Object.defineProperties(dialogImg, {
      naturalWidth: { configurable: true, value: 800 },
      naturalHeight: { configurable: true, value: 600 },
    });
    fireEvent.load(dialogImg);
    fireEvent.click(within(dialog).getByRole("button", { name: "放大图片" }));
    const zoomedText = dialog.querySelector(".mc-image-view-dialog-zoom-value")?.textContent;
    expect(zoomedText).toBeTruthy();

    view.rerender(<MarkdownRenderer content={`${twoImages}\n\nAppended text paragraph`} conversationId="conv-snapshot" isStreaming={false} />);
    await act(async () => { await Promise.resolve(); });
    dialog = screen.getByRole("dialog", { name: "图片预览" });
    expect(within(dialog).getByRole("img", { name: "snap-b" })).toBeTruthy();
    expect(dialog.querySelector(".mc-image-view-dialog-zoom-value")?.textContent).toBe(zoomedText);

    // 2. Adding an unapproved remote image (ask policy placeholder, no <img> registered) keeps the gallery open
    view.rerender(<MarkdownRenderer content={`${twoImages}\n\n![pending-c](${unapproved})`} conversationId="conv-snapshot" />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole("dialog", { name: "图片预览" })).toBeTruthy();
    expect(screen.getByText("未验证的图片")).toBeTruthy();

    // 3. Removing currently viewed B (opening trigger A still connected) invalidates & closes gallery and restores focus to A
    view.rerender(<MarkdownRenderer content={`![snap-a](${first})`} conversationId="conv-snapshot" />);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "图片预览" })).toBeNull());
    await act(async () => { await Promise.resolve(); });
    expect(document.activeElement).toBe(btnA);

    // 4. Removing the opening trigger itself closes gallery cleanly without focusing detached node
    view.rerender(<MarkdownRenderer content={twoImages} conversationId="conv-snapshot" />);
    const reopenedB = approveAndLoad("snap-b");
    fireEvent.click(reopenedB);
    expect(screen.getByRole("dialog", { name: "图片预览" })).toBeTruthy();
    view.rerender(<MarkdownRenderer content={`![snap-a](${first})`} conversationId="conv-snapshot" />);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "图片预览" })).toBeNull());
    expect(reopenedB.isConnected).toBe(false);
    expect(document.activeElement).not.toBe(reopenedB);

    // 5. Reordering [A, B] -> [B, A] invalidates & closes open gallery
    view.rerender(<MarkdownRenderer content={twoImages} conversationId="conv-snapshot" />);
    const orderedA = approveAndLoad("snap-a");
    approveAndLoad("snap-b");
    fireEvent.click(orderedA);
    expect(screen.getByRole("dialog", { name: "图片预览" })).toBeTruthy();
    view.rerender(<MarkdownRenderer content={`![snap-b](${second})\n\n![snap-a](${first})`} conversationId="conv-snapshot" />);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "图片预览" })).toBeNull());

    // 6. Appending a newly allowed image [A, B] -> [A, B, C] invalidates & closes open gallery
    view.rerender(<MarkdownRenderer content={twoImages} conversationId="conv-snapshot" />);
    fireEvent.click(approveAndLoad("snap-a"));
    expect(screen.getByRole("dialog", { name: "图片预览" })).toBeTruthy();
    view.rerender(<MarkdownRenderer content={`${twoImages}\n\n![snap-c](${third})`} conversationId="conv-snapshot" />);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "图片预览" })).toBeNull());
  });

  it("FE8-06: toggles Mermaid source/diagram, exposes full file/folder context menus, and blocks file:///data:image hyperlinks", async () => {
    vi.mocked(mermaid.render).mockResolvedValueOnce({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 60"><text>GraphOK</text></svg>',
    });
    const mermaidView = render(<MarkdownRenderer content={"```mermaid\nflowchart TD\nA --> B\n```"} />);
    await screen.findByRole("img", { name: "Mermaid 图表" });
    fireEvent.click(screen.getByRole("button", { name: "图表选项" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "查看源码" }));
    expect(mermaidView.getByTestId("md-mermaid-source-bar")).toBeTruthy();
    expect(mermaidView.container.querySelector("pre")?.textContent).toContain("A --> B");
    fireEvent.click(screen.getByRole("button", { name: "查看图表" }));
    expect(screen.getByRole("img", { name: "Mermaid 图表" })).toBeTruthy();
    mermaidView.unmount();

    // File/Generic/Folder context menus + markdownUrlTransform security check
    const linksView = render(
      <MarkdownRenderer
        workspaceRoot="/workspace"
        content={[
          "[app.ts](src/app.ts)",
          "[report.pdf](report.pdf)",
          "[docs/](docs/)",
          "[bad-file](file:///etc/hosts.png)",
          "[bad-data](data:image/png;base64,iVBORw0KGgo=)",
        ].join("\n\n")}
      />,
    );
    // FileReferenceChip context menu has Save as & Copy file contents
    fireEvent.contextMenu(screen.getByRole("button", { name: "app.ts" }));
    expect(screen.getByRole("menuitem", { name: "另存为…" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "复制文件内容" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });

    // GenericFileReferenceChip has enabled primary preview action (no disabled placeholder)
    fireEvent.contextMenu(screen.getByRole("button", { name: "report.pdf" }));
    const previewItem = screen.getByRole("menuitem", { name: "预览文件" });
    expect(previewItem.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.keyDown(document, { key: "Escape" });

    // FolderReferenceChip now opens a context menu with Reveal & Copy path
    fireEvent.contextMenu(screen.getByRole("button", { name: "docs/" }));
    expect(screen.getByRole("menuitem", { name: "在文件树中显示" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "复制路径" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });

    // External file:/// and data:image/ hyperlinks are sanitized (never executable hrefs)
    const badFileLink = linksView.container.querySelector('a[href^="file://"]');
    const badDataLink = linksView.container.querySelector('a[href^="data:image"]');
    expect(badFileLink).toBeNull();
    expect(badDataLink).toBeNull();
    linksView.unmount();
  });

  it("W11UI-25: renders inline MarkdownVideo player with speed/PiP/fullscreen/unavailable fallback and collapsible YAML frontmatter card", () => {
    const content = [
      "---",
      "title: Release Notes",
      "author: MiniCode",
      "tags:",
      "  - parity",
      "  - markdown",
      "---",
      "",
      "![Demo](https://cdn.example.com/demo.mp4)",
    ].join("\n");
    const view = render(<MarkdownRenderer content={content} />);

    // Collapsible frontmatter card (collapsed by default, strips raw ---)
    const card = view.getByTestId("md-frontmatter-card") as HTMLDetailsElement;
    expect(card.open).toBe(false);
    expect(card.textContent).toContain("Release Notes");
    expect(card.textContent).toContain("parity, markdown");
    expect(view.container.textContent).not.toContain("---");

    // Inline MarkdownVideo player with speed selector, PiP, fullscreen
    const video = view.container.querySelector("video") as HTMLVideoElement | null;
    expect(video).toBeTruthy();
    expect(video?.getAttribute("src")).toBe("https://cdn.example.com/demo.mp4");
    const speed = view.getByTestId("md-video-speed") as HTMLSelectElement;
    fireEvent.change(speed, { target: { value: "1.5" } });
    expect(video?.playbackRate).toBe(1.5);
    expect(view.getByTestId("md-video-pip")).toBeTruthy();
    expect(view.getByTestId("md-video-fullscreen")).toBeTruthy();

    // Decode error transitions cleanly to unavailable fallback state
    fireEvent.error(video!);
    expect(view.container.querySelector("video")).toBeNull();
    expect(view.container.textContent).toContain("视频不可用");
  });
});
