// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { pickDirectory, pickWorkspaceDirectory, remoteDirectoryEntries } from "../desktop/runtime";
import { RemoteDirectoryPicker } from "./RemoteDirectoryPicker";

afterEach(async () => {
  cleanup();
  await act(async () => { document.querySelectorAll('.remote-directory-dialog').forEach(dialog => fireEvent.keyDown(dialog, { key: "Escape" })); });
  delete window.__MINICODE_RUNTIME__;
});

const folder = (path: string, name: string) => ({ name, path, type: "directory" as const });
const listing = (path: string, parent: string | null, names: string[]) => ({ directoryPath: path, parentPath: parent,
  entries: names.map(name => folder(path === "/" ? `/${name}` : `${path}/${name}`, name)) });

it("browses the selected host before trust and only trusts the final confirmed Unicode folder", async () => {
  const trust = vi.fn().mockImplementation(async path => path);
  const list = vi.fn().mockImplementation(async path => path === "/home/remote"
    ? listing(path, "/home", ["中文 文件夹", ".hidden", "alpha"]) : listing(path, "/home/remote", []));
  const local = vi.fn();
  window.__MINICODE_RUNTIME__ = { remoteHost: { id: "real-host", displayName: "Remote", home: "/home/remote", platform: "linux", kind: "ssh", generation: "generation" },
    desktop: { workspaceDirectoryEntries: list, trustWorkspace: trust, pickDirectory: local, pickWorkspaceDirectory: local } as never };
  let result!: Promise<string | null>;
  await act(async () => { result = pickWorkspaceDirectory(); });
  await screen.findByRole("option", { name: "中文 文件夹" });
  expect(trust).not.toHaveBeenCalled();
  expect(screen.getAllByRole("option").map(entry => entry.textContent).at(-1)).toBe(".hidden");
  fireEvent.click(screen.getByRole("option", { name: "中文 文件夹" }));
  await waitFor(() => expect(list).toHaveBeenCalledWith("/home/remote/中文 文件夹", true));
  expect(trust).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "使用文件夹" })); });
  expect(await result).toBe("/home/remote/中文 文件夹");
  expect(trust).toHaveBeenCalledExactlyOnceWith("/home/remote/中文 文件夹");
  expect(local).not.toHaveBeenCalled();
});

it("does not trust or switch the workspace when a browsed remote folder is cancelled", async () => {
  const trust = vi.fn();
  const list = vi.fn().mockResolvedValue(listing("/home/remote", "/home", ["project"]));
  window.__MINICODE_RUNTIME__ = { remoteHost: { id: "cancel-host", displayName: "Remote", home: "/home/remote", platform: "linux", kind: "ssh", generation: "generation" },
    desktop: { workspaceDirectoryEntries: list, trustWorkspace: trust } as never };
  let result!: Promise<string | null>;
  await act(async () => { result = pickWorkspaceDirectory(); });
  await screen.findByRole("option", { name: "project" });
  fireEvent.click(screen.getByRole("option", { name: "project" }));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "取消" })); });
  expect(await result).toBeNull();
  expect(trust).not.toHaveBeenCalled();
});

it("uses remote Windows roots and keyboard suggestions without applying the controller's path rules", async () => {
  const root = "C:\\", project = "C:\\Projects";
  const result = vi.fn();
  const list = vi.fn().mockImplementation(async path => ({ directoryPath: path, parentPath: path === root ? null : root,
    entries: path === root ? [folder(project, "Projects"), folder(`${root}Users`, "Users")] : [] }));
  render(<RemoteDirectoryPicker platform="win32" initialDirectoryPath={root} listDirectory={list} onResult={result} />);
  await screen.findByRole("option", { name: "Projects" });
  expect((screen.getByRole("button", { name: "转到上一级文件夹" }) as HTMLButtonElement).disabled).toBe(true);
  const input = screen.getByRole("combobox", { name: "已选文件夹路径" });
  fireEvent.change(input, { target: { value: `${root}Pro` } });
  await screen.findByRole("option", { name: "Projects" });
  expect(screen.queryByRole("option", { name: "Users" })).toBeNull();
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect((input as HTMLInputElement).value).toBe(project));
  expect(list).not.toHaveBeenCalledWith(project);
  expect(result).not.toHaveBeenCalled();
  expect(screen.getByRole("option", { name: "Projects" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "转到上一级文件夹" }));
  expect((input as HTMLInputElement).value).toBe(root);
  expect(list).not.toHaveBeenCalledWith(project);
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "Enter" });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "使用文件夹" })); });
  expect(list).toHaveBeenCalledWith(project);
  expect(result).toHaveBeenCalledExactlyOnceWith(project);
});

it("keeps Linux backslashes literal and allows Enter to submit a full path without an active suggestion", async () => {
  const result = vi.fn();
  const actual = "/srv/team\\name/project";
  const parent = "/srv/team\\name";
  const list = vi.fn().mockImplementation(async path => path === parent ? listing(parent, "/srv", ["project"]) : listing(path, "/srv", []));
  render(<RemoteDirectoryPicker platform="linux" initialDirectoryPath="/srv" listDirectory={list} onResult={result} />);
  await screen.findByText("此目录中没有文件夹。");
  const input = screen.getByRole("combobox");
  fireEvent.change(input, { target: { value: actual } });
  await screen.findByRole("option", { name: "project" });
  expect(list).toHaveBeenLastCalledWith(parent);
  expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(true);
  await act(async () => { fireEvent.submit(screen.getByRole("dialog")); });
  expect(result).toHaveBeenCalledExactlyOnceWith(actual);
});

it("keeps stale parent results out of a newer path and never requests relative paths", async () => {
  let oldResult!: (value: ReturnType<typeof listing>) => void;
  const list = vi.fn().mockImplementation(path => path === "/old" ? new Promise(resolve => { oldResult = resolve; }) : Promise.resolve(listing(path, "/", ["new-project"])));
  render(<RemoteDirectoryPicker platform="linux" initialDirectoryPath="/old" listDirectory={list} onResult={vi.fn()} />);
  const input = screen.getByRole("combobox");
  fireEvent.change(input, { target: { value: "/new/" } });
  await screen.findByRole("option", { name: "new-project" });
  await act(async () => { oldResult(listing("/old", "/", ["stale-project"])); });
  expect(screen.queryByRole("option", { name: "stale-project" })).toBeNull();
  fireEvent.change(input, { target: { value: "relative/project" } });
  await screen.findByText("输入完整的文件夹路径以浏览");
  expect((screen.getByRole("button", { name: "使用文件夹" }) as HTMLButtonElement).disabled).toBe(true);
  expect(list).toHaveBeenCalledTimes(2);
});

it("distinguishes a directory loading error from an empty directory and keeps the real error", async () => {
  const error = new Error("Remote desktop operation: HTTP 403 permission denied");
  const list = vi.fn().mockRejectedValue(error);
  const result = vi.fn();
  render(<RemoteDirectoryPicker platform="linux" initialDirectoryPath="/denied" listDirectory={list} onResult={result} />);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe("无法加载此文件夹");
  expect(alert.title).toBe(error.message);
  expect(screen.queryByText("此目录中没有文件夹。")).toBeNull();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "使用文件夹" })); });
  expect(result).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(result).toHaveBeenCalledExactlyOnceWith(null);
});

it("passes native directory errors through and distinguishes local picker failure from cancellation", async () => {
  const failure = new Error("Actual SSH connection is disconnected");
  window.__MINICODE_RUNTIME__ = { desktop: { workspaceDirectoryEntries: vi.fn().mockRejectedValue(failure), pickDirectory: vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(null) } as never };
  await expect(remoteDirectoryEntries("/remote")).rejects.toBe(failure);
  await expect(pickDirectory()).rejects.toBe(failure);
  await expect(pickDirectory()).resolves.toBeNull();
});

describe("RemoteDirectoryPicker IME composition guard", () => {
  afterEach(() => {
    render(<LanguageProvider locale="zh-CN"><span /></LanguageProvider>);
    cleanup();
    document.documentElement.lang = "";
  });

  it.each([
    ["zh-CN", "linux", "/audit/remote", "/audit/remote/中文候选未完成草稿", "已选文件夹路径", "使用文件夹", { isComposing: true }],
    ["zh-CN", "linux", "/audit/remote", "/audit/remote/中文候选未完成草稿", "已选文件夹路径", "使用文件夹", { keyCode: 229, isComposing: false }],
    ["en-US", "linux", "/audit/remote", "/audit/remote/中文候选未完成草稿", "Selected folder path", "Use folder", { isComposing: true }],
    ["en-US", "linux", "/audit/remote", "/audit/remote/中文候选未完成草稿", "Selected folder path", "Use folder", { keyCode: 229, isComposing: false }],
    ["en-US", "win32", "C:\\audit", "C:\\audit\\中文草稿", "Selected folder path", "Use folder", { keyCode: 229, isComposing: false }],
  ] as const)("keeps picker open and draft intact across composing Escape and keyCode 229 arrows/Enter in %s (%s %j)", async (
    locale,
    platform,
    home,
    unicodeDraft,
    inputLabel,
    confirmLabel,
    flags,
  ) => {
    const trust = vi.fn().mockImplementation(async (path: string) => path);
    const dirName = unicodeDraft.split(/[\\/]/).at(-1)!;
    const list = vi.fn().mockImplementation(async (path: string | null) => ({
      directoryPath: path ?? home,
      parentPath: null,
      entries: [folder(unicodeDraft, dirName)],
    }));
    window.__MINICODE_RUNTIME__ = {
      remoteHost: { id: "ime-host", displayName: "Remote", home, platform, kind: "ssh", generation: "g1" },
      desktop: { workspaceDirectoryEntries: list, trustWorkspace: trust } as never,
    };

    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();

    let settled: string | null | undefined = undefined;
    let promise!: Promise<string | null>;
    render(<LanguageProvider locale={locale}><span /></LanguageProvider>);
    await act(async () => {
      promise = pickWorkspaceDirectory().then((res) => { settled = res; return res; });
    });

    const input = await screen.findByRole("combobox", { name: inputLabel }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: unicodeDraft } });
    await waitFor(() => expect(screen.queryByRole("option", { name: dirName })).toBeTruthy());
    input.focus();

    // Candidate Escape, ArrowDown, Enter must not close or move selection
    expect(fireEvent.keyDown(input, { key: "Escape", ...flags })).toBe(true);
    expect(settled).toBeUndefined();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(input.value).toBe(unicodeDraft);
    expect(document.activeElement).toBe(input);
    expect(trust).not.toHaveBeenCalled();

    expect(fireEvent.keyDown(input, { key: "ArrowDown", ...flags })).toBe(true);
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
    expect(fireEvent.keyDown(input, { key: "Enter", ...flags })).toBe(true);
    expect(settled).toBeUndefined();
    expect(trust).not.toHaveBeenCalled();

    // Plain Escape cancels and restores focus to trigger; explicit confirm trusts final path
    fireEvent.keyDown(input, { key: "Escape" });
    expect(await promise).toBeNull();
    expect(trust).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);

    trigger.focus();
    let confirmPromise!: Promise<string | null>;
    await act(async () => { confirmPromise = pickWorkspaceDirectory(); });
    const confirmInput = await screen.findByRole("combobox", { name: inputLabel }) as HTMLInputElement;
    fireEvent.change(confirmInput, { target: { value: unicodeDraft } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: confirmLabel })); });
    expect(await confirmPromise).toBe(unicodeDraft);
    expect(trust).toHaveBeenCalledExactlyOnceWith(unicodeDraft);
    trigger.remove();
  });

  it.each([
    ["zh-CN", "linux", "/audit", "/audit/中文", "已选文件夹路径", "使用文件夹"],
    ["en-US", "linux", "/audit", "/audit/中文", "Selected folder path", "Use folder"],
    ["zh-CN", "win32", "C:\\audit", "C:\\audit\\中文", "已选文件夹路径", "使用文件夹"],
    ["en-US", "win32", "C:\\audit", "C:\\audit\\中文", "Selected folder path", "Use folder"],
  ] as const)("does not navigate or accept active suggestions on keyCode 229 or isComposing arrows/Enter in %s (%s)", async (
    locale,
    platform,
    parentDir,
    draftPath,
    inputLabel,
    confirmLabel,
  ) => {
    const firstSuggestion = platform === "win32" ? `${parentDir}\\中文候选项目` : `${parentDir}/中文候选项目`;
    const secondSuggestion = platform === "win32" ? `${parentDir}\\中文次选项目` : `${parentDir}/中文次选项目`;
    const entries = [folder(firstSuggestion, "中文候选项目"), folder(secondSuggestion, "中文次选项目")];
    const list = vi.fn().mockImplementation(async (path: string | null) => ({
      directoryPath: path ?? parentDir,
      parentPath: null,
      entries: path === parentDir || !path ? entries : [],
    }));
    const onResult = vi.fn();

    render(
      <LanguageProvider locale={locale}>
        <RemoteDirectoryPicker platform={platform} initialDirectoryPath={parentDir} listDirectory={list} onResult={onResult} />
      </LanguageProvider>,
    );

    const input = await screen.findByRole("combobox", { name: inputLabel }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: draftPath } });
    const firstOption = await screen.findByRole("option", { name: "中文候选项目" });
    const secondOption = await screen.findByRole("option", { name: "中文次选项目" });
    input.focus();

    // Before any suggestion is active, composing arrows must not select one.
    for (const flags of [{ keyCode: 229, isComposing: false }, { isComposing: true }]) {
      expect(fireEvent.keyDown(input, { key: "ArrowDown", ...flags })).toBe(true);
      expect(input.getAttribute("aria-activedescendant")).toBeNull();
      expect(fireEvent.keyDown(input, { key: "ArrowUp", ...flags })).toBe(true);
      expect(input.getAttribute("aria-activedescendant")).toBeNull();
    }

    // Activate the first suggestion with a normal ArrowDown.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    const firstOptionId = firstOption.getAttribute("id");
    expect(firstOptionId).toBeTruthy();
    expect(input.getAttribute("aria-activedescendant")).toBe(firstOptionId);
    expect(input.value).toBe(draftPath);
    expect(firstOption.getAttribute("aria-selected")).toBe("false");

    // Once active suggestion exists, keyCode 229 / isComposing ArrowDown, ArrowUp, Enter must preserve everything.
    for (const flags of [{ keyCode: 229, isComposing: false }, { isComposing: true }]) {
      for (const key of ["ArrowDown", "ArrowUp", "Enter"] as const) {
        expect(fireEvent.keyDown(input, { key, ...flags })).toBe(true);
        expect(input.value).toBe(draftPath);
        expect(input.getAttribute("aria-activedescendant")).toBe(firstOptionId);
        expect(firstOption.getAttribute("aria-selected")).toBe("false");
        expect(secondOption.getAttribute("aria-selected")).toBe("false");
        expect(document.activeElement).toBe(input);
        expect(onResult).not.toHaveBeenCalled();
      }
    }

    // Plain navigation and Enter work after composition ends; explicit confirm submits selected path.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe(secondOption.getAttribute("id"));
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input.getAttribute("aria-activedescendant")).toBe(firstOptionId);

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(input.value).toBe(firstSuggestion));
    expect(firstOption.getAttribute("aria-selected")).toBe("true");
    expect(onResult).not.toHaveBeenCalled();

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: confirmLabel })); });
    expect(onResult).toHaveBeenCalledExactlyOnceWith(firstSuggestion);
  });
});
