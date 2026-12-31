// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { confirmProjectSourceFolders } from "./project-actions";

const input = vi.hoisted(() => ({ get: vi.fn(), dialog: vi.fn(), confirm: vi.fn(), desktop: vi.fn() }));
vi.mock("../protocol/api", async load => ({
  ...await load<typeof import("../protocol/api")>(),
  apiBase: () => "http://project.test",
  authHeaders: () => ({}),
  fetchWithTimeout: input.get,
}));
vi.mock("./FolderTrustDialog", () => ({ showFolderTrustDialog: input.dialog }));
vi.mock("../desktop/runtime", async load => ({
  ...await load<typeof import("../desktop/runtime")>(),
  desktop: input.desktop,
}));

const paths = ["/existing", "/a", "/restricted", "/b", "/a"];
beforeEach(() => {
  vi.resetAllMocks();
  input.desktop.mockReturnValue({ projectSources: { confirm: input.confirm } });
  input.get.mockImplementation(async (url: URL) => {
    const path = url.searchParams.get("path");
    return Response.json({ path, trusted: path === "/existing", trustLevel: path === "/restricted" ? "untrusted" : null });
  });
  input.confirm.mockResolvedValue(true);
});

it("checks new roots together, keeps explicit restrictions and writes only after both decisions", async () => {
  input.dialog.mockResolvedValueOnce("trust").mockImplementationOnce(async () => {
    expect(input.confirm).not.toHaveBeenCalled();
    return "restricted";
  });
  expect(await confirmProjectSourceFolders(paths)).toBe(true);
  expect(input.get).toHaveBeenCalledTimes(4);
  expect(input.dialog.mock.calls).toEqual([
    [{ folders: ["/a", "/b"], explicitlyUntrusted: false }],
    [{ folders: ["/restricted"], explicitlyUntrusted: true }],
  ]);
  expect(input.confirm.mock.calls).toEqual([[["/a", "/b"]]]);
});

it.each([["cancel"], ["trust", "cancel"]])("cancels the whole selection with no grant", async (...decisions) => {
  for (const decision of decisions) input.dialog.mockResolvedValueOnce(decision);
  expect(await confirmProjectSourceFolders(paths)).toBe(false);
  expect(input.confirm).not.toHaveBeenCalled();
});

it("keeps existing approvals and fails closed on unavailable or malformed trust information", async () => {
  expect(await confirmProjectSourceFolders(["/existing"])).toBe(true);
  input.get.mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(Response.json({}));
  await expect(confirmProjectSourceFolders(paths)).rejects.toThrow();
  await expect(confirmProjectSourceFolders(paths)).rejects.toThrow();
  expect(input.dialog).not.toHaveBeenCalled();
  expect(input.confirm).not.toHaveBeenCalled();
});

it("reports a stale or refused native selection so the form can be retried", async () => {
  input.dialog.mockResolvedValue("trust");
  input.confirm.mockResolvedValueOnce(false);
  await expect(confirmProjectSourceFolders(["/a"])).rejects.toThrow();
  expect(await confirmProjectSourceFolders(["/a"])).toBe(true);
});
