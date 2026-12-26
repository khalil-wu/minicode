// Reviewed expression for the Codex desktop tools host. No background process.
// Only an explicit "launch" after a completed handoff may create a thread.
(async function continueMiniCode(tools, mode = 'count', idlePredecessor) {
  const root = '/Volumes/D/MiniCode';
  const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
  const shell = async (cmd) => {
    const run = await tools.exec_command({ cmd, workdir: root, login: false, shell: '/bin/bash', max_output_tokens: 300 });
    if (run.exit_code !== 0) throw Error('交接检查未通过 ' + run.output.trim());
    return run.output.trim();
  };
  function data(reply) {
    if (reply.isError) throw Error('桌面工具未确认操作，请核实会话列表与回执');
    return reply.structuredContent ?? JSON.parse(reply.content[0].text);
  }
  const read = async (id, options = {}) => data(await tools.mcp__codex_app__read_thread({
    threadId: id, includeOutputs: false, maxOutputCharsPerItem: 0, ...options,
  }));
  function checkThread(thread, id) {
    if (thread?.id !== id || thread.hostId !== 'local' || thread.cwd !== root) throw Error('会话不属于本地 MiniCode 项目');
  }
  const caller = await shell('printf %s "$CODEX_THREAD_ID"');
  const source = idlePredecessor ?? caller;
  if (![source, caller].every(id => typeof id === 'string' && idPattern.test(id))) throw Error('无效会话 ID');
  if (mode === 'count') {
    const page = await read(caller, { turnLimit: 10, itemLimit: 100 });
    checkThread(page.thread, caller);
    const calls = new Set();
    const cursors = new Set();
    let compacted = false;
    for (const turn of page.turns) {
      let batch = turn;
      while (batch) {
        for (const item of batch.items) {
          if (item.type === 'contextCompaction') compacted = true;
          if (['commandExecution', 'mcpToolCall', 'subAgentActivity'].includes(item.type)) calls.add(item.id);
        }
        if (!batch.nextItemCursor || calls.size >= 60 || compacted) break;
        if (cursors.has(batch.nextItemCursor)) throw Error('会话记录分页重复，提前准备交接');
        cursors.add(batch.nextItemCursor);
        batch = await read(caller, { itemCursor: batch.nextItemCursor, itemLimit: 100 });
      }
      if (calls.size >= 60 || compacted) break;
    }
    // An item count is a conservative warning signal, not a model turn count.
    return { caller, toolRecordsAtLeast: calls.size, prepare: compacted || calls.size >= 60 || !!page.page?.hasMore };
  }
  if (!['check', 'launch'].includes(mode)) throw Error('未知接续操作');
  const current = (await read(caller, { includeTurns: false })).thread;
  checkThread(current, caller);
  if (current.status.type !== 'active') throw Error('调用会话未运行');
  if (source !== caller) {
    const previous = (await read(source, { includeTurns: false })).thread;
    checkThread(previous, source);
    if (previous.status.type !== 'idle') throw Error('前一会话仍在运行或需要处理');
  }
  const projects = data(await tools.mcp__codex_app__list_projects({})).projects;
  const matches = projects.filter(p => p.path === root && p.hostId === 'local' && p.projectKind === 'local');
  if (matches.length !== 1 || !matches[0].projectId) throw Error('无法唯一识别 MiniCode 本地项目');
  const preamble = `set -euo pipefail
umask 077
export PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin
export GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_PAGER=cat
M=/Volumes/D/MiniCode; W=/Volumes/D/MiniCode-worktrees; I=$W/minicode-desktop-integration-20261214/MiniCode
O=$I/output/continue-1225; H=$M/HANDOFF.md; R=$W/.minicode-runtime; receipt=$O/next-${source}.txt
[[ $(df -Pk /Volumes/D | awk 'NR==2{print $6}') == /Volumes/D && $(df -Pk /Volumes/D | awk 'NR==2{print $4}') -gt 1000000 ]]
dev=$(stat -f %d /Volumes/D); [[ $dev != $(stat -f %d /) ]]
for p in "$M" "$M/.git" "$W" "$I" "$O"; do [[ $(realpath "$p") == "$p" && $(stat -f %d "$p") == "$dev" ]]; done
`;
  const check = `
for p in "$H" "$M/AGENTS.md" "$R"; do [[ $(realpath "$p") == "$p" && $(stat -f %d "$p") == "$dev" ]]; done
[[ -z $(ls -A "$R") ]] || { echo '仍有运行目录'; exit 72; }
export HOME="$R" TMPDIR="$R" TMP="$R" TEMP="$R" CFFIXED_USER_HOME="$R"
for p in "$I" "$W"/minicode-{code,ui,harness,cleanup}-1222/MiniCode; do
  [[ $(realpath "$p") == "$p" && $(stat -f %d "$p") == "$dev" ]]
  g=$(git -C "$p" rev-parse --absolute-git-dir); [[ $(realpath "$g") == "$M"/.git/worktrees/* && $(stat -f %d "$g") == "$dev" ]]
  git -C "$p" diff --cached --quiet && git -C "$p" diff --quiet || { echo "工作树仍有跟踪文件改动 $p"; exit 73; }
done
[[ $(git -C "$I" branch --show-current) == desktop-updates ]]; head=$(git -C "$I" rev-parse HEAD)
if [[ '${source}' != '${caller}' ]]; then
  prior="$O/next-${caller}.txt"; [[ -f "$prior" && ! -L "$prior" ]]; grep -Fxq 'successor ${source}' "$prior"
fi
grep -Fxq '接续来源 ${source}' "$H"; grep -Fxq "集成提交 $head" "$H"; grep -Fxq '自动接续 开启' "$H"
for part in 当前总目标与验收标准 已完成改动清单 已运行验证与真实结果 未完成事项与下一步第一条指令 关键约束与已排雷结论; do
  grep -Fxq "## $part" "$H"
done
[[ ! -e "$receipt" && ! -L "$receipt" ]] || { echo '已登记接续，请核对回执，不得重复创建'; exit 75; }
`;
  const claim = `set -C; printf '%s\\n' 'source ${source}' "head $head" 'status requested' > "$receipt"
`;
  const head = await shell(preamble + check + (mode === 'launch' ? claim : '') + 'printf %s "$head"');
  if (mode === 'check') return { source, head, ready: true };
  const target = { type: 'project', projectId: matches[0].projectId, environment: { type: 'local' } };
  const prompt = `阅读 HANDOFF.md 继续执行
先核实 D 盘，读取 /Volumes/D/MiniCode/AGENTS.md 和五节交接。接续 ${source}，原任务 01a2a23b-9f88-75e3-861c-d06bdd5d7fa2。立即按第一步实际开发、开满子 agent 并轮换。保护用户修改和数据，仅 D 盘隔离树工作，每批验证后提交 codex/、合入 desktop-updates 并复验，不推送、不创建 PR。
用户明确要求每一代会话都以最高推理强度（max）自动接力，直至全部验收或用户叫停。按 AGENTS.md 定期运行 scripts/continue-minicode.js 的 count，预留交接时间。仍有可推进工作时，禁止只汇报后结束。接近上限或本轮将结束就收尾、清理、更新 HANDOFF.md，运行同一脚本的 check 和 launch，并确认下一会话已经实际执行。无需用户确认，禁止重复创建。`;
  const info = data(await tools.mcp__codex_app__create_thread({ title: 'MiniCode 持续对齐 · ' + head.slice(0, 9), target, prompt, thinking: 'max' }));
  const id = info.thread?.id ?? info.threadId ?? info.id;
  if (typeof id !== 'string' || !idPattern.test(id) || id === source || id === caller) throw Error('接续结果不确定，先核对侧栏和回执，勿重复创建');
  // The successor may already be running. Never recheck an empty runtime or a clean tree here.
  const append = line => shell(preamble + `[[ -f "$receipt" && ! -L "$receipt" && $(realpath "$receipt") == "$receipt" ]]
grep -Fxq 'source ${source}' "$receipt"; printf '%s\\n' '${line}' >> "$receipt"`);
  let recorded = false;
  try {
    await append('successor ' + id);
    recorded = true;
    for (let attempt = 0; attempt < 15; attempt++) {
      const page = await read(id, { turnLimit: 1, itemLimit: 50 });
      checkThread(page.thread, id);
      if (page.thread.status.type === 'active' && page.turns.some(t => t.items.some(item =>
        item.type === 'commandExecution' && item.status === 'completed' && item.exitCode === 0 && item.cwd === root))) {
        await append('status started');
        return { source, head, id, started: true };
      }
      if (page.thread.status.type !== 'active' && attempt >= 2) break;
      if (attempt < 14) await new Promise(resolve => setTimeout(resolve, 2000));
    }
  } catch (error) {
    return { source, head, id, recorded, started: false, error: String(error) };
  }
  return { source, head, id, recorded, started: false };
})
