/* @vitest-environment jsdom */
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { PanelVisibilityContext } from "../shell/panel-visibility";
import { ComposerTextarea } from "../composer/ComposerTextarea";
import type { ComposerPlugin } from "../composer/useComposerPlugins";
import { inlineComposerReferences, richComposerSchema as schema, richDocumentState, type RichComposerDocument } from "../composer/rich-composer-document";
import { ConversationResourcesSection } from "./ConversationResourcesSection";
import type { ConversationResourceItem } from "./conversation-sources";

interface Catalog { plugins: ComposerPlugin[]; plugins_enabled?: boolean }
const network = vi.hoisted(() => ({
  requests: [] as Array<{ root: string; signal: AbortSignal }>,
  read: async (_root: string): Promise<Catalog> => ({ plugins: [] }),
}));
vi.mock("../protocol/api", async load => ({ ...await load<typeof import("../protocol/api")>(),
  fetchWithTimeout: vi.fn(async (input: string, init: RequestInit) => {
    const root = new URL(input, "http://localhost").searchParams.get("workspace_root")!;
    network.requests.push({ root, signal: init.signal as AbortSignal });
    const catalog = await network.read(root);
    return new Response(JSON.stringify(catalog), { status: 200 });
  }),
}));

interface Draft { value: string; document: RichComposerDocument }
const observed: Record<string, Draft> = {};
const submit = vi.fn();
const plugin = (name: string, market = "local", enabled = true, displayName = `Local ${name}`): ComposerPlugin => ({
  id: `${name}@${market}`, name, marketplace: market, path: `/installed/${market}/${name}`, displayName, enabled,
});
const resource: ConversationResourceItem = { id: "actual-output", label: "actual.txt", kind: "file", source: "workspace", detail: "/captured/actual.txt",
  conversationId: "captured-owner", messageId: "actual-answer", workspaceRoot: "/captured", path: "/captured/actual.txt", references: [{ messageId: "actual-answer" }] };

function InputOwner({ label, root, side = false, visible = true }: { label: string; root: string; side?: boolean; visible?: boolean }) {
  const [draft, setDraft] = useState(() => {
    const reference = { kind: "file" as const, name: "owned.ts", path: `${root}/owned.ts`, range: { startLineNumber: 2, endLineNumber: 5, endColumn: 3 } };
    const document = { ...richDocumentState(schema.node("doc", null, schema.node("paragraph", null,
      [schema.text(`${label} draft `), schema.nodes.context_mention.create({ reference }), schema.text(" **keep literal**")]))), selection: { start: 1, end: 4 } };
    return { value: document.markdown, document };
  });
  observed[label] = draft;
  return <PanelVisibilityContext.Provider value={visible}><div hidden={!visible} {...(!visible ? { inert: "" } : {})}>
    <ComposerTextarea rich documentKey={label} conversationId={side ? label : undefined} ariaLabel={label} workspaceRoot={root}
      value={draft.value} richDocument={draft.document} references={inlineComposerReferences(draft.document)}
      onChange={(value, _selection, document) => setDraft({ value, document: document! })}
      onSelectionChange={(_value, selection) => setDraft(current => ({ ...current, document: { ...current.document, selection } }))}
      onSubmit={submit} />
  </div></PanelVisibilityContext.Provider>;
}

function Surface({ sideVisible, section = "outputs" }: { sideVisible?: boolean; section?: "outputs" | "sources" }) {
  return <LanguageProvider locale="en-US"><InputOwner label="main" root="/owned-main" />
    {sideVisible !== undefined && <InputOwner label="side" root="/owned-side" side visible={sideVisible} />}
    <ConversationResourcesSection section={section} items={[resource]} conversationId="captured-owner" />
  </LanguageProvider>;
}

beforeEach(() => {
  localStorage.removeItem("minicode.thread-summary-panel-section-expanded-outputs");
  localStorage.removeItem("minicode.thread-summary-panel-section-expanded-sources");
  useAppStore.setState({ composerDraftsReady: true, composerPlainTextMode: false, reducedMotion: true, sendShortcut: "enter" });
  network.requests = []; network.read = async () => ({ plugins: [plugin("documents", "local", true, "Local Writer")] }); submit.mockClear();
});
afterEach(() => { cleanup(); for (const key of Object.keys(observed)) delete observed[key]; });

describe("native Outputs creation menu to the actual composer", () => {
  it("anchors the four native kinds and appends the actual installed plugin reference without sending or replacing the draft", async () => {
    render(<Surface />);
    const before = observed.main;
    fireEvent.click(screen.getByRole("button", { name: "Create an output" }), { detail: 1 });
    const menu = screen.getByRole("menu", { name: "Create an output" });
    expect(menu.style.minWidth).toBe("180px");
    expect(within(menu).getAllByRole("menuitem").map(item => item.textContent?.trim())).toEqual(["Create document", "Create presentation", "Create spreadsheet", "Create site"]);
    expect([...menu.querySelectorAll("svg[data-source-icon]")].map(icon => icon.getAttribute("data-source-icon"))).toEqual([
      "create-document", "create-presentation", "create-spreadsheet", "create-site",
    ]);
    const create = within(menu).getByRole("menuitem", { name: "Create document" }) as HTMLButtonElement;
    await waitFor(() => expect(create.disabled).toBe(false));
    expect(network.requests.map(request => request.root)).toEqual(["/owned-main"]);
    fireEvent.click(create);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(observed.main.value).toBe(`${before.value} Create a new document with [@Local Writer](plugin://documents@local). Start by asking me what it should be about.`);
    expect(inlineComposerReferences(observed.main.document)[0]).toEqual(inlineComposerReferences(before.document)[0]);
    expect(inlineComposerReferences(observed.main.document)[1]).toMatchObject({ kind: "plugin", configName: "documents@local", path: "plugin://documents@local" });
    expect(observed.main.document.selection).toMatchObject({ start: observed.main.value.length, end: observed.main.value.length });
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "main" }));
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(["absent", "disabled", "ambiguous"] as const)("does not offer a working document action for an %s actual plugin owner", async mode => {
    network.read = async () => mode === "absent" ? { plugins: [] } : mode === "disabled"
      ? { plugins: [plugin("documents")], plugins_enabled: false }
      : { plugins: [plugin("documents", "one"), plugin("documents", "two")] };
    render(<Surface />);
    const before = observed.main.value;
    fireEvent.click(screen.getByRole("button", { name: "Create an output" }), { detail: 1 });
    await waitFor(() => expect(network.requests).toHaveLength(1));
    await act(async () => {});
    const create = screen.getByRole("menuitem", { name: "Create document" }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.click(create);
    expect(observed.main.value).toBe(before);
    expect(submit).not.toHaveBeenCalled();
  });

  it("supports keyboard opening and returns focus to the actual plus after Escape without changing the draft", async () => {
    render(<Surface />);
    const before = observed.main;
    const trigger = screen.getByRole("button", { name: "Create an output" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const create = screen.getByRole("menuitem", { name: "Create document" });
    await waitFor(() => expect(document.activeElement).toBe(create));
    fireEvent.keyDown(create, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(observed.main).toEqual(before);
    expect(submit).not.toHaveBeenCalled();
  });

  it("uses the installed site reference and native trailing space in the supported literal input mode", async () => {
    useAppStore.setState({ composerPlainTextMode: true });
    network.read = async () => ({ plugins: [plugin("sites", "site-market", true, "Local Site")] });
    render(<Surface />);
    const before = observed.main.value;
    fireEvent.click(screen.getByRole("button", { name: "Create an output" }), { detail: 1 });
    const create = screen.getByRole("menuitem", { name: "Create site" }) as HTMLButtonElement;
    await waitFor(() => expect(create.disabled).toBe(false));
    fireEvent.click(create);
    expect(observed.main.value).toBe(`${before} Create a new site with [@Local Site](plugin://sites@site-market) `);
    expect(observed.main.document.selection).toMatchObject({ start: observed.main.value.length, end: observed.main.value.length });
    expect(submit).not.toHaveBeenCalled();
  });

  it("aborts the old workspace catalog and appends through the visible primary owner when the remembered side input becomes hidden", async () => {
    let releaseSide!: (catalog: Catalog) => void;
    const oldCatalog = new Promise<Catalog>(resolve => { releaseSide = resolve; });
    network.read = root => root === "/owned-side" ? oldCatalog : Promise.resolve({ plugins: [plugin("documents", "main-market", true, "Main Writer")] });
    const view = render(<Surface sideVisible />);
    fireEvent.focus(screen.getByRole("textbox", { name: "side" }));
    fireEvent.click(screen.getByRole("button", { name: "Create an output" }), { detail: 1 });
    await waitFor(() => expect(network.requests.map(request => request.root)).toEqual(["/owned-side"]));
    const retainedSide = observed.side;
    const beforeMain = observed.main.value;
    view.rerender(<Surface sideVisible={false} />);
    await waitFor(() => expect(network.requests.map(request => request.root)).toEqual(["/owned-side", "/owned-main"]));
    expect(network.requests[0].signal.aborted).toBe(true);
    await act(async () => releaseSide({ plugins: [plugin("documents", "side-market", true, "Side Writer")] }));
    const create = screen.getByRole("menuitem", { name: "Create document" }) as HTMLButtonElement;
    await waitFor(() => expect(create.disabled).toBe(false));
    fireEvent.click(create);
    expect(observed.main.value).toBe(`${beforeMain} Create a new document with [@Main Writer](plugin://documents@main-market). Start by asking me what it should be about.`);
    expect(observed.side).toEqual(retainedSide);
    expect(submit).not.toHaveBeenCalled();
  });

  it("keeps the Sources plus on the real attachment-menu event", () => {
    const attachmentMenu = vi.fn();
    window.addEventListener("composer:open-add-menu", attachmentMenu);
    render(<Surface section="sources" />);
    fireEvent.click(screen.getByRole("button", { name: "Add source" }));
    expect(attachmentMenu).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(network.requests).toHaveLength(0);
    window.removeEventListener("composer:open-add-menu", attachmentMenu);
  });
});
