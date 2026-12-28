/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as monaco from 'monaco-editor/editor/editor.api.js'
import { typescript as ts } from 'monaco-editor/languages/features/typescript/lib/typescriptServices.js'
import { WorkspaceTypeScriptService } from './workspace-typescript-service'
import { WORKSPACE_TYPESCRIPT_METADATA_URI } from './workspace-typescript-contract'
import { useAppStore } from '../stores'
import { clearEditorWorkspaceBufferCacheForTests } from '../stores/shared-helpers'
import { useWorkspaceProblems, collectWorkspaceProblems } from './workspace-problems'
import { ProblemsPanel } from './ProblemsPanel'
import { editorModelUri } from './monaco-language-services'
import type { WorkspaceProjectIndex } from '../protocol/workspace'

const runtime = vi.hoisted(() => {
  Object.defineProperty(globalThis, 'matchMedia', { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) })
  return { service: null as unknown as WorkspaceTypeScriptService, source: 'export const message = "hello";\nexport const result = mesage;', root: '/project' }
})
vi.mock('monaco-editor/languages/definitions/typescript/register.js', () => ({}))
vi.mock('monaco-editor/languages/definitions/javascript/register.js', () => ({}))
vi.mock('../protocol/workspace', () => ({
  readWorkspaceProjectIndex: vi.fn(async (root: string): Promise<WorkspaceProjectIndex> => ({ workspace_root: root, complete: true, issues: [], files: [
    { path: 'tsconfig.json', content: '{"compilerOptions":{"strict":true},"include":["src/**/*.ts"]}', content_hash: 'config-hash', kind: 'config' },
    { path: 'src/unopened.ts', content: runtime.source, content_hash: 'source-hash', kind: 'source' },
  ] })),
  readWorkspaceFile: vi.fn(async (path: string) => ({ path, content: runtime.source, content_hash: 'source-hash', size_bytes: runtime.source.length })),
}))
vi.mock('./monaco-language-services', async (original) => ({
  ...await original<typeof import('./monaco-language-services')>(),
  configureMiniCodeMonacoWorkers: vi.fn(), loadMiniCodeLanguageServices: vi.fn(async () => {}),
  setWorkspaceTypeScriptFiles: (metadata: unknown, files: Array<{ filePath: string; content: string }>) => {
    const extras = Object.fromEntries(files.map((file) => [file.filePath, { content: file.content, version: 1 }]))
    extras[WORKSPACE_TYPESCRIPT_METADATA_URI] = { content: JSON.stringify(metadata), version: 1 }
    // Exercise the real native TS service against actual Monaco mirror models.
    runtime.service = new WorkspaceTypeScriptService({ getMirrorModels: () => monaco.editor.getModels().map((model) => ({ uri: model.uri, version: model.getVersionId(), getValue: () => model.getValue() })) }, {
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.NodeJs }, extraLibs: extras,
    })
  },
  getWorkspaceTypeScriptWorker: vi.fn(async () => runtime.service),
  syncWorkspaceTypeScriptModels: vi.fn(async () => ({ configurationRequests: async () => [], dependencyRequests: async () => [], configurationDiagnostics: async () => [], addConfigurationFiles: async () => {} })),
}))
beforeAll(() => { ['typescript', 'javascript', 'json'].forEach((id) => monaco.languages.register({ id })) })
beforeEach(() => {
  clearEditorWorkspaceBufferCacheForTests(); localStorage.clear()
  runtime.source = 'export const message = "hello";\nexport const result = mesage;'
  useAppStore.setState({ workingDirectory: '/project', editorTabs: [], editorOpenRequests: [], activeEditorOpenRequestId: null, activeTabPath: null, activeEditorPath: null,
    fileChanges: [], panelSlots: [{ id: 'chat', kind: 'chat', focused: true }, { id: 'editor', kind: 'editor' }] })
})
afterEach(() => { cleanup(); monaco.editor.getModels().forEach((model) => model.dispose()); clearEditorWorkspaceBufferCacheForTests(); localStorage.clear() })
const Fixture = () => {
  const root = useAppStore((state) => state.workingDirectory)
  const problems = useWorkspaceProblems(root, true)
  return <ProblemsPanel state={problems.state} onRefresh={problems.refresh} onNavigate={problems.navigate} onQuickFixes={problems.quickFixes} onApplyFix={problems.applyFix} />
}

describe('workspace Problems native diagnostics and edits', () => {
  it('starts from no open code tab, diagnoses an unopened source, applies a real worker fix and preserves native Undo', async () => {
    render(<Fixture />)
    // This first diagnostic includes the real cold Monaco/TypeScript initialization.
    const message = await screen.findByText(/Cannot find name 'mesage'/, {}, { timeout: 5000 })
    expect(useAppStore.getState().editorTabs).toHaveLength(0)
    expect(monaco.editor.getModels()).toEqual([])
    expect(screen.getByText('/project/src/unopened.ts')).toBeTruthy()
    fireEvent.click(message)
    expect(useAppStore.getState().workingDirectory).toBe('/project')
    expect(useAppStore.getState().editorOpenRequests.at(-1)).toMatchObject({ path: 'src/unopened.ts', exact: true, line: 2, column: 23, endLine: 2, endColumn: 29 })
    fireEvent.click(screen.getByRole('button', { name: /查看修复 Cannot find name 'mesage'/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Change spelling to 'message'/ }))
    await screen.findByText(/已修改/)
    const model = monaco.editor.getModel(monaco.Uri.parse(editorModelUri('src/unopened.ts', '/project')))!
    expect(model.getValue()).toContain('result = message')
    const tab = useAppStore.getState().editorTabs.find((entry) => entry.path.endsWith('unopened.ts'))!
    expect(tab.content).toContain('result = message')
    expect(tab.original).toContain('result = mesage')
    expect(tab.contentHash).toBe('source-hash')
    expect(tab.content).not.toBe(tab.original)
    await act(async () => { await model.undo() })
    expect(model.getValue()).toContain('result = mesage')
    await waitFor(() => expect(useAppStore.getState().editorTabs.find((entry) => entry.path.endsWith('unopened.ts'))!.content).toContain('result = mesage'))
  })
  it('merges opened web markers and excludes another workspace and synthetic diff resources', async () => {
    render(<Fixture />)
    await screen.findByText(/Cannot find name 'mesage'/)
    const json = monaco.editor.createModel('{}', 'json', monaco.Uri.parse(editorModelUri('config.json', '/project')))
    const foreign = monaco.editor.createModel('{}', 'json', monaco.Uri.parse(editorModelUri('config.json', '/other')))
    const data = { severity: monaco.MarkerSeverity.Error, message: 'Required property', source: 'JSON', startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 2 }
    monaco.editor.setModelMarkers(json, 'json', [data])
    monaco.editor.setModelMarkers(foreign, 'json', [{ ...data, message: 'Foreign property' }])
    const problems = await collectWorkspaceProblems(monaco, '/project')
    expect(problems.some((problem) => problem.message === 'Required property' && problem.source === 'JSON')).toBe(true)
    expect(problems.some((problem) => problem.message === 'Foreign property')).toBe(false)
  })

  it('W5FE2-03: collects Go, Rust, and custom LSP markers without whitelist drops and survives missing script text', async () => {
    ;['go', 'rust', 'vue'].forEach((id) => monaco.languages.register({ id }))
    render(<Fixture />)
    await screen.findByText(/Cannot find name 'mesage'/)

    const goModel = monaco.editor.createModel('package main\n', 'go', monaco.Uri.parse(editorModelUri('main.go', '/project')))
    const rustModel = monaco.editor.createModel('fn main() {}\n', 'rust', monaco.Uri.parse(editorModelUri('src/main.rs', '/project')))
    const customModel = monaco.editor.createModel('<template/>\n', 'vue', monaco.Uri.parse(editorModelUri('src/App.vue', '/project')))

    monaco.editor.setModelMarkers(goModel, 'gopls', [{
      severity: monaco.MarkerSeverity.Error, message: 'undefined: foo', source: 'gopls',
      startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 4,
    }])
    monaco.editor.setModelMarkers(rustModel, 'rust-analyzer', [{
      severity: monaco.MarkerSeverity.Warning, message: 'unused variable `x`', source: 'rust-analyzer',
      startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 3,
    }])
    monaco.editor.setModelMarkers(customModel, 'volar', [{
      severity: monaco.MarkerSeverity.Error, message: 'Custom LSP diagnostic', source: 'volar',
      startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 5,
    }])

    const problems = await collectWorkspaceProblems(monaco, '/project')
    expect(problems.some((p) => p.source === 'gopls' && p.message === 'undefined: foo')).toBe(true)
    expect(problems.some((p) => p.source === 'rust-analyzer' && p.message === 'unused variable `x`')).toBe(true)
    expect(problems.some((p) => p.source === 'volar' && p.message === 'Custom LSP diagnostic')).toBe(true)

    // Dispose models and verify collection still works cleanly with undefined getScriptText
    goModel.dispose()
    rustModel.dispose()
    customModel.dispose()
    const spy = vi.spyOn(runtime.service, 'getScriptText').mockResolvedValueOnce(undefined)
    try {
      const resilient = await collectWorkspaceProblems(monaco, '/project', [
        { uri: monaco.Uri.parse(editorModelUri('src/unopened.ts', '/project')), content: runtime.source },
      ])
      expect(resilient.some((p) => p.message.includes("Cannot find name 'mesage'"))).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })

  it('W10FW5-04: computes post-edit selection range on after-text when applying a multiline QuickFix without a loaded Monaco model', async () => {
    let applyFixRef!: ReturnType<typeof useWorkspaceProblems>['applyFix']
    const Harness = () => {
      const root = useAppStore((state) => state.workingDirectory)
      const problems = useWorkspaceProblems(root, true)
      applyFixRef = problems.applyFix
      return null
    }
    const view = render(<Harness />)
    await waitFor(() => expect(applyFixRef).toBeTypeOf('function'))
    // Unmount or force monaco.editor.getModel to return null so the model-less fallback branch runs
    const getModelSpy = vi.spyOn(monaco.editor, 'getModel').mockReturnValue(null)
    try {
      const before = 'const value = helper();'
      const inserted = "import {\n  helper,\n} from './helper';\n"
      await act(async () => {
        await applyFixRef({
          id: 'multiline-import-fix',
          description: 'Add multiline import',
          changes: [{
            path: '/project/src/unopened.ts',
            before,
            original: before,
            contentHash: 'source-hash',
            edits: [{ offset: 0, length: 0, text: inserted }],
          }],
        })
      })
      const openRequest = useAppStore.getState().editorOpenRequests.at(-1)
      expect(openRequest).toMatchObject({
        path: 'src/unopened.ts',
        exact: true,
        line: 1,
        column: 1,
        endLine: 4,
        endColumn: 1,
      })
    } finally {
      getModelSpy.mockRestore()
      view.unmount()
    }
  })
})
