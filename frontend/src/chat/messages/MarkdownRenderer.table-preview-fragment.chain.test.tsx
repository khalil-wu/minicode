/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AssistantMarkdownCell } from '../cells/AssistantMarkdownCell'
import type { AssistantMarkdownCellState } from '../cells/cell-types'

vi.mock('mermaid', () => ({ default: { initialize: vi.fn(), registerLayoutLoaders: vi.fn(), render: vi.fn() } }))
afterEach(cleanup)

const table = '| 项目 | 参考 |\n| --- | --- |\n| A | [说明](#说明) 与注释[^n] |'
const body = '\n\n## 说明\n\n正文说明。\n\n[未知](#未定义目标)'
const definition = '\n\n[^n]: 脚注说明。'
const source = table + body + definition
const cell = (markdownSource: string, streaming = false, id = 'a'): AssistantMarkdownCellState => ({
  kind: 'assistant_markdown', id: `table-${id}`, messageId: `message-${id}`, phase: 'final', markdownSource,
  isStreaming: streaming, terminalStatus: streaming ? undefined : 'completed', copyable: true, createdAt: 0,
})
const assistant = (content: string, streaming = false, id = 'a') =>
  <AssistantMarkdownCell isTranscriptMode cell={cell(content, streaming, id)} conversationId={`owner-${id}`} turnId={`turn-${id}`} />
const pair = (content = source, streaming = false) => <>{assistant(content, streaming)}{assistant(source, false, 'b')}</>
const dialog = () => screen.getByRole('dialog', { name: '表格预览' })
const uniqueIds = () => { const ids = [...document.querySelectorAll('[id]')].map(node => node.id); expect(new Set(ids).size).toBe(ids.length) }

async function expand(index = 0) {
  const trigger = screen.getAllByRole('button', { name: '展开表格' })[index]
  trigger.focus(); fireEvent.click(trigger)
  const preview = dialog()
  await waitFor(() => expect(document.activeElement).toBe(within(preview).getByRole('button', { name: '关闭表格预览' })))
  return { trigger, preview }
}

describe('FE-MARKDOWN-TABLE-PREVIEW-FRAGMENT-FOCUSES-BACKGROUND', () => {
  for (const target of ['heading', 'footnote'] as const) {
    it.each([
      { name: 'settled first reply', index: 0, initial: source, streaming: false, append: false },
      { name: 'settled second reply with same labels', index: 1, initial: source, streaming: false, append: false },
      { name: 'streaming first reply', index: 0, initial: source, streaming: true, append: false },
      { name: 'late footnote definition in an open preview', index: 0, initial: table + body, streaming: true, append: true },
    ])(`closes the $name before focusing its own ${target}`, async ({ index, initial, streaming, append }) => {
      const view = render(pair(initial, streaming))
      const roots = view.container.querySelectorAll<HTMLElement>('.md-body'), root = roots[index]
      const { preview } = await expand(index)
      if (append) { view.rerender(pair(source, true)); expect(dialog()).toBe(preview) }
      const destination = target === 'heading' ? root.querySelector<HTMLElement>('[data-markdown-heading="说明"]')!
        : root.querySelector<HTMLElement>('section[data-footnotes] li')!
      expect(destination).not.toBeNull()
      const beforeHash = location.hash
      fireEvent.click(within(preview).getByRole('link', { name: target === 'heading' ? '说明' : '1', exact: true }))
      expect(screen.queryByRole('dialog', { name: '表格预览' })).toBeNull()
      expect(document.activeElement).toBe(destination)
      expect(root.contains(document.activeElement)).toBe(true)
      expect(roots[1 - index].contains(document.activeElement)).toBe(false)
      expect(view.container.querySelectorAll('.md-body')[index]).toBe(root)
      expect(location.hash).toBe(beforeHash)
      uniqueIds()
      if (target === 'footnote') {
        const originalReference = root.querySelector<HTMLAnchorElement>('a[data-footnote-ref]')!
        fireEvent.click(root.querySelector<HTMLAnchorElement>('a[data-footnote-backref]')!)
        expect(document.activeElement).toBe(originalReference)
      }
    })
  }

  it.each([0, 1])('keeps preview footnote IDs unique and relationships valid for reply %s', async index => {
    const view = render(pair()), roots = view.container.querySelectorAll<HTMLElement>('.md-body'), root = roots[index]
    const { trigger, preview } = await expand(index)
    uniqueIds()
    const originalReference = root.querySelector<HTMLAnchorElement>('a[data-footnote-ref]')!
    const previewReference = preview.querySelector<HTMLAnchorElement>('a[data-footnote-ref]')!
    expect(previewReference.id).not.toBe(originalReference.id)
    expect(previewReference.hash).toBe(originalReference.hash)
    expect(root.contains(document.getElementById(previewReference.hash.slice(1)))).toBe(true)
    for (const reference of [originalReference, previewReference]) {
      for (const id of reference.getAttribute('aria-describedby')!.split(/\s+/)) expect(document.getElementById(id)).not.toBeNull()
    }
    fireEvent.keyDown(within(preview).getByRole('button', { name: '关闭表格预览' }), { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '表格预览' })).toBeNull()
    expect(document.activeElement).toBe(trigger)
    uniqueIds()
  })

  it('keeps an unresolved preview fragment open and preserves its table', async () => {
    render(pair(source.replace('[说明](#说明)', '[未知](#不存在的标题)')))
    const { preview } = await expand(), tableNode = preview.querySelector('table')
    fireEvent.click(within(preview).getByRole('link', { name: '未知', exact: true }))
    expect(dialog()).toBe(preview)
    expect(preview.querySelector('table')).toBe(tableNode)
    expect(preview.contains(document.activeElement)).toBe(true)
    uniqueIds()
  })

  it('keeps ordinary external preview link defaults and closing focus return', async () => {
    render(pair(source.replace('[说明](#说明)', '[邮箱](mailto:table-fixture@example.invalid)')))
    const { trigger, preview } = await expand()
    expect(fireEvent.click(within(preview).getByRole('link', { name: '邮箱', exact: true }))).toBe(true)
    expect(dialog()).toBe(preview)
    fireEvent.click(within(preview).getByRole('button', { name: '关闭表格预览' }))
    expect(screen.queryByRole('dialog', { name: '表格预览' })).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })
})
