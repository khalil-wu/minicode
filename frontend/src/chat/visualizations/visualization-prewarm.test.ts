/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VisualizationDesktopService } from "./visualization-controller";
import type { VisualizationHostHandlers, VisualizationSandboxApi } from "./visualization-message-channel";
import { PreparedVisualizationSandbox, VisualizationSandboxPrewarm } from "./visualization-prewarm";

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("./visualization-message-channel", () => ({ connectVisualizationSandbox: connect }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const flush = async () => { for (let index = 0; index < 8; index++) await Promise.resolve(); };
const cleanup: (() => void)[] = [];
const container = () => {
  const element = document.createElement("div"); document.body.append(element);
  return element;
};
const identity = (request: Parameters<VisualizationDesktopService["prepare"]>[0]) => ({
  id: request.sandboxId, sandboxId: request.sandboxId, initId: request.initId,
  origin: `minicode-visualization://${request.sandboxId}`,
  src: `minicode-visualization://${request.sandboxId}/bootstrap?initId=${request.initId}`,
  partition: `visualization:${request.sandboxId}`,
});
function fixture() {
  const teardown = vi.fn(async () => undefined);
  const api = { requestMcpAppsResourceTeardown: teardown } as unknown as VisualizationSandboxApi;
  const desktop: VisualizationDesktopService = {
    prepare: vi.fn(async request => identity(request)), release: vi.fn(async () => undefined),
    consumeUserGesture: vi.fn(async () => false),
  };
  const diagnostic = vi.fn(); connect.mockResolvedValue(api);
  return { api, desktop, diagnostic, teardown };
}
function prepared(f: ReturnType<typeof fixture>) {
  const disposed = vi.fn();
  const guest = new PreparedVisualizationSandbox("zh-CN", f.desktop, f.diagnostic, disposed);
  cleanup.push(guest.dispose);
  return { guest, disposed };
}

beforeEach(() => { connect.mockReset(); });
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
  document.body.replaceChildren(); vi.useRealTimers();
});

describe("native prepared visualization ownership", () => {
  it("activates the same guest and forwards real handlers with the request signal", async () => {
    const f = fixture(), { guest, disposed } = prepared(f);
    const source = container(), target = container();
    await guest.prepare(source);
    const forwarding = connect.mock.calls[0][0].handlers as VisualizationHostHandlers;
    const consumer = new AbortController();
    expect(() => forwarding.callTool.call({ signal: consumer.signal }, "fixture")).toThrow("Visualization sandbox is not active");
    const measure = vi.fn(function (this: { signal: AbortSignal }, value: unknown) {
      return { value, signal: this.signal };
    });
    const activated = await guest.activate({ container: target, signal: consumer.signal,
      hostApiHandlers: () => ({ notifyIntrinsicHeight: measure }) });
    expect(activated.api).toBe(f.api);
    expect(target.firstElementChild).toBe(guest.element);
    expect(source.childElementCount).toBe(0);
    expect(forwarding.notifyIntrinsicHeight.call({ signal: consumer.signal }, 137.5)).toEqual({ value: 137.5, signal: consumer.signal });
    consumer.abort(); guest.dispose(); await flush();
    expect(guest.element.isConnected).toBe(false);
    expect(f.teardown).toHaveBeenCalledWith({ timeoutMs: 500 });
    expect(f.desktop.release).toHaveBeenCalledExactlyOnceWith(activated.identity.id);
    expect(disposed).toHaveBeenCalledTimes(1);
  });

  it("releases a registration arriving after its preparation owner was disposed", async () => {
    const f = fixture(), pending = deferred<Awaited<ReturnType<VisualizationDesktopService["prepare"]>>>();
    vi.mocked(f.desktop.prepare).mockReturnValue(pending.promise);
    const { guest } = prepared(f);
    const preparing = guest.prepare(container());
    const rejected = expect(preparing).rejects.toMatchObject({ name: "AbortError" });
    guest.dispose();
    const registered = identity(vi.mocked(f.desktop.prepare).mock.calls[0][0]);
    pending.resolve(registered); await rejected;
    expect(connect).not.toHaveBeenCalled();
    expect(f.desktop.release).toHaveBeenCalledExactlyOnceWith(registered.id);
    expect(guest.element.isConnected).toBe(false);
  });

  it("times out pending activation and disposes the actual guest and registration", async () => {
    vi.useFakeTimers();
    const f = fixture(), pending = deferred<VisualizationSandboxApi>();
    connect.mockReturnValue(pending.promise);
    const { guest } = prepared(f);
    void guest.prepare(container()); await flush();
    const activating = guest.activate({ container: container(), signal: new AbortController().signal, hostApiHandlers: () => ({}) });
    const rejected = expect(activating).rejects.toMatchObject({ name: "TimeoutError", message: "Prepared visualization sandbox timed out" });
    await vi.advanceTimersByTimeAsync(10_000); await rejected;
    expect(f.desktop.release).toHaveBeenCalledExactlyOnceWith(guest.sandboxId);
    expect(f.teardown).not.toHaveBeenCalled();
    pending.resolve(f.api); await flush();
    expect(guest.isReady).toBe(false);
  });

  it("claims an initializing guest without disposing it when the prewarm owner stops", async () => {
    vi.useFakeTimers();
    const f = fixture(), pending = deferred<VisualizationSandboxApi>();
    connect.mockReturnValueOnce(pending.promise);
    const prewarm = new VisualizationSandboxPrewarm(f.desktop, f.diagnostic);
    const stop = prewarm.start(container(), "zh-CN"); cleanup.push(stop);
    await vi.advanceTimersByTimeAsync(0);
    const guest = prewarm.claim("zh-CN")!; cleanup.push(guest.dispose);
    expect(guest.isReady).toBe(false);
    const consumer = new AbortController();
    const activating = guest.activate({ container: container(), signal: consumer.signal, hostApiHandlers: () => ({}) });
    stop(); pending.resolve(f.api);
    expect((await activating).api).toBe(f.api);
    expect(guest.element.isConnected).toBe(true);
    expect(f.desktop.release).not.toHaveBeenCalled();
    consumer.abort(); await flush();
    expect(f.desktop.release).toHaveBeenCalledExactlyOnceWith(guest.sandboxId);
  });

  it("retains native one-second preparation retry and reports both real failures", async () => {
    vi.useFakeTimers();
    const f = fixture(), error = Error("actual preparation failure");
    connect.mockRejectedValue(error);
    const prewarm = new VisualizationSandboxPrewarm(f.desktop, f.diagnostic);
    cleanup.push(prewarm.start(container(), "zh-CN"));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.desktop.prepare).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(f.desktop.prepare).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.desktop.prepare).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.desktop.prepare).toHaveBeenCalledTimes(2);
    expect(f.diagnostic.mock.calls).toEqual([
      ["visualization_sandbox.preparation_failed", error], ["visualization_sandbox.preparation_failed", error],
    ]);
  });

  it("aborts immediately and releases registration if a prewarmed guest is destroyed while moving during activate", async () => {
    const f = fixture();
    const { guest } = prepared(f);
    const source = container(), target = container();
    await guest.prepare(source);

    Object.defineProperty(target, "moveBefore", {
      configurable: true,
      value(this: HTMLElement, node: Node) {
        this.appendChild(node);
        node.dispatchEvent(new Event("destroyed"));
      },
    });

    await expect(guest.activate({
      container: target,
      signal: new AbortController().signal,
      hostApiHandlers: () => ({}),
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(f.desktop.release).toHaveBeenCalledExactlyOnceWith(guest.sandboxId);
    expect(guest.isReady).toBe(false);
  });
});
