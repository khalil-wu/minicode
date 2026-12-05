import { ArrowLeft, RefreshCw, Square } from '../../lib/icons'
import { useEffect, useRef, useState } from 'react'
import { useI18n } from '../../i18n'
import { fetchBackgroundCommand, stopBackgroundCommand, type BackgroundCommandDetail } from '../../protocol/conversation-resources'
import { useAppStore } from '../../stores'
import { InfoCard, InfoRow, PanelHeader } from '../SidebarShared'

type StopLifecycleEvent =
  | { type: 'started' }
  | { type: 'succeeded'; detail: BackgroundCommandDetail }
  | { type: 'failed'; message: string }

const inFlightStops = new Map<string, Promise<BackgroundCommandDetail>>()
const stopListeners = new Map<string, Set<(event: StopLifecycleEvent) => void>>()

const commandScopeKey = (conversationId: string, commandId: string) => `${conversationId}\0${commandId}`

const notifyStopListeners = (key: string, event: StopLifecycleEvent) => {
  const listeners = stopListeners.get(key)
  if (!listeners) return
  for (const listener of Array.from(listeners)) {
    listener(event)
  }
}

export const MAX_BACKGROUND_OUTPUT_CHARS = 20_000

const appendCappedOutput = (
  current: string,
  chunk: string,
  wasTruncated: boolean,
): { output: string; truncated: boolean } => {
  if (!chunk) return { output: current, truncated: wasTruncated }
  const combined = `${current}${chunk}`
  if (combined.length <= MAX_BACKGROUND_OUTPUT_CHARS) {
    return { output: combined, truncated: wasTruncated }
  }
  return {
    output: combined.slice(combined.length - MAX_BACKGROUND_OUTPUT_CHARS),
    truncated: true,
  }
}

export const BackgroundCommandDetails = ({ conversationId, commandId, onBack }: { conversationId: string; commandId: string; onBack: () => void }) => {
  const { t, locale } = useI18n()
  const isConnected = useAppStore((state) => state.isConnected)
  const commandKey = commandScopeKey(conversationId, commandId)
  const [detail, setDetail] = useState<BackgroundCommandDetail | null>(null)
  const [outputTruncated, setOutputTruncated] = useState(false)
  const [error, setError] = useState('')
  const [stopping, setStopping] = useState(() => inFlightStops.has(commandKey))
  const [refreshVersion, setRefreshVersion] = useState(0)
  const cursorRef = useRef(0)
  const outputTruncatedRef = useRef(false)
  const isConnectedRef = useRef(isConnected)
  isConnectedRef.current = isConnected
  const commandKeyRef = useRef(commandKey)
  commandKeyRef.current = commandKey
  const pollStateRef = useRef<{ controller: AbortController | null; timer: number | undefined; generation: number }>({
    controller: null,
    timer: undefined,
    generation: 0,
  })

  const stopPolling = () => {
    pollStateRef.current.generation += 1
    pollStateRef.current.controller?.abort()
    pollStateRef.current.controller = null
    if (pollStateRef.current.timer !== undefined) {
      window.clearTimeout(pollStateRef.current.timer)
      pollStateRef.current.timer = undefined
    }
  }

  // Single serialized poller: cancels any in-flight request or timer before starting,
  // preventing duplicate reads, doubled output, or timer leaks across stop/command switches.
  const startPolling = (reset: boolean) => {
    stopPolling()
    if (!isConnectedRef.current) return
    const generation = pollStateRef.current.generation
    const targetConversationId = conversationId
    const targetCommandId = commandId
    const targetKey = commandKey
    if (reset) {
      cursorRef.current = 0
      outputTruncatedRef.current = false
      setDetail(null)
      setOutputTruncated(false)
      setError('')
    }
    const readNext = async () => {
      if (pollStateRef.current.generation !== generation || commandKeyRef.current !== targetKey || !isConnectedRef.current) {
        return
      }
      const controller = new AbortController()
      pollStateRef.current.controller = controller
      pollStateRef.current.timer = undefined
      try {
        const next = await fetchBackgroundCommand(targetConversationId, targetCommandId, cursorRef.current, controller.signal)
        if (controller.signal.aborted || pollStateRef.current.generation !== generation || commandKeyRef.current !== targetKey) {
          return
        }
        cursorRef.current = next.next_cursor
        let nextTruncated = outputTruncatedRef.current
        setDetail((current) => {
          const merged = appendCappedOutput(current?.output ?? '', next.output, outputTruncatedRef.current)
          nextTruncated = merged.truncated
          outputTruncatedRef.current = merged.truncated
          return { ...next, output: merged.output }
        })
        setOutputTruncated(nextTruncated)
        setError('')
        if (next.has_more || (next.managed && (next.status === 'running' || next.status === 'stalled' || next.cleanup_pending))) {
          pollStateRef.current.timer = window.setTimeout(() => void readNext(), next.has_more ? 0 : 1500)
        }
      } catch (failure) {
        if (!controller.signal.aborted && pollStateRef.current.generation === generation && commandKeyRef.current === targetKey) {
          setError(failure instanceof Error ? failure.message : String(failure))
        }
      } finally {
        if (pollStateRef.current.controller === controller) {
          pollStateRef.current.controller = null
        }
      }
    }
    void readNext()
  }

  useEffect(() => {
    stopPolling()
    cursorRef.current = 0
    outputTruncatedRef.current = false
    setDetail(null)
    setOutputTruncated(false)
    setError('')
    setStopping(inFlightStops.has(commandKey))
    const handleStopEvent = (event: StopLifecycleEvent) => {
      if (commandKeyRef.current !== commandKey) return
      if (!isConnectedRef.current) {
        if (event.type !== 'started') setStopping(false)
        return
      }
      if (event.type === 'started') {
        setStopping(true)
        setError('')
      } else if (event.type === 'succeeded') {
        setStopping(false)
        // Cancel any active pre-stop poll timer/request so stop receipt never races with it.
        stopPolling()
        if (typeof event.detail.next_cursor === 'number' && event.detail.next_cursor > cursorRef.current) {
          cursorRef.current = event.detail.next_cursor
        }
        // Preserve already-loaded logs in place instead of resetting detail/cursor to zero.
        setDetail((current) => {
          const retained = current?.output ?? ''
          const merged = retained
            ? { output: retained, truncated: outputTruncatedRef.current }
            : appendCappedOutput('', event.detail.output ?? '', false)
          outputTruncatedRef.current = merged.truncated
          return { ...event.detail, output: merged.output }
        })
        setOutputTruncated(outputTruncatedRef.current)
        if (event.detail.has_more || event.detail.cleanup_pending) {
          startPolling(false)
        }
      } else {
        setStopping(false)
        setError(event.message)
      }
    }
    let listeners = stopListeners.get(commandKey)
    if (!listeners) {
      listeners = new Set()
      stopListeners.set(commandKey, listeners)
    }
    listeners.add(handleStopEvent)
    return () => {
      const current = stopListeners.get(commandKey)
      if (!current) return
      current.delete(handleStopEvent)
      if (current.size === 0) stopListeners.delete(commandKey)
    }
  }, [commandKey])

  useEffect(() => {
    if (!isConnected) {
      stopPolling()
      setStopping(false)
      return
    }
    setStopping(inFlightStops.has(commandKey))
    startPolling(true)
    return () => { stopPolling() }
  }, [conversationId, commandId, commandKey, isConnected, refreshVersion])
  const stop = () => {
    if (!isConnectedRef.current || inFlightStops.has(commandKey)) return
    const targetKey = commandKey
    const request = stopBackgroundCommand(conversationId, commandId)
    inFlightStops.set(targetKey, request)
    notifyStopListeners(targetKey, { type: 'started' })
    void request.then(
      (stopped) => {
        if (inFlightStops.get(targetKey) === request) inFlightStops.delete(targetKey)
        notifyStopListeners(targetKey, { type: 'succeeded', detail: stopped })
      },
      (failure) => {
        if (inFlightStops.get(targetKey) === request) inFlightStops.delete(targetKey)
        notifyStopListeners(targetKey, { type: 'failed', message: failure instanceof Error ? failure.message : String(failure) })
      },
    )
  }
  const status = detail?.cleanup_pending ? t('清理未完成') : detail ? ({
    running: t('运行中'),
    stalled: t('等待输入'),
    completed: t('已完成'),
    failed: t('失败'),
    cancelled: t('已停止'),
    unknown: t('已退出 · 结果未知'),
  })[detail.status] : t('正在读取')
  const seconds = detail ? Math.max(0, Math.round(((detail.completed_at ?? Date.now() / 1000) - detail.started_at))) : 0
  const canStop = Boolean(
    detail && ((detail.managed && (detail.status === 'running' || detail.status === 'stalled')) || detail.cleanup_pending),
  )
  const cleanupDetailText = detail ? `${detail.cleanup_reason}${Object.keys(detail.cleanup_error).length > 0 ? ` · ${JSON.stringify(detail.cleanup_error)}` : ''}` : ''
  return <section style={{ display: 'grid', gap: 12 }} aria-label={t('后台进程详情')}>
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
      <button type="button" className="btn-ghost" onClick={onBack} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><ArrowLeft size={14} />{t('返回上下文')}</button>
      <button type="button" className="btn-ghost mc-icon-button" aria-label={t('刷新后台进程')} disabled={!isConnected} onClick={() => setRefreshVersion((value) => value + 1)}><RefreshCw size={14} /></button>
    </div>
    <PanelHeader title={t('后台进程')} meta={status} />
    {detail && <>
      <pre style={{ margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 'var(--mc-font-secondary)', color: 'var(--text-primary)' }}>{detail.command}</pre>
      {detail.description && <p style={{ margin: 0, fontSize: 'var(--mc-font-secondary)', color: 'var(--text-muted)' }}>{detail.description}</p>}
      {!detail.managed && <p style={{ margin: 0, fontSize: 'var(--mc-font-secondary)', color: 'var(--text-muted)' }}>{t('这是上次运行保留的进程记录；原运行期已结束，无法确认退出码。')}</p>}
      <InfoCard><InfoRow label={t('目录')} value={detail.cwd || t('未指定')} mono /><InfoRow label={t('状态')} value={status} /><InfoRow label={t('开始')} value={new Date(detail.started_at * 1000).toLocaleString(locale)} /><InfoRow label={t('运行时间')} value={!detail.managed && detail.completed_at == null ? t('无法确认') : t('{seconds} 秒', { seconds })} /><InfoRow label={t('退出码')} value={detail.exit_code == null ? detail.status === 'running' || detail.status === 'stalled' ? t('尚未退出') : t('未知') : String(detail.exit_code)} /></InfoCard>
      {canStop && <button type="button" className="btn-ghost" disabled={stopping || !isConnected} onClick={() => void stop()} style={{ display: 'inline-flex', justifySelf: 'start', alignItems: 'center', gap: 6 }}><Square size={13} />{stopping ? t('正在停止…') : detail.cleanup_pending ? t('继续停止并清理') : t('停止进程')}</button>}
      {detail.cleanup_pending && <p role="status" style={{ margin: 0, fontSize: 'var(--mc-font-secondary)', color: 'var(--state-warning)' }}>{cleanupDetailText ? t('进程清理尚未完成。{detail}', { detail: cleanupDetailText }) : t('进程清理尚未完成。')}</p>}
      {outputTruncated && <p role="status" style={{ margin: 0, fontSize: 'var(--mc-font-caption)', color: 'var(--text-muted)' }}>{t('已截断更早的输出（仅保留末尾 {limit} 字符）', { limit: MAX_BACKGROUND_OUTPUT_CHARS.toLocaleString(locale) })}</p>}
      <pre aria-label={t('后台进程日志')} style={{ margin: 0, maxHeight: '50vh', overflow: 'auto', padding: 12, border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-lg)', background: 'var(--surface-soft)', color: 'var(--text-secondary)', fontSize: 'var(--mc-font-caption)', lineHeight: 1.6, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{detail.output || t('暂无输出')}</pre>
    </>}
    {!isConnected && <p role="status">{t('连接已中断，恢复后将读取进程实际状态。')}</p>}
    {error && <p role="alert" style={{ color: 'var(--state-danger)', fontSize: 'var(--mc-font-secondary)' }}>{error}</p>}
    {!detail && !error && isConnected && <p role="status">{t('正在读取后台进程…')}</p>}
  </section>
}
