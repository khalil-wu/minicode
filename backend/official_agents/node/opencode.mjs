import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createProjection, fullAccess, BridgeError } from "./bridge.mjs";

const unwrap = (response) => {
  if (response.error || response.data == null) throw new BridgeError("OpenCode API request failed");
  return response.data;
};

const modelRef = (value) => {
  if (!value) return undefined;
  if (typeof value !== "string") throw new BridgeError("OpenCode model must include a provider ID");
  const separator = value.indexOf("/");
  if (separator < 1 || separator === value.length - 1) throw new BridgeError("OpenCode model must include a provider ID");
  return { providerID: value.slice(0, separator), modelID: value.slice(separator + 1) };
};

export function openCodePermissions(spec) {
  if (fullAccess(spec)) return [{ permission: "*", pattern: "*", action: "allow" }, { permission: "external_directory", pattern: "*", action: "allow" }];
  const plan = spec.permission_mode === "plan";
  return [
    { permission: "*", pattern: "*", action: "deny" },
    ...(!plan ? [{ permission: "*", pattern: "*", action: "ask" }] : []),
    ...["read", "glob", "grep", "list"].map((permission) => ({ permission, pattern: "*", action: "allow" })),
    { permission: "read", pattern: "*.env", action: plan ? "deny" : "ask" },
    { permission: "read", pattern: "*.env.*", action: plan ? "deny" : "ask" },
    { permission: "read", pattern: "*.env.example", action: "allow" },
  ];
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export async function openOpenCode(input, context, sdk) {
  sdk ??= await import("@opencode-ai/sdk/v2");
  if (context?.signal?.aborted) throw new BridgeError("OpenCode cancelled before startup");
  const port = await freePort(), password = randomBytes(32).toString("hex");
  if (context?.signal?.aborted) throw new BridgeError("OpenCode cancelled before startup");
  const env = { ...(input.spec.env ?? process.env), OPENCODE_SERVER_PASSWORD: password, OPENCODE_SERVER_USERNAME: "minicode" };
  env.OPENCODE_CONFIG_CONTENT ??= "{}";
  const child = spawn(input.spec.command, [...(input.spec.args ?? []), "serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: input.spec.cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  child.stdout.on("data", () => {});
  child.stderr.on("data", () => {});
  let spawnError;
  child.on("error", (error) => { spawnError = error; });
  const closed = new Promise((resolve) => child.once("exit", resolve));
  let closing;
  const close = () => closing ??= (async () => {
    if (child.exitCode != null || child.signalCode != null) return;
    child.kill("SIGTERM");
    await Promise.race([closed, delay(500)]);
    if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
    await Promise.race([closed, delay(500)]);
  })();
  context.onCancel(close);
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { Authorization: `Basic ${Buffer.from(`minicode:${password}`).toString("base64")}` };
  try {
    let health;
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (child.exitCode != null || child.signalCode != null) throw new BridgeError("OpenCode exited before startup");
      try {
        const response = await fetch(`${baseUrl}/global/health`, { headers, signal: AbortSignal.timeout(1000) });
        if (response.ok) { const data = await response.json(); if (data.healthy) { health = data; break; } }
      } catch { /* The owned loopback server is still starting. */ }
      await delay(100);
    }
    if (!health) throw new BridgeError("OpenCode startup timed out");
    if (!/^1\./.test(health.version)) throw new BridgeError("This host requires the OpenCode 1.x HTTP protocol");
    const client = sdk.createOpencodeClient({ baseUrl, headers, directory: input.spec.cwd });
    return { client, close, closed, version: health.version, baseUrl, headers };
  } catch (error) { await close(); throw error; }
}

export async function probeOpenCode1(input, context, sdk) {
  const host = await openOpenCode(input, context, sdk);
  try {
    const inventory = unwrap(await host.client.provider.list());
    const connected = new Set(inventory.connected);
    const models = [];
    for (const provider of inventory.all) {
      if (!connected.has(provider.id)) continue;
      for (const model of Object.values(provider.models)) {
        models.push({ id: `${provider.id}/${model.id}`, name: model.name || model.id });
      }
    }
    return { auth: { status: connected.size ? "signed_in" : "signed_out", label: [...connected].join(", ") }, models, version: host.version };
  } finally { await host.close(); }
}

export async function runOpenCode1(input, context, sdk, open = openOpenCode) {
  const host = await open(input, context, sdk), client = host.client;
  const projection = createProjection(context.emit);
  const abort = new AbortController();
  const parts = new Map(), roles = new Map(), thoughtText = new Map(), permissions = new Set();
  const ownedSessions = new Set();
  const steps = new Map();
  const nativeStatus = new Map(), statusRevision = new Map();
  let childrenIdle;
  const childrenSettled = () => [...ownedSessions].every((id) => id === sessionID || !nativeStatus.has(id) || nativeStatus.get(id) === "idle");
  let sessionID, streamTask, streamFailure, stopping = false;
  const permission = openCodePermissions(input.spec);
  const sameRule = (left, right) => left.permission === right.permission && left.pattern === right.pattern && left.action === right.action;
  const sameRules = (left = [], right = []) => left.length === right.length && left.every((rule, index) => sameRule(rule, right[index]));
  async function installPermission(id, rules) {
    const response = await fetch(`${host.baseUrl}/session/${encodeURIComponent(id)}?directory=${encodeURIComponent(input.spec.cwd)}`, {
      method: "PATCH", headers: { ...host.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ permission: rules }), signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new BridgeError("OpenCode permission update failed");
    const effective = unwrap(await client.session.get({ sessionID: id }));
    if (!sameRules(effective.permission, rules)) throw new BridgeError("OpenCode did not apply the requested permissions");
  }
  async function adoptChild(child, previousParent = []) {
    ownedSessions.add(child.id);
    const inherited = [...permission.filter((rule) => rule.action === "deny" || rule.permission === "external_directory"), ...previousParent];
    const childSpecific = (child.permission ?? []).filter((rule) => !inherited.some((parent) => sameRule(parent, rule)));
    const rules = [...permission, ...childSpecific];
    if (!sameRules(child.permission, rules)) await installPermission(child.id, rules);
    return rules;
  }
  async function adoptExistingChildren(parentID, previousParent) {
    for (const child of unwrap(await client.session.children({ sessionID: parentID }))) {
      await adoptChild(child, previousParent);
      await adoptExistingChildren(child.id, child.permission ?? []);
    }
  }
  const failStream = new Promise((_, reject) => { streamFailure = reject; });
  failStream.catch(() => {});
  const interactionTasks = new Set();
  const trackInteraction = (run) => {
    const task = Promise.resolve().then(run);
    interactionTasks.add(task);
    task.finally(() => interactionTasks.delete(task));
    task.catch((error) => {
      if (!stopping) streamFailure(error);
    });
  };
  const partUpdated = (part) => {
    if (!ownedSessions.has(part.sessionID) || roles.get(part.messageID) !== "assistant") return;
    parts.set(part.id, part);
    if (part.type === "step-finish") steps.set(part.id, part.tokens);
    else if (part.type === "text") projection.text(part.id, part.text);
    else if (part.type === "reasoning") {
      const text = part.text ?? "";
      const previous = thoughtText.get(part.id) ?? "";
      if (text.startsWith(previous)) projection.thinking(part.id, text.slice(previous.length));
      thoughtText.set(part.id, text);
    } else if (part.type === "tool") {
      for (const existing of parts.values()) {
        if (existing.type === "text" && existing.sessionID === part.sessionID) {
          projection.closeText(existing.id, "model_process");
        }
      }
      projection.tool(part.callID, part.tool, part.state.input, part.state.output || part.state.error || "",
        ["pending", "running"].includes(part.state.status) ? "running" : part.state.status === "completed" ? "completed" : "failed");
    }
  };
  const onEvent = async (event) => {
    const data = event.properties;
    if (event.type === "session.created" && ownedSessions.has(data.info.parentID)) {
      await adoptChild(data.info);
    } else if ((event.type === "session.status" || event.type === "session.idle") && ownedSessions.has(data.sessionID)) {
      nativeStatus.set(data.sessionID, event.type === "session.idle" ? "idle" : data.status.type);
      statusRevision.set(data.sessionID, (statusRevision.get(data.sessionID) ?? 0) + 1);
      if (childrenSettled()) childrenIdle?.();
    } else if (event.type === "message.updated" && ownedSessions.has(data.info.sessionID)) {
      roles.set(data.info.id, data.info.role);
      if (data.info.role === "assistant" && data.info.error && data.info.sessionID === sessionID) streamFailure(new BridgeError("OpenCode model run failed"));
    } else if (event.type === "message.part.updated") partUpdated(data.part);
    else if (event.type === "message.part.delta" && ownedSessions.has(data.sessionID) && data.field === "text") {
      const part = parts.get(data.partID);
      if (part && ["text", "reasoning"].includes(part.type)) partUpdated({ ...part, text: (part.text ?? "") + (data.delta ?? "") });
    } else if (event.type === "permission.asked" && ownedSessions.has(data.sessionID) && !permissions.has(data.id)) {
      permissions.add(data.id);
      trackInteraction(async () => {
        const answer = await context.approve(data.permission, { id: data.id, args: data.metadata, patterns: data.patterns });
        const approved = ["approve", "allow", "approve_once"].includes(answer?.action);
        unwrap(await client.permission.reply({ requestID: data.id, reply: approved ? "once" : "reject" }));
      });
    } else if (event.type === "question.asked" && ownedSessions.has(data.sessionID) && !permissions.has(`question:${data.id}`)) {
      permissions.add(`question:${data.id}`);
      trackInteraction(async () => {
        const questions = data.questions.map((question, index) => ({ ...question, id: `${data.id}:${index}` }));
        const response = await context.approve("request_user_input", { id: data.id, questions });
        const answers = questions.map((question) => response.answers?.[question.id]?.answers ?? []);
        if (answers.some((answer) => !answer.length)) unwrap(await client.question.reject({ requestID: data.id }));
        else unwrap(await client.question.reply({ requestID: data.id, answers }));
      });
    } else if (event.type === "session.error" && data.sessionID === sessionID) streamFailure(new BridgeError("OpenCode session failed"));
  };
  context.onCancel(async () => {
    abort.abort();
    try { await Promise.allSettled([...ownedSessions].map((sessionID) => client.session.abort({ sessionID }, { signal: AbortSignal.timeout(1000) }))); }
    finally { await host.close(); }
  });
  try {
    const session = unwrap(await (input.session_id
      ? client.session.get({ sessionID: input.session_id }) : client.session.create({ permission })));
    sessionID = session.id;
    ownedSessions.add(sessionID);
    if (!sameRules(session.permission, permission)) {
      // 1.x generated SDKs omit permission from session.update's body whitelist.
      // Use the native HTTP route, then verify the effective session policy.
      await installPermission(sessionID, permission);
    }
    if (input.session_id) await adoptExistingChildren(sessionID, session.permission ?? []);
    context.session(sessionID);
    let ready;
    const connected = new Promise((resolve) => { ready = resolve; });
    const subscription = await client.event.subscribe(undefined, {
      signal: abort.signal, sseMaxRetryAttempts: 0, onSseError: streamFailure,
    });
    streamTask = (async () => {
      for await (const event of subscription.stream) {
        if (event.type === "server.connected") ready();
        await onEvent(event);
      }
      if (!stopping) throw new BridgeError("OpenCode event stream ended before completion");
    })();
    streamTask.catch(streamFailure);
    host.closed.then(() => { if (!stopping) streamFailure(new BridgeError("OpenCode server exited during turn")); });
    let connectTimer;
    const connectTimeout = new Promise((_, reject) => {
      connectTimer = setTimeout(() => reject(new BridgeError("OpenCode event stream did not connect")), 10000);
      connectTimer.unref?.();
    });
    connectTimeout.catch(() => {});
    try {
      await Promise.race([connected, failStream, connectTimeout]);
    } finally {
      clearTimeout(connectTimer);
    }
    const model = modelRef(input.model);
    const promptTask = client.session.prompt({
      sessionID,
      ...(model ? { model } : {}),
      parts: [{ type: "text", text: input.prompt }],
    }, { signal: abort.signal });
    promptTask.catch(() => {});
    const response = await Promise.race([promptTask, failStream]);
    const result = unwrap(response);
    if (ownedSessions.size > 1) {
      // A background child can outlive the root prompt's HTTP response. Keep
      // its stream and approvals alive until its own native work has settled.
      const versions = new Map(statusRevision);
      const statuses = unwrap(await client.session.status());
      for (const id of ownedSessions) if (statusRevision.get(id) === versions.get(id)) nativeStatus.set(id, statuses[id]?.type ?? "idle");
      if (!childrenSettled()) await Promise.race([new Promise((resolve) => { childrenIdle = resolve; }), failStream]);
    }
    roles.set(result.info.id, result.info.role);
    for (const part of result.parts) partUpdated(part);
    const status = result.info.error || !["stop", "end_turn", "length"].includes(result.info.finish) ? "failed" : "completed";
    for (const part of parts.values()) if (part.type === "text" && part.sessionID !== sessionID) projection.closeText(part.id, "model_process", status);
    projection.finish(status);
    const samples = steps.size ? [...steps.values()] : result.info.tokens ? [result.info.tokens] : [];
    const usage = samples.reduce((sum, tokens) => {
      sum.input_tokens += (tokens.input ?? 0) + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0);
      sum.output_tokens += (tokens.output ?? 0) + (tokens.reasoning ?? 0);
      sum.cache_read_input_tokens += tokens.cache?.read ?? 0;
      sum.cache_creation_input_tokens += tokens.cache?.write ?? 0;
      sum.reasoning_output_tokens += tokens.reasoning ?? 0;
      return sum;
    }, { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0 });
    return { status, ...(samples.length ? { usage } : {}), ...(status === "failed" ? { reason: "OpenCode model run failed" } : {}) };
  } catch (error) { projection.finish("failed"); throw error; }
  finally {
    stopping = true;
    abort.abort();
    if (streamTask) await Promise.race([streamTask.catch(() => {}), delay(1000)]);
    await host.close();
  }
}

async function detectMajor(input, context) {
  if (context?.signal?.aborted) throw new BridgeError("OpenCode cancelled before startup");
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  context?.signal?.addEventListener("abort", onAbort, { once: true });
  context?.onCancel?.(() => controller.abort());
  try {
    const { stdout } = await promisify(execFile)(input.spec.command, [...(input.spec.args ?? []), "--version"], {
      cwd: input.spec.cwd, env: input.spec.env ?? process.env, timeout: 10000, maxBuffer: 65536, windowsHide: true,
      signal: controller.signal,
    });
    const version = stdout.match(/(?:\b|v)([12])\.\d+\.\d+/);
    if (!version) throw new BridgeError("Unrecognized OpenCode version");
    return Number(version[1]);
  } finally {
    context?.signal?.removeEventListener("abort", onAbort);
  }
}

export async function probeOpenCode(input, context) {
  if (await detectMajor(input, context) === 2) return await (await import("./opencode2.mjs")).probeOpenCode2(input, context);
  return await probeOpenCode1(input, context);
}

export async function runOpenCode(input, context) {
  if (await detectMajor(input, context) === 2) return await (await import("./opencode2.mjs")).runOpenCode2(input, context);
  return await runOpenCode1(input, context);
}
