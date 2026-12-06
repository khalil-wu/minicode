// Read installed archives and existing capture metadata; do not launch the app.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = '/Volumes/D/MiniCode';
const asar = require(path.join(root, 'desktop/node_modules/@electron/asar'));
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const resources = '/Applications/ChatGPT.app/Contents/Resources';
const records = [];
function excerpt(archive, entry, label, start, end) {
  const bytes = asar.extractFile(path.join(resources, archive), entry);
  const text = bytes.toString('utf8');
  if (typeof start === 'string') {
    const index = text.indexOf(start);
    if (index < 0) throw new Error(`Missing anchor: ${label}`);
    start = Math.max(0, index - 250);
    end = Math.min(text.length, index + end);
  }
  const selected = text.slice(start, end);
  const file = `${label}.txt`;
  fs.writeFileSync(path.join(__dirname, file), selected);
  records.push({ archive, entry, sha256: sha(bytes), utf16Range: [start, end],
    rangeConvention: 'zero-based, end-exclusive JavaScript string indices',
    readStatus: 'partial', excerpt: file, excerptSha256: sha(selected) });
}
excerpt('app.asar', '.vite/build/early-bootstrap-719-fc71538768f4be45.js',
  'user-data-path', 'o.app.setPath("userData"', 1500);
excerpt('app.asar', '.vite/build/early-bootstrap-916-3539fd2a37f1bebe.js',
  'native-zoom-reset', 'N.webContents.setZoomLevel(0)', 450);
excerpt('webview.asar', 'webview/assets/async/710843.f4148803f3.js',
  'theme-and-css-zoom', 2738000, 2747500);
excerpt('webview.asar', 'webview/assets/async/938697.dc954367ad.js',
  'shell-css-zoom', 'width:"calc(100vw / var(--codex-window-zoom))"', 1800);
const prior = path.join(root, 'output/parity-audit-2026-12-06-live-full-914c2f27');
const reportPath = path.join(prior, 'screenshots/codex-live/codex-live-report.json');
const scriptPath = path.join(prior, 'scripts/capture-codex-live.mjs');
const reportBytes = fs.readFileSync(reportPath);
const report = JSON.parse(reportBytes);
const h = report.metrics.home;
const result = {
  inspectedAt: new Date().toISOString(), appLaunched: false, userPreferencesRead: false,
  archiveExcerpts: records,
  previousCapture: { reportPath, reportSha256: sha(reportBytes), scriptPath,
    scriptSha256: sha(fs.readFileSync(scriptPath)),
    homeViewport: h.viewport, homeDpr: h.devicePixelRatio,
    homeRatios: { headerHeight: [h.landmarks.header.rect.h, 46],
      navigationWidth: [h.landmarks.navRail.rect.w, 52],
      composerMinHeight: [h.landmarks.composer.rect.h, 40] },
    generalMetadataKeys: Object.keys(report.metrics.settingsGeneral),
    generalZoomDirectlyRecorded: false, generalViewportDirectlyRecorded: false,
    isolationProven: false,
    boundary: 'The existing script passes --user-data-dir but installed bootstrap chooses userData from CODEX_ELECTRON_USER_DATA_PATH or appData. Its inherited environment was not captured. CSS shell zoom is independent of html/body computed zoom and Electron native zoom. Ratios support 0.8 at home but do not directly measure General at capture time.' },
};
fs.writeFileSync(path.join(__dirname, 'evidence.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify({ excerpts: records.length, generalZoomDirectlyRecorded: false,
  isolationProven: false, appLaunched: false }));
