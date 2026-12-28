import type { VisualizationDesktopService } from "./visualization-controller";
import { visualizationScopeHash } from "./visualization-identity";
import { connectVisualizationSandbox, type VisualizationHostHandlers, type VisualizationSandboxApi,
  type VisualizationSandboxIdentity } from "./visualization-message-channel";

type RegisteredIdentity = VisualizationSandboxIdentity & { id: string };
type Diagnostic = (operation: string, error: unknown) => void;

/** aICB.v: the prepared guest owns the same element and ports after activation. */
export class PreparedVisualizationSandbox {
  readonly element = document.createElement("webview") as HTMLElement & { destroy?: () => void };
  readonly sandboxId = `visualization-${visualizationScopeHash(crypto.randomUUID())}`;
  readonly lifetime = new AbortController();
  private identity: RegisteredIdentity | null = null;
  private api: VisualizationSandboxApi | null = null;
  private initialization: Promise<VisualizationSandboxApi> | null = null;
  private handlers: VisualizationHostHandlers | null = null;
  private container: HTMLElement | null = null;
  private consumerSignal: AbortSignal | null = null;
  private activated = false;
  private disposed = false;

  constructor(readonly locale: string, private desktop: VisualizationDesktopService,
    private diagnostic: Diagnostic, private onDispose: (guest: PreparedVisualizationSandbox) => void) {
    this.element.addEventListener("render-process-gone", this.handleGuestExit);
    this.element.addEventListener("destroyed", this.handleGuestExit);
  }

  get isReady() { return this.api !== null && !this.lifetime.signal.aborted; }

  prepare(container: HTMLElement): Promise<VisualizationSandboxApi> {
    this.container = container;
    return this.initialization = this.initialize();
  }

  private async initialize(): Promise<VisualizationSandboxApi> {
    const identity = await this.desktop.prepare({ sandboxId: this.sandboxId, initId: crypto.randomUUID(),
      scopeId: this.sandboxId, locale: this.locale });
    if (this.lifetime.signal.aborted) {
      await this.release(identity.id);
      this.lifetime.signal.throwIfAborted();
    }
    this.identity = identity;
    this.element.setAttribute("partition", identity.partition);
    const active = (name: string, receiver: { signal: AbortSignal }, args: unknown[]) => {
      if (this.handlers === null) throw Error("Visualization sandbox is not active");
      return this.handlers[name].apply(receiver, args);
    };
    const passive = (name: string, receiver: { signal: AbortSignal }, args: unknown[]) =>
      this.handlers?.[name]?.apply(receiver, args);
    const guest = this;
    const forwarding: VisualizationHostHandlers = {};
    for (const name of ["callMcp", "callTool", "openExternal", "requestDisplayMode", "sendFollowUpMessage"]) {
      forwarding[name] = function (...args) { return active(name, this, args); };
    }
    for (const name of ["notifyAppBlockMessage", "notifyBackgroundColor", "notifyIntrinsicHeight", "notifyIntrinsicWidth",
      "notifyNavigation", "notifySecurityPolicyViolation", "sendInstrument", "updateWidgetState"]) {
      forwarding[name] = function (...args) { return passive(name, this, args); };
    }
    forwarding.notifyEnvironmentError = function (...args) {
      if (guest.handlers === null) { guest.dispose(); return; }
      return passive("notifyEnvironmentError", this, args);
    };
    const connecting = connectVisualizationSandbox({ element: this.element, identity, handlers: forwarding,
      signal: this.lifetime.signal });
    this.container!.appendChild(this.element);
    const api = await connecting;
    this.lifetime.signal.throwIfAborted();
    this.api = api;
    return api;
  }

  async activate({ container, hostApiHandlers, signal }: {
    container: HTMLElement;
    hostApiHandlers: (identity: RegisteredIdentity) => VisualizationHostHandlers;
    signal: AbortSignal;
  }): Promise<{ api: VisualizationSandboxApi; identity: RegisteredIdentity }> {
    if (this.consumerSignal !== null || this.lifetime.signal.aborted || this.initialization === null) {
      throw Error("Prepared visualization sandbox is unavailable");
    }
    if (signal.aborted) { this.dispose(); signal.throwIfAborted(); }
    this.consumerSignal = signal;
    signal.addEventListener("abort", this.dispose, { once: true });
    this.container = container;
    if (this.element.isConnected && this.element.parentElement !== container) {
      const movable = container as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void };
      if (container.isConnected && typeof movable.moveBefore === "function") movable.moveBefore(this.element, null);
      else container.appendChild(this.element);
      this.lifetime.signal.throwIfAborted();
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      const api = this.api ?? await Promise.race([this.initialization, new Promise<never>((_resolve, reject) => {
        abort = () => reject(this.lifetime.signal.reason);
        this.lifetime.signal.addEventListener("abort", abort, { once: true });
        timeout = setTimeout(() => {
          const error = Error("Prepared visualization sandbox timed out");
          error.name = "TimeoutError";
          reject(error);
        }, 10_000);
      })]);
      this.lifetime.signal.throwIfAborted();
      this.handlers = hostApiHandlers(this.identity!);
      this.activated = true;
      return { api, identity: this.identity! };
    } catch (error) {
      this.dispose();
      throw error;
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      if (abort !== undefined) this.lifetime.signal.removeEventListener("abort", abort);
    }
  }

  private release(id: string) {
    return this.desktop.release(id).catch(error => this.diagnostic("visualization_sandbox.release_failed", error));
  }

  dispose = () => {
    if (this.disposed) return;
    this.disposed = true;
    this.handlers = null;
    if (this.activated && this.api !== null) void this.api.requestMcpAppsResourceTeardown({ timeoutMs: 500 })
      .catch(error => this.diagnostic("visualization_sandbox.teardown_failed", error));
    this.api = null;
    this.consumerSignal?.removeEventListener("abort", this.dispose);
    this.consumerSignal = null;
    this.lifetime.abort();
    this.element.removeEventListener("render-process-gone", this.handleGuestExit);
    this.element.removeEventListener("destroyed", this.handleGuestExit);
    this.element.removeAttribute("src"); this.element.remove(); this.element.destroy?.();
    const identity = this.identity;
    this.identity = null;
    if (identity !== null) void this.release(identity.id);
    this.onDispose(this);
  };

  private handleGuestExit = () => { if (!this.activated) this.dispose(); };
}

/** aICB.X: one connected preparation owner per window, with native idle/retry timing. */
export class VisualizationSandboxPrewarm {
  private owner: { container: HTMLElement; locale: string; didRetryPreparation: boolean } | null = null;
  private prepared: PreparedVisualizationSandbox | null = null;
  private inFlight: PreparedVisualizationSandbox | null = null;
  private cancelScheduled: (() => void) | null = null;

  constructor(private desktop: VisualizationDesktopService, private diagnostic: Diagnostic) {}

  start(container: HTMLElement, locale: string) {
    this.stop();
    const owner = { container, locale, didRetryPreparation: false };
    this.owner = owner;
    this.schedule();
    return () => { if (this.owner === owner) this.stop(); };
  }

  claim(locale: string): PreparedVisualizationSandbox | null {
    const guest = this.prepared;
    if (guest === null) { this.schedule(); return null; }
    if (guest.locale !== locale) { guest.dispose(); return null; }
    this.prepared = null;
    if (guest.isReady) this.schedule();
    else this.inFlight = guest;
    return guest;
  }

  private stop() {
    this.owner = null; this.inFlight = null;
    this.cancelScheduled?.(); this.cancelScheduled = null;
    this.prepared?.dispose(); this.prepared = null;
  }

  private finished(guest: PreparedVisualizationSandbox) {
    if (this.inFlight !== guest) return;
    this.inFlight = null;
    this.schedule();
  }

  private schedule(retry = false) {
    const owner = this.owner;
    if (owner === null || this.prepared !== null || this.inFlight !== null || this.cancelScheduled !== null) return;
    const prepare = () => {
      if (this.owner !== owner) return;
      this.cancelScheduled = null;
      if (!owner.container.isConnected) return;
      const guest = new PreparedVisualizationSandbox(owner.locale, this.desktop, this.diagnostic, current => {
        this.finished(current);
        if (this.prepared !== current) return;
        this.prepared = null;
        if (this.owner === owner && !owner.didRetryPreparation) { owner.didRetryPreparation = true; this.schedule(true); }
      });
      this.prepared = guest;
      void guest.prepare(owner.container).catch(error => {
        if (!guest.lifetime.signal.aborted) this.diagnostic("visualization_sandbox.preparation_failed", error);
        guest.dispose();
      }).finally(() => this.finished(guest));
    };
    if (retry || window.requestIdleCallback === undefined || window.cancelIdleCallback === undefined) {
      const timer = setTimeout(prepare, retry ? 1_000 : 0);
      this.cancelScheduled = () => clearTimeout(timer);
    } else {
      const idle = window.requestIdleCallback(prepare, { timeout: 2_000 });
      this.cancelScheduled = () => window.cancelIdleCallback(idle);
    }
  }
}
