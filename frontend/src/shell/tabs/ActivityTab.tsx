/**
 * Context tab — captured files, sources, workspace state, and runtime details.
 */
import { ChevronRight, FileCode2, FileText, FileType, Folder, GitBranch, Image, MessageSquare, MonitorPlay, Layers, Paperclip, Square, SquareTerminal, CalendarClock, Activity } from '../../lib/icons'
import { useEffect, useMemo, useState } from 'react'
import { useI18n, type Translate } from '../../i18n'
import { usePanelVisible } from '../panel-visibility'
import { BackgroundCommandDetails } from './BackgroundCommandDetails'
import { EmptyState } from '../../components/EmptyState'
import { useAppStore } from '../../stores'
import { stopBackgroundCommand } from '../../protocol/conversation-resources'
import { commandResultSucceeded, sendClientCommandAwaitResult } from '../../protocol/ws-outbox'
import { pushToast } from '../../overlays/ToastContainer'
import { openWebTarget } from '../../chat/open-web-target'
import { revealConversationMessage } from '../../chat/reveal-conversation-message'
import { openArtifactPreview, openAttachmentPreview, openWorkspaceFilePreview } from '../../chat/open-attachment-preview'
import { hasVisibleActiveConversation } from '../../chat/active-conversation'
import { chatContextInputsKey } from '../../chat/conversation-sources'
import { openAutomations } from '../../lib/automations-navigation'
import { BrandIcon } from '../../components/BrandIcon'
import { selectActiveConversationPreview } from '../../lib/preview-projection'
import {
  buildActivitySidebarState,
  type ActivityBrowserAnnotationItem,
  type ActivityAttachmentItem,
  type ActivityBrowserItem,
  type ActivityOutputItem,
  type ActivityProgressItem,
  type ActivityRunItem,
  type ActivitySummaryItem,
  type ActivitySourceItem,
  type ActivityWorkspaceItem,
} from '../activity-sidebar-state'
import {
  ActivityButtonRow,
  ActivityIcon,
  ActivitySection,
  InfoCard,
  InfoRow,
  PanelHeader,
  RowCard,
  StatusMark,
} from '../SidebarShared'

export const ActivityTab = () => {
  const { t } = useI18n()
  const conversationId = useAppStore((s) => s.conversationId)
  const focusedBackgroundCommand = useAppStore((s) => s.focusedBackgroundCommand)
  const clearFocusedBackgroundCommand = useAppStore((s) => s.clearFocusedBackgroundCommand)
  const [backgroundDetail, setBackgroundDetail] = useState<{ conversationId: string; commandId: string } | null>(null)
  const hasActiveConversation = useAppStore((s) => hasVisibleActiveConversation(s.conversationId, s.conversations))
  useEffect(() => {
    if (focusedBackgroundCommand && focusedBackgroundCommand.conversationId === conversationId) {
      setBackgroundDetail(focusedBackgroundCommand)
    } else if (backgroundDetail && backgroundDetail.conversationId !== conversationId) {
      setBackgroundDetail(null)
    }
  }, [focusedBackgroundCommand, conversationId, backgroundDetail])
  const activeBackgroundDetail = backgroundDetail && backgroundDetail.conversationId === conversationId
    ? backgroundDetail
    : (focusedBackgroundCommand && focusedBackgroundCommand.conversationId === conversationId ? focusedBackgroundCommand : null)
  const visible = usePanelVisible()
  // Text deltas leave this key unchanged, so the tab re-derives only when the
  // artifacts, attachments, tool records or references it reads change. A
  // hidden tab reads an empty transcript until it is shown again.
  const messagesKey = useAppStore((s) => (visible ? chatContextInputsKey(s.messages) : ''))
  const isStreaming = useAppStore((s) => s.isStreaming)
  const todos = useAppStore((s) => s.todos)
  const plan = useAppStore((s) => s.plan)
  const agentProgress = useAppStore((s) => s.agentProgress)
  const activeGoal = useAppStore((s) => s.activeGoal)
  const contextUsage = useAppStore((s) => s.contextUsage)
  const currentModel = useAppStore((s) => s.currentModel)
  const currentProvider = useAppStore((s) => s.currentProvider)
  const workspaceGit = useAppStore((s) => s.workspaceGit)
  const workingDirectory = useAppStore((s) => s.workingDirectory)
  const livePreviewUrl = useAppStore((s) => selectActiveConversationPreview(s).livePreviewUrl)
  const previewArtifact = useAppStore((s) => selectActiveConversationPreview(s).previewArtifact)
  const previewVerification = useAppStore((s) => selectActiveConversationPreview(s).previewVerification)
  const previewServers = useAppStore((s) => selectActiveConversationPreview(s).previewServers)
  const previewLaunchProcesses = useAppStore((s) => selectActiveConversationPreview(s).previewLaunchProcesses)
  const terminalSnapshots = useAppStore((s) => s.terminalSnapshots)
  const terminalSessions = useAppStore((s) => s.terminalSessions)
  const activeTerminalSessionId = useAppStore((s) => s.activeTerminalSessionId)
  const backgroundTasks = useAppStore((s) => s.backgroundTasks)
  const subagents = useAppStore((s) => s.subagents)
  const scheduledTasks = useAppStore((s) => s.scheduledTasks)
  const scheduledTaskRuns = useAppStore((s) => s.scheduledTaskRuns)
  const browserAnnotations = useAppStore((s) => s.browserAnnotations)
  const state = useMemo(() => buildActivitySidebarState({
    conversationId: hasActiveConversation ? conversationId : null,
    messages: visible ? useAppStore.getState().messages : [],
    isStreaming,
    todos,
    plan,
    agentProgress,
    activeGoal,
    contextUsage,
    currentModel,
    currentProvider,
    workspaceGit,
    workingDirectory,
    livePreviewUrl,
    previewArtifact,
    previewVerification,
    previewServers,
    previewLaunchProcesses,
    terminalSnapshots,
    terminalSessions,
    activeTerminalSessionId,
    backgroundTasks,
    subagents,
    scheduledTasks,
    scheduledTaskRuns,
    browserAnnotations,
    translate: t,
  }), [
    conversationId,
    hasActiveConversation,
    messagesKey,
    visible,
    isStreaming,
    todos,
    plan,
    agentProgress,
    activeGoal,
    contextUsage,
    currentModel,
    currentProvider,
    workspaceGit,
    workingDirectory,
    livePreviewUrl,
    previewArtifact,
    previewVerification,
    previewServers,
    previewLaunchProcesses,
    terminalSnapshots,
    terminalSessions,
    activeTerminalSessionId,
    backgroundTasks,
    subagents,
    scheduledTasks,
    scheduledTaskRuns,
    browserAnnotations,
    t,
  ])

  if (activeBackgroundDetail && activeBackgroundDetail.conversationId === conversationId) {
    return <BackgroundCommandDetails
      key={`${activeBackgroundDetail.conversationId}:${activeBackgroundDetail.commandId}`}
      conversationId={activeBackgroundDetail.conversationId}
      commandId={activeBackgroundDetail.commandId}
      onBack={() => { setBackgroundDetail(null); clearFocusedBackgroundCommand() }} />
  }

  if (!state.hasConversation) {
    return (
      <div style={activityPanelStyle}>
        <EmptyState compact icon={<MessageSquare size={20} />} title={t('暂无当前会话')} hint={t('开始对话后，工具调用与产出会显示在这里。')} />
      </div>
    )
  }

  const hasEvidence = state.output.length > 0 ||
    state.summary.length > 0 ||
    state.workspace.length > 0 ||
    state.progress.length > 0 ||
    state.sources.length > 0 ||
    state.attachments.length > 0 ||
    state.runs.length > 0 ||
    state.browserAnnotations.length > 0 ||
    state.browser.length > 0

  if (!hasEvidence) {
    return (
      <div style={activityPanelStyle}>
        <EmptyState compact icon={<Activity size={20} />} title={t('暂无上下文信息')} hint={t('Agent 工作时，读取的文件与执行的命令会显示在这里。')} />
      </div>
    )
  }

  return (
    <div style={activityPanelStyle}>
      <ActivityWorkspaceSection items={state.workspace} />
      <ActivityAttachmentsSection items={state.attachments} workingDirectory={workingDirectory} />
      <ActivitySourcesSection items={state.sources} conversationId={conversationId} />
      <ActivityOutputSection items={state.output} />
      <ActivityRunsSection items={state.runs} conversationId={conversationId} onOpenBackground={(commandId) => setBackgroundDetail({ conversationId: conversationId!, commandId })} />
      <ActivityBrowserAnnotationsSection items={state.browserAnnotations} />
      <ActivityBrowserSection items={state.browser} />
      <ActivitySummarySection items={state.summary} />
      <ActivityProgressSection items={state.progress} />
    </div>
  )
}

const ActivitySummarySection = ({ items }: { items: ActivitySummaryItem[] }) => {
  const { t } = useI18n()
  if (items.length === 0) return null
  return (
    <div style={{ display: 'grid', gap: 4 }}>
      <PanelHeader title={t('任务')} />
      <InfoCard>
        {items.map((item) => (
          <InfoRow
            key={item.id}
            label={item.kind === 'goal' ? t('目标') : t('上下文')}
            value={item.detail ? `${item.label} - ${item.detail}` : item.label}
            tone={item.status === 'failed' ? 'warning' : item.status === 'running' ? 'accent' : 'muted'}
          />
        ))}
      </InfoCard>
    </div>
  )
}

const ActivityProgressSection = ({ items }: { items: ActivityProgressItem[] }) => {
  const { t } = useI18n()
  if (items.length === 0) return null
  return (
    <div style={{ display: 'grid', gap: 4 }} aria-label={t('当前上下文')}>
      {items.map((item) => (
        <RowCard key={item.id} active={false}>
          <StatusMark status={item.status} />
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={activityButtonLabelStyle}>{item.label}</div>
            {item.detail ? <div style={activityMetaTextStyle}>{item.detail}</div> : null}
          </div>
        </RowCard>
      ))}
    </div>
  )
}

const ActivityWorkspaceSection = ({ items }: { items: ActivityWorkspaceItem[] }) => {
  const visibleItems = items.filter((item) => (
    item.kind !== 'worktree' || item.label !== 'Main workspace' || item.status === 'failed'
  ))
  if (visibleItems.length === 0) return null
  return (
    <div style={{ display: 'grid', gap: 4 }}>
      {visibleItems.map((item) => (
        <div key={item.id} title={item.detail || item.label}>
          <RowCard active={false}>
            <ActivityIcon>
              {item.kind === 'branch' ? <GitBranch size={14} /> : <Folder size={14} />}
            </ActivityIcon>
            <span style={activityWorkspaceValueStyle}>{item.label}</span>
          </RowCard>
        </div>
      ))}
    </div>
  )
}

const ActivityOutputSection = ({ items }: { items: ActivityOutputItem[] }) => {
  const { t } = useI18n()
  const openOutput = (item: ActivityOutputItem) => {
    const store = useAppStore.getState()
    if (item.artifactId) {
      openArtifactPreview({
        artifactId: item.artifactId,
        name: item.label,
        mediaType: item.mediaType,
        kind: item.kind,
        conversationId: store.conversationId || undefined,
      })
      return
    }
    if (item.path) {
      openWorkspaceFilePreview({
        path: item.path,
        name: item.label,
        mediaType: item.mediaType,
        kind: item.kind,
        workspaceRoot: store.workingDirectory,
        conversationId: store.conversationId || undefined,
      })
      return
    }
    if (item.url) {
      openWebTarget(item.url)
    }
  }

  return (
    <ActivitySection title={t('输出')} previewCount={3}>
      {items.map((item) => {
        const Icon = outputIcon(item)
        return (
          <ActivityButtonRow key={item.id} onClick={() => openOutput(item)} title={item.detail || item.label}>
            <ActivityIcon><Icon size={14} /></ActivityIcon>
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={activityButtonLabelStyle}>{item.label}</span>
              {item.detail ? <span style={activityMetaTextStyle}>{item.detail}</span> : null}
            </span>
            <ChevronRight size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
          </ActivityButtonRow>
        )
      })}
    </ActivitySection>
  )
}

const ActivityBrowserSection = ({ items }: { items: ActivityBrowserItem[] }) => {
  const { t } = useI18n()
  const openBrowser = (item: ActivityBrowserItem) => {
    openWebTarget(item.url)
  }

  return (
    <ActivitySection title={t('浏览器')} previewCount={2}>
      {items.map((item) => (
        <ActivityButtonRow key={item.id} onClick={() => openBrowser(item)} title={item.url}>
          <ActivityIcon><MonitorPlay size={14} /></ActivityIcon>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={activityButtonLabelStyle}>{item.label}</span>
            <span style={activityMetaTextStyle}>{item.host}{item.detail ? ` - ${item.detail}` : ''}</span>
          </span>
          <span style={activityStatusPillStyle(item.status)}>{browserStatusLabel(item.status, t)}</span>
        </ActivityButtonRow>
      ))}
    </ActivitySection>
  )
}

const ActivityBrowserAnnotationsSection = ({ items }: { items: ActivityBrowserAnnotationItem[] }) => {
  const { t } = useI18n()
  const openAnnotation = (item: ActivityBrowserAnnotationItem) => {
    const store = useAppStore.getState()
    if (item.url) {
      openWebTarget(item.url)
    }
    store.addInspectorEntry({
      targetKind: 'message',
      targetId: item.id,
      conversationId: store.conversationId || undefined,
      payload: {
        kind: 'browser_annotation',
        id: item.id,
        label: item.label,
        url: item.url,
        host: item.host,
        title: item.title,
        selector: item.selector,
        xPercent: item.xPercent,
        yPercent: item.yPercent,
        note: item.note,
        createdAt: item.createdAt,
        screenshot: item.screenshotDetail,
      },
      timestamp: Date.now(),
    })
    store.setInspectorFocus({ kind: 'message', id: item.id })
    store.setRightStackTab('inspector')
  }

  return (
    <ActivitySection title={t('页面备注')} previewCount={4}>
      {items.map((item) => (
        <ActivityButtonRow key={item.id} onClick={() => openAnnotation(item)} title={item.note}>
          <ActivityIcon><MessageSquare size={14} /></ActivityIcon>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={activityButtonLabelStyle}>{item.label}</span>
            <span style={activityMetaTextStyle}>{[
              item.selector || (item.xPercent != null && item.yPercent != null)
                ? item.host
                : item.detail || item.host,
              item.screenshotDetail,
            ].filter(Boolean).join(' - ')}</span>
          </span>
          <ChevronRight size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
        </ActivityButtonRow>
      ))}
    </ActivitySection>
  )
}

const ActivityAttachmentsSection = ({
  items,
  workingDirectory,
}: {
  items: ActivityAttachmentItem[]
  workingDirectory: string
}) => {
  const { t } = useI18n()
  const openAttachment = (item: ActivityAttachmentItem) => {
    const store = useAppStore.getState()
    if (item.path) {
      openWorkspaceFilePreview({
        path: item.path,
        name: item.label,
        mediaType: item.mediaType,
        kind: item.kind,
        workspaceRoot: workingDirectory,
        conversationId: store.conversationId || undefined,
      })
      return
    }
    if (item.artifactId) {
      openAttachmentPreview({
        artifactId: item.artifactId,
        name: item.label,
        mediaType: item.mediaType,
        kind: item.kind,
        conversationId: store.conversationId || undefined,
      })
      return
    }
    store.addInspectorEntry({
      targetKind: 'message',
      targetId: item.messageId,
      conversationId: store.conversationId || undefined,
      payload: {
        kind: 'attachment',
        attachmentId: item.id,
        messageId: item.messageId,
        label: item.label,
        attachmentKind: item.kind,
        detail: item.detail,
        docId: item.docId,
        mediaType: item.mediaType,
      },
      timestamp: Date.now(),
    })
    store.setInspectorFocus({ kind: 'message', id: item.messageId })
    store.setRightStackTab('inspector')
  }

  return (
    <ActivitySection title={t('附件')} previewCount={4}>
      {items.map((item) => {
        const Icon = item.kind === 'image' ? Image : Paperclip
        return (
          <ActivityButtonRow
            key={item.id}
            onClick={() => openAttachment(item)}
            title={item.detail || item.label}
          >
            <ActivityIcon><Icon size={14} /></ActivityIcon>
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={activityButtonLabelStyle}>{item.label}</span>
              <span style={activityMetaTextStyle}>
                {item.kind}{item.detail ? ` - ${item.detail}` : ''}
              </span>
            </span>
            {(item.artifactId || item.path) && <ChevronRight size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
          </ActivityButtonRow>
        )
      })}
    </ActivitySection>
  )
}

const isStoppableBackgroundRun = (item: ActivityRunItem): boolean => Boolean(
  item.kind === 'background-command'
  && item.backgroundCommandId
  && (item.status === 'running' || item.status === 'stalled' || item.status === 'cleanup_pending'),
)

const ActivityRunsSection = ({
  items,
  conversationId,
  onOpenBackground,
}: {
  items: ActivityRunItem[]
  conversationId: string | null
  onOpenBackground: (commandId: string) => void
}) => {
  const { t } = useI18n()
  const isConnected = useAppStore((s) => s.isConnected)
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [cleaningAll, setCleaningAll] = useState(false)
  const kinds = new Set(items.map((item) => item.kind))
  const title = kinds.size !== 1
    ? t('运行项')
    : kinds.has('terminal')
      ? t('终端')
      : kinds.has('background-command')
        ? t('后台进程')
        : kinds.has('agent')
          ? t('子智能体')
          : kinds.has('automation')
            ? t('自动化')
            : kinds.has('preview')
              ? t('预览服务')
              : t('运行项')
  const stoppableBackgroundRuns = items.filter(isStoppableBackgroundRun)
  const openRun = (item: ActivityRunItem) => {
    const store = useAppStore.getState()
    if (item.kind === 'terminal') {
      if (item.terminalId) store.setActiveTerminalSession(item.terminalId)
      store.openBottomTab('terminal')
      return
    }
    if (item.kind === 'automation') {
      openAutomations()
      return
    }
    if (item.kind === 'preview') {
      store.setRightStackTab('preview')
      return
    }
    if (item.kind === 'agent') {
      if (item.agentId) store.setFocusedSubagentId(item.agentId)
      store.setRightStackTab('subagents')
      return
    }
    if (item.backgroundCommandId) onOpenBackground(item.backgroundCommandId)
  }

  const stopOneBackground = async (commandId: string) => {
    if (!conversationId || !isConnected || stoppingIds.has(commandId)) return
    setStoppingIds((prev) => new Set(prev).add(commandId))
    try {
      const stopped = await stopBackgroundCommand(conversationId, commandId)
      useAppStore.setState((state) => ({
        backgroundTasks: state.backgroundTasks.map((task) => (
          task.id === commandId && (!task.conversationId || task.conversationId === conversationId)
            ? {
                ...task,
                status: stopped.status === 'unknown' ? 'completed' : stopped.status,
                exitCode: stopped.exit_code ?? task.exitCode,
                cleanupPending: stopped.cleanup_pending,
                cleanupReason: stopped.cleanup_reason,
              }
            : task
        )),
      }))
    } catch (failure) {
      pushToast(failure instanceof Error ? failure.message : String(failure), 'error')
    } finally {
      setStoppingIds((prev) => {
        if (!prev.has(commandId)) return prev
        const next = new Set(prev)
        next.delete(commandId)
        return next
      })
    }
  }

  const stopAllBackground = async () => {
    if (!conversationId || !isConnected || cleaningAll || stoppableBackgroundRuns.length === 0) return
    setCleaningAll(true)
    try {
      const result = await sendClientCommandAwaitResult(
        { type: 'background.clean', conversation_id: conversationId },
        'background.clean',
        { silent: true },
      )
      if (!commandResultSucceeded(result)) {
        pushToast(result.message || t('停止全部后台进程'), 'error')
        return
      }
      const cleanedIds = Array.isArray(result.data?.cleaned_command_ids)
        ? new Set(result.data.cleaned_command_ids.map((id) => String(id)))
        : null
      const cleanedCount = Number(result.data?.cleaned_count ?? cleanedIds?.size ?? stoppableBackgroundRuns.length)
      useAppStore.setState((state) => ({
        backgroundTasks: state.backgroundTasks.map((task) => {
          if (task.conversationId && task.conversationId !== conversationId) return task
          if (cleanedIds && !cleanedIds.has(task.id)) return task
          if (task.status !== 'running' && task.status !== 'stalled' && !task.cleanupPending) return task
          return { ...task, status: 'cancelled', cleanupPending: false }
        }),
      }))
      if (cleanedCount > 0) {
        pushToast(t('已停止 {count} 个后台进程', { count: cleanedCount }), 'info')
      }
    } catch (failure) {
      pushToast(failure instanceof Error ? failure.message : String(failure), 'error')
    } finally {
      setCleaningAll(false)
    }
  }

  const stopAllAction = stoppableBackgroundRuns.length > 0 && conversationId ? (
    <button
      type="button"
      className="btn-ghost"
      aria-label={t('停止全部后台进程')}
      title={t('停止全部后台进程')}
      disabled={!isConnected || cleaningAll}
      onClick={() => void stopAllBackground()}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '2px 6px',
        fontSize: 'var(--text-xs)',
        whiteSpace: 'nowrap',
        flexShrink: 0,
      }}
    >
      <Square size={10} />
      {cleaningAll ? t('正在停止全部…') : t('停止全部')}
    </button>
  ) : undefined

  return (
    <ActivitySection title={title} previewCount={4} action={stopAllAction}>
      {items.map((item) => {
        const stoppable = isStoppableBackgroundRun(item) && Boolean(conversationId)
        const isStopping = Boolean(item.backgroundCommandId && stoppingIds.has(item.backgroundCommandId))
        const row = (
          <ActivityButtonRow key={stoppable ? undefined : item.id} onClick={() => openRun(item)} title={item.detail || item.label}>
            <ActivityIcon>{item.kind === 'automation' ? <CalendarClock size={14} /> : item.kind === 'preview' ? <MonitorPlay size={14} /> : item.kind === 'agent' ? <Layers size={14} /> : <SquareTerminal size={14} />}</ActivityIcon>
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={activityButtonLabelStyle}>{item.label}</span>
              {item.detail ? <span style={activityMetaTextStyle}>{item.detail}</span> : null}
            </span>
            <span style={activityStatusPillStyle(item.status)}>{statusLabel(item.status, t)}</span>
          </ActivityButtonRow>
        )
        if (!stoppable) return row
        return (
          <div key={item.id} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <div style={{ flex: 1, minWidth: 0 }}>{row}</div>
            <button
              type="button"
              className="btn-ghost mc-icon-button"
              aria-label={t('停止后台进程')}
              title={t('停止后台进程')}
              disabled={!isConnected || isStopping || cleaningAll}
              onClick={() => void stopOneBackground(item.backgroundCommandId!)}
              style={{ flexShrink: 0, width: 24, height: 24, padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
            >
              <Square size={11} />
            </button>
          </div>
        )
      })}
    </ActivitySection>
  )
}

const ActivitySourcesSection = ({ items, conversationId }: { items: ActivitySourceItem[]; conversationId: string | null }) => {
  const { t } = useI18n()
  const openWebSource = (item: ActivitySourceItem) => {
    if (!item.url) return
    openWebTarget(item.url)
  }

  return (
    <div id="conversation-sources" tabIndex={-1}>
    <ActivitySection title={t('来源')} previewCount={5} initialExpanded>
      {items.map((item) => {
        const detail = sourceDetail(item, t)
        const body = (
          <>
            <ActivityIcon>
              {item.kind === 'file'
                ? <FileText size={14} />
                : <BrandIcon value={`${item.label} ${item.title || ''} ${item.url || ''}`} websiteUrl={item.url} fallback="web" size={14} />}
            </ActivityIcon>
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={activityButtonLabelStyle}>{item.label}</span>
              {detail ? <span style={activityMetaTextStyle}>{detail}</span> : null}
            </span>
            {item.kind === 'web' && <ChevronRight size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />}
          </>
        )

        return (<div key={item.id}>
          <ActivityButtonRow
            onClick={item.kind === 'file' && item.path
              ? () => useAppStore.getState().openEditorFile(item.path!, item.label)
              : item.kind === 'web' && item.url
                ? () => openWebSource(item)
                : undefined}
            title={item.kind === 'file' ? item.path : item.url}
          >
            {body}
          </ActivityButtonRow>
          {item.messageId && conversationId && <button type="button" className="activity-source-locate" onClick={() => revealConversationMessage(conversationId, item.messageId!)}>{t('在对话中定位')}</button>}
        </div>)
      })}
    </ActivitySection>
    </div>
  )
}

function sourceDetail(item: ActivitySourceItem, tr: Translate): string {
  if (item.kind === 'file') {
    const path = item.path || [item.title, item.label].filter(Boolean).join('/')
    return path ? compactPath(path) : tr('工作区文件')
  }
  if (item.title && item.title !== item.label) return item.title
  if (item.host) return item.host
  if (item.url) {
    try {
      const parsed = new URL(item.url)
      return parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : parsed.hostname
    } catch {
      return item.url
    }
  }
  return ''
}

function compactPath(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length <= 3) return normalized
  return `.../${parts.slice(-3).join('/')}`
}

function outputIcon(item: ActivityOutputItem) {
  if (item.kind === 'image' || item.mediaType?.startsWith('image/')) return Image
  if (item.kind === 'pdf' || item.mediaType === 'application/pdf') return FileType
  if (item.kind === 'code' || item.mediaType?.includes('javascript') || item.mediaType?.includes('typescript') || item.mediaType?.includes('python')) return FileCode2
  if (item.kind === 'file' || item.kind === 'text') return FileText
  return Layers
}

function browserStatusLabel(status: ActivityBrowserItem['status'], tr: Translate): string {
  if (status === 'verified') return tr('正常')
  if (status === 'failed') return tr('失败')
  if (status === 'running') return tr('运行中')
  return tr('空闲')
}

function statusLabel(status: string, tr: Translate): string {
  if (status === 'unknown') return tr('已退出 · 结果未知')
  if (status === 'cleanup_pending') return tr('清理未完成')
  if (status === 'completed') return tr('完成')
  if (status === 'failed') return tr('失败')
  if (status === 'blocked') return tr('受阻')
  if (status === 'partial') return tr('部分完成')
  if (status === 'stalled') return tr('等待输入')
  if (status === 'running') return tr('运行中')
  if (status === 'cancelled') return tr('已取消')
  return tr('信息')
}

// ── Styles ───────────────────────────────────────────────────────

const activityPanelStyle: React.CSSProperties = {
  display: 'grid',
  gap: 7,
  fontFamily: 'var(--font-ui)',
  fontWeight: 'var(--font-ui-weight, 430)',
}

const activityButtonLabelStyle: React.CSSProperties = {
  display: 'block',
  color: 'var(--text-primary)',
  fontSize: 'var(--text-sm)',
  lineHeight: 1.4,
  fontWeight: 'var(--font-ui-weight, 430)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const activityWorkspaceValueStyle: React.CSSProperties = {
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  color: 'var(--text-secondary)',
  fontSize: 'var(--text-sm)',
  fontWeight: 'var(--font-ui-weight, 430)',
}

const activityMetaTextStyle: React.CSSProperties = {
  display: 'block',
  marginTop: 2,
  color: 'var(--text-muted)',
  fontSize: 'var(--text-xs)',
  lineHeight: 1.35,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const activityStatusPillStyle = (status: string): React.CSSProperties => ({
  flexShrink: 0,
  minWidth: 24,
  height: 18,
  padding: '0 6px',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  border: '1px solid var(--border-subtle)',
  borderRadius: 'var(--radius-sm, 8px)',
  fontSize: 'var(--text-xs)',
  fontFamily: 'var(--font-mono)',
  color: status === 'verified'
    ? 'var(--state-success)'
    : status === 'failed'
      ? 'var(--state-danger)'
      : status === 'stalled' || status === 'unknown' || status === 'cleanup_pending'
        ? 'var(--state-warning)'
        : status === 'running'
          ? 'var(--state-info)'
          : 'var(--text-muted)',
  background: 'transparent',
})
