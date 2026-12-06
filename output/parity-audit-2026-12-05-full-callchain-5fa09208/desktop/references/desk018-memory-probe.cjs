"use strict";
// Audit only: real bookmark store, frontend helpers/callbacks and original service
// run with memory storage and RPC/native fixtures. No real settings/files/windows.
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const assert = require("node:assert/strict"), crypto = require("node:crypto");
const root = path.resolve(__dirname, "../../../..");
const ts = require(path.join(root, "frontend/node_modules/typescript"));
const read = p => fs.readFileSync(path.join(root,p),"utf8");
const hashes = {};
class FixedDate extends Date { static now(){ return 1807000000000; } }
const hash = s => crypto.createHash("sha256").update(s).digest("hex");
const original = { id:"saved-bookmark", title:"Old title", url:"https://audit.example/", folder:"old-folder", addedAt:1700000000000 };
const storeSource = read("desktop/browser-bookmarks.js");
const helperSource = read("frontend/src.v2/panels/browserBookmarks.ts");
const componentSource = read("frontend/src.v2/overlays/BrowserBookmarksSettings.tsx");
for (const [k,v] of Object.entries({store:storeSource,helper:helperSource,component:componentSource})) hashes[k]=hash(v);
const sf = ts.createSourceFile("BrowserBookmarksSettings.tsx",componentSource,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
function initializer(name) {
  let result;
  function visit(node) { if(ts.isVariableDeclaration(node)&&node.name.getText(sf)===name) result=node.initializer.getText(sf); ts.forEachChild(node,visit); }
  visit(sf); assert.ok(result,name); return result;
}
function compile(s) { return ts.transpileModule(s,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText; }
const plain = x => JSON.parse(JSON.stringify(x));
function localFixture() {
  const persisted = new Map([["/memory/bookmarks.json", JSON.stringify([original])]]);
  const storeBox={exports:{}};
  vm.runInNewContext(storeSource,{
    module:storeBox,exports:storeBox.exports,URL,Date:FixedDate,
    require(name) {
      if(name==="node:fs")return { existsSync:p=>persisted.has(p),mkdirSync(){} };
      if(name==="node:path")return path;
      if(name==="node:crypto")return {randomUUID:()=>"memory-new-bookmark"};
      if(name==="./utils")return {
        atomicWriteTextSync:(p,text)=>persisted.set(p,text),
        readJsonFileWithRecovery:p=>({value:JSON.parse(persisted.get(p))}),
      };
      throw Error("Unexpected import "+name);
    },
  });
  const store=storeBox.exports;store.init("/memory/bookmarks.json");
  const cache=new Map(),events=[],toasts=[];
  const localStorage={getItem:key=>cache.get(key)??null,setItem:(key,value)=>cache.set(key,value)};
  const window={dispatchEvent:event=>events.push(event.type)};
  class MemoryEvent{constructor(type){this.type=type;}}
  const runtime={
    desktop:()=>({browser:{bookmarks:query=>store.list(query)}}),isDesktop:()=>true,
    browserBookmarksList:query=>store.list(query),
    browserBookmarkAdd:item=>store.add(item),browserBookmarksRemove:ids=>store.remove(ids),
  };
  const box={exports:{}};
  vm.runInNewContext(compile(helperSource),{
    module:box,exports:box.exports,URL,localStorage,window,CustomEvent:MemoryEvent,
    require:name=>{assert.equal(name,"../desktop/runtime");return runtime;},
  });
  const helper=box.exports;
  helper.saveBrowserBookmarks([{...original,createdAt:original.addedAt}]);
  const context=vm.createContext({
    ...helper,window,CustomEvent:MemoryEvent,localStorage,Date:FixedDate,Math,JSON,Set,
    bookmarks:helper.loadBrowserBookmarks(),editingId:original.id,
    editTitle:"Updated title",editUrl:original.url,editFolder:original.folder,
    newTitle:"Added title",newUrl:"https://added.example/",newFolder:"",
    isEn:true,setFormError(){},setEditingId(){},setNewTitle(){},setNewUrl(){},setNewFolder(){},
    pushToast:(...args)=>toasts.push(args),
  });
  context.setBookmarks=value=>{context.bookmarks=value;};
  context.persistBookmarks=vm.runInContext(compile("const callback="+initializer("persistBookmarks")+";callback"),context);
  function callback(name){return vm.runInContext(compile("const "+name+"="+initializer(name)+";"+name),context);}
  return {helper,store,context,callback,cache,toasts,events,persisted};
}
async function localCases() {
  const results=[];
  const edit=localFixture();edit.callback("handleSaveEdit")();
  const editBefore=plain(edit.helper.loadBrowserBookmarks());
  const editAfter=plain(await edit.helper.syncDesktopBrowserBookmarks());
  assert.equal(editBefore[0].title,"Updated title");assert.equal(editAfter[0].title,"Old title");
  assert.equal(edit.store.list()[0].title,"Old title");
  results.push({name:"edit-title",beforeSync:editBefore,afterSync:editAfter,toast:edit.toasts});
  const imported=localFixture();
  await imported.callback("handleImportFile")({text:async()=>JSON.stringify([{title:"Imported",url:"https://imported.example/"}])});
  const importBefore=plain(imported.helper.loadBrowserBookmarks());
  const importAfter=plain(await imported.helper.syncDesktopBrowserBookmarks());
  assert.equal(importBefore.length,2);assert.equal(importAfter.length,1);
  results.push({name:"json-import",beforeSyncCount:importBefore.length,afterSync:importAfter,toast:imported.toasts});
  const added=localFixture();await added.callback("handleAddBookmark")();
  const addAfter=plain(await added.helper.syncDesktopBrowserBookmarks());
  assert.ok(addAfter.some(v=>v.url==="https://added.example/"));
  results.push({name:"add-positive-control",afterSync:addAfter});
  const deleted=localFixture();await deleted.callback("handleDeleteBookmark")(original.id);
  const deleteAfter=plain(await deleted.helper.syncDesktopBrowserBookmarks());
  assert.equal(deleteAfter.length,0);results.push({name:"delete-positive-control",afterSync:deleteAfter});
  return results;
}
function asarRead(archive,internal){
  const fd=fs.openSync(archive,"r");
  try{
    const h=Buffer.alloc(16);fs.readSync(fd,h,0,16,0);
    const j=Buffer.alloc(h.readUInt32LE(12));fs.readSync(fd,j,0,j.length,16);
    let e=JSON.parse(j.toString());for(const p of internal.split("/"))e=e.files[p];
    const b=Buffer.alloc(e.size);fs.readSync(fd,b,0,b.length,8+h.readUInt32LE(4)+Number(e.offset));return b.toString("utf8");
  }finally{fs.closeSync(fd);}
}
async function referenceCase(){
  const main=asarRead("/Applications/ChatGPT.app/Contents/Resources/app.asar",".vite/build/early-bootstrap-916-a10132c76362bf99.js");
  hashes.originalMain=hash(main);
  const start=main.indexOf("function xU(e)"),end=main.indexOf("class ",main.indexOf("class xV extends")+10);
  assert.ok(start>0&&end>start);
  const Service=vm.runInNewContext(main.slice(start,end)+";xV",{tu:{TF:class{}}});
  const node={id:"saved-bookmark",parentId:"bar",title:"Old title",url:original.url,dateAdded:1700000000000,editable:true};
  const tree=[{id:"bar",folderType:"bookmarks-bar",storage:"local",childrenEditable:true,children:[node]}];
  const writes=[];
  const native={getTree:async()=>tree,update:async(id,update)=>{assert.equal(id,node.id);writes.push({id,update});Object.assign(node,update);}};
  const session={bookmarks:native},statsig={getClient:async()=>({checkGate:()=>true})};
  const service=Service.create({isDestroyed:()=>false},()=>session,statsig,async()=>true);
  const result=plain(await service.updateBookmark(node.id,{title:"Updated title"}));
  assert.equal(result.ok,true);assert.equal(result.value.title,"Updated title");
  const reopened=Service.create({isDestroyed:()=>false},()=>session,statsig,async()=>true);
  const library=plain(await reopened.getLibrary());
  assert.equal(library.bookmarks[0].title,"Updated title");
  return {result,afterNewService:library.bookmarks,writes,sourceOffsetsUtf16:[start,end]};
}
(async()=>{const local=await localCases(),reference=await referenceCase();process.stdout.write(JSON.stringify({scope:"Real full store/helper modules and exact AST-selected UI callbacks. Native/RPC/filesystem and localStorage are memory fixtures; no app UI/native storage executed.",hashes,local,reference},null,2)+"\n");})().catch(e=>{console.error(e);process.exitCode=1;});
