import { z } from "zod";

/** Native F6B1 / AVkf: ordinary visualizations use transferred MessagePorts. */
export const visualizationRequiredPorts = [
  "navigate", "notifyMcpAppsHostContext", "notifyMcpAppsToolCancelled",
  "notifyMcpAppsToolInput", "notifyMcpAppsToolResult", "requestMcpAppsResourceTeardown",
  "runWidgetCode", "setAdditionalGlobals", "setSafeArea", "setTheme",
  "setWidgetData", "setWidgetView",
] as const;

export const visualizationOptionalPorts = [
  "applyAutofillCandidate", "getCurrentPath", "notifyMcpAppsMcpNotification",
  "prepareEnvironment", "runUserCode", "screenshot", "stop",
] as const;

type RequiredPortName = typeof visualizationRequiredPorts[number];
type OptionalPortName = typeof visualizationOptionalPorts[number];
type PortName = RequiredPortName | OptionalPortName;
type SandboxPorts = Record<RequiredPortName, MessagePort> & Partial<Record<OptionalPortName, MessagePort>>;
type SandboxRequest = (payload: unknown) => Promise<unknown>;

export interface VisualizationSandboxApi {
  navigate: SandboxRequest;
  notifyMcpAppsHostContext: SandboxRequest;
  notifyMcpAppsToolCancelled: SandboxRequest;
  notifyMcpAppsToolInput: SandboxRequest;
  notifyMcpAppsToolResult: SandboxRequest;
  requestMcpAppsResourceTeardown: SandboxRequest;
  setAdditionalGlobals: SandboxRequest;
  setSafeArea: SandboxRequest;
  setTheme: SandboxRequest;
  setWidgetData: SandboxRequest;
  setWidgetView: SandboxRequest;
  runWidgetCode: (payload: unknown) => AsyncGenerator<unknown, unknown, void>;
}

export interface VisualizationSandboxIdentity {
  sandboxId: string;
  initId: string;
  origin: string;
  src: string;
  partition: string;
}

export type VisualizationHostRequest = (this: { signal: AbortSignal }, ...args: unknown[]) => unknown;
export type VisualizationHostHandlers = Record<string, VisualizationHostRequest>;

const activeHostMethods = new Set([
  "callMcp", "callTool", "openExternal", "requestDisplayMode", "sendFollowUpMessage", "updateWidgetState",
]);

export function validVisualizationPortNames(names: readonly unknown[]): names is PortName[] {
  const all = new Set<string>([...visualizationRequiredPorts, ...visualizationOptionalPorts]);
  return names.every(name => typeof name === "string")
    && new Set(names).size === names.length
    && visualizationRequiredPorts.every(name => names.includes(name))
    && names.every(name => all.has(name as string));
}

function isPort(value: unknown): value is MessagePort {
  return typeof value === "object" && value !== null
    && typeof Reflect.get(value, "postMessage") === "function"
    && typeof Reflect.get(value, "start") === "function";
}

function rpcAborted(): Error {
  const error = new Error("MCP sandbox RPC aborted.");
  error.name = "AbortError";
  return error;
}

function rpcTimedOut(): Error {
  const error = new Error("MCP sandbox RPC timed out.");
  error.name = "TimeoutError";
  return error;
}

const invalidMcpIssueCodes = ["invalid_type", "too_big", "too_small", "invalid_format",
  "not_multiple_of", "unrecognized_keys", "invalid_union", "invalid_key", "invalid_element",
  "invalid_value", "custom"] as const;
const hostErrorData = z.union([
  z.object({ code: z.enum(["update_model_context_persistence_failed", "model_context_conflict"]),
    retryable: z.boolean() }),
  z.object({ code: z.literal("invalid_mcp_params"), issues: z.array(z.object({
    code: z.enum(invalidMcpIssueCodes), path: z.array(z.union([z.string().max(80), z.number().int()])).max(8),
  })).max(5) }),
]);

function approvedErrorFields(error: object): { name?: string; code?: number; data?: unknown } {
  const result = hostErrorData.safeParse("data" in error ? error.data : undefined);
  return { ...(result.success ? { data: result.data } : {}),
    ...("code" in error && typeof error.code === "number" ? { code: error.code } : {}),
    ...("name" in error && typeof error.name === "string" ? { name: error.name } : {}) };
}

export function serializeVisualizationHostError(error: unknown): {
  message: string; name?: string; code?: number; data?: unknown;
} {
  if (error instanceof Error) {
    return { ...approvedErrorFields(error),
      message: error.message || "MCP sandbox host call failed.", name: error.name };
  }
  if (typeof error === "object" && error !== null && "message" in error
    && typeof error.message === "string" && error.message.length > 0) {
    return { ...approvedErrorFields(error), message: error.message };
  }
  return { message: "MCP sandbox host call failed." };
}

/** One response port per CALL; normal RPCs expire after the native 30 seconds. */
export function visualizationRpc(
  port: MessagePort,
  options: { signal?: AbortSignal; timeoutMs?: number | null } = {},
): SandboxRequest {
  port.start();
  return payload => new Promise((resolve, reject) => {
    const { signal } = options;
    const timeoutMs = options.timeoutMs === undefined ? 30_000 : options.timeoutMs;
    if (signal?.aborted) { reject(rpcAborted()); return; }
    const { port1: response, port2: transferred } = new MessageChannel();
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (callback: (value: unknown) => void, value: unknown) => {
      if (finished) return;
      finished = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      response.onmessage = null;
      response.close();
      callback(value);
    };
    const abort = () => finish(reject, rpcAborted());
    response.onmessage = event => {
      const [type, value] = event.data;
      finish(type === "RESOLVE" ? resolve : reject, value);
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (timeoutMs !== null) timer = setTimeout(() => finish(reject, rpcTimedOut()), timeoutMs);
    try { port.postMessage(["CALL", payload], [transferred]); }
    catch (error) { transferred.close(); finish(reject, error); }
  });
}

/** The peer may abort an in-flight host request through its response port. */
export function exposeVisualizationHostRequest(handler: VisualizationHostRequest, lifetime?: AbortSignal): MessagePort {
  const { port1: receiver, port2: transferred } = new MessageChannel();
  const pending = new Map<MessagePort, AbortController>();
  const close = () => {
    lifetime?.removeEventListener("abort", close);
    receiver.onmessage = null;
    receiver.close();
    for (const [response, request] of pending) {
      request.abort();
      response.onmessage = null;
      response.close();
    }
    pending.clear();
  };
  lifetime?.addEventListener("abort", close, { once: true });
  receiver.onmessage = async event => {
    const [type, ...args] = event.data;
    const [response] = event.ports;
    if (type !== "CALL" || response === undefined) return;
    const abort = new AbortController();
    pending.set(response, abort);
    response.onmessage = message => {
      if (Array.isArray(message.data) && message.data[0] === "ABORT") abort.abort();
    };
    response.start();
    try {
      const value = await handler.apply({ signal: abort.signal }, args);
      if (!lifetime?.aborted) response.postMessage(["RESOLVE", value]);
    }
    catch (error) {
      if (!lifetime?.aborted) response.postMessage(["REJECT", serializeVisualizationHostError(error)]);
    }
    finally { pending.delete(response); response.onmessage = null; response.close(); }
  };
  receiver.start();
  if (lifetime?.aborted) close();
  return transferred;
}

/** Native four-port generator: next has no timeout while widget code is running. */
export async function* runVisualizationWidget(
  port: MessagePort,
  payload: unknown,
  signal: AbortSignal,
): AsyncGenerator<unknown, unknown, void> {
  port.start();
  const { port1: dispose, port2: remoteDispose } = new MessageChannel();
  const { port1: next, port2: remoteNext } = new MessageChannel();
  const { port1: returned, port2: remoteReturn } = new MessageChannel();
  const { port1: thrown, port2: remoteThrow } = new MessageChannel();
  const invokeDispose = visualizationRpc(dispose, { signal });
  const invokeNext = visualizationRpc(next, { signal, timeoutMs: null });
  const invokeReturn = visualizationRpc(returned, { signal });
  const invokeThrow = visualizationRpc(thrown, { signal });
  let generated = false;
  try {
    port.postMessage(["GENERATOR_GENERATE", {
      asyncDispose: remoteDispose, next: remoteNext, return: remoteReturn, throw: remoteThrow,
    }, payload], [remoteDispose, remoteNext, remoteReturn, remoteThrow]);
    generated = true;
    let result = await invokeNext(undefined) as IteratorResult<unknown, unknown>;
    while (!result.done) {
      yield result.value;
      result = await invokeNext(undefined) as IteratorResult<unknown, unknown>;
    }
    return result.value;
  } catch (error) {
    if (signal.aborted) return;
    if (generated) await invokeThrow(error).catch(() => undefined);
    throw error;
  } finally {
    if (generated && !signal.aborted) await Promise.allSettled([invokeDispose(undefined), invokeReturn(undefined)]);
    for (const owned of [dispose, next, returned, thrown]) owned.close();
    if (!generated) for (const untransferred of [remoteDispose, remoteNext, remoteReturn, remoteThrow]) untransferred.close();
  }
}

export async function connectVisualizationSandbox({
  element, identity, handlers, assertActive, signal,
}: {
  element: HTMLElement;
  identity: VisualizationSandboxIdentity;
  handlers: VisualizationHostHandlers;
  assertActive?: () => void;
  signal: AbortSignal;
}): Promise<VisualizationSandboxApi> {
  const { ports, replyPort } = await new Promise<{ ports: SandboxPorts; replyPort: MessagePort }>((resolve, reject) => {
    if (signal.aborted) { reject(rpcAborted()); return; }
    let timer: ReturnType<typeof setTimeout>;
    const clear = () => {
      window.removeEventListener("message", receive);
      signal.removeEventListener("abort", abort);
      clearTimeout(timer);
    };
    const abort = () => { clear(); reject(rpcAborted()); };
    const receive = (event: MessageEvent) => {
      const message = event.data;
      if (message?.type !== "init" || message.origin !== identity.origin
        || message.sandboxId !== identity.sandboxId || message.initId !== identity.initId
        || !Array.isArray(message.portNames) || !validVisualizationPortNames(message.portNames)
        || event.ports.length !== message.portNames.length + 1) return;
      const portNames: PortName[] = message.portNames;
      const entries = portNames.map((name, index) => [name, event.ports[index]] as const);
      const replyPort = event.ports[portNames.length];
      if (!entries.every(([, port]) => isPort(port)) || !isPort(replyPort)) return;
      clear();
      resolve({ ports: Object.fromEntries(entries) as SandboxPorts, replyPort });
    };
    window.addEventListener("message", receive);
    signal.addEventListener("abort", abort, { once: true });
    timer = setTimeout(() => { clear(); reject(rpcTimedOut()); }, 20_000);
    if (element.getAttribute("src") !== identity.src) element.setAttribute("src", identity.src);
  });
  const closeServicePorts = () => {
    signal.removeEventListener("abort", closeServicePorts);
    for (const port of Object.values(ports)) port.close();
  };
  if (signal.aborted) { replyPort.close(); closeServicePorts(); throw rpcAborted(); }
  signal.addEventListener("abort", closeServicePorts, { once: true });
  const hostLifetime = new AbortController();
  const closeHostPorts = () => {
    signal.removeEventListener("abort", closeHostPorts);
    hostLifetime.abort();
  };
  signal.addEventListener("abort", closeHostPorts, { once: true });
  const hostPorts = Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [name,
    exposeVisualizationHostRequest(function (...args) {
      if (activeHostMethods.has(name)) assertActive?.();
      return handler.apply(this, args);
    }, hostLifetime.signal),
  ]));
  try { replyPort.postMessage(hostPorts, Object.values(hostPorts)); }
  catch (error) {
    for (const port of Object.values(hostPorts)) port.close();
    closeHostPorts();
    closeServicePorts();
    throw error;
  }
  finally { replyPort.close(); }
  const request = (name: Exclude<RequiredPortName, "runWidgetCode">) => visualizationRpc(ports[name], {
    ...(name === "requestMcpAppsResourceTeardown" ? {} : { signal }),
  });
  return {
    navigate: request("navigate"), notifyMcpAppsHostContext: request("notifyMcpAppsHostContext"),
    notifyMcpAppsToolCancelled: request("notifyMcpAppsToolCancelled"),
    notifyMcpAppsToolInput: request("notifyMcpAppsToolInput"),
    notifyMcpAppsToolResult: request("notifyMcpAppsToolResult"),
    requestMcpAppsResourceTeardown: request("requestMcpAppsResourceTeardown"),
    setAdditionalGlobals: request("setAdditionalGlobals"), setSafeArea: request("setSafeArea"),
    setTheme: request("setTheme"), setWidgetData: request("setWidgetData"), setWidgetView: request("setWidgetView"),
    runWidgetCode: payload => runVisualizationWidget(ports.runWidgetCode, payload, signal),
  };
}
