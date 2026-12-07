// Execute current production notification functions in an isolated VM.
// Native Notification, IPC, focus, and audio are fakes; no OS/user settings are touched.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const root = '/Volumes/D/MiniCode';
const ts = require(path.join(root, 'frontend/node_modules/typescript'));
const evidence = {};
function read(rel) {
  const text = fs.readFileSync(path.join(root, rel), 'utf8');
  evidence[rel] = {sha256: crypto.createHash('sha256').update(text).digest('hex')};
  return text;
}
function sourceNodes(rel, names) {
  const text = read(rel), ast = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
  const picked = ast.statements.filter(n => names.includes(n.name?.text)
    || ts.isVariableStatement(n) && n.declarationList.declarations.some(d => names.includes(d.name.getText(ast))));
  assert.equal(picked.length, names.length, rel);
  evidence[rel].executed_ranges = picked.map(n => [ast.getLineAndCharacterOfPosition(n.getStart(ast)).line + 1, ast.getLineAndCharacterOfPosition(n.end).line + 1]);
  return picked.map(n=>n.getText(ast)).join('\n');
}
function transpile(s) {return ts.transpileModule(s,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;}
function asarText(name, rel) {
  const file = '/Applications/ChatGPT.app/Contents/Resources/' + name;
  const fd=fs.openSync(file,'r'), head=Buffer.alloc(16);fs.readSync(fd,head,0,16,0);
  const json=Buffer.alloc(head.readUInt32LE(12));fs.readSync(fd,json,0,json.length,16);
  let node=JSON.parse(json);for(const part of rel.split('/'))node=node.files[part];
  const bytes=Buffer.alloc(node.size);fs.readSync(fd,bytes,0,bytes.length,8+head.readUInt32LE(4)+Number(node.offset));fs.closeSync(fd);
  evidence[name+'!/'+rel]={sha256:crypto.createHash('sha256').update(bytes).digest('hex')};
  return bytes.toString();
}
const mainSource = sourceNodes('desktop/main.js', ['desktopNotifications','activeDotNotifications','normalizeNotificationMatchId','syncDotBadgeAndBroadcast','hideDesktopNotifications','showDesktopNotification']);
const preferenceSource = sourceNodes('desktop/preferences.js', ['shouldNotify']);
const completionSource = read('frontend/src.v2/chat/completionNotifications.ts');
const petSource = read('frontend/src.v2/pets/petNotificationReceipts.ts');
const controlSource = sourceNodes('frontend/src.v2/chat/controlEvents.ts', ['notifyControlRequest']);
const preload = read('desktop/preload.js');
const preloadAst=ts.createSourceFile('preload.js',preload,ts.ScriptTarget.Latest,true);
let onDot;
function visit(n){if(!onDot && ts.isPropertyAssignment(n)&&n.name.getText(preloadAst)==='onDotNotification')onDot=n;ts.forEachChild(n,visit);}visit(preloadAst);
assert.ok(onDot);evidence['desktop/preload.js'].executed_ranges=[[preloadAst.getLineAndCharacterOfPosition(onDot.getStart(preloadAst)).line+1,preloadAst.getLineAndCharacterOfPosition(onDot.end).line+1]];
function fixture({turnMode='never',dot=true,permission=false,question=false,focused=false,visible=false,supported=true}={}) {
  const notifications=[],broadcast=[],sounds=[],ipc=new EventEmitter();
  const owner={isFocused:()=>focused,isDestroyed:()=>false,flashFrame(){},webContents:{send(channel,payload){broadcast.push({channel,payload});ipc.emit(channel,{},payload);}}};
  class NativeNotification extends EventEmitter {static isSupported(){return supported;}constructor(options){super();this.options=options;}show(){notifications.push(this.options);this.emit('show');}close(){this.emit('close');}}
  const main={Notification:NativeNotification,desktopPreferences:{shouldNotify:(kind,focus)=>main.shouldNotify(kind,focus),getPreferences:()=>({notificationSound:'none'}),isThreadMuted:()=>false},preferences:{turnCompletionNotifications:turnMode,dotNotifications:dot,permissionNotifications:permission,questionNotifications:question},app:{getPath:()=>'/isolated-unused',dock:{setBadge(){}}},windowManager:{getMainWindows:()=>[owner],getFocusedMainWindow:()=>owner,isSystemFocusSuppressed:()=>false,focusMainWindow(){}},normalizeDeepLinkTarget:t=>t??null,notificationSounds:{playSound(sound){sounds.push(sound);return Promise.resolve(true);}},appendDesktopLog(){},dispatchDeepLink(){},DESKTOP_ICON_PATH:'/unused',process:{platform:'darwin'}};
  vm.createContext(main);vm.runInContext(preferenceSource+'\n'+mainSource,main);
  const state={conversationId:visible?'background':'other',conversations:[{id:'background',title:'Background task'}],settingsOpen:false,modelsOpen:false,pendingConversationSwitchId:null};
  const calls=[];
  const runtime={desktop:()=>({notify:payload=>{const result=main.showDesktopNotification(payload,owner);calls.push({payload,result});return Promise.resolve(result);}}),desktopNotificationConversationVisible:()=>visible};
  const store={getState:()=>state};
  const pet={exports:{},window:{dispatchEvent(){}},Event:class{}};vm.runInNewContext(transpile(petSource),pet);
  const front={exports:{},require:key=>({'react':{useSyncExternalStore(){}},'../desktop/runtime':runtime,'../stores':{useAppStore:store},'../pets/petNotificationReceipts':pet.exports}[key]??(()=>{throw Error('Unexpected import '+key);})()),window:{dispatchEvent(){}},document:{hidden:false,hasFocus:()=>focused},Event:class{}};
  vm.createContext(front);vm.runInContext(transpile(completionSource),front);front.exports.setDotNotificationsEnabled(dot);
  const bridge={ipcRenderer:ipc};vm.runInNewContext('globalThis.api=({'+onDot.getText(preloadAst)+'});',bridge);
  bridge.api.onDotNotification(payload=>front.exports.applyDesktopDotNotificationEvent(payload,{isWindowFocused:focused}));
  const control={useAppStore:store,desktop:runtime.desktop,desktopNotificationConversationVisible:runtime.desktopNotificationConversationVisible,rememberConversationAttentionTarget(){},isDotNotificationsEnabled:front.exports.isDotNotificationsEnabled,notifyDotAlert:front.exports.notifyDotAlert};vm.createContext(control);vm.runInContext(transpile(controlSource+'\nglobalThis.runControl=notifyControlRequest;'),control);
  return {front,main,calls,notifications,broadcast,sounds,runControl:control.runControl,unread:()=>[...front.exports.getDotUnreadConversationIds()]};
}
const notice={eligible:true,body:'Task finished',thread_source:'user',has_pending_continuation:false};
const flush=async()=>{await Promise.resolve();await Promise.resolve();};
async function completion(options) {const f=fixture(options);f.front.exports.notifyCompletedTurn('background',notice,{turnId:'turn-1',messageId:'message-1'});await flush();return {calls:f.calls.map(x=>({kind:x.payload.kind,result:x.result})),nativeNotifications:f.notifications.length};}
(async()=>{
  const results={head:require('node:child_process').execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),boundary:'Production source functions + fake native notifications/IPC/audio/focus; no real UI or OS notification.',cases:{}};
  results.cases.completionNeverDotOn=await completion({});
  results.cases.completionNeverDotOff=await completion({dot:false});
  results.cases.unfocusedModeButFocusedBackground=await completion({turnMode:'onlyWhenUnfocused',focused:true});
  results.cases.visibleConversationNoFallback=await completion({visible:true});
  results.cases.primaryDeliveredNoFallback=await completion({turnMode:'always'});
  for(const kind of ['permission','question']) {const f=fixture();f.runControl({request_id:'request-1',turn_id:'turn-1',message_id:'message-1'},'background',kind,'Request','Please respond');await flush();results.cases[kind+'DisabledDotOn']={calls:f.calls.map(x=>({kind:x.payload.kind,result:x.result})),nativeNotifications:f.notifications.length};}
  for(const supported of [true,false]) {const f=fixture({supported});f.front.exports.notifyDotAlert({conversationId:'background',dotId:'dot-1',title:'Task',body:'Needs input'});await flush();const before=f.unread();const event=f.broadcast[0]?.payload;assert.equal(event.type,'delivered');assert.deepEqual(before,[]);f.front.exports.applyDesktopDotNotificationEvent({...event,status:event.type,activeCount:event.unreadDotCount},{isWindowFocused:false});const translated=f.unread();assert.deepEqual(translated,['background']);f.main.hideDesktopNotifications({clearAllDots:true});const afterRealClear=f.unread();f.front.exports.applyDesktopDotNotificationEvent({status:'cleared',activeCount:0});results.cases['dotReceiptSupported'+supported]={actualDelivery:event,unreadAfterActualEvent:before,unreadAfterTranslatedPositiveControl:translated,actualClear:f.broadcast.at(-1)?.payload,unreadAfterActualClear:afterRealClear,unreadAfterTranslatedClear:f.unread()};}
  assert.equal(results.cases.completionNeverDotOn.nativeNotifications,1);
  assert.equal(results.cases.completionNeverDotOff.nativeNotifications,0);
  assert.equal(results.cases.visibleConversationNoFallback.nativeNotifications,0);
  const refPath='.vite/build/early-bootstrap-916-3539fd2a37f1bebe.js';const ref=asarText('app.asar',refPath);
  const start=ref.indexOf('class pM{options;spotReplyQuery'),end=ref.indexOf('class pO',start);
  assert.ok(start>0 && end>start);const refAst=ts.createSourceFile('ref.js',ref.slice(start,end),ts.ScriptTarget.Latest,true);
  const cls=refAst.statements.find(ts.isClassDeclaration),method=cls.members.find(m=>m.name?.getText(refAst)==='getSuppressionReason');assert.ok(method);
  const refVm={tu:{BrowserWindow:{getFocusedWindow:()=>null}}};vm.runInNewContext('globalThis.Manager=class{'+method.getText(refAst)+'};',refVm);
  const manager=new refVm.Manager();manager.options={getActiveVoiceThread:()=>null,getDotEnabled:()=>true,getRequestEnabled:()=>false,getTurnMode:()=>'off'};manager.getConversationWindow=()=>null;
  results.reference={version:'26.1201.41126 / 33981',resource:'app.asar!/'+refPath,method:'pM.getSuppressionReason',charRange:[start+method.getStart(refAst),start+method.end],ordinaryCompletion:manager.getSuppressionReason({kind:'turn-complete'}),ordinaryPermission:manager.getSuppressionReason({kind:'permission'}),ordinaryQuestion:manager.getSuppressionReason({kind:'question'}),dotAgentMessage:manager.getSuppressionReason({kind:'agent-message'})};
  assert.equal(results.reference.ordinaryCompletion,'disabled');assert.equal(results.reference.ordinaryPermission,'disabled');assert.equal(results.reference.dotAgentMessage,null);
  results.sources=evidence;fs.writeFileSync(path.join(__dirname,'probe_notifications.json'),JSON.stringify(results,null,2)+'\n');console.log(JSON.stringify({cases:results.cases,reference:results.reference},null,2));
})().catch(e=>{console.error(e);process.exitCode=1;});
