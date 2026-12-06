#!/usr/bin/env node
'use strict';
/**
 * 交互状态机回归测试 —— 覆盖「像素基线测不到、只能靠用户发现」的状态机问题。
 *
 * 用例：
 *   lock        训练器一局：开始 → 点击画面/锁定(mock) → 倒计时 → 结束 → 再来一组 → 再锁定
 *   fullscreen  全屏：mock requestFullscreen / exitFullscreen，按 F 键来回切
 *   lang        语言：9 个入口真实点击切换，断言 html lang 翻转 + 可见 CJK 文本 0 + aria-label/title CJK 0
 *   calendar    日历：cs2at.start 播种 31 天前 → 当前月 / markDone 禁用；清空 → 可点
 *   dpi         设置持久化：改 DPI → 刷新 → 值保留
 *
 * 用法：
 *   node scripts/interact-test.cjs                    # 全跑
 *   node scripts/interact-test.cjs --only=lock,fullscreen
 *   node scripts/interact-test.cjs --list
 *   node scripts/interact-test.cjs --url=http://127.0.0.1:8808/
 *   node scripts/interact-test.cjs --strict-attr      # 语言用例：隐藏元素的属性也计入失败（默认仅可见元素）
 *
 * 约定：
 *   - 全部用 CDP 驱动真实 mouse/key 事件（不是 el.click()），mock 只替换浏览器做不到的那一步：
 *     指针锁（headless 无法真的锁定）与全屏（headless 没有真实全屏窗口）。
 *   - 每个用例独立浏览器 profile，互相不污染 localStorage。
 *
 * 退出码：0 = 全 PASS；1 = 有 FAIL。
 */

const path = require('path');
const { launchBrowser, sleep } = require('./lib/browser-test.cjs');

const DEFAULT_BASE = 'http://127.0.0.1:8808/';
function argValue(name) {
  const prefix = '--' + name + '=';
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}
const HAS = (name) => process.argv.includes('--' + name);
const BASE = (argValue('url') || DEFAULT_BASE).replace(/\/*$/, '/');
const STRICT_ATTR = HAS('strict-attr');
const ONLY = (argValue('only') || '').split(',').map((s) => s.trim()).filter(Boolean);

// ── 小工具 ──────────────────────────────────────────────────────────────────
function step(steps, name, ok, detail) {
  steps.push({ name: name, ok: !!ok, detail: detail === undefined ? '' : String(detail) });
  return !!ok;
}
async function launch(ctx) {
  return ctx.launch();
}
const todayStr = () => {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
};
const daysAgoStr = (n) => {
  const d = new Date(Date.now() - n * 86400000), p = (x) => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
};
const currentMonthLabel = () => {
  const d = new Date();
  return d.getFullYear() + ' 年 ' + (d.getMonth() + 1) + ' 月';
};

// ── 用例 1：训练器一局 ──────────────────────────────────────────────────────
async function caseLock(ctx) {
  const steps = [];
  const metrics = {};
  const b = await launch(ctx);
  try {
    await b.navigate('tools/aim-trainer.html?delay=1&lang=zh', { waitAfter: 1400 });

    const init = await b.evJSON('({waiting:waiting,running:running,device:device})');
    step(steps, '初始状态：未开始（waiting=false / running=false）', init.waiting === false && init.running === false, JSON.stringify(init));

    // ① 点开始 → waiting=true
    const goClick = await b.click('#go');
    const goState = await b.waitFor('waiting===true', 2000) ? await b.evJSON('({waiting:waiting,running:running})') : null;
    step(steps, '点击「开始」→ waiting=true（进入等待锁定态）', goClick.ok && goState && goState.waiting === true && goState.running === false,
      'click=' + JSON.stringify(goClick.ok) + ' state=' + JSON.stringify(goState));
    await sleep(500);
    const grabOn = await b.ev('document.getElementById("grab").classList.contains("on")');
    step(steps, '等待锁定时出现「点击画面开始」抓取层', grabOn === true, 'grab.on=' + grabOn);
    metrics.afterStart = goState;

    // ② mock doLock（headless 里无法真的锁鼠标）+ 计数；再手动触发 pointerlockchange 模拟锁定成功
    await b.ev('window.__lockCalls=0; window.__origDoLock=doLock; doLock=function(){ window.__lockCalls++; };');
    await b.ev('(function(){' +
      'window.__cv=document.querySelector("canvas");' +
      'Object.defineProperty(document,"pointerLockElement",{configurable:true,get:function(){return window.__cv;}});' +
      'document.dispatchEvent(new Event("pointerlockchange"));' +
      '})()');
    await sleep(150);
    const cd = await b.evJSON('({waiting:waiting,running:running,cdShown:document.getElementById("cd").classList.contains("show"),cdNum:(document.getElementById("cdNum")||{}).textContent})');
    metrics.countdownNum = cd.cdNum;
    step(steps, '锁定成功（pointerlockchange）→ 进入倒计时（waiting=true / running=false）',
      cd.waiting === true && cd.running === false && cd.cdShown === true, JSON.stringify(cd));

    // ③ 倒计时结束 → 开跑
    const tCd = Date.now();
    const running = await b.waitFor('running===true', 4000);
    metrics.countdownMs = Date.now() - tCd;
    step(steps, '倒计时结束自动开跑（running=true / waiting=false）', running === true,
      'after ' + metrics.countdownMs + 'ms');

    // ④ 一局结束（注入 finish()，等价于自然打完/超时结束——整局 40 球/90s 不适合进回归测试）
    await b.ev('finish()');
    await sleep(250);
    const fin = await b.evJSON('({running:running,resShown:document.getElementById("res").classList.contains("show"),trial:trial,hits:hits})');
    step(steps, '一局结束：结果面板出现、running=false', fin.running === false && fin.resShown === true, JSON.stringify(fin));

    // ⑤ 解开指针锁 mock（等价 finish() 里的 exitPointerLock），再点「再来一组」
    await b.ev('(function(){ try{ delete document.pointerLockElement; }catch(e){} document.dispatchEvent(new Event("pointerlockchange")); })()');
    const againClick = await b.click('#again');
    await sleep(300);
    const again = await b.evJSON('({waiting:waiting,running:running,resShown:document.getElementById("res").classList.contains("show"),lockCalls:window.__lockCalls})');
    step(steps, '点「再来一组」→ waiting=true、结果面板收起', againClick.ok && again.waiting === true && again.running === false && again.resShown === false,
      'click=' + againClick.ok + ' state=' + JSON.stringify(again));

    // ⑥ 再来一组后点画面 → doLock 必须被再次调用
    await b.ev('document.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true,pointerType:"mouse"}))');
    await sleep(150);
    const pd = await b.evJSON('({lockCalls:window.__lockCalls,waiting:waiting})');
    metrics.lockCallsRound2 = pd.lockCalls;
    step(steps, '再来一组后点击画面：doLock 被再次调用', pd.lockCalls === 1, 'lockCalls=' + pd.lockCalls);

    // ⑦ 第二局能真正开跑（再来一组不是死路）
    await b.ev('(function(){ Object.defineProperty(document,"pointerLockElement",{configurable:true,get:function(){return window.__cv;}}); document.dispatchEvent(new Event("pointerlockchange")); })()');
    const running2 = await b.waitFor('running===true', 4000);
    const round2 = running2 ? await b.evJSON('({waiting:waiting,running:running,trial:trial})') : null;
    step(steps, '第二局锁定后倒计时结束、正常开跑', running2 === true, JSON.stringify(round2));
  } finally { b.close(); }
  return { steps: steps, metrics: metrics };
}

// ── 用例 2：全屏 F 键 ───────────────────────────────────────────────────────
async function caseFullscreen(ctx) {
  const steps = [];
  const metrics = {};
  const b = await launch(ctx);
  try {
    await b.navigate('tools/aim-trainer.html?lang=zh', { waitAfter: 1400 });

    // headless 没有真实全屏窗口：用有状态的 mock 模拟 fullscreenElement 翻转
    await b.ev('(function(){' +
      'window.__fs={req:0,exit:0};' +
      'var active=null;' +
      'var el=document.documentElement;' +
      'Object.defineProperty(document,"fullscreenElement",{configurable:true,get:function(){return active;}});' +
      'el.requestFullscreen=function(){ window.__fs.req++; active=el; document.dispatchEvent(new Event("fullscreenchange")); return Promise.resolve(); };' +
      'document.exitFullscreen=function(){ window.__fs.exit++; active=null; document.dispatchEvent(new Event("fullscreenchange")); return Promise.resolve(); };' +
      'return 1;' +
      '})()');

    await b.pressKey('f', 'KeyF', 70);
    await sleep(350);
    const f1 = await b.evJSON('({fs:window.__fs,inFull:!!document.fullscreenElement,btn:document.getElementById("fsBtn").textContent})');
    metrics.firstF = f1.fs;
    step(steps, '按 F → documentElement.requestFullscreen 被调用 1 次', f1.fs.req === 1 && f1.fs.exit === 0 && f1.inFull === true, JSON.stringify(f1.fs) + ' inFull=' + f1.inFull);

    await b.pressKey('f', 'KeyF', 70);
    await sleep(350);
    const f2 = await b.evJSON('({fs:window.__fs,inFull:!!document.fullscreenElement,btn:document.getElementById("fsBtn").textContent})');
    metrics.secondF = f2.fs;
    step(steps, '再按 F → document.exitFullscreen 被调用 1 次', f2.fs.exit === 1 && f2.inFull === false, JSON.stringify(f2.fs) + ' inFull=' + f2.inFull);
    step(steps, '全屏按钮文案跟随状态同步', /退出全屏/.test(f1.btn) && /全屏/.test(f2.btn) && !/退出全屏/.test(f2.btn), 'F1="' + f1.btn + '" F2="' + f2.btn + '"');
  } finally { b.close(); }
  return { steps: steps, metrics: metrics };
}

// ── 用例 3：语言入口 ────────────────────────────────────────────────────────
const LANG_ENTRIES = [
  { id: 'index', url: 'index.html', primary: 'zh', other: 'en', sel: '#langTop span[data-l="en"]', back: '#langTop span[data-l="zh"]' },
  { id: 'en-index', url: 'en/index.html', primary: 'en', other: 'zh', sel: '#langTop span[data-l="zh"]', back: '#langTop span[data-l="en"]' },
  { id: 'methodology', url: 'methodology.html', primary: 'zh', other: 'en', sel: '.langsw button[data-lang="en"]', back: '.langsw button[data-lang="zh"]' },
  { id: 'en-methodology', url: 'en/methodology.html', primary: 'en', other: 'zh', sel: '.langsw button[data-lang="zh"]', back: '.langsw button[data-lang="en"]' },
  { id: 'app', url: 'app.html', primary: 'zh', other: 'en', sel: '#langSw span[data-lang="en"]', back: '#langSw span[data-lang="zh"]', tabs: ['data', 'play', 'plan', 'set'], requireAttrAll: true },
  { id: 'aim-trainer', url: 'tools/aim-trainer.html', primary: 'zh', other: 'en', sel: '#langSwitch button[data-lang="en"]', back: '#langSwitch button[data-lang="zh"]' },
  { id: 'openloop', url: 'tools/openloop-calibrator.html', primary: 'zh', other: 'en', sel: '#langSw button[data-lang="en"]', back: '#langSw button[data-lang="zh"]' },
  { id: 'sensitivity', url: 'tools/sensitivity-calibrator-strict.html', primary: 'zh', other: 'en', sel: '#langSw button[data-lang="en"]', back: '#langSw button[data-lang="zh"]' },
  { id: 'tracking', url: 'tools/tracking-calibrator.html', primary: 'zh', other: 'en', sel: '#langSw button[data-lang="en"]', back: '#langSw button[data-lang="zh"]' }
];

// 页面内扫描：可见 CJK 文本 + aria-label/title 属性 CJK（语言开关自身与 data-no-i18n 不算）
const LANG_SCAN = '(function(){' +
  'var CJK=/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;' +
  'var EXCL="#langTop,#langSw,#langSwitch,.langsw";' +
  'function excluded(el){try{return !!(el.closest && (el.closest(EXCL)||el.closest("[data-no-i18n]")));}catch(e){return false;}}' +
  'function rendered(el){try{if(!el.getClientRects||el.getClientRects().length===0)return false;var cs=getComputedStyle(el);return cs.visibility!=="hidden"&&cs.display!=="none"&&parseFloat(cs.opacity||"1")>0.01;}catch(e){return false;}}' +
  'function pathOf(el){var p=[];while(el&&el.nodeType===1&&p.length<4){var s=el.tagName.toLowerCase();if(el.id)s+="#"+el.id;p.unshift(s);el=el.parentElement;}return p.join(">");}' +
  'var texts=[];' +
  'try{var w=document.createTreeWalker(document.body||document.documentElement,NodeFilter.SHOW_TEXT),n;' +
    'while((n=w.nextNode())){var t=n.nodeValue;if(!t||!CJK.test(t))continue;var par=n.parentElement;if(!par)continue;' +
      'if(/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|TITLE)$/.test(par.tagName))continue;' +
      'if(excluded(par)||!rendered(par))continue;' +
      'texts.push({text:t.replace(/\s+/g," ").slice(0,60),path:pathOf(par)});}' +
  '}catch(e){texts.push({text:"SCAN-ERR:"+String(e),path:""});}' +
  'var attrs=[],types=["aria-label","title"];' +
  'try{document.querySelectorAll("[aria-label],[title]").forEach(function(el){' +
    'if(excluded(el))return;' +
    'var vis=rendered(el);' +
    'for(var i=0;i<types.length;i++){var v=el.getAttribute(types[i]);' +
      'if(v&&CJK.test(v))attrs.push({attr:types[i],value:v.slice(0,60),path:pathOf(el),visible:vis});}' +
  '});}catch(e){attrs.push({attr:"SCAN-ERR",value:String(e),path:"",visible:false});}' +
  'return JSON.stringify({lang:document.documentElement.lang,title:document.title,texts:texts,attrs:attrs});' +
'})()';

const LANG_INIT = (primary) => '(function(){try{' +
  'for(var i=localStorage.length-1;i>=0;i--){var k=localStorage.key(i);if(k&&k.indexOf("cs2at.")===0)localStorage.removeItem(k);}' +
  'localStorage.setItem("cs2at.theme","sand");' +
  'localStorage.setItem("cs2at.themeUser","1");' +
  'localStorage.setItem("cs2at.lang",' + JSON.stringify(primary) + ');' +
  'localStorage.setItem("cs2at.mtClosed","1");' +
  '}catch(e){}})();';

async function caseLang(ctx) {
  const steps = [];
  const metrics = { entries: [] };
  const b = await launch(ctx);
  try {
    for (const e of LANG_ENTRIES) {
      const entry = { id: e.id };
      try {
        await b.addInitScript(LANG_INIT(e.primary));
        const nav = await b.navigate(e.url + (e.url.indexOf('?') >= 0 ? '&' : '?') + '__lt=' + Date.now(), { waitAfter: 900, timeoutMs: 15000 });
        if (!nav.loadFired) throw new Error('load 事件超时');
        entry.langBefore = await b.ev('document.documentElement.lang');
        // app.html：先把 4 个 tab 都切一遍，让 data/play/plan/set 的动态区域真正渲染
        if (e.tabs) { for (const t of e.tabs) { await b.click('nav a[data-t="' + t + '"]'); await sleep(320); } }

        const click1 = await b.click(e.sel);
        await sleep(1300);   // > 涟漪动画 620ms，覆盖语言应用 + 重渲染
        entry.langMid = await b.ev('document.documentElement.lang');

        // app.html：EN 态再把 4 个 tab 切一遍，确保每个 tab 的动态区域都按 EN 重渲染过
        if (e.tabs) { for (const t of e.tabs) { await b.click('nav a[data-t="' + t + '"]'); await sleep(260); } }
        // 翻回英文态再扫描（EN 残留才是「中文残留」；en/ 页要先切中文再切回）
        if (e.primary === 'en') {
          await b.click(e.back);
          await sleep(1300);
          entry.langFinal = await b.ev('document.documentElement.lang');
        } else {
          entry.langFinal = entry.langMid;
        }
        const scan = JSON.parse(await b.ev(LANG_SCAN));
        entry.visibleCjkText = scan.texts.length;
        entry.visibleCjkAttr = scan.attrs.filter((a) => a.visible).length;
        entry.hiddenCjkAttr = scan.attrs.filter((a) => !a.visible).length;
        entry.title = scan.title;
        entry.textSamples = scan.texts.slice(0, 4).map((t) => '「' + t.text + '」@' + t.path);
        entry.attrSamples = scan.attrs.slice(0, 6).map((a) => a.attr + '="' + a.value + '"@' + a.path + (a.visible ? '' : '(隐藏)'));

        const zhMatch = (v) => /^zh/i.test(String(v || ''));
        const wantMid = e.other === 'zh' ? zhMatch(entry.langMid) : entry.langMid === 'en';
        const langOk = wantMid && entry.langFinal === 'en';
        const textOk = entry.visibleCjkText === 0;
        const attrVisOk = entry.visibleCjkAttr === 0;
        const attrAllOk = (entry.visibleCjkAttr + entry.hiddenCjkAttr) === 0;
        entry.requireAttrAll = !!(STRICT_ATTR || e.requireAttrAll);
        entry.pass = langOk && textOk && attrVisOk && (entry.requireAttrAll ? attrAllOk : true);
        entry.reasons = [];
        if (!langOk) entry.reasons.push('lang 未正确翻转（' + entry.langBefore + '→' + entry.langMid + '→' + entry.langFinal + '，期望 ' + e.other + '→en）');
        if (!textOk) entry.reasons.push('可见 CJK 文本 ' + entry.visibleCjkText + ' 处');
        if (!attrVisOk) entry.reasons.push('可见元素 aria-label/title CJK ' + entry.visibleCjkAttr + ' 处');
        if (entry.requireAttrAll && !attrAllOk) entry.reasons.push('全 DOM aria-label/title CJK ' + (entry.visibleCjkAttr + entry.hiddenCjkAttr) + ' 处（含隐藏 tab）');
        if (!entry.pass) entry.reasons.forEach((r) => steps.push({ name: e.id + '：' + r, ok: false, detail: (entry.textSamples.concat(entry.attrSamples)).join(' | ') }));
        else steps.push({ name: e.id + '：' + ''.padEnd(0) + 'lang 翻转 + 可见 CJK 文本 0' + (STRICT_ATTR ? ' + 属性 0' : ' + 可见属性 0'), ok: true,
          detail: entry.langBefore + '→' + e.other + '→en, text=' + entry.visibleCjkText + ', attrVis=' + entry.visibleCjkAttr + ', attrHidden=' + entry.hiddenCjkAttr });
      } catch (err) {
        entry.pass = false;
        entry.reasons = [String((err && err.message) || err)];
        steps.push({ name: e.id + '：执行失败 — ' + entry.reasons[0], ok: false, detail: '' });
      }
      metrics.entries.push(entry);
    }
    const failed = metrics.entries.filter((x) => !x.pass);
    step(steps, '9 个入口汇总：' + (metrics.entries.length - failed.length) + '/' + metrics.entries.length + ' 通过', failed.length === 0,
      failed.length ? '未通过：' + failed.map((f) => f.id + '（' + f.reasons.join('；') + '）').join(' / ') : 'all pass');
  } finally { b.close(); }
  return { steps: steps, metrics: metrics };
}

// ── 用例 4：日历 ────────────────────────────────────────────────────────────
async function caseCalendar(ctx) {
  const steps = [];
  const metrics = {};
  const b = await launch(ctx);
  try {
    await b.navigate('app.html', { waitAfter: 900 });
    const start31 = daysAgoStr(31);
    await b.ev('localStorage.setItem("cs2at.start", ' + JSON.stringify(start31) + ');' +
      'localStorage.removeItem("cs2at.log");localStorage.removeItem("cs2at.runs");' +
      'localStorage.setItem("cs2at.lang","zh");');
    await b.navigate('app.html?__cal=1#plan', { waitAfter: 1600 });
    const p1 = await b.evJSON('({' +
      'start:localStorage.getItem("cs2at.start"),' +
      'calTitle:document.getElementById("calTitle").textContent,' +
      'disabled:document.getElementById("markDone").disabled,' +
      'todayCells:document.querySelectorAll(".cell.today").length,' +
      'todayText:(document.querySelector(".cell.today")||{}).textContent,' +
      'meta:document.getElementById("planMeta").textContent})');
    metrics.seededStart = start31;
    metrics.plan31 = p1;
    step(steps, '播种 cs2at.start=' + start31 + '（31 天前）：日历显示当前月（不是已结束那轮的窗口）',
      p1.calTitle === currentMonthLabel(), 'calTitle="' + p1.calTitle + '" 期望="' + currentMonthLabel() + '"');
    step(steps, '本轮已结束（d=31 ≥ 28）→「标记今天完成」禁用',
      p1.disabled === true, 'markDone.disabled=' + p1.disabled);
    step(steps, '今天格子高亮存在且是今天', p1.todayCells === 1 && p1.todayText === String(new Date().getDate()),
      'cells=' + p1.todayCells + ' text=' + p1.todayText);

    // 清空 → 重新开始一轮
    await b.ev('localStorage.removeItem("cs2at.start");localStorage.removeItem("cs2at.log");');
    await b.navigate('app.html?__cal=2#plan', { waitAfter: 1600 });
    const p2 = await b.evJSON('({' +
      'start:localStorage.getItem("cs2at.start"),' +
      'disabled:document.getElementById("markDone").disabled,' +
      'meta:document.getElementById("planMeta").textContent})');
    metrics.cleared = p2;
    step(steps, '清空后重新打开计划页 → 自动开新一轮（cs2at.start=' + todayStr() + '）',
      p2.start === todayStr(), 'start=' + p2.start);
    step(steps, '清空后「标记今天完成」可点（disabled=false）', p2.disabled === false, 'markDone.disabled=' + p2.disabled);

    // 真点一下，确认可点不是「看起来能点」
    await b.click('#markDone');
    await sleep(400);
    const p3 = await b.evJSON('({disabled:document.getElementById("markDone").disabled,log:localStorage.getItem("cs2at.log")})');
    const marked = !!p3.log && p3.log.indexOf(todayStr()) >= 0;
    metrics.afterMark = p3;
    step(steps, '点击「标记今天完成」→ 写入 cs2at.log', marked, 'log=' + p3.log);
  } finally { b.close(); }
  return { steps: steps, metrics: metrics };
}

// ── 用例 5：设置持久化（DPI） ───────────────────────────────────────────────
async function caseDpi(ctx) {
  const steps = [];
  const metrics = {};
  const b = await launch(ctx);
  try {
    await b.navigate('app.html', { waitAfter: 900 });
    await b.ev('localStorage.removeItem("cs2at.cfg");localStorage.setItem("cs2at.lang","zh");');
    await b.navigate('app.html?__dpi=1#set', { waitAfter: 1500 });

    const before = await b.ev('document.getElementById("iDpi").value');
    metrics.before = before;
    step(steps, '默认 DPI 读数为 800', before === '800', 'iDpi=' + before);

    const setRes = await b.evJSON('((function(){' +
      'var e=document.getElementById("iDpi");' +
      'e.value="1200";' +
      'e.dispatchEvent(new Event("input",{bubbles:true}));' +
      'return {value:e.value,cfg:localStorage.getItem("cs2at.cfg")};' +
      '})())');
    metrics.afterSet = setRes;
    let cfg = null;
    try { cfg = JSON.parse(setRes.cfg || 'null'); } catch (e) {}
    step(steps, '改 DPI 为 1200 → 立即写入 cs2at.cfg', !!(cfg && cfg.dpi === 1200), 'cfg=' + setRes.cfg);

    await b.navigate('app.html?__dpi=2#set', { waitAfter: 1600 });
    const after = await b.evJSON('({value:document.getElementById("iDpi").value,cfg:localStorage.getItem("cs2at.cfg")})');
    metrics.afterReload = after;
    step(steps, '刷新页面 → DPI 值保留为 1200', after.value === '1200', 'iDpi=' + after.value + ' cfg=' + after.cfg);
  } finally { b.close(); }
  return { steps: steps, metrics: metrics };
}

// ── 运行器 ──────────────────────────────────────────────────────────────────
const CASES = [
  { id: 'lock', title: '训练器一局：开始 → 锁定(mock) → 倒计时 → 结束 → 再来一组 → 再锁定', run: caseLock },
  { id: 'fullscreen', title: '全屏：mock requestFullscreen / exitFullscreen，F 键来回切换', run: caseFullscreen },
  { id: 'lang', title: '语言：9 个入口点击 → html lang 翻转 + 可见 CJK 残留 0 + aria-label/title 残留 0', run: caseLang },
  { id: 'calendar', title: '日历：cs2at.start 播种 31 天前 → 当前月 / markDone 禁用；清空后可点', run: caseCalendar },
  { id: 'dpi', title: '设置持久化：改 DPI → 刷新 → 值保留', run: caseDpi }
];

(async () => {
  if (HAS('list')) {
    console.log('用例清单：');
    for (const c of CASES) console.log('  ' + c.id.padEnd(12) + c.title);
    process.exit(0);
  }
  const selected = ONLY.length ? CASES.filter((c) => ONLY.indexOf(c.id) >= 0) : CASES;
  const unknown = ONLY.filter((id) => !CASES.some((c) => c.id === id));
  if (unknown.length) { console.error('未知用例：' + unknown.join(', ') + '（可用：' + CASES.map((c) => c.id).join(', ') + '）'); process.exit(2); }

  console.log('交互状态机回归测试');
  console.log('  站点：' + BASE + '   Node ' + process.versions.node + '   ' + (STRICT_ATTR ? '属性检查=全 DOM（strict）' : '属性检查=可见元素（加 --strict-attr 查隐藏）'));
  console.log('  用例：' + selected.map((c) => c.id).join(', '));
  console.log('');

  const ctx = { base: BASE, launch: () => launchBrowser({ width: 1440, height: 900, base: BASE }) };
  const results = [];
  const startedAll = Date.now();
  for (const c of selected) {
    const t0 = Date.now();
    console.log('── ' + c.id + ' ' + c.title);
    let out = null, err = null;
    try { out = await c.run(ctx); } catch (e) { err = e; }
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1) + 's';
    if (!out) {
      console.log('   [FAIL] 用例执行异常：' + (err && err.message) + '  (' + elapsed + ')');
      results.push({ id: c.id, title: c.title, pass: false, steps: [], metrics: {}, error: String(err && err.stack || err) });
      continue;
    }
    const pass = out.steps.length > 0 && out.steps.every((s) => s.ok);
    for (const s of out.steps) console.log('   ' + (s.ok ? '✓' : '✗') + ' ' + s.name + (s.detail ? '   [' + s.detail + ']' : ''));
    console.log('   → ' + (pass ? 'PASS' : 'FAIL') + '  (' + elapsed + ')');
    console.log('');
    results.push({ id: c.id, title: c.title, pass: pass, steps: out.steps, metrics: out.metrics });
  }

  const passed = results.filter((r) => r.pass).length;
  const total = ((Date.now() - startedAll) / 1000).toFixed(1);
  console.log('══════════════════════════════════════');
  for (const r of results) console.log('  ' + (r.pass ? 'PASS' : 'FAIL') + '  ' + r.id.padEnd(12) + r.title);
  console.log('──────────────────────────────────────');
  console.log('  ' + passed + ' / ' + results.length + ' PASS   用时 ' + total + 's');
  if (passed !== results.length) console.log('  未通过：' + results.filter((r) => !r.pass).map((r) => r.id).join(', '));
  process.exit(passed === results.length ? 0 : 1);
})().catch((e) => { console.error('FAILED:', (e && e.stack) || e); process.exit(1); });
