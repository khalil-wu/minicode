/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as monaco from 'monaco-editor/editor/editor.api.js'
import { typescript as ts } from 'monaco-editor/languages/features/typescript/lib/typescriptServices.js'
import { LanguageProvider } from '../i18n'
import { readWorkspaceProjectIndex, type WorkspaceProjectIndex } from '../protocol/workspace'
import { useAppStore } from '../stores'
import { clearEditorWorkspaceBufferCacheForTests } from '../stores/shared-helpers'
import { ProblemsWorkspace } from './ProblemsWorkspace'
import { editorModelUri, loadMiniCodeLanguageServices } from './monaco-language-services'
import { WorkspaceTypeScriptService } from './workspace-typescript-service'
import { WORKSPACE_TYPESCRIPT_METADATA_URI } from './workspace-typescript-contract'

const runtime = vi.hoisted(() => {
  Object.defineProperty(globalThis, 'matchMedia', { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) })
  return { service: null as unknown as WorkspaceTypeScriptService, sources: {} as Record<string, string> }
})
vi.mock('monaco-editor/languages/definitions/typescript/register.js', () => ({}))
vi.mock('monaco-editor/languages/definitions/javascript/register.js', () => ({}))
vi.mock('../protocol/workspace', () => ({
  readWorkspaceProjectIndex: vi.fn(async (root: string): Promise<WorkspaceProjectIndex> => ({ workspace_root: root, complete: true, issues: [], files: [
    { path: 'tsconfig.json', content: '{"compilerOptions":{"strict":true},"include":["src/**/*.ts"]}', content_hash: 'config-hash', kind: 'config' },
    { path: 'src/unopened.ts', content: runtime.sources[root], content_hash: 'source-hash', kind: 'source' },
  ] })),
  readWorkspaceFile: vi.fn(async (path: string, root: string) => ({ path, content: runtime.sources[root], content_hash: 'source-hash', size_bytes: runtime.sources[root].length })),
}))
vi.mock('./monaco-language-services', async (original) => ({
  ...await original<typeof import('./monaco-language-services')>(),
  configureMiniCodeMonacoWorkers: vi.fn(), loadMiniCodeLanguageServices: vi.fn(async () => {}),
  setWorkspaceTypeScriptFiles: (metadata: unknown, files: Array<{ filePath: string; content: string }>) => {
    const extras = Object.fromEntries(files.map((file) => [file.filePath, { content: file.content, version: 1 }]))
    extras[WORKSPACE_TYPESCRIPT_METADATA_URI] = { content: JSON.stringify(metadata), version: 1 }
    runtime.service = new WorkspaceTypeScriptService({ getMirrorModels: () => monaco.editor.getModels().map((model) => ({ uri: model.uri, version: model.getVersionId(), getValue: () => model.getValue() })) }, {
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.NodeJs }, extraLibs: extras,
    })
  },
  getWorkspaceTypeScriptWorker: vi.fn(async () => runtime.service),
  syncWorkspaceTypeScriptModels: vi.fn(async () => ({ configurationRequests: async () => [], dependencyRequests: async () => [], configurationDiagnostics: async () => [], addConfigurationFiles: async () => {} })),
}))

function deferred() {
  let resolve!: () => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const onErrorCount = vi.fn<(count: number | null) => void>()
const Fixture = ({ visible = true }) => <LanguageProvider locale="zh-CN"><ProblemsWorkspace visible={visible} onErrorCount={onErrorCount} /></LanguageProvider>
const refresh = () => fireEvent.click(screen.getByRole('button', { name: '刷新代码问题' }))
const loading = () => expect(screen.getByRole('status').textContent).toContain('正在建立项目索引并读取诊断')
const alphaDiagnostic = () => screen.findByText(/Cannot find name 'mesage'/, {}, { timeout: 5000 })
const betaDiagnostic = () => screen.findByText(/Cannot find name 'betaTypo'/, {}, { timeout: 5000 })
const load = vi.mocked(loadMiniCodeLanguageServices)

beforeAll(() => { ['typescript', 'javascript', 'json'].forEach((id) => monaco.languages.register({ id })) })
beforeEach(() => {
  vi.clearAllMocks()
  load.mockReset().mockResolvedValue(undefined)
  clearEditorWorkspaceBufferCacheForTests(); localStorage.clear()
  runtime.sources = { '/project': 'export const message = "hello";\nexport const result = mesage;', '/other': 'export const beta = 1;\nexport const result = betaTypo;' }
  useAppStore.setState({ workingDirectory: '/project', editorTabs: [], editorOpenRequests: [], activeEditorOpenRequestId: null, activeTabPath: null, activeEditorPath: null,
    fileChanges: [], draft: '', sideChats: {}, panelSlots: [{ id: 'chat', kind: 'chat', focused: true }, { id: 'editor', kind: 'editor' }] })
})
afterEach(() => { cleanup(); monaco.editor.getModels().forEach((model) => model.dispose()); clearEditorWorkspaceBufferCacheForTests(); localStorage.clear() })

describe('ProblemsWorkspace initialization and refresh chain', () => {
  it('retries a failed cold language load through the real refresh button and diagnoses an unopened source', async () => {
    load.mockRejectedValueOnce(new Error('Initial language load failed'))
    render(<Fixture />)
    expect((await screen.findByRole('alert')).textContent).toContain('Initial language load failed')
    expect(onErrorCount).toHaveBeenLastCalledWith(null)
    expect(readWorkspaceProjectIndex).not.toHaveBeenCalled()
    refresh()
    loading()
    expect(screen.queryByRole('alert')).toBeNull()
    await alphaDiagnostic()
    expect(load).toHaveBeenCalledTimes(2)
    expect(readWorkspaceProjectIndex).toHaveBeenCalledOnce()
    expect(useAppStore.getState().editorTabs).toEqual([])
    expect(monaco.editor.getModels()).toEqual([])
    expect(onErrorCount).toHaveBeenLastCalledWith(1)
  })

  it('publishes a new retry error, clears it on the next attempt and can recover after two failures', async () => {
    const retry = deferred()
    load.mockRejectedValueOnce(new Error('First load failed')).mockImplementationOnce(() => retry.promise)
    render(<Fixture />)
    await screen.findByText(/First load failed/)
    refresh()
    loading()
    expect(screen.queryByText(/First load failed/)).toBeNull()
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2))
    await act(async () => retry.reject(new Error('Retry load failed')))
    expect((await screen.findByRole('alert')).textContent).toContain('Retry load failed')
    expect(readWorkspaceProjectIndex).not.toHaveBeenCalled()
    refresh()
    loading()
    expect(screen.queryByRole('alert')).toBeNull()
    await alphaDiagnostic()
    expect(load).toHaveBeenCalledTimes(3)
    expect(onErrorCount).toHaveBeenLastCalledWith(1)
  })

  it('coalesces repeated refresh clicks while the cold initialization is pending', async () => {
    const pending = deferred()
    load.mockImplementationOnce(() => pending.promise)
    render(<Fixture />)
    await waitFor(() => expect(load).toHaveBeenCalledOnce())
    for (let click = 0; click < 12; click++) refresh()
    loading()
    expect(load).toHaveBeenCalledOnce()
    await act(async () => pending.resolve())
    await alphaDiagnostic()
    expect(load).toHaveBeenCalledOnce()
    expect(readWorkspaceProjectIndex).toHaveBeenCalledOnce()
  })

  it('coalesces repeated refresh clicks during a pending retry after failure', async () => {
    const retry = deferred()
    load.mockRejectedValueOnce(new Error('Cold load failed')).mockImplementationOnce(() => retry.promise)
    render(<Fixture />)
    await screen.findByText(/Cold load failed/)
    for (let click = 0; click < 12; click++) refresh()
    loading()
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2))
    expect(readWorkspaceProjectIndex).not.toHaveBeenCalled()
    await act(async () => retry.resolve())
    await alphaDiagnostic()
    expect(load).toHaveBeenCalledTimes(2)
    expect(readWorkspaceProjectIndex).toHaveBeenCalledOnce()
  })

  it('refreshes a ready index without reloading language services or replacing a dirty model', async () => {
    const model = monaco.editor.createModel('export const dirty = 1;', 'typescript', monaco.Uri.parse(editorModelUri('src/dirty.ts', '/project')))
    render(<Fixture />)
    await alphaDiagnostic()
    runtime.sources['/project'] = 'export const result = refreshedTypo;'
    refresh()
    await screen.findByText(/Cannot find name 'refreshedTypo'/)
    expect(screen.queryByText(/Cannot find name 'mesage'/)).toBeNull()
    expect(load).toHaveBeenCalledOnce()
    expect(readWorkspaceProjectIndex).toHaveBeenCalledTimes(2)
    expect(monaco.editor.getModel(model.uri)).toBe(model)
    expect(model.getValue()).toBe('export const dirty = 1;')
  })

  it.each(['success', 'error'] as const)('retires a pending initialization on close before its late %s and initializes on reopen', async (outcome) => {
    const pending = deferred()
    load.mockImplementationOnce(() => pending.promise)
    const { rerender } = render(<Fixture />)
    await waitFor(() => expect(load).toHaveBeenCalledOnce())
    rerender(<Fixture visible={false} />)
    await act(async () => outcome === 'success' ? pending.resolve() : pending.reject(new Error('Closed owner load failed')))
    expect(readWorkspaceProjectIndex).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(onErrorCount).toHaveBeenLastCalledWith(null)
    refresh()
    expect(load).toHaveBeenCalledOnce()
    rerender(<Fixture />)
    await alphaDiagnostic()
    expect(load).toHaveBeenCalledTimes(2)
    expect(readWorkspaceProjectIndex).toHaveBeenCalledOnce()
  })

  it.each(['success', 'error'] as const)('keeps workspace B current when workspace A initialization returns a late %s', async (outcome) => {
    const pending = deferred()
    load.mockImplementationOnce(() => pending.promise)
    render(<Fixture />)
    await waitFor(() => expect(load).toHaveBeenCalledOnce())
    act(() => useAppStore.setState({ workingDirectory: '/other' }))
    await betaDiagnostic()
    await act(async () => outcome === 'success' ? pending.resolve() : pending.reject(new Error('Retired A load failed')))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/Cannot find name 'mesage'/)).toBeNull()
    expect(screen.getByText('/other/src/unopened.ts')).toBeTruthy()
    expect(readWorkspaceProjectIndex).toHaveBeenCalledOnce()
    expect(readWorkspaceProjectIndex).toHaveBeenLastCalledWith('/other', true, expect.any(AbortSignal), undefined, undefined)
    expect(onErrorCount).toHaveBeenLastCalledWith(1)
  })

  it.each(['success', 'error'] as const)('retires a pending retry when switching workspaces before its late %s', async (outcome) => {
    const retry = deferred()
    load.mockRejectedValueOnce(new Error('A cold load failed')).mockImplementationOnce(() => retry.promise)
    render(<Fixture />)
    await screen.findByText(/A cold load failed/)
    refresh()
    loading()
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2))
    act(() => useAppStore.setState({ workingDirectory: '/other' }))
    await betaDiagnostic()
    await act(async () => outcome === 'success' ? retry.resolve() : retry.reject(new Error('Retired A retry failed')))
    expect(load).toHaveBeenCalledTimes(3)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/Cannot find name 'mesage'/)).toBeNull()
    expect(readWorkspaceProjectIndex).toHaveBeenCalledOnce()
    expect(screen.getByText('/other/src/unopened.ts')).toBeTruthy()
    expect(onErrorCount).toHaveBeenLastCalledWith(1)
  })

  it('preserves a dirty Monaco model, native Undo/Redo, drafts and the real editor navigation request through retry', async () => {
    const path = 'src/unopened.ts'
    const original = runtime.sources['/project']
    useAppStore.getState().openEditorTab(path)
    useAppStore.getState().openEditorFile(path, 'dirty.ts', { exact: true, line: 1, column: 14, endLine: 1, endColumn: 19 })
    useAppStore.setState((state) => ({ editorTabs: state.editorTabs.map((tab) => ({ ...tab, original, content: original, contentHash: 'source-hash', loading: false, error: null, externalChanged: false })),
      draft: 'Main draft retained', sideChats: { side: { id: 'side', messages: [], isStreaming: false, draft: 'Side draft retained', workspaceRoot: '/project' } } }))
    const model = monaco.editor.createModel(original, 'typescript', monaco.Uri.parse(editorModelUri(path, '/project')))
    model.pushStackElement()
    const start = model.getPositionAt(original.indexOf('hello'))
    const end = model.getPositionAt(original.indexOf('hello') + 'hello'.length)
    model.pushEditOperations([], [{ range: new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column), text: 'edited' }], () => null)
    model.pushStackElement()
    useAppStore.getState().updateTabContent(path, model.getValue())
    const dirty = model.getValue()
    const version = model.getAlternativeVersionId()
    const before = useAppStore.getState()
    const tabs = before.editorTabs
    const requests = before.editorOpenRequests
    const activeRequest = before.activeEditorOpenRequestId
    const sideChats = before.sideChats
    load.mockRejectedValueOnce(new Error('Language load interrupted'))
    render(<Fixture />)
    await screen.findByText(/Language load interrupted/)
    refresh()
    await alphaDiagnostic()
    expect(monaco.editor.getModel(model.uri)).toBe(model)
    expect(model.getValue()).toBe(dirty)
    expect(model.getAlternativeVersionId()).toBe(version)
    expect(useAppStore.getState().editorTabs).toEqual(tabs)
    expect(useAppStore.getState().editorOpenRequests).toBe(requests)
    expect(useAppStore.getState().activeEditorOpenRequestId).toBe(activeRequest)
    expect(requests.at(-1)).toMatchObject({ path, exact: true, line: 1, column: 14, endLine: 1, endColumn: 19 })
    expect(useAppStore.getState().draft).toBe('Main draft retained')
    expect(useAppStore.getState().sideChats).toBe(sideChats)
    await act(async () => { await model.undo() })
    expect(model.getValue()).toBe(original)
    await act(async () => { await model.redo() })
    expect(model.getValue()).toBe(dirty)
    expect(model.getAlternativeVersionId()).toBe(version)
    expect(useAppStore.getState().draft).toBe('Main draft retained')
    expect(useAppStore.getState().sideChats.side.draft).toBe('Side draft retained')
  })
})
