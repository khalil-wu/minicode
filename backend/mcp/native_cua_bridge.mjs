import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

export function createNativeCuaExtension({ send, python, pythonSource, apiModule, appAccess, approvalHome, implementation, nativeHelper, enabledSurfaces, exposeTurnEnded = false }) {
  const computerEnabled = enabledSurfaces.includes('computer'), browserEnabled = enabledSurfaces.includes('browser');
  const receiving = computerEnabled ? { 'minicode-win32': { platform: 'win32', label: 'Windows' },
    'minicode-macos': { platform: 'darwin', label: 'macOS' } }[implementation] : {};
  if (!receiving) throw new Error('Unsupported native computer implementation: ' + implementation);
  const { platform, label } = receiving;
  if (platform === 'win32' && appAccess.windows?.exes?.length) throw new Error('MiniCode native CUA does not implement Windows publisher/signer rules');
  const approvals = new Map(), kernelTurns = new Map(), grants = new Set(), cleanupPins = new Map();
  const persistModes = approvalHome ? ['session', 'always'] : ['session'];
  const publicMethods = new Set([
    'list_windows', 'select_window', 'get_state', 'screenshot',
    'click', 'move', 'drag', 'type_text', 'keypress', 'press_key',
    'scroll', 'focus', 'paste', 'set_value', 'select_text', 'perform_secondary_action',
  ]);
  let helper, failure, closed = false, sequence = 0;
  const keyFor = owner => JSON.stringify([owner.session_id, owner.turn_id]);
  const ownerFor = metadata => {
    const owner = metadata['x-codex-turn-metadata'];
    if (!owner?.session_id || !owner?.turn_id) throw new Error('Native CUA requires the real receiving thread and turn');
    return owner;
  };
  const startHelper = () => {
    if (!computerEnabled) throw new Error('Computer Use is not enabled in this CUA receiver');
    const cleanups = [...cleanupPins.values()];
    let readyResolve, readyReject;
    const entry = { child: null, pins: new Map(), pending: new Map(), stopReason: null,
      ready: new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; }) };
    const child = entry.child = spawn(python, ['-u', '-X', 'utf8', '-c', pythonSource, JSON.stringify(cleanups), approvalHome || '', nativeHelper || ''],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const errors = [];
    child.stderr.on('data', chunk => errors.push(chunk));
    child.on('error', error => readyReject(error));
    entry.exited = new Promise((resolve, reject) => child.once('close', (code, signal) => {
      const receipt = { pid: child.pid, code, signal, reason: entry.stopReason || 'natural exit' };
      const error = new Error('Native CUA receiving helper closed: ' + JSON.stringify(receipt) + ': ' + Buffer.concat(errors).toString());
      send({ jsonrpc: '2.0', method: 'notifications/message', params: { level: code === 0 || entry.stopReason ? 'info' : 'error', logger: 'native_cua', data: receipt } });
      readyReject(error);
      if (code !== 0 && platform === 'win32') for (const pin of entry.pins.values()) cleanupPins.set(pin.target, pin);
      for (const waiter of entry.pending.values()) waiter.reject(error);
      entry.pending.clear();
      if (helper === entry) helper = undefined;
      if (code === 0 || entry.stopReason) resolve(receipt); else { failure = error; reject(error); }
    }));
    // Startup and shutdown both observe this same original process close.
    entry.exited.catch(() => {});
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
      const reply = JSON.parse(line);
      if (reply.ready) {
        if (reply.implementation !== implementation || reply.platform !== platform || reply.cleanedTargetCount !== cleanups.length) {
          readyReject(new Error('Receiving helper did not confirm the selected ' + label + ' implementation and original target cleanup'));
          return;
        }
        if (platform === 'darwin' && (reply.native?.implementation !== implementation || reply.native?.platform !== platform
            || reply.native?.parentPid !== child.pid || !Number.isInteger(reply.native?.pid) || reply.native.pid <= 0)) {
          readyReject(new Error('Receiving helper did not confirm its original macOS native process'));
          return;
        }
        for (const pin of cleanups) cleanupPins.delete(pin.target);
        readyResolve(entry);
        return;
      }
      const waiter = entry.pending.get(reply.id);
      entry.pending.delete(reply.id);
      if (reply.error) waiter.reject(new Error(reply.error)); else waiter.resolve(reply.result);
    });
    helper = entry;
    return entry;
  };
  const receivingHelper = async () => {
    if (closed) throw new Error('The original native CUA receiving thread is closed');
    if (failure) throw failure;
    return await (helper || startHelper()).ready;
  };
  const native = async (method, args, owner) => {
    const entry = await receivingHelper();
    if (method === 'select_window') {
      args = { ...args, target: randomUUID() };
      // Allocate the nonce before selection so cancellation owns its cleanup,
      // even when native selection has not returned yet.
      entry.pins.set(args.target, { window_id: args.window_id ?? args.windowId ?? null, target: args.target, owner });
    }
    const result = await new Promise((resolve, reject) => {
      const id = ++sequence;
      entry.pending.set(id, { resolve, reject, owner });
      entry.child.stdin.write(JSON.stringify({ id, method, args, owner }) + '\n');
    });
    if (method === 'select_window' && result?.window_id) {
      entry.pins.set(args.target, { window_id: result.window_id, target: args.target, owner });
    }
    if (method === 'end_turn') for (const [token, pin] of entry.pins) if (keyFor(pin.owner) === keyFor(owner)) entry.pins.delete(token);
    return result;
  };
  const endTurn = owner => native('end_turn', {}, owner);
  const stopHelper = async reason => {
    if (!helper && !cleanupPins.size) return;
    const entry = await (helper || startHelper()).ready;
    if (entry.pending.size) {
      entry.stopReason = reason;
      if (!entry.child.kill()) throw new Error('Original native CUA helper could not be terminated');
    } else entry.child.stdin.end();
    const receipt = await entry.exited;
    // A killed blocking call cannot run Python finally. A fresh receiving
    // helper removes only this process's original window nonces, then exits.
    if (cleanupPins.size) await stopHelper('original window target cleanup');
    return receipt;
  };
  const approve = (selected, message, signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const id = 'minicode-cua-app-' + (++sequence);
    const cancel = () => {
      approvals.delete(id);
      signal?.removeEventListener('abort', cancel);
      send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'Original CUA execution cancelled' } });
      reject(new Error('Original CUA execution cancelled'));
    };
    approvals.set(id, { resolve, reject, signal, cancel, kernelId: message.kernelId });
    signal?.addEventListener('abort', cancel, { once: true });
    send({ jsonrpc: '2.0', id, method: 'elicitation/create', params: {
      mode: 'form', message: 'Allow MiniCode to use ' + selected.name + '?', requestedSchema: {},
      _meta: { codex_approval_kind: 'mcp_tool_call', connector_id: 'computer-use', connector_name: 'Computer Use',
        persist: persistModes, riskLevel: 'high', tool_params: { app: selected.app_id },
        tool_params_display: [{ name: 'app', display_name: 'App', value: selected.name }] },
    } });
  });
  return {
    name: computerEnabled ? 'MiniCode native ' + label + ' computer companion' : 'MiniCode Embedded Browser companion',
    instructions: (computerEnabled ? 'Independent ' + label + ' computer control through cua.getState() and cua.getApp({window_id}). Start with cua.getState() for the actual API documentation.' : 'Start with cua.getState() for the actual Embedded Browser state and API documentation.')
      + (browserEnabled ? ' MiniCode Embedded Browser tabs are available through cua.getBrowser({id:"iab"}), cua.getTab(id,{browser:"iab"}), cua.createBrowserTab("iab", url?), browser.tabs.new()/selected()/list()/get(id), and tab.goto(url)/close(), with the actual host invocation and browser policy.' : ''),
    workerData: { apiModule, implementation, enabledSurfaces },
    extraTools: exposeTurnEnded ? [
      {
        name: 'turn_ended',
        description: 'Release active Computer Use turn locks and resources when a turn finishes or is interrupted.',
        inputSchema: {
          type: 'object',
          properties: {
            hook_event_name: { type: 'string' },
            session_id: { type: 'string' },
            turn_id: { type: 'string' },
          },
          additionalProperties: true,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
    ] : [],
    async initialize() { if (computerEnabled) await receivingHelper(); },
    acceptResponse(message) {
      const waiter = approvals.get(message.id);
      if (!waiter || message.method) return false;
      approvals.delete(message.id);
      waiter.signal?.removeEventListener('abort', waiter.cancel);
      if (message.error) waiter.reject(new Error(message.error.message)); else waiter.resolve(message.result);
      return true;
    },
    async request(message, signal) {
      if (!computerEnabled) throw new Error('Computer Use is not enabled in this CUA receiver');
      if (!publicMethods.has(message.method)) throw new Error('Computer Use worker cannot invoke a private native control method');
      const owner = ownerFor(message.requestMeta);
      signal?.throwIfAborted();
      const turns = kernelTurns.get(message.kernelId) || new Map();
      turns.set(keyFor(owner), owner);
      kernelTurns.set(message.kernelId, turns);
      const result = await native(message.method, message.args, owner);
      if (message.method === 'select_window') {
        const key = JSON.stringify([owner.session_id, result.app_id]);
        const appRule = platform === 'darwin' ? appAccess.macos?.bundle_ids?.[result.bundle_id]
          : appAccess.windows?.aumids?.[result.aumid];
        const policy = appRule ?? appAccess.default_app_access;
        if (policy === 'deny') throw new Error('Computer Use access to this app is denied by the captured configuration');
        let scope = policy === 'allow' ? 'policy' : grants.has(key) ? 'session' : '';
        if (!scope && approvalHome && await native('lookup_app_approval', { app_id: result.app_id }, owner)) scope = 'always';
        if (!scope) {
          const choice = await approve(result, message, signal);
          const persistScope = choice?._meta?.persist ?? choice?.content?.persist;
          if (choice?.action !== 'accept' || !persistModes.includes(persistScope)) throw new Error('Computer Use app access was not approved');
          signal?.throwIfAborted();
          scope = persistScope;
          if (scope === 'always') await native('grant_app_approval', { target: result.target }, owner);
          else grants.add(key);
        }
        await native('authorize', { target: result.target, scope }, owner);
      }
      signal?.throwIfAborted();
      return result;
    },
    async callTool(name, args) {
      if (name === '__minicode_close_cua_thread') {
        await this.close();
        return { content: [], isError: false, structuredContent: { closed: true } };
      }
      if (name === 'turn_ended') {
        const sessionId = String(args?.session_id || args?.sessionId || '').trim();
        const turnId = String(args?.turn_id || args?.turnId || '').trim();
        if (!computerEnabled || !sessionId || !turnId) {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, closed: false }) }], isError: false, structuredContent: { ok: true, closed: false } };
        }
        if (helper?.pending.size) {
          const active = [...helper.pending.values()].some(call => call.owner.session_id === sessionId && call.owner.turn_id === turnId);
          if (!active) {
            return { content: [{ type: 'text', text: JSON.stringify({ ok: true, closed: false }) }], isError: false, structuredContent: { ok: true, closed: false } };
          }
          await stopHelper(`turn_ended hook (${args?.hook_event_name || 'Stop'})`);
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, closed: true }) }], isError: false, structuredContent: { ok: true, closed: true } };
        }
        const closed = await endTurn({ session_id: sessionId, turn_id: turnId });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, closed: Boolean(closed) }) }], isError: false, structuredContent: { ok: true, closed: Boolean(closed) } };
      }
      if (name !== '__minicode_close_cua_turn') return undefined;
      if (!computerEnabled) return { content: [], isError: false, structuredContent: { closed: true } };
      if (helper?.pending.size) {
        const active = [...helper.pending.values()].some(call => call.owner.session_id === args.sessionId && call.owner.turn_id === args.turnId);
        if (!active) return { content: [], isError: false, structuredContent: { closed: false } };
        await stopHelper('original turn cancelled');
        return { content: [], isError: false, structuredContent: { closed: true } };
      }
      const closed = await endTurn({ session_id: args.sessionId, turn_id: args.turnId });
      return { content: [], isError: false, structuredContent: { closed } };
    },
    async retireKernel(kernelId) {
      for (const waiter of [...approvals.values()]) if (waiter.kernelId === kernelId) waiter.cancel();
      if (closed || !computerEnabled) { kernelTurns.delete(kernelId); return; }
      if (helper?.pending.size) await stopHelper('original kernel cancelled');
      else for (const owner of (kernelTurns.get(kernelId) || new Map()).values()) await endTurn(owner);
      kernelTurns.delete(kernelId);
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const waiter of [...approvals.values()]) waiter.cancel();
      if (computerEnabled) await stopHelper('receiving thread closed');
      grants.clear();
      if (failure) throw failure;
    },
  };
}
