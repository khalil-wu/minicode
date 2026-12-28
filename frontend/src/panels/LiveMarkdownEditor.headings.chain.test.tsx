/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { defaultUrlTransform } from 'react-markdown'
import { EditorView } from '@codemirror/view'
import { redoDepth, undoDepth } from '@codemirror/commands'
import { LiveMarkdownEditor, type MarkdownEditorSession } from './LiveMarkdownEditor'
import type { EditorTextSurface } from './editor-text-surface'

beforeAll(() => {
  const rect = new DOMRect(0, 0, 800, 24)
  Range.prototype.getBoundingClientRect = () => rect
  Range.prototype.getClientRects = () => ({ 0: rect, length: 1, item: () => rect, [Symbol.iterator]: function* () { yield rect } }) as DOMRectList
})
afterEach(cleanup)

const cases = [
  { name: 'an actual suffix before a repeated title', titles: ['Alpha', 'Alpha-2', 'Alpha'], fragments: ['alpha', 'alpha-2', 'alpha-3'] },
  { name: 'an actual suffix after a repeated title', titles: ['Alpha', 'Alpha', 'Alpha-2'], fragments: ['alpha', 'alpha-2', 'alpha-2-2'] },
  { name: 'ordinary repeated titles', titles: ['Alpha', 'Alpha', 'Alpha'], fragments: ['alpha', 'alpha-2', 'alpha-3'] },
]
const sourceFor = (titles: string[], fragments: string[]) =>
  fragments.map((fragment, i) => `[Go ${i + 1}](#${fragment})`).join(' ') + '\n\n' +
  titles.map((title, i) => `## ${title}\n\nBody ${i + 1}`).join('\n\n')
const offsetAtLine = (source: string, line: number) => source.split('\n').slice(0, line - 1).reduce((offset, text) => offset + text.length + 1, 0)
function fixture(source: string, readOnly = false, documentId = 'heading-a', scopeId = 'heading-a', sessions = new Map<string, MarkdownEditorSession>()) {
  let editor: EditorTextSurface
  let value = source
  const onChange = vi.fn((next: string) => { value = next })
  const props = { documentId, scopeId, sessions, value: source, readOnly, textScale: 1,
    components: {}, urlTransform: defaultUrlTransform, resolveUrl: (url: string) => url, onChange,
    onMount: (handle: EditorTextSurface) => { editor = handle } }
  return { props, onChange, editor: () => editor, value: () => value }
}
const native = (container: HTMLElement) => EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!
const headingIds = () => screen.getAllByRole('heading').map(heading => heading.id)
async function clickTarget(source: string, container: HTMLElement, label: string, line: number) {
  fireEvent.click(screen.getByRole('link', { name: label, exact: true }))
  await waitFor(() => expect(native(container).state.selection.main.from).toBe(offsetAtLine(source, line)))
  expect(native(container).state.selection.main.to).toBe(offsetAtLine(source, line))
  expect(native(container).state.sliceDoc()).toBe(source)
}

describe('Live Markdown heading IDs and actual fragment navigation share one allocation order', () => {
  for (const readOnly of [false, true]) {
    describe(readOnly ? 'read-only' : 'editable preview', () => {
      it.each(cases)('assigns unique IDs for $name', ({ titles, fragments }) => {
        const state = fixture(sourceFor(titles, fragments), readOnly)
        render(<LiveMarkdownEditor {...state.props} />)
        expect(headingIds()).toEqual(fragments.map(fragment => `heading-a-${fragment}`))
        expect(new Set(headingIds()).size).toBe(3)
        expect(state.onChange).not.toHaveBeenCalled()
      })

      it.each(cases)('reaches every source heading for $name', async ({ titles, fragments }) => {
        const source = sourceFor(titles, fragments), state = fixture(source, readOnly)
        const rendered = render(<LiveMarkdownEditor {...state.props} />)
        for (const [index, line] of [3, 7, 11].entries()) await clickTarget(source, rendered.container, `Go ${index + 1}`, line)
        expect(state.editor().getSelection()).toEqual({ startLineNumber: 11, startColumn: 1, endLineNumber: 11, endColumn: 1 })
        expect(state.onChange).not.toHaveBeenCalled()
      })
    })
  }

  it('recalculates both collision order and source positions after real edits and native Undo/Redo', async () => {
    const oldSource = sourceFor(cases[0].titles, cases[0].fragments)
    const nextSource = 'Prefix\n\n' + sourceFor(cases[1].titles, cases[1].fragments)
    const state = fixture(oldSource), rendered = render(<LiveMarkdownEditor {...state.props} />), view = native(rendered.container)
    act(() => state.editor().executeEdits('heading-order-edit', [{ range: { startLineNumber: 1, startColumn: 1, endLineNumber: 13, endColumn: 7 }, text: nextSource }]))
    expect(state.value()).toBe(nextSource)
    expect(headingIds()).toEqual(['heading-a-alpha', 'heading-a-alpha-2', 'heading-a-alpha-2-2'])
    const history = [undoDepth(view.state), redoDepth(view.state)]
    await clickTarget(nextSource, rendered.container, 'Go 3', 13)
    expect([undoDepth(view.state), redoDepth(view.state)]).toEqual(history)
    act(() => { void state.editor().getAction!('undo')!.run() })
    expect(view.state.sliceDoc()).toBe(oldSource)
    expect(headingIds()).toEqual(['heading-a-alpha', 'heading-a-alpha-2', 'heading-a-alpha-3'])
    await clickTarget(oldSource, rendered.container, 'Go 3', 11)
    act(() => { void state.editor().getAction!('redo')!.run() })
    expect(view.state.sliceDoc()).toBe(nextSource)
    await clickTarget(nextSource, rendered.container, 'Go 3', 13)
    expect(state.onChange).toHaveBeenCalledTimes(3)
  })

  it('keeps scoped allocations and cached selections independent when switching documents and remounting', async () => {
    const sessions = new Map<string, MarkdownEditorSession>()
    const aSource = sourceFor(cases[0].titles, cases[0].fragments), bSource = sourceFor(cases[1].titles, cases[1].fragments)
    const a = fixture(aSource, false, 'a', 'owner-a', sessions), first = render(<LiveMarkdownEditor {...a.props} />)
    await clickTarget(aSource, first.container, 'Go 3', 11); first.unmount()
    const b = fixture(bSource, false, 'b', 'owner-b', sessions), second = render(<LiveMarkdownEditor {...b.props} />)
    expect(headingIds()).toEqual(['owner-b-alpha', 'owner-b-alpha-2', 'owner-b-alpha-2-2'])
    await clickTarget(bSource, second.container, 'Go 3', 11); second.unmount()
    const restored = render(<LiveMarkdownEditor {...a.props} />)
    expect(headingIds()).toEqual(['owner-a-alpha', 'owner-a-alpha-2', 'owner-a-alpha-3'])
    expect(native(restored.container).state.selection.main.from).toBe(offsetAtLine(aSource, 11))
    await clickTarget(aSource, restored.container, 'Go 2', 7)
    expect(a.onChange).not.toHaveBeenCalled(); expect(b.onChange).not.toHaveBeenCalled()
  })

  it('decodes Chinese and scoped fragments while keeping real suffix collisions distinct', async () => {
    const source = sourceFor(['你好 世界', '你好 世界-2', '你好 世界'], ['heading-a-你好-世界', encodeURIComponent('你好-世界-2'), encodeURIComponent('你好-世界-3')])
    const state = fixture(source, true), rendered = render(<LiveMarkdownEditor {...state.props} />)
    expect(headingIds()).toEqual(['heading-a-你好-世界', 'heading-a-你好-世界-2', 'heading-a-你好-世界-3'])
    for (const [index, line] of [3, 7, 11].entries()) await clickTarget(source, rendered.container, `Go ${index + 1}`, line)
    expect(state.onChange).not.toHaveBeenCalled()
  })

  it('uses one allocation order across Setext, ATX levels and formatted heading text', async () => {
    const source = '[Go 1](#alpha) [Go 2](#alpha-2) [Go 3](#alpha-3)\n\nAlpha\n-----\n\nBody 1\n\n## Alpha-2\n\nBody 2\n\n# **Alpha**\n\nBody 3'
    const state = fixture(source), rendered = render(<LiveMarkdownEditor {...state.props} />)
    expect(headingIds()).toEqual(['heading-a-alpha', 'heading-a-alpha-2', 'heading-a-alpha-3'])
    for (const [index, line] of [3, 8, 12].entries()) await clickTarget(source, rendered.container, `Go ${index + 1}`, line)
    expect(state.onChange).not.toHaveBeenCalled()
  })
})
