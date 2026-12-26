'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const script = fs.readFileSync(require.resolve('./continue-minicode.js'), 'utf8');
const relay = vm.runInNewContext(script, { setTimeout: callback => callback() });
const root = '/Volumes/D/MiniCode';
const ids = ['a', 'b', 'c'].map(c => c.repeat(8) + '-1111-2222-3333-444444444444');
const head = 'e'.repeat(40);
const wrap = payload => ({ content: [{ text: JSON.stringify(payload) }] });

// No Codex account or filesystem changes. The same host expression is exercised
// with deterministic thread events, including a new worker starting immediately.
function host() {
  const state = { caller: ids[0], created: [], receipts: new Map(), previous: 'idle', started: true };
  const tools = {
    async exec_command({ cmd, workdir }) {
      assert.equal(workdir, root);
      const syntax = spawnSync('/bin/bash', ['-n'], { input: cmd, encoding: 'utf8' });
      assert.equal(syntax.status, 0, syntax.stderr);
      if (cmd.includes('$CODEX_THREAD_ID')) return { exit_code: 0, output: state.caller };
      const source = cmd.match(/receipt=\$O\/next-([a-f0-9-]+)\.txt/)[1];
      if (cmd.includes('git -C')) {
        assert.ok(cmd.includes('自动接续 开启') && cmd.includes('集成提交 $head'));
        if (state.busy || state.receipts.has(source)) return { exit_code: 75, output: 'busy' };
        if (source !== state.caller) {
          assert.ok(cmd.includes('next-' + state.caller + '.txt'));
          assert.ok(cmd.includes("grep -Fxq 'successor " + source + "'"));
        }
        if (cmd.includes('status requested')) {
          assert.ok(cmd.includes('set -C'));
          state.receipts.set(source, []);
        }
        return { exit_code: 0, output: head };
      }
      assert.ok(!cmd.includes('ls -A') && !cmd.includes('git diff'));
      state.receipts.get(source).push(cmd);
      return { exit_code: 0, output: '' };
    },
    async mcp__codex_app__list_projects() {
      return wrap({ projects: [{ projectId: 'local-project', path: root, projectKind: 'local', hostId: 'local' }] });
    },
    async mcp__codex_app__read_thread({ threadId, includeTurns, itemCursor }) {
      const thread = { id: threadId, hostId: 'local', cwd: state.cwd ?? root, status: { type: 'active' } };
      if (includeTurns === false && threadId !== state.caller) thread.status.type = state.previous;
      if (itemCursor) return wrap({ items: [{ type: 'contextCompaction', id: 'older' }] });
      const items = [{ type: 'commandExecution', cwd: root, status: 'completed', exitCode: state.started ? 0 : 1, id: 'command' }];
      return wrap({ thread, turns: [{ items, nextItemCursor: 'second-page' }] });
    },
    async mcp__codex_app__create_thread(args) {
      assert.equal(args.thinking, 'max');
      assert.equal(args.target.projectId, 'local-project');
      assert.equal(args.target.environment.type, 'local');
      assert.match(args.prompt, /^阅读 HANDOFF.md 继续执行/);
      assert.match(args.prompt, /每一代会话.*launch/);
      state.created.push(args);
      if (state.unknown) return { isError: true };
      return wrap({ thread: { id: ids[state.created.length] } });
    },
  };
  return { tools, state };
}

test('count follows pagination and warns on compaction without claiming a handoff', async () => {
  const { tools, state } = host();
  const result = await relay(tools);
  assert.equal(result.prepare, true);
  assert.equal(result.toolRecordsAtLeast, 1);
  assert.equal(state.receipts.size, 0);
});

test('preflight is read-only and two consecutive owners each start exactly one successor', async () => {
  const { tools, state } = host();
  for (let i = 0; i < 2; i++) {
    state.caller = ids[i];
    assert.equal((await relay(tools, 'check')).head, head);
    assert.equal(state.receipts.size, i);
    const result = await relay(tools, 'launch');
    assert.equal(result.id, ids[i + 1]);
    assert.equal(result.started, true);
    assert.equal(state.receipts.get(ids[i]).length, 2);
    await assert.rejects(relay(tools, 'launch'), /busy/);
  }
  assert.equal(state.created.length, 2);
});

test('a failed first command is not a verified start, and does not trigger a duplicate', async () => {
  const { tools, state } = host();
  state.started = false;
  const result = await relay(tools, 'launch');
  assert.equal(result.started, false);
  assert.equal(result.id, ids[1]);
  assert.equal(state.receipts.get(ids[0]).length, 1);
  await assert.rejects(relay(tools, 'launch'), /busy/);
  assert.equal(state.created.length, 1);
});

test('unknown submission outcome leaves claim in place', async () => {
  const { tools, state } = host();
  state.unknown = true;
  await assert.rejects(relay(tools, 'launch'), /未确认/);
  await assert.rejects(relay(tools, 'launch'), /busy/);
  assert.equal(state.created.length, 1);
});

test('only an idle, linked predecessor in the local project is eligible for recovery', async () => {
  const { tools, state } = host();
  state.previous = 'active';
  await assert.rejects(relay(tools, 'launch', ids[1]), /仍在运行/);
  state.previous = 'idle';
  state.cwd = '/wrong';
  await assert.rejects(relay(tools, 'launch', ids[1]), /不属于/);
  state.cwd = root;
  state.busy = true;
  await assert.rejects(relay(tools, 'launch'), /busy/);
  state.busy = false;
  assert.equal((await relay(tools, 'check', ids[1])).source, ids[1]);
  assert.equal(state.created.length, 0);
});
