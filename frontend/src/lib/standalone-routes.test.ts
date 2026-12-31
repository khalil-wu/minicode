import { describe, expect, it } from "vitest";
import { localOnboardingDestination, parseExtraSettingsRoute } from "./standalone-routes";

describe("parseExtraSettingsRoute Codex 26.1218 settings routes", () => {
  it("routes /settings/open-source-licenses to the licenses detail", () => {
    expect(parseExtraSettingsRoute("/settings/open-source-licenses")).toEqual({ kind: "open-source-licenses" });
    expect(parseExtraSettingsRoute("/", "#/settings/open-source-licenses")).toEqual({ kind: "open-source-licenses" });
  });

  it.each([
    ["/settings/general-settings", "general-settings", "general"],
    ["/settings/hooks-settings", "hooks-settings", "hooks"],
    ["/settings/git-settings", "git-settings", "workspaceGit"],
    ["/settings/keyboard-shortcuts", "keyboard-shortcuts", "shortcuts"],
    ["/settings/plugins-settings", "plugins-settings", "plugins"],
    ["/settings/mcp-settings", "mcp-settings", "connectors"],
    ["/settings/skills-settings", "skills-settings", "skills"],
    ["/settings/archived-chats", "archived-chats", "archived"],
    ["/settings/browser-use", "browser-use", "browser"],
  ])("maps %s to its Settings tab", (path, slug, tab) => {
    expect(parseExtraSettingsRoute(path)).toMatchObject({ kind: "settings-section", slug, tab });
  });

  it("keeps the dedicated computer-use messages route ahead of generic slugs", () => {
    expect(parseExtraSettingsRoute("/settings/computer-use/messages")).toEqual({ kind: "computer-use-messages" });
  });

  it("keeps subpaths and rejects unknown settings slugs and plugin extension pages", () => {
    expect(parseExtraSettingsRoute("/settings/browser-use/passwords")).toMatchObject({
      kind: "settings-section", slug: "browser-use", tab: "browser", subpath: "passwords",
    });
    expect(parseExtraSettingsRoute("/settings/not-a-real-section")).toBeNull();
    expect(parseExtraSettingsRoute("/settings/plugins/acme/tool")).toEqual({
      kind: "mcp-extension", server: "acme", toolName: "tool",
    });
  });
});

describe("local onboarding redirects", () => {
  const next = (value: string) => "?next=" + encodeURIComponent(value);
  it("retains a single handoff and drops extra display data", () => {
    const path = "/browser/handoff?thread_id=thread&tab_id=7";
    expect(localOnboardingDestination(next(path + "&url=other"), "")).toBe(path);
    expect(localOnboardingDestination("", "#/select-workspace" + next(path + "&connection_thread_id=peer")))
      .toBe(path + "&connection_thread_id=peer");
    expect(localOnboardingDestination(next(path) + "&next=" + encodeURIComponent(path), "")).toBe("/");
  });
  it.each(["https://example.invalid/", "/browser/handoff?thread_id=a&tab_id=0",
    "/browser/handoff?thread_id=a&thread_id=b&tab_id=1", "/browser/handoff?thread_id=a&tab_id=9007199254740992",
    "/browser/handoff?thread_id=a&tab_id=2#x", "/browser/handoff?thread_id=" + "界".repeat(43) + "&tab_id=1",
  ])("rejects an invalid next value %s", value => {
    expect(localOnboardingDestination(next(value), "")).toBe("/");
  });
});
