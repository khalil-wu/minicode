// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Profiler } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtifactSessionEvent, ArtifactSessionSnapshot, SpreadsheetArtifactState } from "../desktop/runtime";
import { WorkbookEditor } from "./WorkbookEditor";
import { useFocusTrap } from "../hooks/useFocusTrap";
import * as saver from "../lib/save-blob";
import {
  artifactSessionClient,
  buildInitialSpreadsheetFromCsv,
  buildXlsxBytesFromState,
  bytesToBase64,
  clearPersistedArtifactFilesForTests,
  closeArtifactEditor,
  getArtifactEditorRoute,
  openArtifactEditor,
  getPersistedArtifactFile,
  columnIndexToLetters,
  parseXlsxBytesToState,
  base64ToBytes,
} from "../lib/artifact-session-client";

beforeEach(() => {
  clearPersistedArtifactFilesForTests();
  closeArtifactEditor();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  clearPersistedArtifactFilesForTests();
  closeArtifactEditor();
});

describe("WorkbookEditor host reply ordering", () => {
  type Snapshot = ArtifactSessionSnapshot<SpreadsheetArtifactState>;
  type DeferredMethod = "session.get" | "session.applyOps" | "session.retrySync";

  function deferReply() {
    let start!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    return { start, started, release, released };
  }

  async function withHost(run: (workbook: {
    holdNext: (method: DeferredMethod) => ReturnType<typeof deferReply>;
    ignoreEvent: (event: string) => void;
    editFromMcp: (value: number) => Promise<void>;
    reachWriteLimit: () => Promise<void>;
    saveFromMcp: () => Promise<void>;
    edit: (value: string) => Promise<void>;
    save: () => Promise<void>;
    retry: () => Promise<void>;
    expectEditor: (value: string, revision: number, tone: "dirty" | "synced" | "paused") => void;
    expectOnDisk: (value: number) => void;
  }) => Promise<void>, maxOps = 50_000) {
    const { createArtifactSessionHost } = createRequire(import.meta.url)("../../../desktop/artifact-session-host.js");
    const host = createArtifactSessionHost({ maxOps });
    const { generation, tokens } = host.getConnectionInfo();
    const pending = new Map<DeferredMethod, ReturnType<typeof deferReply>>();
    const gates: ReturnType<typeof deferReply>[] = [];
    const ignoredEvents = new Set<string>();
    const rpc = <T,>(role: "admin" | "viewer" | "mcp", method: string, params: Record<string, unknown>): T =>
      host.handleRpcRequest({ token: tokens[role], generation, method, params }) as T;
    const respond = async (method: DeferredMethod, params: Record<string, unknown>) => {
      const result = rpc("viewer", method, params);
      const gate = pending.get(method);
      if (gate) {
        pending.delete(method);
        gate.start();
        await gate.released;
      }
      return result;
    };
    const dir = mkdtempSync(join(tmpdir(), "workbook-replies-"));
    const filePath = join(dir, "values.csv");
    let sessionId = "";
    try {
      writeFileSync(filePath, "11\n");
      vi.stubGlobal("__MINICODE_RUNTIME__", {
        desktop: {
          artifactSession: {
            create: async (payload: Record<string, unknown>) => {
              const snapshot = rpc<Snapshot>("admin", "session.create", payload);
              sessionId = snapshot.sessionId;
              return snapshot;
            },
            get: (id: string) => respond("session.get", { sessionId: id }),
            applyOps: (payload: Record<string, unknown>) => respond("session.applyOps", payload),
            markSaved: async (id: string, expectedRevision?: number) =>
              rpc("viewer", "session.markSaved", { sessionId: id, expectedRevision }),
            retrySync: (id: string) => respond("session.retrySync", { sessionId: id }),
            close: async (id: string) => rpc("admin", "session.destroy", { sessionId: id }),
            onEvent: (listener: (event: ArtifactSessionEvent) => void) => host.onEvent((event: ArtifactSessionEvent) => {
              if (!ignoredEvents.has(event.event)) listener(event);
            }),
          },
        },
      });
      const view = render(<WorkbookEditor filePath={filePath} onClose={vi.fn()} />);
      const input = await screen.findByLabelText<HTMLInputElement>(/公式或单元格内容|Formula or cell value/);
      const expectEditor = (value: string, revision: number, tone: "dirty" | "synced" | "paused") => {
        expect(view.container.querySelector('[data-cell-ref="A1"]')?.textContent).toBe(value);
        expect(input.value).toBe(value);
        const badge = screen.getByTestId("workbook-sync-state");
        expect(badge.getAttribute("data-tone")).toBe(tone);
        expect(badge.textContent).toMatch(tone === "paused"
          ? /Paused|同步暂停/ : new RegExp("(?:rev|修订) " + revision + "$"));
        if (tone === "paused") expect(rpc<Snapshot>("viewer", "session.get", { sessionId }).revision).toBe(revision);
      };
      const writeCellFromMcp = (value: number) => rpc("mcp", "session.applyOps", {
        sessionId, ops: [{ type: "cell.set", sheetId: "sheet-1", cell: "A1", value }],
      });
      expectEditor("11", 1, "synced");
      await run({
        holdNext: method => {
          expect(pending.has(method)).toBe(false);
          const gate = deferReply();
          gates.push(gate);
          pending.set(method, gate);
          return gate;
        },
        ignoreEvent: event => { ignoredEvents.add(event); },
        editFromMcp: async (value) => {
          await act(async () => { writeCellFromMcp(value); });
        },
        reachWriteLimit: async () => {
          await act(async () => { expect(() => writeCellFromMcp(999)).toThrow(/operation budget/); });
        },
        saveFromMcp: async () => {
          await act(async () => { rpc("mcp", "session.markSaved", { sessionId }); });
        },
        edit: async value => {
          fireEvent.change(input, { target: { value } });
          await act(async () => { fireEvent.submit(input.form!); });
        },
        save: async () => {
          await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^保存$|^Save$/ })); });
        },
        retry: async () => {
          await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^重试同步$|^Retry Sync$/ })); });
        },
        expectEditor,
        expectOnDisk: value => {
          expect(readFileSync(filePath, "utf8")).toBe(value + "\n");
          const reopened = rpc<Snapshot>("admin", "session.create", { artifactType: "spreadsheet", filePath });
          expect(reopened.sessionId).not.toBe(sessionId);
          expect(reopened.state?.sheets[0]?.cells.A1?.value).toBe(value);
          rpc("admin", "session.destroy", { sessionId: reopened.sessionId });
        },
      });
    } finally {
      cleanup();
      await act(async () => { for (const gate of gates) gate.release(); });
      vi.unstubAllGlobals();
      try { await host.dispose(); }
      finally { rmSync(dir, { recursive: true, force: true }); }
    }
  }

  it("saves a formula bar draft to disk once without pressing Apply", async () => {
    await withHost(async ({ save, expectEditor, expectOnDisk }) => {
      const input = screen.getByLabelText<HTMLInputElement>(/公式或单元格内容|Formula or cell value/);
      fireEvent.change(input, { target: { value: "72" } });
      await save();
      expectEditor("72", 2, "synced");
      expectOnDisk(72);
      await save();
      expectEditor("72", 2, "synced");
    });
  });

  it("keeps the latest edit when an older successful apply reply arrives", async () => {
    await withHost(async ({ holdNext, edit, save, expectEditor, expectOnDisk }) => {
      const oldApply = holdNext("session.applyOps");
      await edit("72");
      await oldApply.started;
      expectEditor("72", 2, "dirty");
      await edit("86");
      expectEditor("86", 3, "dirty");

      await act(async () => { oldApply.release(); });
      expectEditor("86", 3, "dirty");
      await save();
      expectEditor("86", 3, "synced");
      expectOnDisk(86);
    });
  });

  it("preserves the saved status when a pre-save reply for the same revision arrives", async () => {
    await withHost(async ({ holdNext, edit, save, expectEditor, expectOnDisk }) => {
      const oldApply = holdNext("session.applyOps");
      await edit("72");
      await oldApply.started;
      await save();
      expectEditor("72", 2, "synced");

      await act(async () => { oldApply.release(); });
      expectEditor("72", 2, "synced");
      expectOnDisk(72);
    });
  });

  it.each(["save reply", "save event"])("loads full state when a %s is ahead of the grid", async source => {
    await withHost(async ({ holdNext, ignoreEvent, editFromMcp, saveFromMcp, save, expectEditor, expectOnDisk }) => {
      const oldGet = holdNext("session.get");
      await editFromMcp(86);
      await oldGet.started;
      expectEditor("11", 1, "synced");

      if (source === "save reply") {
        ignoreEvent("session.saved");
        await save();
      } else {
        await saveFromMcp();
      }
      expectEditor("86", 2, "synced");
      await act(async () => { oldGet.release(); });
      expectEditor("86", 2, "synced");
      expectOnDisk(86);
    });
  });

  it("keeps a later edit when an older retry sync reply arrives", async () => {
    await withHost(async ({ holdNext, edit, retry, expectEditor }) => {
      await edit("72");
      const oldRetry = holdNext("session.retrySync");
      await retry();
      await oldRetry.started;
      await edit("86");
      expectEditor("86", 3, "dirty");

      await act(async () => { oldRetry.release(); });
      expectEditor("86", 3, "dirty");
    });
  });

  it("keeps a newer edit when a patch read and edit reply update the grid in one batch", async () => {
    await withHost(async ({ holdNext, ignoreEvent, editFromMcp, edit, expectEditor }) => {
      const oldGet = holdNext("session.get");
      await editFromMcp(72);
      await oldGet.started;
      // Isolate the second edit reply from its patch event so neither read cancels the other.
      ignoreEvent("session.patched");
      await act(async () => {
        await edit("86");
        oldGet.release();
      });
      expectEditor("86", 3, "dirty");
    });
  });

  it("keeps the write-limit pause when a same-revision edit reply arrives", async () => {
    await withHost(async ({ holdNext, edit, reachWriteLimit, save, expectEditor, expectOnDisk }) => {
      const oldApply = holdNext("session.applyOps");
      await edit("72");
      await oldApply.started;
      await reachWriteLimit();
      expectEditor("72", 2, "paused");
      await save();
      await act(async () => { oldApply.release(); });
      expectEditor("72", 2, "paused");
      expectOnDisk(72);
    }, 1);
  });
});

describe("WorkbookEditor parity (FE-004, FE-005, FE-006)", () => {
  it("renders the imported formula before the first edit can be submitted", async () => {
    const label = /公式或单元格内容|Formula or cell value/;
    const commits: string[] = [];
    render(
      <Profiler id="workbook" onRender={() => {
        const input = screen.queryByLabelText<HTMLInputElement>(label);
        if (input) commits.push(input.value);
      }}>
        <WorkbookEditor sourceFormat="csv" sourceBytesBase64={btoa("=2+3,other")} onClose={vi.fn()} />
      </Profiler>,
    );
    const input = await screen.findByLabelText<HTMLInputElement>(label);
    expect(commits[0]).toBe("=2+3");
    fireEvent.change(input, { target: { value: "first" } });
    await act(async () => { fireEvent.submit(input.form!); });
    expect(input.value).toBe("first");
    expect(document.querySelector('[data-cell-ref="A1"]')?.textContent).toBe("first");
  });

  it.each(["Save", "CSV", "XLSX"])("waits for a formula bar draft on blur before %s", async action => {
    const filePath = "/repo/pending.csv";
    render(<WorkbookEditor filePath={filePath} sourceBytesBase64={btoa("11\n")} onClose={vi.fn()} />);
    const input = await screen.findByLabelText<HTMLInputElement>(/公式或单元格内容|Formula or cell value/);
    const button = screen.getByRole("button", { name: action === "Save" ? /^保存$|^Save$/ : action });
    const apply = artifactSessionClient.applyOps.bind(artifactSessionClient);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const commits = vi.spyOn(artifactSessionClient, "applyOps").mockImplementationOnce(async (...args) => {
      await gate;
      return apply(...args);
    });
    const save = vi.spyOn(artifactSessionClient, "markSaved");
    const download = vi.spyOn(artifactSessionClient, "exportSession");
    const write = vi.spyOn(saver, "saveBlobFile").mockResolvedValue(true);
    try {
      input.focus();
      fireEvent.change(input, { target: { value: "=3+4" } });
      await act(async () => { button.focus(); fireEvent.click(button); });
      expect(commits).toHaveBeenCalledTimes(1);
      expect(save).not.toHaveBeenCalled();
      expect(download).not.toHaveBeenCalled();
      await act(async () => { release(); });
      expect(document.querySelector('[data-cell-ref="A1"]')?.textContent).toBe("7");
      if (action === "Save") {
        expect(save).toHaveBeenCalledOnce();
        expect(atob(getPersistedArtifactFile(filePath)!.bytesBase64)).toBe("=3+4\n");
      } else {
        expect(download).toHaveBeenCalledOnce();
        expect(write).toHaveBeenCalledOnce();
        const { dataBase64 } = await download.mock.results[0].value;
        if (action === "CSV") expect(atob(dataBase64)).toBe("7\n");
        else expect((await parseXlsxBytesToState(base64ToBytes(dataBase64))).sheets[0].cells.A1.computed).toBe(7);
      }
    } finally {
      await act(async () => { release(); });
      commits.mockRestore();
      save.mockRestore();
      download.mockRestore();
      write.mockRestore();
    }
  });

  it("cancels a formula bar draft on Escape and commits once when Apply follows blur", async () => {
    render(<WorkbookEditor sourceBytesBase64={btoa("11\n")} sourceFormat="csv" onClose={vi.fn()} />);
    const input = await screen.findByLabelText<HTMLInputElement>(/公式或单元格内容|Formula or cell value/);
    const commits = vi.spyOn(artifactSessionClient, "applyOps");
    try {
      input.focus();
      fireEvent.change(input, { target: { value: "72" } });
      fireEvent.keyDown(input, { key: "Escape" });
      expect(commits).not.toHaveBeenCalled();
      expect(input.value).toBe("11");
      expect(screen.getByTestId("workbook-sync-state").dataset.tone).toBe("synced");
      input.focus();
      fireEvent.change(input, { target: { value: "" } });
      const apply = screen.getByRole("button", { name: /^(应用|Apply)$/ });
      await act(async () => { apply.focus(); fireEvent.click(apply); });
      expect(commits).toHaveBeenCalledOnce();
      expect(commits).toHaveBeenCalledWith(expect.any(String), [{ type: "cell.clear", sheetId: "sheet-1", cell: "A1" }]);
      expect(input.value).toBe("");
    } finally {
      commits.mockRestore();
    }
  });

  it("keeps a rejected formula bar draft editable and confirms before discarding it", async () => {
    const filePath = "/repo/retry.csv";
    const onClose = vi.fn();
    render(<WorkbookEditor filePath={filePath} sourceBytesBase64={btoa("11\n")} onClose={onClose} />);
    const input = await screen.findByLabelText<HTMLInputElement>(/公式或单元格内容|Formula or cell value/);
    const click = (name: RegExp) => act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
    const commits = vi.spyOn(artifactSessionClient, "applyOps").mockRejectedValue(new Error("Edit failed"));
    try {
      fireEvent.change(input, { target: { value: "72" } });
      await click(/^保存$|^Save$/);
      expect(getPersistedArtifactFile(filePath)).toBeNull();
      expect(input.value).toBe("72");
      expect(screen.getByTestId("workbook-sync-state").dataset.tone).toBe("dirty");
      await click(/关闭电子表格编辑器|Close workbook editor/);
      await click(/继续编辑|Keep editing/);
      expect(onClose).not.toHaveBeenCalled();
      expect(input.value).toBe("72");
    } finally {
      commits.mockRestore();
    }
    await click(/^保存$|^Save$/);
    expect(atob(getPersistedArtifactFile(filePath)!.bytesBase64)).toBe("72\n");
  });

  it("clears an unapplied formula when switching sheets with identical blank cells", async () => {
    render(<WorkbookEditor onClose={vi.fn()} />);
    const input = await screen.findByLabelText<HTMLInputElement>(/公式或单元格内容|Formula or cell value/);
    fireEvent.change(input, { target: { value: "draft" } });
    fireEvent.click(screen.getByRole("button", { name: /新建工作表|Add sheet/ }));
    await screen.findByRole("tab", { name: "Sheet2", selected: true });
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "second" } });
    fireEvent.click(screen.getAllByRole("tab")[0]);
    expect(input.value).toBe("");
  });

  it("exports the requested browser sheet as TSV without marking it saved", async () => {
    const { snapshot } = await artifactSessionClient.create({
      artifactType: "spreadsheet", initialState: buildInitialSpreadsheetFromCsv("first", "One"),
    });
    const { sessionId } = snapshot;
    try {
      await artifactSessionClient.applyOps(sessionId, [{ type: "sheet.add", sheetId: "second", name: "Two" }]);
      const result = await artifactSessionClient.exportSession(sessionId, "tsv", "sheet-1");
      expect(result.format).toBe("tsv");
      expect(atob(result.dataBase64)).toBe("first\n");
      expect((await artifactSessionClient.get(sessionId))?.dirty).toBe(true);
      await expect(artifactSessionClient.exportSession(sessionId, "csv", "missing")).rejects.toThrow(/sheet/i);
    } finally {
      await artifactSessionClient.close(sessionId);
    }
  });

  it.each(["csv", "tsv"] as const)("keeps both sheets editable after a multi-sheet %s save and retries after removing the extra sheet", async (format) => {
    const filePath = "/repo/data." + format;
    const onClose = vi.fn();
    const { snapshot: { sessionId } } = await artifactSessionClient.create({
      artifactType: "spreadsheet", filePath, sourceBytesBase64: btoa("original"),
    });
    try {
      render(<WorkbookEditor sessionId={sessionId} onClose={onClose} />);
      const input = await screen.findByLabelText<HTMLInputElement>(/公式或单元格内容|Formula or cell value/);
      const click = (name: RegExp) => act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
      const edit = async (value: string) => {
        fireEvent.change(input, { target: { value } });
        await act(async () => { fireEvent.submit(input.form!); });
      };
      await edit("first");
      await click(/新建工作表|Add sheet/);
      await edit("second");
      const before = await artifactSessionClient.get<SpreadsheetArtifactState>(sessionId);
      expect(before?.state.sheets.map(sheet => sheet.cells.A1.value)).toEqual(["first", "second"]);
      const write = vi.fn();
      await expect(artifactSessionClient.markSaved(sessionId, { persistLocalBytes: write })).rejects.toMatchObject({ code: "ERR_UNSUPPORTED_FORMAT" });
      expect(write).not.toHaveBeenCalled();
      await click(/^保存$|^Save$/);
      expect(screen.getByTestId("workbook-save-error").textContent).toContain("XLSX");
      expect(screen.getByTestId("workbook-sync-state").dataset.tone).toBe("dirty");
      expect(await artifactSessionClient.get(sessionId)).toEqual(before);
      expect(getPersistedArtifactFile(filePath)).toBeNull();
      await click(/关闭电子表格编辑器|Close workbook editor/);
      await click(/继续编辑|Keep editing/);
      expect(onClose).not.toHaveBeenCalled();
      expect(input.value).toBe("second");
      const sheet = await artifactSessionClient.exportSession(sessionId, format, before!.state.sheets[1].id);
      expect(atob(sheet.dataBase64)).toBe("second\n");
      await click(/删除 Sheet2|Delete Sheet2/);
      await click(/重试保存|Retry Save/);
      expect(screen.queryByTestId("workbook-save-error")).toBeNull();
      expect(screen.getByTestId("workbook-sync-state").dataset.tone).toBe("synced");
      expect(atob(getPersistedArtifactFile(filePath)!.bytesBase64)).toBe("first");
    } finally {
      await artifactSessionClient.close(sessionId);
    }
  });

  it("keeps simultaneous same-path browser sessions independent", async () => {
    const create = (value: string) => artifactSessionClient.create({
      artifactType: "spreadsheet", filePath: "/repo/shared.csv", sourceBytesBase64: btoa(value),
    });
    const clock = vi.spyOn(Date, "now").mockReturnValue(123456789);
    const [first, second] = await Promise.all([create("one"), create("two")]).finally(() => clock.mockRestore());
    const a = first.snapshot.sessionId;
    const b = second.snapshot.sessionId;
    try {
      expect(a).not.toBe(b);
      await expect(artifactSessionClient.create({
        artifactType: "spreadsheet", sessionId: b,
      })).rejects.toThrow(/already exists/);
      await artifactSessionClient.applyOps(a, [{ type: "cell.set", cell: "A1", value: "edited" }]);
      expect(atob((await artifactSessionClient.exportSession(a, "csv")).dataBase64)).toBe("edited\n");
      await artifactSessionClient.close(a);
      expect(atob((await artifactSessionClient.exportSession(b, "csv")).dataBase64)).toBe("two\n");
    } finally {
      await artifactSessionClient.close(a);
      await artifactSessionClient.close(b);
    }
  });

  it.each(["csv", "tsv"] as const)("preserves %s physical records on browser save", async (format) => {
    const sep = format === "csv" ? "," : "\t";
    const source = '\uFEFF"old"' + sep + '"a""b\nc"' + sep + '001\r\n\r\nx\r\n""' + sep;
    const encode = (text: string) => bytesToBase64(new TextEncoder().encode(text));
    const { snapshot: { sessionId } } = await artifactSessionClient.create({
      artifactType: "spreadsheet", sourceFormat: format, filePath: "/repo/layout." + format,
      sourceBytesBase64: encode(source),
    });
    try {
      await artifactSessionClient.applyOps(sessionId, [{ type: "cell.set", cell: "A1", value: "new" }]);
      let saved = "";
      await artifactSessionClient.markSaved(sessionId, {
        requireFileWrite: true,
        persistLocalBytes: async ({ bytesBase64 }) => { saved = bytesBase64; },
      });
      expect(saved).toBe(encode(source.replace("old", "new")));
    } finally {
      await artifactSessionClient.close(sessionId);
    }
  });

  it.each(["csv", "tsv"] as const)("uses fresh %s input after a file write, including an emptied file", async (format) => {
    const filePath = "/repo/refresh." + format;
    const open = (source?: string) => artifactSessionClient.create({
      artifactType: "spreadsheet", sourceFormat: format, filePath,
      sourceBytesBase64: source === undefined ? undefined : btoa(source),
    });
    const { snapshot: { sessionId } } = await open("first");
    try {
      await artifactSessionClient.applyOps(sessionId, [{ type: "cell.set", cell: "A1", value: "saved" }]);
      await artifactSessionClient.markSaved(sessionId, {
        requireFileWrite: true,
        persistLocalBytes: async ({ bytesBase64 }) => { expect(atob(bytesBase64)).toBe("saved"); },
      });
    } finally {
      await artifactSessionClient.close(sessionId);
    }
    for (const source of [undefined, "outside", ""]) {
      const { snapshot } = await open(source);
      try {
        const result = await artifactSessionClient.exportSession(snapshot.sessionId, format);
        expect(atob(result.dataBase64).trim()).toBe(source ?? "saved");
      } finally {
        await artifactSessionClient.close(snapshot.sessionId);
      }
    }
    await expect(open("\xff")).rejects.toThrow(/UTF-8/);
  });

  it.each(["csv", "tsv"] as const)("rejects damaged %s bytes and unfinished quotes", async (format) => {
    for (const source of ["\xff", '"unfinished']) {
      await expect(artifactSessionClient.create({
        artifactType: "spreadsheet", sourceFormat: format, sourceBytesBase64: btoa(source),
      })).rejects.toThrow(/UTF-8|Unterminated/);
    }
  });

  it.each(["csv", "tsv"] as const)("keeps %s formulas on save and recalculates them after reopen", async (format) => {
    const sep = format === "tsv" ? "\t" : ",";
    const filePath = "/repo/formula." + format;
    const create = (sourceBytesBase64?: string) => artifactSessionClient.create({
      artifactType: "spreadsheet", sourceFormat: format, filePath, sourceBytesBase64,
    });
    const { snapshot: { sessionId } } = await create(btoa("1" + sep + "  =A1+2  \n"));
    try {
      await artifactSessionClient.applyOps(sessionId, [{ type: "cell.set", cell: "A1", value: 4 }]);
      await artifactSessionClient.applyOps(sessionId, [{ type: "cell.style", cell: "B1", style: { bold: false } }]);
      let saved = "";
      await artifactSessionClient.markSaved(sessionId, {
        requireFileWrite: true,
        persistLocalBytes: async ({ bytesBase64 }) => { saved = atob(bytesBase64); },
      });
      expect(saved).toBe("4" + sep + "  =A1+2  \n");
    } finally {
      await artifactSessionClient.close(sessionId);
    }
    const { snapshot: reopened } = await create();
    try {
      await artifactSessionClient.applyOps(reopened.sessionId, [{ type: "cell.set", cell: "A1", value: 7 }]);
      const result = await artifactSessionClient.exportSession(reopened.sessionId, format);
      expect(atob(result.dataBase64)).toBe("7" + sep + "9\n");
      for (const value of ["=A1+2", null]) {
        await artifactSessionClient.applyOps(reopened.sessionId, [value === null
          ? { type: "cell.clear", cell: "B1" }
          : { type: "cell.set", cell: "B1", value }]);
        await artifactSessionClient.markSaved(reopened.sessionId, {
          persistLocalBytes: async ({ bytesBase64 }) => {
            expect(atob(bytesBase64)).toBe("7" + sep + (value ?? "") + "\n");
          },
        });
      }
    } finally {
      await artifactSessionClient.close(reopened.sessionId);
    }
  });

  it("keeps unedited numeric text when exporting a browser CSV, including after styling", async () => {
    const { snapshot: { sessionId } } = await artifactSessionClient.create({
      artifactType: "spreadsheet", sourceFormat: "csv",
      sourceBytesBase64: btoa("00123,9007199254740993,1.00,=C1+2"),
    });
    try {
      await artifactSessionClient.applyOps(sessionId, [{ type: "cell.style", cell: "A1", style: { bold: false } }]);
      const download = async () => atob((await artifactSessionClient.exportSession(sessionId, "csv")).dataBase64);
      expect(await download()).toBe("00123,9007199254740993,1.00,3\n");
      await artifactSessionClient.applyOps(sessionId, [
        { type: "cell.set", cell: "A1", value: 123 }, { type: "cell.clear", cell: "B1" },
        { type: "cell.set", cell: "C1", value: 4 },
      ]);
      expect(await download()).toBe("123,,4,6\n");
    } finally {
      await artifactSessionClient.close(sessionId);
    }
  });

  it.each(["", "YmFk"])("keeps invalid Office input %j out of the editor", async (sourceBytesBase64) => {
    const onClose = vi.fn();
    render(<WorkbookEditor filePath="/repo/broken.xlsx" sourceBytesBase64={sourceBytesBase64} onClose={onClose} />);
    expect((await screen.findByRole("alert")).textContent).toContain("Invalid Office archive");
    expect(screen.queryByTestId("workbook-sync-state")).toBeNull();
    expect(screen.queryByRole("button", { name: /保存|Save/ })).toBeNull();
    expect(screen.queryByText("XLSX")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /关闭|Close/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it.each(["csv", "tsv"] as const)("saves %s against the original workspace bytes, including edits in flight", async (format) => {
    const csv = format === "csv";
    const filePath = "/repo/records." + format;
    const bom = csv ? "\uFEFF" : "";
    const source = '"初始"' + (csv ? "," : "\t") + '00123\r\n"a\nb"\r\n';
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    const encode = (text: string) => bytesToBase64(new TextEncoder().encode(text));
    const owner = csv ? null : { session_id: "session", conversation_id: "original", environment_id: "local" };
    const previous = await artifactSessionClient.create({ artifactType: "spreadsheet", filePath, sourceBytesBase64: btoa("cache") });
    await artifactSessionClient.markSaved(previous.snapshot.sessionId);
    await artifactSessionClient.close(previous.snapshot.sessionId);
    const requests: { url: URL; body: Record<string, string> }[] = [];
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      const body = JSON.parse(String(options.body));
      requests.push({ url: new URL(url), body });
      if (requests.length === 1) return Response.json({ detail: { actual_byte_hash: hash("other"), message: "File has changed on disk." } }, { status: 409 });
      if (requests.length === 2) await pending;
      return Response.json({ path: body.path, content: body.content, encoding: body.encoding,
        content_hash: hash(body.content), byte_hash: hash(bom + body.content) });
    });
    openArtifactEditor({ artifactType: "spreadsheet", filePath, workspaceRoot: "/repo", workspaceOwner: owner,
      sourceFormat: format, sourceBytesBase64: encode(bom + source) });
    render(<WorkbookEditor {...getArtifactEditorRoute()} onClose={vi.fn()} />);
    const input = await screen.findByLabelText(/公式或单元格内容|Formula or cell value/) as HTMLInputElement;
    expect(input.value).toBe("初始");
    const tone = () => screen.getByTestId("workbook-sync-state").getAttribute("data-tone");
    const edit = async (value: string) => {
      fireEvent.change(input, { target: { value } });
      await act(async () => { fireEvent.submit(input.closest("form")!); });
    };
    const save = async () => { await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^保存$|^Save$/ })); }); };
    await edit("first");
    await save();
    expect(screen.getByTestId("workbook-save-error").textContent).toContain("File has changed on disk");
    expect(tone()).toBe("dirty");
    fireEvent.click(screen.getByRole("button", { name: /重试保存|Retry Save/ }));
    await waitFor(() => expect(requests).toHaveLength(2));
    await edit("second");
    await act(async () => { release(); await pending; });
    expect(tone()).toBe("dirty");
    await save();
    expect(tone()).toBe("synced");
    await edit("third");
    await save();
    expect(tone()).toBe("synced");
    expect(requests).toHaveLength(4);
    for (const [index, { url, body }] of requests.entries()) {
      expect(url.pathname).toBe("/api/workspace/file/compare-write");
      expect(Object.fromEntries(url.searchParams)).toEqual({ workspace_root: "/repo", ...owner });
      const before = source.replace("初始", ["初始", "初始", "first", "second"][index]);
      const content = source.replace("初始", ["first", "first", "second", "third"][index]);
      const encoding = csv ? "utf8bom" : "utf8";
      expect(body).toEqual({ path: "records." + format, content, encoding, source_encoding: encoding,
        expected_hash: hash(before), expected_byte_hash: hash(bom + before) });
    }
    expect(getPersistedArtifactFile(filePath)?.bytesBase64).toBe(btoa("cache"));
  });

  it("refuses a file write without a verified local owner and matching root", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const owner = { session_id: "s", conversation_id: "c" };
    for (const [filePath, workspace] of [
      ["/repo/data.csv", { root: "/repo" }],
      ["/repo-other/data.csv", { root: "/repo", owner: null }],
      ["/repo/../outside/data.csv", { root: "/repo", owner }],
      ["/repo/data.csv", { root: "/repo", owner: { ...owner, conversation_id: "" } }],
      ["/repo/data.csv", { root: "/repo", owner: { ...owner, environment_id: "peer" } }],
      ["/repo/data.csv", { root: "/repo", owner: { ...owner, path_uri: "file:///other/data.csv" } }],
    ] as const) {
      const { snapshot: { sessionId } } = await artifactSessionClient.create({
        artifactType: "spreadsheet", filePath, sourceBytesBase64: btoa("before"),
      }, workspace);
      try {
        await artifactSessionClient.applyOps(sessionId, [{ type: "cell.set", cell: "A1", value: "draft" }]);
        await expect(artifactSessionClient.markSaved(sessionId, { requireFileWrite: true })).rejects.toThrow(/writes are unavailable/);
        expect((await artifactSessionClient.get(sessionId))?.dirty).toBe(true);
      } finally {
        await artifactSessionClient.close(sessionId);
      }
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("retains an empty import and its version after read-only or mismatched write receipts", async () => {
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    const owner = { session_id: "session", conversation_id: "origin", environment_id: "local" };
    const { snapshot: { sessionId } } = await artifactSessionClient.create({
      artifactType: "spreadsheet", filePath: "/repo/empty.csv", sourceBytesBase64: "",
    }, { root: "/repo", owner });
    const bodies: Record<string, string>[] = [];
    const receipt = { ...owner, workspace_root: "/repo", path: "empty.csv", content: "draft", byte_hash: hash("draft"), content_hash: hash("draft") };
    const responses = [Response.json({ detail: "Read-only workspace" }, { status: 403 }),
      ...[{ byte_hash: hash("other") }, { content_hash: hash("other") }, { conversation_id: "other" },
        { path: "other.csv" }, { workspace_root: "/other" }, { environment_id: "peer" }, {}]
        .map(change => Response.json({ ...receipt, ...change }))];
    vi.stubGlobal("fetch", async (_url: string, options: RequestInit) => {
      bodies.push(JSON.parse(String(options.body)));
      return responses.shift();
    });
    try {
      await artifactSessionClient.applyOps(sessionId, [{ type: "cell.set", cell: "A1", value: "draft" }]);
      const save = () => artifactSessionClient.markSaved(sessionId, { requireFileWrite: true });
      await expect(save()).rejects.toThrow(/Read-only/);
      while (responses.length > 1) {
        await expect(save()).rejects.toThrow(/does not match/);
        expect((await artifactSessionClient.get(sessionId))?.dirty).toBe(true);
      }
      expect((await save()).dirty).toBe(false);
      for (const body of bodies) expect(body).toMatchObject({ content: "draft", expected_byte_hash: hash(""), expected_hash: hash("") });
    } finally {
      await artifactSessionClient.close(sessionId);
    }
  });

  it("keeps concurrent same-path saves bound to their original owners and input bytes after reconnect", async () => {
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    const { bindWorkspaceOwnerRuntime } = await import("../protocol/workspace-owner");
    const requests: { params: Record<string, string>; body: Record<string, string> }[] = [];
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      const body = JSON.parse(String(options.body));
      const params = Object.fromEntries(new URL(url).searchParams);
      requests.push({ params, body });
      return Response.json({ ...params, path: body.path, content: body.content, byte_hash: hash(body.content), content_hash: hash(body.content) });
    });
    const ids: string[] = [];
    try {
      const names = ["home", "first", "second"];
      for (const name of names) {
        const owner = name === "home" ? null : { session_id: "before", conversation_id: name };
        const { snapshot: { sessionId } } = await artifactSessionClient.create({
          artifactType: "spreadsheet", filePath: "/repo/same.tsv", sourceBytesBase64: btoa(name + "\t001"),
        }, { root: "/repo", owner });
        ids.push(sessionId);
        await artifactSessionClient.applyOps(sessionId, [{ type: "cell.set", cell: "A1", value: name + "-edit" }]);
      }
      bindWorkspaceOwnerRuntime(() => ({ session_id: "after", conversation_id: "unrelated", workspace_root: "/other" }));
      await Promise.all(ids.map(id => artifactSessionClient.markSaved(id, { requireFileWrite: true })));
      expect(requests).toHaveLength(3);
      for (const name of names) {
        const request = requests.find(({ body }) => body.content === name + "-edit\t001");
        expect(request?.params).toEqual({ workspace_root: "/repo", ...(name === "home" ? {} : { session_id: "after", conversation_id: name }) });
        expect(request?.body).toMatchObject({ path: "same.tsv", expected_byte_hash: hash(name + "\t001") });
      }
    } finally {
      bindWorkspaceOwnerRuntime(() => undefined);
      await Promise.all(ids.map(id => artifactSessionClient.close(id)));
    }
  });

  it("retains a dirty workspace XLSX when the browser has no file writer", async () => {
    const filePath = "/repo/existing.xlsx";
    const sourceBytesBase64 = bytesToBase64(buildXlsxBytesFromState(buildInitialSpreadsheetFromCsv("Item,Value\nQ1,150", "Sheet1")));
    openArtifactEditor({ artifactType: "spreadsheet", filePath, workspaceRoot: "/repo", sourceFormat: "xlsx", sourceBytesBase64 });
    render(<WorkbookEditor {...getArtifactEditorRoute()} onClose={vi.fn()} />);
    const input = await screen.findByLabelText(/公式或单元格内容|Formula or cell value/);
    fireEvent.change(input, { target: { value: "Edited" } });
    fireEvent.submit(input.closest("form")!);
    const tone = () => screen.getByTestId("workbook-sync-state").getAttribute("data-tone");
    await waitFor(() => expect(tone()).toBe("dirty"));
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/ }));
    await waitFor(() => expect(screen.queryByTestId("workbook-save-error")).toBeTruthy());
    expect(tone()).toBe("dirty");
    expect(getPersistedArtifactFile(filePath)).toBeNull();
  });

  it("AUDIT261205-FE-004: imports real existing XLSX bytes, persists edits on Save, and restores them after close & reopen", async () => {
    const originalBytes = buildXlsxBytesFromState({
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Budget",
          cells: {
            A1: { value: "Quarter", formula: null, computed: "Quarter", style: { bold: true } },
            B1: { value: "Spend", formula: null, computed: "Spend", style: { bold: true } },
            A2: { value: "Q1", formula: null, computed: "Q1" },
            B2: { value: 150, formula: null, computed: 150 },
            A3: { value: "Q2", formula: null, computed: "Q2" },
            B3: { value: 250, formula: null, computed: 250 },
            B4: { value: null, formula: "=SUM(B2:B3)", computed: 400 },
          },
          charts: [],
          objects: [],
        },
      ],
    });
    const sourceBytesBase64 = bytesToBase64(originalBytes);
    const filePath = "/repo/financials/budget.xlsx";

    const first = render(
      <WorkbookEditor
        title="budget.xlsx"
        filePath={filePath}
        sourceFormat="xlsx"
        sourceBytesBase64={sourceBytesBase64}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(first.container.querySelector('[data-cell-ref="B4"]')?.textContent).toBe("400"));
    expect(first.container.querySelector('[data-cell-ref="A2"]')?.textContent).toBe("Q1");

    // Edit B2 -> 300 so B4 recomputes to 550
    fireEvent.click(first.container.querySelector('[data-cell-ref="B2"]')!);
    const formulaInput = screen.getByLabelText(/公式或单元格内容|Formula or cell value/);
    fireEvent.change(formulaInput, { target: { value: "300" } });
    fireEvent.submit(formulaInput.closest("form")!);
    await waitFor(() => expect(first.container.querySelector('[data-cell-ref="B4"]')?.textContent).toBe("550"));
    expect(screen.getByTestId("workbook-sync-state").getAttribute("data-tone")).toBe("dirty");

    // Save writes real persisted XLSX bytes
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/ }));
    await waitFor(() => expect(screen.getByTestId("workbook-sync-state").getAttribute("data-tone")).toBe("synced"));

    // Close & destroy session
    first.unmount();

    // Reopen same filePath -> saved edits must survive session destruction
    const second = render(
      <WorkbookEditor
        title="budget.xlsx"
        filePath={filePath}
        sourceFormat="xlsx"
        sourceBytesBase64={sourceBytesBase64}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(second.container.querySelector('[data-cell-ref="B2"]')?.textContent).toBe("300"));
    expect(second.container.querySelector('[data-cell-ref="B4"]')?.textContent).toBe("550");
  });

  it("AUDIT261205-FE-004: retains dirty state and shows alert banner when host save fails", async () => {
    const prevRuntime = window.__MINICODE_RUNTIME__;
    const hostSnapshot = {
      sessionId: "art-wb-err",
      artifactType: "spreadsheet" as const,
      title: "locked.xlsx",
      filePath: "/repo/locked.xlsx",
      revision: 1,
      lamportClock: 1,
      dirty: false,
      paused: false,
      pauseReason: null,
      syncState: "synced",
      lastSavedRevision: 1,
      limits: { maxOps: 2000, maxBytes: 4_000_000, opCount: 0, estimatedBytes: 128 },
      annotations: [],
      createdAt: 1,
      updatedAt: 1,
      state: {
        activeSheetId: "sheet-1",
        sheets: [{ id: "sheet-1", name: "Sheet1", cells: { A1: { value: "Init", formula: null, computed: "Init" } }, charts: [], objects: [] }],
      },
    };
    window.__MINICODE_RUNTIME__ = {
      ...(prevRuntime ?? {}),
      desktop: {
        ...(prevRuntime?.desktop ?? {}),
        artifactSession: {
          ensureHost: vi.fn(async () => ({ running: true, generation: "g1", socketPath: "/tmp/s", viewerToken: "v" })),
          create: vi.fn(async () => structuredClone(hostSnapshot)),
          get: vi.fn(async () => structuredClone(hostSnapshot)),
          list: vi.fn(async () => [structuredClone(hostSnapshot)]),
          applyOps: vi.fn(async () => {
            hostSnapshot.revision += 1;
            hostSnapshot.dirty = true;
            hostSnapshot.syncState = "dirty";
            hostSnapshot.state.sheets[0].cells.A1 = { value: "Edited", formula: null, computed: "Edited" };
            return { sessionId: hostSnapshot.sessionId, revision: hostSnapshot.revision, lamportClock: hostSnapshot.revision, dirty: true, results: [], snapshot: structuredClone(hostSnapshot) };
          }),
          export: vi.fn(),
          markSaved: vi.fn(async () => {
            throw new Error("EACCES: permission denied");
          }),
          retrySync: vi.fn(async () => structuredClone(hostSnapshot)),
          close: vi.fn(async () => ({ destroyed: true, sessionId: hostSnapshot.sessionId })),
          openSlideshow: vi.fn(),
          syncSlideshow: vi.fn(),
          closeSlideshow: vi.fn(),
          onEvent: () => () => {},
          onSlideshowState: () => () => {},
        },
      } as never,
    };

    try {
      const view = render(<WorkbookEditor title="locked.xlsx" filePath="/repo/locked.xlsx" onClose={vi.fn()} />);
      await waitFor(() => expect(view.container.querySelector('[data-cell-ref="A1"]')?.textContent).toBe("Init"));

      const formulaInput = screen.getByLabelText(/公式或单元格内容|Formula or cell value/);
      fireEvent.change(formulaInput, { target: { value: "Edited" } });
      fireEvent.submit(formulaInput.closest("form")!);
      await waitFor(() => expect(screen.getByTestId("workbook-sync-state").getAttribute("data-tone")).toBe("dirty"));

      fireEvent.click(screen.getByRole("button", { name: /保存|Save/ }));
      const alert = await screen.findByTestId("workbook-save-error");
      expect(alert.textContent).toContain("EACCES");
      expect(screen.getByTestId("workbook-sync-state").getAttribute("data-tone")).toBe("dirty");
    } finally {
      window.__MINICODE_RUNTIME__ = prevRuntime;
    }
  });

  it("AUDIT261205-FE-005: dynamically expands past A1:J20, navigates via Name Box and keyboard arrows/Shift/Tab/Enter/Home/End without stealing IME", async () => {
    const wideBytes = buildXlsxBytesFromState({
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Wide",
          cells: {
            A1: { value: "Origin", formula: null, computed: "Origin" },
            K1: { value: "ColK", formula: null, computed: "ColK" },
            A21: { value: "Row21", formula: null, computed: "Row21" },
            M25: { value: "DeepCell", formula: null, computed: "DeepCell" },
          },
          charts: [],
          objects: [],
        },
      ],
    });
    const view = render(
      <WorkbookEditor
        title="wide.xlsx"
        sourceFormat="xlsx"
        sourceBytesBase64={bytesToBase64(wideBytes)}
        onClose={vi.fn()}
      />,
    );

    // K1, A21, M25 are all rendered & reachable beyond A1:J20
    await waitFor(() => expect(view.container.querySelector('[data-cell-ref="K1"]')?.textContent).toBe("ColK"));
    expect(view.container.querySelector('[data-cell-ref="A21"]')?.textContent).toBe("Row21");
    expect(view.container.querySelector('[data-cell-ref="M25"]')?.textContent).toBe("DeepCell");

    const grid = screen.getByTestId("workbook-grid");
    const nameBox = screen.getByTestId("workbook-selected-cell") as HTMLInputElement;
    expect(nameBox.value).toBe("A1");

    // Keyboard navigation: ArrowRight -> B1, ArrowDown -> B2, Shift+ArrowRight -> B2:C2
    fireEvent.keyDown(grid, { key: "ArrowRight" });
    expect(nameBox.value).toBe("B1");
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    expect(nameBox.value).toBe("B2");
    fireEvent.keyDown(grid, { key: "ArrowRight", shiftKey: true });
    expect(nameBox.value).toBe("B2:C2");
    expect(view.container.querySelector('[data-cell-ref="B2"]')?.getAttribute("data-in-selection")).toBe("true");
    expect(view.container.querySelector('[data-cell-ref="C2"]')?.getAttribute("data-selected")).toBe("true");

    // Tab moves right, Enter moves down, Home goes to column A, Ctrl+End jumps to usedRange end (M25)
    fireEvent.keyDown(grid, { key: "Tab" });
    expect(nameBox.value).toBe("D2");
    fireEvent.keyDown(grid, { key: "Enter" });
    expect(nameBox.value).toBe("D3");
    fireEvent.keyDown(grid, { key: "Home" });
    expect(nameBox.value).toBe("A3");
    fireEvent.keyDown(grid, { key: "End", ctrlKey: true });
    expect(nameBox.value).toBe("M25");

    // IME composing events must not move selection
    fireEvent.keyDown(grid, { key: "ArrowRight", isComposing: true });
    expect(nameBox.value).toBe("M25");
    fireEvent.keyDown(grid, { key: "Enter", keyCode: 229 });
    expect(nameBox.value).toBe("M25");

    // Editable Name Box jumps to any cell beyond current range (e.g. Z35)
    fireEvent.change(nameBox, { target: { value: "Z35" } });
    fireEvent.keyDown(nameBox, { key: "Enter" });
    await waitFor(() => expect(view.container.querySelector('[data-cell-ref="Z35"]')).toBeTruthy());
    expect(nameBox.value).toBe("Z35");
  });

  it("AUDIT261205-FE-006: parses RFC-4180 TSV, multiline quoted fields, escaped quotes, and >200x40 tables without silent truncation", async () => {
    // 1) TSV keeps tab-separated columns instead of collapsing into column A
    const tsvWb = buildInitialSpreadsheetFromCsv("name\tvalue\nalpha\t42\n", "Data", { delimiter: "\t" });
    expect(tsvWb.sheets[0].cells.A1?.value).toBe("name");
    expect(tsvWb.sheets[0].cells.B1?.value).toBe("value");
    expect(tsvWb.sheets[0].cells.A2?.value).toBe("alpha");
    expect(tsvWb.sheets[0].cells.B2?.value).toBe(42);

    // 2) Multiline quoted field & escaped quotes stay in one cell
    const multilineCsv = 'name,note,empty_mid\nalpha,"line1\nline2 ""quoted""",ok\nbeta,,tail\n';
    const mlWb = buildInitialSpreadsheetFromCsv(multilineCsv, "Notes", { delimiter: "," });
    expect(mlWb.sheets[0].cells.B2?.value).toBe('line1\nline2 "quoted"');
    expect(mlWb.sheets[0].cells.C2?.value).toBe("ok");
    expect(mlWb.sheets[0].cells.B3).toBeUndefined();
    expect(mlWb.sheets[0].cells.C3?.value).toBe("tail");

    // 3) >200 rows and >40 columns are NOT silently truncated
    const colCount = 48;
    const rowCount = 240;
    const lines: string[] = [];
    for (let r = 1; r <= rowCount; r += 1) {
      lines.push(Array.from({ length: colCount }, (_, c) => `R${r}C${c + 1}`).join(","));
    }
    const largeWb = buildInitialSpreadsheetFromCsv(lines.join("\n"), "Large");
    const lastColLetters = columnIndexToLetters(colCount - 1); // AV
    expect(largeWb.sheets[0].cells[`${lastColLetters}${rowCount}`]?.value).toBe("R240C48");

    // 4) Exceeding explicit safety limit throws instead of silently truncating
    const tooWideHeader = Array.from({ length: 505 }, (_, i) => `C${i + 1}`).join(",");
    let limitErr: (Error & { code?: string }) | null = null;
    try {
      buildInitialSpreadsheetFromCsv(tooWideHeader, "TooWide");
    } catch (err) {
      limitErr = err as Error & { code?: string };
    }
    expect(limitErr).toBeInstanceOf(Error);
    expect(limitErr?.message).toMatch(/maximum supported column limit/i);
    expect(limitErr?.code).toBe("ERR_IMPORT_LIMIT_EXCEEDED");

    // 5) WorkbookEditor respects delimiter prop for TSV files end-to-end
    const view = render(
      <WorkbookEditor
        title="metrics.tsv"
        filePath="/repo/metrics.tsv"
        delimiter="\t"
        sourceFormat="tsv"
        initialCsvContent={"metric\tscore\nlatency\t18\n"}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(view.container.querySelector('[data-cell-ref="B2"]')?.textContent).toBe("18"));
    expect(view.container.querySelector('[data-cell-ref="A2"]')?.textContent).toBe("latency");
  });

  it("displays exact numericSourceText in grid/formula bar and passes it on commit", async () => {
    const view = render(
      <WorkbookEditor
        sourceFormat="csv"
        sourceBytesBase64={btoa("9007199254740993,12345678901234567890,00123")}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(view.container.querySelector('[data-cell-ref="A1"]')?.textContent).toBe("9007199254740993"));
    expect(view.container.querySelector('[data-cell-ref="B1"]')?.textContent).toBe("12345678901234567890");
    expect(view.container.querySelector('[data-cell-ref="C1"]')?.textContent).toBe("00123");

    const formulaInput = await screen.findByLabelText<HTMLInputElement>(/公式或单元格内容|Formula or cell value/);
    expect(formulaInput.value).toBe("9007199254740993");

    const applySpy = vi.spyOn(artifactSessionClient, "applyOps");
    fireEvent.change(formulaInput, { target: { value: "9007199254740995" } });
    await act(async () => { fireEvent.submit(formulaInput.form!); });
    expect(applySpy).toHaveBeenLastCalledWith(expect.any(String), [
      expect.objectContaining({
        type: "cell.set",
        cell: "A1",
        value: Number("9007199254740995"),
        numericSourceText: "9007199254740995",
      }),
    ]);

    fireEvent.change(formulaInput, { target: { value: "42" } });
    await act(async () => { fireEvent.submit(formulaInput.form!); });
    const lastOps = applySpy.mock.calls.at(-1)?.[1] as Array<Record<string, unknown>>;
    expect(lastOps[0]).toMatchObject({ type: "cell.set", cell: "A1", value: 42 });
    expect("numericSourceText" in lastOps[0]).toBe(false);
    applySpy.mockRestore();
  });

  it("displays computedNumericText for formula cells in the grid while keeping formula-bar and inline edits on cell.formula", async () => {
    const view = render(
      <WorkbookEditor
        sourceFormat="csv"
        sourceBytesBase64={btoa('9007199254740993,=A1,"=IF(1=1,A1,0)",=(A1)')}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(view.container.querySelector('[data-cell-ref="B1"]')?.textContent).toBe("9007199254740993"));
    expect(view.container.querySelector('[data-cell-ref="A1"]')?.textContent).toBe("9007199254740993");
    expect(view.container.querySelector('[data-cell-ref="C1"]')?.textContent).toBe("9007199254740993");
    expect(view.container.querySelector('[data-cell-ref="D1"]')?.textContent).toBe("9007199254740993");

    // Selecting B1 keeps formula bar editing cell.formula untouched
    fireEvent.click(view.container.querySelector('[data-cell-ref="B1"]')!);
    const formulaInput = await screen.findByLabelText<HTMLInputElement>(/公式或单元格内容|Formula or cell value/);
    expect(formulaInput.value).toBe("=A1");

    // Double-click inline edit also keeps cell.formula untouched
    fireEvent.doubleClick(view.container.querySelector('[data-cell-ref="B1"]')!);
    const inlineInput = await screen.findByLabelText<HTMLInputElement>(/编辑单元格 B1|Edit cell B1/);
    expect(inlineInput.value).toBe("=A1");
    fireEvent.keyDown(inlineInput, { key: "Escape" });

    // Editing formula to arithmetic drops exact numeric text in the grid
    fireEvent.change(formulaInput, { target: { value: "=A1+0" } });
    await act(async () => { fireEvent.submit(formulaInput.form!); });
    await waitFor(() => expect(view.container.querySelector('[data-cell-ref="B1"]')?.textContent).toBe("9007199254740992"));
    expect(formulaInput.value).toBe("=A1+0");
    // Unchanged formula cells remain exact
    expect(view.container.querySelector('[data-cell-ref="C1"]')?.textContent).toBe("9007199254740993");
  });

  it.each(["19", "", " =1+2 "])("discards inline input %j on Escape before returning focus to the grid", async (value) => {
    const { container } = render(<WorkbookEditor initialCsvContent="11" onClose={vi.fn()} />);
    const grid = await screen.findByTestId("workbook-grid");
    const cell = container.querySelector('[data-cell-ref="A1"]')!;
    fireEvent.doubleClick(cell);
    const input = await screen.findByLabelText<HTMLInputElement>(/编辑单元格 A1|Edit cell A1/);
    await waitFor(() => expect(document.activeElement).toBe(input));
    const applySpy = vi.spyOn(artifactSessionClient, "applyOps");
    try {
      fireEvent.change(input, { target: { value } });
      await act(async () => { fireEvent.keyDown(input, { key: "Escape" }); });
      expect(document.activeElement).toBe(grid);
      expect(input.isConnected).toBe(false);
      expect(applySpy).not.toHaveBeenCalled();
      expect(cell.textContent).toBe("11");
    } finally {
      applySpy.mockRestore();
    }
  });

  it.each(["Escape", "Save"])("preserves a newer session value when an unchanged inline edit ends with %s", async (action) => {
    const filePath = "/repo/inline-draft.csv";
    const { snapshot: { sessionId } } = await artifactSessionClient.create({
      artifactType: "spreadsheet", filePath, sourceFormat: "csv", sourceBytesBase64: btoa("11\n"),
    });
    const view = render(<WorkbookEditor sessionId={sessionId} onClose={vi.fn()} />);
    const applySpy = vi.spyOn(artifactSessionClient, "applyOps");
    try {
      const formulaInput = await screen.findByLabelText<HTMLInputElement>(/公式或单元格内容|Formula or cell value/);
      fireEvent.doubleClick(view.container.querySelector('[data-cell-ref="A1"]')!);
      const input = await screen.findByLabelText<HTMLInputElement>(/编辑单元格 A1|Edit cell A1/);
      await waitFor(() => expect(document.activeElement).toBe(input));
      let externalRevision = -1;
      await act(async () => {
        const res = await artifactSessionClient.applyOps(sessionId, [{ type: "cell.set", sheetId: "sheet-1", cell: "A1", value: 86 }]);
        externalRevision = res.revision;
      });
      expect(formulaInput.value).toBe("86");
      expect(input.value).toBe("11");
      applySpy.mockClear();

      if (action === "Escape") fireEvent.keyDown(input, { key: "Escape" });
      const save = screen.getByRole("button", { name: /^(保存|Save)$/ });
      await act(async () => { save.focus(); });
      await act(async () => { fireEvent.click(save); });
      expect(applySpy).not.toHaveBeenCalled();
      expect(formulaInput.value).toBe("86");
      expect((await artifactSessionClient.get(sessionId))?.revision).toBe(externalRevision);
      expect(getPersistedArtifactFile(filePath)?.bytesBase64).toBe(btoa("86\n"));
    } finally {
      applySpy.mockRestore();
      view.unmount();
      await artifactSessionClient.close(sessionId);
    }
  });

  it.each([
    { action: "Enter", value: "19", op: { type: "cell.set", value: 19 }, selected: "A2" },
    { action: "Tab", value: "=1+2", op: { type: "cell.set", formula: "=1+2" }, selected: "B1" },
    { action: "Click", value: "", op: { type: "cell.clear" }, selected: "B1" },
    { action: "Blur", value: "text", op: { type: "cell.set", value: "text" }, selected: "A1" },
    { action: "Type", value: "7", op: { type: "cell.set", value: 7 }, selected: "A2" },
  ])("commits a changed inline draft once with $action", async ({ action, value, op, selected }) => {
    const { container } = render(<WorkbookEditor initialCsvContent="11" onClose={vi.fn()} />);
    const grid = await screen.findByTestId("workbook-grid");
    const cell = (ref: string) => container.querySelector('[data-cell-ref="' + ref + '"]')!;
    if (action === "Type") fireEvent.keyDown(grid, { key: value });
    else fireEvent.doubleClick(cell("A1"));
    const input = await screen.findByLabelText<HTMLInputElement>(/编辑单元格 A1|Edit cell A1/);
    await waitFor(() => expect(document.activeElement).toBe(input));
    if (action === "Type") expect(input.value).toBe(value);
    else fireEvent.change(input, { target: { value } });
    const applySpy = vi.spyOn(artifactSessionClient, "applyOps");
    try {
      await act(async () => {
        if (action === "Click") fireEvent.mouseDown(cell(selected), { button: 0 });
        else if (action === "Blur") screen.getByRole("button", { name: /^(应用|Apply)$/ }).focus();
        else fireEvent.keyDown(input, { key: action === "Type" ? "Enter" : action });
      });
      expect(input.isConnected).toBe(false);
      expect(cell(selected).getAttribute("data-selected")).toBe("true");
      expect(applySpy).toHaveBeenCalledTimes(1);
      expect(applySpy).toHaveBeenCalledWith(expect.any(String), [{ ...op, sheetId: "sheet-1", cell: "A1" }]);
    } finally {
      applySpy.mockRestore();
    }
  });

  it("renders desktop IPC computedNumericText on formula cells and ignores mismatched stale computedNumericText", async () => {
    const prevRuntime = window.__MINICODE_RUNTIME__;
    const hostSnapshot = {
      sessionId: "art-wb-exact",
      artifactType: "spreadsheet" as const,
      title: "exact.xlsx",
      filePath: "/repo/exact.xlsx",
      revision: 1,
      lamportClock: 1,
      dirty: false,
      paused: false,
      pauseReason: null,
      syncState: "synced",
      lastSavedRevision: 1,
      limits: { maxOps: 2000, maxBytes: 4_000_000, opCount: 0, estimatedBytes: 128 },
      annotations: [],
      createdAt: 1,
      updatedAt: 1,
      state: {
        activeSheetId: "sheet-1",
        sheets: [{
          id: "sheet-1",
          name: "Sheet1",
          cells: {
            A1: { value: Number("9007199254740993"), formula: null, computed: Number("9007199254740993"), numericSourceText: "9007199254740993" },
            B1: { value: null, formula: "=A1", computed: Number("9007199254740993"), computedNumericText: "9007199254740993" },
            C1: { value: null, formula: "=1+2", computed: 3, computedNumericText: "9007199254740993" },
          },
          charts: [],
          objects: [],
        }],
      },
    };
    window.__MINICODE_RUNTIME__ = {
      ...(prevRuntime ?? {}),
      desktop: {
        ...(prevRuntime?.desktop ?? {}),
        artifactSession: {
          ensureHost: vi.fn(async () => ({ running: true, generation: "g1", socketPath: "/tmp/s", viewerToken: "v" })),
          create: vi.fn(async () => structuredClone(hostSnapshot)),
          get: vi.fn(async () => structuredClone(hostSnapshot)),
          list: vi.fn(async () => [structuredClone(hostSnapshot)]),
          applyOps: vi.fn(async () => ({ sessionId: hostSnapshot.sessionId, revision: 2, lamportClock: 2, dirty: true, results: [], snapshot: structuredClone(hostSnapshot) })),
          export: vi.fn(),
          markSaved: vi.fn(async () => structuredClone(hostSnapshot)),
          retrySync: vi.fn(async () => structuredClone(hostSnapshot)),
          close: vi.fn(async () => ({ destroyed: true, sessionId: hostSnapshot.sessionId })),
          openSlideshow: vi.fn(),
          syncSlideshow: vi.fn(),
          closeSlideshow: vi.fn(),
          onEvent: () => () => {},
          onSlideshowState: () => () => {},
        },
      } as never,
    };

    try {
      const view = render(<WorkbookEditor title="exact.xlsx" filePath="/repo/exact.xlsx" onClose={vi.fn()} />);
      await waitFor(() => expect(view.container.querySelector('[data-cell-ref="B1"]')?.textContent).toBe("9007199254740993"));
      expect(view.container.querySelector('[data-cell-ref="C1"]')?.textContent).toBe("3");
      fireEvent.click(view.container.querySelector('[data-cell-ref="B1"]')!);
      const formulaInput = await screen.findByLabelText<HTMLInputElement>(/公式或单元格内容|Formula or cell value/);
      expect(formulaInput.value).toBe("=A1");
    } finally {
      window.__MINICODE_RUNTIME__ = prevRuntime;
    }
  });

  it("guards address bar, formula bar, and inline cell editor Escape against IME and keeps outer dialog open", async () => {
    const onClose = vi.fn();
    const parentSpy = vi.fn();
    const view = render(
      <div onKeyDown={parentSpy}>
        <WorkbookEditor
          title="ime.csv"
          sourceFormat="csv"
          sourceBytesBase64={btoa("10,20\n30,40")}
          onClose={onClose}
        />
      </div>,
    );
    await waitFor(() => expect(view.container.querySelector('[data-cell-ref="A1"]')?.textContent).toBe("10"));

    // 1. Address bar
    const addressInput = await screen.findByLabelText<HTMLInputElement>(/单元格地址|Cell address/);
    fireEvent.change(addressInput, { target: { value: "Z99" } });
    fireEvent.keyDown(addressInput, { key: "Escape", keyCode: 229 });
    fireEvent.keyDown(addressInput, { key: "Escape", isComposing: true });
    expect(addressInput.value).toBe("Z99");
    expect(parentSpy).not.toHaveBeenCalled();
    fireEvent.keyDown(addressInput, { key: "Escape" });
    expect(addressInput.value).toBe("A1");
    expect(onClose).not.toHaveBeenCalled();

    // 2. Formula bar
    const formulaInput = await screen.findByLabelText<HTMLInputElement>(/公式或单元格内容|Formula or cell value/);
    fireEvent.change(formulaInput, { target: { value: "=1+2" } });
    parentSpy.mockClear();
    fireEvent.keyDown(formulaInput, { key: "Escape", keyCode: 229 });
    fireEvent.keyDown(formulaInput, { key: "Escape", isComposing: true });
    expect(formulaInput.value).toBe("=1+2");
    expect(parentSpy).not.toHaveBeenCalled();
    fireEvent.keyDown(formulaInput, { key: "Escape" });
    expect(formulaInput.value).toBe("10");
    expect(onClose).not.toHaveBeenCalled();

    // 3. Inline cell editor
    fireEvent.doubleClick(view.container.querySelector('[data-cell-ref="A1"]')!);
    const inlineInput = await screen.findByLabelText<HTMLInputElement>(/编辑单元格 A1|Edit cell A1/);
    parentSpy.mockClear();
    fireEvent.keyDown(inlineInput, { key: "Escape", keyCode: 229 });
    fireEvent.keyDown(inlineInput, { key: "Escape", isComposing: true });
    expect(parentSpy).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/编辑单元格 A1|Edit cell A1/)).toBeTruthy();
    const preventedInlineEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    preventedInlineEsc.preventDefault();
    inlineInput.dispatchEvent(preventedInlineEsc);
    expect(screen.getByLabelText(/编辑单元格 A1|Edit cell A1/)).toBeTruthy();
    fireEvent.keyDown(inlineInput, { key: "Escape" });
    expect(screen.queryByLabelText(/编辑单元格 A1|Edit cell A1/)).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 4. Grid keydown: composing Escape stops propagation; defaultPrevented ArrowDown is ignored
    const grid = view.container.querySelector<HTMLElement>('[role="grid"]')!;
    parentSpy.mockClear();
    fireEvent.keyDown(grid, { key: "Escape", isComposing: true });
    fireEvent.keyDown(grid, { key: "Escape", keyCode: 229 });
    expect(parentSpy).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    const preventedArrow = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
    preventedArrow.preventDefault();
    grid.dispatchEvent(preventedArrow);
    expect(screen.getByTestId("workbook-selected-cell")).toHaveProperty("value", "A1");
  });

  it("focuses inline editor normally but yields rAF focus when an external focus trap is active", async () => {
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });

    function TrapOverlay({ withDialogRole = true }: { withDialogRole?: boolean }) {
      const ref = useFocusTrap(true);
      return (
        <div
          ref={ref}
          {...(withDialogRole ? { role: "dialog", "aria-modal": "true", "aria-label": "External Trap" } : {})}
        >
          <button type="button">Trap action</button>
        </div>
      );
    }

    const flushRaf = () => {
      act(() => {
        for (const cb of rafQueue.splice(0)) cb(0);
      });
    };

    try {
      const view = render(
        <>
          <WorkbookEditor
            title="trap.csv"
            sourceFormat="csv"
            sourceBytesBase64={btoa("10,20\n30,40")}
            onClose={vi.fn()}
          />
        </>,
      );
      await waitFor(() => expect(view.container.querySelector('[data-cell-ref="A1"]')?.textContent).toBe("10"));
      const grid = view.container.querySelector<HTMLElement>('[role="grid"]')!;

      // 1. No external trap: F2 focuses inline editor (self-owned trap must not block it)
      rafQueue.length = 0;
      fireEvent.keyDown(grid, { key: "F2" });
      let inlineInput = await screen.findByLabelText<HTMLInputElement>(/编辑单元格 A1|Edit cell A1/);
      flushRaf();
      expect(document.activeElement).toBe(inlineInput);
      fireEvent.keyDown(inlineInput, { key: "Escape" });

      // 2. External modal trap activated before F2 rAF runs: must NOT steal focus
      rafQueue.length = 0;
      fireEvent.keyDown(grid, { key: "F2" });
      inlineInput = await screen.findByLabelText<HTMLInputElement>(/编辑单元格 A1|Edit cell A1/);
      view.rerender(
        <>
          <WorkbookEditor
            title="trap.csv"
            sourceFormat="csv"
            sourceBytesBase64={btoa("10,20\n30,40")}
            onClose={vi.fn()}
          />
          <TrapOverlay />
        </>,
      );
      const trapBtn = screen.getByRole("button", { name: "Trap action" });
      trapBtn.focus();
      flushRaf();
      expect(document.activeElement).toBe(trapBtn);
      expect(document.activeElement).not.toBe(inlineInput);

      // Even if focus is still on document.body while the external modal is mounted, printable key rAF must not reclaim focus
      fireEvent.keyDown(inlineInput, { key: "Escape" });
      trapBtn.blur();
      rafQueue.length = 0;
      fireEvent.keyDown(grid, { key: "x" });
      inlineInput = await screen.findByLabelText<HTMLInputElement>(/编辑单元格 A1|Edit cell A1/);
      expect(inlineInput.value).toBe("x");
      flushRaf();
      expect(document.activeElement).not.toBe(inlineInput);

      // 3. External trap without role="dialog" while focused inside it: doubleClick rAF must NOT steal focus
      fireEvent.keyDown(inlineInput, { key: "Escape" });
      view.rerender(
        <>
          <WorkbookEditor
            title="trap.csv"
            sourceFormat="csv"
            sourceBytesBase64={btoa("10,20\n30,40")}
            onClose={vi.fn()}
          />
          <TrapOverlay withDialogRole={false} />
        </>,
      );
      const plainTrapBtn = screen.getByRole("button", { name: "Trap action" });
      plainTrapBtn.focus();
      rafQueue.length = 0;
      fireEvent.doubleClick(view.container.querySelector('[data-cell-ref="A1"]')!);
      inlineInput = await screen.findByLabelText<HTMLInputElement>(/编辑单元格 A1|Edit cell A1/);
      flushRaf();
      expect(document.activeElement).toBe(plainTrapBtn);
      expect(document.activeElement).not.toBe(inlineInput);

      // Even with focus blurred to document.body, a non-dialog focus trap still blocks grid/inline focus
      plainTrapBtn.blur();
      fireEvent.keyDown(inlineInput, { key: "Escape" });
      expect(document.activeElement).not.toBe(grid);
      const formulaInput = screen.getByLabelText<HTMLInputElement>(/公式或单元格内容|Formula or cell value/);
      fireEvent.keyDown(formulaInput, { key: "Escape" });
      expect(document.activeElement).not.toBe(grid);
      fireEvent.mouseDown(view.container.querySelector('[data-cell-ref="A1"]')!, { button: 0 });
      expect(document.activeElement).not.toBe(grid);

      // Unmounting WorkbookEditor cancels any pending inline-edit focus rAF callback
      const cancelSpy = vi.spyOn(window, "cancelAnimationFrame");
      view.rerender(
        <WorkbookEditor
          title="trap.csv"
          sourceFormat="csv"
          sourceBytesBase64={btoa("10,20\n30,40")}
          onClose={vi.fn()}
        />,
      );
      rafQueue.length = 0;
      const prevCancelCount = cancelSpy.mock.calls.length;
      fireEvent.keyDown(grid, { key: "F2" });
      await screen.findByLabelText<HTMLInputElement>(/编辑单元格 A1|Edit cell A1/);
      const queuedRafCount = rafQueue.length;
      expect(queuedRafCount).toBeGreaterThan(0);
      view.unmount();
      expect(cancelSpy.mock.calls.length).toBeGreaterThan(prevCancelCount);
      cancelSpy.mockRestore();
    } finally {
      rafSpy.mockRestore();
    }
  });

  it("cancels pending revealCell rAF on re-schedule and on unmount", async () => {
    let nextRafId = 1;
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      rafCallbacks.delete(id);
    });

    try {
      const view = render(
        <WorkbookEditor
          title="reveal.csv"
          sourceFormat="csv"
          sourceBytesBase64={btoa("10,20\n30,40")}
          onClose={vi.fn()}
        />,
      );
      await waitFor(() => expect(view.container.querySelector('[data-cell-ref="A1"]')?.textContent).toBe("10"));
      const grid = view.container.querySelector<HTMLElement>('[role="grid"]')!;

      // Clear any mount/focus-trap rAFs
      rafCallbacks.clear();
      cancelSpy.mockClear();

      // First navigation queues a revealCell rAF
      fireEvent.keyDown(grid, { key: "ArrowRight" });
      expect(rafCallbacks.size).toBe(1);
      const firstRevealId = rafCallbacks.keys().next().value!;

      // Second navigation cancels the first revealCell rAF and queues a replacement
      fireEvent.keyDown(grid, { key: "ArrowDown" });
      expect(cancelSpy).toHaveBeenCalledWith(firstRevealId);
      expect(rafCallbacks.size).toBe(1);
      const secondRevealId = rafCallbacks.keys().next().value!;
      expect(secondRevealId).not.toBe(firstRevealId);

      // Unmount cancels the pending revealCell rAF
      view.unmount();
      expect(cancelSpy).toHaveBeenCalledWith(secondRevealId);
      expect(rafCallbacks.size).toBe(0);
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });
});
