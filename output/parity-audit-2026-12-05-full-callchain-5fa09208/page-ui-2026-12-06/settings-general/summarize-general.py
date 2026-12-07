import gzip
import hashlib
import json
import os
import socket
from pathlib import Path

base = Path(__file__).resolve().parent
def read_capture(relative):
    source = base / relative
    raw = source.read_bytes() if source.exists() else gzip.decompress(source.with_name(source.name + '.gz').read_bytes())
    return json.loads(raw)

initial = read_capture('general-result.json')
extended = read_capture('details/general-result.json')
pages = [m for m in extended['measurements'] if m['name'].startswith('03-page-')]
seen = {}
for m in pages:
    for row in m['rows']:
        if row['className'] == 'settings-row-title' and row['inViewport'] and row['visibleAreaRatio'] >= .999:
            seen.setdefault(row['text'], m['name'])
checks = []
for run, rel in [(initial, ''), (extended, 'details/')]:
    for m in run['measurements']:
        png = base / rel / (m['name'] + '.png')
        raw = png.read_bytes()
        checks.append({'file': rel + png.name, 'sha256Matches': hashlib.sha256(raw).hexdigest() == m['screenshot']['sha256'],
                       'pngDimensions': [int.from_bytes(raw[16:20], 'big'), int.from_bytes(raw[20:24], 'big')],
                       'viewport': m['viewport'], 'dpr': m['devicePixelRatio'], 'electronZoom': m['native']['zoomFactor']})
summary = {'initialTime': [initial['startedAt'], initial['finishedAt']], 'extendedTime': [extended['startedAt'], extended['finishedAt']],
           'head': extended['sourceBefore']['head'], 'sourceHash': extended['sourceBefore']['combinedSha256'],
           'trackedSourceFileCount': len(extended['sourceBefore']['hashes']),
           'sourceChangedWithinInitial': initial['changedSourceFiles'], 'sourceChangedWithinExtended': extended['changedSourceFiles'],
           'sameProductSourceAcrossRuns': initial['sourceBefore']['combinedSha256'] == extended['sourceBefore']['combinedSha256'],
           'changedBetweenRuns': {name: {'initial': value, 'extended': extended['sourceBefore']['hashes'].get(name)}
                                  for name,value in initial['sourceBefore']['hashes'].items() if value != extended['sourceBefore']['hashes'].get(name)},
           'allRowTitleCount': len(extended['extended']['allRowTitles']), 'fullyVisibleRowTitleCount': len(seen),
           'missingRowTitles': list(set(extended['extended']['allRowTitles']) - set(seen)),
           'selectCount': len(extended['extended']['allSelects']), 'openedSelectCount': len(extended['extended']['menus']),
           'menuFailures': [m for m in extended['extended']['menus'] if m.get('failure')],
           'selectionStateUnchanged': extended['extended']['selectionStateUnchanged'],
           'preferencesUnchanged': extended['extended']['preferencesUnchanged'],
           'hoverCount': len(extended['extended']['hovers']), 'hoverFailures': [h for h in extended['extended']['hovers'] if h.get('failure')],
           'errors': initial['errors'] + extended['errors'],
           'remainingFixtureProcesses': initial['remainingFixtureProcesses'] + extended['remainingFixtureProcesses'],
           'fixturesRemoved': initial['fixtureRemoved'] and extended['fixtureRemoved'],
           'referenceCopyMatchesOriginal': hashlib.sha256((base/'00-reference-codex-general-original.png').read_bytes()).hexdigest() == initial['reference']['screenshot']['sha256'],
           'captures': checks}
cleanup=[]
for run in [initial,extended]:
    with socket.socket() as probe:
        probe.settimeout(.25)
        listening=probe.connect_ex(('127.0.0.1',run['ports']['backendPort']))==0
    try:
        os.kill(run['appPid'],0)
        app_pid_exists=True
    except ProcessLookupError:
        app_pid_exists=False
    cleanup.append({'appPid':run['appPid'],'appPidExists':app_pid_exists,'backendPort':run['ports']['backendPort'],'backendPortListening':listening})
summary['cleanupVerification']=cleanup
(base/'verification-summary.json').write_text(json.dumps(summary, ensure_ascii=False, indent=2)+'\n')

def escape(s):
    return str(s).replace('|', '\\|').replace('\n', ' / ')
def fmt(v):
    return f'{v:.2f}'.rstrip('0').rstrip('.')
def rect(r):
    return ', '.join(fmt(r[k]) for k in ['x','y','width','height'])
def icon_sizes(c):
    return '；'.join(f"{i['tag']} {fmt(i['rect']['width'])}×{fmt(i['rect']['height'])}" for i in c['icons']) or '无 SVG/img/mask 图标'

lines = ['# 常规页控件与逐行覆盖清单', '',
         '全部坐标为页面 CSS px，矩形列为 x, y, width, height。字号为 computed font-size。部分导航按钮的完整布局矩形伸出窄侧栏，实际裁剪比例单独列出；文字列是完整 DOM/ARIA 名称，不代表其全字在屏幕上可见。', '',
         '矩形可见性已扣除视口和 overflow 祖先裁剪，排除了 clip/clip-path 完全隐藏的原生 select proxy；没有以 checkVisibility 单独判断可见性。未模拟复杂遮罩像素与重叠遮挡，因此弹窗截图请同时看 popovers 和原图。', '',
         '## 首屏全部可见控件', '',
         '| 名称 | 元素/角色 | 矩形 | 字号 | 可见面积占布局矩形 | 图标尺寸 |', '| --- | --- | --- | --- | --- | --- |']
for c in initial['measurements'][0]['visibleControls']:
    lines.append(f"| {escape(c['ariaLabel'] or c['text'])} | {c['tag']}/{c['role'] or '-'} | {rect(c['rect'])} | {c['style']['fontSize']} | {c['visibleAreaRatio']:.3f} | {icon_sizes(c)} |")
lines += ['', '首屏 24 个控件中有 22 个 button、1 个搜索 input、1 个“了解更多”链接。原生 select proxy 不计入可见控件。', '',
          '## 全页逐行截图覆盖', '', '| 设置标题 | 首次完整可见截图 |', '| --- | --- |']
for title in extended['extended']['allRowTitles']:
    capture = seen.get(title)
    lines.append(f'| {escape(title)} | [{capture}](details/{capture}.png) |' if capture else f'| {escape(title)} | 未覆盖 |')
lines += ['', '## 全页按钮（按名称、角色、文字去重）', '',
          '本表仅来自滚动页截图，菜单内选项见下一表。开关、分段按钮和动作按钮均只观察，未点击。', '',
          '| 名称 | 角色 | 首次可见截图 | 字号 | 图标尺寸 | disabled / checked |', '| --- | --- | --- | --- | --- | --- |']
known=set()
for m in pages:
    for c in m['visibleControls']:
        if c['tag']!='BUTTON': continue
        name=c['ariaLabel'] or c['text']; key=(name,c['role'],c['text'])
        if key in known:continue
        known.add(key)
        lines.append(f"| {escape(name)} | {c['role'] or '-'} | [{m['name']}](details/{m['name']}.png) | {c['style']['fontSize']} | {icon_sizes(c)} | {c['disabled']} / {c['ariaChecked'] or '-'} |")
lines += ['', '## 下拉菜单真实展开选项', '', '| 菜单 | 实际选项 | 弹层矩形 | 鼠标/键盘证据 |', '| --- | --- | --- | --- |']
for m in extended['measurements']:
    if not (m['name'].startswith('04-select-') and m['name'].endswith('-pointer')):continue
    for p in m['popovers']:
        options=[o['text'] for o in p['options'] if o['role'] in ['option','menuitemcheckbox']]
        keyboard=m['name'].replace('-pointer','-keyboard')
        lines.append(f"| {p['ariaLabel']} | {escape('；'.join(options))} | {rect(p['rect'])} | [鼠标](details/{m['name']}.png) / [键盘](details/{keyboard}.png) |")
lines += ['', '## 悬停记录', '', '| 对象 | title 属性 | 截图 | DOM tooltip |', '| --- | --- | --- | --- |']
for i,h in enumerate(extended['extended']['hovers'],1):
    lines.append(f"| {escape(h['label'])} | {escape(h['titleAttribute'])} | [hover-{i:02d}](details/05-hover-{i:02d}.png) | {escape(h['domTooltips'])} |")
lines += ['', 'title 属性和普通 hover 已验证；截图/DOM 没有证明 Chromium/系统原生提示框成功绘制。因此不记为 tooltip PASS，也不据此判定 tooltip 缺陷。', '']
(base/'INVENTORY.md').write_text('\n'.join(lines))
print(json.dumps({k:v for k,v in summary.items() if k not in ['captures','changedBetweenRuns']},ensure_ascii=False,indent=2))
