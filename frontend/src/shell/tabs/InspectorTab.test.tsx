/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  fetchWorkspaceGitStatusMock,
  sendClientCommandAwaitResultMock,
  sendClientCommandMock,
  allowDebugMenuMock,
  saveBlobFileMock,
} = vi.hoisted(() => ({
  fetchWorkspaceGitStatusMock: vi.fn(async () => ({
    branch: 'main',
    modified: [],
    staged: [],
    untracked: [],
  })),
  sendClientCommandAwaitResultMock: vi.fn(),
  sendClientCommandMock: vi.fn(() => true),
  allowDebugMenuMock: vi.fn(() => true),
  saveBlobFileMock: vi.fn(async () => true),
}))

vi.mock('../../lib/desktop-debug', () => ({
  allowDebugMenu: () => allowDebugMenuMock(),
}))

vi.mock('../../lib/save-blob', () => ({
  saveBlobFile: (...args: unknown[]) => saveBlobFileMock(...args),
}))

vi.mock('../../desktop/runtime', () => ({
  isDesktop: () => false,
  desktop: () => undefined,
  revealPath: vi.fn(),
}))

vi.mock('../../hooks/useWebSocket', () => ({
  getWebSocket: () => null,
}))

vi.mock('../../protocol/workspace', () => ({
  fetchWorkspaceGitStatus: fetchWorkspaceGitStatusMock,
}))

vi.mock('../../protocol/ws-outbox', () => ({
  commandResultSucceeded: (event: { level?: string }) => !['error', 'failed'].includes(String(event.level || '').toLowerCase()),
  sendClientCommand: sendClientCommandMock,
  sendClientCommandAwaitResult: sendClientCommandAwaitResultMock,
}))

import { LanguageProvider } from '../../i18n'
import { useAppStore } from '../../stores'
import { InspectorTab } from './InspectorTab'

const successfulPermissionResult = () => ({
  type: 'command.result',
  command: 'permissions.rules.list',
  level: 'success',
  message: 'Permission rules loaded',
  data: {
    conversation_id: 'conv-inspector',
    rules: {
      mode: 'default',
      context_source: 'conversation',
      system_deny: [],
      session_deny: [],
      session_overrides: [],
      session_prompt_rules: [],
    },
  },
})

describe('InspectorTab control-plane refresh', () => {
  beforeEach(() => {
    allowDebugMenuMock.mockReset().mockReturnValue(true)
    saveBlobFileMock.mockReset().mockResolvedValue(true)
    fetchWorkspaceGitStatusMock.mockReset().mockResolvedValue({ branch: 'main', modified: [], staged: [], untracked: [] })
    sendClientCommandMock.mockReset()
    sendClientCommandMock.mockReturnValue(true)
    sendClientCommandAwaitResultMock.mockReset()
    sendClientCommandAwaitResultMock.mockResolvedValue(successfulPermissionResult())
    useAppStore.setState({
      conversationId: 'conv-inspector',
      conversations: [{
        id: 'conv-inspector',
        title: 'Inspector task',
        updatedAt: '2026-08-15T00:00:00.000Z',
        workspaceRoot: 'C:\\Desktop\\MiniCode',
      }],
      workingDirectory: 'C:\\Desktop\\MiniCode',
      isConnected: false,
      workspaceGit: null,
      contextUsage: null,
      terminalSessions: [],
      activeEditorPath: null,
      messages: [],
      agentProgress: [],
      inspectorEntries: [],
      inspectorFocus: null,
      conversationHydration: {},
      permissionRulesByConversation: {},
      checkpointsByConversation: {},
      runCheckpointsByConversation: {},
      checkpointResumeByConversation: {},
      guidelineReloadsByConversation: {},
      recentWorkspaces: [],
    })
  })

  afterEach(() => cleanup())

  it('keeps queued and approval-waiting tools out of running and completed summaries', () => {
    useAppStore.setState({ messages: [{ id: 'assistant-waiting', role: 'assistant', content: '', timestamp: 100, artifacts: [], toolCalls: [
      { id: 'queued', name: 'read_file', args: {}, status: 'running', transition: 'queued', startedAt: 100 },
      { id: 'approval', name: 'web_fetch', args: {}, status: 'running', waitingOn: 'approval', transition: 'waiting_approval', startedAt: 200 },
    ] }] })

    render(<InspectorTab />)
    expect(screen.getByText('2 项等待中')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /高级诊断/ }))
    fireEvent.click(screen.getByRole('button', { name: '查看最近事件' }))
    expect(screen.getByText('准备中')).toBeTruthy()
    expect(screen.getByText('等待批准')).toBeTruthy()
    expect(document.body.textContent).not.toContain('运行中')
    expect(document.body.textContent).not.toContain('回放已完成')
    expect(document.body.textContent).not.toContain('项进行中')
  })

  it('preserves timeout as the event outcome and counts it as needing attention', () => {
    useAppStore.setState({ messages: [{ id: 'assistant-timeout', role: 'assistant', content: '', timestamp: 100, artifacts: [], toolCalls: [
      { id: 'timeout', name: 'web_fetch', args: {}, status: 'timeout', startedAt: 100, finishedAt: 60100 },
    ] }] })

    render(<InspectorTab />)
    expect(screen.getByText('1 项需要处理')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /高级诊断/ }))
    fireEvent.click(screen.getByRole('button', { name: '查看最近事件' }))
    expect(screen.getByText('超时')).toBeTruthy()
    expect(document.body.textContent).not.toContain('回放已完成')
  })

  it('selects the exact Inspector kind and hides other conversation records', () => {
    const state = useAppStore.getState();
    state.addInspectorEntry({ targetKind: 'provider', targetId: 'shared', payload: { conversation_id: 'conv-inspector', kind: 'provider_trace', model: 'current-model' }, timestamp: 1 });
    state.addInspectorEntry({ targetKind: 'tool_call', targetId: 'shared', payload: { conversation_id: 'conv-inspector', marker: 'EXACT_TOOL_SELECTION' }, timestamp: 2 });
    state.addInspectorEntry({ targetKind: 'provider', targetId: 'foreign', payload: { conversation_id: 'another-conversation', kind: 'provider_trace', model: 'FOREIGN_MODEL' }, timestamp: 3 });
    state.setInspectorFocus({ kind: 'tool_call', id: 'shared', conversationId: 'conv-inspector' });
    render(<InspectorTab />);
    fireEvent.click(screen.getByRole('button', { name: /高级诊断/ }));
    expect(document.body.textContent).toContain('EXACT_TOOL_SELECTION');
    expect(document.body.textContent).not.toContain('FOREIGN_MODEL');
    expect(screen.getByText('1 次')).toBeTruthy();
  });

  it('retains the provider request ID through actual imported trace copying', async () => {
    const { providerTraceExportPackage, providerTracePayloadFromExport } = await import('../../chat/provider-trace');
    const exported = providerTraceExportPackage({ provider: 'openai_responses', model: 'exported-model',
      request_id: 'req-imported-copy', usage: { input_tokens: 10, output_tokens: 2 } });
    const state = useAppStore.getState();
    state.addInspectorEntry({ targetKind: 'provider', targetId: 'imported-request', conversationId: 'conv-inspector',
      payload: providerTracePayloadFromExport(exported)!, timestamp: 1 });
    state.setInspectorFocus({ kind: 'provider', id: 'imported-request', conversationId: 'conv-inspector' });
    useAppStore.setState({ runtimeCapabilities: { feature_flags: { agent_trace_export_v1: { enabled: true } } } });
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    render(<InspectorTab />);
    fireEvent.click(screen.getByRole('button', { name: /高级诊断/ }));
    fireEvent.click(screen.getByRole('button', { name: '复制调用记录' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(JSON.parse(writeText.mock.calls[0][0])).toMatchObject({ request_id: 'req-imported-copy' });
    vi.unstubAllGlobals();
  });

  it('reads session usage from the store accumulator instead of the inspector ring buffer', async () => {
    const { providerTraceExportPackage, providerTracePayloadFromExport } = await import('../../chat/provider-trace');
    const exported = providerTraceExportPackage({ provider: 'openai_responses', model: 'traced-model',
      request_id: 'req-ring', usage: { input_tokens: 10, output_tokens: 2 } });
    useAppStore.getState().addInspectorEntry({ targetKind: 'provider', targetId: 'ring-request', conversationId: 'conv-inspector',
      payload: providerTracePayloadFromExport(exported)!, timestamp: 1 });
    useAppStore.setState({ usageTotals: { input: 1200, output: 300, cacheRead: 100, cacheWrite: 50, reasoning: 20, turns: 3 } });
    render(<InspectorTab />);
    fireEvent.click(screen.getByRole('button', { name: /高级诊断/ }));
    expect(screen.getByText('3 轮')).toBeTruthy();
    expect(screen.getByText(`${(1200).toLocaleString()} 输入 / ${(300).toLocaleString()} 输出`)).toBeTruthy();
    expect(document.body.textContent).not.toContain('10 输入');
  });

  it('opens the bottom terminal from the terminal inspector in chat mode', () => {
    useAppStore.setState({ appMode: 'cowork', dockCollapsed: true, activeBottomTab: 'problems',
      terminalSessions: [{ id: 'terminal-own', conversationId: 'conv-inspector', shell: 'powershell', cwd: 'C:/own' }],
      inspectorFocus: { kind: 'terminal', id: 'terminal-own', conversationId: 'conv-inspector' } });
    render(<InspectorTab />);
    fireEvent.click(screen.getByRole('button', { name: /高级诊断/ }));
    fireEvent.click(screen.getByRole('button', { name: '打开终端' }));
    expect(useAppStore.getState()).toMatchObject({ activeBottomTab: 'terminal', dockCollapsed: false });
  });

  it('keeps unowned diagnostic evidence inspectable without adding it to current provider totals', () => {
    const state = useAppStore.getState();
    state.addInspectorEntry({ targetKind: 'provider', targetId: 'unowned-provider', payload: { kind: 'provider_trace', model: 'UNOWNED_EVIDENCE' }, timestamp: 1 });
    render(<InspectorTab />);
    fireEvent.click(screen.getByRole('button', { name: /高级诊断/ }));
    expect(screen.getByText('暂无追踪记录')).toBeTruthy();
    expect(document.body.textContent).toContain('UNOWNED_EVIDENCE');
    fireEvent.click(screen.getByRole('button', { name: /provider.*unowned-prov/ }));
    expect(document.body.textContent).toContain('UNOWNED_EVIDENCE');
    expect(screen.queryByText('1 次')).toBeNull();
  });

  it('keeps Git counts in their workspace and counts staged-plus-modified files once', async () => {
    let resolveOld!: (value: unknown) => void
    fetchWorkspaceGitStatusMock.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve }))
      .mockResolvedValueOnce({ branch: 'main', modified: ['shared.ts'], staged: ['shared.ts'], untracked: ['new.ts'] })
    render(<InspectorTab />)

    act(() => useAppStore.setState({
      workingDirectory: 'C:\\project-b',
      conversations: [{ id: 'conv-inspector', title: 'New workspace', updatedAt: '2026-09-06T00:00:00Z', workspaceRoot: 'C:\\project-b' }],
    }))
    expect(await screen.findByText('2 项')).toBeTruthy()
    await act(async () => resolveOld({ branch: 'old', modified: ['a', 'b', 'c'], staged: [], untracked: [] }))

    expect(screen.getByText('2 项')).toBeTruthy()
    expect(screen.queryByText('3 项')).toBeNull()
  })

  it('waits while offline and automatically refreshes after the websocket reconnects', async () => {
    render(<InspectorTab />)

    const refreshButton = screen.getByRole('button', { name: '刷新检查点' }) as HTMLButtonElement
    expect(refreshButton.disabled).toBe(true)
    expect(screen.getByText('后端未连接 · 重连后自动刷新')).toBeTruthy()
    expect(sendClientCommandMock).not.toHaveBeenCalled()
    expect(sendClientCommandAwaitResultMock).not.toHaveBeenCalled()

    act(() => useAppStore.setState({ isConnected: true }))

    await waitFor(() => expect(sendClientCommandMock).toHaveBeenCalledTimes(2))
    expect(sendClientCommandMock).toHaveBeenNthCalledWith(1, {
      type: 'checkpoint.list',
      conversation_id: 'conv-inspector',
      workspace_root: 'C:\\Desktop\\MiniCode',
      limit: 50,
    }, { silent: true })
    expect(sendClientCommandMock).toHaveBeenNthCalledWith(2, {
      type: 'checkpoint.run.list',
      conversation_id: 'conv-inspector',
      workspace_root: 'C:\\Desktop\\MiniCode',
    }, { silent: true })
    expect(sendClientCommandAwaitResultMock).toHaveBeenCalledWith({
      type: 'conversation.permission.rules.list',
      conversation_id: 'conv-inspector',
      source: 'frontend.inspector',
    }, 'permissions.rules.list', { silent: true })
    await waitFor(() => expect((screen.getByRole('button', { name: '刷新检查点' }) as HTMLButtonElement).disabled).toBe(false))
    expect(screen.queryByText(/刷新失败/)).toBeNull()
  })

  it('keeps automatic refresh quiet on success but presents a concrete permission error inline', async () => {
    sendClientCommandAwaitResultMock.mockResolvedValueOnce({
      type: 'command.result',
      command: 'permissions.rules.list',
      level: 'error',
      message: 'Conversation permission scope is unavailable',
      data: { conversation_id: 'conv-inspector' },
    })
    useAppStore.setState({ isConnected: true })

    render(<InspectorTab />)

    expect(await screen.findByText('刷新失败 · Conversation permission scope is unavailable')).toBeTruthy()
    expect(sendClientCommandAwaitResultMock).toHaveBeenCalledWith(expect.any(Object), 'permissions.rules.list', { silent: true })
  })

  it('shows safe Anthropic provider metadata without rendering refusal explanations', () => {
    useAppStore.setState({
      inspectorEntries: [{
        targetKind: 'provider',
        targetId: 'trace-anthropic-1',
        conversationId: 'conv-inspector',
        timestamp: 1,
        payload: {
          kind: 'provider_trace',
          provider: 'anthropic',
          model: 'claude-opus-audit',
          finish_reason: 'refusal',
          usage: {
            input_tokens: 12,
            output_tokens: 2,
            cache_read_input_tokens: 8,
            cache_creation_input_tokens: 4,
            cache_deleted_input_tokens: 3,
          },
          raw_usage: {
            service_tier: 'priority',
            inference_geo: 'us',
            cache_creation: {
              ephemeral_5m_input_tokens: 1,
              ephemeral_1h_input_tokens: 3,
            },
            server_tool_use: {
              web_search_requests: 2,
              web_fetch_requests: 1,
            },
          },
          search_sources: [{ title: 'Release', url: 'https://example.test/release' }],
          citations: [{
            source: 'anthropic:document:abc',
            title: 'Release report',
            label: 'Pages 2–3',
            range: [2, 3],
          }],
          container: {
            id: 'container-1',
            expires_at: '2026-08-16T20:00:00Z',
          },
          refusal: {
            type: 'refusal',
            category: 'cyber',
            explanation_available: true,
            explanation: 'DO_NOT_RENDER_REFUSAL_EXPLANATION',
          },
        },
      }],
      inspectorFocus: { kind: 'provider', id: 'trace-anthropic-1' },
    })

    render(<InspectorTab />)
    fireEvent.click(screen.getByRole('button', { name: /高级诊断/ }))

    expect(screen.getByText('5m 1 · 1h 3')).toBeTruthy()
    expect(screen.getByText('search 2 · fetch 1')).toBeTruthy()
    expect(screen.getByText('1 source')).toBeTruthy()
    expect(screen.getByText('1 · 1 document location')).toBeTruthy()
    expect(screen.getByText('container-1 · expires 2026-08-16T20:00:00Z')).toBeTruthy()
    expect(screen.getByText('declined · cyber')).toBeTruthy()
    expect(document.body.textContent).not.toContain('DO_NOT_RENDER_REFUSAL_EXPLANATION')
  })

  it('does not present empty optional Provider objects as real Container or refusal state', () => {
    useAppStore.setState({
      inspectorEntries: [{
        targetKind: 'provider',
        targetId: 'trace-anthropic-empty-optionals',
        conversationId: 'conv-inspector',
        timestamp: 1,
        payload: {
          kind: 'provider_trace',
          provider: 'anthropic',
          model: 'claude-opus-audit',
          container: {},
          refusal: {},
        },
      }],
      inspectorFocus: { kind: 'provider', id: 'trace-anthropic-empty-optionals' },
    })

    render(<InspectorTab />)
    fireEvent.click(screen.getByRole('button', { name: /高级诊断/ }))

    expect(screen.queryByText('Container')).toBeNull()
    expect(screen.queryByText('拒绝')).toBeNull()
    expect(screen.queryByText('declined')).toBeNull()
  })

  it('renders Provider runtime spans as events instead of empty model traces', () => {
    useAppStore.setState({
      inspectorEntries: [{
        targetKind: 'provider',
        targetId: 'provider:iter:1:1',
        conversationId: 'conv-inspector',
        timestamp: 1,
        payload: {
          type: 'runtime.span',
          span_event: 'provider.request.completed',
          status: 'completed',
          data: {
            finish_reason: 'end_turn',
            input_tokens: 29,
            output_tokens: 14,
          },
        },
      }],
      inspectorFocus: { kind: 'provider', id: 'provider:iter:1:1' },
    })

    render(<InspectorTab />)
    fireEvent.click(screen.getByRole('button', { name: /高级诊断/ }))

    expect(screen.getByText('provider.request.completed · completed · end_turn · 29 in / 14 out')).toBeTruthy()
    expect(screen.queryByText('0 in / 0 out / 0 reasoning')).toBeNull()
    expect(screen.queryByText('unknown · retention off · store n/a')).toBeNull()
    expect(document.body.textContent).toContain('"finish_reason": "end_turn"')
  })

  it('localizes the dev InspectorTab across en-US and zh-CN switches without extra Git fetches, keeping expansion, filter, replay copy, download, and draft', async () => {
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    useAppStore.setState({
      draft: 'INSPECTOR_LOCALE_DRAFT',
      runtimeCapabilities: { feature_flags: { agent_trace_export_v1: { enabled: true } } },
      contextUsage: {
        used: 200,
        limit: 1000,
        ledger: {
          estimated_tokens: 150,
          actual_tokens: 200,
          compaction_count: 1,
          native_attachment_tokens: 10,
          native_attachment_count: 1,
          entries: [
            { category: 'history', label: 'history', estimated_tokens: 100, item_count: 4, source_count: 1, sources: ['chat'] },
          ],
        },
      },
      messages: [{
        id: 'msg-en-1',
        role: 'assistant',
        content: 'done',
        timestamp: 100,
        artifacts: [],
        toolCalls: [{ id: 'tool-1', name: 'read_file', args: { path: 'a.ts' }, status: 'completed', startedAt: 100, finishedAt: 250 }],
      }],
      inspectorEntries: [{
        targetKind: 'provider',
        targetId: 'trace-en-1',
        conversationId: 'conv-inspector',
        timestamp: 200,
        payload: {
          kind: 'provider_trace',
          provider: 'openai',
          model: 'gpt-audit-en',
          usage: { input_tokens: 50, output_tokens: 20 },
        },
      }],
      usageTotals: { input: 50, output: 20, cacheRead: 10, cacheWrite: 5, reasoning: 0, turns: 1 },
    })

    const view = render(<LanguageProvider locale="en-US"><InspectorTab /></LanguageProvider>)
    expect(await screen.findByText('Clean')).toBeTruthy()
    expect(screen.getByText('Safety & recovery')).toBeTruthy()
    expect(screen.getByText('Current run')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Advanced diagnostics/ })).toBeTruthy()
    expect(view.container.textContent).not.toMatch(/[\u4e00-\u9fff]/)

    fireEvent.click(screen.getByRole('button', { name: 'Copy path' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('C:\\Desktop\\MiniCode'))

    fireEvent.click(screen.getByRole('button', { name: /Advanced diagnostics/ }))
    const region = screen.getByRole('region', { name: 'Advanced diagnostics' })
    expect(region).toBeTruthy()
    expect(screen.getByText('Run timeline')).toBeTruthy()
    expect(screen.getByText('Performance metrics')).toBeTruthy()
    expect(screen.getByText('Raw diagnostics')).toBeTruthy()
    expect(screen.getByText('History')).toBeTruthy()
    for (const label of ['All', 'Model', 'Tool', 'Cache', 'Usage']) {
      expect(screen.getByRole('button', { name: label })).toBeTruthy()
    }
    expect(view.container.textContent).not.toMatch(/[\u4e00-\u9fff]/)

    fireEvent.click(screen.getByRole('button', { name: 'Copy session replay' }))
    expect(await screen.findByText('No active session')).toBeTruthy()

    const downloadJsonlButtons = screen.getAllByRole('button', { name: 'Download JSONL' })
    fireEvent.click(downloadJsonlButtons[0])
    await waitFor(() => expect(saveBlobFileMock).toHaveBeenCalled())

    fireEvent.click(screen.getByRole('button', { name: 'Model' }))
    expect(fetchWorkspaceGitStatusMock).toHaveBeenCalledTimes(1)

    view.rerender(<LanguageProvider locale="zh-CN"><InspectorTab /></LanguageProvider>)
    expect(screen.getByRole('region', { name: '高级诊断' })).toBeTruthy()
    expect(screen.getByText('安全与恢复')).toBeTruthy()
    expect(screen.getByText('原始诊断')).toBeTruthy()
    expect(screen.getByText('当前没有活动会话')).toBeTruthy()
    expect(screen.getByRole('button', { name: '模型' })).toBeTruthy()
    expect(fetchWorkspaceGitStatusMock).toHaveBeenCalledTimes(1)

    view.rerender(<LanguageProvider locale="en-US"><InspectorTab /></LanguageProvider>)
    expect(screen.getByRole('region', { name: 'Advanced diagnostics' })).toBeTruthy()
    expect(screen.getByText('Safety & recovery')).toBeTruthy()
    expect(screen.getByText('No active session')).toBeTruthy()
    expect(fetchWorkspaceGitStatusMock).toHaveBeenCalledTimes(1)
    expect(useAppStore.getState().draft).toBe('INSPECTOR_LOCALE_DRAFT')
    vi.unstubAllGlobals()
  })

  it('localizes release focusedOnly ProviderTraceDetails labels in en-US and zh-CN without hiding raw values', () => {
    allowDebugMenuMock.mockReturnValue(false)
    useAppStore.setState({
      inspectorEntries: [{
        targetKind: 'provider',
        targetId: 'trace-release-focused',
        conversationId: 'conv-inspector',
        timestamp: 1,
        payload: {
          kind: 'provider_trace',
          provider: 'anthropic',
          model: 'claude-opus-release',
          finish_reason: 'refusal',
          raw_usage: {
            service_tier: 'priority',
            inference_geo: 'us',
            cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 4 },
            server_tool_use: { web_search_requests: 3, web_fetch_requests: 1 },
          },
          search_sources: [{ title: 'Release', url: 'https://example.test/release' }],
          citations: [{ source: 'anthropic:document:abc', title: 'Doc', label: 'p1', range: [1, 1] }],
          refusal: { type: 'refusal', category: 'policy', explanation_available: true, explanation: 'SECRET_EXPLANATION' },
        },
      }],
      inspectorFocus: { kind: 'provider', id: 'trace-release-focused', conversationId: 'conv-inspector' },
    })

    const view = render(<LanguageProvider locale="en-US"><InspectorTab /></LanguageProvider>)
    expect(screen.getByText('Cache TTL')).toBeTruthy()
    expect(screen.getByText('Hosted tools')).toBeTruthy()
    expect(screen.getByText('Service tier')).toBeTruthy()
    expect(screen.getByText('Provider sources')).toBeTruthy()
    expect(screen.getByText('Provider citations')).toBeTruthy()
    expect(screen.getByText('Refusal')).toBeTruthy()
    expect(screen.getByText('claude-opus-release')).toBeTruthy()
    expect(screen.getByText('5m 2 · 1h 4')).toBeTruthy()
    expect(view.container.textContent).not.toMatch(/[\u4e00-\u9fff]/)
    expect(view.container.textContent).not.toContain('SECRET_EXPLANATION')

    view.rerender(<LanguageProvider locale="zh-CN"><InspectorTab /></LanguageProvider>)
    expect(screen.getByText('缓存 TTL')).toBeTruthy()
    expect(screen.getByText('托管工具')).toBeTruthy()
    expect(screen.getByText('服务层')).toBeTruthy()
    expect(screen.getByText('Provider 来源')).toBeTruthy()
    expect(screen.getByText('Provider 引用')).toBeTruthy()
    expect(screen.getByText('拒绝')).toBeTruthy()
  })

  it('preserves owner attribution for late JSONL imports containing malformed lines after conversation switch', async () => {
    const { providerTraceExportPackage } = await import('../../chat/provider-trace')
    const validLine = JSON.stringify(providerTraceExportPackage({
      provider: 'custom',
      model: 'late-imported-owner-model',
      request_id: 'req-late-owner',
      usage: { input_tokens: 7, output_tokens: 3 },
    }))
    let resolveRead!: (value: string) => void
    const pendingFile = {
      text: () => new Promise<string>((resolve) => { resolveRead = resolve }),
    } as unknown as File

    const view = render(<LanguageProvider locale="en-US"><InspectorTab /></LanguageProvider>)
    fireEvent.click(screen.getByRole('button', { name: /Advanced diagnostics/ }))
    const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(fileInput, { target: { files: [pendingFile] } })

    act(() => {
      useAppStore.setState({
        conversationId: 'conv-other',
        conversations: [
          { id: 'conv-inspector', title: 'Original', updatedAt: '2026-08-15T00:00:00Z', workspaceRoot: 'C:\\Desktop\\MiniCode' },
          { id: 'conv-other', title: 'Other', updatedAt: '2026-08-15T00:00:00Z', workspaceRoot: 'C:\\Desktop\\MiniCode' },
        ],
      })
    })

    await act(async () => {
      resolveRead(`{bad json line\n${validLine}\n`)
      await Promise.resolve()
    })

    expect(view.container.textContent).not.toContain('late-imported-owner-model')
    expect(useAppStore.getState().inspectorEntries.some(
      (entry) => entry.conversationId === 'conv-inspector' && entry.targetKind === 'provider',
    )).toBe(true)

    act(() => useAppStore.setState({ conversationId: 'conv-inspector' }))
    expect(view.container.textContent).toContain('late-imported-owner-model')
  })

  it('W4FE2-12 & W4FE2-20: imports offline traces when conversationId is null in one batch >50 without evicting other chats, supports search/pagination/clear', async () => {
    const { providerTraceExportPackage } = await import('../../chat/provider-trace')
    // Seed a record owned by another conversation to verify batch import never evicts it.
    useAppStore.setState({
      conversationId: null,
      conversations: [],
      inspectorEntries: [{
        targetKind: 'provider',
        targetId: 'other-conv-entry',
        conversationId: 'conv-other-kept',
        timestamp: 1,
        payload: { kind: 'provider_trace', provider: 'openai', model: 'kept-other-model' },
      }],
    })

    const lines = Array.from({ length: 65 }, (_, index) => JSON.stringify(providerTraceExportPackage({
      provider: 'openai',
      model: index === 64 ? 'needle-model-64' : `batch-model-${index}`,
      request_id: `req-batch-${index}`,
      usage: { input_tokens: 10, output_tokens: 5 },
    }))).join('\n')
    const file = { size: lines.length, text: async () => lines } as unknown as File

    const view = render(<LanguageProvider locale="zh-CN"><InspectorTab /></LanguageProvider>)
    fireEvent.click(screen.getByRole('button', { name: /高级诊断/ }))
    const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [file] } })
      await Promise.resolve()
    })

    // All 65 offline traces + 1 other-conversation entry retained (no 50-entry truncation or cross-owner eviction).
    await waitFor(() => expect(useAppStore.getState().inspectorEntries).toHaveLength(66))
    expect(useAppStore.getState().inspectorEntries.some((e) => e.targetId === 'other-conv-entry')).toBe(true)
    expect(screen.getByText('65 次')).toBeTruthy()

    // Pagination replaces hardcoded .slice(-10): default page 20 + Load more (45) + Show all (65).
    expect(screen.getByRole('button', { name: '加载更多 (45)' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '显示全部 (65)' }))
    expect(screen.queryByRole('button', { name: /加载更多/ })).toBeNull()

    // Search narrows raw diagnostics.
    const search = screen.getByRole('searchbox', { name: '搜索原始诊断…' })
    fireEvent.change(search, { target: { value: 'needle-model-64' } })
    expect(view.container.textContent).toContain('needle-model-64')
    expect(view.container.textContent).not.toContain('batch-model-0')

    // Clear button invokes clearInspector().
    fireEvent.click(screen.getByRole('button', { name: '清空诊断记录' }))
    expect(useAppStore.getState().inspectorEntries).toEqual([])
  })
})
