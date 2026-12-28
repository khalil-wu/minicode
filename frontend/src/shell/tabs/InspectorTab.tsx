/**
 * Inspector tab — combines ContextTab (session/workspace/runtime info)
 * and DetailsTab (inspector entries / recent tool calls).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { usePanelMessages } from '../usePanelMessages'
import { ChevronDown, Copy, Database, Download, FolderOpen, GitBranch, TerminalSquare, Trash2, Upload } from '../../lib/icons'
import { isDesktop, revealPath } from '../../desktop/runtime'
import { fetchWorkspaceGitStatus, type WorkspaceGitStatusResponse } from '../../protocol/workspace'
import { useAppStore } from '../../stores'
import { entryMatchesInspectorFocus } from '../../stores/inspector-slice'
import { copyText } from '../../lib/clipboard'
import { saveBlobFile } from '../../lib/save-blob'
import { pushToast } from '../../overlays/ToastContainer'
import { focusInspectorEntry } from '../../chat/inspector-entries'
import type { AgentProgressEntry, ChatMessage, InspectorEntry, ProviderRawMetadata } from '../../stores/types'
import { branchDisplayName, workspaceDisplayName } from '../../lib/workspace-display'
import { hasProviderContainerMetadata, hasProviderRefusalMetadata, providerCacheDiagnosis, providerCacheHitRate, providerContainerSummary, providerCurlSkeleton, providerDuplicateInputSummary, providerInstructionsTransportSummary, providerLargestInputItemsSummary, providerLargestToolsSummary, providerLoopMetricsSummary, providerNativeUsageDetails, providerOutputPhaseCounts, providerOutputSequence, providerPromptCacheDiagnosticSummary, providerPromptLargestSections, providerPromptSectionDeltaSummary, providerPromptSectionSummary, providerRefusalSummary, providerRequestDiff, providerRequestDiffSummary, providerRequestModeSummary, providerResponseLifecycle, providerSafeRequestJson, providerSearchSourcesSummary, providerTimelineEventCounts, providerTimelineRows, providerTimelineSequence, providerTraceDiagnostics, providerTraceExportJson, providerTraceExportJsonl, providerTracePayloadFromExport, providerUsageSummary, sanitizeProviderTraceExportValue } from '../../chat/provider-trace'
import { promptCacheEffectivePromptTokens, promptCacheHitRate, promptCacheOrdinaryInputTokens } from '../../chat/cache-usage'
import { capabilityFeatureEnabled } from '../../protocol/capabilities'
import { fetchReplayExport } from '../../protocol/replay'
import { getWebSocket } from '../../hooks/useWebSocket'
import { InfoCard, InfoRow, SectionLabel, SmallButton } from '../SidebarShared'
import { ToolCallTimeline, buildRunReplayEvents, buildRunReplaySummary, runTimelineExportJsonl, runTimelineReplayJsonl, type RunReplayEvent, type RunReplaySummary } from '../../chat/tool-calls/ToolCallTimeline'
import { getToolCallsFromMessage } from '../../lib/content-blocks'
import { safeJsonParse } from '../../lib/safe-parse'
import { allowDebugMenu } from '../../lib/desktop-debug'
import { commandResultSucceeded, sendClientCommand, sendClientCommandAwaitResult } from '../../protocol/ws-outbox'
import { useI18n, type Translate } from '../../i18n'

type SessionReplayStatus =
  | { kind: 'idle' }
  | { kind: 'no_session' }
  | { kind: 'loading' }
  | { kind: 'copied'; count: number }
  | { kind: 'not_copied' }
  | { kind: 'error'; message: string }

export const InspectorTab = () => (
  allowDebugMenu() ? <InspectorTabContent /> : <DetailsTab traceExportEnabled={false} focusedOnly />
)

const InspectorTabContent = () => {
  const { t } = useI18n()
  const runtimeCapabilities = useAppStore((s) => s.runtimeCapabilities)
  const traceExportEnabled = capabilityFeatureEnabled(runtimeCapabilities, 'agent_trace_export_v1', false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  return (
    <div style={{ display: 'grid', gap: 14, fontFamily: 'var(--font-ui)', fontWeight: 'var(--font-ui-weight, 430)' }}>
      <ContextTab />
      <ControlPlaneSection />
      <RunOverviewSection />
      <button
        type="button"
        aria-expanded={advancedOpen}
        onClick={() => setAdvancedOpen((value) => !value)}
        style={advancedToggleStyle}
      >
        <span style={{ display: 'grid', gap: 2 }}>
          <strong style={{ color: 'var(--text-primary)', fontSize: 'var(--text-sm)', fontWeight: 'var(--fw-medium)' }}>{t('inspector.advancedTitle')}</strong>
          <small style={{ color: 'var(--text-muted)', fontSize: 'var(--text-xs)' }}>{t('inspector.advancedHint')}</small>
        </span>
        <ChevronDown size={16} style={{ transform: advancedOpen ? 'rotate(180deg)' : 'none', transition: 'transform var(--transition-fast)' }} />
      </button>
      {advancedOpen && (
        <section aria-label={t('inspector.advancedTitle')} style={{ display: 'grid', gap: 16 }}>
          <RunTimelineSection traceExportEnabled={traceExportEnabled} />
          <RuntimeMetricsSection />
          <DetailsTab traceExportEnabled={traceExportEnabled} />
        </section>
      )}
    </div>
  )
}

const ControlPlaneSection = () => {
  const { t } = useI18n()
  const tRef = useRef(t)
  tRef.current = t
  const conversationId = useAppStore((state) => state.conversationId)
  const conversations = useAppStore((state) => state.conversations)
  const workingDirectory = useAppStore((state) => state.workingDirectory)
  const isConnected = useAppStore((state) => state.isConnected)
  const hydration = useAppStore((state) => conversationId ? state.conversationHydration[conversationId] : undefined)
  const permissions = useAppStore((state) => conversationId ? state.permissionRulesByConversation[conversationId] : undefined)
  const checkpointCollection = useAppStore((state) => conversationId ? state.checkpointsByConversation[conversationId] : undefined)
  const runCheckpointCollection = useAppStore((state) => conversationId ? state.runCheckpointsByConversation[conversationId] : undefined)
  const resume = useAppStore((state) => conversationId ? state.checkpointResumeByConversation[conversationId] : undefined)
  const guidelineReload = useAppStore((state) => conversationId ? state.guidelineReloadsByConversation[conversationId] : undefined)
  const recentWorkspaces = useAppStore((state) => state.recentWorkspaces)
  const conversation = conversations.find((item) => item.id === conversationId)
  const workspaceRoot = conversation?.executionCwd || conversation?.worktreePath || conversation?.workspaceRoot || workingDirectory
  const [controlPlaneRefreshError, setControlPlaneRefreshError] = useState<string | null>(null)
  const [controlPlaneErrorKind, setControlPlaneErrorKind] = useState<'disconnected' | 'rules_failed' | null>(null)
  const [isRefreshingControlPlane, setIsRefreshingControlPlane] = useState(false)
  const refreshRequestRef = useRef(0)

  const refreshControlPlane = useCallback(async (silent: boolean) => {
    if (!isConnected || !conversationId || !workspaceRoot) return
    const requestId = ++refreshRequestRef.current
    setControlPlaneRefreshError(null)
    setControlPlaneErrorKind(null)
    setIsRefreshingControlPlane(true)

    const checkpointListSent = sendClientCommand({
      type: 'checkpoint.list',
      conversation_id: conversationId,
      workspace_root: workspaceRoot,
      limit: 50,
    }, { silent })
    const runCheckpointListSent = sendClientCommand({
      type: 'checkpoint.run.list',
      conversation_id: conversationId,
      workspace_root: workspaceRoot,
    }, { silent })

    try {
      if (!checkpointListSent || !runCheckpointListSent) {
        if (refreshRequestRef.current === requestId) setControlPlaneErrorKind('disconnected')
        throw new Error(tRef.current('inspector.control.disconnectedError'))
      }
      const permissionResult = await sendClientCommandAwaitResult({
        type: 'conversation.permission.rules.list',
        conversation_id: conversationId,
        source: 'frontend.inspector',
      }, 'permissions.rules.list', { silent })
      const resultConversationId = String(permissionResult.data?.conversation_id || '').trim()
      const hasRulesPayload = Boolean(
        permissionResult.data?.rules
        && typeof permissionResult.data.rules === 'object'
        && !Array.isArray(permissionResult.data.rules),
      )
      if (!commandResultSucceeded(permissionResult) || resultConversationId !== conversationId || !hasRulesPayload) {
        if (permissionResult.message) {
          throw new Error(permissionResult.message)
        }
        if (refreshRequestRef.current === requestId) setControlPlaneErrorKind('rules_failed')
        throw new Error(tRef.current('inspector.control.rulesLoadFailed'))
      }
    } catch (error) {
      if (refreshRequestRef.current === requestId) {
        setControlPlaneRefreshError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (refreshRequestRef.current === requestId) setIsRefreshingControlPlane(false)
    }
  }, [conversationId, isConnected, workspaceRoot])

  useEffect(() => {
    if (!isConnected || !conversationId || !workspaceRoot) {
      refreshRequestRef.current += 1
      setIsRefreshingControlPlane(false)
      setControlPlaneRefreshError(null)
      setControlPlaneErrorKind(null)
      return
    }
    void refreshControlPlane(true)
  }, [conversationId, isConnected, refreshControlPlane, workspaceRoot])

  if (!conversationId && recentWorkspaces.length === 0) return null
  const latestCheckpoints = checkpointCollection?.checkpoints.slice(0, 3) ?? []
  const permissionPatterns = [
    ...(permissions?.sessionDeny ?? []).map((rule) => rule.pattern).filter(Boolean),
    ...(permissions?.sessionOverrides ?? []).map((rule) => `${rule.pattern}: ${rule.level}`).filter(Boolean),
  ]
  const displayControlPlaneError =
    controlPlaneErrorKind === 'disconnected'
      ? t('inspector.control.disconnectedError')
      : controlPlaneErrorKind === 'rules_failed'
        ? t('inspector.control.rulesLoadFailed')
        : controlPlaneRefreshError

  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <div style={sectionHeaderWithActionsStyle}>
        <SectionLabel label={t('inspector.control.section')} />
        {conversationId && workspaceRoot && (
          <SmallButton
            icon={<Database size={14} />}
            label={isRefreshingControlPlane ? t('inspector.control.refreshing') : t('inspector.control.refreshCheckpoints')}
            onClick={() => void refreshControlPlane(false)}
            disabled={!isConnected || isRefreshingControlPlane}
          />
        )}
      </div>
      <InfoCard>
        {!isConnected && conversationId && workspaceRoot && (
          <InfoRow label={t('inspector.control.label')} value={t('inspector.control.offline')} tone="warning" />
        )}
        {isConnected && isRefreshingControlPlane && (
          <InfoRow label={t('inspector.control.label')} value={t('inspector.control.loading')} tone="accent" />
        )}
        {displayControlPlaneError && (
          <InfoRow
            label={t('inspector.control.label')}
            value={t('inspector.control.refreshFailed', { error: displayControlPlaneError })}
            title={displayControlPlaneError}
            tone="warning"
          />
        )}
        {hydration && (
          <InfoRow
            label={t('inspector.control.sessionRestore')}
            value={hydration.isHydrating
              ? t('inspector.control.hydrating')
              : t('inspector.control.hydrated', { time: new Date(hydration.updatedAt).toLocaleTimeString() })}
            tone={hydration.isHydrating ? 'accent' : 'muted'}
          />
        )}
        {permissions && (
          <>
            <InfoRow label={t('inspector.control.permissionMode')} value={`${permissions.mode} · ${permissions.contextSource}`} mono />
            <InfoRow
              label={t('inspector.control.permissionRules')}
              value={t('inspector.control.permissionSummary', {
                sessionDeny: permissions.sessionDeny.length,
                sessionOverrides: permissions.sessionOverrides.length,
                systemDeny: permissions.systemDeny.length,
                sessionPromptRules: permissions.sessionPromptRules.length,
              })}
              tone={permissions.sessionDeny.length + permissions.systemDeny.length > 0 ? 'warning' : 'muted'}
              title={permissionPatterns.join('\n') || undefined}
            />
          </>
        )}
        {guidelineReload && (
          <InfoRow
            label={t('inspector.control.projectInstructions')}
            value={t('inspector.control.reloadedNextTurn', {
              source: guidelineReload.path || t('inspector.control.instructionSource'),
              time: new Date(guidelineReload.updatedAt).toLocaleTimeString(),
            })}
            tone="accent"
            mono
          />
        )}
        <InfoRow
          label={t('inspector.control.fileCheckpoints')}
          value={checkpointCollection
            ? t('inspector.control.fileCheckpointsValue', {
                count: checkpointCollection.checkpoints.length,
                time: new Date(checkpointCollection.updatedAt).toLocaleTimeString(),
              })
            : t('inspector.control.notRead')}
          tone={checkpointCollection?.checkpoints.length ? 'accent' : 'muted'}
        />
        {latestCheckpoints.map((checkpoint) => (
          <InfoRow
            key={checkpoint.id}
            label={checkpoint.toolName || t('inspector.control.writeProtect')}
            value={t('inspector.control.checkpointPaths', {
              count: checkpoint.paths.length,
              paths: checkpoint.paths.slice(0, 2).join(', ') || t('inspector.control.noPaths'),
              time: new Date(checkpoint.createdAt).toLocaleTimeString(),
            })}
            title={`${checkpoint.id}\n${checkpoint.paths.join('\n')}`}
            mono
          />
        ))}
        {runCheckpointCollection && (
          <InfoRow
            label={t('inspector.control.runCheckpoints')}
            value={t('inspector.control.runCheckpointsValue', {
              checkpoints: runCheckpointCollection.checkpoints.length,
              runs: runCheckpointCollection.runs.length,
              subagents: runCheckpointCollection.subagents.length,
            })}
          />
        )}
        {resume && (
          <InfoRow
            label={t('inspector.control.lastResume')}
            value={resume.resumed
              ? t('inspector.control.resumeSummary', {
                  runId: resume.checkpointRunId || t('inspector.control.unknownRun'),
                  iteration: resume.iteration ?? 0,
                  reasonSuffix: resume.stoppedReason ? t('inspector.control.resumeReasonSuffix', { reason: resume.stoppedReason }) : '',
                })
              : resume.message || t('inspector.control.noResumableRun')}
            tone={resume.resumed ? 'accent' : 'muted'}
          />
        )}
        {recentWorkspaces.length > 0 && (
          <InfoRow label={t('inspector.control.recentWorkspaces')} value={t('inspector.control.recordedCount', { count: recentWorkspaces.length })} />
        )}
      </InfoCard>
    </div>
  )
}

const RunOverviewSection = () => {
  const { t } = useI18n()
  const messages = usePanelMessages()
  const agentProgress = useAppStore((s) => s.agentProgress)
  const replayEvents = useMemo(() => buildRunReplayEvents(messages, agentProgress), [messages, agentProgress])
  const summary = useMemo(() => buildRunReplaySummary(replayEvents), [replayEvents])
  const status = summary.outcome === 'needs_attention'
    ? t('inspector.run.needsAttention', { count: summary.failedOrBlocked })
    : summary.outcome === 'running'
      ? t('inspector.run.runningCount', { count: summary.running })
      : summary.outcome === 'pending'
        ? t('inspector.run.pendingCount', { count: summary.pending })
        : summary.outcome === 'completed'
          ? t('inspector.run.completed')
          : t('inspector.run.notStarted')
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <SectionLabel label={t('inspector.run.section')} />
      <InfoCard>
        <InfoRow label={t('inspector.run.status')} value={status} tone={summary.outcome === 'needs_attention' ? 'warning' : summary.outcome === 'running' ? 'accent' : 'muted'} />
        {replayEvents.length > 0 && <InfoRow label={t('inspector.run.activity')} value={t('inspector.run.eventCount', { count: replayEvents.length })} />}
        {summary.spanMs != null && <InfoRow label={t('inspector.run.duration')} value={t('inspector.run.seconds', { seconds: (summary.spanMs / 1000).toFixed(1) })} mono />}
      </InfoCard>
    </div>
  )
}

const RunTimelineSection = ({ traceExportEnabled }: { traceExportEnabled: boolean }) => {
  const { t } = useI18n()
  const tRef = useRef(t)
  tRef.current = t
  const messages = usePanelMessages()
  const agentProgress = useAppStore((s) => s.agentProgress)
  const conversationId = useAppStore((s) => s.conversationId)
  const [expanded, setExpanded] = useState(false)
  const [sessionReplayStatus, setSessionReplayStatus] = useState<SessionReplayStatus>({ kind: 'idle' })
  const replayEvents = useMemo(() => buildRunReplayEvents(messages, agentProgress), [messages, agentProgress])
  const replaySummary = useMemo(() => buildRunReplaySummary(replayEvents), [messages, agentProgress])
  const exportJsonl = () => runTimelineExportJsonl(messages, agentProgress)
  const replayJsonl = () => runTimelineReplayJsonl(messages, agentProgress)
  const copySessionReplay = async () => {
    const sessionId = getWebSocket()?.sessionId
    if (!sessionId) {
      setSessionReplayStatus({ kind: 'no_session' })
      return
    }
    setSessionReplayStatus({ kind: 'loading' })
    try {
      const payload = await fetchReplayExport({ sessionId, conversationId, limit: 500 })
      if (await copyText(JSON.stringify(payload, null, 2), tRef.current('inspector.timelineSection.sessionName'))) {
        setSessionReplayStatus({ kind: 'copied', count: payload.event_count })
      } else {
        setSessionReplayStatus({ kind: 'not_copied' })
      }
    } catch (error) {
      setSessionReplayStatus({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
    }
  }
  const sessionReplayStatusText =
    sessionReplayStatus.kind === 'no_session'
      ? t('inspector.timelineSection.noActiveSession')
      : sessionReplayStatus.kind === 'loading'
        ? t('inspector.timelineSection.loadingSession')
        : sessionReplayStatus.kind === 'copied'
          ? t('inspector.timelineSection.copiedSessionEvents', { count: sessionReplayStatus.count })
          : sessionReplayStatus.kind === 'not_copied'
            ? t('inspector.timelineSection.sessionCopyFailed')
            : sessionReplayStatus.kind === 'error'
              ? sessionReplayStatus.message
              : ''
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <div style={sectionHeaderWithActionsStyle}>
        <SectionLabel label={t('inspector.timelineSection.section')} />
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <SmallButton
            icon={<TerminalSquare size={14} />}
            label={expanded ? t('inspector.timelineSection.collapse') : t('inspector.timelineSection.expand')}
            onClick={() => setExpanded((value) => !value)}
          />
        {traceExportEnabled && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <SmallButton icon={<Copy size={14} />} label={t('inspector.timelineSection.copyJsonl')} onClick={() => void copyText(exportJsonl(), 'JSONL', t('inspector.timelineSection.copiedJsonl'))} />
            <SmallButton icon={<Download size={14} />} label={t('inspector.timelineSection.downloadJsonl')} onClick={() => downloadText('minicode-run-timeline.jsonl', exportJsonl(), 'application/x-ndjson')} />
            <SmallButton icon={<Copy size={14} />} label={t('inspector.timelineSection.copyReplay')} onClick={() => void copyText(replayJsonl(), t('inspector.timelineSection.replayName'), t('inspector.timelineSection.copiedReplay'))} />
            <SmallButton icon={<Download size={14} />} label={t('inspector.timelineSection.downloadReplay')} onClick={() => downloadText('minicode-run-replay.jsonl', replayJsonl(), 'application/x-ndjson')} />
            <SmallButton icon={<Copy size={14} />} label={t('inspector.timelineSection.copySessionReplay')} onClick={() => void copySessionReplay()} />
          </div>
        )}
        </div>
      </div>
      {traceExportEnabled && sessionReplayStatusText && <div style={sessionReplayStatusStyle}>{sessionReplayStatusText}</div>}
      <InfoCard>
        <InfoRow label={t('inspector.timelineSection.eventsLabel')} value={replayEvents.length === 0 ? t('inspector.timelineSection.noEvents') : t('inspector.run.eventCount', { count: replayEvents.length })} mono />
        <InfoRow label={t('inspector.run.status')} value={replaySummary.outcome === 'needs_attention' ? t('inspector.run.needsAttention', { count: replaySummary.failedOrBlocked }) : replaySummary.outcome === 'running' ? t('inspector.run.runningCount', { count: replaySummary.running }) : replaySummary.outcome === 'pending' ? t('inspector.run.pendingCount', { count: replaySummary.pending }) : replaySummary.outcome === 'completed' ? t('inspector.run.completed') : t('inspector.run.idle')} tone={replaySummary.outcome === 'needs_attention' ? 'warning' : replaySummary.outcome === 'running' ? 'accent' : 'muted'} />
        <InfoRow label={t('inspector.run.duration')} value={replaySummary.spanMs == null ? '—' : t('inspector.run.seconds', { seconds: (replaySummary.spanMs / 1000).toFixed(1) })} mono />
      </InfoCard>
      {expanded && (
        <div style={timelineShellStyle}>
          <ToolCallTimeline limit={40} />
        </div>
      )}
      {expanded && traceExportEnabled && replayEvents.length > 0 && (
        <ReplayPreview events={replayEvents} summary={replaySummary} />
      )}
    </div>
  )
}

const ReplayPreview = ({ events, summary }: { events: RunReplayEvent[]; summary: RunReplaySummary }) => {
  const { t } = useI18n()
  const visibleEvents = events.slice(0, 8)
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <SectionLabel label={t('inspector.replay.section')} />
      <InfoCard>
        <InfoRow label={t('inspector.timelineSection.eventsLabel')} value={t('inspector.replay.replayableCount', { count: summary.events })} mono />
        <InfoRow label={t('inspector.replay.coverage')} value={t('inspector.replay.coverageValue', { percent: summary.coveragePercent, phases: summary.phases.join(', ') || t('inspector.replay.noPhases') })} tone={summary.coveragePercent >= 95 ? 'accent' : 'warning'} mono />
        <InfoRow label={t('inspector.replay.outcome')} value={replayOutcomeLabel(summary, t)} tone={summary.outcome === 'needs_attention' ? 'warning' : summary.outcome === 'completed' ? 'accent' : 'muted'} />
        <InfoRow label={t('inspector.run.duration')} value={summary.spanMs == null ? '—' : t('inspector.run.seconds', { seconds: (summary.spanMs / 1000).toFixed(2) })} mono />
      </InfoCard>
      <div style={replayListStyle}>
        {visibleEvents.map((event) => (
          <div key={event.seq} style={replayRowStyle(event.status)}>
            <span style={replaySeqStyle}>#{event.seq}</span>
            <span style={replayEventStyle}>{event.event}</span>
            <span style={replayLabelStyle} title={event.summary || event.label}>{event.label}</span>
            <span style={replayDurationStyle}>{event.duration_ms == null ? 'open' : `${event.duration_ms}ms`}</span>
          </div>
        ))}
        {events.length > visibleEvents.length && (
          <div style={replayMoreStyle}>{t('inspector.replay.moreEvents', { count: events.length - visibleEvents.length })}</div>
        )}
      </div>
    </div>
  )
}

// ── Context Tab ────────────────────────────────────────────────

const ContextTab = () => {
  const { t } = useI18n()
  const conversationId = useAppStore((s) => s.conversationId)
  const conversations = useAppStore((s) => s.conversations)
  const workingDirectory = useAppStore((s) => s.workingDirectory)
  const workspaceGit = useAppStore((s) => s.workspaceGit)
  const contextUsage = useAppStore((s) => s.contextUsage)
  const terminalSessions = useAppStore((s) => s.terminalSessions)
  const activeEditorPath = useAppStore((s) => s.activeEditorPath)

  const [gitStatus, setGitStatus] = useState<WorkspaceGitStatusResponse | null>(null)
  const [gitLoading, setGitLoading] = useState(false)
  const [gitError, setGitError] = useState<string | null>(null)
  const gitRequestRef = useRef(0)

  const conversation = conversations.find((c) => c.id === conversationId)
  const workspacePath = conversation?.executionCwd || conversation?.worktreePath || conversation?.workspaceRoot || workingDirectory || workspaceGit?.currentPath || ''
  const rawBranch = conversation?.gitBranch || workspaceGit?.branch || ''
  const hasWorkspacePath = Boolean(workspacePath.trim())
  const displayWorkspace = workspaceDisplayName(workspacePath, t('inspector.context.thisComputer'))
  const displayBranch = branchDisplayName(rawBranch)
  const contextPercent = contextUsage && contextUsage.limit > 0 ? Math.round((contextUsage.used / contextUsage.limit) * 100) : null
  const contextLedger = contextUsage?.ledger
  const visibleLedgerEntries = contextLedger?.entries.filter((entry) =>
    entry.estimated_tokens > 0 || entry.item_count > 0 || entry.source_count > 0
  ) ?? []
  const changedCount = gitStatus ? new Set([...gitStatus.modified, ...gitStatus.staged, ...gitStatus.untracked]).size : null
  const hasSessionRows = Boolean(conversationId)
  const hasWorkspaceRows = hasWorkspacePath
  const hasRuntimeRows =
    contextPercent != null ||
    Boolean(contextUsage?.compactedAt) ||
    terminalSessions.length > 0 ||
    Boolean(activeEditorPath)

  const refreshGitStatus = () => {
    const requestId = ++gitRequestRef.current
    setGitLoading(true)
    setGitError(null)
    fetchWorkspaceGitStatus(workspacePath)
      .then((result) => {
        if (requestId === gitRequestRef.current) setGitStatus(result)
      })
      .catch((error) => {
        if (requestId !== gitRequestRef.current) return
        setGitStatus(null)
        setGitError(error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (requestId === gitRequestRef.current) setGitLoading(false)
      })
  }

  useEffect(() => {
    setGitStatus(null)
    if (!hasWorkspacePath) {
      setGitStatus(null)
      setGitError(null)
      setGitLoading(false)
      return
    }
    refreshGitStatus()
    return () => { gitRequestRef.current += 1 }
  }, [workspacePath, hasWorkspacePath])

  if (!hasSessionRows && !hasWorkspaceRows && !hasRuntimeRows) return null

  return (
    <div style={{ display: 'grid', gap: 10 }}>
      {hasSessionRows && (
        <>
          <SectionLabel label={t('inspector.context.session')} />
          <InfoCard>
            <InfoRow label={t('inspector.context.task')} value={conversation?.title || conversationId || t('inspector.context.unnamed')} />
            {hasWorkspacePath && (
              <InfoRow
                label={t('inspector.context.workspaceMode')}
                value={conversation?.gitIsolated || workspaceGit?.isWorktree ? t('inspector.context.isolatedWorkspace') : t('inspector.context.sharedWorkspace')}
                tone={conversation?.gitIsolated || workspaceGit?.isWorktree ? 'accent' : 'muted'}
              />
            )}
            {displayBranch && <InfoRow label={t('inspector.context.branch')} value={displayBranch} mono />}
          </InfoCard>
        </>
      )}
      {hasWorkspaceRows && (
        <>
          <SectionLabel label={t('inspector.context.workspace')} />
          <InfoCard>
            <InfoRow label={t('inspector.context.location')} value={displayWorkspace} mono />
            <InfoRow
              label={t('inspector.context.changes')}
              value={gitLoading ? t('inspector.context.checking') : gitError ? t('inspector.context.unavailable') : changedCount == null ? t('inspector.context.unknown') : changedCount === 0 ? t('inspector.context.noChanges') : t('inspector.context.changeCount', { count: changedCount })}
              tone={gitError || (changedCount && changedCount > 0) ? 'warning' : 'muted'}
            />
            {gitError && (
              <div style={{ color: 'var(--state-warning)', background: 'color-mix(in oklch, var(--state-warning) 9%, transparent)', border: '1px solid color-mix(in oklch, var(--state-warning) 32%, transparent)', borderRadius: 'var(--radius-sm, 4px)', padding: '6px 8px', fontSize: 'var(--text-xs)', lineHeight: 1.4 }}>
                {t('inspector.context.gitReadError', { error: gitError })}
              </div>
            )}
            <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
              <SmallButton icon={<FolderOpen size={14} />} label={t('inspector.context.openLocation')} disabled={!isDesktop()} onClick={() => void revealPath(workspacePath)} />
              <SmallButton icon={<Copy size={14} />} label={t('inspector.context.copyPath')} onClick={() => void copyText(workspacePath, t('inspector.context.pathLabel'), t('inspector.context.copiedPath'))} />
              <SmallButton icon={<GitBranch size={14} />} label={t('inspector.context.refresh')} onClick={refreshGitStatus} disabled={gitLoading} />
            </div>
          </InfoCard>
        </>
      )}
      {hasRuntimeRows && (
        <>
          <SectionLabel label={t('inspector.context.runtimeEnv')} />
          <InfoCard>
            {contextPercent != null && (
              <InfoRow label={t('inspector.context.contextLabel')} value={`${contextPercent}% (${contextUsage?.used}/${contextUsage?.limit})`} tone={contextPercent >= 85 ? 'warning' : 'muted'} />
            )}
            {contextUsage?.compactedAt && (
              <InfoRow
                label={t('inspector.context.lastCompaction')}
                value={t('inspector.context.compactionValue', {
                  time: new Date(contextUsage.compactedAt).toLocaleTimeString(),
                  summary: contextUsage.compactSummary || t('inspector.context.completed'),
                })}
                tone="accent"
              />
            )}
            {terminalSessions.length > 0 && <InfoRow label={t('inspector.context.terminal')} value={String(terminalSessions.length)} />}
            {activeEditorPath && <InfoRow label={t('inspector.context.editor')} value={activeEditorPath} mono />}
            {terminalSessions.length > 0 && (
              <SmallButton icon={<TerminalSquare size={14} />} label={t('inspector.context.openTerminal')} onClick={() => useAppStore.getState().openBottomTab('terminal')} />
            )}
          </InfoCard>
        </>
      )}
      {contextLedger && (
        <>
          <SectionLabel label={t('inspector.context.usageSection')} />
          <InfoCard>
            <InfoRow label={t('inspector.context.estimated')} value={t('inspector.context.tokenCount', { tokens: formatNumber(contextLedger.estimated_tokens) })} mono />
            <InfoRow label={t('inspector.context.actual')} value={t('inspector.context.tokenCount', { tokens: formatNumber(contextLedger.actual_tokens) })} mono />
            <InfoRow label={t('inspector.context.compactions')} value={String(contextLedger.compaction_count)} mono />
            <InfoRow
              label={t('inspector.context.nativeAttachments')}
              value={t('inspector.context.tokensAndItems', {
                tokens: formatNumber(contextLedger.native_attachment_tokens),
                count: contextLedger.native_attachment_count,
              })}
              mono
              tone={contextLedger.native_attachment_count > 0 ? 'accent' : 'muted'}
            />
            {visibleLedgerEntries.map((entry) => (
              <InfoRow
                key={entry.category}
                label={localizedLedgerLabel(entry.label, t)}
                value={t('inspector.context.ledgerValue', {
                  tokens: formatNumber(entry.estimated_tokens),
                  items: entry.item_count,
                  sources: entry.source_count,
                })}
                mono
                title={entry.sources.length > 0 ? entry.sources.join(', ') : undefined}
              />
            ))}
          </InfoCard>
        </>
      )}
    </div>
  )
}

// ── Details Tab ────────────────────────────────────────────────

const MAX_TRACE_JSONL_BYTES = 25 * 1024 * 1024
const INSPECTOR_PAGE_SIZE = 20

const entryMatchesOwnerConversation = (entry: InspectorEntry, activeConversationId: string | null): boolean => (
  (entry.conversationId ?? '').trim() === (activeConversationId ?? '').trim()
)

const RuntimeMetricsSection = () => {
  const { t } = useI18n()
  const messages = usePanelMessages()
  const agentProgress = useAppStore((s) => s.agentProgress)
  const inspectorEntries = useAppStore((s) => s.inspectorEntries)
  const conversationId = useAppStore((s) => s.conversationId)
  const cacheEntries = useMemo(() => inspectorEntries.filter((entry) =>
    entryMatchesOwnerConversation(entry, conversationId) && isCacheMetricEntry(entry)), [inspectorEntries, conversationId])
  const summary = useMemo(
    () => buildRuntimeMetricSummary(messages, agentProgress, cacheEntries),
    [messages, agentProgress, cacheEntries],
  )
  if (!summary.hasSignals) return null
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <SectionLabel label={t('inspector.metrics.section')} />
      <InfoCard>
        <InfoRow label={t('inspector.metrics.ttft')} value={formatMaybeMs(summary.ttftMs)} mono tone={metricTone(summary.ttftMs, 2500)} />
        <InfoRow label={t('inspector.metrics.toolStart')} value={formatMaybeMs(summary.avgToolStartLatencyMs)} mono tone={metricTone(summary.avgToolStartLatencyMs, 500)} />
        <InfoRow label={t('inspector.metrics.toolExec')} value={formatMaybeMs(summary.avgToolExecMs)} mono />
        <InfoRow label={t('inspector.metrics.cacheSaved')} value={`${formatNumber(summary.cacheSavedMs)} ms${summary.cacheHitRate == null ? '' : t('inspector.metrics.cacheHitSuffix', { rate: summary.cacheHitRate })}`} mono tone={summary.cacheSavedMs > 0 ? 'accent' : 'muted'} />
        <InfoRow label={t('inspector.metrics.batch')} value={summary.batchedGroups > 0 ? t('inspector.metrics.batchedValue', { tools: summary.batchedTools, groups: summary.batchedGroups }) : t('inspector.metrics.unbatched')} tone={summary.batchedGroups > 0 ? 'accent' : 'muted'} />
        <InfoRow label={t('inspector.metrics.coordination')} value={coordinationMetricLabel(summary, t)} tone={summary.subagentSignals > 0 ? 'accent' : 'muted'} />
        <InfoRow label={t('inspector.metrics.prefetch')} value={summary.prefetchSignals > 0 ? t('inspector.metrics.prefetchSignals', { count: summary.prefetchSignals }) : t('inspector.metrics.noPrefetch')} tone={summary.prefetchSignals > 0 ? 'accent' : 'muted'} />
        <InfoRow label={t('inspector.metrics.stall')} value={summary.stallSignals > 0 ? t('inspector.metrics.signalCount', { count: summary.stallSignals }) : t('inspector.metrics.none')} tone={summary.stallSignals > 0 ? 'warning' : 'muted'} />
        <InfoRow label={t('inspector.metrics.recovery')} value={summary.recoveryTotal > 0 ? t('inspector.metrics.recoverySuccess', { succeeded: summary.recoverySucceeded, total: summary.recoveryTotal }) : t('inspector.metrics.noRecovery')} tone={summary.recoveryTotal > summary.recoverySucceeded ? 'warning' : summary.recoveryTotal > 0 ? 'accent' : 'muted'} />
        <InfoRow label={t('inspector.metrics.approvalWait')} value={summary.approvalSignals > 0 ? t('inspector.metrics.timesCount', { count: summary.approvalSignals }) : t('inspector.metrics.none')} tone={summary.approvalSignals > 0 ? 'warning' : 'muted'} />
        <InfoRow label={t('inspector.metrics.traceCompleteness')} value={summary.traceCompleteness == null ? '—' : t('inspector.metrics.timedPercent', { percent: summary.traceCompleteness })} tone={summary.traceCompleteness != null && summary.traceCompleteness < 95 ? 'warning' : 'muted'} />
      </InfoCard>
    </div>
  )
}

const DetailsTab = ({ traceExportEnabled, focusedOnly = false }: { traceExportEnabled: boolean; focusedOnly?: boolean }) => {
  const { t } = useI18n()
  const allLiveEntries = useAppStore((s) => s.inspectorEntries)
  const messages = usePanelMessages()
  const conversationId = useAppStore((s) => s.conversationId)
  const liveEntries = useMemo(() => allLiveEntries.filter((entry) => !entry.conversationId || entry.conversationId === conversationId), [allLiveEntries, conversationId])
  // Hydration restores canonical records, not transient Inspector events.
  // Make their complete protocol data inspectable here after a reload too;
  // ordinary transcript disclosure is reserved for task evidence.
  const inspectorEntries = useMemo(() => {
    const liveToolIds = new Set(liveEntries.filter((entry) => entry.targetKind === 'tool_call').map((entry) => entry.targetId))
    const restored: InspectorEntry[] = messages.flatMap((message) => getToolCallsFromMessage(message)
      .filter((record) => !liveToolIds.has(record.id))
      .map((record) => ({
        targetKind: 'tool_call' as const,
        targetId: record.id,
        conversationId: conversationId || undefined,
        timestamp: record.finishedAt ?? record.startedAt,
        payload: { event: 'transcript.tool', conversation_id: conversationId, message_id: message.id, record },
      })))
    return [...restored, ...liveEntries]
  }, [messages, liveEntries, conversationId])
  const inspectorFocus = useAppStore((s) => s.inspectorFocus)
  const addInspectorEntries = useAppStore((s) => s.addInspectorEntries)
  const clearInspector = useAppStore((s) => s.clearInspector)
  const [filter, setFilter] = useState<'all' | 'provider' | 'tool' | 'cache' | 'usage'>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [visibleLimit, setVisibleLimit] = useState(INSPECTOR_PAGE_SIZE)
  const importRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    setVisibleLimit(INSPECTOR_PAGE_SIZE)
  }, [filter, searchQuery, conversationId])
  const focusedEntry = useMemo(
    () => inspectorFocus
      ? inspectorEntries.find((e) => entryMatchesInspectorFocus(e, inspectorFocus, conversationId))
      : null,
    [inspectorEntries, inspectorFocus, conversationId],
  )
  const providerEntries = useMemo(() => inspectorEntries.filter((entry) => entryMatchesOwnerConversation(entry, conversationId) && isProviderTraceEntry(entry)), [inspectorEntries, conversationId])
  const cacheEntries = useMemo(() => inspectorEntries.filter((entry) => entryMatchesOwnerConversation(entry, conversationId) && isCacheMetricEntry(entry)), [inspectorEntries, conversationId])
  const providerRaws = useMemo(() => providerEntries.map((entry) => providerRawFromPayload(entry.payload)), [providerEntries])
  const visibleEntries = useMemo(() => {
    const normalizedSearch = searchQuery.trim().toLowerCase()
    return inspectorEntries.filter((entry) => {
      if (filter === 'provider' && !isProviderTraceEntry(entry)) return false
      if (filter === 'tool' && entry.targetKind !== 'tool_call') return false
      if (filter === 'cache' && entry.targetKind !== 'cache') return false
      if (filter === 'usage' && !(isProviderTraceEntry(entry) || entry.targetKind === 'budget' || entry.targetKind === 'cache')) return false
      if (!normalizedSearch) return true
      const rowText = [
        entry.targetKind,
        entry.targetId,
        entry.targetKind === 'provider' ? providerEntryRowLabel(entry) : '',
        entry.targetKind === 'cache' ? cacheMetricRowLabel(entry) : '',
        JSON.stringify(entry.payload),
      ].join(' ').toLowerCase()
      return rowText.includes(normalizedSearch)
    })
  }, [filter, inspectorEntries, searchQuery])
  const reversedEntries = useMemo(() => [...visibleEntries].reverse(), [visibleEntries])
  const pagedEntries = useMemo(() => reversedEntries.slice(0, visibleLimit), [reversedEntries, visibleLimit])
  const remainingEntries = Math.max(0, reversedEntries.length - pagedEntries.length)
  const usageTotals = useAppStore((s) => s.usageTotals)
  const sessionCacheHit = useMemo(() => promptCacheHitRate(usageTotals), [usageTotals])

  const importProviderTraceJsonl = async (file: File | undefined) => {
    if (!file) return
    if (typeof file.size === 'number' && file.size > MAX_TRACE_JSONL_BYTES) {
      pushToast(t('JSONL 文件过大（上限 {limit} MB），无法导入', { limit: 25 }), 'error')
      return
    }
    const ownerConversationId = conversationId
    const text = await file.text()
    const baseTimestamp = Date.now()
    const importedEntries: InspectorEntry[] = []
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const payload = providerTracePayloadFromExport(safeJsonParse<unknown>(trimmed, null))
        if (!payload) continue
        importedEntries.push({
          targetKind: 'provider',
          targetId: `imported-provider-${baseTimestamp}-${index}`,
          conversationId: ownerConversationId || undefined,
          payload,
          timestamp: baseTimestamp + index,
        })
      } catch {
        // Ignore malformed lines so partial JSONL exports can still be inspected.
      }
    }
    if (importedEntries.length === 0) {
      pushToast(t('未在 JSONL 文件中找到有效的 Provider 调用记录'), 'warning')
      return
    }
    addInspectorEntries(importedEntries)
    pushToast(t('已导入 {count} 条 Provider 调用记录', { count: importedEntries.length }), 'info')
    if (useAppStore.getState().conversationId === ownerConversationId) setFilter('provider')
  }

  const focusedDetails = focusedEntry && (isProviderTraceEntry(focusedEntry)
    ? <ProviderTraceDetails entry={focusedEntry} previous={previousProviderEntry(providerEntries, focusedEntry)} traceExportEnabled={traceExportEnabled} />
    : focusedEntry.targetKind === 'cache' ? <CacheMetricDetails entry={focusedEntry} />
    : isPermissionDecisionEntry(focusedEntry) ? <PermissionDecisionDetails entry={focusedEntry} />
    : <pre style={jsonBlockStyle}>{JSON.stringify(focusedEntry.payload, null, 2)}</pre>)
  if (focusedOnly) {
    return focusedDetails || (
      <InfoCard>
        <InfoRow label={t('inspector.details.records')} value={t('inspector.details.noRecords')} />
      </InfoCard>
    )
  }

  const filterLabels = {
    all: t('inspector.details.filter.all'),
    provider: t('inspector.details.filter.provider'),
    tool: t('inspector.details.filter.tool'),
    cache: t('inspector.details.filter.cache'),
    usage: t('inspector.details.filter.usage'),
  } as const

  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <input
        ref={importRef}
        type="file"
        accept=".jsonl,.json,application/json,application/x-ndjson"
        style={{ display: 'none' }}
        onChange={(event) => {
          void importProviderTraceJsonl(event.target.files?.[0])
          event.target.value = ''
        }}
      />
      <SectionLabel label={t('inspector.details.section')} />
      {!focusedEntry && inspectorEntries.length === 0 && (
        <InfoCard>
          <InfoRow label={t('inspector.details.records')} value={t('inspector.details.noRecords')} />
          <SmallButton icon={<Upload size={14} />} label={t('inspector.details.importJsonl')} onClick={() => importRef.current?.click()} />
        </InfoCard>
      )}
      {(focusedEntry || inspectorEntries.length > 0) && (
        <>
          {providerEntries.length > 0 && (
            <InfoCard>
              <InfoRow label={t('inspector.details.modelCalls')} value={t('inspector.metrics.timesCount', { count: providerEntries.length })} />
              <InfoRow label={t('inspector.details.meteredTurns')} value={t('inspector.details.turnsCount', { count: usageTotals.turns })} />
              <InfoRow label={t('inspector.details.tokens')} value={t('inspector.details.tokensValue', { input: formatNumber(usageTotals.input), output: formatNumber(usageTotals.output) })} mono />
              <InfoRow label={t('inspector.details.prompt')} value={t('inspector.details.promptValue', { ordinary: formatNumber(promptCacheOrdinaryInputTokens(usageTotals)), read: formatNumber(usageTotals.cacheRead), write: formatNumber(usageTotals.cacheWrite), total: formatNumber(promptCacheEffectivePromptTokens(usageTotals)) })} mono />
              <InfoRow label={t('inspector.details.cache')} value={t('inspector.details.cacheValue', { hit: sessionCacheHit == null ? 'n/a' : `${Math.round(sessionCacheHit)}%`, read: formatNumber(usageTotals.cacheRead), write: formatNumber(usageTotals.cacheWrite) })} tone={sessionCacheHit ? 'accent' : 'muted'} />
              <InfoRow label={t('inspector.details.reasoningTokens')} value={formatNumber(usageTotals.reasoning ?? 0)} mono />
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 7 }}>
                {traceExportEnabled && (
                  <>
                    <SmallButton icon={<Copy size={14} />} label={t('inspector.timelineSection.copyJsonl')} onClick={() => void copyText(providerTraceExportJsonl(providerRaws), 'JSONL', t('inspector.timelineSection.copiedJsonl'))} />
                    <SmallButton icon={<Download size={14} />} label={t('inspector.timelineSection.downloadJsonl')} onClick={() => downloadText('minicode-provider-traces.jsonl', providerTraceExportJsonl(providerRaws), 'application/x-ndjson')} />
                  </>
                )}
                <SmallButton icon={<Upload size={14} />} label={t('inspector.details.importJsonl')} onClick={() => importRef.current?.click()} />
              </div>
            </InfoCard>
          )}
          {providerEntries.length === 0 && (
            <InfoCard>
              <InfoRow label={t('inspector.details.modelCalls')} value={t('inspector.details.noTraceRecords')} />
              <SmallButton icon={<Upload size={14} />} label={t('inspector.details.importJsonl')} onClick={() => importRef.current?.click()} />
            </InfoCard>
          )}
          {cacheEntries.length > 0 && <CacheDiagnosisCard entries={cacheEntries} />}
          <div style={filterBarStyle}>
            {(['all', 'provider', 'tool', 'cache', 'usage'] as const).map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => setFilter(item)}
                style={filterButtonStyle(filter === item)}
              >
                {filterLabels[item]}
              </button>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              type="search"
              aria-label={t('搜索原始诊断…')}
              placeholder={t('搜索原始诊断…')}
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              style={{
                flex: '1 1 140px',
                minWidth: 0,
                padding: '4px 8px',
                borderRadius: 'var(--radius-sm, 6px)',
                border: '1px solid var(--border-subtle)',
                background: 'var(--surface-soft)',
                color: 'var(--text-primary)',
                fontSize: 'var(--text-xs)',
              }}
            />
            {allLiveEntries.length > 0 && (
              <SmallButton
                icon={<Trash2 size={13} />}
                label={t('清空诊断记录')}
                onClick={() => clearInspector()}
              />
            )}
          </div>
          {focusedDetails}
          {pagedEntries.map((entry, i) => (
            <button
              key={`${entry.targetKind}-${entry.targetId}-${i}`}
              type="button"
              onClick={() => focusInspectorEntry(entry)}
              style={eventButtonStyle(entry.targetKind === inspectorFocus?.kind && entry.targetId === inspectorFocus.id
                && (inspectorFocus.conversationId ?? conversationId ?? '') === (entry.conversationId ?? ''))}
            >
              <span style={{ color: 'var(--text-muted)' }}>{entry.targetKind}</span>
              <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--accent-primary)' }}>{entry.targetId.slice(0, 12)}</span>
              {entry.targetKind === 'provider' && (
                <span style={{ color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {providerEntryRowLabel(entry)}
                </span>
              )}
              {entry.targetKind === 'cache' && (
                <span style={{ color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {cacheMetricRowLabel(entry)}
                </span>
              )}
            </button>
          ))}
          {remainingEntries > 0 && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setVisibleLimit((limit) => limit + INSPECTOR_PAGE_SIZE)}
              >
                {t('加载更多 ({remaining})', { remaining: remainingEntries })}
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setVisibleLimit(reversedEntries.length)}
              >
                {t('显示全部 ({count})', { count: reversedEntries.length })}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}

const isProviderTraceEntry = (entry: InspectorEntry): boolean =>
  entry.targetKind === 'provider' && String(entry.payload.kind || '') === 'provider_trace'

const isCacheMetricEntry = (entry: InspectorEntry): boolean =>
  entry.targetKind === 'cache' && String(entry.payload.type || '') === 'cache.lookup'

const isPermissionDecisionEntry = (entry: InspectorEntry): boolean =>
  entry.targetKind === 'tool_call' && String(entry.payload.event || '') === 'permission.decision'

const PermissionDecisionDetails = ({ entry }: { entry: InspectorEntry }) => {
  const capability = entry.payload.capability as Record<string, unknown> | undefined
  const matchedRule = entry.payload.matched_rule as Record<string, unknown> | undefined
  const scope = entry.payload.scope as Record<string, unknown> | undefined
  const scopeValue = [scope?.workspace_scope, scope?.boundary, scope?.target].filter(Boolean).join(' · ') || 'n/a'
  return (
    <InfoCard>
      <InfoRow label="Permission" value={String(entry.payload.decision || 'unknown')} tone={entry.payload.decision === 'deny' ? 'warning' : entry.payload.decision === 'allow' ? 'accent' : 'muted'} />
      <InfoRow label="Boundary" value={capability?.allowed === false ? `blocked · ${String(capability.reason || '')}` : String(capability?.reason || 'allowed')} />
      <InfoRow label="Policy" value={String(entry.payload.approval_policy || entry.payload.permission_level || 'unknown')} mono />
      <InfoRow label="Rule" value={[matchedRule?.source, matchedRule?.rule].filter(Boolean).join(' · ') || 'n/a'} mono />
      <InfoRow label="Risk" value={String(entry.payload.risk || 'unknown')} tone={entry.payload.risk === 'critical' || entry.payload.risk === 'high' ? 'warning' : 'muted'} />
      <InfoRow label="Scope" value={scopeValue} mono />
      <InfoRow label="Expiry" value={String(entry.payload.expiry || 'policy')} />
    </InfoCard>
  )
}

const CacheDiagnosisCard = ({ entries }: { entries: InspectorEntry[] }) => {
  const summary = summarizeCacheMetrics(entries)
  return (
    <InfoCard>
      <InfoRow label="Cache" value={`${summary.hits}/${summary.total} hits (${summary.hitRate}%)`} tone={summary.hits > 0 ? 'accent' : 'muted'} />
      <InfoRow label="Saved" value={`${formatNumber(summary.savedMs)} ms estimated`} mono />
      <InfoRow label="Layers" value={summary.layers.join(', ') || 'none'} mono />
      <SmallButton icon={<Database size={14} />} label="Show Cache" onClick={() => useAppStore.getState().setInspectorFocus({ kind: 'cache', id: entries[entries.length - 1]?.targetId || '' })} />
    </InfoCard>
  )
}

const CacheMetricDetails = ({ entry }: { entry: InspectorEntry }) => (
  <InfoCard>
    <InfoRow label="Layer" value={String(entry.payload.cache_layer || 'unknown')} mono />
    <InfoRow label="Tool" value={String(entry.payload.tool_name || 'provider')} mono />
    <InfoRow label="Result" value={entry.payload.hit ? 'hit' : entry.payload.stale ? 'stale miss' : 'miss'} tone={entry.payload.hit ? 'accent' : entry.payload.stale ? 'warning' : 'muted'} />
    <InfoRow label="Saved" value={`${formatNumber(Number(entry.payload.estimated_saved_ms || 0))} ms`} mono />
    <InfoRow label="Payload" value={`${formatNumber(Number(entry.payload.payload_size_bytes || 0))} bytes`} mono />
    <pre style={jsonBlockStyle}>{JSON.stringify(entry.payload, null, 2)}</pre>
  </InfoCard>
)

function summarizeCacheMetrics(entries: InspectorEntry[]): { total: number; hits: number; hitRate: number; savedMs: number; layers: string[] } {
  const total = entries.length
  const hits = entries.filter((entry) => Boolean(entry.payload.hit)).length
  const savedMs = entries.reduce((sum, entry) => sum + Number(entry.payload.estimated_saved_ms || 0), 0)
  const layers = Array.from(new Set(entries.map((entry) => String(entry.payload.cache_layer || '')).filter(Boolean))).slice(0, 4)
  return {
    total,
    hits,
    hitRate: total > 0 ? Math.round((hits / total) * 100) : 0,
    savedMs,
    layers,
  }
}

type RuntimeMetricSummary = {
  hasSignals: boolean
  ttftMs: number | null
  avgToolStartLatencyMs: number | null
  avgToolExecMs: number | null
  cacheSavedMs: number
  cacheHitRate: number | null
  batchedGroups: number
  batchedTools: number
  prefetchSignals: number
  stallSignals: number
  recoveryTotal: number
  recoverySucceeded: number
  approvalSignals: number
  subagentSignals: number
  cacheSpanSignals: number
  traceCompleteness: number | null
}

function buildRuntimeMetricSummary(
  messages: ChatMessage[],
  progress: AgentProgressEntry[],
  cacheEntries: InspectorEntry[],
): RuntimeMetricSummary {
  const toolRecords = messages.flatMap(getToolCallsFromMessage)
  const timestamps = [
    ...messages.map((message) => finiteTimestamp(message.timestamp)),
    ...progress.map((entry) => finiteTimestamp(entry.timestamp)),
  ].filter((value): value is number => value != null)
  const runStartedAt = timestamps.length > 0 ? Math.min(...timestamps) : null
  const firstToken = progress
    .filter((entry) => runtimeText(entry).match(/(?:provider[._\s-]*)?first[._\s-]*token|first[._\s-]*render|ttft/i))
    .sort((a, b) => a.timestamp - b.timestamp)[0]
  const ttftMs = runStartedAt != null && firstToken ? Math.max(0, firstToken.timestamp - runStartedAt) : null

  const toolStartLatencies = toolRecords
    .map((record) => {
      const startedAt = finiteTimestamp(record.startedAt)
      if (startedAt == null) return null
      const preparing = progress
        .filter((entry) => entry.toolCallId === record.id && finiteTimestamp(entry.timestamp) != null && entry.timestamp <= startedAt)
        .filter((entry) => entry.stage === 'tool' || runtimeText(entry).match(/prepar|dispatch|intent|guard|permission|approval|repair|waiting/i))
        .sort((a, b) => a.timestamp - b.timestamp)[0]
      return preparing ? Math.max(0, startedAt - preparing.timestamp) : null
    })
    .filter((value): value is number => value != null)

  const toolExecDurations = toolRecords
    .map((record) => {
      const startedAt = finiteTimestamp(record.startedAt)
      const finishedAt = finiteTimestamp(record.finishedAt)
      if (startedAt != null && finishedAt != null && finishedAt >= startedAt) return finishedAt - startedAt
      const duration = Number(record.durationMs || 0)
      return Number.isFinite(duration) && duration > 0 ? duration : null
    })
    .filter((value): value is number => value != null)

  const cacheSummary = summarizeCacheMetrics(cacheEntries)
  const grouped = new Map<string, number>()
  for (const record of toolRecords) {
    const groupId = String(record.groupId || '').trim()
    if (!groupId) continue
    grouped.set(groupId, (grouped.get(groupId) || 0) + 1)
  }
  const groupedCounts = Array.from(grouped.values()).filter((count) => count > 1)
  const timedTools = toolRecords.filter((record) => finiteTimestamp(record.startedAt) != null && (finiteTimestamp(record.finishedAt) != null || record.status === 'running')).length
  const traceCompleteness = toolRecords.length > 0 ? Math.round((timedTools / toolRecords.length) * 100) : progress.length > 0 ? 100 : null
  const prefetchSignals = cacheEntries.filter((entry) => {
    const saved = Number(entry.payload.estimated_saved_ms || 0)
    const layer = String(entry.payload.cache_layer || entry.payload.cacheLayer || '')
    const tool = String(entry.payload.tool_name || entry.payload.toolName || '')
    return Boolean(entry.payload.hit) && saved > 0 && /read|list|grep|glob|search|prefetch/i.test(`${layer} ${tool}`)
  }).length
  const progressTexts = progress.map(runtimeText)
  const stallSignals = progressTexts.filter((text) => /stall|slow|timeout|耗时|稍久|等待过久/i.test(text)).length
  const recoveryEntries = progress.filter((entry) => entry.phase === 'recover' || /recovery|recover|恢复/i.test(runtimeText(entry)))
  const recoverySucceeded = recoveryEntries.filter((entry) => entry.status === 'completed' || /succeeded|recovered|已恢复/i.test(runtimeText(entry))).length
  const approvalSignals = progress.filter((entry) => entry.phase === 'approval' || entry.stage === 'approval' || /approval|permission|审批|批准/i.test(runtimeText(entry))).length
  const subagentSignals = progress.filter((entry) => entry.phase === 'subagent').length
  const cacheSpanSignals = progress.filter((entry) => entry.phase === 'cache').length

  return {
    hasSignals: toolRecords.length > 0 || progress.length > 0 || cacheEntries.length > 0,
    ttftMs,
    avgToolStartLatencyMs: average(toolStartLatencies),
    avgToolExecMs: average(toolExecDurations),
    cacheSavedMs: cacheSummary.savedMs,
    cacheHitRate: cacheEntries.length > 0 ? cacheSummary.hitRate : null,
    batchedGroups: groupedCounts.length,
    batchedTools: groupedCounts.reduce((sum, count) => sum + count, 0),
    prefetchSignals,
    stallSignals,
    recoveryTotal: recoveryEntries.length,
    recoverySucceeded,
    approvalSignals,
    subagentSignals,
    cacheSpanSignals,
    traceCompleteness,
  }
}

const runtimeText = (entry: AgentProgressEntry): string =>
  `${entry.id} ${entry.stage} ${entry.phase || ''} ${entry.label || ''} ${entry.message || ''} ${entry.summary || ''} ${entry.detail || ''}`

const finiteTimestamp = (value: unknown): number | null => {
  const timestamp = Number(value)
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null
}

const average = (values: number[]): number | null =>
  values.length > 0 ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null

const formatMaybeMs = (value: number | null): string =>
  value == null ? 'n/a' : `${formatNumber(value)} ms`

const metricTone = (value: number | null, warningAt: number): 'warning' | 'muted' =>
  value != null && value >= warningAt ? 'warning' : 'muted'

const coordinationMetricLabel = (summary: RuntimeMetricSummary, t: Translate): string => {
  const parts = [
    summary.subagentSignals > 0 ? t('inspector.metrics.subagentPhases', { count: summary.subagentSignals }) : '',
    summary.cacheSpanSignals > 0 ? t('inspector.metrics.cachePhases', { count: summary.cacheSpanSignals }) : '',
  ].filter(Boolean)
  return parts.length > 0 ? parts.join(' · ') : t('inspector.metrics.noCoordination')
}

const replayOutcomeLabel = (summary: RunReplaySummary, t: Translate): string => {
  if (summary.outcome === 'empty') return t('inspector.replay.outcomeEmpty')
  if (summary.outcome === 'running') return t('inspector.replay.outcomeRunning', { count: summary.running })
  if (summary.outcome === 'pending') return t('inspector.run.pendingCount', { count: summary.pending })
  if (summary.outcome === 'needs_attention') return t('inspector.run.needsAttention', { count: summary.failedOrBlocked })
  return t('inspector.replay.outcomeCompleted')
}

const cacheMetricRowLabel = (entry: InspectorEntry): string => {
  const layer = String(entry.payload.cache_layer || 'cache')
  const result = entry.payload.hit ? 'hit' : entry.payload.stale ? 'stale' : 'miss'
  const saved = Number(entry.payload.estimated_saved_ms || 0)
  return `${layer} · ${result}${saved > 0 ? ` · saved ${saved}ms` : ''}`
}

const providerRawFromPayload = (payload: Record<string, unknown>): ProviderRawMetadata => ({
  provider: typeof payload.provider === 'string' ? payload.provider : undefined,
  request_id: typeof payload.request_id === 'string' ? payload.request_id : undefined,
  model: typeof payload.model === 'string' ? payload.model : undefined,
  finish_reason: typeof payload.finish_reason === 'string' ? payload.finish_reason : undefined,
  event_type: typeof payload.event_type === 'string' ? payload.event_type : undefined,
  usage: typeof payload.usage === 'object' && payload.usage !== null ? payload.usage as Record<string, unknown> : undefined,
  raw_usage: typeof payload.raw_usage === 'object' && payload.raw_usage !== null ? payload.raw_usage as Record<string, unknown> : undefined,
  citations: Array.isArray(payload.citations) ? payload.citations as ProviderRawMetadata['citations'] : undefined,
  search_sources: Array.isArray(payload.search_sources) ? payload.search_sources as ProviderRawMetadata['search_sources'] : undefined,
  container: typeof payload.container === 'object' && payload.container !== null ? payload.container as ProviderRawMetadata['container'] : undefined,
  refusal: typeof payload.refusal === 'object' && payload.refusal !== null ? payload.refusal as ProviderRawMetadata['refusal'] : undefined,
  output_items: Array.isArray(payload.output_items) ? payload.output_items as ProviderRawMetadata['output_items'] : undefined,
  provider_timeline: Array.isArray(payload.provider_timeline) ? payload.provider_timeline as ProviderRawMetadata['provider_timeline'] : undefined,
  request_summary: typeof payload.request_summary === 'object' && payload.request_summary !== null ? payload.request_summary as ProviderRawMetadata['request_summary'] : undefined,
  loop_metrics: typeof payload.loop_metrics === 'object' && payload.loop_metrics !== null ? payload.loop_metrics as ProviderRawMetadata['loop_metrics'] : undefined,
  safety: typeof payload.safety === 'object' && payload.safety !== null ? payload.safety as ProviderRawMetadata['safety'] : undefined,
  prompt_cache_diagnostic: typeof payload.prompt_cache_diagnostic === 'object' && payload.prompt_cache_diagnostic !== null ? payload.prompt_cache_diagnostic as ProviderRawMetadata['prompt_cache_diagnostic'] : undefined,
})

const previousProviderEntry = (entries: InspectorEntry[], focused: InspectorEntry): InspectorEntry | undefined => {
  const index = entries.indexOf(focused)
  return index > 0 ? entries[index - 1] : undefined
}

const providerRowLabel = (entry: InspectorEntry): string => {
  const raw = providerRawFromPayload(entry.payload)
  const usage = providerUsageSummary(raw)
  return `${raw.provider || 'provider'} · ${raw.model || raw.request_summary?.model || 'model'} · ${formatNumber(usage.input)} in`
}

const providerEntryRowLabel = (entry: InspectorEntry): string => {
  if (isProviderTraceEntry(entry)) return providerRowLabel(entry)
  const data = entry.payload.data && typeof entry.payload.data === 'object'
    ? entry.payload.data as Record<string, unknown>
    : {}
  const event = String(entry.payload.span_event || entry.payload.event || entry.payload.type || 'provider event').trim()
  const status = String(entry.payload.status || '').trim()
  const finishReason = String(data.finish_reason || entry.payload.finish_reason || '').trim()
  const input = Number(data.input_tokens)
  const output = Number(data.output_tokens)
  const usage = Number.isFinite(input) || Number.isFinite(output)
    ? `${formatNumber(Number.isFinite(input) ? input : 0)} in / ${formatNumber(Number.isFinite(output) ? output : 0)} out`
    : ''
  return [event, status, finishReason, usage].filter(Boolean).join(' · ')
}

const ProviderTraceDetails = ({ entry, previous, traceExportEnabled }: { entry: InspectorEntry; previous?: InspectorEntry; traceExportEnabled: boolean }) => {
  const { t } = useI18n()
  const raw = providerRawFromPayload(entry.payload)
  const usage = providerUsageSummary(raw)
  const nativeUsage = providerNativeUsageDetails(raw)
  const hit = providerCacheHitRate(usage)
  const summary = raw.request_summary ?? {}
  const previousSummary = providerRawFromPayload(previous?.payload ?? {}).request_summary
  const diff = providerRequestDiff(previousSummary, summary)
  const diffSummary = providerRequestDiffSummary(previousSummary, summary)
  const diagnostics = providerTraceDiagnostics(raw)
  const timelineRows = providerTimelineRows(raw.provider_timeline)
  const promptSectionSummary = providerPromptSectionSummary(summary.prompt_section_summary)
  const promptLargestSections = providerPromptLargestSections(summary.prompt_section_summary)
  const largestTools = providerLargestToolsSummary(summary)
  const largestInputItems = providerLargestInputItemsSummary(summary)
  const duplicateInput = providerDuplicateInputSummary(summary)
  const promptSectionDelta = providerPromptSectionDeltaSummary(raw.prompt_cache_diagnostic?.prompt_section_delta)
  const promptCacheDiagnostic = providerPromptCacheDiagnosticSummary(raw.prompt_cache_diagnostic)
  const ordinaryInput = promptCacheOrdinaryInputTokens(usage)
  const promptCacheTotal = promptCacheEffectivePromptTokens(usage)
  const citationCount = raw.citations?.length ?? 0
  const documentCitationCount = raw.citations?.filter((citation) => !citation.url).length ?? 0
  const hasNativeCacheBreakdown = nativeUsage.cache5m > 0 || nativeUsage.cache1h > 0
  const hasHostedToolCounts = nativeUsage.webSearchRequests > 0 || nativeUsage.webFetchRequests > 0
  const exportJson = () => providerTraceExportJson(raw, previousSummary)
  const safeRequestJson = () => providerSafeRequestJson(raw)
  const curlSkeleton = () => providerCurlSkeleton(raw)
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <InfoCard>
        <InfoRow label="Provider" value={String(raw.provider || 'unknown')} />
        <InfoRow label="Model" value={String(raw.model || summary.model || 'unknown')} mono />
        <InfoRow label="Finish" value={String(raw.finish_reason || 'unknown')} tone={raw.finish_reason ? 'muted' : 'warning'} />
        <InfoRow label="API" value={providerRequestModeSummary(raw)} mono />
        <InfoRow label="Usage" value={`${formatNumber(usage.input)} in / ${formatNumber(usage.output)} out / ${formatNumber(usage.reasoning)} reasoning`} mono />
        <InfoRow label="Cache" value={`${hit == null ? 'n/a' : `${hit}%`} hit · ${formatNumber(ordinaryInput)} ordinary · ${formatNumber(usage.cacheRead)} read · ${formatNumber(usage.cacheWrite)} write · ${formatNumber(promptCacheTotal)} total${usage.cacheDeleted ? ` · ${formatNumber(usage.cacheDeleted)} deleted` : ''}`} tone={hit ? 'accent' : 'muted'} />
        {hasNativeCacheBreakdown && <InfoRow label={t('inspector.provider.cacheTtl')} value={`5m ${formatNumber(nativeUsage.cache5m)} · 1h ${formatNumber(nativeUsage.cache1h)}`} mono />}
        {hasHostedToolCounts && <InfoRow label={t('inspector.provider.hostedTools')} value={`search ${formatNumber(nativeUsage.webSearchRequests)} · fetch ${formatNumber(nativeUsage.webFetchRequests)}`} mono />}
        {(nativeUsage.serviceTier || nativeUsage.inferenceGeo) && <InfoRow label={t('inspector.provider.serviceTier')} value={[nativeUsage.serviceTier, nativeUsage.inferenceGeo].filter(Boolean).join(' · ')} mono />}
        {(raw.search_sources?.length ?? 0) > 0 && <InfoRow label={t('inspector.provider.sources')} value={providerSearchSourcesSummary(raw)} />}
        {citationCount > 0 && <InfoRow label={t('inspector.provider.citations')} value={`${citationCount}${documentCitationCount > 0 ? ` · ${documentCitationCount} document location${documentCitationCount === 1 ? '' : 's'}` : ''}`} />}
        {hasProviderContainerMetadata(raw.container) && <InfoRow label="Container" value={providerContainerSummary(raw)} mono />}
        {hasProviderRefusalMetadata(raw.refusal) && <InfoRow label={t('inspector.provider.refusal')} value={providerRefusalSummary(raw)} tone="warning" />}
        <InfoRow label="Loop" value={providerLoopMetricsSummary(raw)} tone={(raw.loop_metrics?.provider_call_count ?? 0) >= 6 || (raw.loop_metrics?.tool_batch_count ?? 0) >= 5 ? 'warning' : 'muted'} mono />
        <InfoRow label="Cache Key" value={providerCacheDiagnosis(raw)} mono />
        <InfoRow label="Prompt" value={`${summary.instructions_hash || 'no hash'} · ${formatNumber(summary.instructions_len || 0)} chars`} mono />
        <InfoRow label="Prompt Wire" value={providerInstructionsTransportSummary(raw)} mono />
        <InfoRow label="Tools" value={`${summary.tools_hash || 'no hash'} · ${summary.tools_len ?? 0} tools · ${formatNumber(summary.tools_chars || 0)} chars`} mono />
        <InfoRow label="Tool Size" value={largestTools} mono />
        <InfoRow label="Input" value={`${formatNumber(summary.input_items_len || 0)} items · ${formatNumber(summary.input_chars || 0)} chars`} mono />
        <InfoRow label="Input Size" value={largestInputItems} mono />
        <InfoRow label="Input Dup" value={duplicateInput} tone={summary.duplicate_input_content?.length ? 'warning' : 'muted'} mono />
        <InfoRow label="Sections" value={promptSectionSummary} mono />
        <InfoRow label="Largest" value={promptLargestSections} mono />
        {raw.prompt_cache_diagnostic?.reason && <InfoRow label="Cache Break" value={promptCacheDiagnostic} tone="warning" mono />}
        {traceExportEnabled && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 7 }}>
            <SmallButton icon={<Copy size={14} />} label={t('inspector.provider.copyTrace')} onClick={() => void copyText(exportJson(), t('inspector.provider.traceName'), t('inspector.provider.copiedTrace'))} />
            <SmallButton icon={<Copy size={14} />} label={t('inspector.provider.copyRequestJson')} onClick={() => void copyText(safeRequestJson(), t('inspector.provider.requestJsonName'), t('inspector.provider.copiedRequestJson'))} />
            <SmallButton icon={<Copy size={14} />} label={t('inspector.provider.copyCurl')} onClick={() => void copyText(curlSkeleton(), t('inspector.provider.curlName'), t('inspector.provider.copiedCurl'))} />
            <SmallButton icon={<Download size={14} />} label={t('inspector.provider.download')} onClick={() => downloadText(`minicode-provider-trace-${safeFilePart(entry.targetId)}.json`, exportJson(), 'application/json')} />
          </div>
        )}
      </InfoCard>
      <div style={sequenceStyle}>{providerOutputSequence(raw.output_items)}</div>
      <div style={phaseCountsStyle}>{providerOutputPhaseCounts(raw.output_items)}</div>
      <div style={eventCountsStyle}>{providerTimelineEventCounts(raw.provider_timeline)}</div>
      <div style={lifecycleStyle}>{providerResponseLifecycle(raw.provider_timeline)}</div>
      {timelineRows.length > 0 && (
        <div style={timelineRowsStyle}>
          {timelineRows.map((row, index) => (
            <div key={`${row.event}-${index}`} style={timelineRowStyle(row.tone)}>
              <span style={timelineEventNameStyle}>{row.event}</span>
              <span style={timelineEventDetailStyle}>{row.detail}</span>
            </div>
          ))}
        </div>
      )}
      <div style={timelineStyle}>{providerTimelineSequence(raw.provider_timeline)}</div>
      <div style={diagnosticsStyle}>{diagnostics.join(' · ')}</div>
      <div style={diffSummaryStyle}>{diffSummary.join(' · ')}</div>
      {raw.prompt_cache_diagnostic?.prompt_section_delta?.status === 'changed' && (
        <>
          <div style={promptSectionDeltaStyle}>{promptSectionDelta.overview}</div>
          <div style={promptSectionDeltaStyle}>{promptSectionDelta.layerSummary}</div>
          <div style={promptSectionDeltaStyle}>{promptSectionDelta.changedSections}</div>
        </>
      )}
      <InfoCard>
        {diff.map((item) => (
          <InfoRow
            key={item.label}
            label={shortDiffLabel(item.label)}
            value={item.changed ? `${formatDiffValue(item.before)} -> ${formatDiffValue(item.after)}` : `${formatDiffValue(item.after)} unchanged`}
            tone={item.changed ? 'warning' : 'muted'}
            mono
          />
        ))}
      </InfoCard>
      <pre style={jsonBlockStyle}>{JSON.stringify(sanitizeProviderTraceExportValue(entry.payload), null, 2)}</pre>
    </div>
  )
}

const shortDiffLabel = (label: string): string =>
  ({
    instructions_hash: 'Prompt',
    instructions_full_hash: 'PromptFull',
    instructions_len: 'Chars',
    tools_hash: 'Tools',
    tools_len: 'Count',
    tools_chars: 'ToolChars',
    tool_schema_hashes: 'Schema',
    prompt_cache_key_present: 'CacheKey',
    prompt_cache_key_hash: 'CacheHash',
    turn_aborted_marker_present: 'Abort',
    input_items_len: 'Input',
    input_chars: 'InputChars',
    largest_input_items: 'InputMax',
    duplicate_input_content: 'InputDup',
    input_item_counts: 'Roles',
    metadata_keys: 'Meta',
    prompt_section_summary: 'Sections',
  } as Record<string, string>)[label] ?? label

const formatDiffValue = (value: unknown): string => {
  if (Array.isArray(value)) return value.join(',') || 'none'
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => `${key}:${String(item)}`)
      .join(',') || 'none'
  }
  if (value == null || value === '') return 'none'
  return String(value)
}

const formatNumber = (value: number): string => Math.max(0, Number(value || 0)).toLocaleString()

const localizedLedgerLabel = (label: string, t: Translate): string => ({
  history: t('inspector.context.ledger.history'),
  'tool results': t('inspector.context.ledger.toolResults'),
  tools: t('inspector.context.ledger.tools'),
  system: t('inspector.context.ledger.system'),
  skills: t('inspector.context.ledger.skills'),
  retrieved: t('inspector.context.ledger.retrieved'),
  attachments: t('inspector.context.ledger.attachments'),
}[label.trim().toLowerCase()] ?? label)

const downloadText = async (filename: string, content: string, type: string): Promise<void> => {
  try {
    await saveBlobFile(new Blob([content], { type }), filename)
  } catch (error) { pushToast(error instanceof Error ? error.message : String(error), 'error') }
}

const safeFilePart = (value: string): string =>
  (value || 'trace').replace(/[^a-z0-9._-]+/gi, '-').slice(0, 80) || 'trace'

// ── Styles ─────────────────────────────────────────────────────

const advancedToggleStyle: React.CSSProperties = {
  width: '100%',
  minHeight: 52,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 12,
  padding: '9px 11px',
  border: '1px solid var(--border-subtle)',
  borderRadius: 'var(--radius-md, 9px)',
  background: 'var(--surface-soft)',
  color: 'var(--text-secondary)',
  cursor: 'pointer',
  textAlign: 'left',
  font: 'inherit',
}


const eventButtonStyle = (active: boolean): React.CSSProperties => ({
  display: 'grid',
  gridTemplateColumns: 'auto auto minmax(0, 1fr)',
  gap: 8,
  padding: '4px 0',
  background: active ? 'color-mix(in oklch, var(--accent-orange) 6%, transparent)' : 'transparent',
  border: 0,
  borderTop: '1px solid var(--border-subtle)',
  borderRadius: 0,
  fontSize: 'var(--text-xs)',
  cursor: 'pointer',
  textAlign: 'left',
})

const filterBarStyle: React.CSSProperties = {
  display: 'flex',
  gap: 5,
  flexWrap: 'wrap',
}

const sectionHeaderWithActionsStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  flexWrap: 'wrap',
}

const filterButtonStyle = (active: boolean): React.CSSProperties => ({
  padding: '3px 7px',
  border: '1px solid var(--border-subtle)',
  borderRadius: 'var(--radius-sm, 4px)',
  background: active ? 'var(--surface-elevated)' : 'transparent',
  color: active ? 'var(--text-primary)' : 'var(--text-muted)',
  fontSize: 'var(--text-xs)',
  cursor: 'pointer',
})

const timelineShellStyle: React.CSSProperties = {
  border: '1px solid var(--border-subtle)',
  borderRadius: 'var(--radius-sm, 4px)',
  background: 'var(--surface-page)',
  overflow: 'hidden',
}

const sessionReplayStatusStyle: React.CSSProperties = {
  color: 'var(--text-muted)',
  fontSize: 'var(--text-xs)',
  lineHeight: 1.4,
}

const replayListStyle: React.CSSProperties = {
  display: 'grid',
  gap: 1,
  border: '1px solid var(--border-subtle)',
  borderRadius: 'var(--radius-sm, 4px)',
  overflow: 'hidden',
  background: 'var(--surface-page)',
}

const replayRowStyle = (status: RunReplayEvent['status']): React.CSSProperties => ({
  display: 'grid',
  gridTemplateColumns: '44px minmax(86px, 0.8fr) minmax(0, 1.4fr) auto',
  gap: 8,
  alignItems: 'center',
  padding: '5px 7px',
  borderTop: '1px solid var(--border-subtle)',
  background:
    status === 'failed' || status === 'blocked' || status === 'partial'
      ? 'color-mix(in oklch, var(--state-warning) 7%, transparent)'
      : status === 'running'
        ? 'color-mix(in oklch, var(--accent-primary) 5%, transparent)'
        : 'transparent',
  color: status === 'failed' || status === 'blocked' || status === 'partial' ? 'var(--state-warning)' : 'var(--text-secondary)',
  fontSize: 'var(--text-xs)',
})

const replaySeqStyle: React.CSSProperties = {
  fontFamily: 'var(--font-mono)',
  color: 'var(--text-muted)',
}

const replayEventStyle: React.CSSProperties = {
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontFamily: 'var(--font-mono)',
}

const replayLabelStyle: React.CSSProperties = {
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  color: 'var(--text-primary)',
}

const replayDurationStyle: React.CSSProperties = {
  color: 'var(--text-muted)',
  fontFamily: 'var(--font-mono)',
}

const replayMoreStyle: React.CSSProperties = {
  padding: '5px 7px',
  color: 'var(--text-muted)',
  fontSize: 'var(--text-xs)',
  borderTop: '1px solid var(--border-subtle)',
}

const sequenceStyle: React.CSSProperties = {
  padding: '6px 7px',
  border: '1px solid var(--border-subtle)',
  borderRadius: 'var(--radius-sm, 4px)',
  background: 'var(--surface-page)',
  color: 'var(--text-secondary)',
  fontFamily: 'var(--font-mono)',
  fontSize: 'var(--text-xs)',
  lineHeight: 1.45,
  overflowWrap: 'anywhere',
}

const timelineStyle: React.CSSProperties = {
  ...sequenceStyle,
  background: 'color-mix(in oklch, var(--accent-primary) 5%, var(--surface-page))',
}

const eventCountsStyle: React.CSSProperties = {
  ...sequenceStyle,
  background: 'color-mix(in oklch, var(--state-info) 5%, var(--surface-page))',
}

const phaseCountsStyle: React.CSSProperties = {
  ...sequenceStyle,
  background: 'color-mix(in oklch, var(--accent-primary) 4%, var(--surface-page))',
}

const lifecycleStyle: React.CSSProperties = {
  ...sequenceStyle,
  background: 'color-mix(in oklch, var(--state-success) 5%, var(--surface-page))',
}

const timelineRowsStyle: React.CSSProperties = {
  display: 'grid',
  gap: 1,
  border: '1px solid var(--border-subtle)',
  borderRadius: 'var(--radius-sm, 4px)',
  overflow: 'hidden',
  background: 'var(--surface-page)',
}

const timelineRowStyle = (tone: 'muted' | 'accent' | 'warning'): React.CSSProperties => ({
  display: 'grid',
  gridTemplateColumns: 'minmax(145px, 0.9fr) minmax(0, 1fr)',
  gap: 8,
  padding: '5px 7px',
  background:
    tone === 'warning'
      ? 'color-mix(in oklch, var(--state-warning) 7%, transparent)'
      : tone === 'accent'
        ? 'color-mix(in oklch, var(--accent-primary) 5%, transparent)'
        : 'transparent',
  color: tone === 'warning' ? 'var(--state-warning)' : 'var(--text-secondary)',
  fontSize: 'var(--text-xs)',
  borderTop: '1px solid var(--border-subtle)',
})

const timelineEventNameStyle: React.CSSProperties = {
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontFamily: 'var(--font-mono)',
}

const timelineEventDetailStyle: React.CSSProperties = {
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  color: 'var(--text-muted)',
}

const diagnosticsStyle: React.CSSProperties = {
  ...sequenceStyle,
  background: 'color-mix(in oklch, var(--state-warning) 5%, var(--surface-page))',
}

const diffSummaryStyle: React.CSSProperties = {
  ...sequenceStyle,
  background: 'color-mix(in oklch, var(--accent-orange) 5%, var(--surface-page))',
}

const promptSectionDeltaStyle: React.CSSProperties = {
  ...sequenceStyle,
  background: 'color-mix(in oklch, var(--accent-primary) 4%, var(--surface-page))',
}

const jsonBlockStyle: React.CSSProperties = {
  fontSize: 'var(--text-xs)',
  fontFamily: 'var(--font-mono)',
  color: 'var(--text-secondary)',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  maxHeight: 'min(48vh, 420px)',
  overflow: 'auto',
  margin: 0,
  padding: 7,
  background: 'var(--surface-page)',
  border: '1px solid var(--border-subtle)',
  borderRadius: 'var(--radius-sm, 4px)',
}
