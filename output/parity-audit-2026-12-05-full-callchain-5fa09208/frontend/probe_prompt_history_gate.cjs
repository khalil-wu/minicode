/* Exact keyboard/recall callbacks; in-memory editor and hook fixtures, no React mount or user storage. */
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const {createRequire}=require('node:module');const root='/Volumes/D/MiniCode';
const ts=createRequire(path.join(root,'frontend/package.json'))('typescript');const hashes={},extracted={};
function source(file){const raw=fs.readFileSync(path.join(root,file));hashes[file]=crypto.createHash('sha256').update(raw).digest('hex');return ts.createSourceFile(file,raw.toString(),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);}
function find(tree,name,predicate){let result;function visit(n){if(predicate(n))result=n;ts.forEachChild(n,visit);}visit(tree);assert.ok(result,name);extracted[name]={file:tree.fileName,startLine:tree.getLineAndCharacterOfPosition(result.getStart(tree)).line+1,endLine:tree.getLineAndCharacterOfPosition(result.end).line+1};return result;}
function variable(tree,name){let node=find(tree,name,n=>ts.isVariableDeclaration(n)&&n.name.getText(tree)===name).initializer;if(ts.isCallExpression(node)&&node.expression.getText(tree)==='useCallback')node=node.arguments[0];return node.getText(tree);}
const composer=source('frontend/src.v2/composer/Composer.tsx'),textarea=source('frontend/src.v2/composer/ComposerTextarea.tsx'),rich=source('frontend/src.v2/composer/RichComposerEditor.tsx');
const keyMethod=find(rich,'rich-handleKeyDown',n=>ts.isMethodDeclaration(n)&&n.name.getText(rich)==='handleKeyDown'&&n.getText(rich).includes('latest.current.onKeyDown'));
const localCode=ts.transpileModule(`const onRecallHistory=${variable(composer,'recallHistory')};
const handler=${variable(textarea,'handleKeyDown')};const latest={current:{onKeyDown:handler}};
exports.handler=({${keyMethod.getText(rich)}}).handleKeyDown;`,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
function event(options={}){return{key:'ArrowUp',altKey:false,ctrlKey:false,metaKey:false,shiftKey:false,isComposing:false,keyCode:38,defaultPrevented:false,stopped:false,
preventDefault(){this.defaultPrevented=true;},stopPropagation(){this.stopped=true;},...options};}
function localCase(input,caret,options={}){
 const state={draft:input,richDraft:undefined},changes=[];
 const ctx={exports:{},composingRef:{current:false},composing:{current:false},plainTextMode:{current:true},menuOpen:false,ghostPrediction:'',
 onEscape:undefined,ref:{current:{selectionStart:caret,selectionEnd:caret}},value:input,historyScope:'conv:a',historyCursorRef:{current:-1},
 historySavedDraftRef:{current:''},historySavedDocumentRef:{current:undefined},useAppStore:{getState:()=>state},readPromptHistoryEntries:()=>[{text:'OLD_SENT_PROMPT'}],
 onChange(value,selection){state.draft=value;changes.push({value,selection});},rich:true,skillTokens:[],commandLabel:null,sendShortcut:'enter'};
 vm.runInNewContext(localCode,ctx);const e=event(options);const handled=ctx.exports.handler({composing:false},e);
 return{input,caret,options,displayed:state.draft,savedDraft:ctx.historySavedDraftRef.current,handled,prevented:e.defaultPrevented,changes};
}
function asarMember(member){const fd=fs.openSync('/Applications/ChatGPT.app/Contents/Resources/webview.asar','r');try{
const h=Buffer.alloc(16);fs.readSync(fd,h,0,16,0);const j=Buffer.alloc(h.readUInt32LE(12));fs.readSync(fd,j,0,j.length,16);let entry=JSON.parse(j);
for(const part of member.split('/'))entry=entry.files[part];const raw=Buffer.alloc(entry.size);fs.readSync(fd,raw,0,raw.length,8+h.readUInt32LE(4)+Number(entry.offset));hashes['webview.asar:'+member]=crypto.createHash('sha256').update(raw).digest('hex');return raw.toString();}finally{fs.closeSync(fd);}}
const referenceSource=asarMember('webview/assets/async/581645.1df6916461.js');
const referenceStart=referenceSource.indexOf('SIrR(e,t,n){'),referenceEnd=referenceSource.indexOf(',bblv(',referenceStart);
assert.ok(referenceStart>=0&&referenceEnd>referenceStart);extracted.SIrR={startCharacter:referenceStart,endCharacterExclusive:referenceEnd};
const editorSource=asarMember('webview/assets/async/579325.881a87c015.js');
const editorTree=ts.createSourceFile('reference-editor.js',editorSource,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
const atEnd=find(editorTree,'reference-isCursorAtEnd',n=>ts.isMethodDeclaration(n)&&n.name.getText(editorTree)==='isCursorAtEnd');
extracted['reference-isCursorAtEnd'].startCharacter=atEnd.getStart(editorTree);extracted['reference-isCursorAtEnd'].endCharacterExclusive=atEnd.end;
function referenceCase(input,caret,options={}){
 let text=input,position=caret,keymap;const writes=[];
 const anchor={},editor={persistedTextFormat:'plain',getPersistedText:()=>text,focus(){},
 setText(value){text=value;position=value.length;writes.push(value);},setPromptText(value){text=value;position=value.length;writes.push(value);},
 view:{state:{selection:{empty:true},get doc(){return{length:text.length};}},dom:{ownerDocument:{getSelection:()=>({isCollapsed:true,rangeCount:1,anchorNode:anchor,anchorOffset:position})},contains:n=>n===anchor},posAtDOM:(_node,offset)=>offset}};
 editor.isCursorAtEnd=vm.runInNewContext(`({${atEnd.getText(editorTree)}}).isCursorAtEnd`,{u:{U3:{atEnd:doc=>({from:doc.length})}}}).bind(editor);
 const modules={QosV:{c:size=>Array(size).fill(Symbol.for('react.memo_cache_sentinel'))},HVBu:fn=>fn,Q840:{},f6KK:{},
 zd8w:{useRef:value=>({current:value}),useEffect:fn=>fn()},OWtl:{},kpIY:{Nj:()=>1},YdY0:{},
 E9OS:{g:(_view,map)=>{keymap=map;return()=>{};}},td7D:{d5:()=>false},zWHk:{A$:()=>()=>{}}};
 const requireFixture=id=>{assert.ok(Object.hasOwn(modules,id),id);return modules[id];};
 requireFixture.n=value=>()=>value;requireFixture.d=(target,getters,values)=>{for(const[name,get]of Object.entries(getters))Object.defineProperty(target,name,{get});Object.assign(target,values||{});};
 const exported={};vm.runInNewContext(`({${referenceSource.slice(referenceStart,referenceEnd)}}).SIrR`,{Symbol})({},exported,requireFixture);
 exported.mz(editor,()=>['OLD_SENT_PROMPT'],()=>false);const e=event(options);const handled=keymap.ArrowUp(e);
 return{input,caret,options,displayed:text,handled,prevented:e.defaultPrevented,writes};
}
const cases=[['nonempty-single-middle','live draft',2,{}],['nonempty-single-end','live draft',10,{}],
 ['nonempty-multiline-first','first\nsecond',3,{}],['empty-control','',0,{}],['modifier-control','live draft',2,{shiftKey:true}],['ime-control','live draft',2,{isComposing:true}]];
const outputCases=cases.map(([name,input,caret,options])=>({name,local:localCase(input,caret,options),reference:options.isComposing?null:referenceCase(input,caret,options)}));
for(const c of outputCases.slice(0,3)){assert.equal(c.local.displayed,'OLD_SENT_PROMPT');assert.equal(c.reference.displayed,c.local.input);assert.equal(c.local.savedDraft,c.local.input);}
assert.equal(outputCases[3].local.displayed,'OLD_SENT_PROMPT');assert.equal(outputCases[3].reference.displayed,'OLD_SENT_PROMPT');
assert.equal(outputCases[4].local.displayed,'live draft');assert.equal(outputCases[4].reference.displayed,'live draft');assert.equal(outputCases[5].local.displayed,'live draft');
const output={hashes,extracted,cases:outputCases,limitations:'Exact local main recall, textarea key handler and RichComposerEditor delegation method. Actual reference SIrR module + editor isCursorAtEnd method, with hook/memo/keymap/DOM/state fixtures. Reference queue-edit fallback false reflects no queued messages. Plain string history; no React or ProseMirror UI mount, visual caret movement, real user storage or network. Local saved draft permits ArrowDown recovery; no permanent-loss claim. Reference IME pipeline not executed.'};
fs.writeFileSync(path.join(__dirname,'probe_prompt_history_gate.json'),JSON.stringify(output,null,2)+'\n');process.stdout.write(JSON.stringify(output,null,2)+'\n');
