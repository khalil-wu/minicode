import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createServer as createPortServer } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

const root = '/Volumes/D/MiniCode';
const out = path.dirname(new URL(import.meta.url).pathname);
const fr = createRequire(path.join(root, 'frontend/package.json'));
const dr = createRequire(path.join(root, 'desktop/package.json'));
const { _electron } = fr('playwright');
const { createServer } = await import(pathToFileURL(fr.resolve('vite')).href);
// Tailwind's content globs and PostCSS config resolve from the frontend cwd.
process.chdir(path.join(root, 'frontend'));
await mkdir(out, { recursive: true });
const fixture = await mkdtemp(path.join(out, 'runtime-'));
const profile = path.join(fixture, 'profile');
await mkdir(path.join(profile, 'data'), { recursive: true });
await mkdir(path.join(profile, 'managed'), { recursive: true });
await writeFile(path.join(profile, 'desktop-preferences.json'), JSON.stringify({
  localeOverride: 'zh-CN', miniQuickChatEnabled: false,
  miniQuickChatHotkey: '', questionNotifications: false,
  turnCompletionNotifications: 'never',
  defaultTaskDirectory: path.join(fixture, 'tasks'),
}));
await writeFile(path.join(profile, 'settings.json'), '{}');
const portServer = createPortServer();
await new Promise(r => portServer.listen(0, '127.0.0.1', r));
const backendPort = portServer.address().port;
await new Promise(r => portServer.close(r));
process.env.MINICODE_API_BASE_URL = `http://127.0.0.1:${backendPort}`;
process.env.MINICODE_WS_BASE_URL = `ws://127.0.0.1:${backendPort}`;
const report = {
  head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  startedAt: new Date().toISOString(),
  runtime: 'Real Electron + current source via Vite + real isolated Python backend; no model turn; no injected store state',
  hashes: {}, measurements: [], errors: [],
};
for (const name of ['frontend/src.v2/overlays/SettingsCenter.css', 'frontend/src.v2/styles/ui-polish.css', 'frontend/src.v2/shell/shell.css', 'frontend/src.v2/composer/composer.css', 'desktop/main.js']) {
  report.hashes[name] = createHash('sha256').update(await readFile(path.join(root, name))).digest('hex');
}
let vite, app;
try {
  vite = await createServer({ root: path.join(root, 'frontend'), configFile: path.join(root, 'frontend/vite.config.ts'),
    cacheDir: path.join(fixture, 'vite-cache'), server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' });
  await vite.listen();
  const frontendUrl = `http://127.0.0.1:${vite.httpServer.address().port}`;
  const { ELECTRON_RUN_AS_NODE: ignored, ...base } = process.env;
  app = await _electron.launch({ executablePath: dr('electron'), args: [path.join(root, 'desktop/main.js')],
    cwd: path.join(root, 'desktop'), timeout: 60000, env: {
      ...base, MINICODE_USER_DATA_DIR: profile, MINICODE_STATE_ROOT: profile,
      MINICODE_PYTHON: path.join(root, '.venv/bin/python'), PYTHON_EXECUTABLE: path.join(root, '.venv/bin/python'),
      MINICODE_BACKEND_PORT: String(backendPort), MINICODE_FRONTEND_URL: frontendUrl,
      MINICODE_CORS_ORIGINS: frontendUrl,
      MINICODE_DEFAULT_TASK_DIRECTORY: path.join(fixture, 'tasks'),
      MINICODE_SYSTEM_CONFIG_FILE: path.join(profile, 'absent-system.toml'),
      MINICODE_REQUIREMENTS_FILE: path.join(profile, 'absent-requirements.toml'),
      MINICODE_MANAGED_SETTINGS_DIR: path.join(profile, 'managed'),
      MINICODE_DISABLE_HARDWARE_ACCELERATION: '1',
      LLM_PROVIDER: 'custom', CUSTOM_API_KEY: '', CUSTOM_BASE_URL: 'http://127.0.0.1:9',
      OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '',
      PYTHONDONTWRITEBYTECODE: '1',
    } });
  const page = await app.firstWindow();
  page.setDefaultTimeout(5000);
  page.on('pageerror', e => report.errors.push(String(e)));
  await page.setViewportSize({ width: 1090, height: 744 });
  await page.waitForFunction(() => window.__zustandStore?.getState().isConnected, null, { timeout: 60000 });
  await page.locator('.composer-container').waitFor({ state: 'visible', timeout: 30000 });
  await page.waitForTimeout(1200);
  const measure = async label => {
    const value = await page.evaluate(() => {
      const one = selector => {
        const e = document.querySelector(selector); if (!e) return null;
        const r = e.getBoundingClientRect(), s = getComputedStyle(e);
        return { selector, className: e.className, text: (e.innerText || '').slice(0, 120), rect: r.toJSON(),
          display: s.display, width: s.width, maxWidth: s.maxWidth, gridTemplateColumns: s.gridTemplateColumns,
          zIndex: s.zIndex, boxShadow: s.boxShadow, backdropFilter: s.backdropFilter };
      };
      const button = document.querySelector('button[aria-label="切换工作模式"]');
      let hit = null;
      if (button) { const r = button.getBoundingClientRect(); const e = document.elementFromPoint(r.x+r.width/2, r.y+r.height/2);
        const b = e?.closest('button'); hit = { actualButton: b?.getAttribute('aria-label'), targetOwnsPoint: button.contains(e), actualClass: e?.className }; }
      return { viewport: [innerWidth, innerHeight], connected: window.__zustandStore?.getState().isConnected,
        nodes: ['.header-bar', '.mc-sidebar-heading', '.composer-container', '.composer-project-scope', '.composer-tips-banner',
          '.settings-center', '.settings-workspace-sidebar', '.settings-workspace-sidebar input', '.composer-add-menu'].map(one), hit };
    });
    report.measurements.push({ label, ...value });
    await page.screenshot({ path: path.join(out, `${label}.png`), animations: 'disabled' });
    console.log(label, JSON.stringify(value));
  };
  await measure('01-home');
  const mode = page.getByRole('button', { name: '切换工作模式', exact: true });
  try { await mode.click({ timeout: 2000 }); report.modeClick = 'succeeded'; }
  catch (e) { report.modeClick = String(e).slice(0, 1800); }
  await page.keyboard.press('Escape');
  const plus = page.locator('.composer-attach-btn').first();
  if (await plus.isVisible()) { await plus.click(); await measure('02-plus-menu'); await page.keyboard.press('Escape'); }
  await page.getByRole('button', { name: '打开个人资料菜单', exact: true }).click();
  await page.getByRole('menuitem', { name: /^设置/ }).first().click();
  await page.locator('.settings-workspace-sidebar').waitFor({ state: 'visible' });
  await measure('03-settings-1090');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(250);
  await measure('04-settings-1440');
} catch (e) {
  report.failure = String(e.stack || e); console.error(report.failure);
} finally {
  if (app) await app.close().catch(e => { report.closeFailure = String(e); });
  if (vite) await vite.close();
  report.finishedAt = new Date().toISOString();
  report.headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  await writeFile(path.join(out, 'layout-result.json'), JSON.stringify(report, null, 2)+'\n');
  await rm(fixture, { recursive: true, force: true });
}
if (report.failure) process.exitCode = 1;
