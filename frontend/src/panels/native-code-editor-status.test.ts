import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({ pick: vi.fn() }));
vi.mock("./NativeCodeQuickInput", () => ({
  withNativeCodeQuickInput: (_signal: AbortSignal, run: (service: typeof host, token: undefined) => unknown) => run(host, undefined),
}));
import { nativeCodeChangeEol } from "./native-code-editor-status";

function editorFixture() {
  const calls: string[] = [];
  const model = {
    getEOL: () => "\n",
    pushStackElement: () => { calls.push("stop"); },
    pushEOL: (eol: 0 | 1) => { calls.push(`eol:${eol}`); },
    isDisposed: () => false,
  };
  const editor = { getModel: () => model, focus: vi.fn() };
  return { calls, model, editor };
}

describe("source Code EOL status picker", () => {
  beforeEach(() => host.pick.mockReset());
  it("keeps the current EOL selected and wraps the accepted edit in undo stops", async () => {
    const f = editorFixture(); host.pick.mockResolvedValue({ label: "CRLF", eol: 1 });
    await nativeCodeChangeEol(f.editor, true, new AbortController().signal);
    const [items, options] = host.pick.mock.calls[0];
    expect(options).toMatchObject({ placeHolder: "Select End of Line Sequence", activeItem: items[0] });
    expect(f.calls).toEqual(["stop", "eol:1", "stop"]);
    expect(f.editor.focus).toHaveBeenCalledOnce();
  });
  it("cancel restores editor focus without changing the buffer", async () => {
    const f = editorFixture(); host.pick.mockResolvedValue(undefined);
    await nativeCodeChangeEol(f.editor, false, new AbortController().signal);
    expect(f.calls).toEqual([]);
    expect(f.editor.focus).toHaveBeenCalledOnce();
  });
  it("an owner transition rejects a choice returned by the retained picker", async () => {
    const f = editorFixture(); let current = true;
    host.pick.mockImplementation(async () => { current = false; return { label: "CRLF", eol: 1 }; });
    await nativeCodeChangeEol(f.editor, true, new AbortController().signal, () => current);
    expect(f.calls).toEqual([]);
    expect(f.editor.focus).not.toHaveBeenCalled();
  });
  it("abort and model replacement reject late selection", async () => {
    for (const reason of ["abort", "replace"] as const) {
      const f = editorFixture(), request = new AbortController();
      host.pick.mockImplementation(async () => {
        if (reason === "abort") request.abort();
        else f.editor.getModel = () => ({ ...f.model });
        return { label: "CRLF", eol: 1 };
      });
      await nativeCodeChangeEol(f.editor, true, request.signal);
      expect(f.calls).toEqual([]);
    }
  });
});
