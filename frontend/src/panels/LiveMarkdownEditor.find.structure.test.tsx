/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { defaultUrlTransform } from 'react-markdown'
import { EditorView } from '@codemirror/view'
import { redoDepth, undoDepth } from '@codemirror/commands'
import { getSearchQuery } from '@codemirror/search'
import { LanguageProvider } from '../i18n'
import { LiveMarkdownEditor, type MarkdownEditorSession } from './LiveMarkdownEditor'
import type { EditorTextSurface } from './editor-text-surface'

beforeAll(() => {
  const rect = new DOMRect(0, 0, 800, 24)
  Range.prototype.getBoundingClientRect = () => rect
  Range.prototype.getClientRects = () => ({ 0: rect, length: 1, item: () => rect, [Symbol.iterator]: function* () { yield rect } }) as DOMRectList
})
afterEach(cleanup)
function fixture(source = 'needle one\nneedle two\nneedle three') {
  let editor: EditorTextSurface
  let value = source
  const onChange = vi.fn((next: string) => { value = next })
  const props = { documentId: 'structure-a', sessions: new Map<string, MarkdownEditorSession>(), value: source, readOnly: false, textScale: 1,
    components: {}, urlTransform: defaultUrlTransform, resolveUrl: (url: string) => url, scopeId: 'structure-a', onChange,
    onMount: (handle: EditorTextSurface) => { editor = handle } }
  return { props, onChange, editor: () => editor, value: () => value }
}
const run = (editor: EditorTextSurface, id: string) => act(() => { void editor.getAction!(id)!.run() })
const native = (container: HTMLElement) => EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!
const field = (container: HTMLElement, name: string) => container.querySelector<HTMLInputElement>(`.cm-search input[name="${name}"]`)!
const button = (container: HTMLElement, name: string) => container.querySelector<HTMLButtonElement>(`.cm-search button[name="${name}"]`)!
const panel = (container: HTMLElement) => container.querySelector<HTMLElement>('.cm-search')!
const replaceRow = (container: HTMLElement) => panel(container).querySelector<HTMLElement>('.live-md-replace-part')!
const ready = (container: HTMLElement) => waitFor(() => expect(panel(container).querySelector('.live-md-find-part')).toBeTruthy())

describe('Markdown find widget structure and native search state', () => {
  it('opens only the find row at the top and groups the existing inputs and controls with Monaco icons', async () => {
    const state = fixture(), rendered = render(<LiveMarkdownEditor {...state.props} />)
    run(state.editor(), 'actions.find'); await ready(rendered.container)
    expect(panel(rendered.container).parentElement!.classList.contains('cm-panels-top')).toBe(true)
    expect(panel(rendered.container).getAttribute('role')).toBe('dialog')
    expect(replaceRow(rendered.container).hidden).toBe(true)
    expect(button(rendered.container, 'toggleReplace').getAttribute('aria-expanded')).toBe('false')
    expect(field(rendered.container, 'search').closest('.live-md-find-input')).toBeTruthy()
    const controls = within(panel(rendered.container))
    for (const [name, label, icon] of [['prev', '上一个匹配项', 'arrow-up'], ['next', '下一个匹配项', 'arrow-down'], ['close', '关闭搜索', 'close']]) {
      expect(controls.getByRole('button', { name: label })).toBe(button(rendered.container, name))
      expect(button(rendered.container, name).querySelector(`.codicon-${icon}`)).toBeTruthy()
    }
    for (const [name, label, icon] of [['case', '区分大小写', 'case-sensitive'], ['word', '全词匹配', 'whole-word'], ['re', '正则表达式', 'regex']]) {
      expect(controls.getByRole('checkbox', { name: label })).toBe(field(rendered.container, name))
      expect(field(rendered.container, name).closest('label')!.querySelector(`.codicon-${icon}`)).toBeTruthy()
    }
    expect(document.activeElement).toBe(field(rendered.container, 'search'))
    expect(state.onChange).not.toHaveBeenCalled()
  })

  it('toggles replacement without recreating inputs or committing their pending text', async () => {
    const state = fixture(), rendered = render(<LiveMarkdownEditor {...state.props} />)
    run(state.editor(), 'actions.find'); await ready(rendered.container)
    const search = field(rendered.container, 'search'), replace = field(rendered.container, 'replace')
    fireEvent.input(search, { target: { value: 'pending query' } })
    fireEvent.input(replace, { target: { value: 'pending replacement' } })
    const query = getSearchQuery(native(rendered.container).state)
    fireEvent.click(button(rendered.container, 'toggleReplace'))
    await waitFor(() => expect(replaceRow(rendered.container).hidden).toBe(false))
    expect(button(rendered.container, 'toggleReplace').getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(button(rendered.container, 'toggleReplace'))
    await waitFor(() => expect(replaceRow(rendered.container).hidden).toBe(true))
    expect(field(rendered.container, 'search')).toBe(search); expect(field(rendered.container, 'replace')).toBe(replace)
    expect([search.value, replace.value]).toEqual(['pending query', 'pending replacement'])
    expect(getSearchQuery(native(rendered.container).state).eq(query)).toBe(true)
    expect(state.onChange).not.toHaveBeenCalled()
  })

  it('explicit replacement reveals the row and preserves the existing query and replacement focus contract', async () => {
    const state = fixture(), rendered = render(<LiveMarkdownEditor {...state.props} />)
    run(state.editor(), 'actions.find'); await ready(rendered.container)
    run(state.editor(), 'editor.action.startFindReplaceAction')
    expect(replaceRow(rendered.container).hidden).toBe(false)
    expect(document.activeElement).toBe(field(rendered.container, 'search'))
    fireEvent.change(field(rendered.container, 'search'), { target: { value: 'needle' } })
    fireEvent.click(button(rendered.container, 'toggleReplace'))
    run(state.editor(), 'editor.action.startFindReplaceAction')
    expect(replaceRow(rendered.container).hidden).toBe(false)
    expect(document.activeElement).toBe(field(rendered.container, 'replace'))
    expect(getSearchQuery(native(rendered.container).state).search).toBe('needle')
    expect(state.onChange).not.toHaveBeenCalled()
  })

  it('uses the native replace command and retains its Undo/Redo history through collapse and close', async () => {
    const state = fixture(), rendered = render(<LiveMarkdownEditor {...state.props} />)
    run(state.editor(), 'editor.action.startFindReplaceAction'); await ready(rendered.container)
    fireEvent.change(field(rendered.container, 'search'), { target: { value: 'needle' } })
    fireEvent.change(field(rendered.container, 'replace'), { target: { value: 'updated' } })
    fireEvent.click(button(rendered.container, 'replaceAll'))
    expect(state.value()).toBe('updated one\nupdated two\nupdated three')
    const view = native(rendered.container), history = [undoDepth(view.state), redoDepth(view.state)]
    fireEvent.click(button(rendered.container, 'toggleReplace')); fireEvent.click(button(rendered.container, 'close'))
    run(state.editor(), 'actions.find'); await ready(rendered.container)
    expect(replaceRow(rendered.container).hidden).toBe(true)
    expect([undoDepth(view.state), redoDepth(view.state)]).toEqual(history)
    run(state.editor(), 'undo'); expect(state.value()).toBe(state.props.value)
    run(state.editor(), 'redo'); expect(state.value()).toBe('updated one\nupdated two\nupdated three')
  })

  it('retains an expanded state on close/reopen and scopes it to the cached document', async () => {
    const a = fixture(), first = render(<LiveMarkdownEditor {...a.props} />)
    run(a.editor(), 'editor.action.startFindReplaceAction'); await ready(first.container)
    fireEvent.change(field(first.container, 'search'), { target: { value: 'needle' } })
    fireEvent.click(button(first.container, 'close')); run(a.editor(), 'actions.find'); await ready(first.container)
    expect(replaceRow(first.container).hidden).toBe(false); first.unmount()
    const b = fixture('other buffer'), second = render(<LiveMarkdownEditor {...b.props} documentId="structure-b" sessions={a.props.sessions} />)
    run(b.editor(), 'actions.find'); await ready(second.container)
    expect(replaceRow(second.container).hidden).toBe(true); expect(field(second.container, 'search').value).toBe(''); second.unmount()
    const restored = render(<LiveMarkdownEditor {...a.props} />); await ready(restored.container)
    expect(replaceRow(restored.container).hidden).toBe(false); expect(field(restored.container, 'search').value).toBe('needle')
    expect(a.onChange).not.toHaveBeenCalled(); expect(b.onChange).not.toHaveBeenCalled()
  })

  it('keeps read-only Find available with no replacement controls', async () => {
    const state = fixture(), rendered = render(<LiveMarkdownEditor {...state.props} readOnly />)
    run(state.editor(), 'actions.find'); await ready(rendered.container)
    expect(field(rendered.container, 'replace')).toBeNull()
    expect(button(rendered.container, 'toggleReplace')).toBeNull()
    expect(state.editor().getAction!('editor.action.startFindReplaceAction')).toBeNull()
    fireEvent.change(field(rendered.container, 'search'), { target: { value: 'needle' } })
    fireEvent.click(button(rendered.container, 'next'))
    await waitFor(() => expect(panel(rendered.container).querySelector('.live-md-find-results')!.textContent).toBe('1/3'))
    expect(state.onChange).not.toHaveBeenCalled()
  })

  it('localizes grouped icon controls without losing open replacement input, focus, query flags or dirty history', async () => {
    const state = fixture(), rendered = render(<LanguageProvider locale="en-US"><LiveMarkdownEditor {...state.props} /></LanguageProvider>)
    run(state.editor(), 'editor.action.startFindReplaceAction'); await ready(rendered.container)
    const view = native(rendered.container)
    act(() => state.editor().executeEdits('draft', [{ range: { startLineNumber: 3, startColumn: 13, endLineNumber: 3, endColumn: 13 }, text: ' draft' }]))
    fireEvent.change(field(rendered.container, 'search'), { target: { value: '(needle)' } })
    for (const name of ['case', 're', 'word']) fireEvent.click(field(rendered.container, name))
    const search = field(rendered.container, 'search'), replace = field(rendered.container, 'replace'), query = getSearchQuery(view.state)
    fireEvent.input(replace, { target: { value: '$1 pending' } }); replace.focus(); replace.setSelectionRange(2, 5)
    const history = [undoDepth(view.state), redoDepth(view.state)], doc = view.state.doc
    rendered.rerender(<LanguageProvider locale="zh-CN"><LiveMarkdownEditor {...state.props} value={state.value()} /></LanguageProvider>)
    await waitFor(() => expect(button(rendered.container, 'toggleReplace').getAttribute('aria-label')).toBe('查找并替换'))
    expect(field(rendered.container, 'search')).toBe(search); expect(field(rendered.container, 'replace')).toBe(replace)
    expect(replaceRow(rendered.container).hidden).toBe(false); expect(document.activeElement).toBe(replace)
    expect([replace.value, replace.selectionStart, replace.selectionEnd]).toEqual(['$1 pending', 2, 5])
    expect(getSearchQuery(view.state).eq(query)).toBe(true); expect(view.state.doc).toBe(doc)
    expect([undoDepth(view.state), redoDepth(view.state)]).toEqual(history)
    expect(state.onChange).toHaveBeenCalledOnce()
  })
})
