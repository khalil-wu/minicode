// Writes raw capture JSON locally. Run settings-general/pack-evidence.py afterward for lossless gzip delivery.
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createServer as createPortServer } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, readFile, rm, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

const root = '/Volumes/D/MiniCode';
const extended = process.argv.includes('--extended');
const out = path.dirname(fileURLToPath(import.meta.url));
await mkdir(out, {recursive:true});
const fr = createRequire(path.join(root, 'frontend/package.json'));
const dr = createRequire(path.join(root, 'desktop/package.json'));
const { _electron } = fr('playwright');
const { createServer } = await import(pathToFileURL(fr.resolve('vite')).href);
process.chdir(path.join(root, 'frontend'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const sourceFiles = git('ls-files', '--cached', '--others', '--exclude-standard', 'frontend/src.v2', 'desktop', 'backend').split('\n').filter(Boolean);
const snapshot = async () => {
  const hashes = {};
  for (const name of sourceFiles) hashes[name] = hash(await readFile(path.join(root, name)));
  return { at: new Date().toISOString(), head: git('rev-parse', 'HEAD'), branch: git('branch', '--show-current'),
    status: git('status', '--short'), staged: git('diff', '--cached', '--stat'), hashes,
    combinedSha256: hash(JSON.stringify(hashes)) };
};
const referenceBase = path.join(root, 'output/parity-audit-2026-12-06-live-full-914c2f27');
const report = { startedAt: new Date().toISOString(), target: { viewport: [847, 600], devicePixelRatio: 2 },
  runtime: 'Real Electron + Vite + isolated backend/profile; normal UI preference changes and restarts, no store writes, forced clicks or model request.',
  reference: {}, errors: [], measurements: [], interactions: [], sourceBefore: await snapshot() };
for (const [name, relative] of Object.entries({
  screenshot: 'screenshots/codex-live/06-codex-settings-general.png',
  report: 'screenshots/codex-live/codex-live-report.json',
  captureScript: 'scripts/capture-codex-live.mjs',
})) {
  const originalPath = path.join(referenceBase, relative), bytes = await readFile(originalPath);
  report.reference[name] = { originalPath, sha256: hash(bytes), bytes: bytes.length };
}
await copyFile(report.reference.screenshot.originalPath, path.join(out, '00-reference-codex-general-original.png'));
const fixture = await mkdtemp(path.join(out, 'runtime-'));
const profile = path.join(fixture, 'profile');
await mkdir(path.join(profile, 'data'), { recursive: true });
await mkdir(path.join(profile, 'managed'), { recursive: true });
report.fixture = { path: fixture, preferences: { localeOverride: 'zh-CN', miniQuickChatEnabled: false,
  miniQuickChatHotkey: '', questionNotifications: false, turnCompletionNotifications: 'never',
  defaultTaskDirectory: path.join(fixture, 'tasks'), showFullAccess:false, defaultWorkspaceFullView:false, showContextWindowUsage:true, sendShortcut:'enter', composerPlainTextMode:true }, settings: {}, forceDeviceScaleFactor: 2,
  electronThemeSource: 'light', modelBaseUrl: 'http://127.0.0.1:9', explanation: 'Isolated capture configuration, not a claim about product defaults.' };
await writeFile(path.join(profile, 'desktop-preferences.json'), JSON.stringify(report.fixture.preferences));
await writeFile(path.join(profile, 'settings.json'), '{}');
const portServer = createPortServer();
await new Promise(r => portServer.listen(0, '127.0.0.1', r));
const backendPort = portServer.address().port;
await new Promise(r => portServer.close(r));
process.env.MINICODE_API_BASE_URL = `http://127.0.0.1:${backendPort}`;
process.env.MINICODE_WS_BASE_URL = `ws://127.0.0.1:${backendPort}`;
let app, vite, page, win;
report.launches=[]; report.cases=[];
const keys=['showFullAccess','defaultWorkspaceFullView','showContextWindowUsage','sendShortcut'];
const prefsPath=path.join(profile,'desktop-preferences.json');
const readPrefs=async()=>JSON.parse(await readFile(prefsPath,'utf8'));
const projected=object=>Object.fromEntries(keys.map(k=>[k,object[k]]));
const assert=(value,message)=>{if(!value)throw new Error(message);};
const waitSaved=async expected=>{
  for(let i=0;i<50;i++) {const p=await readPrefs();if(Object.entries(expected).every(([k,v])=>p[k]===v))return projected(p);await page.waitForTimeout(100);}
  throw new Error('Preference save timeout: '+JSON.stringify(expected));
};
const readRuntime=()=>page.evaluate(()=>{const s=window.__zustandStore.getState();return {permissionMode:s.permissionMode,sendShortcut:s.sendShortcut,conversationId:s.conversationId,isStreaming:s.isStreaming,draft:s.draft};});
const capture=async name=>{
 const screenshotPath=path.join(out,name+'.png');const bytes=await page.screenshot({path:screenshotPath,animations:'disabled',scale:'device'});
 const data=await page.evaluate(()=>({viewport:[innerWidth,innerHeight],devicePixelRatio,dialogs:[...document.querySelectorAll('[role="dialog"]')].map(e=>({text:e.innerText,rect:e.getBoundingClientRect().toJSON()})),focus:document.activeElement?.outerHTML.slice(0,600),switches:[...document.querySelectorAll('.settings-center-main [role="switch"]')].map(e=>({label:e.getAttribute('aria-label'),checked:e.getAttribute('aria-checked')}))}));
 report.measurements.push({name,...data,screenshot:{path:screenshotPath,sha256:hash(bytes),dimensions:[bytes.readUInt32BE(16),bytes.readUInt32BE(20)]}});
};
const settings=async()=>{
 await page.getByRole('button',{name:'打开个人资料菜单',exact:true}).click();
 await page.getByRole('menuitem',{name:/^设置/}).first().click();
 await page.locator('.settings-center-main[data-settings-panel="general"]').waitFor({state:'visible'});
 await page.getByRole('switch',{name:'完整访问权限',exact:true}).waitFor();
};
const home=async()=>{await page.getByRole('button',{name:'首页',exact:true}).click();await page.locator('.composer-container').waitFor({state:'visible'});};
const toggle=async(label,expected)=>{const control=page.getByRole('switch',{name:label,exact:true});await control.click();await page.waitForFunction(({label,expected})=>[...document.querySelectorAll('[role="switch"]')].find(e=>e.getAttribute('aria-label')===label)?.getAttribute('aria-checked')===String(expected),{label,expected});};
const setSend=async label=>{const trigger=page.locator('.settings-center-main .mc-select-trigger').filter({hasText:/Enter/});await trigger.scrollIntoViewIfNeeded();await page.waitForTimeout(350);await trigger.click();await page.getByRole('option',{name:label,exact:true}).click();};
try {
 vite=await createServer({root:path.join(root,'frontend'),configFile:path.join(root,'frontend/vite.config.ts'),cacheDir:path.join(fixture,'vite-cache'),server:{host:'127.0.0.1',port:0},logLevel:'error'});await vite.listen();
 const frontendUrl=`http://127.0.0.1:${vite.httpServer.address().port}`;report.ports={frontendUrl,backendPort};
 const {ELECTRON_RUN_AS_NODE:ignored,...base}=process.env;
 const launch=async phase=>{
  app=await _electron.launch({executablePath:dr('electron'),args:['--force-device-scale-factor=2',path.join(root,'desktop/main.js')],cwd:path.join(root,'desktop'),timeout:60000,env:{...base,
   MINICODE_USER_DATA_DIR:profile,MINICODE_STATE_ROOT:profile,MINICODE_PYTHON:path.join(root,'.venv/bin/python'),PYTHON_EXECUTABLE:path.join(root,'.venv/bin/python'),
   MINICODE_BACKEND_PORT:String(backendPort),MINICODE_FRONTEND_URL:frontendUrl,MINICODE_CORS_ORIGINS:frontendUrl,MINICODE_DEFAULT_TASK_DIRECTORY:path.join(fixture,'tasks'),
   MINICODE_SYSTEM_CONFIG_FILE:path.join(profile,'absent-system.toml'),MINICODE_REQUIREMENTS_FILE:path.join(profile,'absent-requirements.toml'),MINICODE_MANAGED_SETTINGS_DIR:path.join(profile,'managed'),MINICODE_DISABLE_HARDWARE_ACCELERATION:'1',
   LLM_PROVIDER:'custom',CUSTOM_API_KEY:'',CUSTOM_BASE_URL:'http://127.0.0.1:9',OPENAI_API_KEY:'',ANTHROPIC_API_KEY:'',PYTHONDONTWRITEBYTECODE:'1'}});
  const identity=await app.evaluate(({app,nativeTheme})=>{nativeTheme.themeSource='light';return {userData:app.getPath('userData'),appPath:app.getAppPath(),runtimeVersion:process.versions.electron};});assert(identity.userData===profile,'Profile isolation failed');
  report.launches.push({phase,pid:app.process().pid,identity,at:new Date().toISOString()});
  page=await app.firstWindow();page.on('dialog',dialog=>{report.nativeDialogs??=[];const item={phase,type:dialog.type(),message:dialog.message()};report.nativeDialogs.push(item);void (dialog.type()==='beforeunload'?dialog.accept():dialog.dismiss()).catch(e=>{item.handlerError=String(e);});});page.setDefaultTimeout(10000);page.on('pageerror',e=>report.errors.push(String(e)));win=await app.browserWindow(page);await win.evaluate(w=>w.setContentSize(847,600));
  await page.waitForFunction(()=>window.__zustandStore?.getState().isConnected,null,{timeout:60000});await page.locator('.composer-container').waitFor({state:'visible',timeout:30000});
 };
 const readUi=async()=>({switches:Object.fromEntries(await page.locator('.settings-center-main [role="switch"]').evaluateAll(es=>es.map(e=>[e.getAttribute('aria-label'),e.getAttribute('aria-checked')]))),send:await page.locator('.settings-center-main .mc-select-trigger').filter({hasText:/Enter/}).innerText()});
 await launch('initial');report.runtimeBefore=await readRuntime();await settings();report.initialPreferences=projected(await readPrefs());
 await page.getByRole('switch',{name:'完整访问权限',exact:true}).click();const dialog=page.getByRole('dialog',{name:'要启用完整访问权限吗？'});await dialog.waitFor();await capture('01-full-access-dialog');
 report.cases.push({name:'full-access-dialog-open',preferenceStillFalse:(await readPrefs()).showFullAccess===false,dialogText:await dialog.innerText()});
 await dialog.getByRole('button',{name:'取消',exact:true}).click();await dialog.waitFor({state:'hidden'});assert((await readPrefs()).showFullAccess===false,'Cancel wrote showFullAccess');report.cases.push({name:'full-access-cancel',preferences:projected(await readPrefs())});
 await page.getByRole('switch',{name:'完整访问权限',exact:true}).click();await dialog.waitFor();await dialog.getByRole('button',{name:'确认',exact:true}).click();await dialog.waitFor({state:'hidden'});await waitSaved({showFullAccess:true});report.runtimeAfterFullAccessAvailability=await readRuntime();assert(report.runtimeAfterFullAccessAvailability.permissionMode===report.runtimeBefore.permissionMode,'Availability changed real permission mode');report.cases.push({name:'full-access-confirm-availability-only',preferences:projected(await readPrefs()),runtime:report.runtimeAfterFullAccessAvailability});
 await toggle('默认使用完整视图',true);await waitSaved({defaultWorkspaceFullView:true});
 await toggle('显示上下文窗口使用情况',false);await waitSaved({showContextWindowUsage:false});
 await setSend('总是使用 ⌘ + Enter');await waitSaved({sendShortcut:'mod-enter'});await capture('02-changed-editor-settings');report.changedUi=await readUi();report.changedPreferences=projected(await readPrefs());
 await home();await page.waitForFunction(()=>window.__zustandStore.getState().sendShortcut==='mod-enter');
 const input=page.locator('[data-composer-input]').first();await input.fill('local audit draft');await input.press('Enter');const afterEnter=await input.evaluate(e=>e instanceof HTMLTextAreaElement?e.value:e.innerText);assert(afterEnter.startsWith('local audit draft\n'),'Plain Enter did not insert newline');const runtimeAfterEnter=await readRuntime();assert(!runtimeAfterEnter.isStreaming&&!runtimeAfterEnter.conversationId,'Draft Enter started a conversation or model');
 report.cases.push({name:'send-shortcut-live-consumer',inputAfterEnter:afterEnter,runtime:runtimeAfterEnter,enterBehavior:await input.getAttribute('data-enter-behavior')});await capture('03-composer-enter-newline');await input.fill('');await page.waitForTimeout(750);
 await app.close();app=null;await launch('reopened-after-change');await settings();report.reopenedChangedUi=await readUi();report.reopenedChangedPreferences=projected(await readPrefs());assert(JSON.stringify(report.reopenedChangedPreferences)===JSON.stringify(report.changedPreferences),'Restart lost preferences');
 for(const [label,expected] of [['完整访问权限','true'],['默认使用完整视图','true'],['显示上下文窗口使用情况','false']])assert(report.reopenedChangedUi.switches[label]===expected,'Reopened UI mismatch '+label);
 assert(report.reopenedChangedUi.send.includes('总是使用'),'Reopened send selection incorrect');await capture('04-reopened-full-access-enabled');
 await toggle('完整访问权限',false);await toggle('默认使用完整视图',false);await toggle('显示上下文窗口使用情况',true);await setSend('按 Enter 键');await waitSaved({showFullAccess:false,defaultWorkspaceFullView:false,showContextWindowUsage:true,sendShortcut:'enter'});report.restoredPreferences=projected(await readPrefs());
 await app.close();app=null;await launch('reopened-after-restore');await settings();report.reopenedRestoredUi=await readUi();report.reopenedRestoredPreferences=projected(await readPrefs());assert(JSON.stringify(report.reopenedRestoredPreferences)===JSON.stringify(report.initialPreferences),'Restore/restart failed');
 for(const [label,expected] of [['完整访问权限','false'],['默认使用完整视图','false'],['显示上下文窗口使用情况','true']])assert(report.reopenedRestoredUi.switches[label]===expected,'Restored UI mismatch '+label);
 await capture('05-reopened-restored');report.cases.push({name:'all-four-restart-and-restore',changed:report.reopenedChangedPreferences,restored:report.reopenedRestoredPreferences});
} catch(e){report.failure=String(e.stack||e);console.error(report.failure);}
finally{
 if(app)await app.close().catch(e=>report.closeFailure=String(e));if(vite)await vite.close();
 report.sourceAfter=await snapshot();report.changedSourceFiles=Object.keys(report.sourceBefore.hashes).filter(n=>report.sourceBefore.hashes[n]!==report.sourceAfter.hashes[n]);
 report.finishedAt=new Date().toISOString();report.remainingFixtureProcesses=execFileSync('ps',['-axo','pid=,ppid=,command='],{encoding:'utf8'}).split('\n').filter(line=>line.includes(fixture));
 await rm(fixture,{recursive:true,force:true});report.fixtureRemoved=true;await writeFile(path.join(out,'interaction-result.json'),JSON.stringify(report,null,2)+'\n');
}
if(report.failure)process.exitCode=1;
console.log(JSON.stringify({failure:report.failure,cases:report.cases,errors:report.errors,changedSources:report.changedSourceFiles}));
