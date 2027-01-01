/* @vitest-environment jsdom */
import { loadConversationMenu } from "./ConversationMenu";

// These action suites use a ready interaction module; cold ownership is covered separately.
beforeAll(async () => { await loadConversationMenu(); });

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { sendClientCommandMock, openWorkspaceFolderMock, showConfirmMock, showPromptMock, desktopBridgeRef } = vi.hoisted(() => ({
  sendClientCommandMock: vi.fn(() => true),
  openWorkspaceFolderMock: vi.fn(async (): Promise<string | null> => 'C:\\OpenedProject'),
  showConfirmMock: vi.fn<typeof import('../overlays/DialogService').showConfirm>(async () => false),
  showPromptMock: vi.fn(async (): Promise<string | null> => null),
  desktopBridgeRef: { current: undefined as unknown },
}))

vi.mock('../desktop/runtime', () => ({ isDesktop: () => Boolean(desktopBridgeRef.current), desktop: () => desktopBridgeRef.current, runtime: () => undefined, revealPath: vi.fn() }))
vi.mock('../overlays/ToastContainer', () => ({ pushToast: vi.fn() }))
vi.mock('../workspace/open-workspace-folder', () => ({ openWorkspaceFolder: openWorkspaceFolderMock }))
vi.mock('../overlays/DialogService', () => ({ showConfirm: showConfirmMock, showPrompt: showPromptMock }))
vi.mock('../protocol/ws-outbox', () => ({
  LONG_COMMAND_RESULT_TIMEOUT_MS: 600_000,
  sendClientCommand: sendClientCommandMock,
  sendClientCommandAwaitResult: vi.fn(async (command: { type: string }) => ({
    type: 'command.result', command: command.type, level: 'success', message: '', data: {},
  })),
  sendConversationDeleteCommand: vi.fn(async () => true),
  commandResultSucceeded: (event: { level?: string }) => !['error', 'failed'].includes(String(event.level || '')),
}))

import { useAppStore } from '../stores'
import type { ConversationWorkbenchState } from '../stores/types'
import { ConversationsTab } from './ConversationsTab'
import { sendClientCommandAwaitResult, sendConversationDeleteCommand } from '../protocol/ws-outbox'
import { pushToast } from '../overlays/ToastContainer'
import { handleRuntimeEvent } from '../chat/runtime-events'
import { LanguageProvider } from '../i18n'

async function submitConfirm(options: Parameters<typeof showConfirmMock>[0]) {
  const outcome = await options.onConfirm?.()
  return outcome !== false && typeof outcome !== 'string'
}

function mockActivityIntersections() {
  const observations: Array<(visible: boolean) => void> = []
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private notify: IntersectionObserverCallback) {}
    observe(target: Element) {
      if (target.classList.contains('mc-sidebar-activity-next')) {
        observations.push(isIntersecting => this.notify([{ target, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver))
      }
    }
    unobserve() {}
    disconnect() {}
  })
  return observations
}

describe('ConversationsTab project navigation', () => {
  beforeEach(() => {
    localStorage.removeItem('minicode.sidebar.conversations.state')
    localStorage.removeItem('minicode.sidebar.organizeMode')
    localStorage.removeItem('minicode.sidebar.showProjectChatsInRecents')
    sendClientCommandMock.mockReset().mockReturnValue(true)
    openWorkspaceFolderMock.mockReset()
    openWorkspaceFolderMock.mockResolvedValue('C:\\OpenedProject')
    showConfirmMock.mockReset().mockResolvedValue(false)
    showPromptMock.mockReset().mockResolvedValue(null)
    vi.mocked(pushToast).mockClear()
    vi.mocked(sendConversationDeleteCommand).mockReset().mockResolvedValue(true)
    vi.mocked(sendClientCommandAwaitResult).mockReset().mockImplementation(async command => ({
      type: 'command.result', command: command.type, level: 'success', message: '', data: {},
    }))
    useAppStore.setState({
      appMode: 'cowork',
      conversationId: 'conv-represented',
      pendingConversationSwitchId: null,
      conversations: [{
        id: 'conv-represented', title: 'Existing workspace task',
        updatedAt: '2026-08-15T00:00:00.000Z', workspaceRoot: 'C:\\Represented',
      }],
      conversationMessages: {}, conversationStreaming: {}, conversationHydration: {},
      messages: [], draft: '', attachments: [], selectedMentions: [], selectedSkills: [], quotedMessage: null,
      conversationWorkbenchStates: {},
      recentWorkspaces: [
        { path: 'C:\\Represented', name: 'Represented workspace', projectType: 'node', lastOpened: 1_787_000_000 },
        { path: 'D:\\External\\Tools', name: 'External Tools', projectType: 'python', lastOpened: 1_787_100_000 },
      ],
      recentWorkspacesStatus: 'loaded', recentWorkspacesError: null,
      connectionPhase: 'connected', connectionError: null,
      isConnected: false, isStreaming: false,
      pendingApproval: null, approvalQueue: [], pendingDiffReview: null, diffReviewQueue: [],
      pendingAskUser: null, askUserQueue: [], runtimeSession: null,
      workingDirectory: 'C:\\Represented', workspaceGit: null,
    })
  })

  afterEach(() => { cleanup(); vi.useRealTimers() })

  function selectRecentChats() {
    const conversations = ['first', 'middle', 'last', 'outside'].map((id, i) => ({
      id, title: 'Chat ' + id, updatedAt: new Date(Date.now() - i * 1000).toISOString(),
      workspaceRoot: '/source-' + i, readState: { revision: 'rev-' + i, firstUnread: null },
      hasUnreadTurn: i === 1,
    }))
    useAppStore.setState({ conversations, conversationId: 'last', draft: 'Keep my draft', sidebarOrder: null, recentWorkspaces: [] })
    render(<ConversationsTab conversationId="last" onSetConfirmDialog={vi.fn()} />)
    const row = (id: string) => within(screen.getByRole('region', { name: '最近' })).getByRole('button', { name: 'Chat ' + id })
    fireEvent.click(row('first'), { shiftKey: true })
    const open = (id: string) => fireEvent.contextMenu(row(id), { clientX: 30, clientY: 90 })
    const choose = (name: string) => fireEvent.click(screen.getByRole('menuitem', { name, exact: true }))
    return { row, open, choose, conversations }
  }

  function selectProjectChats(memberships: (string | undefined)[]) {
    const result = selectRecentChats()
    const recentWorkspaces = ['Source', 'Target'].map((name, index) => ({
      name, path: '/' + name, named: true, sourceFolders: ['/source-' + index], lastOpened: 1, projectType: 'project',
    }))
    act(() => useAppStore.setState({ recentWorkspaces, conversations: result.conversations.map((chat, i) => ({
      ...chat, projectId: memberships[i],
    })) }))
    const openProject = () => { result.open('middle'); result.choose('移至项目') }
    const writes = () => vi.mocked(sendClientCommandAwaitResult).mock.calls.map(([command]) => command)
      .filter(command => command.type === 'conversation.project.set')
    return { ...result, openProject, writes, recentWorkspaces }
  }

  it('uses all selected project memberships, skips unchanged chats and prepends moves in reverse order', async () => {
    const { openProject, choose, writes } = selectProjectChats([undefined, '/Target', ''])
    openProject()
    expect(screen.queryByRole('menuitem', { name: /移除/ })).toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Source', exact: true })).toBeTruthy()
    choose('Target')
    expect(showConfirmMock).toHaveBeenCalledOnce()
    expect(writes()).toEqual([])
    showConfirmMock.mockResolvedValueOnce(true)
    vi.mocked(sendClientCommandAwaitResult).mockImplementation(async command => {
      if (command.type === 'conversation.project.set') useAppStore.setState(state => ({ conversations: state.conversations.map(chat =>
        chat.id === command.conversation_id ? { ...chat, projectId: command.project_id } : chat) }))
      return { type: 'command.result', command: command.type, level: 'success', message: '', data: {} }
    })
    openProject()
    await act(async () => { choose('Target') })
    expect(writes()).toEqual(['last', 'first'].map(id => ({ type: 'conversation.project.set', conversation_id: id, project_id: '/Target' })))
    openProject()
    expect(screen.queryByRole('menuitem', { name: 'Target', exact: true })).toBeNull()
    await act(async () => { choose('从项目中移除') })
    expect(writes().slice(2)).toEqual(['first', 'middle', 'last'].map(id => ({ type: 'conversation.project.set', conversation_id: id, project_id: '' })))
    expect(useAppStore.getState()).toMatchObject({ draft: 'Keep my draft', conversationId: 'last', workingDirectory: 'C:\\Represented' })
  })

  it('keeps selected project removal for mixed known projects and excludes remote targets', async () => {
    const { openProject, open, choose, writes } = selectProjectChats([undefined, '/Target', '/Source'])
    openProject()
    await act(async () => { choose('从项目中移除') })
    expect(writes().map(command => command.conversation_id)).toEqual(['first', 'middle', 'last'])
    act(() => useAppStore.setState(state => ({ conversations: state.conversations.map(c => c.id === 'first' ? { ...c, environment: 'ssh' } : c) })))
    open('middle')
    expect(screen.queryByRole('menuitem', { name: '移至项目' })).toBeNull()
  })

  it.each(['target', 'owner', 'source', 'workspace'])('cancels selected project confirmation when %s changes', async change => {
    const { showConfirm } = await vi.importActual<typeof import('../overlays/DialogService')>('../overlays/DialogService')
    showConfirmMock.mockImplementation(showConfirm)
    const { openProject, choose, writes, recentWorkspaces } = selectProjectChats([undefined, '/Source', '/Source'])
    openProject()
    choose('Target')
    await screen.findByRole('dialog', { name: '将对话移至项目？' })
    if (change === 'target') act(() => useAppStore.setState({ recentWorkspaces: recentWorkspaces.slice(0, 1) }))
    else if (change === 'owner') act(() => useAppStore.setState({ conversationId: 'outside' }))
    else if (change === 'source') act(() => useAppStore.setState({ recentWorkspaces: recentWorkspaces.map(p => ({ ...p, sourceFolders: ['/changed'] })) }))
    else act(() => useAppStore.setState(state => ({ conversations: state.conversations.map(c => c.id === 'last' ? { ...c, workspaceRoot: '/other' } : c) })))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(writes()).toEqual([])
    expect(useAppStore.getState().draft).toBe('Keep my draft')
  })

  it.each(['owner', 'pending', 'failure'])('stops selected project assignments after a %s change between responses', async change => {
    const { openProject, choose, writes } = selectProjectChats([undefined, '/Source', '/Source'])
    const outbox = vi.mocked(sendClientCommandAwaitResult)
    outbox.mockImplementationOnce(async command => {
      if (change === 'owner') useAppStore.setState({ pendingConversationSwitchId: 'outside' })
      if (change === 'pending') useAppStore.setState(state => ({ conversations: state.conversations.map(c => c.id === 'middle' ? { ...c, projectId: '' } : c) }))
      return { type: 'command.result', command: command.type, level: change === 'failure' ? 'error' : 'success', message: 'failed', data: {} }
    })
    showConfirmMock.mockResolvedValueOnce(true)
    openProject()
    await act(async () => { choose('Target') })
    expect(writes().map(command => command.conversation_id)).toEqual(['last'])
    if (change === 'failure') expect(pushToast).toHaveBeenCalledWith('failed', 'error', 6000)
  })

  async function selectDeletableChats() {
    const { showConfirm } = await vi.importActual<typeof import('../overlays/DialogService')>('../overlays/DialogService')
    showConfirmMock.mockImplementation(showConfirm)
    const socket = await import('../hooks/useWebSocket')
    const session = { sessionId: 'sidebar-test' }
    vi.spyOn(socket, 'getWebSocket').mockReturnValue(session as never)
    vi.stubGlobal('fetch', async () => Response.json({ sections: [] }))
    useAppStore.setState({ isConnected: true })
    const result = selectRecentChats()
    const invoke = () => { result.open('middle'); result.choose('删除') }
    const writes = () => vi.mocked(sendClientCommandAwaitResult).mock.calls.map(([command]) => command)
      .filter(command => command.type === 'conversation.delete')
    const clickConfirm = async () => {
      const button = within(await screen.findByRole('dialog')).getByRole('button', { name: '删除', exact: true })
      expect(document.activeElement).toBe(button)
      await act(async () => { fireEvent.click(button) })
      expect(screen.queryByRole('dialog')).toBeNull()
    }
    return { ...result, session, invoke, writes, clickConfirm }
  }

  describe('selected chat deletion', () => {
    afterEach(() => {
      const cancel = screen.queryByRole('button', { name: '取消', exact: true })
      if (cancel) fireEvent.click(cancel)
      act(() => useAppStore.setState({ activeConversationDraftId: null, conversationDrafts: {}, homeConversationDraftIds: {}, workspaceComposerDrafts: {} }))
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    })

    it.each(['remote', 'aeon', 'offline', 'host'])('omits the action for a group with %s ownership', async change => {
      const { open, conversations, session, writes } = await selectDeletableChats()
      if (change === 'host') session.sessionId = ''
      else if (change === 'offline') act(() => useAppStore.setState({ isConnected: false }))
      else act(() => useAppStore.setState({ conversations: conversations.map(c => c.id !== 'first' ? c
        : change === 'aeon' ? { ...c, threadSource: 'aeon' } : { ...c, environment: 'remote' }) }))
      open('middle')
      expect(screen.getByRole('menuitem', { name: '归档' })).toBeTruthy()
      expect(screen.queryByRole('menuitem', { name: '删除' })).toBeNull()
      expect(writes()).toEqual([])
    })

    it.each(['escape', 'cancel', 'close', 'owner', 'session', 'identity', 'isolation', 'source'])('does not delete on %s', async change => {
      const { invoke, conversations, session, writes } = await selectDeletableChats()
      invoke()
      const dialog = await screen.findByRole('dialog', { name: '要删除 3 个聊天吗？' })
      expect(dialog.textContent).toContain('这将永久删除所选聊天、对应的子智能体聊天以及所有关联的侧边聊天。此操作无法撤销。')
      if (change === 'escape') fireEvent.keyDown(dialog, { key: 'Escape' })
      else if (change === 'cancel' || change === 'close') fireEvent.click(within(dialog).getByRole('button', { name: change === 'cancel' ? '取消' : '关闭对话框' }))
      else if (change === 'owner') act(() => useAppStore.setState({ conversationId: 'outside' }))
      else if (change === 'session') {
        session.sessionId = 'replacement'
        fireEvent.click(within(dialog).getByRole('button', { name: '删除', exact: true }))
      } else act(() => useAppStore.setState({ conversations: conversations.map(c => c.id !== 'first' ? c
        : change === 'identity' ? { ...c, createdAt: 'new' } : change === 'isolation' ? { ...c, gitIsolated: true } : { ...c, threadSource: 'aeon' }) }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(writes()).toEqual([])
      expect(useAppStore.getState().draft).toBe('Keep my draft')
    })

    it('locks the full group, continues after a refusal and re-confirms only failed targets', async () => {
      const { invoke, open, conversations, clickConfirm, writes } = await selectDeletableChats()
      act(() => useAppStore.setState({ conversations: conversations.map(c => c.id === 'first' ? { ...c, gitIsolated: true } : c) }))
      let release!: () => void
      const first = new Promise<void>(resolve => { release = resolve })
      let refusal = true
      vi.mocked(sendClientCommandAwaitResult).mockImplementation(async command => {
        const base = { type: 'command.result' as const, command: command.type, message: '' }
        if (command.type !== 'conversation.delete') return { ...base, level: 'success', data: {} }
        if (command.conversation_id === 'first') await first
        if (command.conversation_id === 'middle' && refusal) {
          refusal = false
          return { ...base, level: 'error', data: { deleted: false, reason: 'attached_threads_exist' } }
        }
        useAppStore.setState(state => ({ conversations: state.conversations.filter(c => c.id !== command.conversation_id),
          conversationId: state.conversationId === command.conversation_id ? 'outside' : state.conversationId }))
        return { ...base, level: 'success', data: { deleted: true, conversation_id: command.conversation_id } }
      })
      invoke()
      await clickConfirm()
      expect(useAppStore.getState().conversationId).toBeNull()
      expect(useAppStore.getState().activeConversationDraftId).toBeTruthy()
      expect(useAppStore.getState().conversationWorkbenchStates.last?.draft).toBe('Keep my draft')
      expect(writes()).toEqual([{ type: 'conversation.delete', conversation_id: 'first', cleanup_worktree: true, client_resource_cleanup: false }])
      open('middle')
      expect(screen.queryByRole('menuitem', { name: '删除' })).toBeNull()
      expect(writes()).toHaveLength(1)
      fireEvent.keyDown(document, { key: 'Escape' })
      await act(async () => { release() })
      expect(writes().map(c => c.conversation_id)).toEqual(['first', 'middle', 'last'])
      const notice = vi.mocked(pushToast).mock.calls.at(-1)!
      expect(notice.slice(0, 2)).toEqual(['未能完成删除 1 个聊天的操作。部分关联聊天可能已被删除。请重试。', 'error'])
      expect(notice[3]?.label).toBe('重试')
      await act(async () => { notice[3]!.onClick() })
      expect(screen.getByRole('dialog', { name: '要删除聊天吗？' })).toBeTruthy()
      expect(writes()).toHaveLength(3)
      await clickConfirm()
      expect(writes().map(c => c.conversation_id)).toEqual(['first', 'middle', 'last', 'middle'])
      expect(pushToast).toHaveBeenLastCalledWith('聊天已删除', 'success')
      expect(useAppStore.getState().conversations.map(c => c.id)).toEqual(['outside'])
    })

    it.each(['success', 'failure', 'session', 'replacement', 'owner', 'draft'])('checks each captured item and reply on %s', async change => {
      const { invoke, conversations, session, clickConfirm, writes } = await selectDeletableChats()
      vi.mocked(sendClientCommandAwaitResult).mockImplementation(async command => {
        if (command.type === 'conversation.delete' && command.conversation_id === 'first') {
          if (change === 'session') session.sessionId = 'other'
          if (change === 'draft') useAppStore.setState({ activeConversationDraftId: 'another-home' })
          if (change === 'owner') useAppStore.setState({ pendingConversationSwitchId: 'outside' })
          if (change === 'replacement') useAppStore.setState({ conversations: conversations.map(c => c.id !== 'middle' ? c : { ...c, workspaceRoot: '/new' }) })
          if (change === 'failure') throw new Error('connection failed')
        }
        const warning = change === 'failure' && command.type === 'conversation.delete' && command.conversation_id === 'middle'
        return { type: 'command.result', command: command.type, level: warning ? 'warning' : 'success', message: '', data: { deleted: !warning } }
      })
      invoke()
      await clickConfirm()
      const sent = writes().map(c => c.conversation_id)
      if (change === 'success' || change === 'failure') expect(sent).toEqual(['first', 'middle', 'last'])
      else expect(sent).toEqual(['first'])
      if (change === 'success') expect(pushToast).toHaveBeenLastCalledWith('已删除 3 个聊天', 'success')
      else if (change === 'failure') {
        const notice = vi.mocked(pushToast).mock.calls.at(-1)!
        expect(notice[0]).toContain('2 个聊天')
        session.sessionId = 'another-session'
        await act(async () => { notice[3]!.onClick() })
        expect(screen.queryByRole('dialog')).toBeNull()
      } else expect(vi.mocked(pushToast).mock.calls.some(([, level]) => level === 'success')).toBe(false)
    })

    it.each(['cleanup', 'attached', 'unknown', 'different', 'missing'] as const)('handles a %s result without retrying committed rows', async kind => {
      const { invoke, clickConfirm, writes } = await selectDeletableChats()
      vi.mocked(sendClientCommandAwaitResult).mockImplementation(async command => {
        const result = { type: 'command.result' as const, command: command.type, message: '', level: 'success' as const, data: { deleted: true } }
        if (command.type !== 'conversation.delete' || command.conversation_id !== 'middle') return result
        if (kind === 'cleanup') return { ...result, level: 'warning', message: 'Secondary cleanup failed.' }
        if (kind === 'attached') return { ...result, data: { deleted: true, failed_attached_ids: ['child'] } }
        if (kind === 'unknown') return { ...result, data: {} }
        if (kind === 'different') return { ...result, data: { deleted: true, conversation_id: 'outside' } }
        return { ...result, level: 'error', message: "Conversation 'middle' not found", data: { conversation_id: 'middle' } }
      })
      invoke()
      await clickConfirm()
      expect(writes().map(c => c.conversation_id)).toEqual(['first', 'middle', 'last'])
      const notice = vi.mocked(pushToast).mock.calls.at(-1)!
      if (kind === 'unknown' || kind === 'different') {
        expect(notice[1]).toBe('error')
        expect(notice[0]).toContain('1 个聊天')
        expect(notice[3]?.label).toBe('重试')
      } else {
        expect(notice[3]).toBeUndefined()
        if (kind === 'missing') expect(notice[1]).toBe('success')
        else {
          expect(notice[1]).toBe('warning')
          expect(notice[0]).toContain(kind === 'cleanup' ? 'Secondary cleanup failed.' : '关联的侧边聊天')
        }
      }
    })
  })

  it('uses the selected order for pin and explicit read actions and keeps the unselected menu independent', async () => {
    const history = await import('../composer/queued-message-undo')
    history.resetQueuedMessageHistoryForTests()
    const { open, choose } = selectRecentChats()
    const calls = vi.mocked(sendClientCommandAwaitResult).mock.calls
    open('outside')
    expect(screen.getByRole('menuitem', { name: '重命名' })).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    open('middle')
    for (const name of ['重命名', '在新窗口中打开', '分叉', '复制']) expect(screen.queryByRole('menuitem', { name })).toBeNull()
    choose('标记为已读')
    expect(calls.map(([command]) => command)).toEqual(['first', 'middle', 'last'].map((id, i) => ({
      type: 'conversation.read_state.set', conversation_id: id, has_unread_turn: false, expected_revision: 'rev-' + i,
    })))
    open('first')
    choose('置顶')
    expect(calls.slice(3).map(([command]) => command)).toEqual(['first', 'middle', 'last'].map(id => ({
      type: 'conversation.pin.set', conversation_id: id, pinned: true,
    })))
    await waitFor(() => expect(history.queuedMessageHistorySnapshot().undo).toBe(true))
    for (const id of ['last', 'middle', 'first']) {
      await act(async () => {
        expect(history.dispatchQueuedMessageHistory('undo')).toBe(true)
        await history.waitForQueuedMessageHistory()
      })
      expect(calls.at(-1)?.[0]).toEqual({ type: 'conversation.pin.set', conversation_id: id, pinned: false })
    }
    expect(useAppStore.getState()).toMatchObject({ conversationId: 'last', draft: 'Keep my draft', pendingConversationSwitchId: null })
    history.resetQueuedMessageHistoryForTests()
  })

  it('rechecks running work and schedules before archiving a range and cancels when its workspace changes', async () => {
    const { showConfirm } = await vi.importActual<typeof import('../overlays/DialogService')>('../overlays/DialogService')
    showConfirmMock.mockImplementation(showConfirm)
    const { open, choose, conversations } = selectRecentChats()
    const outbox = vi.mocked(sendClientCommandAwaitResult)
    outbox.mockResolvedValueOnce({ type: 'command.result', command: 'scheduler.list', level: 'success', message: '', data: {
      tasks: [{ kind: 'heartbeat', conversation_id: 'first', enabled: false, name: 'Paused' }],
    } })
    act(() => useAppStore.setState({ isConnected: true }))
    open('middle')
    choose('归档')
    const dialog = await screen.findByRole('dialog', { name: '是否归档聊天并移除定时任务？' })
    expect(within(dialog).getByRole('button', { name: '归档并移除' })).toBeTruthy()
    expect(dialog.textContent).not.toContain('最近的聊天不会被归档')
    act(() => useAppStore.setState({ conversationStreaming: { last: true } }))
    expect(within(dialog).getByRole('button', { name: '停止并归档' })).toBeTruthy()
    expect(dialog.textContent).toContain('停止并归档 3 个聊天？')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    open('last')
    choose('归档')
    await screen.findByRole('dialog')
    act(() => useAppStore.setState({ conversations: conversations.map(c => c.id === 'first' ? { ...c, workspaceRoot: '/other' } : c) }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(outbox.mock.calls.filter(([command]) => command.type === 'conversation.archive')).toHaveLength(0)
    expect(useAppStore.getState().draft).toBe('Keep my draft')
  })

  it.each(['owner', 'workspace', 'archived', 'selection'])('invalidates a native range reply on %s changes without falling back to a single action', async change => {
    let respond!: (id: string) => void
    const show = vi.fn((_items: { label: string; id: string }[]) => new Promise<string>(resolve => { respond = resolve }))
    desktopBridgeRef.current = { platformInfo: { platform: 'darwin' }, menu: { showContextMenu: show } }
    try {
      const { row, conversations } = selectRecentChats()
      await act(async () => { fireEvent.keyDown(row('middle'), { shiftKey: true, key: 'F10' }) })
      expect(show).toHaveBeenCalledOnce()
      const items = show.mock.calls[0][0]
      expect(items.some(item => item.label === '重命名')).toBe(false)
      const pin = items.find(item => item.label === '置顶')!
      if (change === 'owner') act(() => useAppStore.setState({ pendingConversationSwitchId: 'outside' }))
      else if (change === 'workspace') act(() => useAppStore.setState({ workingDirectory: '/another' }))
      else if (change === 'archived') act(() => useAppStore.setState({ conversations: conversations.map(c => c.id === 'first' ? { ...c, archived: true } : c) }))
      else fireEvent.click(row('middle'), { shiftKey: true })
      expect(row('middle').getAttribute('aria-expanded')).toBe('false')
      await act(async () => respond(pin.id))
      expect(sendClientCommandAwaitResult).not.toHaveBeenCalled()
      expect(useAppStore.getState().draft).toBe('Keep my draft')
      expect(show).toHaveBeenCalledOnce()
    } finally { desktopBridgeRef.current = undefined }
  })

  it.each([0, 1, 3])('archives only the captured chats, keeps %i successes in one undo and reports failures', async successes => {
    const history = await import('../composer/queued-message-undo')
    history.resetQueuedMessageHistoryForTests()
    const { open, choose, conversations } = selectRecentChats()
    showConfirmMock.mockImplementationOnce(submitConfirm)
    const outbox = vi.mocked(sendClientCommandAwaitResult)
    const ids = conversations.slice(0, successes).map(c => c.id)
    outbox.mockImplementation(async command => ({ type: 'command.result', command: command.type,
      level: command.type === 'conversation.archive' && !ids.includes(command.conversation_id) ? 'error' : 'success', message: '', data: {},
    }))
    open('first')
    choose('归档')
    expect(showConfirmMock).toHaveBeenCalledWith(expect.objectContaining({ title: '归档 3 个聊天？', confirmLabel: '全部归档',
      message: '这会归档所选聊天。你稍后可在已归档的聊天中找到它们' }))
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith(
      successes === 3 ? '已归档 3 个聊天' : successes ? '已归档 1 个聊天；2 个未成功' : '未成功归档所选聊天',
      successes === 3 ? 'success' : 'error', 5000, successes ? expect.objectContaining({ label: '撤销' }) : undefined))
    expect(outbox.mock.calls.map(([command]) => command)).toEqual(['first', 'middle', 'last'].map(id => ({ type: 'conversation.archive',
      conversation_id: id, archived: true, ...(id === 'last' ? { archive_navigation: 'home' } : {}) })))
    expect(history.queuedMessageHistorySnapshot().undo).toBe(successes > 0)
    if (successes) for (const direction of ['undo', 'redo'] as const) {
      outbox.mockClear()
      await act(async () => {
        expect(history.dispatchQueuedMessageHistory(direction)).toBe(true)
        await history.waitForQueuedMessageHistory()
      })
      expect(outbox.mock.calls.map(([command]) => command)).toEqual(ids.map(id => direction === 'undo'
        ? { type: 'conversation.unarchive', conversation_id: id, archived: false, restore_pin: true }
        : { type: 'conversation.archive', conversation_id: id, archived: true }))
    }
    expect(useAppStore.getState().draft).toBe('Keep my draft')
    history.resetQueuedMessageHistoryForTests()
  })

  it('offers Review after three archives in one group and archives the rest only through its confirmation', async () => {
    const history = await import('../composer/queued-message-undo')
    history.resetQueuedMessageHistoryForTests()
    const conversations = ['r1', 'r2', 'r3', 'r4'].map((id, i) => ({
      id, title: 'Chat ' + id, updatedAt: new Date(Date.now() - i * 1000).toISOString(),
    }))
    const outbox = vi.mocked(sendClientCommandAwaitResult)
    outbox.mockImplementation(async command => {
      if (command.type === 'conversation.archive' && command.archived) {
        useAppStore.setState(s => ({ conversations: s.conversations.map(c =>
          c.id === command.conversation_id ? { ...c, archived: true } : c) }))
      }
      return { type: 'command.result', command: command.type, level: 'success', message: '', data: {} }
    })
    showConfirmMock.mockResolvedValue(true)
    useAppStore.setState({ conversations, conversationId: 'r4', draft: 'Keep my draft', sidebarOrder: null, recentWorkspaces: [] })
    render(<ConversationsTab conversationId="r4" onSetConfirmDialog={vi.fn()} />)
    const row = (id: string) => within(screen.getByRole('region', { name: '最近' })).getByRole('button', { name: 'Chat ' + id })
    const archive = async (id: string) => {
      fireEvent.contextMenu(row(id), { clientX: 30, clientY: 90 })
      fireEvent.click(screen.getByRole('menuitem', { name: '归档', exact: true }))
      await waitFor(() => expect(useAppStore.getState().conversations.find(chat => chat.id === id)?.archived).toBe(true))
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    }
    await archive('r1')
    await archive('r2')
    expect(vi.mocked(pushToast).mock.calls.some(([message]) => String(message).includes('剩余的聊天'))).toBe(false)
    await archive('r3')
    const offer = vi.mocked(pushToast).mock.calls.find(([message]) => message === '要归档 最近 中剩余的聊天吗？')
    expect(offer).toEqual(['要归档 最近 中剩余的聊天吗？', 'info', 6000,
      expect.objectContaining({ id: 'sidebar-archive-suggestion', label: '查看' })])
    expect(screen.queryByTestId('sidebar-archive-suggestion')).toBeNull()
    expect(useAppStore.getState().conversations.find(chat => chat.id === 'r4')?.archived).toBeFalsy()
    const action = offer![3] as { id: string; label: string; onClick: () => void }
    showConfirmMock.mockClear()
    await act(async () => {
      action.onClick()
      await waitFor(() => expect(useAppStore.getState().conversations.find(chat => chat.id === 'r4')?.archived).toBe(true))
    })
    expect(showConfirmMock).toHaveBeenCalledOnce()
    expect(showConfirmMock).toHaveBeenCalledWith(expect.objectContaining({
      variant: 'priority-archive', title: '要将 最近 中的 1 个聊天归档吗？',
      message: '你可以稍后在设置中恢复这些聊天', confirmLabel: '全部归档', cancelLabel: '取消',
    }))
    expect(outbox.mock.calls.filter(([command]) => command.type === 'conversation.archive' && command.conversation_id === 'r4')).toHaveLength(1)
    expect(pushToast).toHaveBeenCalledWith('已归档 1 个聊天', 'success', 5000, expect.objectContaining({ label: '撤销' }))
    expect(useAppStore.getState().draft).toBe('Keep my draft')
    history.resetQueuedMessageHistoryForTests()
  })

  it('reloads the group directory when Review is clicked and archives chats beyond the loaded pages', async () => {
    const directory = await import('../protocol/conversation-directory')
    const socket = await import('../hooks/useWebSocket')
    const history = await import('../composer/queued-message-undo')
    history.resetQueuedMessageHistoryForTests()
    const conversations = ['r1', 'r2', 'r3', 'r4'].map((id, i) => ({
      id, title: 'Chat ' + id, updatedAt: new Date(Date.now() - i * 1000).toISOString(),
    }))
    const outbox = vi.mocked(sendClientCommandAwaitResult)
    outbox.mockImplementation(async command => {
      if (command.type === 'conversation.archive' && command.archived) {
        useAppStore.setState(s => ({ conversations: s.conversations.map(c =>
          c.id === command.conversation_id ? { ...c, archived: true } : c) }))
      }
      return { type: 'command.result', command: command.type, level: 'success', message: '', data: {} }
    })
    showConfirmMock.mockResolvedValue(true)
    const previousDirectory = useAppStore.getState().conversationDirectory
    useAppStore.setState({ conversations, conversationId: 'r4', draft: 'Keep my draft', sidebarOrder: null, recentWorkspaces: [] })
    render(<ConversationsTab conversationId="r4" onSetConfirmDialog={vi.fn()} />)
    const row = (id: string) => within(screen.getByRole('region', { name: '最近' })).getByRole('button', { name: 'Chat ' + id })
    for (const id of ['r1', 'r2', 'r3']) {
      fireEvent.contextMenu(row(id), { clientX: 30, clientY: 90 })
      fireEvent.click(screen.getByRole('menuitem', { name: '归档', exact: true }))
      await waitFor(() => expect(useAppStore.getState().conversations.find(chat => chat.id === id)?.archived).toBe(true))
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    }
    const offer = vi.mocked(pushToast).mock.calls.find(([message]) => message === '要归档 最近 中剩余的聊天吗？')
    const action = offer![3] as { onClick: () => void }
    useAppStore.setState({ conversationDirectory: { nextCursor: 'tail-1', projectCursors: {} } })
    const getWebSocket = vi.spyOn(socket, 'getWebSocket').mockReturnValue({ sessionId: 'suggestion-session' } as never)
    const request = vi.spyOn(directory, 'fetchConversationDirectory')
      .mockResolvedValueOnce({ data: [
        { id: 'r5', title: 'Chat r5', updated_at: new Date().toISOString(), archived: false, pinned: false, conversation_type: 'main' },
        { id: 'r6', title: 'Chat r6', updated_at: new Date().toISOString(), archived: true, pinned: false, conversation_type: 'main' },
      ], next_cursor: 'tail-2', backwards_cursor: null, inventory_instance_id: 'inv', inventory_revision: 2 })
      .mockResolvedValueOnce({ data: [], next_cursor: null, backwards_cursor: null, inventory_instance_id: 'inv', inventory_revision: 2 })
    try {
      showConfirmMock.mockClear()
      await act(async () => {
        action.onClick()
        await waitFor(() => expect(pushToast).toHaveBeenCalledWith('已归档 2 个聊天', 'success', 5000, expect.objectContaining({ label: '撤销' })))
      })
      expect(request.mock.calls).toEqual([
        [{ sidebar_scope: 'recent', cursor: 'tail-1', limit: 100 }, 'suggestion-session'],
        [{ sidebar_scope: 'recent', cursor: 'tail-2', limit: 100 }, 'suggestion-session'],
      ])
      expect(showConfirmMock).toHaveBeenCalledOnce()
      expect(showConfirmMock).toHaveBeenCalledWith(expect.objectContaining({
        title: '要将 最近 中的 2 个聊天归档吗？', message: '你可以稍后在设置中恢复这些聊天', confirmLabel: '全部归档',
      }))
      expect(outbox.mock.calls.map(([command]) => command).filter(command => command.type === 'conversation.archive').slice(-2))
        .toEqual(['r4', 'r5'].map(id => ({ type: 'conversation.archive', conversation_id: id, archived: true })))
    } finally {
      request.mockRestore(); getWebSocket.mockRestore()
      useAppStore.setState({ conversationDirectory: previousDirectory })
      history.resetQueuedMessageHistoryForTests()
    }
  })

  it('reports archiveSuggestion.loadError and archives nothing when the group cannot be reloaded', async () => {
    const directory = await import('../protocol/conversation-directory')
    const socket = await import('../hooks/useWebSocket')
    const history = await import('../composer/queued-message-undo')
    history.resetQueuedMessageHistoryForTests()
    const conversations = ['r1', 'r2', 'r3', 'r4'].map((id, i) => ({
      id, title: 'Chat ' + id, updatedAt: new Date(Date.now() - i * 1000).toISOString(),
    }))
    const outbox = vi.mocked(sendClientCommandAwaitResult)
    outbox.mockImplementation(async command => {
      if (command.type === 'conversation.archive' && command.archived) {
        useAppStore.setState(s => ({ conversations: s.conversations.map(c =>
          c.id === command.conversation_id ? { ...c, archived: true } : c) }))
      }
      return { type: 'command.result', command: command.type, level: 'success', message: '', data: {} }
    })
    showConfirmMock.mockResolvedValue(true)
    const previousDirectory = useAppStore.getState().conversationDirectory
    useAppStore.setState({ conversations, conversationId: 'r4', draft: 'Keep my draft', sidebarOrder: null, recentWorkspaces: [] })
    render(<ConversationsTab conversationId="r4" onSetConfirmDialog={vi.fn()} />)
    const row = (id: string) => within(screen.getByRole('region', { name: '最近' })).getByRole('button', { name: 'Chat ' + id })
    for (const id of ['r1', 'r2', 'r3']) {
      fireEvent.contextMenu(row(id), { clientX: 30, clientY: 90 })
      fireEvent.click(screen.getByRole('menuitem', { name: '归档', exact: true }))
      await waitFor(() => expect(useAppStore.getState().conversations.find(chat => chat.id === id)?.archived).toBe(true))
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    }
    const offer = vi.mocked(pushToast).mock.calls.find(([message]) => message === '要归档 最近 中剩余的聊天吗？')
    const action = offer![3] as { onClick: () => void }
    useAppStore.setState({ conversationDirectory: { nextCursor: 'tail-1', projectCursors: {} } })
    const getWebSocket = vi.spyOn(socket, 'getWebSocket').mockReturnValue({ sessionId: 'suggestion-session' } as never)
    const request = vi.spyOn(directory, 'fetchConversationDirectory').mockRejectedValue(new Error('offline'))
    try {
      showConfirmMock.mockClear()
      await act(async () => {
        action.onClick()
        await waitFor(() => expect(pushToast).toHaveBeenCalledWith('未能加载 最近 中的所有聊天', 'error'))
      })
      expect(request).toHaveBeenCalledOnce()
      expect(showConfirmMock).not.toHaveBeenCalled()
      expect(outbox.mock.calls.filter(([command]) => command.type === 'conversation.archive'
        && command.conversation_id === 'r4')).toHaveLength(0)
      expect(useAppStore.getState().conversations.find(chat => chat.id === 'r4')?.archived).toBeFalsy()
    } finally {
      request.mockRestore(); getWebSocket.mockRestore()
      useAppStore.setState({ conversationDirectory: previousDirectory })
      history.resetQueuedMessageHistoryForTests()
    }
  })

  it('routes numbered chat selection through the visible pinned and sorted recents order without clearing drafts', () => {
    const original = useAppStore.getState().requestConversationSwitch
    const request = vi.fn()
    useAppStore.setState({ requestConversationSwitch: request, recentWorkspaces: [], draft: 'Keep numeric navigation draft',
      conversations: [
        { id: 'private', title: 'Temporary recent', updatedAt: '2026-09-01', ephemeral: true },
        { id: 'older', title: 'Older', updatedAt: '2026-08-01' },
        { id: 'pinned', title: 'Pinned', updatedAt: '2026-08-02', pinned: true },
        { id: 'latest', title: 'Latest', updatedAt: '2026-08-15' },
      ], sidebarOrder: null })
    try {
      render(<ConversationsTab conversationId="conv-represented" onSetConfirmDialog={vi.fn()} />)
      act(() => window.dispatchEvent(new CustomEvent('select-numbered-chat', { detail: { index: 1, conversationId: 'conv-represented' } })))
      expect(screen.queryByText('Temporary recent')).toBeNull()
      expect(request).toHaveBeenCalledExactlyOnceWith('latest')
      expect(useAppStore.getState().draft).toBe('Keep numeric navigation draft')
      act(() => window.dispatchEvent(new CustomEvent('select-numbered-chat', { detail: { index: 0, conversationId: 'retired-owner' } })))
      expect(request).toHaveBeenCalledTimes(1)
    } finally { useAppStore.setState({ requestConversationSwitch: original }) }
  })

  it('shows project chats in Recents by default and keeps one selected occurrence when toggling the preference', () => {
    useAppStore.setState({ draft: 'Unsent draft' })
    const tab = <ConversationsTab conversationId="conv-represented" onSetConfirmDialog={vi.fn()} />
    const { unmount } = render(tab)
    const task = { name: 'Existing workspace task', exact: true }
    const project = within(screen.getByRole('region', { name: '工作区 Represented' })).getByRole('button', task)
    const recent = () => within(screen.getByRole('region', { name: '最近' }))
    expect(project.getAttribute('aria-current')).toBe('page')
    const copy = recent().getByRole('button', task)
    expect(copy.getAttribute('aria-current')).toBeNull()
    fireEvent.click(copy)
    expect(copy.getAttribute('aria-current')).toBe('page')
    expect(project.getAttribute('aria-current')).toBeNull()
    const trigger = screen.getByRole('button', { name: '聊天侧边栏选项' })
    fireEvent.click(trigger)
    const show = screen.getByRole('menuitem', { name: '显示' })
    fireEvent.click(show)
    fireEvent.keyDown(show, { key: 'ArrowRight' })
    const check = screen.getByRole('menuitemcheckbox', { name: '项目聊天', checked: true })
    expect(document.activeElement).toBe(check)
    expect(check.querySelector('.mc-menu-leading-icon')).toBeNull()
    fireEvent.keyDown(check, { key: ' ' })
    expect(screen.getAllByRole('menu')).toHaveLength(2)
    expect(check.getAttribute('aria-checked')).toBe('false')
    expect(document.activeElement).toBe(check)
    expect(recent().queryByRole('button', task)).toBeNull()
    expect(project.getAttribute('aria-current')).toBe('page')
    fireEvent.keyDown(check, { key: 'Escape' })
    expect(document.activeElement).toBe(show)
    fireEvent.keyDown(show, { key: 'Escape' })
    expect(document.activeElement).toBe(trigger)
    expect(localStorage.getItem('minicode.sidebar.showProjectChatsInRecents')).toBe('false')
    unmount()
    render(tab)
    expect(recent().queryByRole('button', task)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '聊天侧边栏选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '显示' }))
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: '项目聊天', checked: false }))
    expect(recent().getByRole('button', task)).toBeTruthy()
    expect(localStorage.getItem('minicode.sidebar.showProjectChatsInRecents')).toBe('true')
    expect(useAppStore.getState()).toMatchObject({ draft: 'Unsent draft', conversationId: 'conv-represented' })
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled()
  })

  it('shows a project chat once when hidden in Recents and selects its row after switching to one list', () => {
    localStorage.setItem('minicode.sidebar.showProjectChatsInRecents', 'false')
    useAppStore.setState({ draft: 'Unsent original input' })
    const { container } = render(<ConversationsTab conversationId="conv-represented" onSetConfirmDialog={vi.fn()} />)
    const project = screen.getByRole('region', { name: '工作区 Represented' })
    const recent = screen.getByRole('region', { name: '最近' })
    const title = 'Existing workspace task'
    const task = within(project).getByRole('button', { name: title, exact: true })
    expect(task.getAttribute('aria-current')).toBe('page')
    fireEvent.click(task)
    expect(within(recent).queryByRole('button', { name: title, exact: true })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '聊天侧边栏选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '整理侧边栏' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: '合并显示' }))
    expect(screen.queryByRole('region', { name: '工作区 Represented' })).toBeNull()
    const recentTask = within(recent).getByRole('button', { name: title, exact: true })
    expect(container.querySelectorAll('[data-session-row][data-active="true"]')).toHaveLength(1)
    expect(recentTask.getAttribute('aria-current')).toBe('page')
    fireEvent.click(recentTask)
    fireEvent.click(screen.getByRole('button', { name: '聊天侧边栏选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '整理侧边栏' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: '分项目显示' }))
    expect(within(screen.getByRole('region', { name: '工作区 Represented' }))
      .getByRole('button', { name: title, exact: true }).getAttribute('aria-current')).toBe('page')
    expect(within(recent).queryByRole('button', { name: title, exact: true })).toBeNull()
    expect(useAppStore.getState().draft).toBe('Unsent original input')
    expect(useAppStore.getState().pendingConversationSwitchId).toBeNull()
  })

  it('uses Recents for an ordinary thread and selects the new owner when an external switch completes', () => {
    useAppStore.setState({ conversations: [...useAppStore.getState().conversations, {
      id: 'ordinary', title: 'Ordinary thread', updatedAt: '2026-10-14',
    }] })
    const { container, rerender } = render(<ConversationsTab conversationId="conv-represented" onSetConfirmDialog={vi.fn()} />)
    fireEvent.click(within(screen.getByRole('region', { name: '最近' })).getByRole('button', { name: 'Ordinary thread', exact: true }))
    expect(useAppStore.getState().pendingConversationSwitchId).toBe('ordinary')
    act(() => useAppStore.getState().applyConversationSwitched({ conversationId: 'ordinary' }))
    expect(useAppStore.getState().pendingConversationSwitchId).toBeNull()
    rerender(<ConversationsTab conversationId="ordinary" onSetConfirmDialog={vi.fn()} />)
    expect(container.querySelectorAll('[data-session-row][data-active="true"]')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Ordinary thread', exact: true }).getAttribute('aria-current')).toBe('page')
    act(() => useAppStore.getState().applyConversationSwitched({ conversationId: 'conv-represented' }))
    rerender(<ConversationsTab conversationId="conv-represented" onSetConfirmDialog={vi.fn()} />)
    expect(within(screen.getByRole('region', { name: '工作区 Represented' })).getByRole('button', { name: 'Existing workspace task', exact: true }).getAttribute('aria-current')).toBe('page')
    expect(container.querySelectorAll('[data-session-row][data-active="true"]')).toHaveLength(1)
  })

  it('opens a pending thread once on title double-click while keeping rename, retries and other targets available', () => {
    useAppStore.setState({
      draft: 'Unsent input',
      conversations: [...useAppStore.getState().conversations,
        { id: 'first', title: 'First thread', updatedAt: '2026-10-14' },
        { id: 'second', title: 'Second thread', updatedAt: '2026-10-15' },
      ],
    })
    render(<ConversationsTab conversationId="conv-represented" onSetConfirmDialog={vi.fn()} />)
    const recent = within(screen.getByRole('region', { name: '最近' }))
    const title = recent.getByText('First thread')
    fireEvent.click(title, { detail: 1 })
    fireEvent.click(title, { detail: 2 })
    fireEvent.doubleClick(title, { detail: 2 })
    const input = recent.getByRole('textbox', { name: '聊天标题' })
    expect(sendClientCommandMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'conversation.switch', conversation_id: 'first',
    }))
    fireEvent.change(input, { target: { value: 'Cancelled' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled()
    fireEvent.click(recent.getByText('First thread'), { detail: 1 })
    expect(sendClientCommandMock).toHaveBeenCalledTimes(2)
    fireEvent.click(recent.getByText('Second thread'), { detail: 2 })
    expect(useAppStore.getState().pendingConversationSwitchId).toBe('second')
    expect(useAppStore.getState().draft).toBe('Unsent input')
  })

  const prepareOtherWorktree = () => {
    const worktreePath = 'C:\\Represented\\.minicode\\worktrees\\conv-other'
    const messages = [{ id: 'current-user', role: 'user' as const, content: 'Current saved input', timestamp: 1, artifacts: [] }]
    const hiddenDraft: ConversationWorkbenchState = {
      draft: 'Other original draft', attachments: [], selectedMentions: [], selectedSkills: [], quotedMessage: null,
      diffReview: null, previewArtifact: null, livePreviewUrl: null,
      previewServers: [], previewLaunchConfigs: [], previewLaunchProcesses: [], previewVerification: null,
      activeTerminalSessionId: null, rightStackTab: 'tasks', rightPanelOpen: false, rightStackTabLocked: false,
      allowedRemoteImageDomains: [],
    }
    useAppStore.setState({
      messages, draft: 'Current unsent 中文',
      conversationMessages: { 'conv-represented': messages },
      conversationWorkbenchStates: { 'conv-other': hiddenDraft },
      conversations: [...useAppStore.getState().conversations, {
        id: 'conv-other', title: 'Other isolated task', updatedAt: '2026-10-11',
        workspaceRoot: worktreePath, worktreePath, gitIsolated: true, parentConversationId: 'conv-represented',
      }],
      recentWorkspaces: [...useAppStore.getState().recentWorkspaces, {
        path: worktreePath, name: 'Represented', projectType: 'node', lastOpened: 1_791_700_000,
      }],
    })
    const original = useAppStore.getState()
    return () => {
      const current = useAppStore.getState()
      expect(current.conversationId).toBe(original.conversationId)
      expect(current.pendingConversationSwitchId).toBeNull()
      expect(current.workingDirectory).toBe(original.workingDirectory)
      expect(current.draft).toBe(original.draft)
      expect(current.messages).toBe(original.messages)
      expect(current.conversationMessages).toBe(original.conversationMessages)
      expect(current.conversationWorkbenchStates).toBe(original.conversationWorkbenchStates)
      expect(sendClientCommandMock).not.toHaveBeenCalled()
    }
  }

  const clickOtherMenuAction = async (name: string) => {
    const row = screen.getByText('Other isolated task').closest('[data-session-row="true"]')!
    fireEvent.contextMenu(row)
    if (name.startsWith('复制') && name !== '复制') fireEvent.click(screen.getByRole('menuitem', { name: '复制', exact: true }))
    fireEvent.click(await screen.findByRole('menuitem', { name }))
  }

  it('exposes Source copy actions and omits unsupported clone, merge, export-tree and cleanup controls', async () => {
    const readerUnchanged = prepareOtherWorktree()
    render(<ConversationsTab conversationId="conv-represented" showRecent={false} onSetConfirmDialog={vi.fn()} />)
    const row = screen.getByText('Other isolated task').closest('[data-session-row="true"]')!
    fireEvent.contextMenu(row)
    expect(screen.queryByRole('menuitem', { name: '克隆会话' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: '合并到父会话' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: '导出会话树' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: '清理工作区' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: '复制', exact: true }))
    expect(screen.getAllByRole('menuitem').filter(item => item.closest('[role="menu"]')?.getAttribute('aria-label') === '复制').map(item => item.querySelector('.mc-menu-content')!.textContent))
      .toEqual(['复制深度链接', '复制为 Markdown', '复制工作目录'])
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled()
    readerUnchanged()
  })

  it('copies the clicked background thread as real Markdown and a deep link without switching the reader', async () => {
    prepareOtherWorktree()
    useAppStore.setState({ conversationMessages: { ...useAppStore.getState().conversationMessages, 'conv-other': [
      { id: 'other-user', role: 'user', content: 'Original background request', timestamp: 1, artifacts: [] },
      { id: 'other-final', role: 'assistant', content: 'Original background result', timestamp: 2, artifacts: [] },
    ] } })
    const original = useAppStore.getState()
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    try {
      render(<ConversationsTab conversationId="conv-represented" showRecent={false} onSetConfirmDialog={vi.fn()} />)
      await clickOtherMenuAction('复制为 Markdown')
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
      expect(writeText.mock.calls[0][0]).toContain('Original background result')
      expect(writeText.mock.calls[0][0]).toContain('Original background request')
      expect(writeText.mock.calls[0][0]).not.toContain('Current saved input')
      await clickOtherMenuAction('复制深度链接')
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2))
      expect(writeText.mock.calls[1][0]).toBe('minicode://conversation?conversation_id=conv-other')
      expect(sendClientCommandAwaitResult).not.toHaveBeenCalled()
      const current = useAppStore.getState()
      expect(current.conversationId).toBe(original.conversationId)
      expect(current.messages).toBe(original.messages)
      expect(current.conversationMessages).toBe(original.conversationMessages)
      expect(current.draft).toBe(original.draft)
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  })

  it.each(['active', 'restoring', 'switched', 'pending'])('routes a sidebar archive to Home only when its row is still active (%s)', async state => {
    const { showConfirm } = await vi.importActual<typeof import('../overlays/DialogService')>('../overlays/DialogService')
    showConfirmMock.mockImplementation(showConfirm)
    prepareOtherWorktree()
    useAppStore.setState({ conversationStreaming: { 'conv-represented': true }, draft: 'Keep A draft' })
    render(<ConversationsTab conversationId="conv-represented" showRecent={false} onSetConfirmDialog={vi.fn()} />)
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Existing workspace task' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '归档' }))
    const dialog = await screen.findByRole('dialog', { name: '停止并归档此聊天？' })
    if (state === 'switched') act(() => useAppStore.setState({ conversationId: 'conv-other', draft: 'Keep B draft' }))
    if (state === 'restoring') act(() => useAppStore.setState({ pendingConversationSwitchId: 'conv-represented' }))
    if (state === 'pending') act(() => useAppStore.setState({ pendingConversationSwitchId: 'conv-other' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '停止并归档' }))
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledExactlyOnceWith({
      type: 'conversation.archive', conversation_id: 'conv-represented', archived: true,
      ...(state === 'active' || state === 'restoring' ? { archive_navigation: 'home' } : {}),
    }, 'conversation.archive'))
    expect(useAppStore.getState().draft).toBe(state === 'switched' ? 'Keep B draft' : 'Keep A draft')
  })

  it('confirms stopping a running background thread before archive and preserves the main reader on cancel', async () => {
    const readerUnchanged = prepareOtherWorktree()
    useAppStore.setState({ conversationStreaming: { 'conv-other': true } })
    showConfirmMock.mockResolvedValueOnce(false)
    render(<ConversationsTab conversationId="conv-represented" showRecent={false} onSetConfirmDialog={vi.fn()} />)
    await clickOtherMenuAction('归档')
    await waitFor(() => expect(showConfirmMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: '停止并归档此聊天？', confirmLabel: '停止并归档', danger: true,
    })))
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled()
    expect(useAppStore.getState().conversationStreaming['conv-other']).toBe(true)
    readerUnchanged()
  })

  it('uses live global heartbeats for a background row, preserves the reader and closes before sending', async () => {
    const readerUnchanged = prepareOtherWorktree()
    const { showConfirm } = await vi.importActual<typeof import('../overlays/DialogService')>('../overlays/DialogService')
    const { publishSchedulerChange } = await import('../lib/automations-navigation')
    const { watchArchiveSchedules } = await import('../lib/archive-confirmation')
    showConfirmMock.mockImplementation(showConfirm)
    const reader = { id: 'reader', kind: 'heartbeat', conversation_id: 'conv-represented', name: 'Reader' }
    const task = { id: 'one', kind: 'heartbeat', conversation_id: 'conv-other', name: '<script>literal</script>', enabled: false }
    const other = { ...task, id: 'two', enabled: true, name: 'Keep separate' }
    const cron = { ...task, id: 'other-kind', kind: 'cron' }
    let tasks = [reader, cron, task]
    let openOnDispatch = true
    const send = vi.mocked(sendClientCommandAwaitResult)
    send.mockImplementation(async command => {
      if (command.type === 'conversation.archive') openOnDispatch = !!screen.queryByRole('dialog')
      return { type: 'command.result', command: command.type, level: 'success', message: '', data: { tasks } }
    })
    useAppStore.setState({ isConnected: true, scheduledTasks: [reader] as never })
    const stop = watchArchiveSchedules()
    try {
      render(<ConversationsTab conversationId="conv-represented" showRecent={false} onSetConfirmDialog={vi.fn()} />)
      await clickOtherMenuAction('归档')
      const dialog = await screen.findByRole('dialog', { name: '要归档聊天并移除已安排的任务吗？' })
      expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'scheduler.list', scheduler_scope: 'global' }, 'scheduler.list', { silent: true })
      const submit = within(dialog).getByRole('button', { name: '归档并移除' })
      expect(document.activeElement).toBe(submit)
      expect(dialog.querySelector('strong')?.textContent).toBe(task.name)
      expect(dialog.querySelector('script')).toBeNull()
      expect(dialog.textContent).toContain('此聊天有一项定时任务：' + task.name + '。归档此聊天也会移除该任务，并停止其后续运行。')
      tasks = [reader, cron, task, other]
      await act(async () => publishSchedulerChange())
      expect(dialog.getAttribute('aria-label')).toBe('要归档聊天并移除2 项任务吗？')
      expect(dialog.textContent).toContain('归档此聊天将移除 2 项已安排的任务，并停止其后续运行')
      expect(dialog.querySelector('strong')).toBeNull()
      act(() => useAppStore.setState({ conversationStreaming: { 'conv-other': true } }))
      expect(submit.textContent).toBe('停止并归档')
      expect(dialog.textContent).toContain('归档将停止正在进行的工作，并移除2 项已安排的任务')
      tasks = [reader, cron, task]
      await act(async () => publishSchedulerChange())
      expect(dialog.textContent).toContain('归档会停止正在进行的工作，并移除定时任务 ' + task.name)
      expect(dialog.querySelector('strong')?.textContent).toBe(task.name)
      act(() => useAppStore.setState({ isConnected: false }))
      expect(dialog.textContent).toContain('归档还会移除与此聊天关联的所有已安排的任务')
      await act(async () => useAppStore.setState({ isConnected: true, conversationStreaming: {} }))
      expect(submit.textContent).toBe('归档并移除')
      fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
      expect(send.mock.calls.every(([command]) => command.type === 'scheduler.list')).toBe(true)
      expect(useAppStore.getState().scheduledTasks).toEqual([reader])
      readerUnchanged()
      tasks = [{ ...task, name: '   ' }]
      await act(async () => publishSchedulerChange())
      await clickOtherMenuAction('归档')
      const unnamed = await screen.findByRole('dialog')
      expect(unnamed.textContent).toContain('此聊天中有一项已安排的任务。归档此聊天还会移除该任务，并停止其后续运行。')
      expect(unnamed.querySelector('strong')).toBeNull()
      fireEvent.click(within(unnamed).getByRole('button', { name: '归档并移除' }))
      await waitFor(() => expect(send).toHaveBeenLastCalledWith({ type: 'conversation.archive', conversation_id: 'conv-other', archived: true }, 'conversation.archive'))
      expect(openOnDispatch).toBe(false)
      expect(send.mock.calls.filter(([command]) => command.type === 'conversation.archive')).toHaveLength(1)
      readerUnchanged()
    } finally { stop() }
  })

  it('keeps unchanged or empty inline edits local and reports a rejected edit for the right chat', async () => {
    vi.mocked(sendClientCommandAwaitResult).mockResolvedValueOnce({
      type: 'command.result', command: 'conversation.rename', level: 'error', message: 'Name rejected', data: {},
    })
    render(<ConversationsTab conversationId="conv-represented" showRecent={false} onSetConfirmDialog={vi.fn()} />)
    for (const value of ['   ', ' Existing workspace task ', ' Changed ']) {
      fireEvent.contextMenu(screen.getByRole('button', { name: 'Existing workspace task' }))
      fireEvent.click(screen.getByRole('menuitem', { name: '重命名', exact: true }))
      const input = await screen.findByRole<HTMLInputElement>('textbox', { name: '聊天标题' })
      expect(input.value).toBe('Existing workspace task')
      expect(input.selectionStart).toBe(0)
      expect(input.selectionEnd).toBe(input.value.length)
      fireEvent.contextMenu(input)
      expect(screen.queryByRole('menu')).toBeNull()
      fireEvent.change(input, { target: { value } })
      fireEvent.blur(input)
      if (value !== ' Changed ') expect(sendClientCommandAwaitResult).not.toHaveBeenCalled()
    }
    expect(showPromptMock).not.toHaveBeenCalled()
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledExactlyOnceWith({
      type: 'conversation.rename', conversation_id: 'conv-represented', title: 'Changed',
    }, 'conversation.rename'))
    expect(pushToast).toHaveBeenCalledWith('Name rejected', 'error', 6000)
    expect(useAppStore.getState().conversations[0].title).toBe('Existing workspace task')
  })

  it('reports a native clipboard rejection for the clicked worktree path', async () => {
    const readerUnchanged = prepareOtherWorktree()
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    const writeText = vi.fn().mockRejectedValue(new Error('Clipboard permission denied'))
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    try {
      render(<ConversationsTab conversationId="conv-represented" showRecent={false} onSetConfirmDialog={vi.fn()} />)
      await clickOtherMenuAction('复制工作目录')
      await waitFor(() => expect(pushToast).toHaveBeenCalledExactlyOnceWith('复制工作区路径失败：Clipboard permission denied', 'error', 3000))
      expect(writeText).toHaveBeenCalledExactlyOnceWith('C:\\Represented\\.minicode\\worktrees\\conv-other')
      expect(sendClientCommandAwaitResult).not.toHaveBeenCalled()
      readerUnchanged()
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  })

  it('highlights the requested conversation before the backend confirms the switch', () => {
    useAppStore.setState({ conversations: [
      ...useAppStore.getState().conversations,
      { id: 'conv-next', title: 'Next task', updatedAt: '2026-08-15T00:00:01.000Z', workspaceRoot: 'C:\\Represented' },
    ] })
    render(<ConversationsTab conversationId="conv-represented" onSetConfirmDialog={vi.fn()} />)
    const project = screen.getByRole('region', { name: '工作区 Represented' })
    const previous = within(project).getByText('Existing workspace task').closest('button')
    const next = within(project).getByText('Next task').closest('button')
    expect(previous?.getAttribute('aria-current')).toBe('page')

    act(() => useAppStore.setState({ pendingConversationSwitchId: 'conv-next' }))
    expect(previous?.hasAttribute('aria-current')).toBe(false)
    expect(next?.getAttribute('aria-current')).toBe('page')
    act(() => useAppStore.setState({ conversationHydration: { 'conv-next': { isHydrating: true } } }))
    expect(next?.closest('[data-session-row]')?.querySelector('.session-status-spinner')).toBeNull()
    expect(screen.queryByLabelText('正在恢复会话上下文')).toBeNull()
  })

  it('drives busy indicators from live ownership and settles old metadata after a runtime snapshot', () => {
    useAppStore.setState({
      conversations: [
        { id: 'conv-represented', title: 'Completed EEG', updatedAt: '2026-10-08T00:00:00Z', sessionStatus: 'running' },
        { id: 'live', title: 'Live model question', updatedAt: '2026-10-08T00:00:01Z' },
        { id: 'old-wait', title: 'Old waiting metadata', updatedAt: '2026-10-08T00:00:02Z', sessionStatus: 'waiting' },
      ],
      conversationStreaming: { 'conv-represented': false, live: true, 'old-wait': false },
    })
    const { container } = render(<ConversationsTab conversationId="conv-represented" onSetConfirmDialog={vi.fn()} />)
    const row = (title: string) => screen.getAllByText(title)[0].closest('[data-session-row="true"]')!
    expect(row('Completed EEG').querySelector('[aria-label="正在处理"]')).toBeNull()
    expect(row('Old waiting metadata').querySelector('.mc-session-status-icon')).toBeNull()
    expect(row('Live model question').querySelector('.session-status-spinner')).toBeTruthy()

    act(() => {
      handleRuntimeEvent({ type: 'task.update', partial: true,
        session: { active_conversation_id: 'conv-represented', active_stream_conversation_ids: [] } }, 'conv-represented')
    })
    expect(container.querySelectorAll('.session-status-spinner')).toHaveLength(0)
    expect(useAppStore.getState().conversationStreaming.live).toBe(false)
    act(() => {
      handleRuntimeEvent({ type: 'session.state_changed', conversation_id: 'conv-represented', state: 'working' })
    })
    expect(row('Completed EEG').querySelector('.session-status-spinner')).toBeTruthy()
    act(() => {
      handleRuntimeEvent({ type: 'session.state_changed', conversation_id: 'conv-represented', state: 'idle' })
    })
    expect(row('Completed EEG').querySelector('.session-status-spinner')).toBeNull()
  })

  it('removes a project while keeping its chats projectless after the same folder is added again', async () => {
    showConfirmMock.mockImplementationOnce(submitConfirm)
    useAppStore.setState({ draft: 'Keep removed project draft' })
    const { unmount } = render(<ConversationsTab conversationId="conv-represented" onSetConfirmDialog={vi.fn()} />)
    const folder = screen.getByRole('button', { name: 'Represented', exact: true })
    const actions = screen.getByRole('button', { name: 'Represented 的项目操作' })
    actions.focus()
    fireEvent.click(actions)
    expect(folder.getAttribute('aria-expanded')).toBe('true')
    expect(actions.getAttribute('aria-expanded')).toBe('true')
    expect(actions.parentElement?.getAttribute('data-menu-open')).toBe('true')
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(actions.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(actions)
    fireEvent.click(actions)
    fireEvent.click(screen.getByRole('menuitem', { name: '移除项目' }))
    expect(actions.getAttribute('aria-expanded')).toBe('false')
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({
      type: 'workspace.recent.remove', path: 'C:\\Represented',
    }, 'workspace.recent.remove'))
    const workspaces = useAppStore.getState().recentWorkspaces
    act(() => {
      useAppStore.setState({ conversations: useAppStore.getState().conversations.map(chat => ({ ...chat, projectId: '' })) })
      useAppStore.getState().setRecentWorkspaces(workspaces.filter(item => item.path !== 'C:\\Represented'))
    })
    expect(screen.queryByRole('region', { name: '工作区 Represented' })).toBeNull()
    expect(useAppStore.getState().conversations[0].archived).toBeUndefined()
    expect(sendConversationDeleteCommand).not.toHaveBeenCalled()
    unmount()
    render(<ConversationsTab conversationId="conv-represented" onSetConfirmDialog={vi.fn()} />)
    expect(screen.queryByRole('region', { name: '工作区 Represented' })).toBeNull()
    expect(within(screen.getByRole('region', { name: '最近' })).getByText('Existing workspace task')).toBeTruthy()
    act(() => useAppStore.getState().setRecentWorkspaces(workspaces))
    expect(within(screen.getByRole('region', { name: '工作区 Represented' })).queryByText('Existing workspace task')).toBeNull()
    expect(within(screen.getByRole('region', { name: '最近' })).getByText('Existing workspace task')).toBeTruthy()
    expect(useAppStore.getState()).toMatchObject({ conversationId: 'conv-represented', workingDirectory: 'C:\\Represented', draft: 'Keep removed project draft' })
  })

  it('keeps the workspace visible if preserving history fails', async () => {
    showConfirmMock.mockImplementationOnce(submitConfirm)
    vi.mocked(sendClientCommandAwaitResult).mockResolvedValueOnce({
      type: 'command.result', command: 'workspace.recent.remove', level: 'error', message: '无法保存历史会话',
    })
    render(<ConversationsTab conversationId="conv-represented" onSetConfirmDialog={vi.fn()} />)
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Represented', exact: true }))
    fireEvent.click(screen.getByRole('menuitem', { name: '移除项目' }))
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith('未成功移除 Represented workspace: 无法保存历史会话', 'error'))
    expect(within(screen.getByRole('region', { name: '工作区 Represented' })).getByText('Existing workspace task')).toBeTruthy()
  })

  it('uses the shared project list without duplicating the session recovery inventory request', () => {
    const sidebar = render(<ConversationsTab conversationId="conv-represented" onSetConfirmDialog={vi.fn()} />)
    expect(screen.getByText('项目')).toBeTruthy()
    expect(within(screen.getByRole('region', { name: '工作区 Represented' })).getByText('Existing workspace task')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '选择会话' })).toBeNull()
    expect(screen.queryByRole('region', { name: '最近工作区' })).toBeNull()
    expect(screen.queryByRole('button', { name: '清空最近工作区' })).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.getByRole('region', { name: '最近' })).toBeTruthy()
    expect(screen.queryByRole('region', { name: '普通任务' })).toBeNull()
    act(() => useAppStore.setState({ isConnected: true }))
    expect(sendClientCommandMock).not.toHaveBeenCalledWith({ type: 'workspace.recent' })
    expect(useAppStore.getState().recentWorkspaces).toHaveLength(2)
    sidebar.unmount()
    render(<ConversationsTab conversationId="conv-represented" onSetConfirmDialog={vi.fn()} />)
    expect(within(screen.getByRole('region', { name: '工作区 Represented' })).getByText('Existing workspace task')).toBeTruthy()
    expect(sendClientCommandMock).not.toHaveBeenCalledWith({ type: 'workspace.recent' })
  })

  it('keeps saved folders when no conversations exist and can start a task in an empty folder', () => {
    useAppStore.setState({ conversations: [] })
    const original = { createConversation: useAppStore.getState().createConversation,
      startConversationDraft: useAppStore.getState().startConversationDraft }
    const create = vi.fn(async () => true)
    const start = vi.fn(() => 'local-folder-draft')
    useAppStore.setState({ createConversation: create, startConversationDraft: start })
    try {
      render(<ConversationsTab conversationId="" onSetConfirmDialog={vi.fn()} />)
      expect(screen.queryByText('开始你的第一个任务')).toBeNull()
      expect(screen.getByRole('region', { name: '工作区 Represented' })).toBeTruthy()
      const tools = within(screen.getByRole('region', { name: '工作区 Tools' }))
      expect(tools.getByRole('list', { name: '项目中的聊天' }).textContent).toBe('暂无聊天')
      expect(tools.queryByRole('button', { name: '暂无聊天' })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: '在 Tools 中开始新聊天' }))
      expect(start).toHaveBeenCalledExactlyOnceWith({ bindWorkspace: true, workspaceRoot: 'D:\\External\\Tools', appMode: 'cowork' })
      expect(create).not.toHaveBeenCalled()
    } finally { useAppStore.setState(original) }
  })

  it('labels a registered MiniCode worktree by its project while keeping its actual action path', () => {
    const worktreePath = 'C:/Desktop/MiniCode/.minicode/worktrees/conv_5c136af99610'
    useAppStore.setState({
      appMode: 'code', conversationId: 'isolated', draft: 'Keep active worktree draft',
      conversations: [{ id: 'isolated', title: 'Isolated MiniCode task', updatedAt: '2026-10-05', workspaceRoot: worktreePath, worktreePath }],
      recentWorkspaces: [{ path: worktreePath, name: 'conv_5c136af99610', projectType: 'python', lastOpened: 1_791_202_126 }],
    })
    const original = { createConversation: useAppStore.getState().createConversation,
      startConversationDraft: useAppStore.getState().startConversationDraft }
    const create = vi.fn(async () => true)
    const start = vi.fn(() => 'local-worktree-draft')
    useAppStore.setState({ createConversation: create, startConversationDraft: start })
    try {
      render(<ConversationsTab conversationId="isolated" onSetConfirmDialog={vi.fn()} />)
      const project = screen.getByRole('region', { name: '工作区 MiniCode' })
      expect(within(project).getByRole('button', { name: 'MiniCode', exact: true })).toBeTruthy()
      expect(within(project).getByText('Isolated MiniCode task')).toBeTruthy()
      expect(screen.queryByRole('region', { name: '工作区 Computer' })).toBeNull()
      fireEvent.click(within(project).getByText('Isolated MiniCode task').closest('button')!)
      expect(useAppStore.getState()).toMatchObject({ appMode: 'code', conversationId: 'isolated',
        draft: 'Keep active worktree draft', pendingConversationSwitchId: null })
      expect(sendClientCommandMock).not.toHaveBeenCalled()
      act(() => useAppStore.setState({ appMode: 'code' }))
      fireEvent.click(within(project).getByRole('button', { name: '在 MiniCode 中开始新聊天' }))
      expect(start).toHaveBeenCalledExactlyOnceWith({ bindWorkspace: true, workspaceRoot: worktreePath, appMode: 'cowork' })
      expect(create).not.toHaveBeenCalled()
    } finally { useAppStore.setState(original) }
  })

  it('keeps the same folder row after its last conversation is archived or removed', () => {
    const { unmount } = render(<ConversationsTab conversationId="conv-represented" onSetConfirmDialog={vi.fn()} />)
    const folder = screen.getByRole('region', { name: '工作区 Represented' })
    act(() => useAppStore.setState({ conversations: useAppStore.getState().conversations.map(item => ({ ...item, archived: true })) }))
    expect(screen.getByRole('region', { name: '工作区 Represented' })).toBe(folder)
    expect(screen.queryByText('Existing workspace task')).toBeNull()
    act(() => useAppStore.setState({ conversations: [] }))
    expect(screen.getByRole('region', { name: '工作区 Represented' })).toBe(folder)
    unmount()
    render(<ConversationsTab conversationId="" onSetConfirmDialog={vi.fn()} />)
    expect(screen.getByRole('region', { name: '工作区 Represented' })).toBeTruthy()
  })

  it('excludes archived tasks while keeping active tasks visible', () => {
    useAppStore.setState({ conversations: [
      ...useAppStore.getState().conversations,
      { id: 'archived', title: 'Archived task', updatedAt: '2026-08-15', archived: true },
    ] })
    render(<ConversationsTab conversationId="conv-represented" onSetConfirmDialog={vi.fn()} />)
    expect(screen.queryByText('Archived task')).toBeNull()
    expect(within(screen.getByRole('region', { name: '工作区 Represented' })).getByText('Existing workspace task')).toBeTruthy()
  })

  it.each([false, true])('opens the sidebar deletion confirmation for the clicked row (accept=%s)', async (accept) => {
    const { showConfirm } = await vi.importActual<typeof import('../overlays/DialogService')>('../overlays/DialogService')
    showConfirmMock.mockImplementationOnce(showConfirm)
    const target = {
      id: 'delete-target', title: 'Background chat to delete', updatedAt: '2026-08-16T00:00:00.000Z',
      workspaceRoot: 'C:\\Represented', gitIsolated: true,
    }
    useAppStore.setState({
      appMode: 'code', isConnected: true, draft: 'Preserve the active chat draft',
      conversations: [...useAppStore.getState().conversations, target],
    })
    render(<ConversationsTab conversationId="conv-represented" onSetConfirmDialog={vi.fn()} />)
    const row = within(screen.getByRole('region', { name: '工作区 Represented' }))
      .getByRole('button', { name: target.title, exact: true }).closest('[data-session-row="true"]') as HTMLElement
    const actions = within(row).getByRole('button', { name: target.title })
    actions.focus()
    fireEvent.keyDown(actions, { key: 'F10', shiftKey: true })
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: '删除', exact: true })))
    const dialog = await screen.findByRole('dialog', { name: '要删除聊天吗？' })
    expect(within(dialog).getByText('此操作将永久删除该聊天、其子智能体聊天及所有关联的侧边聊天。删除后无法恢复。')).toBeTruthy()
    const confirm = within(dialog).getByRole('button', { name: '删除', exact: true })
    expect(document.activeElement).toBe(confirm)
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled()
    const cancel = within(dialog).getByRole('button', { name: '取消', exact: true })
    if (accept) {
      let reply!: (result: Awaited<ReturnType<typeof sendClientCommandAwaitResult>>) => void
      vi.mocked(sendClientCommandAwaitResult).mockReturnValueOnce(new Promise(resolve => { reply = resolve }))
      await act(async () => fireEvent.click(confirm))
      const command = { type: 'conversation.delete', conversation_id: target.id, cleanup_worktree: true }
      expect(sendClientCommandAwaitResult).toHaveBeenCalledExactlyOnceWith(command, 'conversation.delete')
      expect(screen.getByRole('dialog')).toBe(dialog)
      expect(confirm.getAttribute('aria-busy')).toBe('true')
      expect(cancel.hasAttribute('disabled')).toBe(true)
      fireEvent.click(confirm)
      fireEvent.click(cancel)
      fireEvent.keyDown(dialog, { key: 'Escape' })
      expect(screen.getByRole('dialog')).toBe(dialog)
      expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(1)

      await act(async () => reply({ type: 'command.result', command: 'conversation.delete', level: 'error',
        message: 'A resource is still closing.' }))
      expect(pushToast).toHaveBeenCalledWith('A resource is still closing.', 'error', 6000)
      expect(screen.getByRole('dialog')).toBe(dialog)
      expect(confirm.hasAttribute('disabled')).toBe(false)
      await act(async () => fireEvent.click(confirm))
      expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(2)
      expect(sendClientCommandAwaitResult).toHaveBeenLastCalledWith(command, 'conversation.delete')
      expect(pushToast).toHaveBeenCalledWith('聊天已删除', 'success')
    } else {
      await act(async () => fireEvent.click(cancel))
      expect(sendClientCommandAwaitResult).not.toHaveBeenCalled()
      expect(document.activeElement).toBe(actions)
    }
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(useAppStore.getState()).toMatchObject({ conversationId: 'conv-represented', draft: 'Preserve the active chat draft' })
  })

  it('keeps the other chat unchanged while renaming from a project row', async () => {
    useAppStore.setState({ conversations: [...useAppStore.getState().conversations, {
      id: 'projectless', title: 'Independent projectless chat', updatedAt: '2026-10-14',
    }] })
    render(<ConversationsTab conversationId="conv-represented" showRecent onSetConfirmDialog={vi.fn()} />)
    const project = screen.getByRole('region', { name: '工作区 Represented' })
    const recent = screen.getByRole('region', { name: '最近' })
    const projectAction = within(project).getByRole('button', { name: 'Existing workspace task' })
    const recentRow = within(recent).getByText('Independent projectless chat').closest<HTMLElement>('[data-session-row]')!
    const recentAction = within(recentRow).getByRole('button', { name: 'Independent projectless chat' })

    fireEvent.contextMenu(recentAction)
    expect(screen.getByRole('menu', { name: '会话操作' }).id).toBe('conversation-actions-recent:projectless')
    fireEvent.contextMenu(projectAction)
    const menu = screen.getByRole('menu', { name: '会话操作' })
    expect(screen.getAllByRole('menu', { name: '会话操作' })).toHaveLength(1)
    expect(projectAction.getAttribute('aria-expanded')).toBe('true')
    expect(recentAction.getAttribute('aria-expanded')).toBe('false')

    fireEvent.keyDown(menu, { key: 'Escape' })
    fireEvent.doubleClick(within(project).getByText('Existing workspace task'))
    const input = within(project).getByRole('textbox', { name: '聊天标题' })
    expect(within(recent).queryByRole('textbox')).toBeNull()
    expect(within(recent).getByText('Independent projectless chat')).toBeTruthy()
    fireEvent.change(input, { target: { value: 'Renamed canonical task' } })
    for (const key of ['Enter', 'Escape']) {
      fireEvent.keyDown(input, { key, isComposing: true })
      fireEvent.keyDown(input, { key, keyCode: 229 })
    }
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled()
    expect(within(project).getByRole('textbox', { name: '聊天标题' })).toBe(input)
    expect(input).toHaveProperty('value', 'Renamed canonical task')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledExactlyOnceWith({
      type: 'conversation.rename', conversation_id: 'conv-represented', title: 'Renamed canonical task',
    }, 'conversation.rename'))
    expect(useAppStore.getState().conversationId).toBe('conv-represented')
    expect(document.activeElement).toBe(within(project).getByRole('button', { name: 'Existing workspace task', exact: true }))
  })

  it('returns keyboard focus to the same project row when rename is cancelled', async () => {
    render(<ConversationsTab conversationId="conv-represented" showRecent onSetConfirmDialog={vi.fn()} />)
    const project = screen.getByRole('region', { name: '工作区 Represented' })
    fireEvent.doubleClick(within(project).getByText('Existing workspace task'))
    const input = within(project).getByRole('textbox', { name: '聊天标题' })
    fireEvent.change(input, { target: { value: '尚未提交的中文标题' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    await waitFor(() => expect(document.activeElement).toBe(within(project).getByRole('button', { name: 'Existing workspace task', exact: true })))
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled()
    expect(useAppStore.getState().conversationId).toBe('conv-represented')
  })

  it('shows the Codex empty activity state without inventing a new-task action', () => {
    useAppStore.setState({ appMode: 'cowork', conversationId: null, activeConversationDraftId: null,
      conversations: [], recentWorkspaces: [], workingDirectory: '/work/selected' })
    render(<ConversationsTab conversationId="" activityView onSetConfirmDialog={vi.fn()} />)
    expect(screen.getByText('暂无需要关注的聊天')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '新建任务', exact: true })).toBeNull()
  })

  it('keeps activity options with the first heading when priority or the whole list is empty', () => {
    localStorage.removeItem('minicode.sidebar.activityOptions')
    try {
      useAppStore.setState({ conversationId: null, conversationStreaming: {}, conversations: [
        { id: 'idle', title: 'Idle chat', updatedAt: new Date().toISOString() },
      ] })
      render(<ConversationsTab conversationId="" activityView onSetConfirmDialog={vi.fn()} />)
      const group = (name: string) => within(screen.getByRole('region', { name }))
      const trigger = group('优先事项').getByRole('button', { name: '活动视图选项' })
      expect(group('优先事项').getByText('暂无需要关注的聊天')).toBeTruthy()
      expect(group('今天').getByText('Idle chat')).toBeTruthy()
      expect(screen.queryByText('活动', { exact: true })).toBeNull()
      expect(screen.queryByRole('button', { name: '退出活动过滤' })).toBeNull()
      fireEvent.click(trigger)
      const menu = screen.getByRole('menu', { name: '活动视图选项' })
      fireEvent.click(within(menu).getByRole('menuitemcheckbox', { name: '优先事项部分' }))
      expect(group('今天').getByRole('button', { name: '活动视图选项' })).toBe(trigger)
      act(() => useAppStore.setState({ conversations: [] }))
      expect(screen.queryByText('暂无需要关注的聊天')).toBeNull()
      expect(group('今天').getByRole('button', { name: '活动视图选项' })).toBe(trigger)
      expect(screen.getByRole('menu', { name: '活动视图选项' })).toBe(menu)
      fireEvent.keyDown(menu, { key: 'Escape' })
      expect(document.activeElement).toBe(trigger)
    } finally { localStorage.removeItem('minicode.sidebar.activityOptions') }
  })

  it('starts a projectless draft in Recents even while a project chat owns the window', async () => {
    const onNavigate = vi.fn()
    useAppStore.setState({ workingDirectory: 'C:/Represented', activeConversationDraftId: null,
      conversationDrafts: {}, homeConversationDraftIds: {} })
    render(<ConversationsTab conversationId="conv-represented" onNavigate={onNavigate} onSetConfirmDialog={vi.fn()} />)
    const project = screen.getByRole('button', { name: '添加新项目' })
    expect(project.getAttribute('aria-haspopup')).toBe('dialog')
    expect(project.querySelector('[data-source-icon="plus-md-light-16"]')).toBeTruthy()
    const recent = within(screen.getByRole('region', { name: '最近' }))
    const button = recent.getByRole('button', { name: '在项目外开启新聊天' })
    const icon = button.querySelector('[data-source-icon="sidebar-new-chat"]')
    expect(icon?.getAttribute('viewBox')).toBe('0 0 20 20')
    expect(icon?.getAttribute('width')).toBe('16')
    expect(icon?.querySelectorAll('path')).toHaveLength(2)
    await act(async () => { fireEvent.click(button) })
    const state = useAppStore.getState()
    expect(state.conversationDrafts[state.activeConversationDraftId!]).toMatchObject({ bindWorkspace: false, workspaceRoot: '' })
    expect(onNavigate).toHaveBeenCalledTimes(1)
    expect(openWorkspaceFolderMock).not.toHaveBeenCalled()
  })

  it('opens actual named project creation on an empty sidebar and closes compact navigation without selecting a folder', async () => {
    useAppStore.setState({ conversations: [], recentWorkspaces: [] })
    const onNavigate = vi.fn()
    render(<ConversationsTab conversationId="" onNavigate={onNavigate} onSetConfirmDialog={vi.fn()} />)
    expect(screen.getByText('项目')).toBeTruthy()
    expect(screen.getByText('暂无项目')).toBeTruthy()
    expect(within(screen.getByRole('region', { name: '最近' })).getByText('暂无聊天')).toBeTruthy()
    expect(screen.queryByText('开始你的第一个任务')).toBeNull()
    expect(screen.queryByRole('button', { name: '新建任务', exact: true })).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '添加新项目' })) })
    expect(openWorkspaceFolderMock).not.toHaveBeenCalled()
    expect(useAppStore.getState().projectEditTarget).toBe('create')
    expect(onNavigate).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('region', { name: '工作区 OpenedProject' })).toBeNull()

    onNavigate.mockClear()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '添加新项目' })) })
    expect(onNavigate).toHaveBeenCalledTimes(1)
    expect(openWorkspaceFolderMock).not.toHaveBeenCalled()
  })

  it('shows a project list error with Retry instead of the empty placeholder', () => {
    useAppStore.setState({ conversations: [], recentWorkspaces: [], recentWorkspacesStatus: 'error', recentWorkspacesError: 'boom', isConnected: true })
    render(<ConversationsTab conversationId="" onSetConfirmDialog={vi.fn()} />)
    const status = screen.getByTestId('sidebar-projects-error')
    expect(status.getAttribute('role')).toBe('status')
    expect(status.getAttribute('aria-busy')).toBe('false')
    expect(status.textContent).toContain('未能加载项目')
    expect(screen.queryByText('暂无项目')).toBeNull()
    sendClientCommandMock.mockClear()
    fireEvent.click(screen.getByTestId('sidebar-projects-retry'))
    expect(useAppStore.getState().recentWorkspacesStatus).toBe('loading')
    expect(sendClientCommandMock).toHaveBeenCalledWith({ type: 'workspace.recent' }, { silent: true })
    expect(screen.getByTestId('sidebar-projects-loading').getAttribute('aria-busy')).toBe('true')
  })

  it('marks the project list busy while loading instead of showing No projects', () => {
    useAppStore.setState({ conversations: [], recentWorkspaces: [], recentWorkspacesStatus: 'loading', isConnected: true })
    render(<ConversationsTab conversationId="" onSetConfirmDialog={vi.fn()} />)
    const status = screen.getByTestId('sidebar-projects-loading')
    expect(status.getAttribute('role')).toBe('status')
    expect(status.getAttribute('aria-busy')).toBe('true')
    expect(screen.queryByText('暂无项目')).toBeNull()
    expect(screen.queryByTestId('sidebar-projects-error')).toBeNull()
  })

  it('shows five chats per project and retains the chosen expansion through modes and activity', () => {
    localStorage.setItem('minicode.sidebar.showProjectChatsInRecents', 'false')
    useAppStore.setState({ conversations: Array.from({ length: 7 }, (_, index) => ({
      id: `project-${index}`, title: `Project chat ${index}`, updatedAt: '2026-10-05', workspaceRoot: 'C:\\Represented',
    })) })
    const props = { conversationId: 'project-0', onSetConfirmDialog: vi.fn() }
    const { container, rerender } = render(<ConversationsTab {...props} />)
    const project = () => screen.getByRole('region', { name: '工作区 Represented' })
    const rows = () => project().querySelectorAll('[data-session-row="true"]')
    expect(rows()).toHaveLength(5)
    expect(container.querySelector('.mc-workspace-session-count')).toBeNull()
    expect(within(project()).queryByText('Project chat 6')).toBeNull()
    expect(within(project()).queryByText('暂无聊天')).toBeNull()
    fireEvent.click(within(project()).getByRole('button', { name: '展开显示' }))
    expect(rows()).toHaveLength(7)

    act(() => useAppStore.setState({ appMode: 'code' }))
    expect(rows()).toHaveLength(7)
    rerender(<ConversationsTab {...props} activityView />)
    expect(screen.queryByRole('region', { name: '工作区 Represented' })).toBeNull()
    rerender(<ConversationsTab {...props} />)
    expect(rows()).toHaveLength(7)
    fireEvent.click(within(project()).getByRole('button', { name: 'Represented', exact: true }))
    expect(rows()).toHaveLength(0)
    fireEvent.click(within(project()).getByRole('button', { name: 'Represented', exact: true }))
    expect(rows()).toHaveLength(7)
    fireEvent.click(within(project()).getByRole('button', { name: '收起' }))
    expect(rows()).toHaveLength(5)
    expect(within(screen.getByRole('region', { name: '最近' })).queryByText('Project chat 6')).toBeNull()
    expect(screen.queryByRole('region', { name: '普通任务' })).toBeNull()
  })

  it('opens activity options on primary press or ArrowDown and returns focus on Escape', () => {
    localStorage.removeItem('minicode.sidebar.activityOptions')
    render(<ConversationsTab conversationId="" activityView onSetConfirmDialog={vi.fn()} />)
    const trigger = screen.getByRole('button', { name: '活动视图选项' })
    fireEvent.pointerDown(trigger, { button: 2 })
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: true })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(fireEvent.pointerDown(trigger, { button: 0 })).toBe(false)
    const menu = screen.getByRole('menu', { name: '活动视图选项' })
    expect(trigger.getAttribute('aria-controls')).toBe(menu.id)
    expect(document.activeElement).toBe(menu)
    fireEvent.click(trigger, { detail: 1 })
    expect(screen.getByRole('menu')).toBe(menu)
    // With reduced motion, a transition on top/left moves every item under
    // the first pointer and trips the menu's stale-click protection.
    expect(getComputedStyle(menu).transitionProperty).toBe('opacity, transform')
    const pinned = within(menu).getByRole('menuitemcheckbox', { name: '置顶' })
    fireEvent.mouseMove(pinned, { clientX: 338, clientY: 241 })
    expect(fireEvent.pointerDown(pinned, { button: 0, clientX: 338, clientY: 241 })).toBe(true)
    fireEvent.click(pinned, { detail: 1, clientX: 338, clientY: 241 })
    expect(pinned.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(within(menu).getByRole('menuitem', { name: '恢复默认设置' }))
    expect(pinned.getAttribute('aria-checked')).toBe('false')
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(document.activeElement).toBe(trigger)
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const priority = screen.getByRole('menuitemcheckbox', { name: '优先事项部分' })
    expect(document.activeElement).toBe(priority)
    fireEvent.keyDown(priority, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByRole('menuitemcheckbox', { name: '置顶' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(document.activeElement).toBe(trigger)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('applies the Codex activity view display options', async () => {
    localStorage.removeItem('minicode.sidebar.activityOptions')
    const today = new Date().toISOString()
    useAppStore.setState({ conversationId: null, conversationStreaming: { running: true }, conversations: [
      { id: 'running', title: 'Running chat', updatedAt: today },
      { id: 'pinned', title: 'Pinned chat', updatedAt: today, pinned: true },
      { id: 'scheduled', title: 'Scheduled chat', updatedAt: today, threadSource: 'automation' },
    ] })
    render(<ConversationsTab conversationId="" activityView onSetConfirmDialog={vi.fn()} />)
    const trigger = screen.getByRole('button', { name: '活动视图选项' })
    fireEvent.click(trigger)
    const menu = screen.getByRole('menu', { name: '活动视图选项' })
    expect(within(menu).queryByRole('menuitem', { name: '恢复默认设置' })).toBeNull()
    const choose = (label: string) => {
      const option = within(menu).getByRole('menuitemcheckbox', { name: label })
      const checked = option.getAttribute('aria-checked')
      fireEvent.click(option)
      expect(trigger.getAttribute('aria-expanded')).toBe('true')
      expect(screen.getByRole('menu', { name: '活动视图选项' })).toBe(menu)
      expect(option.getAttribute('aria-checked')).toBe(checked === 'true' ? 'false' : 'true')
    }
    expect(within(screen.getByRole('region', { name: '优先事项' })).getByText('Running chat')).toBeTruthy()
    expect(within(screen.getByRole('region', { name: '今天' })).getByText('Pinned chat')).toBeTruthy()
    expect(screen.queryByText('Scheduled chat')).toBeNull()
    choose('置顶')
    expect(within(screen.getByRole('region', { name: '置顶' })).getByText('Pinned chat')).toBeTruthy()
    choose('定时任务')
    expect(within(screen.getByRole('region', { name: '今天' })).getByText('Scheduled chat')).toBeTruthy()
    choose('优先事项部分')
    expect(screen.queryByRole('region', { name: '优先事项' })).toBeNull()
    expect(within(screen.getByRole('region', { name: '今天' })).getByText('Running chat')).toBeTruthy()
    fireEvent.click(within(menu).getByRole('menuitem', { name: '恢复默认设置' }))
    expect(screen.getByRole('menu', { name: '活动视图选项' })).toBe(menu)
    expect(within(menu).queryByRole('menuitem', { name: '恢复默认设置' })).toBeNull()
    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trigger)
    expect(within(screen.getByRole('region', { name: '优先事项' })).getByText('Running chat')).toBeTruthy()
    expect(JSON.parse(localStorage.getItem('minicode.sidebar.activityOptions')!)).toEqual({ priority: true, pinned: false, scheduled: false })
    localStorage.removeItem('minicode.sidebar.activityOptions')
  })

  it.each(['定时任务', '恢复默认设置'])('refreshes held activity only when %s is selected', (action) => {
    localStorage.removeItem('minicode.sidebar.activityOptions')
    const chat = { id: 'unread', title: 'Unread chat', updatedAt: new Date().toISOString() }
    useAppStore.setState({ conversationId: null, conversationStreaming: {}, conversations: [{ ...chat, hasUnreadTurn: true }] })
    render(<ConversationsTab conversationId="" activityView onSetConfirmDialog={vi.fn()} />)
    act(() => useAppStore.setState({ conversations: [{ ...chat, hasUnreadTurn: false }] }))
    fireEvent.click(screen.getByRole('button', { name: '活动视图选项' }))
    const menu = screen.getByRole('menu', { name: '活动视图选项' })
    fireEvent.click(within(menu).getByRole('menuitemcheckbox', { name: '置顶' }))
    expect(within(screen.getByRole('region', { name: '优先事项' })).getByText(chat.title)).toBeTruthy()
    expect(screen.getByRole('button', { name: '清除已读聊天' })).toBeTruthy()
    fireEvent.click(within(menu).getByRole(action === '定时任务' ? 'menuitemcheckbox' : 'menuitem', { name: action }))
    expect(screen.queryByRole('button', { name: '清除已读聊天' })).toBeNull()
    expect(within(screen.getByRole('region', { name: '今天' })).getByText(chat.title)).toBeTruthy()
    expect(within(menu).getByRole('menuitem', { name: '归档聊天' }).getAttribute('aria-disabled')).toBe('true')
    localStorage.removeItem('minicode.sidebar.activityOptions')
  })

  it('keeps read priority chats until the Codex clear read chats action', () => {
    localStorage.removeItem('minicode.sidebar.activityOptions')
    const today = new Date().toISOString()
    useAppStore.setState({ conversationId: null, conversationStreaming: {}, conversations: [
      { id: 'unread', title: 'Unread chat', updatedAt: today, hasUnreadTurn: true },
    ] })
    render(<ConversationsTab conversationId="" activityView onSetConfirmDialog={vi.fn()} />)
    expect(within(screen.getByRole('region', { name: '优先事项' })).getByText('Unread chat')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '清除已读聊天' })).toBeNull()
    act(() => useAppStore.setState({ conversations: [{ id: 'unread', title: 'Unread chat', updatedAt: today, hasUnreadTurn: false }] }))
    expect(within(screen.getByRole('region', { name: '优先事项' })).getByText('Unread chat')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '清除已读聊天' }))
    const cleared = within(screen.getByRole('region', { name: '优先事项' }))
    expect(cleared.queryByText('Unread chat')).toBeNull()
    expect(cleared.getByText('暂无需要关注的聊天')).toBeTruthy()
    expect(cleared.queryByRole('button', { name: '清除已读聊天' })).toBeNull()
    expect(within(screen.getByRole('region', { name: '今天' })).getByText('Unread chat')).toBeTruthy()
  })

  it('marks activity chats read and archives priority chats after the Codex confirmation', async () => {
    localStorage.removeItem('minicode.sidebar.activityOptions')
    const outbox = await import('../protocol/ws-outbox')
    const awaitResult = vi.mocked(outbox.sendClientCommandAwaitResult)
    awaitResult.mockClear()
    const today = new Date().toISOString()
    useAppStore.setState({ conversationId: null, conversationStreaming: {}, conversations: [
      { id: 'unread', title: 'Unread chat', updatedAt: today, hasUnreadTurn: true, readState: { revision: 'r1' } as never },
      { id: 'read', title: 'Read chat', updatedAt: today },
    ] })
    render(<ConversationsTab conversationId="" activityView onSetConfirmDialog={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '活动视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '全部标为已读' }))
    await waitFor(() => expect(awaitResult).toHaveBeenCalledWith(expect.objectContaining({
      type: 'conversation.read_state.set', conversation_id: 'unread', has_unread_turn: false, expected_revision: 'r1',
    }), 'conversation.read_state.set'))
    showConfirmMock.mockImplementationOnce(submitConfirm)
    fireEvent.click(screen.getByRole('button', { name: '活动视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档聊天' }))
    await waitFor(() => expect(awaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: 'conversation.archive', conversation_id: 'unread' }), 'conversation.archive'))
    expect(showConfirmMock).toHaveBeenLastCalledWith(expect.objectContaining({ title: '要归档 1 个优先聊天吗？', message: '最近的聊天不会被归档', confirmLabel: '归档' }))
    expect(awaitResult).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'conversation.archive', conversation_id: 'read' }), 'conversation.archive')
  })

  it('settles each group of eight priority archives and undoes the successful chats in completion order', async () => {
    localStorage.removeItem('minicode.sidebar.activityOptions')
    const history = await import('../composer/queued-message-undo')
    history.resetQueuedMessageHistoryForTests()
    const conversations = Array.from({ length: 12 }, (_, i) => ({
      id: 'priority-' + i, title: 'Thread ' + i, updatedAt: new Date(Date.now() - i * 1000).toISOString(), hasUnreadTurn: i < 11,
    }))
    useAppStore.setState({ conversationId: 'priority-9', conversations })
    const archive = vi.mocked(sendClientCommandAwaitResult)
    const release = new Map<string, () => void>()
    const commands: Array<{ id: string, navigation?: string }> = []
    const undos: string[] = []
    archive.mockImplementation(async command => {
      if (command.type === 'conversation.archive') {
        const id = command.conversation_id
        commands.push({ id, navigation: command.archive_navigation })
        await new Promise<void>(resolve => release.set(id, resolve))
        if (id === 'priority-1') throw new Error('connection closed')
        if (id === 'priority-3') return { type: 'command.result', command: command.type, level: 'error', message: 'busy', data: {} }
        useAppStore.setState(s => ({ conversations: s.conversations.map(c => c.id === id ? { ...c, archived: true } : c) }))
      }
      if (command.type === 'conversation.unarchive') {
        const id = command.conversation_id
        undos.push(id)
        await new Promise<void>(resolve => release.set(id, resolve))
      }
      return { type: 'command.result', command: command.type, level: 'success', message: '', data: {} }
    })
    showConfirmMock.mockImplementationOnce(submitConfirm)
    render(<ConversationsTab conversationId="priority-9" activityView onSetConfirmDialog={vi.fn()} />)
    const visible = () => Array.from(screen.getByRole('region', { name: '优先事项' }).querySelectorAll<HTMLElement>('[data-session-thread-id]'), el => el.dataset.sessionThreadId)
    fireEvent.click(screen.getByRole('button', { name: '活动视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档聊天' }))
    await waitFor(() => expect(commands.length).toBeGreaterThan(0))
    expect(commands.map(c => c.id)).toEqual(conversations.slice(0, 8).map(c => c.id))
    expect(visible()).toEqual(['priority-8', 'priority-9', 'priority-10'])
    for (const index of [3, 1, 6]) await act(async () => release.get('priority-' + index)!())
    expect(commands).toHaveLength(8)
    expect(visible()).toEqual(['priority-1', 'priority-3', 'priority-8', 'priority-9', 'priority-10'])
    for (const index of [0, 2, 4, 5]) await act(async () => release.get('priority-' + index)!())
    expect(commands).toHaveLength(8)
    await act(async () => release.get('priority-7')!())
    expect(commands).toHaveLength(11)
    expect(commands.filter(c => c.navigation)).toEqual([{ id: 'priority-9', navigation: 'home' }])
    expect(visible()).toEqual(['priority-1', 'priority-3'])
    for (const index of [8, 9, 10]) await act(async () => release.get('priority-' + index)!())
    expect(visible()).toEqual(['priority-1', 'priority-3'])
    expect(screen.getByText('Thread 11')).toBeTruthy()
    expect(pushToast).toHaveBeenCalledWith('已归档 9 个优先聊天；2 个无法归档', 'error', 5000, expect.objectContaining({ label: '撤销' }))
    // Pe47.e4 records undo callbacks as each request succeeds. cBUX.Q
    // submits those same callbacks in bounded groups on undo and redo.
    const succeeded = [6, 0, 2, 4, 5, 7, 8, 9, 10].map(index => 'priority-' + index)
    for (const action of ['undo', 'redo'] as const) {
      release.clear()
      commands.length = 0
      const dispatched = () => action === 'undo' ? undos : commands.map(c => c.id)
      await act(async () => { expect(history.dispatchQueuedMessageHistory(action)).toBe(true) })
      await waitFor(() => expect(dispatched()).toEqual(succeeded.slice(0, 8)))
      for (const id of succeeded.slice(0, 7)) await act(async () => release.get(id)!())
      expect(dispatched()).toHaveLength(8)
      await act(async () => release.get(succeeded[7])!())
      expect(dispatched()).toEqual(succeeded)
      await act(async () => { release.get(succeeded[8])!(); await history.waitForQueuedMessageHistory() })
    }
    expect(new Set(undos)).toEqual(new Set(conversations.filter((_, i) => ![1, 3, 11].includes(i)).map(c => c.id)))
    expect(commands.every(command => !command.navigation)).toBe(true)
    expect(archive.mock.calls.filter(([command]) => command.type === 'conversation.unarchive')
      .every(([command]) => 'restore_pin' in command && command.restore_pin)).toBe(true)
    expect(pushToast).toHaveBeenLastCalledWith('聊天已恢复', 'success')
    history.resetQueuedMessageHistoryForTests()
  })

  it.each(['undo', 'redo'] as const)('stops priority archive %s after a failed group and drops the failed history entry', async action => {
    localStorage.removeItem('minicode.sidebar.activityOptions')
    const history = await import('../composer/queued-message-undo')
    history.resetQueuedMessageHistoryForTests()
    const conversations = Array.from({ length: 9 }, (_, i) => ({
      id: 'priority-' + i, title: 'Thread ' + i, updatedAt: new Date(Date.now() - i * 1000).toISOString(), hasUnreadTurn: true,
    }))
    useAppStore.setState({ conversationId: null, conversations })
    showConfirmMock.mockImplementationOnce(submitConfirm)
    render(<ConversationsTab conversationId="" activityView onSetConfirmDialog={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '活动视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档聊天' }))
    await waitFor(() => expect(history.queuedMessageHistorySnapshot().undo).toBe(true))
    const run = async (direction: 'undo' | 'redo') => act(async () => {
      expect(history.dispatchQueuedMessageHistory(direction)).toBe(true)
      await history.waitForQueuedMessageHistory()
    })
    if (action === 'redo') await run('undo')
    const archive = vi.mocked(sendClientCommandAwaitResult).mockClear()
    if (action === 'undo') archive.mockRejectedValueOnce(new Error('connection closed'))
    else archive.mockResolvedValueOnce({ type: 'command.result', command: 'conversation.archive', level: 'error', message: 'busy', data: {} })
    await run(action)
    expect(archive).toHaveBeenCalledTimes(8)
    expect(archive.mock.calls.map(([command]) => 'conversation_id' in command && command.conversation_id))
      .toEqual(conversations.slice(0, 8).map(c => c.id))
    expect(pushToast).toHaveBeenLastCalledWith(action === 'undo' ? '未成功恢复已归档的聊天' : '归档聊天未成功', 'error')
    expect(history.queuedMessageHistorySnapshot()).toEqual({ undo: false, redo: false })
    history.resetQueuedMessageHistoryForTests()
  })

  it('reads every owner project and warns about both paused and active priority heartbeats without changing the reader inventory', async () => {
    localStorage.removeItem('minicode.sidebar.activityOptions')
    const { showConfirm } = await vi.importActual<typeof import('../overlays/DialogService')>('../overlays/DialogService')
    const { publishSchedulerChange } = await import('../lib/automations-navigation')
    showConfirmMock.mockImplementation(showConfirm)
    const readerTask = { id: 'reader-task', kind: 'cron' as const, conversation_id: 'priority', enabled: true,
      name: 'Daily', prompt: 'Read only', schedule: '0 0 * * *', permission_mode: 'confirm' }
    useAppStore.setState({ conversationId: 'reader', workingDirectory: '/reader', isConnected: true, draft: 'Keep the reader draft', scheduledTasks: [readerTask],
      conversations: [
        { id: 'priority', title: 'Priority', updatedAt: new Date().toISOString(), hasUnreadTurn: true },
        { id: 'reader', title: 'Recent', updatedAt: new Date().toISOString() },
      ] })
    const heartbeat = { ...readerTask, id: 'schedule', kind: 'heartbeat', workspace_root: '/another-owner', enabled: false }
    const outbox = vi.mocked(sendClientCommandAwaitResult)
    const tasks = [readerTask, heartbeat]
    let allTasks = tasks
    outbox.mockImplementation(async command => ({ type: 'command.result', command: command.type, level: 'success', message: '', data: {
      tasks: command.type === 'scheduler.list' && 'scheduler_scope' in command && command.scheduler_scope === 'global' ? allTasks : tasks,
    } }))
    render(<ConversationsTab conversationId="reader" activityView onSetConfirmDialog={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '活动视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档聊天' }))
    const dialog = await screen.findByRole('dialog', { name: '要归档 1 个优先聊天吗？' })
    const scoped = within(dialog)
    const submit = await scoped.findByRole('button', { name: '归档并移除' })
    expect(outbox).toHaveBeenCalledWith({ type: 'scheduler.list', scheduler_scope: 'global' }, 'scheduler.list', { silent: true })
    expect(scoped.getByText('此操作会移除这些聊天中定时任务，这些任务之后将不再运行')).toBeTruthy()
    expect(scoped.getByText('最近的聊天不会被归档')).toBeTruthy()
    act(() => useAppStore.setState({ isConnected: false }))
    expect(scoped.getByText('归档这些聊天还会移除所有关联的定时任务')).toBeTruthy()
    act(() => useAppStore.setState({ isConnected: true }))
    await waitFor(() => expect(submit.textContent).toBe('归档并移除'))
    expect(document.activeElement).toBe(scoped.getByRole('button', { name: '取消' }))
    allTasks = [readerTask, { ...heartbeat, conversation_id: 'reader' }]
    act(() => publishSchedulerChange())
    await waitFor(() => expect(submit.textContent).toBe('归档'))
    expect(scoped.queryByText('此操作会移除这些聊天中定时任务，这些任务之后将不再运行')).toBeNull()
    allTasks = [{ ...heartbeat, enabled: true }]
    act(() => publishSchedulerChange())
    await waitFor(() => expect(submit.textContent).toBe('归档并移除'))
    act(() => useAppStore.setState({ conversationStreaming: { priority: true } }))
    expect(submit.textContent).toBe('停止并归档')
    expect(scoped.getByText('归档会停止正在进行的工作，并移除定时任务，使其今后不再运行。你可以稍后在设置中恢复这些聊天。')).toBeTruthy()
    expect(scoped.queryByText('最近的聊天不会被归档')).toBeNull()
    fireEvent.click(scoped.getByRole('button', { name: '取消' }))
    expect(useAppStore.getState().scheduledTasks).toEqual([readerTask])
    expect(useAppStore.getState().draft).toBe('Keep the reader draft')
    expect(outbox.mock.calls.filter(([command]) => command.type === 'conversation.archive')).toHaveLength(0)
    const reads = outbox.mock.calls.length
    act(() => publishSchedulerChange())
    expect(outbox.mock.calls.length).toBe(reads)
  })

  it('shows the possible schedule warning on pending, unreadable and stale scheduler responses', async () => {
    localStorage.removeItem('minicode.sidebar.activityOptions')
    const { showConfirm } = await vi.importActual<typeof import('../overlays/DialogService')>('../overlays/DialogService')
    const { publishSchedulerChange } = await import('../lib/automations-navigation')
    showConfirmMock.mockImplementation(showConfirm)
    useAppStore.setState({ isConnected: true, conversationId: null,
      conversations: [{ id: 'priority', title: 'Priority', updatedAt: new Date().toISOString(), hasUnreadTurn: true }] })
    let release!: () => void
    const outbox = vi.mocked(sendClientCommandAwaitResult)
    outbox.mockImplementationOnce(async command => {
      await new Promise<void>(resolve => { release = resolve })
      return { type: 'command.result', command: command.type, level: 'success', message: '', data: { tasks: [] } }
    }).mockRejectedValueOnce(new Error('offline'))
    render(<ConversationsTab conversationId="" activityView onSetConfirmDialog={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '活动视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档聊天' }))
    const warning = await screen.findByText('归档这些聊天还会移除所有关联的定时任务')
    await act(async () => publishSchedulerChange())
    await act(async () => release())
    expect(warning.isConnected).toBe(true)
    expect(screen.getByRole('dialog').textContent).toContain('最近的聊天不会被归档')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '归档' }))
    await waitFor(() => expect(outbox.mock.calls.filter(([command]) => command.type === 'conversation.archive')).toHaveLength(1))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('holds the priority dialog until completion, blocks duplicate submits and can reopen after a failure', async () => {
    localStorage.removeItem('minicode.sidebar.activityOptions')
    const { showConfirm } = await vi.importActual<typeof import('../overlays/DialogService')>('../overlays/DialogService')
    showConfirmMock.mockImplementation(showConfirm)
    useAppStore.setState({ conversationId: null, conversations: [
      { id: 'a', title: 'Priority', updatedAt: new Date().toISOString(), hasUnreadTurn: true },
    ] })
    const archive = vi.mocked(sendClientCommandAwaitResult)
    let release!: () => void
    archive.mockImplementationOnce(async command => {
      await new Promise<void>(resolve => { release = resolve })
      return { type: 'command.result', command: command.type, level: 'error', message: 'busy', data: {} }
    })
    render(<ConversationsTab conversationId="" activityView onSetConfirmDialog={vi.fn()} />)
    const open = async () => {
      fireEvent.click(screen.getByRole('button', { name: '活动视图选项' }))
      fireEvent.click(screen.getByRole('menuitem', { name: '归档聊天' }))
      return screen.findByRole('dialog', { name: '要归档 1 个优先聊天吗？' })
    }
    const dialog = await open()
    const cancel = within(dialog).getByRole('button', { name: '取消' })
    const submit = within(dialog).getByRole('button', { name: '归档' })
    expect(document.activeElement).toBe(cancel)
    expect(submit.getAttribute('data-variant')).toBe('danger')
    fireEvent.click(submit)
    await waitFor(() => expect(archive).toHaveBeenCalledTimes(1))
    expect(submit.textContent).toBe('正在归档…')
    expect(submit.hasAttribute('disabled')).toBe(true)
    expect(cancel.hasAttribute('disabled')).toBe(true)
    expect(dialog.querySelector('[data-loading-indicator]')).toBeNull()
    fireEvent.click(submit)
    fireEvent.click(cancel)
    fireEvent.keyDown(dialog, { key: 'Escape' })
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭对话框' }))
    fireEvent.click(dialog.parentElement!)
    expect(screen.getByRole('dialog')).toBe(dialog)
    await act(async () => release())
    expect(archive).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(pushToast).toHaveBeenCalledWith('已归档 0 个优先聊天；1 个无法归档', 'error', 5000, undefined)
    const retry = await open()
    expect(within(retry).getByRole('button', { name: '归档' }).hasAttribute('disabled')).toBe(false)
    fireEvent.click(within(retry).getByRole('button', { name: '关闭对话框' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(archive).toHaveBeenCalledTimes(1)
  })

  it('does not send a stale home navigation when another chat is opening during priority confirmation', async () => {
    localStorage.removeItem('minicode.sidebar.activityOptions')
    useAppStore.setState({ conversationId: 'a', conversations: [
      { id: 'a', title: 'Current priority', updatedAt: new Date().toISOString(), hasUnreadTurn: true },
      { id: 'b', title: 'Next chat', updatedAt: new Date().toISOString() },
    ] })
    showConfirmMock.mockImplementationOnce(async options => {
      useAppStore.setState({ pendingConversationSwitchId: 'b' })
      return submitConfirm(options)
    })
    render(<ConversationsTab conversationId="a" activityView onSetConfirmDialog={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '活动视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档聊天' }))
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(
      { type: 'conversation.archive', conversation_id: 'a', archived: true }, 'conversation.archive'))
  })

  it('groups real activity by priority and local calendar dates with only recorded summaries', () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] })
    const now = new Date(2026, 9, 5, 12)
    vi.setSystemTime(now)
    const localDate = (day: number) => new Date(2026, 9, day, 10).toISOString()
    useAppStore.setState({ conversationStreaming: { running: true, waiting: true }, runtimeSession: {
      pending_approvals: [{ request_id: 'waiting-request', type: 'control_request', subtype: 'elicitation', conversation_id: 'waiting' }],
    }, conversations: [
      { id: 'running', title: 'Running earlier', updatedAt: localDate(1), sessionStatus: 'running' },
      { id: 'waiting', title: 'Waiting earlier', updatedAt: localDate(2), sessionStatus: 'waiting' },
      { id: 'today', title: 'Today task', updatedAt: localDate(5), summary: 'Recorded summary only' },
      { id: 'unread', title: 'Unread task', updatedAt: localDate(5), hasUnreadTurn: true },
      { id: 'yesterday', title: 'Yesterday task', updatedAt: localDate(4) },
      { id: 'earlier', title: 'Earlier task', updatedAt: localDate(3) },
      { id: 'older', title: 'Older task', updatedAt: new Date(2026, 8, 20, 10).toISOString() },
      { id: 'archived', title: 'Archived task', updatedAt: localDate(5), archived: true },
    ] })
    const { container } = render(<ConversationsTab conversationId="conv-represented" activityView onSetConfirmDialog={vi.fn()} />)
    const priority = screen.getByRole('region', { name: '优先事项' })
    expect(within(priority).getByText('Running earlier')).toBeTruthy()
    expect(within(priority).getByText('Waiting earlier')).toBeTruthy()
    expect(within(priority).getByText('Unread task')).toBeTruthy()
    expect(within(priority).getByLabelText('等待回复')).toBeTruthy()
    expect(within(priority).getAllByLabelText('正在处理')).toHaveLength(1)
    expect([...priority.querySelectorAll('[data-session-thread-id]')].map(row => row.getAttribute('data-session-thread-id'))).toEqual(['waiting', 'unread', 'running'])
    expect(within(screen.getByRole('region', { name: '今天' })).getByText('Today task')).toBeTruthy()
    expect(within(screen.getByRole('region', { name: '昨天' })).getByText('Yesterday task')).toBeTruthy()
    expect(within(screen.getByRole('region', { name: new Intl.DateTimeFormat('zh-CN', { weekday: 'long' }).format(new Date(2026, 9, 3, 10)) })).getByText('Earlier task')).toBeTruthy()
    expect(screen.queryByRole('region', { name: '更早' })).toBeNull()
    expect(screen.queryByText('Older task')).toBeNull()
    expect(screen.queryByText('Archived task')).toBeNull()
    expect(container.querySelectorAll('.mc-sidebar-activity-summary')).toHaveLength(1)
    expect(screen.getByText('Recorded summary only')).toBeTruthy()
    fireEvent.click(screen.getByText('Today task').closest('button')!)
    expect(sendClientCommandMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'conversation.switch', conversation_id: 'today' }))
    expect(useAppStore.getState().conversationId).toBe('conv-represented')
  })

  it('keeps attention and pinned tasks outside the seven local days without losing older ordinary chats from Recents', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 9, 5, 12))
    const start = new Date(2026, 8, 29)
    const justBefore = new Date(start.getTime() - 1).toISOString()
    localStorage.setItem('minicode.sidebar.activityOptions', JSON.stringify({ pinned: true }))
    useAppStore.setState({ conversationStreaming: {}, conversations: [
      { id: 'older', title: 'Older task', updatedAt: justBefore },
      { id: 'edge', title: 'At boundary', updatedAt: start.toISOString() },
      { id: 'unread', title: 'Old unread', updatedAt: justBefore, hasUnreadTurn: true },
      { id: 'pinned', title: 'Old pinned', updatedAt: justBefore, pinned: true },
    ] })
    const props = { conversationId: '', onSetConfirmDialog: vi.fn() }
    try {
      const { rerender } = render(<ConversationsTab {...props} activityView />)
      expect(screen.queryByText('Older task')).toBeNull()
      expect(screen.getByText('At boundary')).toBeTruthy()
      expect(within(screen.getByRole('region', { name: '优先事项' })).getByText('Old unread')).toBeTruthy()
      expect(within(screen.getByRole('region', { name: '置顶' })).getByText('Old pinned')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: '活动视图选项' }))
      fireEvent.click(screen.getByRole('menuitemcheckbox', { name: '优先事项部分' }))
      expect(screen.getByText('Old unread')).toBeTruthy()
      expect(screen.queryByText('Older task')).toBeNull()
      rerender(<ConversationsTab {...props} />)
      expect(within(screen.getByRole('region', { name: '最近' })).getByText('Older task')).toBeTruthy()
    } finally { localStorage.removeItem('minicode.sidebar.activityOptions') }
  })

  it('does not badge the sidebar for hidden scheduled or attached chats and updates the badge when the filter changes', () => {
    localStorage.removeItem('minicode.sidebar.activityOptions')
    const attention = vi.fn()
    const updatedAt = new Date().toISOString()
    useAppStore.setState({ conversations: [
      { id: 'child', title: 'Hidden child', updatedAt, hasUnreadTurn: true, attachedToThreadId: 'parent' },
      { id: 'job', title: 'Scheduled job', updatedAt, hasUnreadTurn: true, threadSource: 'automation' },
    ] })
    try {
      render(<ConversationsTab conversationId="" activityView onSetConfirmDialog={vi.fn()} onAttentionChange={attention} />)
      expect(attention).toHaveBeenLastCalledWith(false)
      expect(screen.queryByText('Hidden child')).toBeNull()
      expect(screen.queryByText('Scheduled job')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: '活动视图选项' }))
      fireEvent.click(screen.getByRole('menuitemcheckbox', { name: '定时任务' }))
      expect(attention).toHaveBeenLastCalledWith(true)
      expect(screen.getByText('Scheduled job')).toBeTruthy()
      fireEvent.click(screen.getByRole('menuitemcheckbox', { name: '定时任务' }))
      expect(attention).toHaveBeenLastCalledWith(false)
    } finally { localStorage.removeItem('minicode.sidebar.activityOptions') }
  })

  it('pages activity ten rows at a time on intersection, independently of visible Recents and hidden jobs', () => {
    const observations = mockActivityIntersections()
    const props = { conversationId: '', onSetConfirmDialog: vi.fn() }
    useAppStore.setState({ recentWorkspaces: [], conversations: Array.from({ length: 28 }, (_, index) => ({
      id: 'activity-' + index, title: 'Activity ' + index, updatedAt: new Date().toISOString(),
      threadSource: index >= 25 ? 'automation' as const : 'user' as const,
    })) })
    try {
      const { container, rerender } = render(<ConversationsTab {...props} activityView />)
      const visibleRows = () => container.querySelectorAll('[data-session-row="true"]')
      expect(visibleRows()).toHaveLength(10)
      expect(screen.queryByRole('button', { name: '显示更多' })).toBeNull()
      act(() => observations.at(-1)!(false))
      expect(visibleRows()).toHaveLength(10)
      const first = observations.at(-1)!
      act(() => { first(true); first(true) })
      expect(visibleRows()).toHaveLength(20)
      act(() => observations.at(-1)!(true))
      expect(visibleRows()).toHaveLength(25)
      expect(screen.queryByRole('button', { name: '显示更多' })).toBeNull()
      expect(container.querySelector('.mc-sidebar-activity-next')).toBeNull()
      expect(screen.queryByText('Activity 27')).toBeNull()
      rerender(<ConversationsTab {...props} />)
      expect(visibleRows()).toHaveLength(20)
      fireEvent.click(screen.getByRole('button', { name: '显示更多' }))
      expect(visibleRows()).toHaveLength(28)
      rerender(<ConversationsTab {...props} activityView />)
      expect(visibleRows()).toHaveLength(10)
      act(() => first(true))
      expect(visibleRows()).toHaveLength(10)
    } finally { vi.unstubAllGlobals() }
  })

  it('retries a failed activity cursor once on demand and discards the result after leaving the view', async () => {
    const directory = await import('../protocol/conversation-directory')
    const socket = await import('../hooks/useWebSocket')
    const observations = mockActivityIntersections()
    const props = { conversationId: '', onSetConfirmDialog: vi.fn() }
    const previous = useAppStore.getState().conversationDirectory
    useAppStore.setState({ conversations: [], conversationDirectory: { nextCursor: 'next', projectCursors: {} } })
    let resolvePage!: (page: Awaited<ReturnType<typeof directory.fetchConversationDirectory>>) => void
    const getWebSocket = vi.spyOn(socket, 'getWebSocket').mockReturnValue({ sessionId: 'activity-test' } as never)
    const request = vi.spyOn(directory, 'fetchConversationDirectory')
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(() => new Promise(resolve => { resolvePage = resolve }))
    const publish = vi.spyOn(directory, 'publishDirectoryPage')
    try {
      const { rerender } = render(<ConversationsTab {...props} activityView />)
      await act(async () => observations.at(-1)!(true))
      expect(request).toHaveBeenCalledExactlyOnceWith({ cursor: 'next', limit: 10, sidebar_scope: 'recent' }, 'activity-test', expect.any(AbortSignal))
      expect(pushToast).toHaveBeenCalledWith('offline', 'error')
      const failed = observations.at(-1)!
      fireEvent.click(screen.getByRole('button', { name: '重试' }))
      act(() => { failed(true); observations.at(-1)!(true) })
      expect(request).toHaveBeenCalledTimes(2)
      expect(screen.getByRole('status').getAttribute('aria-busy')).toBe('true')
      const signal = request.mock.calls[1][2]!
      expect(signal.aborted).toBe(false)
      rerender(<ConversationsTab {...props} />)
      expect(signal.aborted).toBe(true)
      await act(async () => resolvePage({ data: [], next_cursor: null, backwards_cursor: null, inventory_instance_id: 'late', inventory_revision: 1 }))
      expect(publish).not.toHaveBeenCalled()
      expect(useAppStore.getState().conversationDirectory?.nextCursor).toBe('next')
    } finally {
      request.mockRestore(); publish.mockRestore(); getWebSocket.mockRestore()
      vi.unstubAllGlobals(); useAppStore.setState({ conversationDirectory: previous })
    }
  })

  it('projects producer role summaries as real plain assistant text without inventing missing previews', () => {
    useAppStore.setState({ conversations: [
      { id: 'assistant', title: 'Assistant summary', updatedAt: new Date().toISOString(),
        summary: 'User: 调研**代码**界面 | Assistant: 较早的结果 | User: 继续 | Assistant: **已完成** [检查记录](https://example.com/checks) 与 `代码`。' },
      { id: 'user-only', title: 'User summary', updatedAt: new Date().toISOString(), summary: 'User: **保留真实要求** [文档](https://example.com/docs)' },
      { id: 'plain', title: 'Saved summary', updatedAt: new Date().toISOString(), summary: '**原有摘要** [来源](https://example.com/source)' },
      { id: 'missing', title: 'No summary', updatedAt: new Date().toISOString() },
    ] })
    const { container } = render(<ConversationsTab conversationId="conv-represented" activityView onSetConfirmDialog={vi.fn()} />)
    const previews = [...container.querySelectorAll('.mc-sidebar-activity-summary')].map((node) => node.textContent)
    expect(previews).toHaveLength(3)
    expect(previews).toEqual(expect.arrayContaining(['已完成 检查记录 与 代码。', '保留真实要求 文档', '原有摘要 来源']))
    expect(previews.join(' ')).not.toMatch(/User:|Assistant:|\*\*|https:\/\//)
    expect(previews.join(' ')).not.toContain('较早的结果')
    expect(screen.getByText('No summary').closest('.mc-sidebar-activity-task')!.querySelector('.mc-sidebar-activity-summary')).toBeNull()
  })

  it('debounces sidebar scroll persistence off the interaction path', () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] })
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
    render(<ConversationsTab conversationId="conv-represented" onSetConfirmDialog={vi.fn()} />)
    const list = screen.getByTestId('conversation-list')
    Object.defineProperty(list, 'scrollTop', { configurable: true, value: 120, writable: true })
    fireEvent.scroll(list)
    Object.defineProperty(list, 'scrollTop', { configurable: true, value: 260, writable: true })
    fireEvent.scroll(list)
    expect(setItemSpy).not.toHaveBeenCalledWith('minicode.sidebar.conversations.state', expect.any(String))
    act(() => vi.advanceTimersByTime(139))
    expect(setItemSpy).not.toHaveBeenCalledWith('minicode.sidebar.conversations.state', expect.any(String))
    act(() => vi.advanceTimersByTime(1))
    const persisted = setItemSpy.mock.calls.find(([key]) => key === 'minicode.sidebar.conversations.state')
    expect(JSON.parse(String(persisted?.[1]))).toMatchObject({ scrollTop: 260 })
    setItemSpy.mockRestore()
  })

  it('renames inline from the context menu and Shift+F10 on chat A while preserving active chat B and draft', async () => {
    useAppStore.setState({
      conversationId: 'conv-b',
      workingDirectory: '',
      recentWorkspaces: [],
      draft: 'Unsent draft',
      conversations: [
        { id: 'conv-a', title: 'Chat A', updatedAt: '2026-08-15T00:00:00.000Z' },
        { id: 'conv-b', title: 'Chat B', updatedAt: '2026-08-15T00:00:01.000Z' },
      ],
    })
    render(<ConversationsTab conversationId="conv-b" showRecent onSetConfirmDialog={vi.fn()} />)
    const rowA = document.querySelector('[data-session-presentation="recent:conv-a"]') as HTMLElement
    expect(rowA).toBeTruthy()

    const rename = async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: '重命名', exact: true }))
      return within(rowA).findByRole('textbox', { name: '聊天标题' })
    }
    fireEvent.contextMenu(rowA)
    fireEvent.keyDown(await rename(), { key: 'Escape' })
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled()
    fireEvent.contextMenu(within(rowA).getByRole('button', { name: 'Chat A', exact: true }), { clientX: 20, clientY: 30 })
    const input = await rename()
    fireEvent.change(input, { target: { value: 'Renamed A via context' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({
      type: 'conversation.rename', conversation_id: 'conv-a', title: 'Renamed A via context',
    }, 'conversation.rename'))
    fireEvent.keyDown(rowA, { key: 'F10', shiftKey: true })
    fireEvent.keyDown(await rename(), { key: 'Enter' })
    expect(sendClientCommandAwaitResult).toHaveBeenCalledTimes(1)
    expect(showPromptMock).not.toHaveBeenCalled()
    expect(useAppStore.getState()).toMatchObject({ conversationId: 'conv-b', draft: 'Unsent draft' })
    expect(useAppStore.getState().conversations.find(item => item.id === 'conv-b')?.title).toBe('Chat B')
  })

  it('re-prompts with stop-and-archive danger confirmation if an idle priority chat starts running while confirming', async () => {
    localStorage.removeItem('minicode.sidebar.activityOptions')
    const outbox = await import('../protocol/ws-outbox')
    const awaitResult = vi.mocked(outbox.sendClientCommandAwaitResult)
    awaitResult.mockClear()
    const today = new Date().toISOString()
    useAppStore.setState({
      conversationId: 'conv-c',
      conversationStreaming: {},
      conversations: [
        { id: 'conv-a', title: 'Idle Priority', updatedAt: today, hasUnreadTurn: true },
        { id: 'conv-c', title: 'Current Chat', updatedAt: today },
      ],
    })
    render(<ConversationsTab conversationId="conv-c" activityView onSetConfirmDialog={vi.fn()} />)

    // First attempt: idle confirm opens, target becomes running before user clicks Confirm -> cancel on second prompt stops zero archives.
    showConfirmMock
      .mockImplementationOnce(async options => {
        useAppStore.setState({ conversationStreaming: { 'conv-a': true } })
        return submitConfirm(options)
      })
      .mockResolvedValueOnce(false)
    fireEvent.click(screen.getByRole('button', { name: '活动视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档聊天' }))
    await waitFor(() => expect(showConfirmMock).toHaveBeenCalledTimes(2))
    expect(showConfirmMock).toHaveBeenNthCalledWith(1, expect.objectContaining({ title: '要归档 1 个优先聊天吗？', confirmLabel: '归档' }))
    expect(showConfirmMock).toHaveBeenNthCalledWith(2, expect.objectContaining({ title: '停止并归档 1 个聊天？', confirmLabel: '停止并归档', danger: true }))
    expect(awaitResult).not.toHaveBeenCalled()

    // Second attempt: confirm the danger re-prompt -> archive proceeds.
    showConfirmMock.mockClear().mockImplementationOnce(submitConfirm)
    fireEvent.click(screen.getByRole('button', { name: '活动视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '归档聊天' }))
    await waitFor(() => expect(awaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: 'conversation.archive', conversation_id: 'conv-a' }), 'conversation.archive'))
  })

  it('localizes readStateConflict toasts according to active UI locale while preserving raw non-conflict errors', async () => {
    localStorage.removeItem('minicode.sidebar.activityOptions')
    const outbox = await import('../protocol/ws-outbox')
    const awaitResult = vi.mocked(outbox.sendClientCommandAwaitResult)
    awaitResult.mockClear()
    const today = new Date().toISOString()
    useAppStore.setState({
      conversationId: 'conv-c',
      conversationStreaming: {},
      conversations: [
        { id: 'conv-b', title: 'Unread B', updatedAt: today, hasUnreadTurn: true, readState: { revision: 'r1' } as never },
      ],
    })

    const mounted = render(
      <LanguageProvider locale="zh-CN">
        <ConversationsTab conversationId="conv-c" activityView onSetConfirmDialog={vi.fn()} />
      </LanguageProvider>,
    )

    awaitResult.mockResolvedValueOnce({
      type: 'command.result',
      command: 'conversation.read_state.set',
      level: 'error',
      message: 'Read state changed; review the current result before marking it again.',
      data: { conversation_id: 'conv-b', reason: 'readStateConflict', readState: { firstUnread: { type: 'threadStart' }, revision: 'r2' }, revision: 2 },
    } as never)
    fireEvent.click(screen.getByRole('button', { name: '活动视图选项' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '全部标为已读' }))
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith('已读状态已变更，请先查看最新结果后再重试。', 'error'))

    vi.mocked(pushToast).mockClear()
    mounted.rerender(
      <LanguageProvider locale="en-US">
        <ConversationsTab conversationId="conv-c" activityView onSetConfirmDialog={vi.fn()} />
      </LanguageProvider>,
    )
    useAppStore.setState({
      conversations: [
        { id: 'conv-b', title: 'Unread B', updatedAt: today, hasUnreadTurn: true, readState: { revision: 'r2' } as never },
      ],
    })
    awaitResult.mockResolvedValueOnce({
      type: 'command.result',
      command: 'conversation.read_state.set',
      level: 'error',
      message: 'Read state changed; review the current result before marking it again.',
      data: { conversation_id: 'conv-b', reason: 'readStateConflict', readState: { firstUnread: { type: 'threadStart' }, revision: 'r3' }, revision: 3 },
    } as never)
    fireEvent.click(screen.getByRole('button', { name: 'Activity view options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Mark all as read' }))
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith('Read state changed; review the current result before marking it again.', 'error'))

    vi.mocked(pushToast).mockClear()
    awaitResult.mockResolvedValueOnce({
      type: 'command.result',
      command: 'conversation.read_state.set',
      level: 'error',
      message: 'Unexpected server error',
      data: { conversation_id: 'conv-b' },
    } as never)
    fireEvent.click(screen.getByRole('button', { name: 'Activity view options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Mark all as read' }))
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith('Unexpected server error', 'error'))
  })

  it('W10FW6-03 (W10ICO-09): projects failed conversation error indicator and waiting expiry progress from store into SessionRow', () => {
    const today = new Date().toISOString()
    useAppStore.setState({
      conversationId: 'conv-ok',
      conversations: [
        { id: 'conv-ok', title: 'Healthy chat', updatedAt: today },
        { id: 'conv-failed', title: 'Failed turn chat', updatedAt: today },
        { id: 'conv-waiting', title: 'Expiring approval chat', updatedAt: today },
      ],
      conversationMessages: {
        'conv-failed': [
          {
            id: 'msg-err-1',
            role: 'assistant',
            content: '',
            artifacts: [],
            timestamp: Date.now(),
            terminalStatus: 'failed',
            failureMessage: 'Provider timeout',
          },
        ],
      },
      pendingApproval: {
        requestId: 'req-exp-1',
        conversationId: 'conv-waiting',
        toolName: 'bash',
        args: {},
        expiresAt: Date.now() + 150_000,
      },
      approvalQueue: [],
    })

    const { container } = render(
      <ConversationsTab conversationId="conv-ok" onSetConfirmDialog={vi.fn()} />,
    )

    const failedRow = screen.getByRole('button', { name: 'Failed turn chat' }).closest('[data-session-row="true"]')!
    expect(failedRow.querySelector('.mc-session-status-error[role="img"] svg[data-source-icon="circle-info-light-16"]')).toBeTruthy()

    const waitingRow = screen.getByRole('button', { name: 'Expiring approval chat' }).closest('[data-session-row="true"]')!
    const pill = waitingRow.querySelector<HTMLElement>('.mc-session-status-pill')
    expect(pill?.dataset.waitingKind).toBe('approval')
    const progressEl = waitingRow.querySelector<HTMLElement>('.mc-session-status-pill-progress')
    expect(progressEl).toBeTruthy()
    expect(progressEl?.style.transform).toMatch(/^scaleX\(0\.\d+\)$/)
    expect(container.querySelectorAll('.mc-session-status-error[role="img"]').length).toBe(1)

    act(() => useAppStore.setState({
      pendingAskUser: { requestId: 'ask-next', conversationId: 'conv-waiting', question: 'Continue?' },
    }))
    expect(waitingRow.querySelectorAll('.mc-session-status-pill')).toHaveLength(1)
    expect(waitingRow.querySelector('.mc-session-status-pill')?.getAttribute('data-waiting-kind')).toBe('input')
    expect(waitingRow.querySelector('.mc-session-status-pill-label')?.textContent).toBe('等待输入')
    act(() => useAppStore.setState({ pendingAskUser: null }))
    expect(waitingRow.querySelector('.mc-session-status-pill')?.getAttribute('data-waiting-kind')).toBe('approval')
  })

  it('confirms the project assignment for the selected conversation', async () => {
    useAppStore.setState({
      isConnected: true,
      conversationId: 'conv-free',
      recentWorkspaces: [
        { path: 'C:\\TargetProject', name: 'TargetProject', projectType: 'project', lastOpened: 100, sourceFolders: ['C:\\TargetProject'], pinned: true, named: true },
      ],
      conversations: [
        { id: 'conv-free', title: 'Loose chat', updatedAt: '2026-08-15T00:00:00.000Z' },
      ],
    })
    render(<ConversationsTab conversationId="conv-free" onSetConfirmDialog={vi.fn()} />)
    const row = screen.getByRole('button', { name: 'Loose chat' }).closest('[data-session-row="true"]') as HTMLElement
    fireEvent.contextMenu(row)
    const moveMenu = await screen.findByRole('menuitem', { name: '移至项目' })
    fireEvent.mouseEnter(moveMenu)
    fireEvent.click(moveMenu)
    const targetOption = await screen.findByRole('menuitem', { name: 'TargetProject' })

    // Cancel confirmation -> must NOT send conversation.project.set
    showConfirmMock.mockResolvedValueOnce(false)
    fireEvent.click(targetOption)
    await waitFor(() => expect(showConfirmMock).toHaveBeenCalledTimes(1))
    expect(showConfirmMock).toHaveBeenCalledWith(expect.objectContaining({
      title: '将对话移至项目？',
      message: '确认将「Loose chat」从「未关联项目」移至项目「TargetProject」？（c:/targetproject，共 1 个来源文件夹）',
    }))
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'conversation.project.set' }), expect.anything(), expect.anything())

    // Confirm -> sends conversation.project.set
    fireEvent.contextMenu(row)
    const moveMenu2 = await screen.findByRole('menuitem', { name: '移至项目' })
    fireEvent.mouseEnter(moveMenu2)
    fireEvent.click(moveMenu2)
    const targetOption2 = await screen.findByRole('menuitem', { name: 'TargetProject' })
    showConfirmMock.mockResolvedValueOnce(true)
    fireEvent.click(targetOption2)
    await waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(
      { type: 'conversation.project.set', conversation_id: 'conv-free', project_id: 'c:/targetproject' },
      'conversation.project.set',
      expect.objectContaining({ silent: true }),
    ))
  })

  it('W10UX-11: supports undo and redo after batch archiving priority chats', async () => {
    const { dispatchQueuedMessageHistory, resetQueuedMessageHistoryForTests, waitForQueuedMessageHistory } = await import('../composer/queued-message-undo')
    resetQueuedMessageHistoryForTests()
    localStorage.removeItem('minicode.sidebar.activityOptions')
    const outbox = await import('../protocol/ws-outbox')
    const awaitResult = vi.mocked(outbox.sendClientCommandAwaitResult)
    awaitResult.mockClear()
    awaitResult.mockResolvedValue({ type: 'command.result', command: 'conversation.archive', level: 'success', message: '', data: {} } as never)
    showConfirmMock.mockImplementationOnce(submitConfirm)
    const today = new Date().toISOString()
    useAppStore.setState({
      conversationId: 'conv-idle',
      conversationStreaming: {},
      conversations: [
        { id: 'conv-p1', title: 'Priority 1', updatedAt: today, hasUnreadTurn: true, readState: { revision: 'r1' } as never },
        { id: 'conv-p2', title: 'Priority 2', updatedAt: today, hasUnreadTurn: true, readState: { revision: 'r2' } as never },
      ],
    })
    try {
      render(<ConversationsTab conversationId="conv-idle" activityView onSetConfirmDialog={vi.fn()} />)
      fireEvent.click(screen.getByRole('button', { name: '活动视图选项' }))
      fireEvent.click(screen.getByRole('menuitem', { name: '归档聊天' }))
      await waitFor(() => expect(awaitResult).toHaveBeenCalledTimes(2))
      expect(awaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: 'conversation.archive', conversation_id: 'conv-p1', archived: true }), 'conversation.archive')
      expect(awaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: 'conversation.archive', conversation_id: 'conv-p2', archived: true }), 'conversation.archive')

      awaitResult.mockClear()
      expect(dispatchQueuedMessageHistory('undo')).toBe(true)
      await act(async () => { await waitForQueuedMessageHistory() })
      expect(awaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: 'conversation.unarchive', conversation_id: 'conv-p1', archived: false }), 'conversation.unarchive')
      expect(awaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: 'conversation.unarchive', conversation_id: 'conv-p2', archived: false }), 'conversation.unarchive')

      awaitResult.mockClear()
      expect(dispatchQueuedMessageHistory('redo')).toBe(true)
      await act(async () => { await waitForQueuedMessageHistory() })
      expect(awaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: 'conversation.archive', conversation_id: 'conv-p1', archived: true }), 'conversation.archive')
      expect(awaitResult).toHaveBeenCalledWith(expect.objectContaining({ type: 'conversation.archive', conversation_id: 'conv-p2', archived: true }), 'conversation.archive')
    } finally {
      resetQueuedMessageHistoryForTests()
    }
  })

  it('W9FDR-16 (W10FW9B-01): renders and clears sidebar unread dot on desktop dot notification delivered/cleared events', async () => {
    const { applyDesktopDotNotificationEvent, resetDotUnreadForTests } = await import('../chat/completion-notifications')
    resetDotUnreadForTests()
    const today = new Date().toISOString()
    useAppStore.setState({
      conversationId: 'conv-active',
      conversations: [
        { id: 'conv-active', title: 'Active chat', updatedAt: today, hasUnreadTurn: false },
        { id: 'conv-bg-dot', title: 'Background dot chat', updatedAt: today, hasUnreadTurn: false },
      ],
    })
    try {
      render(<ConversationsTab conversationId="conv-active" onSetConfirmDialog={vi.fn()} />)
      const bgRow = screen.getByRole('button', { name: 'Background dot chat' }).closest('[data-session-row="true"]') as HTMLElement
      expect(bgRow.querySelector('.mc-session-unread-dot')).toBeNull()

      act(() => {
        applyDesktopDotNotificationEvent({ status: 'delivered', dotId: 'dot-bg-1', conversationId: 'conv-bg-dot' }, { isWindowFocused: true })
      })
      expect(bgRow.querySelector('.mc-session-unread-dot[data-dot-notification="true"]')).toBeTruthy()

      act(() => {
        applyDesktopDotNotificationEvent({ status: 'cleared', dotId: 'dot-bg-1', conversationId: 'conv-bg-dot' }, { isWindowFocused: true })
      })
      expect(bgRow.querySelector('.mc-session-unread-dot')).toBeNull()
    } finally {
      resetDotUnreadForTests()
    }
  })

  it.each(['ready', 'superseded', 'invalid', 'switched', 'pending'])('only hands the newly forked Git chat to the worktree dialog when still owned (%s)', async state => {
    const wsOutbox = await import('../protocol/ws-outbox')
    const fork = vi.mocked(wsOutbox.sendClientCommandAwaitResult)
    const handoff = vi.spyOn(await import('../lib/handoff-worktree'), 'handoffConversationWorktree').mockResolvedValue(true)
    const previousSwitch = useAppStore.getState().requestConversationSwitch
    const switchChat = vi.fn()
    const today = new Date().toISOString()
    useAppStore.setState({
      conversationId: 'git-source',
      conversations: [{ id: 'git-source', title: 'Git source', gitBranch: 'main', updatedAt: today }],
      pendingConversationSwitchId: null,
      requestConversationSwitch: switchChat,
    })
    fork.mockClear()
    fork.mockImplementationOnce(async command => {
      if (state === 'switched') useAppStore.setState({ conversationId: 'other' })
      if (state === 'pending') useAppStore.setState({ pendingConversationSwitchId: 'other' })
      return {
        type: 'command.result', command: command.type, level: 'success', message: '',
        data: { branch_conversation_id: 'git-fork', branch_created: state !== 'invalid', superseded: state === 'superseded' },
      } as never
    })
    try {
      render(<ConversationsTab conversationId="git-source" onSetConfirmDialog={vi.fn()} />)
      fireEvent.contextMenu(screen.getByRole('button', { name: 'Git source' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: '分叉', exact: true }))
      await act(async () => {
        fireEvent.click(screen.getByRole('menuitem', { name: '在新工作树中创建聊天分支' }))
      })
      expect(fork).toHaveBeenCalledExactlyOnceWith({
        type: 'context.fork', conversation_id: 'git-source', create_branch: true, activate: true,
      }, 'context.fork')
      if (state === 'ready') {
        expect(switchChat).toHaveBeenCalledWith('git-fork')
        expect(handoff).toHaveBeenCalledExactlyOnceWith('git-fork', expect.stringContaining('Git source'), 'worktree')
      } else {
        expect(switchChat).not.toHaveBeenCalled()
        expect(handoff).not.toHaveBeenCalled()
      }
    } finally {
      handoff.mockRestore()
      useAppStore.setState({ pendingConversationSwitchId: null, requestConversationSwitch: previousSwitch })
    }
  })

  it.each([false, true])('waits for the sidebar fork owner and handles superseded=%s after the fork result', async (superseded) => {
    const today = new Date().toISOString()
    const wsOutbox = await import('../protocol/ws-outbox')
    const awaitSpy = vi.mocked(wsOutbox.sendClientCommandAwaitResult)
    awaitSpy.mockClear()
    const callOrder: string[] = []
    const switchMock = vi.fn((targetId: string) => {
      callOrder.push(`switch:${targetId}`)
      if (targetId !== 'conv-other-2') return
      useAppStore.setState({ pendingConversationSwitchId: targetId })
      window.setTimeout(() => {
        useAppStore.setState({ conversationId: targetId, pendingConversationSwitchId: null })
      }, 15)
    })
    awaitSpy.mockImplementation(async (command: { type: string; conversation_id?: string }) => {
      callOrder.push(`${command.type}:${command.conversation_id ?? ''}`)
      return {
        type: 'command.result',
        command: command.type,
        level: 'success',
        message: '',
        data: { branch_conversation_id: 'conv-forked-2', superseded },
      } as never
    })
    const originalSwitch = useAppStore.getState().requestConversationSwitch
    useAppStore.setState({
      conversationId: 'conv-active-1',
      pendingConversationSwitchId: null,
      requestConversationSwitch: switchMock,
      conversations: [
        { id: 'conv-active-1', title: 'Active chat', updatedAt: today },
        { id: 'conv-other-2', title: 'Inactive fork target', updatedAt: today, gitBranch: 'main' },
      ],
    })
    try {
      render(<ConversationsTab conversationId="conv-active-1" onSetConfirmDialog={vi.fn()} />)
      const targetBtn = screen.getByRole('button', { name: 'Inactive fork target' })
      const row = targetBtn.closest<HTMLElement>('[data-session-row="true"]')!
      expect(within(row).queryByRole('button', { name: '分叉', exact: true })).toBeNull()
      fireEvent.keyDown(targetBtn, { key: 'ContextMenu' })
      expect(screen.getByRole('menuitem', { name: '分叉', exact: true })).toBeTruthy()
      fireEvent.keyDown(screen.getByRole('menu', { name: '会话操作' }), { key: 'Escape' })
      fireEvent.contextMenu(targetBtn)
      fireEvent.click(await screen.findByRole('menuitem', { name: '分叉', exact: true }))
      const forkChoices = screen.getByRole('menu', { name: '分叉' })
      fireEvent.click(within(forkChoices).getByRole('menuitem', { name: '创建聊天分支', exact: true }))

      await waitFor(() => expect(callOrder).toContain('context.fork:conv-other-2'))
      expect(callOrder.indexOf('switch:conv-other-2')).toBeLessThan(callOrder.indexOf('context.fork:conv-other-2'))
      expect(awaitSpy).toHaveBeenCalledWith({
        type: 'context.fork',
        conversation_id: 'conv-other-2',
        create_branch: true,
        activate: true,
      }, 'context.fork')
      if (superseded) expect(switchMock).not.toHaveBeenCalledWith('conv-forked-2')
      else expect(switchMock).toHaveBeenCalledWith('conv-forked-2')
    } finally {
      useAppStore.setState({ requestConversationSwitch: originalSwitch })
    }
  })

  it('W14A-HOLD-11 (W11UI-19): isolates Local from disconnected pill, renders remote Reconnect action, and binds remoteHostId on New chat', async () => {
    const today = new Date().toISOString()
    const connectMock = vi.fn(async () => {})
    const openMock = vi.fn(async () => {})
    desktopBridgeRef.current = {
      connections: {
        list: vi.fn(async () => [
          { id: 'ssh-prod', displayName: 'Prod Box', kind: 'ssh', status: 'disconnected', disconnectReason: 'TCP reset' },
        ]),
        connect: connectMock,
        open: openMock,
        onChanged: vi.fn(() => () => {}),
      },
    }
    const { getDraftExtendedOptions } = await import('../stores/conversation-drafts')
    localStorage.setItem('minicode.sidebar.organizeMode', 'connection')
    useAppStore.setState({
      conversationId: 'conv-local',
      isConnected: false,
      conversations: [
        { id: 'conv-local', title: 'Local chat', updatedAt: today, environment: 'local', workspaceRoot: '/local/app' },
        { id: 'conv-remote', title: 'Remote chat', updatedAt: today, environment: 'ssh-prod', workspaceRoot: '/srv/prod' },
      ],
    })
    try {
      render(<ConversationsTab conversationId="conv-local" onSetConfirmDialog={vi.fn()} />)
      await waitFor(() => expect(screen.getByTestId('connection-status-remote:ssh-prod')).toBeTruthy())

      // Local group must NOT show a disconnected status pill even when global isConnected is false.
      expect(screen.queryByTestId('connection-status-local')).toBeNull()
      expect(screen.queryByTestId('reconnect-host-local')).toBeNull()

      // Remote disconnected group renders real Reconnect button calling desktop().connections.connect(id).
      const reconnectBtn = screen.getByTestId('reconnect-host-remote:ssh-prod')
      fireEvent.click(reconnectBtn)
      expect(connectMock).toHaveBeenCalledWith('ssh-prod')

      // New chat on remote host binds remoteHostId in extended draft metadata and invokes desktop().connections.open(id).
      const newChatBtn = screen.getByRole('button', { name: /在 Prod Box 新建聊天|New chat on Prod Box/i })
      fireEvent.click(newChatBtn)
      expect(openMock).toHaveBeenCalledWith('ssh-prod')
      const activeDraftId = useAppStore.getState().activeConversationDraftId
      expect(activeDraftId).toBeTruthy()
      expect(getDraftExtendedOptions(activeDraftId)).toMatchObject({ remoteHostId: 'ssh-prod' })
    } finally {
      desktopBridgeRef.current = undefined
      localStorage.removeItem('minicode.sidebar.organizeMode')
    localStorage.removeItem('minicode.sidebar.showProjectChatsInRecents')
    }
  })

  it('guards undefined and malformed sidebar sections payloads without throwing flatMap TypeError', async () => {
    const { SIDEBAR_SECTIONS_EVENT } = await import('../protocol/thread-metadata')
    useAppStore.setState({ isConnected: true })
    try {
      render(<ConversationsTab conversationId="conv-represented" onSetConfirmDialog={vi.fn()} />)
      const dispatch = (detail: unknown) => act(() => {
        window.dispatchEvent(new CustomEvent(SIDEBAR_SECTIONS_EVENT, { detail }))
      })

      dispatch(undefined)
      expect(screen.getByTestId('conversation-list')).toBeTruthy()

      dispatch({})
      expect(screen.getByTestId('conversation-list')).toBeTruthy()

      dispatch([
        null,
        { id: 'sec-missing', name: 'Missing keys', appearance: null },
        { id: 'sec-bad', name: 'Non-array keys', appearance: null, item_keys: {} },
      ])
      expect(screen.getByText('Missing keys')).toBeTruthy()
      expect(screen.getByText('Non-array keys')).toBeTruthy()

      dispatch([
        { id: 'sec-ok', name: 'Valid Section', appearance: null, item_keys: ['thread:conv-represented'] },
      ])
      expect(screen.getByText('Valid Section')).toBeTruthy()
      expect(within(screen.getByRole('region', { name: 'Valid Section' })).getByText('Existing workspace task')).toBeTruthy()
    } finally {
      useAppStore.setState({ isConnected: false })
    }
  })
})
