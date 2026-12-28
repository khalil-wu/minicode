/* @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import path from "node:path";
import { StrictMode, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchWithTimeout: vi.fn(),
  sendClientCommandAwaitResult: vi.fn().mockResolvedValue({ type: "command.result", ok: true, data: {} }),
  pushToast: vi.fn(),
}));

vi.mock("../protocol/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../protocol/api")>();
  return {
    ...actual,
    fetchWithTimeout: mocks.fetchWithTimeout,
  };
});

vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommandAwaitResult: mocks.sendClientCommandAwaitResult,
  commandResultSucceeded: (result: { ok?: boolean }) => result?.ok !== false,
}));

vi.mock("./ToastContainer", () => ({
  pushToast: mocks.pushToast,
}));

import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import type { LLMSettingsPayload, ProviderId } from "./settings-shared";
import {
  collectReplacementProviderCandidates,
  DefaultProviderDeleteDialog,
  formatDefaultProviderDeleteError,
  openDefaultProviderDeleteDialog,
  resolveSavedActiveDefaultTarget,
  sanitizeDeleteError,
} from "./DefaultProviderDeleteDialog";
import { ProviderTab } from "./ProviderTab";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function StatefulProviderTab({
  initialPayload,
  initialProvider = "custom",
}: {
  initialPayload: LLMSettingsPayload;
  initialProvider?: ProviderId;
}) {
  const [payload, setPayload] = useState<LLMSettingsPayload | null>(initialPayload);
  const [selectedProvider, setSelectedProvider] = useState<ProviderId>(initialProvider);
  const payloadRef = { current: payload };
  return (
    <ProviderTab
      selectedProvider={selectedProvider}
      settingsPayload={payload}
      settingsPayloadRef={payloadRef}
      onProviderChange={setSelectedProvider}
      onSettingsPayloadChange={setPayload}
    />
  );
}

const twoProfilePayload: LLMSettingsPayload = {
  provider: "custom",
  active_provider_id: "custom-alpha",
  active_custom_provider_id: "custom-alpha",
  active_model: "alpha-1",
  custom: {
    profile_id: "custom-alpha",
    provider: "custom",
    display_name: "Gateway Alpha",
    base_url: "https://alpha.invalid/v1",
    api_key: "sk-alpha-super-secret-value-9999",
    has_api_key: true,
    model: "alpha-1",
    available_models: ["alpha-1"],
    wire_api: "chat",
  },
  provider_profiles: {
    "custom-alpha": {
      profile_id: "custom-alpha",
      provider: "custom",
      display_name: "Gateway Alpha",
      base_url: "https://alpha.invalid/v1",
      api_key: "sk-alpha-super-secret-value-9999",
      has_api_key: true,
      model: "alpha-1",
      available_models: ["alpha-1"],
      wire_api: "chat",
    },
    "custom-beta": {
      profile_id: "custom-beta",
      provider: "custom",
      display_name: "Gateway Beta",
      base_url: "https://beta.invalid/v1",
      api_key: "sk-beta-super-secret-value-8888",
      has_api_key: true,
      model: "beta-1",
      available_models: ["beta-1"],
      wire_api: "responses",
    },
  },
  provider_history: [
    {
      profile_id: "custom-alpha",
      provider: "custom",
      provider_id: "custom",
      display_name: "Gateway Alpha",
      base_url: "https://alpha.invalid/v1",
      api_key: "sk-alpha-super-secret-value-9999",
      model: "alpha-1",
      available_models: ["alpha-1"],
      wire_api: "chat",
    },
    {
      profile_id: "custom-beta",
      provider: "custom",
      provider_id: "custom",
      display_name: "Gateway Beta",
      base_url: "https://beta.invalid/v1",
      api_key: "sk-beta-super-secret-value-8888",
      model: "beta-1",
      available_models: ["beta-1"],
      wire_api: "responses",
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  useAppStore.setState({
    conversationId: "conv-existing",
    workingDirectory: "/workspace/demo",
    currentProvider: "official",
    currentProviderId: "official",
    currentModel: "official-model",
    providerOAuthFlowsByConversation: {},
  });
});

afterEach(() => {
  cleanup();
  document.querySelectorAll(".mc-service-dialog-backdrop").forEach((node) => {
    node.parentElement?.remove();
  });
  vi.unstubAllGlobals();
});

describe("DefaultProviderDeleteDialog standalone behavior (WX8l.k / xAQI.I)", () => {
  it("disables Delete until a replacement is selected, supports keyboard selection, prevents duplicate submits, recovers from failure under StrictMode, and never leaks secrets", async () => {
    const firstAttempt = deferred<void>();
    const onConfirm = vi.fn()
      .mockImplementationOnce(() => firstAttempt.promise)
      .mockResolvedValueOnce(undefined);
    const onClose = vi.fn();

    render(
      <StrictMode>
        <DefaultProviderDeleteDialog
          target={{ profileId: "custom-alpha", label: "Gateway Alpha" }}
          candidates={[
            { profileId: "custom-alpha", label: "Self Should Be Filtered" },
            { profileId: "custom-beta", label: "Gateway Beta", description: "自定义网关 · beta-1", provider: "custom" },
            { profileId: "openai-work", label: "OpenAI Work", description: "OpenAI · gpt-5", provider: "openai" },
          ]}
          onConfirm={onConfirm}
          onClose={onClose}
        />
      </StrictMode>,
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog.classList.contains("mc-default-provider-delete-panel")).toBe(true);
    expect(dialog.textContent).toContain("删除 Gateway Alpha？");
    expect(dialog.textContent).toContain("删除当前提供商前，请先选择替代提供商。保存的配置和凭据将被移除。");
    const deleteBtn = within(dialog).getByRole("button", { name: "删除" }) as HTMLButtonElement;
    const cancelBtn = within(dialog).getByRole("button", { name: "取消" }) as HTMLButtonElement;
    expect(cancelBtn.dataset.variant).toBe("secondary");
    expect(deleteBtn.dataset.variant).toBe("danger");
    const trigger = within(dialog).getByRole("button", { name: /切换到/ }) as HTMLButtonElement;

    // 1. Initial unselected state disables Delete; trigger shows placeholder + chevron without provider icon.
    expect(deleteBtn.disabled).toBe(true);
    expect(trigger.textContent).toContain("选择提供商");
    expect(trigger.querySelector(".mc-select-option-icon")).toBeNull();
    expect(trigger.querySelector("svg")).not.toBeNull();

    // 2. Open SelectMenu via keyboard (ArrowDown), check options, select via keyboard.
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const listbox = await screen.findByRole("listbox");
    const options = within(listbox).getAllByRole("option");
    expect(options.map((opt) => opt.textContent)).toEqual([
      expect.stringContaining("Gateway Beta"),
      expect.stringContaining("OpenAI Work"),
    ]);
    expect(within(listbox).queryByText("Self Should Be Filtered")).toBeNull();

    // Pressing Escape while SelectMenu is open closes only the menu, NOT the dialog.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBe(dialog);

    // Re-open with Enter and choose Gateway Beta; trigger displays icon + current item + chevron.
    fireEvent.keyDown(trigger, { key: "Enter" });
    const reopened = await screen.findByRole("listbox");
    fireEvent.click(within(reopened).getByRole("option", { name: /Gateway Beta/ }));
    expect(deleteBtn.disabled).toBe(false);
    expect(trigger.querySelector(".mc-select-option-icon")).not.toBeNull();
    expect(trigger.querySelector(".mc-select-trigger-label")?.textContent).toBe("Gateway Beta");
    expect(trigger.querySelectorAll("svg").length).toBeGreaterThanOrEqual(2);

    // 3. While in flight: Delete & Cancel disabled, Escape/backdrop ignored, duplicate clicks blocked.
    fireEvent.click(deleteBtn);
    fireEvent.click(deleteBtn);
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.click(dialog.parentElement!);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith("custom-beta");
    expect(deleteBtn.disabled).toBe(true);
    expect(cancelBtn.disabled).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    // 4. Failure under StrictMode resets busy, keeps dialog open with redacted error, and retains selection for retry.
    await act(async () => {
      firstAttempt.reject(new Error("Upstream rejected Bearer sk-live-secret1234567890 at https://user:topsecret@api.invalid"));
    });
    const alert = await within(dialog).findByRole("alert");
    const description = dialog.querySelector(".mc-default-provider-delete-description")!;
    const selectorCard = dialog.querySelector(".mc-default-provider-delete-card")!;
    // Order per 999019 WX8l.k: description -> inline alert -> selector card
    expect(description.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(alert.compareDocumentPosition(selectorCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(alert.textContent).not.toContain("sk-live-secret1234567890");
    expect(alert.textContent).not.toContain("topsecret");
    expect(alert.textContent).toContain("[redacted]");
    expect(onClose).not.toHaveBeenCalled();
    expect(trigger.textContent).toContain("Gateway Beta");
    expect(deleteBtn.disabled).toBe(false);
    expect(cancelBtn.disabled).toBe(false);

    // 5. Retry succeeds and closes dialog.
    fireEvent.click(deleteBtn);
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(2));
    expect(onConfirm).toHaveBeenLastCalledWith("custom-beta");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("closes on Cancel and Escape without calling onConfirm", () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    const { rerender } = render(
      <DefaultProviderDeleteDialog
        target={{ profileId: "custom-alpha", label: "Gateway Alpha" }}
        candidates={[{ profileId: "custom-beta", label: "Gateway Beta" }]}
        onConfirm={onConfirm}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();

    rerender(
      <DefaultProviderDeleteDialog
        target={{ profileId: "custom-alpha", label: "Gateway Alpha" }}
        candidates={[{ profileId: "custom-beta", label: "Gateway Beta" }]}
        onConfirm={onConfirm}
        onClose={onClose}
      />,
    );
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("blocks deleting when no replacement candidates exist and shows concise guidance without fabricating OpenAI", () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    render(
      <DefaultProviderDeleteDialog
        target={{ profileId: "custom-alpha", label: "Only Gateway" }}
        candidates={[]}
        onConfirm={onConfirm}
        onClose={onClose}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("删除 Only Gateway？");
    expect(dialog.textContent).toContain("请先添加并保存另一个 API 提供商。");
    expect(dialog.textContent).not.toContain("OpenAI");
    expect(within(dialog).queryByRole("button", { name: "删除" })).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("follows the application locale when mounted on a separate dialog root via AppLanguageBridge", async () => {
    const view = render(<LanguageProvider locale="en-US"><div /></LanguageProvider>);
    let dialogPromise!: Promise<boolean>;
    await act(async () => {
      dialogPromise = openDefaultProviderDeleteDialog({
        target: { profileId: "custom-alpha", label: "Gateway Alpha" },
        candidates: [{ profileId: "custom-beta", label: "Gateway Beta" }],
        onConfirm: vi.fn(),
      });
    });

    const dialog = await screen.findByTestId("default-provider-delete-dialog");
    expect(dialog.textContent).toContain("Delete Gateway Alpha?");
    expect(dialog.textContent).toContain("Choose a replacement for your current provider before deleting it. Saved configuration and credentials will be removed.");
    expect(within(dialog).getByRole("button", { name: /Switch to/ }).textContent).toContain("Choose provider");
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Delete" })).toBeTruthy();

    // Switching app language updates the mounted portal root live
    view.rerender(<LanguageProvider locale="zh-CN"><div /></LanguageProvider>);
    await waitFor(() => expect(dialog.textContent).toContain("删除 Gateway Alpha？"));
    expect(dialog.textContent).toContain("删除当前提供商前，请先选择替代提供商。保存的配置和凭据将被移除。");
    expect(within(dialog).getByRole("button", { name: /切换到/ }).textContent).toContain("选择提供商");

    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await expect(dialogPromise).resolves.toBe(false);
  });

  it("portals the SelectMenu popover above the modal backdrop, keeps long names truncated inside the form row, and aligns scoped CSS metrics to R9U2.l / krsY.t / dialogAction", async () => {
    const longName = "Very Long Enterprise API Gateway Provider Name For Narrow Viewport Truncation Check 2026";
    let dialogPromise!: Promise<boolean>;
    await act(async () => {
      dialogPromise = openDefaultProviderDeleteDialog({
        target: { profileId: "custom-alpha", label: "Gateway Alpha" },
        candidates: [{ profileId: "custom-long", label: longName, provider: "custom" }],
        onConfirm: vi.fn(),
      });
    });

    const dialog = await screen.findByTestId("default-provider-delete-dialog");
    const backdropHost = dialog.closest(".mc-service-dialog-backdrop")!.parentElement!;
    const trigger = within(dialog).getByRole("button", { name: /切换到/ });
    fireEvent.click(trigger);

    const popover = await screen.findByRole("listbox");
    expect(popover.classList.contains("mc-default-provider-delete-popover")).toBe(true);
    // SelectMenu portals directly to document.body after the dialog backdrop host so it is not clipped or obscured.
    expect(popover.parentElement).toBe(document.body);
    expect(backdropHost.contains(popover)).toBe(false);
    expect(backdropHost.compareDocumentPosition(popover) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(within(popover).getByRole("option", { name: longName }));
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    // Selecting an option inside the portaled popover does not dismiss the dialog.
    expect(screen.getByTestId("default-provider-delete-dialog")).toBe(dialog);
    expect(trigger.querySelector(".mc-select-option-icon")).not.toBeNull();
    expect(trigger.querySelector(".mc-select-trigger-label")?.textContent).toBe(longName);

    // Scoped CSS contract: 448px medium form width, 20px padding, 20/28 medium heading,
    // 20px card radius, mt 20px / gap 12px footer, min-h 36px / px 16px secondary & danger-soft buttons,
    // and context-menu z-index above dialog backdrop.
    const css = readFileSync(path.resolve(__dirname, "DefaultProviderDeleteDialog.css"), "utf8");
    expect(css).toContain("width: min(448px, calc(100vw - 32px));");
    expect(css).toContain("padding: 20px;");
    expect(css).toContain("font-size: var(--text-heading-md, 20px);");
    expect(css).toContain("line-height: 28px;");
    expect(css).toContain("font-weight: var(--fw-medium, 500);");
    expect(css).toContain("border-radius: 20px;");
    expect(css).toContain("overflow: visible;");
    expect(css).toContain("text-overflow: ellipsis;");
    expect(css).toContain("margin-top: 20px;");
    expect(css).toContain("gap: 12px;");
    expect(css).toContain("min-height: 36px;");
    expect(css).toContain("padding: 0 16px;");
    expect(css).toContain("z-index: var(--z-context-menu, 1250);");
    expect(css).toContain("var(--color-background-danger-soft-alpha)");

    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await expect(dialogPromise).resolves.toBe(false);
  });

  it("filters candidates strictly per backend e2ad4dca1 rules: persisted custom/openai/anthropic with non-draft model, valid endpoint, valid Anthropic transport, and no available_models fallback", () => {
    const payload: LLMSettingsPayload = {
      provider: "custom",
      active_provider_id: "custom-alpha",
      provider_profiles: {
        "custom-alpha": { provider: "custom", model: "a-1", base_url: "https://a.invalid/v1" },
        "custom-beta": { provider: "custom", model: "b-1", base_url: "https://b.invalid/v1", api_key: "sk-secret-1111" },
        "openai-work": { provider: "openai", model: "gpt-5" },
        "anthropic-team": { provider: "anthropic", model: "claude-sonnet-4-5", wire_api: "anthropic", base_url: "https://claude.invalid" },
        "bedrock-us": { provider: "custom", model: "us.anthropic.claude-sonnet-4-5-v1:0", aws: { region: "us-east-1" } },
        // Must all be excluded (would 409 on backend _history_replacement):
        "custom-avail-only": { provider: "custom", model: "", available_models: ["fallback-m"], base_url: "https://avail.invalid/v1" },
        "custom-draft-model": { provider: "custom", model: "__draft_model_1", base_url: "https://draft.invalid/v1" },
        "custom-key-only": { provider: "custom", model: "", base_url: "https://keyonly.invalid/v1", has_api_key: true, api_key: "sk-only" },
        "custom-no-url": { provider: "custom", model: "c-1", base_url: "" },
        "custom-cred-url": { provider: "custom", model: "d-1", base_url: "https://user:pass@bad.invalid/v1" },
        "openai-avail-only": { provider: "openai", model: "", available_models: ["gpt-5"], has_api_key: true },
        "anthropic-bad-wire": { provider: "anthropic", model: "claude-sonnet-4-5", wire_api: "chat" },
      },
    };
    const result = collectReplacementProviderCandidates("custom-alpha", [
      { profileId: "custom-alpha", provider: "custom", title: "Alpha", model: "a-1", section: payload.provider_profiles!["custom-alpha"] },
      { profileId: "custom-beta", provider: "custom", title: "Beta", subtitle: "自定义网关", model: "b-1", section: payload.provider_profiles!["custom-beta"] },
      { profileId: "openai-work", provider: "openai", title: "OpenAI Work", subtitle: "OpenAI", model: "gpt-5", section: payload.provider_profiles!["openai-work"] },
      { profileId: "anthropic-team", provider: "anthropic", title: "Anthropic Team", subtitle: "Anthropic", model: "claude-sonnet-4-5", section: payload.provider_profiles!["anthropic-team"] },
      { profileId: "bedrock-us", provider: "custom", title: "Bedrock US", subtitle: "Amazon Bedrock", model: "us.anthropic.claude-sonnet-4-5-v1:0", section: payload.provider_profiles!["bedrock-us"] },
      { profileId: "custom-avail-only", provider: "custom", title: "Avail Only", section: payload.provider_profiles!["custom-avail-only"] },
      { profileId: "custom-draft-model", provider: "custom", title: "Draft Model", section: payload.provider_profiles!["custom-draft-model"] },
      { profileId: "custom-key-only", provider: "custom", title: "Key Only", section: payload.provider_profiles!["custom-key-only"] },
      { profileId: "custom-no-url", provider: "custom", title: "No URL", model: "c-1", section: payload.provider_profiles!["custom-no-url"] },
      { profileId: "custom-cred-url", provider: "custom", title: "Cred URL", model: "d-1", section: payload.provider_profiles!["custom-cred-url"] },
      { profileId: "openai-avail-only", provider: "openai", title: "OpenAI Empty", section: payload.provider_profiles!["openai-avail-only"] },
      { profileId: "anthropic-bad-wire", provider: "anthropic", title: "Anthropic Bad Wire", section: payload.provider_profiles!["anthropic-bad-wire"] },
      { profileId: "stale-dead", provider: "custom", title: "Ghost", model: "g-1", section: { model: "g-1", base_url: "https://ghost.invalid/v1" } },
      { provider: "openai", title: "Legacy No ID", model: "gpt-4o", section: { model: "gpt-4o" } },
    ], payload);

    expect(result).toEqual([
      {
        profileId: "custom-beta",
        label: "Beta",
        description: "自定义网关 · b-1",
        provider: "custom",
        websiteUrl: "https://b.invalid",
      },
      {
        profileId: "openai-work",
        label: "OpenAI Work",
        description: "OpenAI · gpt-5",
        provider: "openai",
        websiteUrl: undefined,
      },
      {
        profileId: "anthropic-team",
        label: "Anthropic Team",
        description: "Anthropic · claude-sonnet-4-5",
        provider: "anthropic",
        websiteUrl: "https://claude.invalid",
      },
      {
        profileId: "bedrock-us",
        label: "Bedrock US",
        description: "Amazon Bedrock · us.anthropic.claude-sonnet-4-5-v1:0",
        provider: "custom",
        websiteUrl: undefined,
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("pass");
    expect(JSON.stringify(result)).not.toContain("sk-secret-1111");

    // Never accept history/synthetic cards when provider_profiles is absent or omits them
    expect(collectReplacementProviderCandidates("custom-alpha", [
      { profileId: "custom-beta", provider: "custom", title: "Synthetic Beta", model: "b-1", section: { provider: "custom", model: "b-1", base_url: "https://b.invalid/v1" } },
    ], { provider: "custom", active_provider_id: "custom-alpha" })).toEqual([]);
    expect(resolveSavedActiveDefaultTarget({
      entry: { profile_id: "custom-alpha", provider: "custom", model: "a-1", base_url: "https://a.invalid/v1" },
      settingsPayload: { provider: "custom", active_provider_id: "custom-alpha" },
    })).toBeNull();
  });

  it("filters strictly by replacement_profile_ids when present, does not fall back on empty array, and disambiguates duplicate names by profileId without leaking URLs or headers", () => {
    const baseProfiles = {
      "custom-alpha": { provider: "custom", display_name: "Alpha", model: "a-1", base_url: "https://alpha.invalid/v1/secret-path?x=1" },
      "gw-east": {
        provider: "custom",
        display_name: "Gateway",
        model: "m-east",
        base_url: "https://east.invalid/v1/private-route?token=fake-tok",
        headers: { "X-Fake-Header": "fake-header-val" },
      },
      "gw-west": {
        provider: "custom",
        display_name: "gateway",
        model: "m-west",
        base_url: "https://west.invalid/v1/other-route",
        headers: { Authorization: "Bearer sk-fake-hdr" },
      },
      "openai-work": { provider: "openai", display_name: "OpenAI Work", model: "gpt-5" },
    };
    const cards = [
      { profileId: "custom-alpha", provider: "custom", title: "Alpha", model: "a-1", section: baseProfiles["custom-alpha"] },
      { profileId: "gw-east", provider: "custom", title: "Gateway", subtitle: "自定义网关", model: "m-east", section: baseProfiles["gw-east"] },
      { profileId: "gw-west", provider: "custom", title: "gateway", subtitle: "自定义网关", model: "m-west", section: baseProfiles["gw-west"] },
      { profileId: "openai-work", provider: "openai", title: "OpenAI Work", subtitle: "OpenAI", model: "gpt-5", section: baseProfiles["openai-work"] },
    ];

    // Authoritative array: only listed IDs survive (case/whitespace normalized); unknown IDs ignored.
    const filtered = collectReplacementProviderCandidates("custom-alpha", cards, {
      provider: "custom",
      active_provider_id: "custom-alpha",
      provider_profiles: baseProfiles,
      replacement_profile_ids: [" GW-EAST ", "gw-west", "custom-alpha", "non-existent"],
    });
    expect(filtered).toEqual([
      {
        profileId: "gw-east",
        label: "Gateway (gw-east)",
        description: "自定义网关 · m-east",
        provider: "custom",
        websiteUrl: "https://east.invalid",
      },
      {
        profileId: "gw-west",
        label: "gateway (gw-west)",
        description: "自定义网关 · m-west",
        provider: "custom",
        websiteUrl: "https://west.invalid",
      },
    ]);
    const serialized = JSON.stringify(filtered);
    expect(serialized).not.toContain("private-route");
    expect(serialized).not.toContain("fake-tok");
    expect(serialized).not.toContain("X-Fake-Header");
    expect(serialized).not.toContain("fake-header-val");
    expect(serialized).not.toContain("sk-fake-hdr");

    // Empty authoritative array must return [] and NOT fall back to legacy filtering.
    expect(collectReplacementProviderCandidates("custom-alpha", cards, {
      provider: "custom",
      active_provider_id: "custom-alpha",
      provider_profiles: baseProfiles,
      replacement_profile_ids: [],
    })).toEqual([]);

    // Legacy server omitting replacement_profile_ids preserves existing filtering while still disambiguating duplicate names.
    const legacy = collectReplacementProviderCandidates("custom-alpha", cards, {
      provider: "custom",
      active_provider_id: "custom-alpha",
      provider_profiles: baseProfiles,
    });
    expect(legacy.map((item) => ({ profileId: item.profileId, label: item.label }))).toEqual([
      { profileId: "gw-east", label: "Gateway (gw-east)" },
      { profileId: "gw-west", label: "gateway (gw-west)" },
      { profileId: "openai-work", label: "OpenAI Work" },
    ]);
  });

  it("redacts API keys, bearer tokens, and URL credentials in error strings", () => {
    const cleaned = sanitizeDeleteError("Error: api_key=sk-proj-abcdef1234567890 Bearer tok_xyz1234 https://alice:secret@gw.invalid/v1");
    expect(cleaned).not.toContain("sk-proj-abcdef1234567890");
    expect(cleaned).not.toContain("tok_xyz1234");
    expect(cleaned).not.toContain("secret");
  });

  it("maps known backend _history_replacement errors to short actionable Chinese in zh-CN while keeping other locales and unknown errors redacted", () => {
    const knownCases: Array<[string, string]> = [
      [
        "Choose another saved provider profile as the replacement.",
        "所选替代提供商已失效，请重新选择或刷新设置后重试。",
      ],
      [
        "Deleting the default provider requires its saved profile ID.",
        "当前默认提供商状态已变更，请刷新设置后重试。",
      ],
      [
        "The saved provider profile is not available for this switch.",
        "所选提供商暂不可切换，请重新选择或刷新设置后重试。",
      ],
      [
        "The default provider changed. Refresh settings before deleting it.",
        "当前默认提供商已变更，请刷新设置后再删除。",
      ],
      [
        "The selected provider changed. Refresh settings before deleting it.",
        "当前提供商配置已变更，请刷新设置后再删除。",
      ],
      [
        "Choose a replacement provider with a configured model.",
        "所选替代提供商缺少有效模型，请重新选择或刷新设置后重试。",
      ],
      [
        "Invalid Anthropic replacement transport.",
        "所选 Anthropic 替代提供商协议无效，请重新选择或刷新设置后重试。",
      ],
      [
        "Invalid saved provider configuration.",
        "已保存的提供商配置无效，请重新选择或刷新设置后重试。",
      ],
      [
        "Saved provider configuration was not found.",
        "未找到该提供商配置，请刷新设置后重试。",
      ],
      [
        "Base URL is required.",
        "所选替代提供商接口地址无效，请重新选择或刷新设置后重试。",
      ],
    ];

    for (const [raw, expectedZh] of knownCases) {
      expect(formatDefaultProviderDeleteError(new Error(raw), "zh-CN")).toBe(expectedZh);
      expect(formatDefaultProviderDeleteError(new Error(raw), "en-US")).toBe(raw);
      expect(formatDefaultProviderDeleteError(new Error(raw), "fr-FR")).toBe(raw);
    }

    // Unknown error keeps sanitized text and never leaks secrets in zh-CN or en-US
    const unknownZh = formatDefaultProviderDeleteError(
      new Error("Gateway 502 with Bearer sk-live-secret9876543210"),
      "zh-CN",
    );
    expect(unknownZh).toContain("Gateway 502");
    expect(unknownZh).toContain("[redacted]");
    expect(unknownZh).not.toContain("sk-live-secret9876543210");
  });
});

describe("ProviderTab default provider deletion integration", () => {
  it("requires selecting a replacement before atomically deleting the active default profile via one DELETE with replacement_profile_id, updates default badge strictly from backend receipt, and never mutates the active conversation", async () => {
    const afterDeletePayload: LLMSettingsPayload = {
      provider: "custom",
      active_provider_id: "custom-beta",
      active_custom_provider_id: "custom-beta",
      active_model: "beta-1",
      custom: twoProfilePayload.provider_profiles!["custom-beta"],
      provider_profiles: {
        "custom-beta": twoProfilePayload.provider_profiles!["custom-beta"],
      },
      provider_history: [twoProfilePayload.provider_history![1]],
    };
    mocks.fetchWithTimeout.mockResolvedValueOnce(
      new Response(JSON.stringify(afterDeletePayload), { status: 200, headers: { "content-type": "application/json" } }),
    );

    render(<StatefulProviderTab initialPayload={twoProfilePayload} />);

    // Open delete confirmation for active default profile Gateway Alpha
    fireEvent.click(screen.getByRole("button", { name: "Gateway Alpha 的操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除网关" }));
    const dialog = await screen.findByTestId("default-provider-delete-dialog");

    // Secrets never leak into dialog DOM
    expect(dialog.textContent).not.toContain("sk-alpha-super-secret-value-9999");
    expect(dialog.textContent).not.toContain("sk-beta-super-secret-value-8888");

    // Delete initially disabled; cancel sends zero requests
    const deleteBtn = within(dialog).getByRole("button", { name: "删除" }) as HTMLButtonElement;
    expect(deleteBtn.disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByTestId("default-provider-delete-dialog")).toBeNull());
    expect(mocks.fetchWithTimeout).not.toHaveBeenCalled();

    // Reopen, choose Gateway Beta, and confirm atomic DELETE
    fireEvent.click(screen.getByRole("button", { name: "Gateway Alpha 的操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除网关" }));
    const reopened = await screen.findByTestId("default-provider-delete-dialog");
    fireEvent.click(within(reopened).getByRole("button", { name: /切换到/ }));
    const listbox = await screen.findByRole("listbox");
    expect(within(listbox).getAllByRole("option")).toHaveLength(1);
    fireEvent.click(within(listbox).getByRole("option", { name: /Gateway Beta/ }));

    fireEvent.click(within(reopened).getByRole("button", { name: "删除" }));

    // Exactly ONE DELETE request with replacement_profile_id (NO prior PUT /api/llm/settings!)
    await waitFor(() => expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(1));
    const [url, init] = mocks.fetchWithTimeout.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/api/llm/provider-history");
    expect(init.method).toBe("DELETE");
    expect(JSON.parse(String(init.body))).toMatchObject({
      confirm_sensitive_change: true,
      profile_id: "custom-alpha",
      replacement_profile_id: "custom-beta",
      clear_api_key: true,
    });

    // Default badge follows backend receipt; active conversation is NOT mutated!
    await waitFor(() => expect(screen.queryByTestId("default-provider-delete-dialog")).toBeNull());
    const betaRow = screen.getByRole("button", { name: "Gateway Beta 的操作" }).closest(".provider-card") as HTMLElement;
    expect(betaRow.dataset.active).toBe("true");
    expect(within(betaRow).getByRole("status").textContent).toBe("未测试");
    expect(screen.queryByRole("button", { name: "Gateway Alpha 的操作" })).toBeNull();
    expect(mocks.sendClientCommandAwaitResult).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "llm.config.set" }),
      expect.anything(),
      expect.anything(),
    );
    expect(useAppStore.getState()).toMatchObject({
      conversationId: "conv-existing",
      currentProvider: "official",
      currentModel: "official-model",
    });
  });

  it("blocks deleting when only invalid/unconfigured profiles remain (available_models-only, draft model, invalid anthropic wire, legacy entry) and sends zero requests", async () => {
    const blockedPayload: LLMSettingsPayload = {
      provider: "custom",
      active_provider_id: "custom-alpha",
      active_custom_provider_id: "custom-alpha",
      active_model: "alpha-1",
      custom: twoProfilePayload.provider_profiles!["custom-alpha"],
      provider_profiles: {
        "custom-alpha": twoProfilePayload.provider_profiles!["custom-alpha"],
        "custom-avail-only": {
          profile_id: "custom-avail-only",
          provider: "custom",
          display_name: "Avail Only",
          base_url: "https://avail.invalid/v1",
          model: "",
          available_models: ["m-1"],
        },
        "custom-draft": {
          profile_id: "custom-draft",
          provider: "custom",
          display_name: "Draft Gateway",
          base_url: "https://draft.invalid/v1",
          model: "__draft_model_1",
        },
        "anthropic-bad-wire": {
          profile_id: "anthropic-bad-wire",
          provider: "anthropic",
          display_name: "Bad Anthropic",
          model: "claude-sonnet-4-5",
          wire_api: "chat",
        },
      },
      provider_history: [
        twoProfilePayload.provider_history![0],
        {
          provider: "openai",
          provider_id: "openai",
          display_name: "Legacy Entry",
          base_url: "https://legacy.invalid/v1",
          model: "gpt-4o",
        },
      ],
    };

    render(<StatefulProviderTab initialPayload={blockedPayload} />);
    fireEvent.click(screen.getByRole("button", { name: "Gateway Alpha 的操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除网关" }));
    const dialog = await screen.findByTestId("default-provider-delete-dialog");
    expect(dialog.textContent).toContain("请先添加并保存另一个 API 提供商。");
    expect(dialog.textContent).not.toContain("Avail Only");
    expect(dialog.textContent).not.toContain("Draft Gateway");
    expect(dialog.textContent).not.toContain("Bad Anthropic");
    expect(dialog.textContent).not.toContain("Legacy Entry");
    expect(within(dialog).queryByRole("button", { name: "删除" })).toBeNull();

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("default-provider-delete-dialog")).toBeNull());
    expect(mocks.fetchWithTimeout).not.toHaveBeenCalled();
  });

  it("retains the dialog and selection on DELETE failure for retry, supports switching to a standalone openai card, and trusts the backend receipt for the active default badge", async () => {
    const crossProviderPayload: LLMSettingsPayload = {
      provider: "custom",
      active_provider_id: "custom-alpha",
      active_custom_provider_id: "custom-alpha",
      active_model: "alpha-1",
      custom: twoProfilePayload.provider_profiles!["custom-alpha"],
      provider_profiles: {
        "custom-alpha": twoProfilePayload.provider_profiles!["custom-alpha"],
        "openai-work": {
          profile_id: "openai-work",
          provider: "openai",
          display_name: "OpenAI Work",
          model: "gpt-5",
          available_models: ["gpt-5"],
          wire_api: "responses",
          has_api_key: true,
        },
        "anthropic-team": {
          profile_id: "anthropic-team",
          provider: "anthropic",
          display_name: "Anthropic Team",
          model: "claude-sonnet-4-5",
          available_models: ["claude-sonnet-4-5"],
          wire_api: "anthropic",
          has_api_key: true,
        },
      },
      provider_history: [twoProfilePayload.provider_history![0]],
    };
    const backendReceipt: LLMSettingsPayload = {
      provider: "openai",
      active_provider_id: "openai-work",
      active_model: "gpt-5",
      openai: crossProviderPayload.provider_profiles!["openai-work"],
      provider_profiles: {
        "openai-work": crossProviderPayload.provider_profiles!["openai-work"],
        "anthropic-team": crossProviderPayload.provider_profiles!["anthropic-team"],
      },
      provider_history: [],
    };
    mocks.fetchWithTimeout
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: "Atomic switch failed with Bearer sk-leak-9876543210" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(backendReceipt), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    render(<StatefulProviderTab initialPayload={crossProviderPayload} />);
    fireEvent.click(screen.getByRole("button", { name: "Gateway Alpha 的操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除网关" }));
    const dialog = await screen.findByTestId("default-provider-delete-dialog");

    fireEvent.click(within(dialog).getByRole("button", { name: /切换到/ }));
    const listbox = await screen.findByRole("listbox");
    expect(within(listbox).getAllByRole("option")).toHaveLength(2);
    fireEvent.click(within(listbox).getByRole("option", { name: /OpenAI Work/ }));

    // 1st attempt fails: dialog stays open with redacted alert & selection retained
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).not.toContain("sk-leak-9876543210");
    expect(alert.textContent).toContain("[redacted]");
    expect(within(dialog).getByRole("button", { name: /切换到/ }).textContent).toContain("OpenAI Work");
    // Original default card is still intact before retry succeeds
    const alphaRow = screen.getByRole("button", { name: "Gateway Alpha 的操作" }).closest(".provider-card") as HTMLElement;
    expect(alphaRow.dataset.active).toBe("true");
    expect(within(alphaRow).getByRole("status").textContent).toBe("未测试");

    // 2nd attempt retries cleanly and applies backend receipt
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(2));
    const [, retryInit] = mocks.fetchWithTimeout.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(String(retryInit.body))).toMatchObject({
      profile_id: "custom-alpha",
      replacement_profile_id: "openai-work",
    });

    await waitFor(() => expect(screen.queryByTestId("default-provider-delete-dialog")).toBeNull());
    const openaiWorkRow = screen.getByRole("button", { name: "OpenAI Work 的操作" }).closest(".provider-card") as HTMLElement;
    expect(openaiWorkRow.dataset.active).toBe("true");
    expect(within(openaiWorkRow).getByRole("status").textContent).toBe("未测试");
    expect(screen.queryByRole("button", { name: "Gateway Alpha 的操作" })).toBeNull();
    expect(mocks.sendClientCommandAwaitResult).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "llm.config.set" }),
      expect.anything(),
      expect.anything(),
    );
  });

  it("shows concise actionable Chinese on stale 409 replacement errors in zh-CN, retains selection for retry, and preserves English in en-US", async () => {
    const crossProviderPayload: LLMSettingsPayload = {
      provider: "custom",
      active_provider_id: "custom-alpha",
      active_custom_provider_id: "custom-alpha",
      active_model: "alpha-1",
      custom: twoProfilePayload.provider_profiles!["custom-alpha"],
      provider_profiles: {
        "custom-alpha": twoProfilePayload.provider_profiles!["custom-alpha"],
        "custom-beta": twoProfilePayload.provider_profiles!["custom-beta"],
        "openai-work": {
          profile_id: "openai-work",
          provider: "openai",
          display_name: "OpenAI Work",
          model: "gpt-5",
          available_models: ["gpt-5"],
          wire_api: "responses",
          has_api_key: true,
        },
      },
      provider_history: [twoProfilePayload.provider_history![0], twoProfilePayload.provider_history![1]],
    };
    const backendReceipt: LLMSettingsPayload = {
      provider: "openai",
      active_provider_id: "openai-work",
      active_model: "gpt-5",
      openai: crossProviderPayload.provider_profiles!["openai-work"],
      provider_profiles: {
        "openai-work": crossProviderPayload.provider_profiles!["openai-work"],
      },
      provider_history: [],
    };
    mocks.fetchWithTimeout
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: "Choose another saved provider profile as the replacement." }), {
          status: 409,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(backendReceipt), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    render(<StatefulProviderTab initialPayload={crossProviderPayload} />);
    fireEvent.click(screen.getByRole("button", { name: "Gateway Alpha 的操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除网关" }));
    const dialog = await screen.findByTestId("default-provider-delete-dialog");

    fireEvent.click(within(dialog).getByRole("button", { name: /切换到/ }));
    const listbox = await screen.findByRole("listbox");
    fireEvent.click(within(listbox).getByRole("option", { name: /Gateway Beta/ }));

    // Stale 409 renders actionable Chinese (never raw English) and keeps selection for retry/re-selection
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toBe("所选替代提供商已失效，请重新选择或刷新设置后重试。");
    expect(alert.textContent).not.toContain("Choose another saved provider profile");
    expect(within(dialog).getByRole("button", { name: /切换到/ }).textContent).toContain("Gateway Beta");

    // User switches selection to OpenAI Work (clears error) and retries cleanly
    fireEvent.click(within(dialog).getByRole("button", { name: /切换到/ }));
    const reopened = await screen.findByRole("listbox");
    fireEvent.click(within(reopened).getByRole("option", { name: /OpenAI Work/ }));
    expect(within(dialog).queryByRole("alert")).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(screen.queryByTestId("default-provider-delete-dialog")).toBeNull());
    const nextActiveRow = screen.getByRole("button", { name: "OpenAI Work 的操作" }).closest(".provider-card") as HTMLElement;
    expect(nextActiveRow.dataset.active).toBe("true");
    expect(within(nextActiveRow).getByRole("status").textContent).toBe("未测试");

    // In en-US, the same 409 preserves the English backend detail and switches live if locale changes to zh-CN
    const view = render(
      <LanguageProvider locale="en-US">
        <DefaultProviderDeleteDialog
          target={{ profileId: "custom-alpha", label: "Gateway Alpha" }}
          candidates={[{ profileId: "custom-beta", label: "Gateway Beta" }]}
          onConfirm={() => Promise.reject(new Error("Choose another saved provider profile as the replacement."))}
          onClose={vi.fn()}
        />
      </LanguageProvider>,
    );
    const enDialog = screen.getByTestId("default-provider-delete-dialog");
    fireEvent.click(within(enDialog).getByRole("button", { name: /Switch to/ }));
    fireEvent.click(within(await screen.findByRole("listbox")).getByRole("option", { name: /Gateway Beta/ }));
    fireEvent.click(within(enDialog).getByRole("button", { name: "Delete" }));
    expect((await within(enDialog).findByRole("alert")).textContent).toBe(
      "Choose another saved provider profile as the replacement.",
    );

    view.rerender(
      <LanguageProvider locale="zh-CN">
        <DefaultProviderDeleteDialog
          target={{ profileId: "custom-alpha", label: "Gateway Alpha" }}
          candidates={[{ profileId: "custom-beta", label: "Gateway Beta" }]}
          onConfirm={() => Promise.reject(new Error("Choose another saved provider profile as the replacement."))}
          onClose={vi.fn()}
        />
      </LanguageProvider>,
    );
    expect(within(enDialog).getByRole("alert").textContent).toBe(
      "所选替代提供商已失效，请重新选择或刷新设置后重试。",
    );
  });

  it("keeps the original non-default delete confirmation unchanged without replacement_profile_id", async () => {
    const afterNonDefaultDelete: LLMSettingsPayload = {
      ...twoProfilePayload,
      provider_profiles: {
        "custom-alpha": twoProfilePayload.provider_profiles!["custom-alpha"],
      },
      provider_history: [twoProfilePayload.provider_history![0]],
    };
    mocks.fetchWithTimeout.mockResolvedValueOnce(
      new Response(JSON.stringify(afterNonDefaultDelete), { status: 200, headers: { "content-type": "application/json" } }),
    );

    render(<StatefulProviderTab initialPayload={twoProfilePayload} />);
    fireEvent.click(screen.getByRole("button", { name: "Gateway Beta 的操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除网关" }));
    const dialog = await screen.findByRole("dialog");
    expect(screen.queryByTestId("default-provider-delete-dialog")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));

    await waitFor(() => expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(1));
    const [, init] = mocks.fetchWithTimeout.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    expect(body.profile_id).toBe("custom-beta");
    expect("replacement_profile_id" in body).toBe(false);
  });

  it("keeps legacy history-only entries without provider_profiles on the legacy delete path without replacement_profile_id", async () => {
    const legacyPayload: LLMSettingsPayload = {
      provider: "custom",
      active_model: "legacy-m",
      custom: {
        provider: "custom",
        display_name: "Legacy Gateway",
        base_url: "https://legacy-gw.invalid/v1",
        model: "legacy-m",
        available_models: ["legacy-m"],
        wire_api: "chat",
      },
      provider_history: [
        {
          provider: "custom",
          provider_id: "custom",
          display_name: "Legacy Gateway",
          base_url: "https://legacy-gw.invalid/v1",
          model: "legacy-m",
          available_models: ["legacy-m"],
          wire_api: "chat",
        },
      ],
    };
    mocks.fetchWithTimeout.mockResolvedValueOnce(
      new Response(JSON.stringify({ provider: "custom", provider_history: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    render(<StatefulProviderTab initialPayload={legacyPayload} />);
    fireEvent.click(screen.getByRole("button", { name: "Legacy Gateway 的操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除网关" }));
    const dialog = await screen.findByRole("dialog");
    expect(screen.queryByTestId("default-provider-delete-dialog")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));

    await waitFor(() => expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(1));
    const [, init] = mocks.fetchWithTimeout.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    expect("profile_id" in body).toBe(false);
    expect("replacement_profile_id" in body).toBe(false);
  });
});
