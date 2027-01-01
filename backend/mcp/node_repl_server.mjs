// MiniCode's local companion implements the observable node_repl MCP contract.
// The public Codex checkout supplies MCP/Guardian integration, not this executor.
import { createInterface } from 'node:readline';
import { Worker } from 'node:worker_threads';
import { Session } from 'node:inspector';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import process from 'node:process';
import path from 'node:path';
import { stat } from 'node:fs/promises';
import { fstatSync, writeSync } from 'node:fs';

const artifactSessionConfig = (() => {
  const socketPath = (process.env.MINICODE_ARTIFACT_SESSION_SOCKET || '').trim();
  const token = (process.env.MINICODE_ARTIFACT_SESSION_MCP_TOKEN || '').trim();
  const generation = (process.env.MINICODE_ARTIFACT_SESSION_GENERATION || '').trim() || undefined;
  // Strip credentials before spawning any user-code Worker thread.
  delete process.env.MINICODE_ARTIFACT_SESSION_SOCKET;
  delete process.env.MINICODE_ARTIFACT_SESSION_MCP_TOKEN;
  delete process.env.MINICODE_ARTIFACT_SESSION_GENERATION;
  return socketPath && token ? Object.freeze({ socketPath, token, generation }) : null;
})();

const ARTIFACT_ALLOWED_METHODS = new Set([
  'host.ping',
  'session.list',
  'session.get',
  'session.applyOps',
  'session.export',
  'session.markSaved',
  'session.retrySync',
]);
const ARTIFACT_MAX_FRAME_BYTES = 8 * 1024 * 1024;
const ARTIFACT_DEFAULT_TIMEOUT_MS = 15000;

function sendArtifactSessionRpc(method, params = {}, timeoutMs = ARTIFACT_DEFAULT_TIMEOUT_MS) {
  if (!artifactSessionConfig) {
    const err = new Error('Artifact session host is not configured in this environment.');
    err.code = 'ERR_HOST_UNAVAILABLE';
    return Promise.reject(err);
  }
  const cleanMethod = String(method || '').trim();
  if (!ARTIFACT_ALLOWED_METHODS.has(cleanMethod)) {
    const err = new Error(`Artifact session method '${cleanMethod}' is not allowed from node_repl.`);
    err.code = 'ERR_FORBIDDEN';
    return Promise.reject(err);
  }
  const clampedTimeout = Math.max(100, Math.min(120000, Number.isFinite(Number(timeoutMs)) ? Math.floor(Number(timeoutMs)) : ARTIFACT_DEFAULT_TIMEOUT_MS));
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const socket = net.createConnection(artifactSessionConfig.socketPath);
    let buffer = Buffer.alloc(0);
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.end(); } catch {}
      try { socket.destroy(); } catch {}
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      const err = new Error(`Artifact session RPC '${cleanMethod}' timed out after ${clampedTimeout}ms.`);
      err.code = 'ERR_TIMEOUT';
      finish(err);
    }, clampedTimeout);
    timer.unref?.();
    socket.once('error', err => finish(err));
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > ARTIFACT_MAX_FRAME_BYTES) {
        const err = new Error('Artifact session host response exceeded 8 MiB frame limit.');
        err.code = 'ERR_FRAME_TOO_LARGE';
        finish(err);
        return;
      }
      const nl = buffer.indexOf(0x0a);
      if (nl === -1) return;
      const line = buffer.subarray(0, nl).toString('utf8').trim();
      try {
        const msg = JSON.parse(line);
        if (msg && msg.ok) {
          finish(null, msg.result);
        } else {
          const err = new Error(msg?.error?.message || 'Artifact session RPC failed');
          err.code = msg?.error?.code || 'ERR_RPC';
          if (msg?.error?.details !== undefined) err.details = msg.error.details;
          finish(err);
        }
      } catch (parseErr) {
        finish(parseErr);
      }
    });
    socket.once('close', () => {
      if (!settled) {
        const err = new Error('Artifact session host closed connection before replying.');
        err.code = 'ERR_CONNECTION_CLOSED';
        finish(err);
      }
    });
    socket.once('connect', () => {
      const payload = {
        id,
        token: artifactSessionConfig.token,
        ...(artifactSessionConfig.generation ? { generation: artifactSessionConfig.generation } : {}),
        method: cleanMethod,
        params: params && typeof params === 'object' ? params : {},
      };
      socket.write(JSON.stringify(payload) + '\n');
    });
  });
}

const workerSource = String.raw`
(async () => {
const { parentPort, workerData } = require('node:worker_threads');
const { createRequire, isBuiltin } = require('node:module');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const os = require('node:os');
const util = require('node:util');
const vm = require('node:vm');
const { AsyncLocalStorage } = require('node:async_hooks');
const acorn = require('internal/deps/acorn/acorn/dist/acorn');
const fs = require('node:fs');
const cwd = process.cwd();
const moduleDirs = [...workerData.moduleDirs];
const executions = new AsyncLocalStorage();
const emit = item => {
  const call = executions.getStore();
  if (!call) throw new Error('nodeRepl output requires a js execution');
  parentPort.postMessage({ kind: call.completed ? 'late_output' : 'output', id: call.id, requestId: call.requestId, requestMeta: call.meta, item });
};
const BLOCKED_MODULES = new Set(['process', 'node:process', 'module', 'node:module', 'inspector', 'node:inspector']);
function pickExportTarget(entry) {
  if (typeof entry === 'string') return entry;
  if (Array.isArray(entry)) {
    for (const item of entry) { const picked = pickExportTarget(item); if (picked) return picked; }
    return null;
  }
  if (entry && typeof entry === 'object') {
    for (const cond of ['import', 'node', 'default']) {
      if (Object.prototype.hasOwnProperty.call(entry, cond)) {
        const picked = pickExportTarget(entry[cond]);
        if (picked) return picked;
      }
    }
  }
  return null;
}
function resolveEsmPackage(baseDir, specifier) {
  const parts = specifier.split('/');
  const pkgName = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  const subpath = specifier.slice(pkgName.length);
  const subKey = subpath ? '.' + subpath : '.';
  const candidates = [];
  let dir = path.resolve(baseDir);
  while (true) {
    candidates.push(path.basename(dir) === 'node_modules' ? path.join(dir, pkgName) : path.join(dir, 'node_modules', pkgName));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const pkgDir of candidates) {
    const pkgJson = path.join(pkgDir, 'package.json');
    if (!fs.existsSync(pkgJson)) continue;
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(pkgJson, 'utf8')); } catch { continue; }
    let rel = null;
    if (pkg.exports != null) {
      if (typeof pkg.exports === 'string' && subKey === '.') rel = pkg.exports;
      else if (typeof pkg.exports === 'object') {
        const keys = Object.keys(pkg.exports);
        const isCondMap = keys.length > 0 && !keys.some(k => k.startsWith('.'));
        if (isCondMap && subKey === '.') rel = pickExportTarget(pkg.exports);
        else if (Object.prototype.hasOwnProperty.call(pkg.exports, subKey)) rel = pickExportTarget(pkg.exports[subKey]);
        else {
          for (const k of keys) {
            if (!k.includes('*')) continue;
            const [pre, post] = k.split('*');
            if (subKey.startsWith(pre) && subKey.endsWith(post) && subKey.length >= pre.length + post.length) {
              const star = subKey.slice(pre.length, subKey.length - post.length);
              const target = pickExportTarget(pkg.exports[k]);
              if (target) { rel = target.replace('*', star); break; }
            }
          }
        }
      }
    } else if (subKey === '.' && (pkg.module || pkg.main)) {
      rel = pkg.module || pkg.main;
    } else if (subpath) {
      rel = '.' + subpath;
    }
    if (rel) {
      const full = path.resolve(pkgDir, rel);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}
async function importModule(specifier, options) {
  if (typeof specifier !== 'string' || !specifier.trim()) throw new TypeError('import() requires a non-empty module specifier');
  const norm = specifier.trim();
  if (BLOCKED_MODULES.has(norm) || /^(?:node:)?internal(?:\/|$)/i.test(norm) || /^(?:data|blob):/i.test(norm)) {
    throw new Error(norm + ' is unavailable in node_repl');
  }
  if (isBuiltin(norm) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(norm)) return import(norm, options);
  if (norm.startsWith('.') || path.isAbsolute(norm)) return import(pathToFileURL(path.resolve(cwd, norm)).href, options);
  const searchDirs = [cwd, ...moduleDirs];
  let missing;
  for (const dir of searchDirs) {
    const resolver = createRequire(path.join(dir, '__node_repl__.cjs'));
    try {
      const resolved = resolver.resolve(norm);
      return import(pathToFileURL(resolved).href, options);
    } catch (error) {
      if (error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
        const esmResolved = resolveEsmPackage(dir, norm);
        if (esmResolved) return import(pathToFileURL(esmResolved).href, options);
        missing = error;
        continue;
      }
      if (error.code === 'MODULE_NOT_FOUND') {
        const esmResolved = resolveEsmPackage(dir, norm);
        if (esmResolved) return import(pathToFileURL(esmResolved).href, options);
        missing = error;
        continue;
      }
      throw error;
    }
  }
  throw missing || new Error('Cannot find module ' + norm);
}
function prepare(code, callId) {
  const tree = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script', allowAwaitOutsideFunction: true });
  // Keep the hashbang and the complete directive prologue in their original
  // positions so entering the request context cannot disable strict mode.
  let enterAt = code.startsWith('#!') ? (code.indexOf('\n') < 0 ? code.length : code.indexOf('\n') + 1) : 0;
  for (const statement of tree.body) {
    if (statement.directive === undefined) break;
    enterAt = statement.end;
  }
  const starts = [];
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (value.type === 'ImportExpression') starts.push(value.start);
    for (const member of Object.values(value)) {
      if (Array.isArray(member)) member.forEach(visit);
      else if (member && typeof member === 'object') visit(member);
    }
  }
  visit(tree);
  for (const start of starts.sort((a,b) => b-a)) code = code.slice(0,start) + '__minicodeNodeImport' + code.slice(start+6);
  return code.slice(0, enterAt) + '\n;await __minicodeNodeEnter(' + callId + ');\n' + code.slice(enterAt);
}
const nodeRepl = {
  cwd, homeDir: os.homedir(), tmpDir: os.tmpdir(),
  get requestMeta() { return executions.getStore()?.meta || {}; },
  write(value) { emit({ type: 'text', text: typeof value === 'string' ? value : util.inspect(value, { colors: false, depth: null }) }); },
  async emitImage(image) {
    let mime, data;
    if (typeof image === 'string') {
      const match = /^data:(image\/[^;,]+);base64,([\s\S]+)$/.exec(image);
      if (!match) throw new TypeError('emitImage expects an image data URL or {bytes, mimeType}');
      [,mime,data] = match;
    } else {
      mime = image.mimeType;
      data = image.bytes !== undefined ? Buffer.from(image.bytes).toString('base64') : image.data;
      if (typeof mime !== 'string' || !mime.startsWith('image/') || typeof data !== 'string') throw new TypeError('emitImage expects image bytes and mimeType');
    }
    emit({ type: 'image', data, mimeType: mime,
      ...(image?.detail ? { _meta: { 'codex/imageDetail': image.detail } } : {}) });
  },
};
const userConsole = Object.freeze({ log: (...args) => nodeRepl.write(util.format(...args)),
  info: (...args) => nodeRepl.write(util.format(...args)), warn: (...args) => nodeRepl.write(util.format(...args)),
  error: (...args) => nodeRepl.write(util.format(...args)), debug: (...args) => nodeRepl.write(util.format(...args)) });
const calls = new Map();
let artifactSequence = 0;
const artifactCalls = new Map();
parentPort.on('message', reply => {
  if (reply.kind !== 'artifact_reply') return;
  const waiter = artifactCalls.get(reply.id);
  if (!waiter) return;
  artifactCalls.delete(reply.id);
  if (reply.error) {
    const err = new Error(reply.error);
    if (reply.code) err.code = reply.code;
    if (reply.details !== undefined) err.details = reply.details;
    waiter.reject(err);
  } else {
    waiter.resolve(reply.result);
  }
});
function callArtifactHost(method, params = {}, timeoutMs) {
  return new Promise((resolve, reject) => {
    const call = executions.getStore();
    if (!call || call.completed) {
      reject(new Error('artifactSession requires its original active js execution'));
      return;
    }
    const id = ++artifactSequence;
    artifactCalls.set(id, { resolve, reject });
    parentPort.postMessage({
      kind: 'artifact_request',
      id,
      method,
      params: params && typeof params === 'object' ? params : {},
      timeoutMs,
      executionId: call.id,
      requestId: call.requestId,
    });
  });
}
function createWorkbookHelper(getSession, queueOp) {
  const resolveSheetId = (sheetId) => {
    if (typeof sheetId === 'string' && sheetId.trim()) return sheetId.trim();
    const state = getSession()?.state;
    return state?.activeSheetId || state?.sheets?.[0]?.id || 'sheet-1';
  };
  const cellOptions = (options) => typeof options === 'string' ? { sheetId: options } : (options || {});
  // Leave an omitted target for the host to resolve as it applies the batch.
  const cellSheetTarget = ({ sheetId, sheetName }) => {
    if (sheetId !== undefined) return { sheetId: typeof sheetId === 'string' ? sheetId.trim() : sheetId };
    return sheetName !== undefined ? { sheetName } : {};
  };
  return {
    get sheets() { return getSession()?.state?.sheets || []; },
    get activeSheetId() { return getSession()?.state?.activeSheetId || null; },
    getSheet(idOrName) {
      const sheets = getSession()?.state?.sheets || [];
      if (!idOrName) return sheets.find(s => s.id === getSession()?.state?.activeSheetId) || sheets[0] || null;
      return sheets.find(s => s.id === idOrName) || sheets.find(s => s.name === idOrName) || null;
    },
    addSheet(name, sheetId) {
      return queueOp({ type: 'sheet.add', ...(name ? { name } : {}), ...(sheetId ? { sheetId } : {}) });
    },
    renameSheet(sheetId, name) {
      return queueOp({ type: 'sheet.rename', sheetId: resolveSheetId(sheetId), name });
    },
    deleteSheet(sheetId) {
      return queueOp({ type: 'sheet.delete', sheetId: resolveSheetId(sheetId) });
    },
    reorderSheets(order) {
      return queueOp({ type: 'sheet.reorder', order });
    },
    setCell(cell, valueOrFormula, options = {}) {
      const opts = cellOptions(options);
      const isFormula = typeof valueOrFormula === 'string' && valueOrFormula.trim().startsWith('=');
      return queueOp({
        type: 'cell.set',
        ...cellSheetTarget(opts),
        cell,
        ...(isFormula ? { formula: valueOrFormula.trim() } : { value: valueOrFormula }),
        ...(opts.formula ? { formula: opts.formula } : {}),
        ...(opts.style ? { style: opts.style } : {}),
      });
    },
    setFormula(cell, formula, options = {}) {
      const opts = cellOptions(options);
      const normalized = typeof formula === 'string' && !formula.trim().startsWith('=') ? '=' + formula.trim() : formula;
      return queueOp({
        type: 'cell.set',
        ...cellSheetTarget(opts),
        cell,
        formula: normalized,
        ...(opts.style ? { style: opts.style } : {}),
      });
    },
    clearCell(cell, options) {
      return queueOp({ type: 'cell.clear', ...cellSheetTarget(cellOptions(options)), cell });
    },
    styleCell(cell, style, options) {
      return queueOp({ type: 'cell.style', ...cellSheetTarget(cellOptions(options)), cell, style });
    },
    upsertChart(chart, sheetId) {
      return queueOp({ type: 'chart.upsert', sheetId: resolveSheetId(sheetId), chart });
    },
    deleteChart(chartId, sheetId) {
      return queueOp({ type: 'chart.delete', sheetId: resolveSheetId(sheetId), chartId });
    },
    upsertObject(object, sheetId) {
      return queueOp({ type: 'object.upsert', sheetId: resolveSheetId(sheetId), object });
    },
    deleteObject(objectId, sheetId) {
      return queueOp({ type: 'object.delete', sheetId: resolveSheetId(sheetId), objectId });
    },
  };
}
function createPresentationHelper(getSession, queueOp) {
  const resolveSlideId = (slideId) => {
    if (typeof slideId === 'string' && slideId.trim()) return slideId.trim();
    const state = getSession()?.state;
    return state?.activeSlideId || state?.slides?.[0]?.id || 'slide-1';
  };
  return {
    get slides() { return getSession()?.state?.slides || []; },
    get activeSlideId() { return getSession()?.state?.activeSlideId || null; },
    getSlide(slideId) {
      const slides = getSession()?.state?.slides || [];
      if (!slideId) return slides.find(s => s.id === getSession()?.state?.activeSlideId) || slides[0] || null;
      return slides.find(s => s.id === slideId) || null;
    },
    addSlide(options = {}) {
      return queueOp({ type: 'slide.add', ...(options && typeof options === 'object' ? options : {}) });
    },
    deleteSlide(slideId) {
      return queueOp({ type: 'slide.delete', slideId: resolveSlideId(slideId) });
    },
    reorderSlides(order) {
      return queueOp({ type: 'slide.reorder', order });
    },
    setSpeakerNotes(slideId, speakerNotes) {
      return queueOp({ type: 'slide.setSpeakerNotes', slideId: resolveSlideId(slideId), speakerNotes });
    },
    updateBackground(slideId, background) {
      return queueOp({ type: 'slide.updateBackground', slideId: resolveSlideId(slideId), background });
    },
    upsertElement(slideId, element) {
      return queueOp({ type: 'element.upsert', slideId: resolveSlideId(slideId), element });
    },
    deleteElement(slideId, elementId) {
      return queueOp({ type: 'element.delete', slideId: resolveSlideId(slideId), elementId });
    },
  };
}
function createDocumentHelper(getSession, queueOp) {
  return {
    get blocks() { return getSession()?.state?.blocks || []; },
    upsertBlock(block) {
      return queueOp({ type: 'block.upsert', ...(block && typeof block === 'object' ? block : { text: String(block ?? '') }) });
    },
  };
}
const rawArtifactSession = Object.freeze({
  get available() { return Boolean(workerData.artifactSessionAvailable); },
  ping() { return callArtifactHost('host.ping', {}); },
  list() { return callArtifactHost('session.list', {}); },
  get(sessionId) { return callArtifactHost('session.get', { sessionId }); },
  applyOps(sessionId, ops, options = {}) {
    return callArtifactHost('session.applyOps', {
      sessionId,
      ops,
      ...(options?.actorId ? { actorId: options.actorId } : {}),
      ...(Number.isInteger(options?.baseLamport) ? { baseLamport: options.baseLamport } : {}),
    });
  },
  export(sessionId, format) {
    return callArtifactHost('session.export', { sessionId, ...(format ? { format } : {}) });
  },
  markSaved(sessionId) { return callArtifactHost('session.markSaved', { sessionId }); },
  retrySync(sessionId) { return callArtifactHost('session.retrySync', { sessionId }); },
  async run(callback, options = {}) {
    if (typeof callback !== 'function') {
      throw new TypeError('artifactSession.run(fn, options) requires a callback function');
    }
    const opts = options && typeof options === 'object' ? options : {};
    const requestedType = typeof opts.artifactType === 'string' && opts.artifactType.trim()
      ? opts.artifactType.trim().toLowerCase()
      : null;
    let targetId = typeof opts.sessionId === 'string' && opts.sessionId.trim()
      ? opts.sessionId.trim()
      : null;
    if (!targetId) {
      const meta = executions.getStore()?.meta || {};
      if (typeof meta.artifactSessionId === 'string' && meta.artifactSessionId.trim()) {
        targetId = meta.artifactSessionId.trim();
      }
    }
    let currentSession;
    if (targetId) {
      currentSession = await callArtifactHost('session.get', { sessionId: targetId });
      if (requestedType && currentSession.artifactType !== requestedType) {
        const err = new Error('Artifact session ' + JSON.stringify(targetId) + ' is ' + JSON.stringify(currentSession.artifactType) + ', expected ' + JSON.stringify(requestedType) + '.');
        err.code = 'ERR_INVALID_ARTIFACT_TYPE';
        throw err;
      }
    } else {
      const listed = await callArtifactHost('session.list', {});
      const candidates = requestedType
        ? listed.filter(item => item.artifactType === requestedType)
        : listed;
      if (candidates.length === 0) {
        const err = new Error(requestedType
          ? 'No active ' + JSON.stringify(requestedType) + ' artifact session is open.'
          : 'No active artifact session is open.');
        err.code = 'ERR_SESSION_NOT_FOUND';
        throw err;
      }
      if (candidates.length > 1) {
        const err = new Error('Multiple active artifact sessions found (' + candidates.map(c => c.sessionId).join(', ') + '); pass { sessionId } explicitly.');
        err.code = 'ERR_AMBIGUOUS_SESSION';
        throw err;
      }
      currentSession = await callArtifactHost('session.get', { sessionId: candidates[0].sessionId });
    }
    const queuedOps = [];
    let appliedCount = 0;
    let lastPatch = null;
    let pendingFlush = null;
    const queueOp = (op) => {
      queuedOps.push(op);
      return op;
    };
    const flush = async () => {
      while (pendingFlush) await pendingFlush;
      if (queuedOps.length === 0) return null;
      const batch = queuedOps.splice(0, queuedOps.length);
      pendingFlush = callArtifactHost('session.applyOps', {
        sessionId: currentSession.sessionId,
        ops: batch,
        actorId: typeof opts.actorId === 'string' && opts.actorId.trim() ? opts.actorId.trim() : 'mcp:node_repl',
      }).then(patch => {
        if (patch?.snapshot) currentSession = patch.snapshot;
        appliedCount += batch.length;
        lastPatch = patch;
        return patch;
      }).finally(() => {
        pendingFlush = null;
      });
      return pendingFlush;
    };
    const getSession = () => currentSession;
    const ctx = {
      get session() { return currentSession; },
      get state() { return currentSession.state; },
      ops: queuedOps,
      queueOp,
      flush,
      exportSession: (format) => callArtifactHost('session.export', { sessionId: currentSession.sessionId, ...(format ? { format } : {}) }),
      markSaved: async () => {
        await flush();
        const saved = await callArtifactHost('session.markSaved', {
          sessionId: currentSession.sessionId,
          expectedRevision: currentSession.revision,
        });
        // The receipt omits state and describes the revision that was written.
        if (currentSession.revision === saved.revision) currentSession = { ...currentSession, ...saved };
        return saved;
      },
      retrySync: async () => {
        currentSession = await callArtifactHost('session.retrySync', { sessionId: currentSession.sessionId });
        return currentSession;
      },
      addAnnotation: (target, comment, author) => queueOp({
        type: 'annotation.add',
        target,
        comment,
        ...(author ? { author } : {}),
      }),
      resolveAnnotation: (id, resolved = true) => queueOp({ type: 'annotation.resolve', id, resolved }),
    };
    if (currentSession.artifactType === 'spreadsheet') {
      ctx.workbook = createWorkbookHelper(getSession, queueOp);
    } else if (currentSession.artifactType === 'presentation') {
      ctx.presentation = createPresentationHelper(getSession, queueOp);
    } else {
      ctx.document = createDocumentHelper(getSession, queueOp);
    }
    const callbackResult = await callback(ctx);
    if (opts.autoFlush !== false) {
      await flush();
    }
    return {
      sessionId: currentSession.sessionId,
      artifactType: currentSession.artifactType,
      revision: currentSession.revision,
      dirty: currentSession.dirty,
      appliedCount,
      session: currentSession,
      patch: lastPatch,
      result: callbackResult,
    };
  },
});
const rawGlobals = { nodeRepl: Object.freeze(nodeRepl), artifactSession: rawArtifactSession, console: userConsole, __minicodeNodeImport: importModule,
  __minicodeNodeEnter: id => {
    executions.enterWith(calls.get(id));
    // Let Runtime.evaluate register its awaited execution before user code can
    // occupy the thread, so Inspector can dispatch terminateExecution as well.
    return new Promise(resolve => setImmediate(resolve));
  } };
const globals = {};
const context = vm.createContext(globals, { name: 'MiniCode Node REPL' });
// Wrap injected host functions/constructors in VM-realm proxies so user code
// cannot reach the host Worker Function constructor (e.g. Buffer.constructor('return process')()).
const wrapHost = vm.runInContext(
  '(() => { const wrapped = new WeakMap(), raw = new WeakMap();'
  + ' const unwrap = v => { if (raw.has(v)) return raw.get(v); if (Array.isArray(v)) return v.map(unwrap);'
  + ' if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) { const out = {}; for (const k of Object.keys(v)) out[k] = unwrap(v[k]); return out; } return v; };'
  + ' function wrap(value) {'
  + ' if (value === null || (typeof value !== "function" && typeof value !== "object")) return value;'
  + ' if (raw.has(value)) return value;'
  + ' if (wrapped.has(value)) return wrapped.get(value);'
  + ' if (typeof value.then === "function") return Promise.resolve(value).then(wrap);'
  + ' if (typeof value === "function") {'
  + ' const proxy = new Proxy(function() {}, {'
  + ' apply(_t, thisArg, args) { return wrap(Reflect.apply(value, unwrap(thisArg), args.map(unwrap))); },'
  + ' construct(_t, args) { return wrap(Reflect.construct(value, args.map(unwrap))); },'
  + ' get(_t, prop) { if (prop === "constructor") return Function; const v = Reflect.get(value, prop); return typeof v === "function" ? wrap(v.bind(value)) : wrap(v); },'
  + ' getPrototypeOf() { return Function.prototype; },'
  + ' has(_t, prop) { return prop in value; },'
  + ' ownKeys() { return Reflect.ownKeys(value); },'
  + ' }); wrapped.set(value, proxy); raw.set(proxy, value); return proxy; }'
  + ' const target = Array.isArray(value) ? [] : {};'
  + ' const proxy = new Proxy(target, {'
  + ' get(_t, prop) { if (prop === "constructor") return Array.isArray(value) ? Array : Object; const v = Reflect.get(value, prop); return typeof v === "function" ? wrap(v.bind(value)) : wrap(v); },'
  + ' set(_t, prop, v) { return Reflect.set(value, prop, unwrap(v)); },'
  + ' getPrototypeOf() { return Array.isArray(value) ? Array.prototype : Object.prototype; },'
  + ' has(_t, prop) { return prop in value; },'
  + ' ownKeys() { return Reflect.ownKeys(value); },'
  + ' getOwnPropertyDescriptor(_t, prop) { const d = Reflect.getOwnPropertyDescriptor(value, prop); if (!d) return undefined; return { configurable: true, enumerable: d.enumerable, writable: d.writable, value: typeof d.value === "function" ? wrap(d.value.bind(value)) : wrap(Reflect.get(value, prop)) }; },'
  + ' }); wrapped.set(value, proxy); raw.set(proxy, value); return proxy; } return wrap; })()',
  context,
);
for (const [k, v] of Object.entries(rawGlobals)) globals[k] = wrapHost(v);
for (const name of ['Buffer','URL','URLSearchParams','TextEncoder','TextDecoder','Blob','fetch','FormData','Headers','Request','Response',
    'AbortController','AbortSignal','setTimeout','clearTimeout','setInterval','clearInterval','setImmediate','clearImmediate',
    'queueMicrotask','structuredClone','atob','btoa','crypto']) globals[name] = wrapHost(globalThis[name]);
if (workerData.extension) {
  const { createCuaApi } = await import(workerData.extension.apiModule);
  let nativeSequence = 0;
  const nativeCalls = new Map();
  parentPort.on('message', reply => {
    if (reply.kind !== 'native_reply') return;
    const waiter = nativeCalls.get(reply.id);
    nativeCalls.delete(reply.id);
    if (reply.error) waiter.reject(new Error(reply.error)); else waiter.resolve(reply.result);
  });
  globals.cua = createCuaApi((method, args, service = 'computer') => new Promise((resolve, reject) => {
    const call = executions.getStore(), id = ++nativeSequence;
    if (!call || call.completed) throw new Error('Computer Use requires its original active js execution');
    nativeCalls.set(id, { resolve, reject });
    parentPort.postMessage({ kind: 'native_request', id, service, method, args, executionId: call.id, requestId: call.requestId });
  }), nodeRepl, workerData.extension.implementation, workerData.extension.enabledSurfaces);
}
// Inspector stores an execution-context ID, not a strong reference to this
// object. Keep the VM alive for the worker's lifetime, including idle periods.
globalThis.__minicodeNodeContext = context;
vm.runInContext('globalThis.global = globalThis', context);
process.on('uncaughtExceptionMonitor', error => {
  const call = executions.getStore();
  parentPort.postMessage({ kind: 'uncaught', requestId: call?.requestId, requestMeta: call?.meta,
    error: error.stack || String(error) });
});
parentPort.on('message', message => {
  if (message.kind === 'native_reply' || message.kind === 'artifact_reply') return;
  if (message.kind === 'retire') { process.exit(0); }
  if (message.kind === 'add_module_dir') { moduleDirs.push(message.path); return; }
  if (message.kind === 'finished') {
    calls.get(message.id).completed = true;
    calls.delete(message.id);
    parentPort.postMessage({ kind: 'finished', id: message.id });
    return;
  }
  const call = { id: message.id, requestId: message.requestId, meta: message.meta || {}, completed: false };
  calls.set(call.id, call);
  try {
    parentPort.postMessage({ kind: 'prepared', id: call.id, expression: prepare(message.code, call.id) });
  } catch (error) {
    call.completed = true;
    calls.delete(call.id);
    parentPort.postMessage({ kind: 'complete', id: call.id, error: error.stack || String(error) });
  }
});
parentPort.postMessage({ kind: 'ready' });
})().catch(error => { throw error; });
`;

const moduleDirs = [];
let worker, resetting, generation = 0, sequence = 0, queue = Promise.resolve();
const pending = new Map(), requests = new Map(), hostRequests = new Map();
let hostSequence = 0, hostChannelClosed = false;
const debuggerSession = new Session(); debuggerSession.connect();
const kernels = new Map(), workerSessions = new Map(), commands = new Map();
let commandSequence = 0;
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const extension = globalThis.__minicodeNodeReplExtension?.({ send });
await extension?.initialize();
const text = value => ({ type: 'text', text: value });
const errorResult = message => ({ content: [text(message)], isError: true });
const logError = error => send({ jsonrpc: '2.0', method: 'notifications/message',
  params: { level: 'error', logger: 'node_repl', data: error.stack || String(error) } });
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function requestBrowserHost(current, message, execution) {
  const id = 'minicode-cua-host-' + (++hostSequence);
  const params = { service: 'browser', method: message.method, params: message.args,
    relatedRequestId: execution.requestId, executionId: message.executionId, kernelId: current.id };
  hostRequests.set(id, { id, params, kernel: current, execution, nativeId: message.id, finished: deferred(), cancelReason: null });
  send({ jsonrpc: '2.0', id, method: 'minicode/cua/host_request', params });
}
function acceptHostResponse(message) {
  const call = hostRequests.get(message.id);
  if (!call || message.method) return false;
  hostRequests.delete(message.id);
  if (!call.kernel.closed) {
    const active = pending.get(call.params.executionId) === call.execution;
    const error = call.cancelReason || message.error?.message || (!active ? 'Browser request no longer has its original active execution' : null);
    call.kernel.kernel.postMessage({ kind: 'native_reply', id: call.nativeId,
      ...(error ? { error } : { result: message.result }) });
  }
  call.finished.resolve();
  return true;
}
async function cancelBrowserHostRequests(current, reason, executionId) {
  const calls = [...hostRequests.values()].filter(call => call.kernel === current
    && (executionId === undefined || call.params.executionId === executionId));
  for (const call of calls) if (!call.cancelReason) {
    call.cancelReason = reason;
    send({ jsonrpc: '2.0', method: 'minicode/cua/host_cancel', params: { requestId: call.id,
      relatedRequestId: call.params.relatedRequestId, executionId: call.params.executionId, kernelId: current.id } });
  }
  await Promise.all(calls.map(call => call.finished.promise));
}
async function retireKernelResources(current, reason) {
  return await (current.retirement ||= (async () => {
    await cancelBrowserHostRequests(current, reason);
    await extension?.retireKernel(current.id);
  })());
}

debuggerSession.on('NodeWorker.attachedToWorker', ({params}) => {
  workerSessions.set(params.workerInfo.workerId, params.sessionId);
  kernels.get(params.workerInfo.workerId)?.attached.resolve(params.sessionId);
});
debuggerSession.on('NodeWorker.receivedMessageFromWorker', ({params}) => {
  const message = JSON.parse(params.message);
  if (message.id !== undefined) {
    const command = commands.get(message.id);
    if (command) {
      commands.delete(message.id);
      // Inspector can deliver this reply from a native interrupt callback.
      // Settle on the supervisor loop so await continuations get a checkpoint.
      setImmediate(() => {
        if (message.error) command.reject(new Error(message.error.message));
        else command.resolve(message.result);
      });
    }
    return;
  }
  if (message.method === 'Runtime.executionContextCreated' && message.params.context.name === 'MiniCode Node REPL') {
    const current = [...kernels.values()].find(item => workerSessions.get(item.id) === params.sessionId);
    current?.context.resolve(message.params.context.id);
  }
});
await new Promise((resolve, reject) => debuggerSession.post('NodeWorker.enable', { waitForDebuggerOnStart: false },
  error => error ? reject(error) : resolve()));
function postInspector(current, method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++commandSequence;
    commands.set(id, { kernel: current, resolve, reject });
    debuggerSession.post('NodeWorker.sendMessageToWorker', { sessionId: current.sessionId, message: JSON.stringify({ id, method, params }) }, error => {
      if (error) { commands.delete(id); reject(error); }
    });
  });
}
function createKernel() {
  // Node 22 exposes AsyncContextFrame through this flag; Node 24 enables it
  // by default and removes the flag. Keep ALS on that backend: interrupting
  // its older async_hooks backend leaves a native async-id stack unbalanced.
  const execArgv = ['--expose-internals'];
  if (process.allowedNodeEnvironmentFlags.has('--experimental-async-context-frame')) execArgv.push('--experimental-async-context-frame');
  const kernel = new Worker(workerSource, { eval: true, execArgv, workerData: { moduleDirs, extension: extension?.workerData, artifactSessionAvailable: Boolean(artifactSessionConfig) }, stdout: true, stderr: true });
  const current = { kernel, id: String(kernel.threadId), bootstrap: deferred(), attached: deferred(),
    context: deferred(), exited: deferred(), failure: null, closed: false };
  kernels.set(current.id, current);
  if (workerSessions.has(current.id)) current.attached.resolve(workerSessions.get(current.id));
  const enabled = Promise.all([current.bootstrap.promise, current.attached.promise]).then(([,sessionId]) => {
    current.sessionId = sessionId;
    return postInspector(current, 'Runtime.enable');
  });
  current.ready = Promise.all([enabled, current.context.promise]).then(([,context]) => context);
  kernel.on('message', message => {
    if (message.kind === 'artifact_request') {
      const execution = pending.get(message.executionId);
      if (!execution || execution.kernel !== current || execution.requestId !== message.requestId) {
        kernel.postMessage({ kind: 'artifact_reply', id: message.id, error: 'Artifact session request has no matching active parent execution', code: 'ERR_NO_ACTIVE_EXECUTION' });
        return;
      }
      sendArtifactSessionRpc(message.method, message.params, message.timeoutMs).then(
        result => { if (!current.closed) kernel.postMessage({ kind: 'artifact_reply', id: message.id, result }); },
        error => { if (!current.closed) kernel.postMessage({ kind: 'artifact_reply', id: message.id, error: error.message || String(error), code: error.code || 'ERR_RPC', details: error.details }); },
      );
      return;
    }
    if (message.kind === 'native_request') {
      const execution = pending.get(message.executionId);
      if (!extension || !execution || execution.kernel !== current || execution.requestId !== message.requestId) {
        kernel.postMessage({ kind: 'native_reply', id: message.id, error: 'Computer Use request has no matching active parent execution' });
        return;
      }
      if (message.service === 'browser') {
        if (!extension.workerData.enabledSurfaces.includes('browser') || !['setup', 'execute'].includes(message.method) || hostChannelClosed) {
          kernel.postMessage({ kind: 'native_reply', id: message.id, error: 'This CUA receiver has no matching browser host service' });
          return;
        }
        requestBrowserHost(current, message, execution);
        return;
      }
      if (message.service !== 'computer') {
        kernel.postMessage({ kind: 'native_reply', id: message.id, error: 'This CUA receiver has no matching native service' });
        return;
      }
      extension.request({ ...message, kernelId: current.id, requestId: execution.requestId,
        requestMeta: execution.requestMeta }, execution.signal).then(
        result => kernel.postMessage({ kind: 'native_reply', id: message.id, result }),
        error => kernel.postMessage({ kind: 'native_reply', id: message.id, error: error.message }));
      return;
    }
    if (message.kind === 'ready') { current.bootstrap.resolve(); return; }
    if (message.kind === 'late_output' || message.kind === 'uncaught') {
      send({ jsonrpc: '2.0', method: 'notifications/message', params: { level: message.kind === 'uncaught' ? 'error' : 'info', logger: 'node_repl',
        data: { requestId: message.requestId, requestMeta: message.requestMeta,
          content: message.kind === 'uncaught' ? [text(message.error)] : [message.item] } } });
      return;
    }
    const call = pending.get(message.id);
    if (!call || call.kernel !== current) return;
    if (message.kind === 'output') call.content.push(message.item);
    if (message.kind === 'prepared') {
      // Evaluation callbacks stay in the supervisor isolate. A Worker-local
      // Inspector Session can reenter JS inside V8's termination/disposal scope.
      postInspector(current, 'Runtime.evaluate', { expression: message.expression, contextId: call.context,
        replMode: true, awaitPromise: true, returnByValue: false }).then(result => {
        if (pending.get(message.id) !== call) return;
        const failure = result.exceptionDetails;
        call.error = failure ? failure.exception?.description || failure.text : null;
        kernel.postMessage({ kind: 'finished', id: message.id });
      }, error => {
        if (pending.get(message.id) !== call) return;
        call.error = error.stack || String(error);
        kernel.postMessage({ kind: 'finished', id: message.id });
      });
    }
    if (message.kind === 'complete' || message.kind === 'finished') {
      const finish = () => {
        if (pending.get(message.id) !== call) return;
        pending.delete(message.id);
        const error = message.kind === 'complete' ? message.error : call.error;
        call.resolve({ content: [...call.content, ...(error ? [text(error)] : [])], isError: Boolean(error) });
      };
      if ([...hostRequests.values()].some(host => host.kernel === current && host.params.executionId === message.id)) {
        cancelBrowserHostRequests(current, 'JavaScript execution completed before awaiting its browser request', message.id).then(finish, error => {
          if (pending.get(message.id) === call) { pending.delete(message.id); call.reject(error); }
        });
      } else finish();
    }
  });
  kernel.on('error', error => { current.failure = error; logError(error); });
  kernel.once('exit', code => {
    current.closed = true;
    const error = current.failure || new Error('Node kernel exited before execution completed (code ' + code + ')');
    current.bootstrap.reject(error);
    current.attached.reject(error);
    current.context.reject(error);
    for (const [id, command] of commands) if (command.kernel === current) { commands.delete(id); command.reject(error); }
    workerSessions.delete(current.id);
    kernels.delete(current.id);
    current.exited.resolve(code);
    const finish = failure => {
      for (const [id, call] of pending) if (call.kernel === current) { pending.delete(id); call.reject(failure); }
      if (worker === current) worker = undefined;
    };
    void retireKernelResources(current, 'The original CUA kernel exited').then(() => finish(error), failure => {
      logError(failure); finish(failure);
    });
  });
  kernel.stdout.on('data', chunk => send({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: chunk.toString() } }));
  kernel.stderr.on('data', chunk => send({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'warning', data: chunk.toString() } }));
  return current;
}
const INTERRUPT_TIMEOUT_MS = 1500;
function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' timed out after ' + ms + ' ms')), ms);
      timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}
async function interruptKernel(previous) {
  let forced = false;
  if (!previous.closed) {
    try {
      await withTimeout(previous.ready, INTERRUPT_TIMEOUT_MS, 'Kernel bootstrap');
      await withTimeout(postInspector(previous, 'Runtime.terminateExecution'), INTERRUPT_TIMEOUT_MS, 'Runtime.terminateExecution');
      await withTimeout(postInspector(previous, 'Runtime.disable'), INTERRUPT_TIMEOUT_MS, 'Runtime.disable');
      // Both Inspector replies precede the Worker's own exit turn. Reset completes
      // only after the native Worker exit event, before another kernel is admitted.
      previous.kernel.postMessage({ kind: 'retire' });
      await withTimeout(previous.exited.promise, INTERRUPT_TIMEOUT_MS, 'Kernel retirement');
    } catch {
      forced = true;
      if (!previous.closed) {
        try { await withTimeout(previous.kernel.terminate(), INTERRUPT_TIMEOUT_MS, 'Kernel terminate'); } catch {}
      }
      try { await withTimeout(previous.exited.promise, INTERRUPT_TIMEOUT_MS, 'Kernel exit'); } catch {}
    }
  }
  const code = previous.closed ? await previous.exited.promise : 0;
  if (!forced && (previous.failure || code !== 0)) throw previous.failure || new Error('Node kernel retirement exited with code ' + code);
}
async function resetKernel(reason) {
  generation++;
  if (resetting) return resetting;
  const previous = worker; worker = undefined;
  const interrupted = [...pending.values()]; pending.clear();
  resetting = (async () => {
    try {
      if (previous) await retireKernelResources(previous, reason);
      if (previous) await interruptKernel(previous);
      for (const call of interrupted) call.resolve({ content: [...call.content, text(reason)], isError: true });
    } catch (error) { for (const call of interrupted) call.reject(error); throw error; }
  })();
  try { await resetting; } finally { resetting = undefined; }
}
async function execute(request, signal, expectedGeneration) {
  const params = request.params.arguments || {}, timeout = params.timeout_ms ?? 30000;
  if (typeof params.code !== 'string' || !Number.isSafeInteger(timeout) || timeout <= 0) return errorResult('js requires code and a positive integer timeout_ms');
  if (resetting) await resetting;
  if (worker?.closed) {
    const previous = worker;
    await retireKernelResources(previous, 'The original CUA kernel exited');
    if (worker === previous) worker = undefined;
  }
  if (expectedGeneration !== generation) return errorResult('Kernel was reset before this queued execution.');
  if (signal.aborted) return errorResult('JavaScript execution cancelled before start');
  const current = worker ||= createKernel(), id = ++sequence;
  let timer;
  const cancel = () => { void resetKernel('JavaScript execution cancelled; the kernel was reset.').catch(logError); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await new Promise((resolve, reject) => {
      // Register against this concrete kernel before awaiting its bootstrap;
      // an immediate reset must still own and settle the original request.
      const call = { kernel: current, resolve, reject, content: [], requestId: request.id,
        requestMeta: request.params._meta || {}, signal }; pending.set(id, call);
      current.ready.then(context => {
        if (pending.get(id) !== call) return;
        call.context = context;
        timer = setTimeout(() => { void resetKernel('JavaScript execution exceeded ' + timeout + ' ms; the kernel was reset.').catch(logError); }, timeout);
        current.kernel.postMessage({ id, requestId: call.requestId, code: params.code, meta: call.requestMeta });
      }, error => { if (pending.get(id) === call) { pending.delete(id); reject(error); } });
    });
  } finally { clearTimeout(timer); signal.removeEventListener('abort', cancel); }
}
const { instructions: common = '', tools = [] } = /*__MINICODE_NODE_REPL_CATALOG__*/ {};
const TURN_ENDED_CLEANUP_TIMEOUT_MS = 500;
async function handleTurnEnded(rawArgs) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const hookEventName = typeof args.hook_event_name === 'string' && args.hook_event_name.trim()
    ? args.hook_event_name.trim()
    : 'Stop';
  const sessionId = typeof args.session_id === 'string' && args.session_id.trim()
    ? args.session_id.trim()
    : null;
  const turnId = typeof args.turn_id === 'string' && args.turn_id.trim()
    ? args.turn_id.trim()
    : null;
  const reason = `Turn ended (${hookEventName}); releasing pending browser control requests.`;

  if (resetting) {
    try { await resetting; } catch {}
  }

  const currentWorker = worker && !worker.closed ? worker : null;
  const kernelId = currentWorker?.id ?? null;
  const danglingCalls = [...hostRequests.values()];
  let releasedBrowserRequests = 0;

  if (danglingCalls.length > 0) {
    const affectedKernels = [...new Set(danglingCalls.map(call => call.kernel))];
    try {
      await withTimeout(
        Promise.all(affectedKernels.map(k => cancelBrowserHostRequests(k, reason))),
        TURN_ENDED_CLEANUP_TIMEOUT_MS,
        'turn_ended browser request cancellation',
      );
      releasedBrowserRequests = danglingCalls.length;
    } catch {
      for (const call of danglingCalls) {
        if (hostRequests.delete(call.id)) {
          if (!call.kernel.closed) {
            call.kernel.kernel.postMessage({
              kind: 'native_reply',
              id: call.nativeId,
              error: call.cancelReason || reason,
            });
          }
          call.finished.resolve();
        }
      }
      releasedBrowserRequests = danglingCalls.length;
    }
  }

  let extensionNotified = false;
  if (typeof extension?.onTurnEnded === 'function') {
    await extension.onTurnEnded({
      hook_event_name: hookEventName,
      session_id: sessionId,
      turn_id: turnId,
      kernel_id: kernelId,
      released_browser_requests: releasedBrowserRequests,
    });
    extensionNotified = true;
  }

  const payload = {
    ok: true,
    ended: true,
    hook_event_name: hookEventName,
    session_id: sessionId,
    turn_id: turnId,
    hadActiveWorker: Boolean(currentWorker),
    kernelId,
    releasedBrowserRequests,
    extensionNotified,
  };
  send({
    jsonrpc: '2.0',
    method: 'notifications/message',
    params: {
      level: 'info',
      logger: 'node_repl',
      data: { event: 'turn_ended', ...payload },
    },
  });
  // Desktop 49173 node_repl returns "{}" for all three turn_ended events.
  // Text becomes hook stdout. The cleanup receipt is not a hook decision.
  return { content: [text('{}')], isError: false, structuredContent: payload };
}
async function handle(request) {
  const params = request && typeof request.params === 'object' && request.params !== null ? request.params : {};
  if (request.method === 'notifications/cancelled') {
    if (params.requestId !== undefined) requests.get(params.requestId)?.abort();
    return;
  }
  if (request.id === undefined) return;
  let result, cancelled = false;
  try {
    switch (request.method) {
      case 'initialize': result = { protocolVersion: params.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: extension?.name || 'MiniCode local Node companion', version: '1' }, instructions: extension?.instructions || common }; break;
      case 'ping': result = {}; break;
      case 'tools/list': {
        const extra = Array.isArray(extension?.extraTools) ? extension.extraTools : [];
        result = { tools: extra.length > 0 ? [...tools, ...extra] : tools };
        break;
      }
      case 'tools/call': {
        const name = params.name;
        if (typeof name !== 'string' || !name) {
          send({ jsonrpc: '2.0', id: request.id, error: { code: -32602, message: 'tools/call requires a non-empty tool name' } });
          return;
        }
        // Register synchronously before any await so back-to-back
        // notifications/cancelled frames cannot miss this request id.
        const controller = new AbortController();
        requests.set(request.id, controller);
        try {
          const extended = await extension?.callTool(name, params.arguments || {});
          if (controller.signal.aborted) break;
          if (extended !== undefined) { result = extended; break; }
          if (name === 'turn_ended') {
            result = await handleTurnEnded(params.arguments || {});
            break;
          }
          if (name === 'js_reset') { await resetKernel('JavaScript kernel reset by js_reset.'); result = { content: [text('JavaScript kernel reset.')] }; break; }
          if (name === 'js_add_node_module_dir') {
            const dir = params.arguments?.path;
            if (typeof dir !== 'string' || !path.isAbsolute(dir) || !(await stat(dir)).isDirectory()) throw new Error('path must be an absolute node_modules directory');
            if (!moduleDirs.includes(dir)) { moduleDirs.push(dir); worker?.kernel.postMessage({ kind: 'add_module_dir', path: dir }); }
            result = { content: [text('Added node_modules directory: ' + dir)] }; break;
          }
          if (name !== 'js') { result = errorResult('Unknown Node companion tool: ' + name); break; }
          const admittedGeneration = generation;
          const operation = queue.then(() => admittedGeneration === generation ? execute(request, controller.signal, admittedGeneration) : errorResult('Kernel was reset before this queued execution.'));
          queue = operation.then(() => {}, () => {});
          result = await operation;
        } catch (error) {
          result = errorResult(error.stack || String(error));
        } finally {
          cancelled = controller.signal.aborted;
          requests.delete(request.id);
        }
        break;
      }
      default: send({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Unsupported MCP method: ' + request.method } }); return;
    }
  } catch (error) {
    send({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: error.message || String(error) } });
    return;
  }
  if (!cancelled) send({ jsonrpc: '2.0', id: request.id, result });
}
let receivedLine = false;
let earlyExitLogged = false;
const logEarlyExit = (source, code = null) => {
  if (earlyExitLogged || receivedLine || process.env.CI !== 'true') return;
  earlyExitLogged = true;
  let stdinStat = null;
  try {
    const st = fstatSync(0);
    stdinStat = {
      fifo: st.isFIFO(),
      socket: st.isSocket(),
      char: st.isCharacterDevice(),
      file: st.isFile(),
      mode: st.mode,
    };
  } catch (err) {
    stdinStat = { error: err?.code || String(err) };
  }
  try {
    writeSync(
      2,
      `[node_repl] early ${source} before JSON-RPC line: code=${code} node=${process.version} stdin=${process.stdin?.constructor?.name} handle=${process.stdin?._handle?.constructor?.name ?? null} ended=${Boolean(process.stdin?.readableEnded)} destroyed=${Boolean(process.stdin?.destroyed)} stat=${JSON.stringify(stdinStat)}\n`,
    );
  } catch {}
};
process.once('exit', code => logEarlyExit('exit', code));
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', line => {
  if (!line || !line.trim()) return;
  receivedLine = true;
  let request;
  try { request = JSON.parse(line); }
  catch (error) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: ' + (error.message || String(error)) } });
    return;
  }
  if (!request || typeof request !== 'object') {
    send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
    return;
  }
  if (!acceptHostResponse(request) && !extension?.acceptResponse(request)) void handle(request);
});
lines.on('close', () => {
  logEarlyExit('stdin-close', 0);
  hostChannelClosed = true;
  // The executor transport now owns cancellation/cleanup. No reply can arrive
  // after its input channel closes, so release only these channel waiters.
  for (const call of hostRequests.values()) call.finished.resolve();
  hostRequests.clear();
  void resetKernel('Node companion closed.').catch(logError).finally(async () => {
    try { await extension?.close(); } catch (error) { logError(error); }
    process.exit(0);
  });
});
