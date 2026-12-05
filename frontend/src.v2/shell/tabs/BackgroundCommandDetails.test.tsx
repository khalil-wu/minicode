/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LanguageProvider } from '../../i18n'
import { BackgroundCommandDetails } from './BackgroundCommandDetails'
import { ActivityTab } from './ActivityTab'
import { useAppStore } from '../../stores'

const { read, stop, sendAwait } = vi.hoisted(() => {
  Object.defineProperty(globalThis, 'matchMedia', { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
  return { read: vi.fn(), stop: vi.fn(), sendAwait: vi.fn() }
})
vi.mock('../../protocol/conversation-resources', () => ({ fetchBackgroundCommand: read, stopBackgroundCommand: stop }))
vi.mock('../../protocol/ws-outbox', () => ({
  sendClientCommandAwaitResult: sendAwait,
  commandResultSucceeded: (event: { level?: string }) => !['error', 'failed'].includes(String(event.level || '').toLowerCase()),
}))
const detail = { command_id: 'owned', command: 'owned command', description: '', cwd: '/project', status: 'completed', exit_code: 0, started_at: 10, completed_at: 12, conversation_id: 'owner', cleanup_pending: false, cleanup_reason: '', cleanup_error: {}, managed: true, output: 'first ', next_cursor: 6, has_more: true }
beforeEach(() => { read.mockReset(); stop.mockReset(); sendAwait.mockReset(); useAppStore.setState({ conversationId: 'owner', isConnected: true, conversations: [{ id: 'owner', title: 'Task', createdAt: '', updatedAt: '', archived: false }], messages: [], backgroundTasks: [], todos: [], plan: null }) })
afterEach(cleanup)

describe('background command details', () => {
  it('continues output from the returned cursor and shows the real terminal exit status', async () => {
    read.mockResolvedValueOnce(detail).mockResolvedValueOnce({ ...detail, output: 'second', next_cursor: 12, has_more: false })
    render(<BackgroundCommandDetails conversationId="owner" commandId="owned" onBack={() => {}} />)
    await waitFor(() => expect(screen.getByLabelText('后台进程日志').textContent).toBe('first second'))
    expect(read).toHaveBeenNthCalledWith(2, 'owner', 'owned', 6, expect.any(AbortSignal))
    expect(screen.getAllByText('已完成').length).toBeGreaterThan(0)
    expect(screen.getByText('0')).toBeTruthy()
  })
  it('stops the selected command and displays cancellation without changing another command', async () => {
    read.mockResolvedValueOnce({ ...detail, status: 'running', exit_code: null, completed_at: null, has_more: false })
      .mockResolvedValue({ ...detail, status: 'cancelled', exit_code: -1, has_more: false })
    stop.mockResolvedValue({ ...detail, status: 'cancelled', exit_code: -1, has_more: false, stopped: true })
    render(<BackgroundCommandDetails conversationId="owner" commandId="owned" onBack={() => {}} />)
    fireEvent.click(await screen.findByRole('button', { name: '停止进程' }))
    expect(stop).toHaveBeenCalledWith('owner', 'owned')
    await waitFor(() => expect(screen.getAllByText('已停止').length).toBeGreaterThan(0))
    expect(screen.queryByRole('button', { name: '停止进程' })).toBeNull()
  })
  it('opens the background row using its raw command identity rather than its display id', async () => {
    read.mockResolvedValue({ ...detail, has_more: false })
    useAppStore.setState({ backgroundTasks: [{ id: 'owned', conversationId: 'owner', command: 'owned command', status: 'completed', timestamp: 10 }] })
    render(<ActivityTab />)
    fireEvent.click(screen.getByText('owned command'))
    await screen.findByLabelText('后台进程详情')
    expect(read).toHaveBeenCalledWith('owner', 'owned', 0, expect.any(AbortSignal))
  })

  it('localizes ActivityTab empty/populated sections and BackgroundCommandDetails across runtime locale switches while keeping raw data and state', async () => {
    const runningDetail = {
      ...detail,
      command_id: 'command-0',
      conversation_id: 'owner',
      command: 'process English original',
      description: 'Original server description',
      status: 'running',
      exit_code: null,
      completed_at: null,
      managed: false,
      cleanup_pending: true,
      cleanup_reason: 'waiting for child',
      output: 'Original log output',
      has_more: false,
    }
    read.mockResolvedValue(runningDetail)
    useAppStore.setState({ conversationId: null, conversations: [], draft: 'LOCALE_UNSENT_DRAFT' })
    const view = render(<LanguageProvider locale="en-US"><ActivityTab /></LanguageProvider>)
    expect(screen.getByText('No active conversation')).toBeTruthy()
    expect(screen.getByText('Tool calls and outputs appear here once you start a conversation.')).toBeTruthy()

    act(() => {
      useAppStore.setState({
        conversationId: 'owner',
        conversations: [{ id: 'owner', title: 'English task original', createdAt: '', updatedAt: '', archived: false }],
      })
    })
    expect(screen.getByText('No context yet')).toBeTruthy()

    act(() => {
      useAppStore.setState({
        contextUsage: { used: 125, limit: 1000 },
        activeGoal: { text: 'Ship localization cleanly', status: 'active' },
        backgroundTasks: Array.from({ length: 5 }, (_, index) => ({
          id: `command-${index}`,
          conversationId: 'owner',
          command: `process ${index} English original`,
          status: 'completed' as const,
          timestamp: 10,
        })),
      })
    })
    expect(screen.getByRole('region', { name: 'Background commands' })).toBeTruthy()
    expect(screen.getAllByText('Done')).toHaveLength(4)
    expect(screen.getByText('Tasks')).toBeTruthy()
    expect(screen.getByText('Goal')).toBeTruthy()
    expect(screen.getByText('Ship localization cleanly - Active goal')).toBeTruthy()
    expect(screen.getByText('Context')).toBeTruthy()
    expect(screen.getByText('125 / 1,000 tokens - Context used 13%')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Show 1 more' }))
    expect(screen.getAllByText('Done')).toHaveLength(5)

    view.rerender(<LanguageProvider locale="zh-CN"><ActivityTab /></LanguageProvider>)
    expect(screen.getByRole('region', { name: '后台进程' })).toBeTruthy()
    expect(screen.getAllByText('完成')).toHaveLength(5)
    expect(screen.getByText('125 / 1,000 tokens - 上下文已使用 13%')).toBeTruthy()

    view.rerender(<LanguageProvider locale="en-US"><ActivityTab /></LanguageProvider>)
    expect(screen.getByRole('region', { name: 'Background commands' })).toBeTruthy()
    expect(screen.getByText('process 4 English original')).toBeTruthy()

    fireEvent.click(screen.getByText('process 0 English original'))
    await screen.findByRole('button', { name: 'Continue stopping and clean up' })
    expect(screen.getByRole('button', { name: 'Back to Context' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Refresh background command' })).toBeTruthy()
    expect(screen.getByLabelText('Background command log').textContent).toBe('Original log output')
    expect(screen.getByText('Directory')).toBeTruthy()
    expect(screen.getByText('Status')).toBeTruthy()
    expect(screen.getByText('Started')).toBeTruthy()
    expect(screen.getByText('Run time')).toBeTruthy()
    expect(screen.getByText('Exit code')).toBeTruthy()
    expect(screen.getByText('Retained process record from an earlier session; the original runtime ended, so exit code cannot be confirmed.')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toContain('Process cleanup is incomplete. waiting for child')
    expect(stop).not.toHaveBeenCalled()

    view.rerender(<LanguageProvider locale="zh-CN"><ActivityTab /></LanguageProvider>)
    expect(screen.getByRole('button', { name: '继续停止并清理' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '返回上下文' })).toBeTruthy()

    view.rerender(<LanguageProvider locale="en-US"><ActivityTab /></LanguageProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'Back to Context' }))
    expect(screen.getByText('process 0 English original')).toBeTruthy()
    expect(useAppStore.getState().draft).toBe('LOCALE_UNSENT_DRAFT')

    act(() => useAppStore.setState({ isConnected: false }))
    read.mockClear()
    render(<LanguageProvider locale="en-US"><BackgroundCommandDetails conversationId="owner" commandId="command-0" onBack={() => {}} /></LanguageProvider>)
    expect(screen.getByRole('status').textContent).toBe('Connection lost. Process status will refresh once reconnected.')
    expect((screen.getByRole('button', { name: 'Refresh background command' }) as HTMLButtonElement).disabled).toBe(true)
    expect(read).not.toHaveBeenCalled()
  })

  it('isolates in-flight stop requests across unmount/back, conversation switch, and disconnect without dropping cleanup', async () => {
    let rejectStopA!: (err: Error) => void
    let resolveStopConv1!: (value: typeof detail) => void
    let resolveStopDisconnect!: (value: typeof detail) => void
    const detailA = { ...detail, command_id: 'cmd-a', command: 'cmd A', output: 'LOG-A', next_cursor: 5, status: 'running' as const, exit_code: null, completed_at: null, has_more: false }
    const detailB = { ...detail, command_id: 'cmd-b', command: 'cmd B', output: 'LOG-B', next_cursor: 5, status: 'running' as const, exit_code: null, completed_at: null, has_more: false }
    const detailOther = { ...detail, conversation_id: 'owner-2', command_id: 'cmd-a', command: 'other cmd A', output: 'LOG-OTHER', next_cursor: 9, status: 'running' as const, exit_code: null, completed_at: null, has_more: false }

    read.mockImplementation(async (convId, cmdId) => (
      convId === 'owner-2' ? detailOther : cmdId === 'cmd-a' ? detailA : detailB
    ))
    stop
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectStopA = reject }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStopConv1 = resolve }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStopDisconnect = resolve }))

    useAppStore.setState({
      conversationId: 'owner',
      draft: 'KEEP-DRAFT-ISOLATION',
      backgroundTasks: [
        { id: 'cmd-a', conversationId: 'owner', command: 'cmd A', status: 'running', timestamp: 1 },
        { id: 'cmd-b', conversationId: 'owner', command: 'cmd B', status: 'running', timestamp: 2 },
        { id: 'cmd-a', conversationId: 'owner-2', command: 'other cmd A', status: 'running', timestamp: 3 },
      ],
    })

    const view = render(<ActivityTab />)
    fireEvent.click(screen.getByText('cmd A'))
    await waitFor(() => expect(screen.getByLabelText('后台进程日志').textContent).toBe('LOG-A'))
    fireEvent.click(screen.getByRole('button', { name: '停止进程' }))
    expect((screen.getByRole('button', { name: '正在停止…' }) as HTMLButtonElement).disabled).toBe(true)

    // Return to list (unmounts A) and open B -> B stays stoppable, late A rejection stays isolated
    fireEvent.click(screen.getByRole('button', { name: '返回上下文' }))
    fireEvent.click(screen.getByText('cmd B'))
    await waitFor(() => expect(screen.getByLabelText('后台进程日志').textContent).toBe('LOG-B'))
    expect((screen.getByRole('button', { name: '停止进程' }) as HTMLButtonElement).disabled).toBe(false)

    await act(async () => {
      rejectStopA(new Error('late unmount failure'))
      await Promise.resolve()
    })
    expect(screen.queryByRole('alert')).toBeNull()

    // Switch conversation to owner-2 (same commandId 'cmd-a'!) while owner's cmd-a stop is pending
    fireEvent.click(screen.getByRole('button', { name: '返回上下文' }))
    fireEvent.click(screen.getByText('cmd A'))
    await waitFor(() => expect(screen.getByLabelText('后台进程日志').textContent).toBe('LOG-A'))
    fireEvent.click(screen.getByRole('button', { name: '停止进程' }))

    act(() => {
      useAppStore.setState({
        conversationId: 'owner-2',
        conversations: [
          { id: 'owner', title: 'Task', createdAt: '', updatedAt: '', archived: false },
          { id: 'owner-2', title: 'Task 2', createdAt: '', updatedAt: '', archived: false },
        ],
      })
    })
    fireEvent.click(await screen.findByText('other cmd A'))
    await waitFor(() => expect(screen.getByLabelText('后台进程日志').textContent).toBe('LOG-OTHER'))
    expect((screen.getByRole('button', { name: '停止进程' }) as HTMLButtonElement).disabled).toBe(false)

    await act(async () => {
      resolveStopConv1({ ...detailA, status: 'cancelled', exit_code: -1 })
      await Promise.resolve()
    })
    expect(screen.getByLabelText('后台进程日志').textContent).toBe('LOG-OTHER')

    // Disconnect ignores late completion while disconnected
    fireEvent.click(screen.getByRole('button', { name: '停止进程' }))
    expect((screen.getByRole('button', { name: '正在停止…' }) as HTMLButtonElement).disabled).toBe(true)
    act(() => useAppStore.setState({ isConnected: false }))
    expect(screen.getByRole('status').textContent).toBe('连接已中断，恢复后将读取进程实际状态。')
    await act(async () => {
      resolveStopDisconnect({ ...detailOther, status: 'cancelled', exit_code: -1 })
      await Promise.resolve()
    })
    expect(screen.getAllByText('运行中').length).toBeGreaterThan(0)
    expect(useAppStore.getState().draft).toBe('KEEP-DRAFT-ISOLATION')
    view.unmount()
  })

  it('FE8-04: supports inline stop, group stop-all via background.clean, preserves logs on stop without resetting cursor, and caps output at 20000 chars', async () => {
    stop.mockResolvedValue({ ...detail, command_id: 'bg-2', status: 'cancelled', exit_code: -1, has_more: false, output: '' })
    sendAwait.mockResolvedValue({
      type: 'command.result',
      command: 'background.clean',
      level: 'success',
      message: 'cleaned',
      data: { conversation_id: 'owner', cleaned_count: 1, cleaned_command_ids: ['bg-1'] },
    })
    useAppStore.setState({
      backgroundTasks: [
        { id: 'bg-1', conversationId: 'owner', command: 'npm run dev', status: 'running', timestamp: 1 },
        { id: 'bg-2', conversationId: 'owner', command: 'python worker.py', status: 'stalled', timestamp: 2 },
      ],
    })

    const listView = render(<ActivityTab />)
    const inlineStops = screen.getAllByRole('button', { name: '停止后台进程' })
    expect(inlineStops).toHaveLength(2)
    fireEvent.click(inlineStops[0])
    await waitFor(() => expect(stop).toHaveBeenCalledWith('owner', 'bg-2'))
    await waitFor(() => expect(useAppStore.getState().backgroundTasks.find((t) => t.id === 'bg-2')?.status).toBe('cancelled'))

    fireEvent.click(screen.getByRole('button', { name: '停止全部后台进程' }))
    await waitFor(() => expect(sendAwait).toHaveBeenCalledWith(
      { type: 'background.clean', conversation_id: 'owner' },
      'background.clean',
      { silent: true },
    ))
    await waitFor(() => expect(useAppStore.getState().backgroundTasks.find((t) => t.id === 'bg-1')?.status).toBe('cancelled'))
    listView.unmount()

    // BackgroundCommandDetails: preserve loaded output on stop without resetting cursor to 0 + cap rolling tail at 20,000 chars.
    const prefix = 'A'.repeat(12_000)
    const tail = 'B'.repeat(12_000)
    read
      .mockResolvedValueOnce({ ...detail, command_id: 'bg-cap', status: 'running', exit_code: null, completed_at: null, output: prefix, next_cursor: 12_000, has_more: true })
      .mockResolvedValueOnce({ ...detail, command_id: 'bg-cap', status: 'running', exit_code: null, completed_at: null, output: tail, next_cursor: 24_000, has_more: false })
    stop.mockResolvedValueOnce({ ...detail, command_id: 'bg-cap', status: 'cancelled', exit_code: -1, output: '', next_cursor: 24_000, has_more: false, stopped: true })

    render(<BackgroundCommandDetails conversationId="owner" commandId="bg-cap" onBack={() => {}} />)
    await waitFor(() => expect(screen.getByLabelText('后台进程日志').textContent?.length).toBe(20_000))
    expect(screen.getByLabelText('后台进程日志').textContent?.endsWith('B'.repeat(100))).toBe(true)
    expect(screen.getByRole('status').textContent).toContain('20,000')
    const readsBeforeStop = read.mock.calls.length

    fireEvent.click(screen.getByRole('button', { name: '停止进程' }))
    await waitFor(() => expect(screen.getAllByText('已停止').length).toBeGreaterThan(0))
    // Logs remain intact and cursor was NOT reset to 0 for a full re-read.
    expect(screen.getByLabelText('后台进程日志').textContent?.length).toBe(20_000)
    expect(read.mock.calls.length).toBe(readsBeforeStop)
  })

  it('W10FW13B-03: uses a single serialized poller across post-stop tail polling and command switches without doubling logs', async () => {
    read.mockImplementation(async (_convId, cmdId, cursor) => {
      if (cmdId === 'cmd-1') {
        if (cursor === 0) {
          return { ...detail, command_id: 'cmd-1', status: 'running', exit_code: null, completed_at: null, output: 'LOG1-', next_cursor: 5, has_more: false }
        }
        return { ...detail, command_id: 'cmd-1', status: 'cancelled', exit_code: -1, cleanup_pending: false, output: 'TAIL1', next_cursor: 10, has_more: false }
      }
      return { ...detail, command_id: 'cmd-2', status: 'completed', exit_code: 0, output: 'ONCE-B', next_cursor: 6, has_more: false }
    })
    stop.mockResolvedValueOnce({
      ...detail,
      command_id: 'cmd-1',
      status: 'running',
      exit_code: null,
      completed_at: null,
      cleanup_pending: true,
      output: '',
      next_cursor: 5,
      has_more: true,
    })

    const view = render(<BackgroundCommandDetails conversationId="owner" commandId="cmd-1" onBack={() => {}} />)
    await waitFor(() => expect(screen.getByLabelText('后台进程日志').textContent).toBe('LOG1-'))

    // Stop triggers serialized incremental tail poll (preserves LOG1-, appends TAIL1 once).
    fireEvent.click(screen.getByRole('button', { name: '停止进程' }))
    await waitFor(() => expect(screen.getByLabelText('后台进程日志').textContent).toBe('LOG1-TAIL1'))
    expect(read.mock.calls.filter(([, id]) => id === 'cmd-1').map(([, , cursor]) => cursor)).toEqual([0, 5])

    // Switch command on the same component instance: must issue exactly ONE cursor=0 read for cmd-2 (no doubled ONCE-BONCE-B).
    read.mockClear()
    view.rerender(<BackgroundCommandDetails conversationId="owner" commandId="cmd-2" onBack={() => {}} />)
    await waitFor(() => expect(screen.getByLabelText('后台进程日志').textContent).toBe('ONCE-B'))
    await act(async () => { await Promise.resolve() })
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith('owner', 'cmd-2', 0, expect.any(AbortSignal))
    expect(screen.getByLabelText('后台进程日志').textContent).toBe('ONCE-B')
    view.unmount()
  })
})
