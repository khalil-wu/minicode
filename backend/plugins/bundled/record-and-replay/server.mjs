#!/usr/bin/env node
/**
 * MiniCode Record & Replay local stdio MCP Server (`event-stream`).
 *
 * Implements:
 * - `event_stream_start` (single active recording lock, 30-min / 1800s max duration cap)
 * - `event_stream_status` (live/historical status & event count without dumping raw events)
 * - `event_stream_stop` (stops or cancels session with `recording_controls_cancelled` support)
 *
 * Persists recordings under `${MINICODE_HOME:-~/.minicode}/recordings/<session-id>/`
 * containing `session.json` and `events.jsonl`. Never returns raw `events.jsonl` contents
 * inline over MCP.
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_NAME = 'event-stream';
const SERVER_VERSION = '1.0.0';
const MAX_DURATION_SECONDS = 1800; // 30 minutes
const DEFAULT_DURATION_SECONDS = 1800;

const SENSITIVE_PATTERNS = [
  /\b(?:sk|pk)-[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\b\d{3}-\d{2}-\d{4}\b/g,
  /(password|passwd|secret|api[_-]?key|token|otp)\s*[:=]\s*\S+/gi,
];

function redactSensitiveText(input) {
  if (typeof input !== 'string' || !input) return input;
  let value = input;
  for (const pattern of SENSITIVE_PATTERNS) {
    value = value.replace(pattern, (match, key) => (key ? `${key}=[REDACTED]` : '[REDACTED]'));
  }
  return value;
}

function resolveStateHome() {
  const configured =
    process.env.MINICODE_HOME ||
    process.env.MINICODE_CONFIG_DIR ||
    process.env.CODEX_HOME;
  return configured ? path.resolve(configured) : path.join(os.homedir(), '.minicode');
}

function getRecordingsRoot() {
  return path.join(resolveStateHome(), 'recordings');
}

function getActiveLockPath() {
  return path.join(getRecordingsRoot(), 'active.json');
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function appendJsonlEvent(eventsPath, eventObj) {
  fs.mkdirSync(path.dirname(eventsPath), { recursive: true });
  fs.appendFileSync(eventsPath, JSON.stringify(eventObj) + '\n', { encoding: 'utf8', mode: 0o600 });
}

function countEventLines(eventsPath) {
  if (!fs.existsSync(eventsPath)) return { count: 0, bytes: 0 };
  const stat = fs.statSync(eventsPath);
  const raw = fs.readFileSync(eventsPath, 'utf8');
  const count = raw ? raw.split('\n').filter((line) => line.trim().length > 0).length : 0;
  return { count, bytes: stat.size };
}

function captureFrontmostAppAttribution() {
  if (process.platform !== 'darwin' || process.env.MINICODE_RECORDING_NO_OSASCRIPT === '1') {
    return Promise.resolve(null);
  }
  const script =
    'tell application "System Events"\n' +
    '  set frontApp to first application process whose frontmost is true\n' +
    '  set appName to name of frontApp\n' +
    '  set bundleId to ""\n' +
    '  try\n' +
    '    set bundleId to bundle identifier of frontApp\n' +
    '  end try\n' +
    '  set winTitle to ""\n' +
    '  try\n' +
    '    set winTitle to name of front window of frontApp\n' +
    '  end try\n' +
    '  return appName & "\t" & bundleId & "\t" & winTitle\n' +
    'end tell';
  return new Promise((resolve) => {
    execFile('osascript', ['-e', script], { timeout: 1500, encoding: 'utf8' }, (error, stdout) => {
      if (error || !stdout) {
        resolve(null);
        return;
      }
      const [appName = '', bundleId = '', windowTitle = ''] = stdout.trim().split('\t');
      if (!appName && !bundleId) {
        resolve(null);
        return;
      }
      resolve({
        appName: appName || null,
        bundleId: bundleId || null,
        windowTitle: redactSensitiveText(windowTitle) || null,
      });
    });
  });
}

function isValidSessionId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(value);
}

function loadAndReconcileActiveLock() {
  const lockPath = getActiveLockPath();
  const lock = readJsonIfExists(lockPath);
  if (!lock || typeof lock.sessionId !== 'string') {
    return null;
  }
  const sessionDir = path.join(getRecordingsRoot(), lock.sessionId);
  const metadataPath = path.join(sessionDir, 'session.json');
  const eventsPath = path.join(sessionDir, 'events.jsonl');
  const session = readJsonIfExists(metadataPath);
  if (!session || session.status !== 'recording') {
    try { fs.unlinkSync(lockPath); } catch {}
    return null;
  }

  const nowMs = Date.now();
  const expiresMs = Date.parse(session.expiresAt || '');
  if (Number.isFinite(expiresMs) && nowMs >= expiresMs) {
    const endedAt = new Date(expiresMs).toISOString();
    appendJsonlEvent(eventsPath, {
      timestamp: endedAt,
      type: 'session_ended',
      endReason: 'time_limit_reached',
    });
    const stats = countEventLines(eventsPath);
    const updated = {
      ...session,
      status: 'stopped',
      endedAt,
      endReason: 'time_limit_reached',
      eventCount: stats.count,
      eventsBytes: stats.bytes,
    };
    atomicWriteJson(metadataPath, updated);
    try { fs.unlinkSync(lockPath); } catch {}
    return null;
  }
  return { lock, session, metadataPath, eventsPath };
}

function buildPublicSessionSummary(session, { active }) {
  const stats = countEventLines(session.eventsPath);
  const nowMs = Date.now();
  const expiresMs = Date.parse(session.expiresAt || '');
  const remainingSeconds =
    active && Number.isFinite(expiresMs) ? Math.max(0, Math.ceil((expiresMs - nowMs) / 1000)) : 0;

  return {
    active,
    sessionId: session.sessionId,
    status: session.status,
    title: session.title || null,
    startedAt: session.startedAt,
    endedAt: session.endedAt || null,
    expiresAt: session.expiresAt,
    maxDurationSeconds: session.maxDurationSeconds,
    remainingSeconds,
    endReason: session.endReason || null,
    eventCount: stats.count,
    eventsBytes: stats.bytes,
    metadataPath: session.metadataPath,
    eventsPath: session.eventsPath,
  };
}

async function handleStart(args) {
  const activeState = loadAndReconcileActiveLock();
  if (activeState) {
    const summary = buildPublicSessionSummary(activeState.session, { active: true });
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: false,
            code: 'recording_already_active',
            message:
              'Another Record & Replay session is already in progress. Stop or use the active recording before starting a new one.',
            activeSession: summary,
          }),
        },
      ],
    };
  }

  let maxDurationSeconds = DEFAULT_DURATION_SECONDS;
  if (args.maxDurationSeconds !== undefined || args.max_duration_seconds !== undefined) {
    const rawDuration = Number(args.maxDurationSeconds ?? args.max_duration_seconds);
    if (!Number.isFinite(rawDuration) || rawDuration <= 0) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: false,
              code: 'invalid_duration',
              message: `maxDurationSeconds must be a positive number up to ${MAX_DURATION_SECONDS} seconds (30 minutes).`,
            }),
          },
        ],
      };
    }
    maxDurationSeconds = Math.min(MAX_DURATION_SECONDS, Math.round(rawDuration));
  }

  const recordingsRoot = getRecordingsRoot();
  fs.mkdirSync(recordingsRoot, { recursive: true });

  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const sessionId = `rec-${stamp}-${crypto.randomBytes(4).toString('hex')}`;
  const sessionDir = path.join(recordingsRoot, sessionId);
  const metadataPath = path.join(sessionDir, 'session.json');
  const eventsPath = path.join(sessionDir, 'events.jsonl');
  const lockPath = getActiveLockPath();

  const startedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + maxDurationSeconds * 1000).toISOString();
  const title =
    typeof args.title === 'string' && args.title.trim() ? redactSensitiveText(args.title.trim()) : null;
  const notes =
    typeof args.notes === 'string' && args.notes.trim() ? redactSensitiveText(args.notes.trim()) : null;

  // Enforce atomic exclusive lock creation to prevent concurrent starts.
  let lockFd;
  try {
    lockFd = fs.openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      const concurrent = loadAndReconcileActiveLock();
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: false,
              code: 'recording_already_active',
              message: 'Another Record & Replay session acquired the active recording lock.',
              activeSession: concurrent ? buildPublicSessionSummary(concurrent.session, { active: true }) : null,
            }),
          },
        ],
      };
    }
    throw error;
  }

  try {
    fs.mkdirSync(sessionDir, { recursive: true });
    const attribution = await captureFrontmostAppAttribution();
    const startEvent = {
      timestamp: startedAt,
      type: 'session_started',
      sessionId,
      title,
      ...(notes ? { notes } : {}),
      ...(attribution ? { app: attribution } : {}),
      platform: process.platform,
    };
    appendJsonlEvent(eventsPath, startEvent);
    const stats = countEventLines(eventsPath);

    const session = {
      version: 1,
      sessionId,
      status: 'recording',
      title,
      notes,
      platform: process.platform,
      startedAt,
      endedAt: null,
      expiresAt,
      maxDurationSeconds,
      endReason: null,
      eventCount: stats.count,
      eventsBytes: stats.bytes,
      metadataPath,
      eventsPath,
      redactionPolicy: 'sensitive-values-excluded-from-summaries-and-skills',
    };
    atomicWriteJson(metadataPath, session);
    fs.writeFileSync(
      lockFd,
      JSON.stringify({ sessionId, startedAt, expiresAt, metadataPath, eventsPath }, null, 2) + '\n',
      'utf8',
    );
    fs.closeSync(lockFd);
    lockFd = undefined;

    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: true,
            ...buildPublicSessionSummary(session, { active: true }),
            notice:
              `Recording started (time limit: ${Math.floor(maxDurationSeconds / 60)} minutes / ${maxDurationSeconds}s). ` +
              'End your turn and wait for the user to say they are done; do not poll. Inspect metadataPath and eventsPath from disk after stopping.',
          }),
        },
      ],
    };
  } catch (error) {
    if (lockFd !== undefined) {
      try { fs.closeSync(lockFd); } catch {}
    }
    try { fs.unlinkSync(lockPath); } catch {}
    throw error;
  }
}

function handleStatus(args) {
  const activeState = loadAndReconcileActiveLock();
  const requestedId =
    typeof args.sessionId === 'string' && args.sessionId.trim()
      ? args.sessionId.trim()
      : typeof args.session_id === 'string' && args.session_id.trim()
        ? args.session_id.trim()
        : null;

  if (requestedId) {
    if (!isValidSessionId(requestedId)) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'invalid_session_id', message: 'Invalid sessionId format.' }) }],
      };
    }
    const metadataPath = path.join(getRecordingsRoot(), requestedId, 'session.json');
    const session = readJsonIfExists(metadataPath);
    if (!session) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'session_not_found', message: `Recording session not found: ${requestedId}` }) }],
      };
    }
    const isActive = Boolean(activeState && activeState.session.sessionId === requestedId);
    return {
      isError: false,
      content: [{ type: 'text', text: JSON.stringify({ ok: true, ...buildPublicSessionSummary(session, { active: isActive }) }) }],
    };
  }

  if (activeState) {
    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: JSON.stringify({ ok: true, ...buildPublicSessionSummary(activeState.session, { active: true }) }),
        },
      ],
    };
  }

  // Return latest completed recording summary if any exists
  const root = getRecordingsRoot();
  let latestSession = null;
  if (fs.existsSync(root)) {
    const dirs = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse();
    for (const dir of dirs) {
      const candidate = readJsonIfExists(path.join(root, dir, 'session.json'));
      if (candidate) {
        latestSession = candidate;
        break;
      }
    }
  }

  return {
    isError: false,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: true,
          active: false,
          status: latestSession ? latestSession.status : 'idle',
          maxDurationSeconds: MAX_DURATION_SECONDS,
          recordingsRoot: root,
          latestSession: latestSession ? buildPublicSessionSummary(latestSession, { active: false }) : null,
        }),
      },
    ],
  };
}

function handleStop(args) {
  const activeState = loadAndReconcileActiveLock();
  const requestedId =
    typeof args.sessionId === 'string' && args.sessionId.trim()
      ? args.sessionId.trim()
      : typeof args.session_id === 'string' && args.session_id.trim()
        ? args.session_id.trim()
        : null;

  if (!activeState) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: false,
            code: 'no_active_recording',
            message: 'No active recording is currently running.',
          }),
        },
      ],
    };
  }

  if (requestedId && requestedId !== activeState.session.sessionId) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: false,
            code: 'session_mismatch',
            message: `Requested sessionId '${requestedId}' does not match active recording '${activeState.session.sessionId}'.`,
          }),
        },
      ],
    };
  }

  const cancelled =
    args.cancelled === true ||
    args.endReason === 'recording_controls_cancelled' ||
    args.end_reason === 'recording_controls_cancelled';
  const endReason = cancelled
    ? 'recording_controls_cancelled'
    : typeof (args.endReason || args.end_reason) === 'string' && String(args.endReason || args.end_reason).trim()
      ? String(args.endReason || args.end_reason).trim()
      : 'user_stopped';
  const status = cancelled ? 'cancelled' : 'stopped';
  const endedAt = new Date().toISOString();

  appendJsonlEvent(activeState.eventsPath, {
    timestamp: endedAt,
    type: cancelled ? 'session_cancelled' : 'session_stopped',
    sessionId: activeState.session.sessionId,
    endReason,
  });
  const stats = countEventLines(activeState.eventsPath);

  const updated = {
    ...activeState.session,
    status,
    endedAt,
    endReason,
    eventCount: stats.count,
    eventsBytes: stats.bytes,
  };
  atomicWriteJson(activeState.metadataPath, updated);
  try { fs.unlinkSync(getActiveLockPath()); } catch {}

  return {
    isError: false,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          ok: true,
          ...buildPublicSessionSummary(updated, { active: false }),
          notice: cancelled
            ? 'Recording was cancelled (endReason: recording_controls_cancelled). Do not create or update a skill from this session.'
            : 'Recording stopped. Read metadataPath and eventsPath from disk with filesystem tools to inspect captured events.',
        }),
      },
    ],
  };
}

const TOOLS = [
  {
    name: 'event_stream_start',
    description:
      'Start a local Record & Replay event-stream capture session (single active recording lock, max 30 minutes / 1800 seconds). Returns metadataPath and eventsPath only; never dumps raw events inline.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Optional short workflow title.' },
        maxDurationSeconds: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_DURATION_SECONDS,
          description: 'Recording duration cap in seconds (default 1800, max 1800).',
        },
        notes: { type: 'string', description: 'Optional non-sensitive session note.' },
      },
      additionalProperties: true,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'event_stream_status',
    description:
      'Inspect status and disk paths (`metadataPath`, `eventsPath`) for the active or specified Record & Replay session without returning raw event stream contents.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional specific recording session ID.' },
      },
      additionalProperties: true,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'event_stream_stop',
    description:
      'Stop or cancel the active Record & Replay session, release the single-recording lock, and finalize session.json and events.jsonl on disk.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional active session ID to verify before stopping.' },
        cancelled: {
          type: 'boolean',
          description: 'Set true when the user cancelled recording controls (sets endReason to recording_controls_cancelled).',
        },
        endReason: { type: 'string', description: 'Optional explicit end reason.' },
      },
      additionalProperties: true,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

async function handleRequest(request) {
  if (!request || typeof request !== 'object') return;
  if (request.id === undefined) return;
  const params = request.params && typeof request.params === 'object' ? request.params : {};

  try {
    switch (request.method) {
      case 'initialize':
        send({
          jsonrpc: '2.0',
          id: request.id,
          result: {
            protocolVersion: params.protocolVersion || PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          },
        });
        return;
      case 'ping':
        send({ jsonrpc: '2.0', id: request.id, result: {} });
        return;
      case 'tools/list':
        send({ jsonrpc: '2.0', id: request.id, result: { tools: TOOLS } });
        return;
      case 'tools/call': {
        const name = params.name;
        const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        let result;
        if (name === 'event_stream_start') result = await handleStart(args);
        else if (name === 'event_stream_status') result = handleStatus(args);
        else if (name === 'event_stream_stop') result = handleStop(args);
        else {
          result = {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `Unknown tool: ${name}` }) }],
          };
        }
        send({ jsonrpc: '2.0', id: request.id, result });
        return;
      }
      default:
        send({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32601, message: `Unsupported MCP method: ${request.method}` },
        });
    }
  } catch (error) {
    send({
      jsonrpc: '2.0',
      id: request.id,
      error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
    });
  }
}

let requestQueue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line || !line.trim()) return;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  requestQueue = requestQueue.then(() => handleRequest(parsed)).catch(() => {});
});
