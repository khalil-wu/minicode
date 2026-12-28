/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as monaco from 'monaco-editor/editor/editor.api.js'
import { typescript as ts } from 'monaco-editor/languages/features/typescript/lib/typescriptServices.js'
import { LanguageProvider } from '../i18n'
import { readWorkspaceFile, type WorkspaceProjectIndex } from '../protocol/workspace'
import { useAppStore, waitComposerDraftRecovery } from '../stores'
import { clearEditorWorkspaceBufferCacheForTests } from '../stores/shared-helpers'
import { ProblemsWorkspace } from './ProblemsWorkspace'
import { applyWorkspaceBufferEdits, type WorkspaceBufferEdit } from './apply-workspace-buffer-edits'
import { editorModelUri } from './monaco-language-services'
import { WorkspaceTypeScriptService } from './workspace-typescript-service'
import { WORKSPACE_TYPESCRIPT_METADATA_URI } from './workspace-typescript-contract'

const native = vi.hoisted(() => {
  Object.defineProperty(globalThis, 'matchMedia', { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) })
  return { root: '', service: null as unknown as WorkspaceTypeScriptService, files: {} as Record<string, { content: string; read_only: boolean }>, writes: vi.fn() }
})
vi.mock('monaco-editor/languages/definitions/typescript/register.js', () => ({}))
vi.mock('monaco-editor/languages/definitions/javascript/register.js', () => ({}))
vi.mock('../protocol/api', async load => ({ ...await load<typeof import('../protocol/api')>(),
  fetchDraftModelSelection: async (root: string) => ({ provider: 'custom', current_model: 'fixture', model: 'fixture', available_models: ['fixture'], models_source: 'configured',
    available_model_options: [{ model: 'fixture', reasoning_effort_levels: ['medium'], default_reasoning_effort: 'medium' }], effective_reasoning_effort: 'medium', model_selection_mode: 'default',
    default_model_selection: { provider: 'custom', model: 'fixture', reasoning_effort: 'medium', conversation_id: '', working_directory: root }, available_permission_modes: ['confirm'], feature_flags: {}, composer_commands: [], config_version: 'fixture', config_cwd: root }),
}))
vi.mock('../protocol/workspace', async load => ({ ...await load<typeof import('../protocol/workspace')>(),
  readWorkspaceProjectIndex: vi.fn(async (root: string): Promise<WorkspaceProjectIndex> => ({ workspace_root: root, complete: true, issues: [], files: [
    { path: 'tsconfig.json', content: '{"compilerOptions":{"strict":true},"include":["src/**/*.ts"]}', content_hash: 'config-hash', read_only: false, kind: 'config' },
    ...Object.entries(native.files).map(([path, file]) => ({ path, ...file, content_hash: `hash:${path}`, size_bytes: file.content.length, kind: 'source' as const })),
  ] })),
  readWorkspaceFile: vi.fn(async (path: string, root: string) => {
    if (root !== native.root) throw new Error('Unexpected workspace owner')
    const relative = path.startsWith(root + '/') ? path.slice(root.length + 1) : path
    const file = native.files[relative]
    if (!file) throw new Error(`Unexpected file transport: ${path}`)
    return { path, ...file, content_hash: `hash:${relative}`, size_bytes: file.content.length }
  }),
  compareWriteWorkspaceFile: native.writes,
}))
vi.mock('./monaco-language-services', async load => ({
  ...await load<typeof import('./monaco-language-services')>(), configureMiniCodeMonacoWorkers: () => {}, loadMiniCodeLanguageServices: async () => {},
  setWorkspaceTypeScriptFiles: (metadata: unknown, files: Array<{ filePath: string; content: string }>) => {
    const extraLibs = Object.fromEntries(files.map(file => [file.filePath, { content: file.content, version: 1 }]))
    extraLibs[WORKSPACE_TYPESCRIPT_METADATA_URI] = { content: JSON.stringify(metadata), version: 1 }
    native.service = new WorkspaceTypeScriptService({ getMirrorModels: () => monaco.editor.getModels().map(model => ({ uri: model.uri, version: model.getVersionId(), getValue: () => model.getValue() })) }, {
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.NodeJs }, extraLibs,
    })
  },
  getWorkspaceTypeScriptWorker: async () => native.service,
  syncWorkspaceTypeScriptModels: async () => ({ configurationRequests: async () => [], dependencyRequests: async () => [], configurationDiagnostics: async () => [], addConfigurationFiles: async () => {} }),
}))
const source = 'export const message = "hello";\nexport const result = mesage;'
const fixture = () => <LanguageProvider locale="zh-CN"><ProblemsWorkspace visible onErrorCount={() => {}} /></LanguageProvider>
const modelFor = (path: string) => monaco.editor.getModel(monaco.Uri.parse(editorModelUri(path, native.root)))
const mainTab = () => useAppStore.getState().editorTabs.find(tab => tab.path.endsWith('main.ts'))
const command = (path: string, readOnly = false): WorkspaceBufferEdit => ({ path, before: 'foo', original: 'foo', contentHash: `hash:${path}`, readOnly, edits: [{ offset: 0, length: 3, text: 'bar' }] })
async function ready() { render(fixture()); await screen.findByText(/Cannot find name 'mesage'/, {}, { timeout: 5000 }); }
async function fixes() { fireEvent.click(screen.getByRole('button', { name: /查看修复 Cannot find name 'mesage'/ })); }
async function applied() { await fixes(); fireEvent.click(await screen.findByRole('button', { name: /Change spelling to 'message'/ })); await screen.findByText(/已修改/); }
function openMain(readOnly: boolean) {
  const store = useAppStore.getState()
  store.openEditorTab('src/main.ts'); store.markTabLoaded('src/main.ts', source, null, 'hash:src/main.ts', { readOnly })
  return monaco.editor.createModel(source, 'typescript', monaco.Uri.parse(editorModelUri('src/main.ts', native.root)))
}
let sequence = 0
beforeAll(() => ['typescript', 'javascript', 'json'].forEach(id => monaco.languages.register({ id })))
beforeEach(async () => {
  await waitComposerDraftRecovery(); vi.clearAllMocks(); clearEditorWorkspaceBufferCacheForTests(); localStorage.clear()
  native.root = `/readonly-problems-${++sequence}`
  native.files = { 'src/main.ts': { content: source, read_only: false } }
  useAppStore.setState({ workingDirectory: native.root, conversationId: 'readonly-owner', pendingConversationSwitchId: null,
    editorTabs: [], editorOpenRequests: [], activeEditorOpenRequestId: null, activeTabPath: null, activeEditorPath: null, fileChanges: [],
    draft: 'Keep composer draft', sideChats: {}, panelSlots: [{ id: 'chat', kind: 'chat', focused: true }, { id: 'editor', kind: 'editor' }] })
})
afterEach(() => {
  cleanup(); vi.restoreAllMocks(); monaco.editor.getModels().forEach(model => model.dispose()); clearEditorWorkspaceBufferCacheForTests()
  expect(native.writes).not.toHaveBeenCalled(); expect(useAppStore.getState().draft).toBe('Keep composer draft')
})

describe('FE-PROBLEMS-QUICKFIX-CLOSED-READONLY-FILE actual Problems → native TS → buffer/store', () => {
  it('filters an actual available worker fix for an unopened read_only file without any model or dirty tab', async () => {
    native.files['src/main.ts'].read_only = true
    await ready()
    expect(monaco.editor.getModels()).toEqual([]); expect(useAppStore.getState().editorTabs).toEqual([])
    const worker = vi.spyOn(native.service, 'getCodeFixesAtPosition')
    await fixes(); await screen.findByText('当前没有可直接应用的修复。')
    expect(worker).toHaveBeenCalledOnce()
    const actions = await worker.mock.results[0].value
    expect(actions.some(action => /Change spelling to 'message'/.test(action.description))).toBe(true)
    expect(readWorkspaceFile).toHaveBeenCalledWith(`${native.root}/src/main.ts`, native.root)
    expect(monaco.editor.getModels()).toEqual([]); expect(useAppStore.getState().editorTabs).toEqual([])
    expect(screen.queryByText(/已修改.*请检查/)).toBeNull()
  })

  it('keeps an already open readOnly tab and its real native model untouched', async () => {
    native.files['src/main.ts'].read_only = true
    const model = openMain(true); const version = model.getAlternativeVersionId()
    await ready(); await fixes(); await screen.findByText('当前没有可直接应用的修复。')
    expect(modelFor('src/main.ts')).toBe(model); expect(model.getValue()).toBe(source); expect(model.getAlternativeVersionId()).toBe(version)
    expect(mainTab()).toMatchObject({ readOnly: true, content: source, original: source })
    expect(readWorkspaceFile).not.toHaveBeenCalled()
  })

  it('also filters a closed read_only target retained as an actual Monaco model', async () => {
    native.files['src/main.ts'].read_only = true
    const model = monaco.editor.createModel(source, 'typescript', monaco.Uri.parse(editorModelUri('src/main.ts', native.root)))
    const version = model.getAlternativeVersionId()
    await ready(); await fixes(); await screen.findByText('当前没有可直接应用的修复。')
    expect(modelFor('src/main.ts')).toBe(model); expect(model.getValue()).toBe(source); expect(model.getAlternativeVersionId()).toBe(version)
    expect(useAppStore.getState().editorTabs).toEqual([])
  })

  it('keeps a writable unopened fix, disk baseline, native Undo and Redo', async () => {
    await ready(); await applied()
    const model = modelFor('src/main.ts')!
    expect(model.getValue()).toBe(source.replace('result = mesage', 'result = message'))
    expect(mainTab()).toMatchObject({ content: model.getValue(), original: source, contentHash: 'hash:src/main.ts', readOnly: false })
    await act(async () => { await model.undo() }); expect(model.getValue()).toBe(source); expect(mainTab()!.content).toBe(source)
    await act(async () => { await model.redo() }); expect(mainTab()!.content).toBe(model.getValue()); expect(mainTab()!.content).not.toBe(mainTab()!.original)
  })

  it('keeps an open writable fix and protects another dirty native buffer', async () => {
    const model = openMain(false)
    const dirty = monaco.editor.createModel('export const keep = 1;', 'typescript', monaco.Uri.parse(editorModelUri('src/keep.ts', native.root)))
    dirty.pushEditOperations([], [{ range: dirty.getFullModelRange(), text: 'export const keep = 2;' }], () => null)
    const version = dirty.getAlternativeVersionId()
    const store = useAppStore.getState(); store.openEditorTab('src/keep.ts'); store.markTabLoaded('src/keep.ts', 'export const keep = 1;', null, 'keep-hash'); store.updateTabContent('src/keep.ts', dirty.getValue())
    await ready(); await applied()
    expect(modelFor('src/main.ts')).toBe(model); expect(model.getValue()).toContain('result = message')
    expect(dirty.getValue()).toBe('export const keep = 2;'); expect(dirty.getAlternativeVersionId()).toBe(version)
    expect(useAppStore.getState().editorTabs.find(tab => tab.path.endsWith('keep.ts'))).toMatchObject({ content: 'export const keep = 2;', original: 'export const keep = 1;', contentHash: 'keep-hash' })
  })

  it.each([false, true])('rejects an entire mixed explicit bulk command before creating any model (readOnly first=%s)', async first => {
    const files = [command('src/writable.ts'), command('src/readonly.ts', true)]
    if (first) files.reverse()
    await expect(applyWorkspaceBufferEdits(native.root, files, 'mixed target edit')).rejects.toThrow('文件仅供只读')
    expect(monaco.editor.getModels()).toEqual([]); expect(useAppStore.getState().editorTabs).toEqual([])
  })

  it('preserves an existing dirty writable buffer when another target is readOnly', async () => {
    const model = monaco.editor.createModel('foo', 'typescript', monaco.Uri.parse(editorModelUri('src/dirty.ts', native.root)))
    model.pushEditOperations([], [{ range: model.getFullModelRange(), text: 'dirty user text' }], () => null)
    const store = useAppStore.getState(); store.openEditorTab('src/dirty.ts'); store.markTabLoaded('src/dirty.ts', 'foo', null, 'dirty-hash'); store.updateTabContent('src/dirty.ts', model.getValue())
    const version = model.getAlternativeVersionId(); const tabs = useAppStore.getState().editorTabs
    await expect(applyWorkspaceBufferEdits(native.root, [{ ...command('src/dirty.ts'), before: model.getValue(), edits: [{ offset: 0, length: model.getValue().length, text: 'replacement' }] }, command('src/readonly.ts', true)], 'mixed target edit')).rejects.toThrow('文件仅供只读')
    expect(model.getValue()).toBe('dirty user text'); expect(model.getAlternativeVersionId()).toBe(version); expect(useAppStore.getState().editorTabs).toBe(tabs)
    expect(modelFor('src/readonly.ts')).toBeNull()
  })

  it('rejects readonly metadata even when an existing tab was writable', async () => {
    const model = openMain(false); const version = model.getAlternativeVersionId()
    await expect(applyWorkspaceBufferEdits(native.root, [{ path: 'src/main.ts', before: source, readOnly: true, edits: [{ offset: 0, length: 0, text: '// edit\n' }] }], 'permission metadata edit')).rejects.toThrow('文件仅供只读')
    expect(model.getValue()).toBe(source); expect(model.getAlternativeVersionId()).toBe(version); expect(mainTab()!.content).toBe(source)
  })

  it('keeps actual readonly tab checks when edit metadata says writable', async () => {
    const model = openMain(true); const version = model.getAlternativeVersionId()
    await expect(applyWorkspaceBufferEdits(native.root, [{ path: 'src/main.ts', before: source, readOnly: false, edits: [{ offset: 0, length: 0, text: '// edit\n' }] }], 'permission metadata edit')).rejects.toThrow('文件仅供只读')
    expect(model.getValue()).toBe(source); expect(model.getAlternativeVersionId()).toBe(version)
  })

  it('keeps owner rejection before edits and model creation', async () => {
    await expect(applyWorkspaceBufferEdits('/other-workspace', [command('src/writable.ts')], 'wrong owner')).rejects.toThrow('工作区已切换')
    expect(monaco.editor.getModels()).toEqual([]); expect(useAppStore.getState().editorTabs).toEqual([])
  })

  it('keeps writable multi-file native Undo grouping', async () => {
    await applyWorkspaceBufferEdits(native.root, [command('src/first.ts'), command('src/second.ts')], 'writable target edit')
    const first = modelFor('src/first.ts')!, second = modelFor('src/second.ts')!
    expect(first.getValue()).toBe('bar'); expect(second.getValue()).toBe('bar')
    await act(async () => { await first.undo() }); expect(first.getValue()).toBe('foo'); expect(second.getValue()).toBe('foo')
    await act(async () => { await second.redo() }); expect(first.getValue()).toBe('bar'); expect(second.getValue()).toBe('bar')
    expect(useAppStore.getState().editorTabs.every(tab => tab.content === 'bar' && tab.original === 'foo')).toBe(true)
  })
})
