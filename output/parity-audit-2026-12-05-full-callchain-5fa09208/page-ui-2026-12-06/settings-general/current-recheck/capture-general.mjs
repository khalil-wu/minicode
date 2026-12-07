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
const sourceFiles = git('ls-files', 'frontend/src.v2', 'desktop', 'backend').split('\n').filter(Boolean);
const snapshot = async () => {
  const hashes = {};
  for (const name of sourceFiles) hashes[name] = hash(await readFile(path.join(root, name)));
  return { at: new Date().toISOString(), head: git('rev-parse', 'HEAD'), branch: git('branch', '--show-current'),
    status: git('status', '--short'), staged: git('diff', '--cached', '--stat'), hashes,
    combinedSha256: hash(JSON.stringify(hashes)) };
};
const referenceBase = path.join(root, 'output/parity-audit-2026-12-06-live-full-914c2f27');
const report = { startedAt: new Date().toISOString(), target: { viewport: [847, 600], devicePixelRatio: 2 },
  runtime: 'Real Electron + Vite current source + isolated Python backend. Normal profile-menu and Settings clicks; wheel scrolling; extended mode also opens select menus and uses non-committing navigation keys. No model turn, preference toggle, forced click, or store write.',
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
  defaultTaskDirectory: path.join(fixture, 'tasks') }, settings: {}, forceDeviceScaleFactor: 2,
  electronThemeSource: 'light', modelBaseUrl: 'http://127.0.0.1:9', explanation: 'Isolated capture configuration, not a claim about product defaults.' };
await writeFile(path.join(profile, 'desktop-preferences.json'), JSON.stringify(report.fixture.preferences));
await writeFile(path.join(profile, 'settings.json'), '{}');
const portServer = createPortServer();
await new Promise(r => portServer.listen(0, '127.0.0.1', r));
const backendPort = portServer.address().port;
await new Promise(r => portServer.close(r));
process.env.MINICODE_API_BASE_URL = `http://127.0.0.1:${backendPort}`;
process.env.MINICODE_WS_BASE_URL = `ws://127.0.0.1:${backendPort}`;
let app, vite;
try {
  vite = await createServer({ root: path.join(root, 'frontend'), configFile: path.join(root, 'frontend/vite.config.ts'),
    cacheDir: path.join(fixture, 'vite-cache'), server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' });
  await vite.listen();
  const frontendUrl = `http://127.0.0.1:${vite.httpServer.address().port}`;
  report.ports = { frontendUrl, backendPort };
  const { ELECTRON_RUN_AS_NODE: ignored, ...base } = process.env;
  app = await _electron.launch({ executablePath: dr('electron'),
    args: ['--force-device-scale-factor=2', path.join(root, 'desktop/main.js')],
    cwd: path.join(root, 'desktop'), timeout: 60000, env: {
      ...base, MINICODE_USER_DATA_DIR: profile, MINICODE_STATE_ROOT: profile,
      MINICODE_PYTHON: path.join(root, '.venv/bin/python'), PYTHON_EXECUTABLE: path.join(root, '.venv/bin/python'),
      MINICODE_BACKEND_PORT: String(backendPort), MINICODE_FRONTEND_URL: frontendUrl, MINICODE_CORS_ORIGINS: frontendUrl,
      MINICODE_DEFAULT_TASK_DIRECTORY: path.join(fixture, 'tasks'),
      MINICODE_SYSTEM_CONFIG_FILE: path.join(profile, 'absent-system.toml'),
      MINICODE_REQUIREMENTS_FILE: path.join(profile, 'absent-requirements.toml'),
      MINICODE_MANAGED_SETTINGS_DIR: path.join(profile, 'managed'), MINICODE_DISABLE_HARDWARE_ACCELERATION: '1',
      LLM_PROVIDER: 'custom', CUSTOM_API_KEY: '', CUSTOM_BASE_URL: 'http://127.0.0.1:9', OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '',
      PYTHONDONTWRITEBYTECODE: '1',
    } });
  report.appPid = app.process().pid;
  report.appIdentity = await app.evaluate(({app}) => ({ userData:app.getPath('userData'), version:app.getVersion(), appPath:app.getAppPath() }));
  await app.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'light'; });
  const page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  page.on('pageerror', e => report.errors.push(String(e)));
  const win = await app.browserWindow(page);
  await win.evaluate(w => { w.setContentSize(847, 600); });
  await page.waitForFunction(() => innerWidth === 847 && innerHeight === 600 && devicePixelRatio === 2, null, { timeout: 10000 });
  await page.waitForFunction(() => window.__zustandStore?.getState().isConnected, null, { timeout: 60000 });
  await page.locator('.composer-container').waitFor({ state: 'visible', timeout: 30000 });
  await page.getByRole('button', { name: '打开个人资料菜单', exact: true }).click();
  report.interactions.push({ action: 'normal-click', target: '打开个人资料菜单' });
  await page.getByRole('menuitem', { name: /^设置/ }).first().click();
  report.interactions.push({ action: 'normal-click', target: '设置' });
  await page.locator('.settings-center-main[data-settings-panel="general"]').waitFor({ state: 'visible' });
  await page.locator('.settings-row').first().waitFor({ state: 'visible' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(700);
  await page.mouse.move(835, 8);
  const measure = async name => {
    const native = await win.evaluate(w => ({ bounds: w.getBounds(), contentBounds: w.getContentBounds(),
      contentSize: w.getContentSize(), zoomFactor: w.webContents.getZoomFactor(), zoomLevel: w.webContents.getZoomLevel() }));
    const dom = await page.evaluate(() => {
      const rect = r => ({ x: r.x, y: r.y, width: r.width, height: r.height, top: r.top, right: r.right, bottom: r.bottom, left: r.left });
      const visible = e => {
        const r = e.getBoundingClientRect();
        let left = Math.max(0,r.left), top = Math.max(0,r.top), right = Math.min(innerWidth,r.right), bottom = Math.min(innerHeight,r.bottom);
        for (let p=e.parentElement;p;p=p.parentElement) {
          const s=getComputedStyle(p), b=p.getBoundingClientRect();
          if (/(hidden|clip|scroll|auto)/.test(s.overflowX)) { left=Math.max(left,b.left+p.clientLeft); right=Math.min(right,b.left+p.clientLeft+p.clientWidth); }
          if (/(hidden|clip|scroll|auto)/.test(s.overflowY)) { top=Math.max(top,b.top+p.clientTop); bottom=Math.min(bottom,b.top+p.clientTop+p.clientHeight); }
        }
        let cssClippedAway=false;
        for(let p=e;p;p=p.parentElement) { const s=getComputedStyle(p); if(s.clipPath==='inset(50%)'||s.clip==='rect(0px, 0px, 0px, 0px)') cssClippedAway=true; }
        const rendered=e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})&&!cssClippedAway;
        const area=Math.max(0,right-left)*Math.max(0,bottom-top);
        return { rendered, cssClippedAway, inViewport: rendered && area>0, clippedRect: {left,top,right,bottom,width:Math.max(0,right-left),height:Math.max(0,bottom-top)},
          visibleAreaRatio:r.width*r.height ? area/(r.width*r.height):0 };
      };
      const props = ['fontFamily','fontSize','fontWeight','lineHeight','letterSpacing','color','backgroundColor','borderRadius','borderTop','borderBottom',
        'paddingTop','paddingRight','paddingBottom','paddingLeft','gap','width','maxWidth','minWidth','height','gridTemplateColumns','boxShadow','zoom','transform','overflowX','overflowY','clip','clipPath','maskImage','maskSize'];
      const describe = e => {
        const s=getComputedStyle(e);
        return { tag:e.tagName, id:e.id, className:e.getAttribute('class'), text:(e.innerText||e.textContent||'').trim().slice(0,300),
          ariaLabel:e.getAttribute('aria-label'), title:e.getAttribute('title'), role:e.getAttribute('role'), ariaChecked:e.getAttribute('aria-checked'),ariaSelected:e.getAttribute('aria-selected'),
          ariaCurrent:e.getAttribute('aria-current'), disabled:e.disabled??null, rect:rect(e.getBoundingClientRect()), ...visible(e),
          currentCSSZoom:e.currentCSSZoom??null, ancestors:[...function*(){for(let p=e.parentElement;p;p=p.parentElement)yield p;}()].map(p=>({tag:p.tagName,className:p.className,zoom:getComputedStyle(p).zoom,currentCSSZoom:p.currentCSSZoom??null,transform:getComputedStyle(p).transform})), style:Object.fromEntries(props.map(p=>[p,s[p]])), scroll:{top:e.scrollTop,left:e.scrollLeft,scrollHeight:e.scrollHeight,clientHeight:e.clientHeight,scrollWidth:e.scrollWidth,clientWidth:e.clientWidth} };
      };
      const icons = e => [...e.querySelectorAll('svg,img,[data-menu-source-icon]')].map(i => ({...describe(i), viewBox:i.getAttribute('viewBox'),
        fill:getComputedStyle(i).fill,stroke:getComputedStyle(i).stroke,strokeWidth:getComputedStyle(i).strokeWidth,source:i.tagName==='IMG'?i.getAttribute('src'):null}));
      const vars=['--font-ui','--font-ui-weight','--font-brand','--font-sans','--app-text-scale','--ui-density-scale','--desktop-rail-width','--settings-sidebar-width',
        '--header-height','--height-toolbar','--text-base','--text-sm','--text-xs','--text-heading-sm','--font-size-base'];
      const selectors=['.header-bar','.desktop-rail','.mc-desktop-rail','nav[aria-label="应用导航"]','.settings-center','.settings-workspace-sidebar',
        '.settings-workspace-sidebar-content','.settings-navigation-heading','.settings-search','.settings-search input','.settings-center-tabs',
        '.settings-center-main','.settings-page-header','.settings-page-heading','#settings-page-title','.settings-page-heading p','.settings-center-content'];
      return { url:location.href,title:document.title, viewport:[innerWidth,innerHeight],devicePixelRatio,visualViewport:{width:visualViewport.width,height:visualViewport.height,scale:visualViewport.scale},
        htmlDataset:{...document.documentElement.dataset},lang:document.documentElement.lang,
        documentFontStatus:document.fonts.status,html:describe(document.documentElement),body:describe(document.body),
        cssVars:Object.fromEntries(vars.map(k=>[k,getComputedStyle(document.documentElement).getPropertyValue(k)])),
        nodes:selectors.map(selector=>({selector,element:document.querySelector(selector)?describe(document.querySelector(selector)):null})),
        rows:[...document.querySelectorAll('.settings-group-title,.settings-row,.settings-row-title,.settings-row-description')].map(describe),
        navigation:[...document.querySelectorAll('.settings-center-tabs button')].map(e=>({...describe(e),icons:icons(e)})),
        visibleControls:[...document.querySelectorAll('button,[role="button"],[role="switch"],input,select,a[href]')].filter(e=>visible(e).inViewport).map(e=>({...describe(e),icons:icons(e)})),
        settingState:[...document.querySelectorAll('.settings-center-main button[role="switch"],.settings-center-main input')].map(describe),
        activeElement:document.activeElement?describe(document.activeElement):null,
        popovers:[...document.querySelectorAll('.mc-select-popover,[role="tooltip"]')].map(e=>({...describe(e),options:[...e.querySelectorAll('[role="option"],[role="menuitemcheckbox"],[role="menuitem"],button,input')].map(v=>({...describe(v),icons:icons(v)}))})),
        excludedCssClippedControls:[...document.querySelectorAll('button,[role="button"],[role="switch"],input,select,a[href]')].filter(e=>visible(e).cssClippedAway).map(describe),
      };
    });
    const screenshotPath=path.join(out,`${name}.png`);
    const bytes=await page.screenshot({path:screenshotPath,animations:'disabled',scale:'device'});
    const screenshot={path:screenshotPath,sha256:hash(bytes),width:bytes.readUInt32BE(16),height:bytes.readUInt32BE(20)};
    if(dom.viewport.join('x')!=='847x600'||dom.devicePixelRatio!==2||screenshot.width!==1694||screenshot.height!==1200) throw new Error(`Viewport mismatch: ${JSON.stringify({native,viewport:dom.viewport,dpr:dom.devicePixelRatio,screenshot})}`);
    report.measurements.push({name,capturedAt:new Date().toISOString(),native,...dom,screenshot});
    console.log(JSON.stringify({capture:name,viewport:dom.viewport,dpr:dom.devicePixelRatio,zoom:native.zoomFactor,screenshot,visibleControlCount:dom.visibleControls.length}));
  };
  await measure('01-minicode-general-firstscreen');
  await page.mouse.move(760,450);
  await page.mouse.wheel(0,481);
  report.interactions.push({action:'normal-wheel',target:'General main pane',deltaY:481});
  await page.waitForTimeout(500);
  await page.mouse.move(835,8);
  await measure('02-minicode-general-scroll');
  await page.mouse.move(760,450);
  await page.mouse.wheel(0,-1000);
  report.interactions.push({action:'normal-wheel',target:'General main pane',deltaY:-1000});
  await page.waitForTimeout(350);
  report.finalScrollTop=await page.locator('.settings-center-main').evaluate(e=>e.scrollTop);
  if(extended) {
    report.extended={menus:[],hovers:[],scrolls:[]};
    const readState=()=>page.evaluate(()=>[...document.querySelectorAll('.settings-center-main select,.settings-center-main [aria-checked],.settings-center-main input')].map(e=>({tag:e.tagName,label:e.getAttribute('aria-label'),value:e.value??null,checked:e.getAttribute('aria-checked')})));
    const readFocus=()=>page.evaluate(()=>{const e=document.activeElement;return e?{tag:e.tagName,role:e.getAttribute('role'),label:e.getAttribute('aria-label'),text:(e.innerText||'').trim().slice(0,200),rect:e.getBoundingClientRect().toJSON()}:null;});
    report.extended.stateBefore=await readState();
    report.extended.preferencesBefore=JSON.parse(await readFile(path.join(profile,'desktop-preferences.json'),'utf8'));
    const main=page.locator('.settings-center-main');
    const wheelTo=async desired=>{const current=await main.evaluate(e=>e.scrollTop);if(Math.abs(desired-current)>1){await page.mouse.move(760,450);await page.mouse.wheel(0,desired-current);await page.waitForTimeout(300);}await page.mouse.move(835,8);};
    const opened=new Set(), hovered=new Set();
    let step=0;
    while(step<14) {
      const actual=await main.evaluate(e=>({top:e.scrollTop,height:e.clientHeight,total:e.scrollHeight}));
      await measure(`03-page-${String(step).padStart(2,'0')}`);
      report.extended.scrolls.push(actual);
      const candidates=await page.locator('.settings-center-main .mc-select-trigger').evaluateAll(elements=>elements.map((e,i)=>({i,label:e.getAttribute('aria-label'),disabled:e.disabled,rect:e.getBoundingClientRect().toJSON()})));
      for(const c of candidates) {
        if(opened.has(c.label)||c.rect.top<48||c.rect.bottom>585)continue;
        opened.add(c.label);
        const interaction={label:c.label,disabled:c.disabled,scrollTop:actual.top};report.extended.menus.push(interaction);
        if(c.disabled){interaction.result='disabled; not clicked';continue;}
        try {
          const trigger=page.locator('.settings-center-main .mc-select-trigger').nth(c.i);
          interaction.stateBefore=await readState();
          await trigger.click();
          await page.locator('.mc-select-popover').waitFor({state:'visible'});
          interaction.pointerOpenFocus=await readFocus();
          const prefix=`04-select-${String(report.extended.menus.length).padStart(2,'0')}`;
          await measure(`${prefix}-pointer`);
          await page.keyboard.press('Escape');
          await page.locator('.mc-select-popover').waitFor({state:'hidden'});
          interaction.escapeFocus=await readFocus();
          await page.keyboard.press('ArrowDown');
          await page.locator('.mc-select-popover').waitFor({state:'visible'});
          interaction.keyboardOpenFocus=await readFocus();
          await page.keyboard.press('ArrowDown');
          interaction.keyboardNextFocus=await readFocus();
          await measure(`${prefix}-keyboard`);
          await page.keyboard.press('Escape');
          await page.locator('.mc-select-popover').waitFor({state:'hidden'});
          await page.keyboard.press('Tab');interaction.tabFocus=await readFocus();
          await page.keyboard.press('Shift+Tab');interaction.shiftTabFocus=await readFocus();
          interaction.stateAfter=await readState();
          interaction.selectionUnchanged=JSON.stringify(interaction.stateBefore)===JSON.stringify(interaction.stateAfter);
          interaction.result='normal click open, Escape close, ArrowDown keyboard open/navigation, Escape, Tab/Shift+Tab';
        }catch(e){interaction.failure=String(e.stack||e);await page.keyboard.press('Escape');}
        await wheelTo(actual.top);
      }
      const titles=await page.locator('.settings-center-main [title]:not(select):not(option)').evaluateAll(elements=>elements.map((e,i)=>({i,title:e.getAttribute('title'),label:e.getAttribute('aria-label')||e.innerText,rect:e.getBoundingClientRect().toJSON()})));
      for(const c of titles) {
        const key=`${c.label}:${c.title}`;
        if(hovered.has(key)||!c.title||c.rect.top<48||c.rect.bottom>585||c.rect.width===0)continue;
        hovered.add(key);
        const interaction={label:c.label,titleAttribute:c.title};report.extended.hovers.push(interaction);
        try {
          await page.locator('.settings-center-main [title]:not(select):not(option)').nth(c.i).hover();
          await page.waitForTimeout(1100);
          interaction.domTooltips=await page.locator('[role="tooltip"]').allTextContents();
          await measure(`05-hover-${String(report.extended.hovers.length).padStart(2,'0')}`);
          interaction.result='normal hover; native title tooltip is not asserted by DOM inventory';
        }catch(e){interaction.failure=String(e.stack||e);}
        await wheelTo(actual.top);
      }
      if(actual.top+actual.height>=actual.total-1)break;
      await wheelTo(Math.min(actual.top+450,actual.total-actual.height));
      step++;
    }
    report.extended.allSelects=await page.locator('.settings-center-main .mc-select-trigger').evaluateAll(es=>es.map(e=>({label:e.getAttribute('aria-label'),disabled:e.disabled,title:e.getAttribute('title')})));
    report.extended.allRowTitles=await page.locator('.settings-center-main .settings-row-title').allTextContents();
    report.extended.stateAfter=await readState();
    report.extended.preferencesAfter=JSON.parse(await readFile(path.join(profile,'desktop-preferences.json'),'utf8'));
    report.extended.selectionStateUnchanged=JSON.stringify(report.extended.stateBefore)===JSON.stringify(report.extended.stateAfter);
    report.extended.preferencesUnchanged=JSON.stringify(report.extended.preferencesBefore)===JSON.stringify(report.extended.preferencesAfter);
    await wheelTo(0);
    report.finalScrollTop=await main.evaluate(e=>e.scrollTop);
  }
} catch(e) { report.failure=String(e.stack||e); console.error(report.failure); }
finally {
  if(app) await app.close().catch(e=>report.closeFailure=String(e));
  if(vite) await vite.close();
  report.sourceAfter=await snapshot();
  report.changedSourceFiles=Object.keys(report.sourceBefore.hashes).filter(n=>report.sourceBefore.hashes[n]!==report.sourceAfter.hashes[n]);
  report.finishedAt=new Date().toISOString();
  report.remainingFixtureProcesses=execFileSync('ps',['-axo','pid=,ppid=,command='],{encoding:'utf8'}).split('\n').filter(line=>line.includes(fixture));
  await rm(fixture,{recursive:true,force:true});
  report.fixtureRemoved=true;
  await writeFile(path.join(out,'general-result.json'),JSON.stringify(report,null,2)+'\n');
}
if(report.failure) process.exitCode=1;
