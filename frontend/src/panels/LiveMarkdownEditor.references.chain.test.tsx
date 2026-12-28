/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { defaultUrlTransform, type Components } from 'react-markdown'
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

const forms = [
  { name: 'full', body: '[Guide][guide]', table: '[Table guide][guide]', image: '![Diagram][diagram]' },
  { name: 'collapsed', body: '[Guide][]', table: '[Guide][]', image: '![Diagram][]' },
  { name: 'shortcut', body: '[Guide]', table: '[Guide]', image: '![Diagram]' },
]
const definitions = (suffix = 'a') => `[guide]: ./guide-${suffix}.html "Guide title"\n[diagram]: ./diagram-${suffix}.svg "Image title"`
const contents = (form = forms[0]) => `${form.body}\n\n| Target |\n| --- |\n| ${form.table} |\n\n${form.image}`
const sourceFor = (form = forms[0], before = false, suffix = 'a') => before
  ? `${definitions(suffix)}\n\n${contents(form)}` : `${contents(form)}\n\n${definitions(suffix)}`
const native = (container: HTMLElement) => EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!
const bodyLink = (container: HTMLElement) => [...container.querySelectorAll<HTMLAnchorElement>('a.live-md-link')].find(link => !link.closest('table'))

function fixture(source: string, readOnly = false, documentId = 'ref-a', owner = 'owner-a', sessions = new Map<string, MarkdownEditorSession>()) {
  let editor: EditorTextSurface
  let value = source
  const onChange = vi.fn((next: string) => { value = next })
  const resolveUrl = vi.fn((url: string) => url.startsWith('#') ? `#${owner}-${url.slice(1)}`
    : /^(?:https?:|data:|mailto:|tel:)/.test(url) ? url : `/fixture/${owner}/${url.replace(/^\.\//, '')}`)
  const urlTransform = vi.fn(defaultUrlTransform)
  const components: Components = {
    a: ({ node: _node, href, ...props }) => <a {...props} className="live-md-link" href={href ? resolveUrl(href) : href} data-owner={owner} />,
    img: ({ node: _node, src, ...props }) => <img {...props} src={src ? resolveUrl(src) : src} data-owner={owner} />,
    table: ({ node: _node, ...props }) => <div className="live-md-table-scroll"><table {...props} /></div>,
  }
  const props = { documentId, scopeId: owner, sessions, value: source, readOnly, textScale: 1,
    components, urlTransform, resolveUrl, onChange, onMount: (handle: EditorTextSurface) => { editor = handle } }
  return { props, onChange, resolveUrl, urlTransform, editor: () => editor, value: () => value }
}

async function targets(container: HTMLElement, suffix = 'a', owner = 'owner-a') {
  await waitFor(() => {
    expect(bodyLink(container)?.getAttribute('href')).toBe(`/fixture/${owner}/guide-${suffix}.html`)
    expect(container.querySelector('table a')?.getAttribute('href')).toBe(`/fixture/${owner}/guide-${suffix}.html`)
    expect(container.querySelector('.live-md-rendered img')?.getAttribute('src')).toBe(`/fixture/${owner}/diagram-${suffix}.svg`)
  })
  expect(container.querySelector('table a')?.textContent).toMatch(/Guide|guide/)
  expect(container.querySelector('table')?.textContent).not.toContain('][')
  expect(container.querySelector('.live-md-rendered img')?.getAttribute('alt')).toBe('Diagram')
  expect(container.querySelector('.live-md-rendered img')?.getAttribute('title')).toBe('Image title')
}

function replace(container: HTMLElement, editor: EditorTextSurface, needle: string, replacement: string) {
  const doc = native(container).state.doc, source = doc.toString(), from = source.indexOf(needle)
  expect(from).toBeGreaterThanOrEqual(0)
  const start = doc.lineAt(from), end = doc.lineAt(from + needle.length)
  act(() => editor.executeEdits('reference-definition-edit', [{ range: { startLineNumber: start.number,
    startColumn: from - start.from + 1, endLineNumber: end.number, endColumn: from + needle.length - end.from + 1 }, text: replacement }]))
}

describe('Live Markdown reference definitions reach prose, table and image consumers', () => {
  for (const readOnly of [false, true]) for (const before of [false, true]) {
    it.each(forms)(`${readOnly ? 'read-only' : 'editable preview'} uses $name definitions ${before ? 'before' : 'after'} their consumers`, async form => {
      const source = sourceFor(form, before), state = fixture(source, readOnly), rendered = render(<LiveMarkdownEditor {...state.props} />)
      await targets(rendered.container)
      expect(native(rendered.container).state.sliceDoc()).toBe(source)
      expect(state.onChange).not.toHaveBeenCalled()
      expect(state.urlTransform).toHaveBeenCalledWith('./guide-a.html', expect.anything(), expect.anything())
      expect(state.resolveUrl).toHaveBeenCalledWith('./guide-a.html')
      expect(rendered.container.querySelector('.live-md-rendered img')?.getAttribute('data-owner')).toBe('owner-a')
    })
  }

  it('uses parser normalization and the first definition for labels with case and whitespace differences', async () => {
    const source = '[Read][ a  B ]\n\n| Target |\n| --- |\n| [Table][A B] |\n\n![Diagram][PIC]\n\n[a b]: ./first.html\n[A   B]: ./second.html\n[pic]: ./picture.svg'
    const state = fixture(source, true), rendered = render(<LiveMarkdownEditor {...state.props} />)
    await waitFor(() => expect(bodyLink(rendered.container)?.getAttribute('href')).toBe('/fixture/owner-a/first.html'))
    expect(rendered.container.querySelector('table a')?.getAttribute('href')).toBe('/fixture/owner-a/first.html')
    expect(rendered.container.querySelector('.live-md-rendered img')?.getAttribute('src')).toBe('/fixture/owner-a/picture.svg')
    expect(native(rendered.container).state.sliceDoc()).toBe(source)
  })

  it('recognizes definitions nested in a block quote without copying its source markers into widgets', async () => {
    const source = `${contents()}\n\n> ${definitions().replace('\n', '\n> ')}`
    const state = fixture(source, true), rendered = render(<LiveMarkdownEditor {...state.props} />)
    await targets(rendered.container)
    expect(rendered.container.querySelector('table blockquote')).toBeNull()
    expect(native(rendered.container).state.sliceDoc()).toBe(source)
  })

  it.each([false, true])('keeps undefined reference syntax as text in readOnly=%s', async readOnly => {
    const source = contents(), state = fixture(source, readOnly), rendered = render(<LiveMarkdownEditor {...state.props} />)
    await waitFor(() => expect(rendered.container.querySelector('table')).not.toBeNull())
    expect(bodyLink(rendered.container)).toBeUndefined()
    expect(rendered.container.querySelector('table a')).toBeNull()
    expect(rendered.container.querySelector('.live-md-rendered img')).toBeNull()
    expect(rendered.container.querySelector('table')?.textContent).toContain('[Table guide][guide]')
    expect(native(rendered.container).state.sliceDoc()).toBe(source)
    expect(state.onChange).not.toHaveBeenCalled()
  })

  it('keeps inline URL controls and code-contained fake definitions independent', async () => {
    const source = '[Inline](./direct.html)\n\n| Target |\n| --- |\n| [Inline](./direct.html) |\n\n![Inline](./direct.svg)\n\n[Missing][fake]\n\n```md\n[fake]: ./must-not-resolve.html\n```'
    const state = fixture(source, true), rendered = render(<LiveMarkdownEditor {...state.props} />)
    await waitFor(() => expect(rendered.container.querySelector('.live-md-rendered img')?.getAttribute('src')).toBe('/fixture/owner-a/direct.svg'))
    expect(bodyLink(rendered.container)?.getAttribute('href')).toBe('/fixture/owner-a/direct.html')
    expect(rendered.container.querySelector('table a')?.getAttribute('href')).toBe('/fixture/owner-a/direct.html')
    expect(rendered.container.querySelector('pre')?.textContent).toContain('[fake]: ./must-not-resolve.html')
    expect([...rendered.container.querySelectorAll('a')].some(link => link.textContent === 'Missing')).toBe(false)
  })

  it('updates existing widgets after only the definition changes and preserves caret and native history', async () => {
    const source = sourceFor(), state = fixture(source), rendered = render(<LiveMarkdownEditor {...state.props} />), view = native(rendered.container)
    await targets(rendered.container)
    act(() => state.editor().setSelection({ startLineNumber: 1, startColumn: 2, endLineNumber: 1, endColumn: 4 }))
    const selection = { from: view.state.selection.main.from, to: view.state.selection.main.to }
    replace(rendered.container, state.editor(), definitions(), definitions('b'))
    await targets(rendered.container, 'b')
    expect({ from: view.state.selection.main.from, to: view.state.selection.main.to }).toEqual(selection)
    expect(state.value()).toBe(source.replace(definitions(), definitions('b')))
    expect([undoDepth(view.state), redoDepth(view.state)]).toEqual([1, 0])
    act(() => { void state.editor().getAction!('undo')!.run() })
    await targets(rendered.container)
    expect(view.state.sliceDoc()).toBe(source)
    act(() => { void state.editor().getAction!('redo')!.run() })
    await targets(rendered.container, 'b')
    expect(state.onChange).toHaveBeenCalledTimes(3)
  })

  it('removes rendered targets when only definitions are deleted and restores them with native Undo', async () => {
    const source = sourceFor(), state = fixture(source), rendered = render(<LiveMarkdownEditor {...state.props} />)
    await targets(rendered.container)
    replace(rendered.container, state.editor(), definitions(), '')
    await waitFor(() => expect(rendered.container.querySelector('.live-md-rendered img')).toBeNull())
    expect(bodyLink(rendered.container)).toBeUndefined()
    expect(rendered.container.querySelector('table a')).toBeNull()
    expect(rendered.container.querySelector('table')?.textContent).toContain('[Table guide][guide]')
    act(() => { void state.editor().getAction!('undo')!.run() })
    await targets(rendered.container)
    expect(native(rendered.container).state.sliceDoc()).toBe(source)
  })

  it('shows source for the active table and restores reference preview after actual focus leaves', async () => {
    const state = fixture(sourceFor()), rendered = render(<LiveMarkdownEditor {...state.props} />)
    await targets(rendered.container)
    act(() => state.editor().setSelection({ startLineNumber: 3, startColumn: 1, endLineNumber: 3, endColumn: 1 }))
    fireEvent.focus(rendered.container.querySelector('.cm-content')!)
    await waitFor(() => expect(rendered.container.querySelector('table')).toBeNull())
    expect(rendered.container.textContent).toContain('| Target |')
    fireEvent.blur(rendered.container.querySelector('.cm-content')!)
    await targets(rendered.container)
    expect(state.onChange).not.toHaveBeenCalled()
  })

  it('keeps same-name definitions and dirty cached documents isolated by their real owner', async () => {
    const sessions = new Map<string, MarkdownEditorSession>(), a = fixture(sourceFor(), false, 'a', 'owner-a', sessions)
    const first = render(<LiveMarkdownEditor {...a.props} />)
    await targets(first.container)
    replace(first.container, a.editor(), definitions(), definitions('b'))
    await targets(first.container, 'b'); first.unmount()
    const b = fixture(sourceFor(forms[1], true, 'c'), false, 'b', 'owner-b', sessions), second = render(<LiveMarkdownEditor {...b.props} />)
    await targets(second.container, 'c', 'owner-b'); second.unmount()
    const restored = render(<LiveMarkdownEditor {...a.props} value={a.value()} />)
    await targets(restored.container, 'b')
    expect(native(restored.container).state.sliceDoc()).toBe(a.value())
    expect(b.onChange).not.toHaveBeenCalled()
    expect(a.onChange).toHaveBeenCalledTimes(1)
  })

  it('runs reference fragment links through the real scoped source-heading navigation', async () => {
    const source = '[Jump][go]\n\n## Target\n\n[go]: #target', state = fixture(source, true), rendered = render(<LiveMarkdownEditor {...state.props} />)
    const link = bodyLink(rendered.container)
    expect(link?.getAttribute('href')).toBe('#owner-a-target')
    fireEvent.click(link!)
    await waitFor(() => expect(native(rendered.container).state.selection.main.from).toBe(source.indexOf('## Target')))
    expect(native(rendered.container).state.sliceDoc()).toBe(source)
    expect(state.onChange).not.toHaveBeenCalled()
  })

  for (const reference of [false, true]) {
    it.each([
      { name: 'Meta-click', readOnly: false, metaKey: true, ctrlKey: false },
      { name: 'Ctrl-click', readOnly: false, metaKey: false, ctrlKey: true },
      { name: 'read-only click', readOnly: true, metaKey: false, ctrlKey: false },
      { name: 'editable source click', readOnly: false, metaKey: false, ctrlKey: false },
    ])(`keeps the existing browser default contract for ${reference ? 'reference' : 'inline'} $name`, async modifiers => {
      const source = reference ? '[Guide][guide]\n\n[guide]: ./guide-a.html' : '[Guide](./guide-a.html)'
      const state = fixture(source, modifiers.readOnly), rendered = render(<LiveMarkdownEditor {...state.props} />)
      await waitFor(() => expect(bodyLink(rendered.container)?.getAttribute('href')).toBe('/fixture/owner-a/guide-a.html'))
      let prevented: boolean | undefined
      const observeDefault = (event: MouseEvent) => { prevented = event.defaultPrevented; event.preventDefault() }
      document.addEventListener('click', observeDefault, { once: true })
      fireEvent.click(bodyLink(rendered.container)!, modifiers)
      expect(prevented).toBe(!(modifiers.readOnly || modifiers.metaKey || modifiers.ctrlKey))
      expect(native(rendered.container).state.sliceDoc()).toBe(source)
      expect(state.onChange).not.toHaveBeenCalled()
    })
  }

  it('applies the existing URL filter to reference destinations before owner resolution', async () => {
    const source = '[Unsafe][bad]\n\n| Target |\n| --- |\n| [Unsafe][bad] |\n\n![Diagram][bad]\n\n[bad]: javascript:alert(1)'
    const state = fixture(source, true), rendered = render(<LiveMarkdownEditor {...state.props} />)
    await waitFor(() => expect(rendered.container.querySelector('table a')).not.toBeNull())
    expect(bodyLink(rendered.container)).toBeUndefined()
    expect(rendered.container.querySelector('.cm-content span.live-md-link-blocked[data-blocked-link="true"]')).not.toBeNull()
    expect(rendered.container.querySelector('table a')?.getAttribute('href')).toBe('')
    expect(rendered.container.querySelector('.live-md-rendered img')?.getAttribute('src')).toBe('')
    expect(state.resolveUrl).not.toHaveBeenCalledWith('javascript:alert(1)')
    expect(native(rendered.container).state.sliceDoc()).toBe(source)
  })
})
