/* Independent review of FE034/036. Reads original probes, adds missing
 * consumers/positive controls, and redirects every result to this directory.
 * No product, existing result, user data, UI, network or real file is changed.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const originalDir = path.join(__dirname, 'inputs');

function replaceOnce(source, oldText, newText) {
  if (source.indexOf(oldText) < 0 || source.indexOf(oldText) !== source.lastIndexOf(oldText)) {
    throw new Error('Expected exactly one patch boundary: ' + oldText.slice(0, 90));
  }
  return source.replace(oldText, newText);
}

const artifactExtension = String.raw`
  // The original probe checked App props but never evaluated editor consumers.
  const consumerRanges = {};
  function componentAst(source, filename, name) {
    const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const fn = ast.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name);
    assert.ok(fn?.body);
    return { ast, fn };
  }
  function variables(ast, fn, names) {
    return fn.body.statements.filter(n => ts.isVariableStatement(n)
      && n.declarationList.declarations.some(d => names.includes(d.name.getText(ast))));
  }
  const routeCases = [];
  for (const [type, source, filename, name, format] of [
    ['spreadsheet', workbookSource, workbookPath, 'WorkbookEditor', 'xlsx'],
    ['spreadsheet', workbookSource, workbookPath, 'WorkbookEditor', 'tsv'],
    ['presentation', presentationSource, presentationPath, 'PresentationEditor', 'pptx'],
  ]) {
    const { ast, fn } = componentAst(source, filename, name);
    const names = ['routeSnapshot', 'effectiveSourceFormat', 'effectiveSourceBytesBase64', 'effectiveDelimiter'];
    const statements = variables(ast, fn, names);
    const helpers = ast.statements.filter(n => ts.isFunctionDeclaration(n) && n.name?.text === 'inferDelimiter');
    navSandbox.exports.openArtifactEditor({artifactType:type,filePath:'/workspace/import.'+format,
      title:'Imported',sourceFormat:format,sourceBytesBase64:'ZmFrZS1ieXRlcw==',delimiter:'\t'});
    const context = {useMemo: fn => fn(),getArtifactEditorRoute:navSandbox.exports.getArtifactEditorRoute,
      filePath:'/workspace/import.'+format,title:'Imported',propSourceFormat:undefined,
      propSourceBytesBase64:undefined,propDelimiter:undefined};
    const code = [...helpers,...statements].map(n=>n.getText(ast)).join('\n')
      + '\nglobalThis.result={format:effectiveSourceFormat,bytes:effectiveSourceBytesBase64'
      + (type==='spreadsheet'?',delimiter:effectiveDelimiter':'') + '};';
    vm.runInNewContext(transpile(code,filename),context);
    assert.equal(context.result.format, format);
    assert.equal(context.result.bytes, 'ZmFrZS1ieXRlcw==');
    if (type==='spreadsheet') assert.equal(context.result.delimiter,'\t');
    consumerRanges[name] = statements.map(n=>[ast.getLineAndCharacterOfPosition(n.getStart(ast)).line+1,
      ast.getLineAndCharacterOfPosition(n.end).line+1]);
    routeCases.push({type,format,received:context.result});
  }

  // Execute the actual WorkbookEditor Save callback, not only markSaved.
  const actualHandle = await artifactSessionClient.create({artifactType:'spreadsheet',
    sessionId:'cross-review-real-save',filePath:'/workspace/real-save.csv',
    initialState:buildInitialSpreadsheetFromCsv(staleDiskCsv,'actual-save',{delimiter:','})});
  const actualEdited = await artifactSessionClient.applyOps(actualHandle.snapshot.sessionId,[
    {type:'cell.set',sheetId:actualHandle.snapshot.state.sheets[0].id,cell:'B2',value:99}]);
  const {ast: wbAst, fn: wbFn}=componentAst(workbookSource,workbookPath,'WorkbookEditor');
  const saveDecl=variables(wbAst,wbFn,['handleSave'])[0];
  const toasts=[];
  let displayed=actualEdited.snapshot;
  const saveContext={snapshot:displayed,snapshotRef:{current:displayed},saving:false,inlineEdit:null,
    filePath:'/workspace/real-save.csv',isEn:true,isDesktop:()=>false,desktop:()=>undefined,
    artifactSessionClient,setSaving(){},setSaveError(){},setSnapshot(fn){displayed=fn(displayed);},
    pushToast:(...args)=>toasts.push(args),savePromiseRef:{current:null}};
  vm.runInNewContext(transpile(saveDecl.getText(wbAst)+'\nglobalThis.save=handleSave;',workbookPath),saveContext);
  const actualSaveAccepted=await saveContext.save();
  assert.equal(actualSaveAccepted,true);
  assert.equal(displayed.dirty,false);
  assert.equal(backendWrites.length,0);
  assert.equal(toasts[0][0],'Workbook saved to file');
  const review={routePropOmissionIsCompensatedByProductionConsumer:true,routeCases,consumerRanges,
    actualSaveCallback:{accepted:actualSaveAccepted,dirty:displayed.dirty,syncState:displayed.syncState,
      backendWrites:backendWrites.length,toasts},
    referenceCaveat:'115009 K5PF.f reads artifactSessions.readHandoff. Its null guard is NOT evidence of Save semantics.'};
`;

const memoryExtension = String.raw`
  // The original negative assertion only checked draftMap, overlooking the
  // local useState which the actual Create Worktree callback consumes.
  hookCursor=0;
  const envTreeAfterToggle=modalsSandbox.exports.WorktreeEnvPopover({workspaceRoot:'/workspace/demo',
    currentBranch:'main',isMultiRoot:false,onClose(){}});
  const checkedAfterToggle=walkJsx(envTreeAfterToggle,n=>n.type==='input'&&n.props?.type==='checkbox');
  assert.equal(checkedAfterToggle.props.checked,true);
  function textContent(n){return typeof n==='string'?n:Array.isArray(n)?n.map(textContent).join(''):
    n&&typeof n==='object'?textContent(n.props?.children):'';}
  const createButton=walkJsx(envTreeAfterToggle,n=>n.type==='button'&&textContent(n).includes('Create Worktree'));
  assert.ok(createButton);
  createButton.props.onClick();
  await Promise.resolve();
  assert.equal(commandCalls.length,1);
  assert.equal(commandCalls[0].type,'conversation.create');
  assert.equal(commandCalls[0].include_uncommitted,true);
  const review={blankHomeCarryCheckboxRetainsLocalState:checkedAfterToggle.props.checked,
    actualCreateWorktreeCommand:commandCalls[0],
    carryUncommittedClaimRefuted:true,
    materializationBoundary:'Production card + production get/set/clear extended-option functions; full materializer is source-traced, lifecycle transition remains fixture.',
    globalPreferenceBoundary:'Zero localStorage writes is observed, but persistence between fresh drafts is not established as a reference requirement.'};
`;

const diffExtension = String.raw`
  // Original probe manually paired old-line/new-content. Run both actual
  // DiffPanel callbacks to verify that the application creates this pair.
  const diffAst=ts.createSourceFile(diffPath,diffSource,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
  const callbacks=new Map();
  function visitCallback(n){
    if(ts.isVariableDeclaration(n)&&['handleDiffLineContextMenu','runDiffLspNavigation'].includes(n.name.getText(diffAst)))
      callbacks.set(n.name.getText(diffAst),n.initializer.getText(diffAst));
    ts.forEachChild(n,visitCallback);
  }
  visitCallback(diffAst);
  assert.equal(callbacks.size,2);
  const previewReads=[];
  let capturedMenu=null, panel=null;
  const owner={scopeId:'review',conversationId:null,executionCwd:'/workspace',browserRoot:'/workspace'};
  const ctx={resolvedDiffPath:'src/new-name.ts',effectiveWorkspaceRoot:'/workspace',fileWorkspaceReview:null,
    lang:'typescript',isEn:true,fullContext:null,originalLines:[],AbortController,Symbol,
    useAppStore:{getState:()=>({workingDirectory:'/workspace',conversationId:null})},getWebSocket:()=>null,
    fileWorkspaceOwner:()=>owner,lspRequestRef:{current:null},
    invalidateDiffLspNavigation(){ctx.lspRequestRef.current=null;},
    resolveIdentifierFromMouseEvent:()=>({character:9,name:'legacyHelper'}),setLspMenu:v=>{capturedMenu=v;},
    setLspPanel:v=>{panel=typeof v==='function'?v(panel):v;},
    readFileWorkspacePreview:async(owner,p)=>{previewReads.push(p);return{content:newFileContent};},
    queryFileViewerLsp,hydrateCrossFileLspPreviews,openDiffSourceFile(){}};
  const declarations=[...callbacks].map(([name,value])=>'const '+name+'='+value+';').join('\n');
  vm.runInNewContext(transpile(declarations+'\nglobalThis.menu=handleDiffLineContextMenu;globalThis.run=runDiffLspNavigation;',diffPath),ctx);
  ctx.menu({preventDefault(){},stopPropagation(){},clientX:1,clientY:1},
    {kind:'delete',oldLine:3,newLine:null,text:oldFileContent.split('\n')[2]},'left');
  assert.equal(capturedMenu.lineNumber,3);
  const beforeRequest=capturedLspRequests.length;
  await ctx.run('definition',capturedMenu.lineNumber,capturedMenu.character,capturedMenu.symbolName);
  assert.deepEqual(previewReads,['src/new-name.ts']);
  const actualRequest=capturedLspRequests[beforeRequest];
  assert.equal(actualRequest.line,2);
  assert.equal(actualRequest.documents[0].content.split('\n')[actualRequest.line],'// Added banner line 3');
  const review={productionDiffCallbacksExecuted:true,previewReads,line:actualRequest.line,
    queriedLineText:actualRequest.documents[0].content.split('\n')[actualRequest.line],
    fixtureBoundary:'identifier hit test, workspace owner and backend preview/LSP response are fixture; production context-menu/navigation/query/hydration/panel methods execute.',
    referenceBoundary:'Codex Desktop reference source only; this is not a Cursor UI verification.'};
`;

async function runArtifact() {
  const original=fs.readFileSync(path.join(originalDir,'probe_artifact_web_save_loss.cjs'),'utf8');
  let source=replaceOnce(original,'(async () => {','return (async () => {');
  source=replaceOnce(source,'  const result = {',artifactExtension+'\n  const result = {\n    independentReview: review,');
  source=replaceOnce(source,'  const outPath = path.join',
    '  result.limitations = "Production client and exact AST Save/route consumers run with memory boundaries; only App JSX is parsed as JSX prop evidence. No browser DOM, real disk writes, or Electron. Reference K5PF is handoff-read only, not Save.";\n  const outPath = path.join');
  await new Function('require','__dirname','console',source)(require,__dirname,console);
  return crypto.createHash('sha256').update(original).digest('hex');
}

async function runMemories() {
  const original=fs.readFileSync(path.join(originalDir,'probe_memories_draft_materialization_loss.cjs'),'utf8');
  let source=replaceOnce(original,'(async () => {','return (async () => {');
  const start=source.indexOf('  const draftMap = new Map();');
  const end=source.indexOf('  // Confirm conversation-drafts.ts:',start);
  if(start<0||end<start)throw new Error('Missing draft fixture replacement range');
  source=source.slice(0,start)+String.raw`
  const draftsAst=ts.createSourceFile(draftsPath,draftsSource,ts.ScriptTarget.Latest,true);
  const draftNames=['setDraftExtendedOptions','getDraftExtendedOptions','clearDraftExtendedOptions'];
  const draftNodes=draftsAst.statements.filter(n=>(ts.isFunctionDeclaration(n)&&draftNames.includes(n.name?.text))
    || (ts.isVariableStatement(n)&&n.declarationList.declarations.some(d=>d.name.getText(draftsAst)==='draftExtendedOptions')));
  assert.equal(draftNodes.length,4);
  const draftSandbox={exports:{},Map};
  vm.runInNewContext(transpile(draftNodes.map(n=>n.getText(draftsAst)).join('\n')
    +'\nglobalThis.draftMap=draftExtendedOptions;',draftsPath),draftSandbox);
  const draftMap=draftSandbox.draftMap;
  const draftModuleExports={...draftSandbox.exports,readSelectedLocalEnvironment:()=>'',writeSelectedLocalEnvironment(){}};
  const commandCalls=[];
`+source.slice(end);
  source=replaceOnce(source,'sendClientCommandAwaitResult: async () => ({ status: "ok" }), commandResultSucceeded: () => true',
    'sendClientCommandAwaitResult: async (command) => { commandCalls.push(command); return { status: "ok" }; }, commandResultSucceeded: () => true');
  source=replaceOnce(source,'if (id.includes("permissions")) return {};',
    'if (id.includes("permissions")) return { toBackendPermissionMode: (mode) => mode };');
  source=replaceOnce(source,'  const result = {',memoryExtension+'\n  const result = {\n    independentReview: review,');
  source=source.replaceAll('Codex 26.1123','Codex 26.1201.41126 (build 33981)');
  await new Function('require','__dirname','console',source)(require,__dirname,console);
  return crypto.createHash('sha256').update(original).digest('hex');
}

async function runAdditional(name, extension) {
  const original=fs.readFileSync(path.join(originalDir,name),'utf8');
  let source=replaceOnce(original,'(async () => {','return (async () => {');
  if(extension)source=replaceOnce(source,'  const result = {',extension+'\n  const result = {\n    independentReview: review,');
  source=source.replaceAll('Codex 26.1123','Codex 26.1201.41126 (build 33981)');
  await new Function('require','__dirname','console',source)(require,__dirname,console);
  return crypto.createHash('sha256').update(original).digest('hex');
}

(async()=>{
  const sourceHashes={artifactProbe:await runArtifact(),memoryProbe:await runMemories(),
    diffProbe:await runAdditional('probe_diff_lsp_left_side_mismatch.cjs',diffExtension),
    voiceProbe:await runAdditional('probe_voice_settings_dead_controls.cjs')};
  fs.writeFileSync(path.join(__dirname,'original-probe-hashes.json'),JSON.stringify(sourceHashes,null,2)+'\n');
})().catch(error=>{console.error(error);process.exitCode=1;});
