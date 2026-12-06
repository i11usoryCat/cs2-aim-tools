#!/usr/bin/env node
'use strict';
/**
 * 像素基线（视觉回归）——20 页 × sand/night 两主题 = 40 张 1440×900 截图。
 *
 * 典型用法（双服务器对比：迁移前 / 迁移后）：
 *   # 1) 采「迁移前」基线（before 服务器，例：_deploy 克隆起的 8809）
 *   node scripts/visual-baseline.cjs --gen --base=http://127.0.0.1:8809 --out=baseline/before-w1
 *   # 2) 采「迁移后」（当前工作区，8808）
 *   node scripts/visual-baseline.cjs --gen --base=http://127.0.0.1:8808 --out=baseline/after-w1
 *   # 3) 两套目录逐页对比（不启动浏览器），输出每页千分比 + 并排对照图 + HTML 报告
 *   node scripts/visual-baseline.cjs --compare --a=baseline/before-w1 --b=baseline/after-w1
 *
 * 其他用法：
 *   node scripts/visual-baseline.cjs --gen                       # 用默认 8808 重采 baseline/
 *   node scripts/visual-baseline.cjs --compare --out=baseline/after-w1   # 现拍 8808 与已存基线比
 *   node scripts/visual-baseline.cjs --list
 *
 * 参数：
 *   --gen                生成基线（默认模式；目标目录里旧的 *.png 会先清掉）
 *   --compare            对比模式
 *   --base=<url>         站点根地址（默认 http://127.0.0.1:8808/）；--url= 为同义词
 *   --out=<dir>          gen 输出目录 / 现拍对比的基线目录（默认 <仓库>/baseline）
 *   --a=<dir> --b=<dir>  两套已采集基线目录对比（compare 专用，不启动浏览器）
 *   --pages=a,b          只跑指定页面 id（--list 可看全部 id）
 *   --theme=sand,night   只跑指定主题
 *   --threshold=3        diff 阈值（千分比 ‰，默认 3 = 0.3%）
 *   --diff-out=<dir>     对比产物目录（并排图/总览图/report.html/compare.json；默认 <仓库>/baseline/diff）
 *   --list               打印页面清单
 *   --keep-temp          保留临时浏览器 profile
 *   --help               帮助
 *
 * 可重复性（关键）：页面脚本执行前注入 init script —— 固定 Date / performance.now /
 * Math.random（固定种子）、requestAnimationFrame 只跑前 45 帧；等 1.5s 稳定后再截图。
 * 实测同机重复采集 40 张逐像素 0 差异。采集并发恒为 1（一个 headless 实例、串行导航）。
 *
 * 退出码：0 = 通过；1 = 有失败/损坏；2 = 参数错误。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { launchBrowser, decodePNG, diffPixels, sleep, encodePNG, scaleNearest, sideBySide, composeGrid } = require('./lib/browser-test.cjs');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_BASE = 'http://127.0.0.1:8808/';
const DEFAULT_OUT = path.join(ROOT, 'baseline');
const THEMES = ['sand', 'night'];
const VIEWPORT = { width: 1440, height: 900 };
const SETTLE_MS = 1500;
const FRAME_CAP = 45;
const FIXED_TIME = 1795000000000;   // 2026-11-18T12:26:40Z：截图里的「今天」永远固定，跨天可复现
const FIXED_TIME_ISO = new Date(FIXED_TIME).toISOString();
const SHARED_ASSETS = [
  'assets/theme.css', 'assets/type.css', 'assets/line-system.css', 'assets/overlay-v3.css',
  'assets/relic.css', 'assets/refine.css', 'assets/lang-ripple.js', 'assets/lang-switch.js',
  'assets/scenes.js', 'assets/arena.js', 'assets/shell.css', 'assets/shell.js'
];

// 20 个页面（app.html 落地页 + 4 个 tab 算 5 个入口）
const PAGES = [
  { id: 'index', path: 'index.html', label: '首页' },
  { id: 'en-index', path: 'en/index.html', label: '首页 EN' },
  { id: 'methodology', path: 'methodology.html', label: '方法论' },
  { id: 'en-methodology', path: 'en/methodology.html', label: '方法论 EN' },
  { id: 'app-data', path: 'app.html', hash: '#data', label: '训练中心 · 数据' },
  { id: 'app-play', path: 'app.html', hash: '#play', label: '训练中心 · 训练' },
  { id: 'app-plan', path: 'app.html', hash: '#plan', label: '训练中心 · 计划' },
  { id: 'app-set', path: 'app.html', hash: '#set', label: '训练中心 · 设置' },
  { id: 'app-root', path: 'app.html', label: '训练中心 · 落地页（默认 #data）' },
  { id: 'tools-aim-trainer', path: 'tools/aim-trainer.html', label: '甩枪训练' },
  { id: 'tools-openloop', path: 'tools/openloop-calibrator.html', label: '开环标定' },
  { id: 'tools-sensitivity', path: 'tools/sensitivity-calibrator-strict.html', label: '灵敏度标定' },
  { id: 'tools-tracking', path: 'tools/tracking-calibrator.html', label: '跟枪标定' },
  { id: '404', path: '404.html', label: '404' },
  { id: 'dialogue', path: 'dialogue.html', label: '对话' },
  { id: 'duihua', path: '对话记录.html', label: '对话记录' },
  { id: 'xiaofeiyu', path: '小肥鱼.html', label: '小肥鱼' },
  { id: 'guanyu', path: '关于练枪.html', label: '关于练枪' },
  { id: 'bangezi', path: '八个字.html', label: '八个字' },
  { id: 'huisheng', path: '回声.html', label: '回声' }
];

// ── 参数解析（未知参数直接报错：防止误用位置参数触发 --gen 覆盖基线） ─────────
const FLAGS = ['gen', 'compare', 'list', 'keep-temp', 'help'];
const VALUED = ['base', 'url', 'out', 'a', 'b', 'pages', 'theme', 'threshold', 'diff-out'];

function fail(msg) { console.error(msg); process.exit(2); }

const argv = process.argv.slice(2);
const opts = {};
for (const arg of argv) {
  if (arg === '-h' || arg === '--help') { opts.help = true; continue; }
  if (!arg.startsWith('--')) fail('未知位置参数：' + arg + '\n本脚本不接受位置参数（比如 capture）；请用 --gen / --compare。--help 查看用法。');
  const body = arg.slice(2);
  const eq = body.indexOf('=');
  const name = eq >= 0 ? body.slice(0, eq) : body;
  const value = eq >= 0 ? body.slice(eq + 1) : null;
  if (FLAGS.indexOf(name) >= 0) {
    if (value !== null) fail('--' + name + ' 不接受取值');
    opts[name] = true;
  } else if (VALUED.indexOf(name) >= 0) {
    if (value === null) fail('--' + name + ' 需要取值，例如 --' + name + '=...');
    opts[name] = value;
  } else {
    fail('未知参数：--' + name + '\n可用参数：--' + FLAGS.concat(VALUED).join(' --') + '；--help 查看用法。');
  }
}

const HELP = [
  '像素基线（视觉回归）：20 页 × sand/night = 40 张 1440×900 截图',
  '',
  '生成基线：',
  '  node scripts/visual-baseline.cjs --gen --base=http://127.0.0.1:8808 --out=baseline/after-w1',
  '对比两套已采集基线（不启动浏览器）：',
  '  node scripts/visual-baseline.cjs --compare --a=baseline/before-w1 --b=baseline/after-w1',
  '现拍并和已存基线比（启动浏览器）：',
  '  node scripts/visual-baseline.cjs --compare --out=baseline/after-w1',
  '页面清单： node scripts/visual-baseline.cjs --list',
  '',
  '参数：--gen --compare --base=<url> --url=<url> --out=<dir> --a=<dir> --b=<dir>',
  '      --pages=a,b --theme=sand,night --threshold=3 --diff-out=<dir> --keep-temp --list'
].join('\n');

if (opts.help) { console.log(HELP); process.exit(0); }

const GEN = !!opts.gen;
const COMPARE = !!opts.compare;
if (GEN && COMPARE) fail('--gen 与 --compare 只能选一个。');
const MODE = COMPARE ? 'compare' : 'gen';
const BASE = (opts.base || opts.url || DEFAULT_BASE).replace(/\/*$/, '/');
const A_DIR = opts.a ? path.resolve(opts.a) : null;
const B_DIR = opts.b ? path.resolve(opts.b) : null;
const OUT_DIR = path.resolve(opts.out || DEFAULT_OUT);
const DIFF_DIR = path.resolve(opts['diff-out'] || path.join(ROOT, 'baseline', 'diff'));
const THRESHOLD = opts.threshold !== undefined ? parseFloat(opts.threshold) : 3;
const KEEP_TEMP = !!opts['keep-temp'];
if (!isFinite(THRESHOLD) || THRESHOLD < 0) fail('--threshold 必须是非负数字（单位：千分比 ‰）');
if (COMPARE && !!A_DIR !== !!B_DIR) fail('--compare 用 --a + --b 时必须两个都给；或者都不给（用 --out 现拍对比）。');

let selectedPages = PAGES;
if (opts.pages) {
  const wanted = opts.pages.split(',').map((s) => s.trim()).filter(Boolean);
  selectedPages = PAGES.filter((p) => wanted.indexOf(p.id) >= 0);
  const missing = wanted.filter((id) => !PAGES.some((p) => p.id === id));
  if (missing.length) fail('未知页面 id：' + missing.join(', ') + '\n可用 id：' + PAGES.map((p) => p.id).join(', '));
  if (!selectedPages.length) fail('--pages 没有匹配到页面');
}
let themes = THEMES;
if (opts.theme) {
  themes = opts.theme.split(',').map((s) => s.trim()).filter(Boolean);
  const bad = themes.filter((t) => THEMES.indexOf(t) < 0);
  if (bad.length) fail('未知主题：' + bad.join(', ') + '（可用：' + THEMES.join(', ') + '）');
}
if (opts.list) {
  console.log('页面清单（' + PAGES.length + ' 个，× ' + THEMES.length + ' 主题 = ' + (PAGES.length * THEMES.length) + ' 张）：');
  for (const p of PAGES) console.log('  ' + p.id.padEnd(22) + p.path + (p.hash || '') + '   ' + p.label);
  console.log('主题：' + THEMES.join(', ') + '   视口：' + VIEWPORT.width + 'x' + VIEWPORT.height);
  process.exit(0);
}

// ── 注入页面：固定时钟 / PRNG / rAF，预置主题与语言（清理 cs2at.* 保证干净状态） ──
function initScript(theme) {
  return [
    '(function(){',
    '  try {',
    '    for (var i = localStorage.length - 1; i >= 0; i--) {',
    '      var k = localStorage.key(i);',
    '      if (k && k.indexOf("cs2at.") === 0) localStorage.removeItem(k);',
    '    }',
    '    var isEN = location.pathname.indexOf("/en/") >= 0;',
    '    localStorage.setItem("cs2at.theme", ' + JSON.stringify(theme) + ');',
    '    localStorage.setItem("cs2at.themeUser", "1");',
    '    localStorage.setItem("cs2at.lang", isEN ? "en" : "zh");',
    '    localStorage.setItem("cs2at.mtClosed", "1");',
    '  } catch (e) {}',
    '  var FIXED = ' + FIXED_TIME + ';',
    '  var RealDate = Date;',
    '  function FakeDate() {',
    '    if (arguments.length === 0) return new RealDate(FIXED);',
    '    var args = [].slice.call(arguments);',
    '    return new (Function.prototype.bind.apply(RealDate, [null].concat(args)))();',
    '  }',
    '  FakeDate.prototype = RealDate.prototype;',
    '  FakeDate.now = function () { return FIXED; };',
    '  FakeDate.parse = RealDate.parse; FakeDate.UTC = RealDate.UTC;',
    '  window.Date = FakeDate;',
    '  var seed = 0x9e3779b9;',
    '  Math.random = function () {',
    '    seed |= 0; seed = seed + 0x6d2b79f5 | 0;',
    '    var t = Math.imul(seed ^ seed >>> 15, 1 | seed);',
    '    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;',
    '    return ((t ^ t >>> 14) >>> 0) / 4294967296;',
    '  };',
    '  try { Object.defineProperty(performance, "now", { value: function () { return 1000; }, configurable: true }); } catch (e) {}',
    '  var rawRaf = window.requestAnimationFrame;',
    '  var frameN = 0;',
    '  window.requestAnimationFrame = function (cb) {',
    '    return rawRaf.call(window, function () { frameN++; if (frameN <= ' + FRAME_CAP + ') cb(1000); });',
    '  };',
    '})();'
  ].join('\n');
}

// ── 通用小工具 ──────────────────────────────────────────────────────────────
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function shotFile(id, theme) { return id + '.' + theme + '.png'; }
function localTime(d) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
let navSeq = 0;
function urlFor(base, page) {
  // 唯一 __vb 参数：保证 app.html 的 hash 切换也触发整页重新加载（否则不会执行 init script）
  return base + encodeURI(page.path) + '?__vb=' + (++navSeq) + (page.hash || '');
}
function readManifest(dir) {
  const p = path.join(dir, 'manifest.json');
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; }
}

/** 截图一页（一个主题）：返回 { buffer, width, height, notes, themeApplied } */
async function captureShot(browser, base, page, theme) {
  const notes = [];
  const nav = await browser.navigate(urlFor(base, page), { waitAfter: 700, timeoutMs: 15000 });
  if (!nav.loadFired) notes.push('load 事件超时');
  await sleep(SETTLE_MS);
  const applied = await browser.ev('document.documentElement.getAttribute("data-theme")');
  if (applied !== theme) {
    notes.push('主题未自动生效（' + applied + '）→ 强制 ' + theme);
    await browser.ev('document.documentElement.setAttribute("data-theme", ' + JSON.stringify(theme) + ')');
    await sleep(200);
  }
  try { await browser.ev('(document.fonts && document.fonts.ready ? document.fonts.ready.then(function(){return 1;}) : Promise.resolve(1))'); } catch (e) {}
  try { await browser.ev('window.scrollTo(0,0)'); } catch (e) {}
  await sleep(120);
  const buffer = await browser.screenshot();
  const img = decodePNG(buffer);
  if (img.w !== VIEWPORT.width || img.h !== VIEWPORT.height) notes.push('尺寸异常：' + img.w + 'x' + img.h);
  return { buffer: buffer, width: img.w, height: img.h, notes: notes, themeApplied: applied };
}

/** 用 HTTP 抓页面/共享资产并计算 sha256（记录「这份基线对应哪版代码」） */
async function fetchSourceHashes(base) {
  const out = {};
  const rels = Array.from(new Set(selectedPages.map((p) => p.path).concat(SHARED_ASSETS)));
  for (const rel of rels) {
    try {
      const res = await fetch(base + encodeURI(rel), { signal: AbortSignal.timeout(10000) });
      if (!res.ok) { out[rel] = 'HTTP ' + res.status; continue; }
      const buf = Buffer.from(await res.arrayBuffer());
      out[rel] = { sha256: sha256(buf), bytes: buf.length };
    } catch (e) {
      out[rel] = 'unreachable';
    }
  }
  return out;
}

// ── 生成基线 ────────────────────────────────────────────────────────────────
async function generate() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const f of fs.readdirSync(OUT_DIR)) if (/\.png$/i.test(f)) fs.rmSync(path.join(OUT_DIR, f));

  const startedAt = new Date();
  console.log('生成像素基线');
  console.log('  服务器：' + BASE);
  console.log('  输出：  ' + OUT_DIR);
  console.log('  范围：  ' + selectedPages.length + ' 页 × ' + themes.length + ' 主题 = ' + (selectedPages.length * themes.length) + ' 张  ' + VIEWPORT.width + 'x' + VIEWPORT.height);
  console.log('  开始：  ' + localTime(startedAt) + '（并发 1，串行截图）');
  console.log('');

  const browser = await launchBrowser({ width: VIEWPORT.width, height: VIEWPORT.height, base: BASE });
  const shots = [];
  let failed = 0;
  try {
    let version = '';
    try { const v = await browser.send('Browser.getVersion'); version = v.product || ''; } catch (e) {}
    for (const page of selectedPages) {
      for (const theme of themes) {
        await browser.addInitScript(initScript(theme));
        const t0 = Date.now();
        let shot;
        try {
          shot = await captureShot(browser, BASE, page, theme);
        } catch (e) {
          failed++;
          console.log('✗ ' + page.id + '.' + theme + '  截图失败：' + (e && e.message));
          continue;
        }
        const file = shotFile(page.id, theme);
        fs.writeFileSync(path.join(OUT_DIR, file), shot.buffer);
        shots.push({
          id: page.id, label: page.label, path: page.path, hash: page.hash || null, theme: theme,
          file: file, width: shot.width, height: shot.height, bytes: shot.buffer.length,
          sha256: sha256(shot.buffer), themeApplied: shot.themeApplied, notes: shot.notes
        });
        console.log('✓ ' + (page.id + '.' + theme).padEnd(30) + shot.width + 'x' + shot.height +
          '  ' + (shot.buffer.length / 1024).toFixed(0) + 'KB  ' + ((Date.now() - t0) / 1000).toFixed(1) + 's' +
          (shot.notes.length ? '  ⚠ ' + shot.notes.join('；') : ''));
      }
    }

    // 主题自检：同页 sand / night 应有像素差异（否则说明主题没生效）
    const warnings = [];
    for (const page of selectedPages) {
      if (themes.indexOf('sand') < 0 || themes.indexOf('night') < 0) continue;
      const a = shots.find((x) => x.id === page.id && x.theme === 'sand');
      const b = shots.find((x) => x.id === page.id && x.theme === 'night');
      if (!a || !b) continue;
      const d = diffPixels(decodePNG(fs.readFileSync(path.join(OUT_DIR, a.file))), decodePNG(fs.readFileSync(path.join(OUT_DIR, b.file))));
      if (d.diffPixels === 0) { warnings.push(page.id); console.log('⚠ 主题自检：' + page.id + ' 的 sand/night 截图完全一样，主题可能没生效'); }
    }

    const sources = await fetchSourceHashes(BASE);
    const manifest = {
      kind: 'vernier-pixel-baseline',
      schema: 2,
      label: path.basename(OUT_DIR),
      generatedAt: new Date().toISOString(),
      generatedAtLocal: localTime(new Date()),
      baseUrl: BASE,
      capture: { concurrency: 1, engine: 'headless edge via CDP', settleMs: SETTLE_MS },
      viewport: { width: VIEWPORT.width, height: VIEWPORT.height, deviceScaleFactor: 1 },
      browser: version,
      determinism: {
        frozenDate: FIXED_TIME_ISO, frozenDateMs: FIXED_TIME, frameCap: FRAME_CAP,
        prngSeed: '0x9e3779b9', note: '固定 Date/performance.now/Math.random + rAF 帧数上限；同机重复采集应逐像素一致'
      },
      pageCount: selectedPages.length, themeCount: themes.length, shotCount: shots.length,
      pages: selectedPages.map((p) => ({ id: p.id, path: p.path, hash: p.hash || null, label: p.label })),
      shots: shots.slice().sort((a, b) => (a.id + a.theme < b.id + b.theme ? -1 : 1)),
      sources: { fetchedAt: new Date().toISOString(), files: sources },
      themeSelfCheckWarnings: warnings
    };
    fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    const elapsed = ((Date.now() - startedAt.getTime()) / 1000).toFixed(1);
    console.log('');
    console.log('基线已写入：' + OUT_DIR);
    console.log('  截图 ' + shots.length + ' 张，失败 ' + failed + ' 张，用时 ' + elapsed + 's');
    console.log('  采集时间：' + localTime(startedAt) + ' ~ ' + localTime(new Date()) + '   服务器：' + BASE);
    console.log('  清单：' + path.join(OUT_DIR, 'manifest.json'));
    if (failed) process.exitCode = 1;
  } finally {
    browser.close();
    if (!KEEP_TEMP) { /* profile 由 close() 清理 */ }
  }
}

// ── 对比 ────────────────────────────────────────────────────────────────────
function loadSet(dir) {
  const manifest = readManifest(dir);
  const set = { dir: dir, manifest: manifest, entries: [] };
  if (manifest && Array.isArray(manifest.shots)) {
    set.entries = manifest.shots.map((s) => ({ id: s.id, theme: s.theme, path: s.path, hash: s.hash, label: s.label, file: s.file }));
    return set;
  }
  // 没有 manifest 时退回扫描文件名
  if (!fs.existsSync(dir)) return set;
  for (const f of fs.readdirSync(dir)) {
    const m = /^(.+)\.(sand|night)\.png$/i.exec(f);
    if (m) set.entries.push({ id: m[1], theme: m[2].toLowerCase(), file: f, path: null, hash: null, label: m[1] });
  }
  return set;
}

function compareEntries(A, B) {
  const key = (e) => e.id + '|' + e.theme;
  const mapA = new Map(A.map((e) => [key(e), e]));
  const mapB = new Map(B.map((e) => [key(e), e]));
  const keys = [];
  const seen = new Set();
  for (const e of A.concat(B)) { if (!seen.has(key(e))) { seen.add(key(e)); keys.push(key(e)); } }
  const rows = [];
  for (const k of keys) {
    const a = mapA.get(k), b = mapB.get(k);
    rows.push({ id: a ? a.id : b.id, theme: a ? a.theme : b.theme, a: a || null, b: b || null });
  }
  return rows;
}

/** 输出并排对照图 / 总览图 / HTML 报告 / JSON。rows 带 d（diffPixels 结果） */
function writeArtifacts(rows, meta) {
  fs.rmSync(DIFF_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(DIFF_DIR, 'pairs'), { recursive: true });
  fs.mkdirSync(path.join(DIFF_DIR, 'full'), { recursive: true });

  const loaded = [];   // {row, imgA, imgB}
  for (const row of rows) {
    if (!row.a || !row.b || row.error) continue;
    try {
      const pa = path.join(A_DIR || meta.aDir, row.a.file);
      const pb = path.join(B_DIR || meta.bDir, row.b.file);
      if (!fs.existsSync(pa) || !fs.existsSync(pb)) { row.error = '文件缺失'; continue; }
      const imgA = decodePNG(fs.readFileSync(pa));
      const imgB = decodePNG(fs.readFileSync(pb));
      row.d = diffPixels(imgA, imgB);
      loaded.push({ row: row, imgA: imgA, imgB: imgB });
    } catch (e) {
      row.error = (e && e.message) || String(e);
    }
  }

  // 1) 每张一张「缩小并排图」（before|after），供 HTML 报告内嵌
  const pairPaths = [];
  for (const it of loaded) {
    const smallA = scaleNearest(it.imgA, 400, 250);
    const smallB = scaleNearest(it.imgB, 400, 250);
    const pair = sideBySide(smallA, smallB, 4, [220, 40, 40, 255]);
    const name = it.row.id + '.' + it.row.theme + '.png';
    fs.writeFileSync(path.join(DIFF_DIR, 'pairs', name), encodePNG(pair));
    it.pairName = name;
    pairPaths.push(name);
  }
  // 2) 有差异的再存一张全尺寸并排图，方便细看
  for (const it of loaded) {
    if (!it.row.d || it.row.d.diffPixels === 0) continue;
    const full = sideBySide(it.imgA, it.imgB, 6, [220, 40, 40, 255]);
    fs.writeFileSync(path.join(DIFF_DIR, 'full', it.row.id + '.' + it.row.theme + '.png'), encodePNG(full));
  }
  // 3) 总览图：所有对比对缩略并排，绿框=0 差异 / 黄框=阈值内 / 红框=超阈值
  const cells = [];
  for (const it of loaded) {
    if (!it.pairName) continue;
    const pair = decodePNG(fs.readFileSync(path.join(DIFF_DIR, 'pairs', it.pairName)));
    const pm = it.row.d ? it.row.d.permille : 1000;
    const border = !it.row.d ? [200, 200, 200, 255]
      : it.row.d.diffPixels === 0 ? [40, 170, 80, 255]
      : pm > THRESHOLD ? [220, 40, 40, 255] : [220, 170, 40, 255];
    cells.push({ img: pair, borderColor: border });
  }
  let contactName = null;
  if (cells.length) {
    const cols = cells.length <= 8 ? 2 : 3;
    const sheet = composeGrid(cells, cols, 10, [28, 28, 28, 255]);
    contactName = 'contact-sheet.png';
    fs.writeFileSync(path.join(DIFF_DIR, contactName), encodePNG(sheet));
  }

  // 4) JSON
  const json = {
    kind: 'vernier-pixel-compare',
    schema: 1,
    generatedAt: new Date().toISOString(),
    generatedAtLocal: localTime(new Date()),
    a: { dir: meta.aDir, baseUrl: meta.aBase, capturedAt: meta.aCapturedAt },
    b: { dir: meta.bDir, baseUrl: meta.bBase, capturedAt: meta.bCapturedAt },
    viewport: meta.viewport || VIEWPORT,
    thresholdPermille: THRESHOLD,
    rows: rows.map((r) => ({
      id: r.id, theme: r.theme, diffPixels: r.d ? r.d.diffPixels : null,
      permille: r.d ? r.d.permille : null, maxChannelDelta: r.d ? r.d.maxChannelDelta : null,
      bbox: r.d ? r.d.bbox : null, error: r.error || null,
      aFile: r.a ? r.a.file : null, bFile: r.b ? r.b.file : null
    }))
  };
  fs.writeFileSync(path.join(DIFF_DIR, 'compare.json'), JSON.stringify(json, null, 2) + '\n');

  // 5) HTML 报告（可双击打开；不依赖任何外部资源）
  const esc = (s) => String(s === null || s === undefined ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const rowsHtml = rows.map((r) => {
    const d = r.d;
    const ok = d && d.diffPixels === 0;
    const fail = !d || r.error || d.permille > THRESHOLD;
    const cls = fail ? 'fail' : ok ? 'ok' : 'warn';
    const label = !d ? '文件缺失/错误' : (d.diffPixels === 0 ? '0' : d.diffPixels);
    return '<tr class="' + cls + '"><td>' + esc(r.id) + '</td><td>' + esc(r.theme) + '</td><td>' +
      label + '</td><td>' + (d ? d.permille.toFixed(1) : '-') + ' ‰</td><td>' +
      (d ? d.maxChannelDelta : '-') + '</td><td>' + (fail ? 'FAIL' : 'OK') + '</td>' +
      '<td>' + (r.error ? esc(r.error) : '') + '</td></tr>';
  }).join('\n');
  const imgHtml = loaded.filter((it) => it.pairName).map((it) => {
    const pm = it.row.d ? it.row.d.permille : 0;
    const fail = !it.row.d || pm > THRESHOLD;
    return '<figure class="' + (fail ? 'fail' : '') + '"><figcaption>' + esc(it.row.id) + ' · ' + esc(it.row.theme) +
      '— ' + (it.row.d ? it.row.d.diffPixels : '-') + ' px / ' + (it.row.d ? pm.toFixed(1) : '-') + ' ‰' +
      '（左 before｜右 after）</figcaption><img src="pairs/' + esc(it.pairName) + '" alt="' + esc(it.row.id) + '"></figure>';
  }).join('\n');
  const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>像素对比报告 · Vernier</title>' +
    '<style>body{font:14px/1.6 -apple-system,"Segoe UI",sans-serif;margin:24px;background:#faf8f4;color:#222}' +
    'h1{font-size:20px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 10px}.meta{color:#666;font-size:13px;margin-bottom:18px}' +
    'table{border-collapse:collapse;width:100%;margin:10px 0 18px}th,td{border:1px solid #ddd;padding:5px 8px;text-align:left;font-size:13px}' +
    'th{background:#f0ece4}tr.ok td:first-child{border-left:4px solid #2a9d4a}tr.warn td:first-child{border-left:4px solid #d2a02a}tr.fail td:first-child{border-left:4px solid #d22}' +
    'tr.fail{background:#fff2f0}.summary{display:flex;gap:18px;flex-wrap:wrap;margin:8px 0 16px}' +
    '.card{border:1px solid #ddd;padding:8px 14px;background:#fff}.card b{font-size:20px;display:block}' +
    'img{max-width:100%;border:1px solid #ccc;display:block}figure{margin:0 0 18px}figcaption{font-size:12px;color:#666;margin-bottom:4px}' +
    'figure.fail figcaption{color:#c00}' +
    '.contact{max-width:100%;border:1px solid #ccc}</style></head><body>' +
    '<h1>像素对比报告 · Vernier</h1>' +
    '<div class="meta">A（before）：' + esc(meta.aDir) + (meta.aBase ? '　服务器 ' + esc(meta.aBase) : '') + (meta.aCapturedAt ? '　采集 ' + esc(meta.aCapturedAt) : '') + '<br>' +
    'B（after）：' + esc(meta.bDir) + (meta.bBase ? '　服务器 ' + esc(meta.bBase) : '') + (meta.bCapturedAt ? '　采集 ' + esc(meta.bCapturedAt) : '') + '<br>' +
    '阈值 ' + THRESHOLD + ' ‰　生成 ' + localTime(new Date()) + '</div>' +
    '<div class="summary">' +
    '<div class="card"><b>' + rows.length + '</b>对比张数</div>' +
    '<div class="card"><b>' + rows.filter((r) => r.d && r.d.diffPixels === 0).length + '</b>逐像素 0 差异</div>' +
    '<div class="card"><b>' + rows.filter((r) => !r.d || r.error || r.d.permille > THRESHOLD).length + '</b>超阈值 / 失败</div>' +
    '<div class="card"><b>' + rows.reduce((m, r) => Math.max(m, r.d ? r.d.permille : 0), 0).toFixed(1) + '</b>最大差异 ‰</div></div>' +
    (contactName ? '<h2>总览（全部对比对：左 before｜右 after；绿框=0 差异，黄框=阈值内，红框=超阈值）</h2><img class="contact" src="' + contactName + '" alt="contact sheet">' : '') +
    '<h2>逐页数据</h2><table><tr><th>页面</th><th>主题</th><th>差异像素</th><th>千分比</th><th>最大通道差</th><th>结论</th><th>错误</th></tr>' + rowsHtml + '</table>' +
    '<h2>并排对照（缩略）</h2>' + imgHtml +
    '</body></html>';
  fs.writeFileSync(path.join(DIFF_DIR, 'report.html'), html);

  return { contactName: contactName, pairs: pairPaths };
}

async function compare() {
  let aDir, bDir, aBase = '', bBase = '', aCapturedAt = '', bCapturedAt = '', viewport = VIEWPORT;
  let capturedLive = null;

  if (A_DIR && B_DIR) {
    aDir = A_DIR; bDir = B_DIR;
    const ma = readManifest(aDir), mb = readManifest(bDir);
    aBase = ma ? ma.baseUrl : ''; bBase = mb ? mb.baseUrl : '';
    aCapturedAt = ma ? (ma.generatedAtLocal || ma.generatedAt) : '';
    bCapturedAt = mb ? (mb.generatedAtLocal || mb.generatedAt) : '';
    if (ma && mb && (ma.viewport.width !== mb.viewport.width || ma.viewport.height !== mb.viewport.height)) {
      console.error('两套基线视口不一致：' + JSON.stringify(ma.viewport) + ' vs ' + JSON.stringify(mb.viewport));
      process.exit(1);
    }
    if (ma) viewport = ma.viewport;
  } else {
    // 现拍模式：A = --out 里已存基线，B = 用 --base 现场截图
    aDir = OUT_DIR;
    bDir = OUT_DIR;
    let ma = readManifest(aDir);
    // 便捷解析：--out 指向 baseline/ 这类「套目录」时，自动挑 <out>/before-*（或唯一子目录）当基线
    if (!ma && fs.existsSync(aDir)) {
      const subs = fs.readdirSync(aDir)
        .map((d) => path.join(aDir, d))
        .filter((p) => { try { return fs.statSync(p).isDirectory() && fs.existsSync(path.join(p, 'manifest.json')); } catch (e) { return false; } });
      const pick = subs.find((p) => /before-/i.test(path.basename(p))) || (subs.length === 1 ? subs[0] : null);
      if (pick) { aDir = pick; ma = readManifest(aDir); console.log('（--out 未直接给基线，自动选用：' + path.relative(ROOT, aDir) + '）'); }
    }
    if (!ma) { console.error('找不到基线清单：' + path.join(OUT_DIR, 'manifest.json') + '\n要么先 --gen，要么用 --compare --a=<dir> --b=<dir>。'); process.exit(2); }
    aBase = ma.baseUrl || ''; aCapturedAt = ma.generatedAtLocal || ma.generatedAt || '';
    bBase = BASE;
    console.log('现拍对比：' + aDir + '（基线） vs ' + BASE + '（实时）');
    const browser = await launchBrowser({ width: ma.viewport.width, height: ma.viewport.height, base: BASE });
    try {
      capturedLive = [];
      for (const entry of ma.shots) {
        await browser.addInitScript(initScript(entry.theme));
        let shot;
        try {
          shot = await captureShot(browser, BASE, { id: entry.id, path: entry.path, hash: entry.hash }, entry.theme);
        } catch (e) {
          console.log('✗ ' + entry.id + '.' + entry.theme + ' 截图失败：' + (e && e.message));
          continue;
        }
        capturedLive.push({ id: entry.id, theme: entry.theme, path: entry.path, hash: entry.hash, label: entry.label, file: 'LIVE', buffer: shot.buffer });
      }
      bCapturedAt = localTime(new Date());
    } finally { browser.close(); }
    const liveDir = path.join(require('os').tmpdir(), 'vernier-live-' + process.pid + '-' + Date.now());
    fs.mkdirSync(liveDir, { recursive: true });
    for (const e of capturedLive) {
      if (e.file === 'LIVE' && e.buffer) { fs.writeFileSync(path.join(liveDir, e.id + '.' + e.theme + '.png'), e.buffer); e.file = e.id + '.' + e.theme + '.png'; }
    }
    bDir = liveDir;
  }

  const setA = loadSet(aDir);
  const setB = capturedLive ? { dir: bDir, manifest: null, entries: capturedLive } : loadSet(bDir);
  if (!setA.entries.length && A_DIR) { console.error('A 目录没有可对比的截图：' + aDir); process.exit(2); }
  if (!setB.entries.length) { console.error('B 目录没有可对比的截图：' + bDir); process.exit(2); }
  let allRows = compareEntries(setA.entries, setB.entries);
  if (opts.pages) allRows = allRows.filter((r) => selectedPages.some((p) => p.id === r.id));
  // A（before）有、B（after）没采的页面：不参与判断，只提示（W1 阶段只采 4 页 after 的常见情况）
  const skipCount = allRows.filter((r) => r.a && !r.b).length;
  // B 有、A 没有：基线缺页，算失败
  const onlyB = allRows.filter((r) => !r.a);
  const rows = allRows.filter((r) => r.a && r.b).concat(onlyB);

  // 按页面顺序输出
  const order = [];
  const byId = new Map();
  for (const r of rows) {
    if (!byId.has(r.id)) { byId.set(r.id, []); order.push(r.id); }
    byId.get(r.id).push(r);
  }
  const meta = { aDir: aDir, bDir: bDir, aBase: aBase, bBase: bBase, aCapturedAt: aCapturedAt, bCapturedAt: bCapturedAt, viewport: viewport };
  const artifacts = writeArtifacts(rows, meta);
  if (capturedLive && bDir !== OUT_DIR) { try { fs.rmSync(bDir, { recursive: true, force: true }); } catch (e) {} }

  let failedShots = 0, exactShots = 0, worst = null;
  for (const id of order) {
    const rs = byId.get(id);
    const bad = rs.some((r) => !r.d || r.error || r.d.permille > THRESHOLD);
    if (bad) failedShots++;
    const label = (rs.find((r) => r.a && r.a.label) || {}).label || id;
    console.log((bad ? '✗ FAIL ' : '✓ OK   ') + id.padEnd(20) + label);
    for (const r of rs) {
      const prefix = '   ' + r.theme.padEnd(6);
      if (!r.d || r.error) { console.log(prefix + 'ERROR  ' + (r.error || '缺少一侧截图')); continue; }
      const d = r.d;
      const flag = d.permille > THRESHOLD ? '   ✗ 超阈值' : '';
      const bbox = d.bbox ? '   bbox=' + d.bbox.x + ',' + d.bbox.y + ' ' + d.bbox.w + '×' + d.bbox.h : '';
      console.log(prefix + d.permille.toFixed(1).padStart(8) + ' ‰   diff=' + String(d.diffPixels).padEnd(8) + ' maxΔ=' + String(d.maxChannelDelta).padStart(3) + bbox + flag);
      if (d.diffPixels === 0) exactShots++;
      if (!worst || (r.d && r.d.permille > worst.d.permille)) worst = r;
    }
  }
  const shotCount = rows.length;
  const failCount = rows.filter((r) => !r.d || r.error || r.d.permille > THRESHOLD).length;
  console.log('');
  console.log('对比完成：' + shotCount + ' 张（' + order.length + ' 页），通过 ' + (shotCount - failCount) + '，失败 ' + failCount + '，阈值 ' + THRESHOLD + ' ‰' + (skipCount ? '（另有 ' + skipCount + ' 张 A 有 B 未采集，已跳过；如需全量请给 after 采全 40 张）' : ''));
  console.log('  逐像素 0 差异：' + exactShots + ' / ' + shotCount + ' 张');
  if (worst && worst.d) console.log('  最大差异：' + worst.id + '.' + worst.theme + ' → ' + worst.d.diffPixels + ' px / ' + worst.d.permille.toFixed(1) + ' ‰');
  console.log('  产物目录：' + DIFF_DIR);
  console.log('    report.html       逐页数据 + 并排对照' + (artifacts.contactName ? ' + 总览图' : ''));
  if (artifacts.contactName) console.log('    contact-sheet.png 全部对比对总览（绿=0 差异 / 黄=阈值内 / 红=超阈值）');
  console.log('    pairs/            每张缩略并排图（before|after）');
  console.log('    full/             有差异的全尺寸并排图');
  console.log('    compare.json      机器可读结果');
  if (failCount) process.exitCode = 1;
  return { failCount: failCount, shotCount: shotCount, exactShots: exactShots };
}

(async () => {
  if (MODE === 'gen') {
    await generate();
  } else {
    console.log('像素基线对比');
    if (A_DIR && B_DIR) console.log('  A：' + A_DIR + '\n  B：' + B_DIR);
    else console.log('  基线：' + OUT_DIR + '\n  实拍：' + BASE);
    console.log('');
    await compare();
  }
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error('FAILED:', (e && e.stack) || e); process.exit(1); });
