// @vitest-environment jsdom
import * as saver from "../lib/save-blob";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { artifactSessionClient as client } from "../lib/artifact-session-client";
import { LanguageProvider } from "../i18n";
import { PresentationEditor } from "./PresentationEditor";
import { WorkbookEditor } from "./WorkbookEditor";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each(["spreadsheet", "presentation"] as const)("keeps the unsaved %s session across language changes and releases it on close", async (artifactType) => {
  const workbook = artifactType === "spreadsheet";
  const Editor = workbook ? WorkbookEditor : PresentationEditor;
  const create = vi.spyOn(client, "create");
  const renderEditor = (locale: "en-US" | "zh-CN") => (
    <LanguageProvider locale={locale}><Editor onClose={vi.fn()} /></LanguageProvider>
  );
  const view = render(renderEditor("en-US"));
  const syncId = workbook ? "workbook-sync-state" : "presentation-sync-state";
  await screen.findByTestId(syncId);
  const { snapshot: { sessionId } } = await create.mock.results[0].value;
  try {
    await act(async () => {
      await client.applyOps(sessionId, [workbook
        ? { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: "draft" }
        : { type: "slide.setSpeakerNotes", slideId: "slide-1", speakerNotes: "draft" }]);
    });
    expect(screen.getByTestId(syncId).textContent).toContain("Unsaved");
    await act(async () => view.rerender(renderEditor("zh-CN")));
    expect.soft(screen.getByTestId(syncId).textContent).toContain("未保存");
    expect.soft(create).toHaveBeenCalledOnce();
    view.unmount();
    expect(await client.get(sessionId)).toBeNull();
  } finally {
    await client.close(sessionId);
  }
});

it.each(["spreadsheet", "presentation"] as const)("keeps %s edits made after a delayed save", async (artifactType) => {
  const workbook = artifactType === "spreadsheet";
  const Editor = workbook ? WorkbookEditor : PresentationEditor;
  const { snapshot: { sessionId } } = await client.create({ artifactType });
  const edit = (value: string) => act(async () => {
    await client.applyOps(sessionId, [workbook
      ? { type: "cell.set", sheetId: "sheet-1", cell: "A1", value }
      : { type: "slide.setSpeakerNotes", slideId: "slide-1", speakerNotes: value }]);
  });
  try {
    const events = vi.spyOn(client, "onEvent");
    render(<Editor sessionId={sessionId} onClose={vi.fn()} />);
    const sync = await screen.findByTestId(workbook ? "workbook-sync-state" : "presentation-sync-state");
    await edit("first");
    const save = client.markSaved.bind(client);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(client, "markSaved").mockImplementationOnce(async (id) => {
      const result = await save(id);
      await gate;
      return result;
    });
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/ }));
    expect(client.markSaved).toHaveBeenCalledOnce();
    const saved = await client.get(sessionId);
    await edit("second");
    const listener = events.mock.calls.at(-1)![0];
    const event = { event: "session.saved", sessionId, revision: saved!.revision };
    act(() => listener(event));
    expect(sync.dataset.tone).toBe("dirty");
    act(() => listener({ ...event, snapshot: saved! }));
    expect(sync.dataset.tone).toBe("dirty");
    await act(async () => { release(); });
    expect(sync.dataset.tone).toBe("dirty");
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/ }));
    await act(async () => {});
    expect(sync.dataset.tone).toBe("synced");
  } finally {
    await client.close(sessionId);
  }
});

it.each(["spreadsheet", "presentation"] as const)("retains %s edits while Save As is open", async (artifactType) => {
  const workbook = artifactType === "spreadsheet";
  const Editor = workbook ? WorkbookEditor : PresentationEditor;
  const { snapshot: { sessionId } } = await client.create({ artifactType });
  try {
    vi.stubGlobal("__MINICODE_RUNTIME__", { desktop: { platformInfo: { isDesktop: true }, saveFile: vi.fn() } });
    const save = vi.spyOn(saver, "saveBlobFile").mockResolvedValue(true).mockImplementationOnce(async () => {
      await client.applyOps(sessionId, [workbook
        ? { type: "cell.set", sheetId: "sheet-1", cell: "A1", value: "later" }
        : { type: "slide.setSpeakerNotes", slideId: "slide-1", speakerNotes: "later" }]);
      return true;
    });
    render(<Editor sessionId={sessionId} onClose={vi.fn()} />);
    const sync = await screen.findByTestId(workbook ? "workbook-sync-state" : "presentation-sync-state");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /保存|Save/ })); });
    expect(save).toHaveBeenCalledOnce();
    expect((await client.get(sessionId))?.dirty).toBe(true);
    expect(sync.dataset.tone).toBe("dirty");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /重试保存|Retry save/i })); });
    expect(sync.dataset.tone).toBe("synced");
  } finally {
    vi.unstubAllGlobals();
    await client.close(sessionId);
  }
});

it.each(["spreadsheet", "presentation"] as const)("isolates %s import and save routes", async (artifactType) => {
  const { openArtifactEditor, closeArtifactEditor } = await import("../lib/artifact-editor-navigation");
  const Editor = artifactType === "spreadsheet" ? WorkbookEditor : PresentationEditor;
  const title = "report";
  const create = vi.spyOn(client, "create");
  const save = vi.spyOn(client, "markSaved");
  try {
    for (const filePath of ["/local/report", null]) {
      openArtifactEditor({ artifactType, title, sessionId: "other", filePath: filePath && "/other/report", sourceBytesBase64: "b2xk" });
      await act(async () => { render(<Editor title={title} filePath={filePath} onClose={vi.fn()} />); });
      expect.soft(create.mock.calls.at(-1)?.[0].sourceBytesBase64).toBeUndefined();
      cleanup();
    }
    const first = { artifactType, title, sessionId: "first", filePath: "/local/report" };
    const next = { ...first, sessionId: "second", workspaceRoot: "/local" };
    openArtifactEditor(first);
    const view = render(<Editor {...first} onClose={vi.fn()} />);
    await act(async () => {});
    openArtifactEditor(next);
    await act(async () => view.rerender(<Editor {...next} onClose={vi.fn()} />));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /保存|Save/ })); });
    expect(save).toHaveBeenCalledWith(next.sessionId, expect.objectContaining({ requireFileWrite: true }));
  } finally {
    closeArtifactEditor();
    cleanup();
    for (const id of ["first", "second"]) await client.close(id);
  }
});
