#!/usr/bin/env node
'use strict';
/**
 * browser-test.cjs —— Vernier 回归测试的共享底座（无第三方依赖）。
 *
 * 提供：
 *   findBrowser()            找一个可用的 Chromium 内核浏览器（Edge / Chrome）
 *   launchBrowser(opts)      启动 headless 浏览器 + 一个空白页，返回 CDP 封装
 *   decodePNG(buf)           最小 PNG 解码器（8bit / 非交错 / colorType 2|6）
 *   diffPixels(a, b)         逐像素比较，返回 diffPixels / permille / bbox
 *   waitFor(...)             轮询等待页面条件成立
 *   cleanupBrowser(browser)  taskkill 进程树 + 删临时 profile（Windows 安全清理）
 *
 * 要求：Node.js >= 22（使用全局 WebSocket；无需 npm install）。
 * 环境变量：EDGE=<浏览器 exe 路径> 可覆盖自动探测。
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');

const BROWSER_CANDIDATES = [
  process.env.EDGE,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/microsoft-edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
].filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 找一个存在的浏览器可执行文件 */
function findBrowser() {
  for (const p of BROWSER_CANDIDATES) {
    try { if (p && fs.existsSync(p)) return p; } catch (e) {}
  }
  throw new Error(
    '找不到 Edge/Chrome。请安装 Microsoft Edge，或设置环境变量 EDGE=<浏览器 exe 完整路径>。\n' +
    '已尝试：\n  ' + BROWSER_CANDIDATES.join('\n  ')
  );
}

function assertNodeVersion() {
  const major = parseInt(process.versions.node.split('.')[0], 10);
  if (major < 22) {
    throw new Error('需要 Node.js >= 22（本脚本用内置全局 WebSocket 驱动 CDP，无 npm 依赖）。当前：v' + process.versions.node);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// CDP 封装
// ────────────────────────────────────────────────────────────────────────────

/** 启动 headless 浏览器，返回 { send, ev, events, navigate, click, pressKey, screenshot, close } */
async function launchBrowser(opts) {
  assertNodeVersion();
  opts = opts || {};
  const exe = opts.exe || findBrowser();
  const port = opts.port || (9300 + Math.floor(Math.random() * 500));
  const profile = opts.profile || path.join(os.tmpdir(), 'vernier-regression-' + process.pid + '-' + Date.now() + '-' + Math.floor(Math.random() * 1e6));
  const width = opts.width || 1440;
  const height = opts.height || 900;
  const base = opts.base || 'http://127.0.0.1:8808/';

  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-extensions',
    '--disable-background-networking',
    '--force-device-scale-factor=1',
    '--mute-audio',
    '--lang=zh-CN',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profile,
    'about:blank'
  ];
  const child = spawn(exe, args, { stdio: 'ignore' });

  // 等 CDP 端口就绪
  let list = null;
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/json/list');
      list = await res.json();
      if (list && list.length) break;
    } catch (e) {}
    if (child.exitCode !== null) throw new Error('浏览器启动失败（exit ' + child.exitCode + '）：' + exe);
    await sleep(120);
  }
  const target = (list || []).find((t) => t.type === 'page');
  if (!target) { killTree(child.pid); throw new Error('CDP 没有 page target（端口 ' + port + '）'); }

  const conn = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { conn.onopen = resolve; conn.onerror = () => reject(new Error('CDP WebSocket 连接失败')); });

  let msgId = 0;
  const pending = new Map();
  const events = [];
  conn.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.reject(new Error(m.method + ' 失败：' + JSON.stringify(m.error)));
      else p.resolve(m.result);
    } else if (m.method) {
      events.push(m);
    }
  };

  const send = (method, params) => new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    try { conn.send(JSON.stringify({ id, method, params: params || {} })); }
    catch (e) { pending.delete(id); reject(e); }
  });

  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails.exception && (r.exceptionDetails.exception.description || r.exceptionDetails.exception.value);
      throw new Error('页面内执行出错：' + (d || r.exceptionDetails.text));
    }
    return r.result ? r.result.value : undefined;
  };

  const evJSON = async (expression) => {
    const v = await ev('JSON.stringify((function(){' + 'return (' + expression + ');' + '})())');
    return v === undefined ? undefined : JSON.parse(v);
  };

  /** 等待 load 事件（最多 timeoutMs） */
  const waitLoad = async (timeoutMs) => {
    const start = Date.now();
    while (Date.now() - start < (timeoutMs || 15000)) {
      if (events.some((m) => m.method === 'Page.loadEventFired')) return true;
      await sleep(50);
    }
    return false;
  };

  let initScriptId = null;
  const browser = {
    exe, port, profile, child, send, ev, evJSON, events, base,
    width, height,

    /** 导航并等 load；返回是否等到 load 事件 */
    async navigate(url, o) {
      o = o || {};
      events.length = 0;
      const full = /^[a-z]+:\/\//i.test(url) ? url : (base.replace(/\/?$/, '/') + url.replace(/^\//, ''));
      await send('Page.navigate', { url: full });
      const ok = await waitLoad(o.timeoutMs || 15000);
      if (o.waitAfter !== false) await sleep(o.waitAfter || 350);
      return { url: full, loadFired: ok };
    },

    /** 在当前文档上重新加载并等 load；返回是否等到 load 事件 */
    async reload(o) {
      o = o || {};
      events.length = 0;
      await send('Page.reload', { ignoreCache: !!o.ignoreCache });
      const ok = await waitLoad(o.timeoutMs || 15000);
      if (o.waitAfter !== false) await sleep(o.waitAfter || 350);
      return { loadFired: ok };
    },

    /** 注册「每次新文档创建时先执行」的脚本（用于预置 localStorage / 固定时钟等）。
     *  重复调用会先移除上一份，避免多份 init script 叠加执行。 */
    async addInitScript(source) {
      if (initScriptId) {
        try { await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: initScriptId }); } catch (e) {}
        initScriptId = null;
      }
      const r = await send('Page.addScriptToEvaluateOnNewDocument', { source });
      initScriptId = r && r.identifier ? r.identifier : null;
    },

    /** 轮询页面表达式，直到返回真值或超时；返回最后的值 */
    async waitFor(expression, timeoutMs, intervalMs) {
      const start = Date.now();
      let last;
      while (Date.now() - start < (timeoutMs || 5000)) {
        try { last = await ev(expression); } catch (e) { last = undefined; }
        if (last) return last;
        await sleep(intervalMs || 100);
      }
      return last;
    },

    /** 用真实鼠标事件点击元素中心（先 scrollIntoView 再取坐标）；返回点击坐标与是否存在 */
    async click(selector) {
      const data = await evJSON(
        '(function(){var el=document.querySelector(' + JSON.stringify(selector) + ');' +
        'if(!el) return null;' +
        'try{el.scrollIntoView({block:"center",inline:"center"});}catch(e){}' +
        'var r=el.getBoundingClientRect();' +
        'return {x:r.left+r.width/2,y:r.top+r.height/2,w:r.width,h:r.height,visible:r.width>0&&r.height>0};})()'
      );
      if (!data || !data.visible) return { ok: false, selector, data };
      const box = { x: Math.round(data.x), y: Math.round(data.y) };
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, button: 'none' });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
      await sleep(30);
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
      return { ok: true, selector, x: box.x, y: box.y, rect: data };
    },

    /** 模拟按下并松开一个键（F 等） */
    async pressKey(key, code, vk) {
      const keyCode = vk || key.toUpperCase().charCodeAt(0);
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: code || ('Key' + key.toUpperCase()), windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
      await sleep(25);
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: code || ('Key' + key.toUpperCase()), windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
    },

    /** 截当前页 PNG，返回 Buffer */
    async screenshot() {
      const r = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      return Buffer.from(r.data, 'base64');
    },

    /** 关闭：先关 CDP，再 taskkill 进程树，再删临时 profile */
    close() {
      try { conn.close(); } catch (e) {}
      killTree(child.pid);
      removeDir(profile);
    }
  };

  // 常用域
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });

  return browser;
}

/** Windows 上杀整棵进程树（只杀本次 spawn 的 headless，不动用户开着的浏览器） */
function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' });
    } else {
      try { process.kill(-pid, 'SIGKILL'); } catch (e) { try { process.kill(pid, 'SIGKILL'); } catch (e2) {} }
    }
  } catch (e) {}
}

/** 删临时 profile（Edge 退出后可能短暂占用文件，重试几轮） */
function removeDir(dir) {
  if (!dir) return;
  for (let i = 0; i < 6; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 }); return; } catch (e) { /* 下一轮重试 */ }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// PNG 解码 / 逐像素 diff（零依赖）
// ────────────────────────────────────────────────────────────────────────────

/** 解码 PNG（仅 8bit、非交错、colorType 2/6；Chromium 截图满足）→ {w,h,rgba} */
function decodePNG(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG');
  let off = 8, w = 0, h = 0, depth = 0, ctype = 0, interlace = 0;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      depth = data[8]; ctype = data[9]; interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (depth !== 8) throw new Error('不支持的 PNG 位深：' + depth);
  const ch = ctype === 6 ? 4 : ctype === 2 ? 3 : 0;
  if (!ch) throw new Error('不支持的 PNG 颜色类型：' + ctype);
  if (interlace) throw new Error('不支持交错 PNG');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  const rgba = Buffer.alloc(w * h * 4);
  const prev = Buffer.alloc(stride);
  const cur = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0;
      const b = prev[x];
      const c = x >= ch ? prev[x - ch] : 0;
      let v = line[x];
      if (ft === 1) v = (v + a) & 255;
      else if (ft === 2) v = (v + b) & 255;
      else if (ft === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (ft === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      cur[x] = v;
    }
    for (let x = 0; x < w; x++) {
      const si = x * ch, di = (y * w + x) * 4;
      rgba[di] = cur[si]; rgba[di + 1] = cur[si + 1]; rgba[di + 2] = cur[si + 2];
      rgba[di + 3] = ch === 4 ? cur[si + 3] : 255;
    }
    prev.set(cur);
  }
  return { w, h, rgba };
}

/** 逐像素比较：返回 {diffPixels, totalPixels, permille, bbox, maxChannelDelta} */
function diffPixels(a, b) {
  if (a.w !== b.w || a.h !== b.h) {
    return { diffPixels: -1, totalPixels: a.w * a.h, permille: 1000, sizeMismatch: true, bbox: null, maxChannelDelta: 255 };
  }
  const total = a.w * a.h;
  let diff = 0, maxDelta = 0;
  let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const dr = Math.abs(a.rgba[o] - b.rgba[o]);
    const dg = Math.abs(a.rgba[o + 1] - b.rgba[o + 1]);
    const db = Math.abs(a.rgba[o + 2] - b.rgba[o + 2]);
    const da = Math.abs(a.rgba[o + 3] - b.rgba[o + 3]);
    const d = Math.max(dr, dg, db, da);
    if (d !== 0) {
      diff++;
      if (d > maxDelta) maxDelta = d;
      const x = i % a.w, y = (i / a.w) | 0;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
  }
  return {
    diffPixels: diff,
    totalPixels: total,
    permille: Math.round(diff / total * 10000) / 10,
    bbox: diff ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } : null,
    maxChannelDelta: maxDelta
  };
}

// ────────────────────────────────────────────────────────────────────────────
// PNG 编码 / 图像合成（零依赖；用于 --compare 的并排对照图）
// ────────────────────────────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

/** {w,h,rgba} → PNG Buffer（8bit RGBA，非交错） */
function encodePNG(img) {
  const w = img.w, h = img.h, rgba = img.rgba;
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;                       // filter: None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function fillRect(img, x0, y0, w, h, color) {
  const [r, g, b, a] = color;
  const x1 = Math.min(img.w, x0 + w), y1 = Math.min(img.h, y0 + h);
  for (let y = Math.max(0, y0); y < y1; y++) {
    for (let x = Math.max(0, x0); x < x1; x++) {
      const o = (y * img.w + x) * 4;
      img.rgba[o] = r; img.rgba[o + 1] = g; img.rgba[o + 2] = b; img.rgba[o + 3] = a;
    }
  }
}

/** 最近邻缩放（截图对比够用，速度快） */
function scaleNearest(img, dw, dh) {
  const out = { w: dw, h: dh, rgba: Buffer.alloc(dw * dh * 4) };
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(img.h - 1, (y * img.h / dh) | 0);
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(img.w - 1, (x * img.w / dw) | 0);
      const so = (sy * img.w + sx) * 4, do_ = (y * dw + x) * 4;
      out.rgba[do_] = img.rgba[so]; out.rgba[do_ + 1] = img.rgba[so + 1];
      out.rgba[do_ + 2] = img.rgba[so + 2]; out.rgba[do_ + 3] = img.rgba[so + 3];
    }
  }
  return out;
}

/** 左右并排（同尺寸或不同尺寸均可），中间画 gap 像素分隔条 */
function sideBySide(a, b, gap, gapColor) {
  gap = gap === undefined ? 6 : gap;
  gapColor = gapColor || [220, 40, 40, 255];
  const h = Math.max(a.h, b.h);
  const w = a.w + gap + b.w;
  const out = { w: w, h: h, rgba: Buffer.alloc(w * h * 4) };
  fillRect(out, 0, 0, w, h, [255, 255, 255, 255]);
  for (let y = 0; y < a.h; y++) a.rgba.copy(out.rgba, (y * w) * 4, y * a.w * 4, (y + 1) * a.w * 4);
  const bx = a.w + gap;
  for (let y = 0; y < b.h; y++) b.rgba.copy(out.rgba, (y * w + bx) * 4, y * b.w * 4, (y + 1) * b.w * 4);
  fillRect(out, a.w, 0, gap, h, gapColor);
  return out;
}

/** 拼一张总览图：cells = [{img, borderColor}]，cols 列，cell 内留 pad，背景深灰 */
function composeGrid(cells, cols, pad, bgColor) {
  pad = pad === undefined ? 8 : pad;
  bgColor = bgColor || [24, 24, 24, 255];
  if (!cells.length) return { w: 1, h: 1, rgba: Buffer.alloc(4) };
  const cellW = Math.max.apply(null, cells.map((c) => c.img.w));
  const cellH = Math.max.apply(null, cells.map((c) => c.img.h));
  const rows = Math.ceil(cells.length / cols);
  const W = cols * (cellW + pad * 2) + pad;
  const H = rows * (cellH + pad * 2) + pad;
  const out = { w: W, h: H, rgba: Buffer.alloc(W * H * 4) };
  fillRect(out, 0, 0, W, H, bgColor);
  cells.forEach((cell, i) => {
    const col = i % cols, row = (i / cols) | 0;
    const x0 = pad + col * (cellW + pad * 2) + pad;
    const y0 = pad + row * (cellH + pad * 2) + pad;
    if (cell.borderColor) {
      fillRect(out, x0 - 3, y0 - 3, cell.img.w + 6, 3, cell.borderColor);
      fillRect(out, x0 - 3, y0 + cell.img.h, cell.img.w + 6, 3, cell.borderColor);
      fillRect(out, x0 - 3, y0 - 3, 3, cell.img.h + 6, cell.borderColor);
      fillRect(out, x0 + cell.img.w, y0 - 3, 3, cell.img.h + 6, cell.borderColor);
    }
    for (let y = 0; y < cell.img.h; y++) {
      cell.img.rgba.copy(out.rgba, ((y0 + y) * W + x0) * 4, y * cell.img.w * 4, (y + 1) * cell.img.w * 4);
    }
  });
  return out;
}

module.exports = {
  findBrowser,
  encodePNG,
  scaleNearest,
  sideBySide,
  composeGrid,
  fillRect,
  launchBrowser,
  sleep,
  decodePNG,
  diffPixels,
  killTree,
  removeDir
};
