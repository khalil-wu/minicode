// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

const previewMock = vi.fn();

vi.mock("../../protocol/file-workspace", () => ({
  readFileWorkspacePreview: (...args: unknown[]) => previewMock(...args),
}));

import * as apiMod from "../../protocol/api";
import { LanguageProvider } from "../../i18n";
import { FileViewerLspReferences } from "./FileViewerLspReferences";
import { getLanguageServerMode, probeFileViewerLspStatus, queryFileViewerLsp } from "./lsp-client";
import { resolveIdentifierFromMouseEvent } from "./lsp-identifiers";
import {
  buildLspSnippetPreview,
  classifyReferenceKindAtRange,
  hydrateCrossFileLspPreviews,
  normalizeLspLocations,
  type LspLocationEntry,
} from "./lsp-locations";

describe("File viewer language navigation and reference previews", () => {
  beforeEach(() => {
    previewMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("FE-008: routes TypeScript/JavaScript to real backend LSP and surfaces paused/unavailable/timeout/unsupported/unconfigured statuses", async () => {
    expect(getLanguageServerMode("typescript")).toBe("backend");
    expect(getLanguageServerMode("typescriptreact")).toBe("backend");
    expect(getLanguageServerMode("javascript")).toBe("backend");
    expect(getLanguageServerMode("javascriptreact")).toBe("backend");
    expect(getLanguageServerMode("plaintext")).toBe("unsupported");

    const fetchSpy = vi.spyOn(apiMod, "fetchWithTimeout");

    // 1. Real TS semantic response with unconfigured warning and server referenceType
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: "unconfigured",
          capabilities: { definitionProvider: true, typeDefinitionProvider: true, implementationProvider: true, referencesProvider: true },
          result: [
            {
              uri: "file:///ws/src/lib.ts",
              range: { start: { line: 0, character: 16 }, end: { line: 0, character: 26 } },
              referenceType: "declaration",
              lineText: "export function formatName(x: string) { return x; }",
            },
            {
              uri: "file:///ws/src/app.ts",
              range: { start: { line: 1, character: 12 }, end: { line: 1, character: 15 } },
              referenceType: "call",
              lineText: "const out = fmt(user.id);",
            },
          ],
        }),
        { status: 200 },
      ),
    );
    const tsOutcome = await queryFileViewerLsp({
      workspaceRoot: "/ws",
      filePath: "/ws/src/app.ts",
      content: 'import { formatName as fmt } from "./lib";\nconst out = fmt(user.id);\n',
      language: "typescript",
      method: "references",
      line: 2,
      character: 12,
      symbolName: "fmt",
    });
    expect(tsOutcome.ok).toBe(true);
    expect(tsOutcome.status).toBe("unconfigured");
    expect(tsOutcome.engine).toBe("backend_lsp");
    expect(tsOutcome.locations).toHaveLength(2);
    expect(tsOutcome.locations[0].kind).toBe("definition");
    expect(tsOutcome.locations[0].snippet).toContain("export function formatName");
    expect(tsOutcome.locations[1].kind).toBe("calls");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // 2. Unavailable server (503) NEVER falls back to text search
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ detail: { code: "editor.language_unavailable", status: "unavailable", message: "typescript-language-server not installed" } }),
        { status: 503 },
      ),
    );
    const unavailable = await queryFileViewerLsp({
      workspaceRoot: "/ws",
      filePath: "/ws/src/app.ts",
      content: "const user: User = { id: '1' };\n",
      language: "typescript",
      method: "typeDefinition",
      line: 1,
      character: 6,
      symbolName: "user",
    });
    expect(unavailable.ok).toBe(false);
    expect(unavailable.status).toBe("unavailable");
    expect(unavailable.locations).toEqual([]);
    expect(unavailable.error).toContain("typescript-language-server not installed");

    // 3. Paused language server
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ disabled: true, disabled_reason: "language_disabled", status: "paused", result: [] }),
        { status: 200 },
      ),
    );
    const paused = await queryFileViewerLsp({
      workspaceRoot: "/ws",
      filePath: "/ws/src/app.ts",
      content: "const user = 1;\n",
      language: "typescript",
      method: "definition",
      line: 1,
      character: 6,
    });
    expect(paused.ok).toBe(false);
    expect(paused.status).toBe("paused");
    expect(paused.disabled).toBe(true);

    // 4. Timeout (504)
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ detail: { code: "editor.language_timeout", status: "timeout", message: "Timed out" } }),
        { status: 504 },
      ),
    );
    const timedOut = await queryFileViewerLsp({
      workspaceRoot: "/ws",
      filePath: "/ws/src/app.ts",
      content: "const user = 1;\n",
      language: "typescript",
      method: "implementation",
      line: 1,
      character: 6,
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.status).toBe("timeout");

    // 5. Unsupported capability (200 status=unsupported)
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ status: "unsupported", result: [], capabilities: { definitionProvider: true, implementationProvider: false } }),
        { status: 200 },
      ),
    );
    const unsupportedCap = await queryFileViewerLsp({
      workspaceRoot: "/ws",
      filePath: "/ws/src/app.ts",
      content: "interface Greeter {}\n",
      language: "typescript",
      method: "implementation",
      line: 1,
      character: 10,
    });
    expect(unsupportedCap.ok).toBe(false);
    expect(unsupportedCap.status).toBe("unsupported");

    // 6. Status probe reflects real backend status
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: "unavailable", reason: "server_not_installed", server_id: "typescript-language-server" }), { status: 200 }),
    );
    const probe = await probeFileViewerLspStatus({ workspaceRoot: "/ws", language: "typescript" });
    expect(probe.status).toBe("unavailable");
    expect(probe.serverId).toBe("typescript-language-server");
  });

  it("FE-008: resolves the exact 2nd occurrence column on the same line from selection or token span", () => {
    const lineText = "const out = fmt(a) + fmt(b);";
    const row = document.createElement("div");
    const code = document.createElement("code");
    const prefix = document.createElement("span");
    prefix.textContent = "const out = fmt(a) + ";
    const secondTok = document.createElement("span");
    secondTok.textContent = "fmt";
    const suffix = document.createElement("span");
    suffix.textContent = "(b);";
    code.append(prefix, secondTok, suffix);
    row.append(code);
    document.body.append(row);
    try {
      const hit = resolveIdentifierFromMouseEvent(
        { clientX: 0, clientY: 0, target: secondTok, currentTarget: row },
        lineText,
      );
      expect(hit).toEqual({ name: "fmt", character: 21 });
    } finally {
      row.remove();
    }
  });

  it("FE-010: classifies same-line occurrences individually and hydrates cross-file previews with accurate range highlights and failure handling", async () => {
    // Same-line multiple occurrences: write + read + calls
    const multiLine = "    total = compute(total) + compute(1)";
    expect(
      classifyReferenceKindAtRange(multiLine, { start: { line: 0, character: 4 }, end: { line: 0, character: 9 } }, "total"),
    ).toBe("write");
    expect(
      classifyReferenceKindAtRange(multiLine, { start: { line: 0, character: 20 }, end: { line: 0, character: 25 } }, "total"),
    ).toBe("read");
    expect(
      classifyReferenceKindAtRange(multiLine, { start: { line: 0, character: 12 }, end: { line: 0, character: 19 } }, "compute"),
    ).toBe("calls");
    expect(
      classifyReferenceKindAtRange(multiLine, { start: { line: 0, character: 29 }, end: { line: 0, character: 36 } }, "compute"),
    ).toBe("calls");

    const previewSpan = buildLspSnippetPreview(multiLine, {
      start: { line: 0, character: 29 },
      end: { line: 0, character: 36 },
    });
    expect(previewSpan.text).toBe("total = compute(total) + compute(1)");
    expect(previewSpan.text.slice(previewSpan.highlightStart, previewSpan.highlightEnd)).toBe("compute");

    // Neither current-file source nor a server-supplied preview line implies semantic metadata.
    const untypedPreviews = normalizeLspLocations([
      { uri: "file:///ws/src/main.py", range: { start: { line: 0, character: 4 }, end: { line: 0, character: 17 } } },
      { uri: "file:///ws/src/inline.py", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 13 } }, lineText: "compute_total(items)" },
    ], "/ws", "/ws/src/main.py", ["def compute_total(items):"], "compute_total");
    expect(untypedPreviews.map(entry => entry.previewStatus)).toEqual(["ready", "ready"]);
    expect(untypedPreviews.every(entry => entry.kind === undefined)).toBe(true);

    // Cross-file normalization does NOT fabricate `${relativePath}:${line}` or default kind to `read`
    const normalized = normalizeLspLocations(
      [
        { uri: "file:///ws/src/other.py", range: { start: { line: 0, character: 4 }, end: { line: 0, character: 17 } } },
        { uri: "file:///ws/src/other.py", range: { start: { line: 1, character: 0 }, end: { line: 1, character: 13 } } },
        { uri: "file:///ws/src/other.py", range: { start: { line: 2, character: 11 }, end: { line: 2, character: 24 } } },
        { uri: "file:///ws/src/unreadable.py", range: { start: { line: 4, character: 2 }, end: { line: 4, character: 15 } } },
      ],
      "/ws",
      "/ws/src/main.py",
      ["from other import compute_total"],
      "compute_total",
    );
    expect(normalized.every((entry) => entry.previewStatus === "loading")).toBe(true);
    expect(normalized.every((entry) => entry.snippet === "")).toBe(true);
    expect(normalized.every((entry) => entry.kind === undefined)).toBe(true);

    // Hydrate cross-file previews: reads unique files once per path, classifies accurately, and keeps failed file unknown
    previewMock.mockImplementation(async (_owner: unknown, filePath: string) => {
      if (filePath.endsWith("other.py")) {
        return {
          path: "src/other.py",
          file_name: "other.py",
          kind: "text",
          media_type: "text/plain",
          truncated: false,
          content: "def compute_total(items):\ncompute_total = 0\n    return compute_total(items)\n",
        };
      }
      throw new Error("Permission denied");
    });

    const owner = { scopeId: "home:/ws", conversationId: null, executionCwd: "/ws", browserRoot: "/ws" };
    const hydrated = await hydrateCrossFileLspPreviews({
      locations: normalized,
      owner,
      symbolName: "compute_total",
    });

    // Unique file batching: 3 locations in other.py -> only 1 read for other.py + 1 for unreadable.py.
    // FE-035: when server omits `referenceType`, never fabricate kind via regex fallback!
    expect(previewMock).toHaveBeenCalledTimes(2);
    expect(hydrated[0]).toMatchObject({
      previewStatus: "ready",
      snippet: "def compute_total(items):",
    });
    expect(hydrated[0].kind).toBeUndefined();
    expect(hydrated[1]).toMatchObject({
      previewStatus: "ready",
      snippet: "compute_total = 0",
    });
    expect(hydrated[1].kind).toBeUndefined();
    expect(hydrated[2]).toMatchObject({
      previewStatus: "ready",
      snippet: "return compute_total(items)",
    });
    expect(hydrated[2].kind).toBeUndefined();
    expect(hydrated[3]).toMatchObject({
      previewStatus: "unavailable",
      snippet: "",
      preview: null,
    });
    expect(hydrated[3].kind).toBeUndefined();

    // Without server `referenceType`, filter tabs are NOT rendered; when >= 2 server kinds exist on `references`, tabs render,
    // and on `definition` method, filter tabs are NEVER rendered even with server kinds!
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const { rerender } = render(
      <FileViewerLspReferences
        method="references"
        symbolName="compute_total"
        language="python"
        loading={false}
        error=""
        status="unconfigured"
        locations={hydrated}
        onSelectLocation={onSelect}
        onFixInChat={() => {}}
        onClose={onClose}
      />,
    );

    const panel = screen.getByTestId("file-viewer-lsp-panel");
    expect(within(panel).queryAllByRole("tab")).toHaveLength(0);

    // Unconfigured warning banner is displayed
    expect(within(panel).getByRole("status", { name: "" }).textContent).toContain("未归属已配置的项目");
    expect(within(panel).getByRole("status", { name: "4+" }).textContent).toBe("4+");

    // Highlighted marks exist for real code previews, and failed row displays Preview unavailable without a kind badge
    const marks = panel.querySelectorAll("mark.mc-file-viewer-lsp-match");
    expect(marks).toHaveLength(3);
    expect(Array.from(marks).every((el) => el.textContent === "compute_total")).toBe(true);
    const unavailableRow = panel.querySelector<HTMLElement>('[data-preview-status="unavailable"]');
    expect(unavailableRow?.textContent).toContain("预览不可用");
    expect(unavailableRow?.querySelector(".mc-file-viewer-lsp-kind")).toBeNull();

    // Server-provided referenceType on `definition` MUST NOT render filter tabs
    const serverClassified = [
      { ...hydrated[0], kind: "definition" as const },
      { ...hydrated[1], kind: "write" as const },
      { ...hydrated[2], kind: "calls" as const },
      hydrated[3],
    ];
    rerender(
      <FileViewerLspReferences
        method="definition"
        symbolName="compute_total"
        language="python"
        loading={false}
        error=""
        status="unconfigured"
        locations={serverClassified}
        onSelectLocation={onSelect}
        onFixInChat={() => {}}
        onClose={onClose}
      />,
    );
    expect(within(panel).queryAllByRole("tab")).toHaveLength(0);

    // Server-provided >= 2 referenceType kinds on `references` DOES render filter tabs and filters cleanly
    rerender(
      <FileViewerLspReferences
        method="references"
        symbolName="compute_total"
        language="python"
        loading={false}
        error=""
        status="unconfigured"
        locations={serverClassified}
        onSelectLocation={onSelect}
        onFixInChat={() => {}}
        onClose={onClose}
      />,
    );
    expect(within(panel).getByRole("tablist", { name: "引用类型" })).toBeTruthy();
    expect(within(panel).getByText("Tab").tagName).toBe("KBD");
    expect(within(panel).queryByRole("tab", { name: /读取/ })).toBeNull();
    for (const [kind, count] of [["全部", 4], ["声明", 1], ["写入", 1], ["调用", 1]] as const) {
      fireEvent.click(within(panel).getByRole("tab", { name: kind }));
      expect(within(panel).getByRole("status", { name: count + "+" }).textContent).toBe(count + "+");
      expect(within(panel).getByRole("tabpanel").querySelectorAll("[data-location-result]")).toHaveLength(count);
    }
    const visibleRows = panel.querySelectorAll('[data-location-result="true"]');
    expect(visibleRows).toHaveLength(1);
    expect(visibleRows[0].textContent).toContain("return compute_total(items)");
  });

  it.each([
    { locale: "zh-CN" as const, loadingText: "正在加载…", empty: "未找到用法", count: "1 条结果", open: "打开 a.ts，第 1 行，第 1 列" },
    { locale: "en-US" as const, loadingText: "Loading…", empty: "No usages found", count: "1 Result", open: "Open a.ts, line 1, column 1" },
  ])("FE-010: distinguishes waiting, no usages and the filtered total in $locale", ({ locale, loadingText, empty, count, open }) => {
    const props = {
      method: "references" as const, symbolName: "x", language: "typescript", error: "",
      onSelectLocation: vi.fn(), onFixInChat: vi.fn(), onClose: vi.fn(),
    };
    const view = (loading: boolean, locations: LspLocationEntry[]) => (
      <LanguageProvider locale={locale}>
        <FileViewerLspReferences {...props} loading={loading} status={loading ? undefined : "success"} locations={locations} />
      </LanguageProvider>
    );
    const { rerender } = render(view(true, []));
    expect(screen.getByRole("status").textContent).toBe(loadingText);
    expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("true");
    rerender(view(false, []));
    expect(screen.getByRole("status").textContent).toBe(empty);
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByRole("button", { name: /在聊天中修复|Fix in chat/ })).toBeNull();
    rerender(<LanguageProvider locale={locale}>
      <FileViewerLspReferences {...props} loading={false} status="incomplete" locations={[]} />
    </LanguageProvider>);
    expect(screen.getByRole("status", { name: "0+" }).textContent).toBe("0+");
    expect(screen.queryByText(empty)).toBeNull();

    const locations = normalizeLspLocations([{
      referenceType: "read", uri: "file:///ws/a.ts",
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    }], "/ws", "/ws/a.ts", ["x()"], "x");
    rerender(view(false, locations));
    expect(screen.getByRole("status").textContent).toBe(count);
    fireEvent.click(screen.getByRole("button", { name: open }));
    expect(props.onSelectLocation).toHaveBeenCalledWith(locations[0]);
    expect(props.onFixInChat).not.toHaveBeenCalled();
  });

  it("FE-010: orders raw types per service, keeps unknown types distinct and cycles only visible tabs", () => {
    const locations = normalizeLspLocations(
      ["declaration", "write", "alias", "read", "call", "alias", "all", undefined].map((referenceType, line) => ({
        referenceType, uri: "file:///ws/a.ts",
        range: { start: { line, character: 0 }, end: { line, character: 1 } },
      })),
      "/ws", "/ws/a.ts", Array(8).fill("x()"), "x",
    );
    const props = {
      method: "references" as const, symbolName: "x", language: "typescript", loading: false,
      error: "", locations, onSelectLocation: vi.fn(), onFixInChat: vi.fn(), onClose: vi.fn(),
    };
    const { rerender } = render(<FileViewerLspReferences {...props} />);
    const tabs = () => screen.getAllByRole("tab").map((tab) => tab.textContent);
    const checkSelection = (name: string, count: number) => {
      const tab = screen.getByRole("tab", { selected: true });
      expect(tab.textContent).toBe(name);
      expect(tab.tabIndex).toBe(0);
      for (const inactive of screen.getAllByRole("tab", { selected: false })) expect(inactive.tabIndex).toBe(-1);
      const results = screen.getByRole("tabpanel", { name });
      expect(results.id).toBe(tab.getAttribute("aria-controls"));
      expect(results.getAttribute("aria-labelledby")).toBe(tab.id);
      expect(results.querySelectorAll("[data-location-result]")).toHaveLength(count);
      expect(screen.getByRole("status").textContent).toBe(count + " 条结果");
    };
    expect(tabs()).toEqual(["全部", "alias", "all", "调用", "声明", "读取", "写入"]);
    checkSelection("全部", 8);
    const order = ["missing", "write", "read", "write", "call", "declaration"];
    rerender(<FileViewerLspReferences {...props} capabilities={{ referenceTypeOrder: order }} />);
    expect(tabs()).toEqual(["全部", "写入", "读取", "调用", "声明", "alias", "all"]);
    const panel = screen.getByTestId("file-viewer-lsp-panel");
    for (const type of ["写入", "读取", "调用", "声明", "alias"]) {
      fireEvent.click(screen.getByRole("tab", { name: type }));
      checkSelection(type, type === "alias" ? 2 : 1);
    }
    for (const [key, shiftKey, name, count] of [
      ["Tab", false, "all", 1], ["Tab", false, "全部", 8], ["Tab", true, "all", 1],
      ["Home", false, "全部", 8], ["ArrowRight", false, "写入", 1], ["ArrowLeft", false, "全部", 8],
      ["ArrowLeft", false, "all", 1], ["ArrowRight", false, "全部", 8], ["End", false, "all", 1],
    ] as const) {
      const current = screen.getByRole("tab", { selected: true });
      expect(fireEvent.keyDown(current, { key, shiftKey })).toBe(false);
      checkSelection(name, count);
      expect(document.activeElement).toBe(screen.getByRole("tab", { selected: true }));
    }
    for (const modifiers of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }, { isComposing: true }]) {
      expect(fireEvent.keyDown(panel, { key: "Tab", ...modifiers })).toBe(true);
      checkSelection("all", 1);
    }
    fireEvent.keyDown(panel, { key: "ArrowDown" });
    expect(document.activeElement).toBe(panel.querySelector("[data-location-result]"));
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    checkSelection("全部", 8);
    fireEvent.click(screen.getByRole("tab", { name: "all" }));
    rerender(<FileViewerLspReferences {...props} locations={locations.slice(0, 2)} capabilities={{ referenceTypeOrder: ["write"] }} />);
    expect(tabs()).toEqual(["全部", "写入", "声明"]);
    checkSelection("全部", 2);
    fireEvent.keyDown(panel, { key: "ArrowDown" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(panel.querySelectorAll("[data-location-result]")[1]);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(panel.querySelector("[data-location-result]"));
    rerender(<FileViewerLspReferences {...props} locations={locations.slice(0, 1)} />);
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByText("Tab")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("1 条结果");
    expect(fireEvent.keyDown(panel, { key: "Tab" })).toBe(true);
  });

  it("FE-010: respects AbortSignal during cross-file preview hydration", async () => {
    const controller = new AbortController();
    let resolveRead!: (value: unknown) => void;
    previewMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolveRead = resolve; }),
    );
    const onProgress = vi.fn();
    const initial: LspLocationEntry[] = normalizeLspLocations(
      [{ uri: "file:///ws/src/a.py", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } } }],
      "/ws",
      "/ws/src/main.py",
      [],
      "foo",
    );
    const pending = hydrateCrossFileLspPreviews({
      locations: initial,
      owner: { scopeId: "home:/ws", conversationId: null, executionCwd: "/ws", browserRoot: "/ws" },
      symbolName: "foo",
      signal: controller.signal,
      onProgress,
    });
    controller.abort();
    resolveRead({ path: "src/a.py", file_name: "a.py", kind: "text", media_type: "text/plain", truncated: false, content: "foo()\n" });
    await pending;
    expect(onProgress).not.toHaveBeenCalled();
  });
});
