#!/usr/bin/env node
// 漫画下载器：node manga-dl.js <章节或目录URL> [选项]
// 新站点接入：在 adapters 里加一个 { name, match, isChapter, getChapter, getBook }
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchRes(url, referer, timeout = 30000, signal) {
  const signals = [AbortSignal.timeout(timeout)];
  if (signal) signals.push(signal);
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, ...(referer ? { Referer: referer } : {}) },
    signal: AbortSignal.any(signals),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}
const fetchText = async (url, referer) => (await fetchRes(url, referer)).text();

function sanitize(name) {
  let s = (name || '').replace(/[\/\\:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80);
  s = s.replace(/^\.+/, '').replace(/\.+$/, ''); // 开头点会路径穿越/隐藏目录，结尾点 Windows 建目录会失败
  return s.trim() || 'untitled';
}

// ---------------- cuimh.com 适配器 ----------------
const cuimh = {
  name: 'cuimh.com',
  match: u => /(^|\.)cuimh\.com$/.test(u.hostname),
  isChapter: u => /\/\d+-\d+\.html?$/.test(u.pathname),
  normalize: u => { u.hostname = 'www.cuimh.com'; return u; },

  // 站点把图片列表 AES 加密在页面 params 变量里；key 来自其前端代码，IV 是密文前 16 字节
  decryptParams(b64) {
    const raw = Buffer.from(b64, 'base64');
    const d = crypto.createDecipheriv('aes-128-cbc', Buffer.from('9S8$vJnU2ANeSRoF', 'utf8'), raw.subarray(0, 16));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(16)), d.final()]).toString('utf8'));
  },

  async getChapter(url) {
    const html = await fetchText(url.href, 'https://www.cuimh.com/');
    const m = html.match(/params\s*=\s*'([^']+)'/);
    if (!m) throw new Error('页面里没有 params，可能不是阅读页或站点改版');
    const p = this.decryptParams(m[1]);
    const images = (p.images || []).map(i => i.startsWith('http') ? i : 'https://img1.baipiaoguai.org' + i);
    const title = (html.match(/property="og:title" content="([^"]*)"/) || [])[1] || `chapter-${p.chapter_id}`;
    const book = (html.match(/<title>(.+?)漫画-/) || [])[1] || `comic-${p.comic_id}`;
    const cover = (html.match(/property="og:image" content="([^"]*)"/) || [])[1] || '';
    return { book, title, images, cover, referer: url.href, down: !!p.comic_down };
  },

  async getBook(url) {
    const html = await fetchText(url.href, 'https://www.cuimh.com/');
    const book = (html.match(/<title>(.+?)漫画/) || [])[1] || 'unknown';
    const seen = new Map();
    const re = /<a\s[^>]*href="(\/\d+-\d+\.html)"[^>]*>(.*?)<\/a>/gs;
    let m;
    while ((m = re.exec(html))) {
      const href = m[1];
      const t = m[0].match(/title="([^"]*)"/);
      const text = m[2].replace(/<[^>]*>/g, '').trim();
      const real = !!t || /^第.+话/.test(text);
      const prev = seen.get(href);
      if (!prev || (!prev.real && real)) seen.set(href, { title: t ? t[1] : text, real });
    }
    const chapters = [];
    for (const [href, e] of seen) {
      let title = e.title;
      if (!e.real) { // 「在线阅读」这类入口没有章节名，抓一次章节页补齐
        try {
          const page = await fetchText(new URL(href, url.origin).href, url.href);
          title = (page.match(/property="og:title" content="([^"]*)"/) || [])[1] || title;
        } catch {}
      }
      chapters.push({ title: title.trim(), url: new URL(href, url.origin).href });
    }
    chapters.reverse(); // 目录页是新→旧，翻转为旧→新
    const numOf = t => {
      const m = t.title.match(/第?([0-9一二两三四五六七八九十百零]+)话/);
      if (!m) return NaN;
      if (/^\d+$/.test(m[1])) return +m[1];
      const d = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
      let n = 0, cur = 0;
      for (const ch of m[1]) {
        if (ch in d) cur = d[ch];
        else if (ch === '十') { n += (cur || 1) * 10; cur = 0; }
        else if (ch === '百') { n += (cur || 1) * 100; cur = 0; }
        else return NaN;
      }
      return n + cur;
    };
    // 无话数的条目（请假通知、番外等）跟随前一个有话数的位置
    let last = 0, frac = 0;
    const keyed = chapters.map(c => {
      const n = numOf(c);
      if (Number.isFinite(n)) { last = n; frac = 0; return { c, k: n }; }
      frac += 0.01;
      return { c, k: last + frac };
    });
    keyed.sort((a, b) => a.k - b.k);
    const cover = (html.match(/property="og:image" content="([^"]*)"/) || [])[1] || '';
    return { book, cover, chapters: keyed.map(x => x.c) };
  },
};

// ---------------- 无头 Chrome 渲染兜底 ----------------
// JS 渲染的页面（静态 HTML 里没有图）借本机已装的 Chromium 系浏览器跑一遍脚本，拿渲染后的 DOM。
// 走 CDP（WebSocket），仍然零 npm 依赖；Node 需 22+（全局 WebSocket）。
const CHROME_PATHS = {
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  ],
  win32: ['PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA'].flatMap(r => r ? [
    r + '\\Google\\Chrome\\Application\\chrome.exe',
    r + '\\Microsoft\\Edge\\Application\\msedge.exe',
  ] : []),
  linux: [
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/microsoft-edge', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium',
    '/usr/bin/brave-browser',
  ],
};
const CHROME_NAMES = process.platform === 'win32'
  ? ['chrome.exe', 'msedge.exe']
  : ['google-chrome', 'google-chrome-stable', 'microsoft-edge', 'chromium', 'chromium-browser', 'brave-browser'];
// 平台常见安装路径优先，查不到再扫 PATH（flatpak/snap/自装位置）
const findChrome = () =>
  (CHROME_PATHS[process.platform] || CHROME_PATHS.linux).find(p => p && fs.existsSync(p)) ||
  CHROME_NAMES.flatMap(n => (process.env.PATH || '').split(path.delimiter).map(d => d && path.join(d, n)))
    .find(p => p && fs.existsSync(p)) || '';

function cdpConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let seq = 0;
    const connTimer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('CDP 连接超时')); }, 8000);
    const finish = fn => (v) => { clearTimeout(connTimer); fn(v); };
    ws.onopen = finish(() => resolve({
      send(method, params = {}, sessionId, timeoutMs = 10000) {
        return new Promise((res, rej) => {
          const id = ++seq;
          const timer = setTimeout(() => { pending.delete(id); rej(new Error(`CDP ${method} 超时`)); }, timeoutMs);
          pending.set(id, { res: v => { clearTimeout(timer); res(v); }, rej: e => { clearTimeout(timer); rej(e); } });
          ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
        });
      },
      close: () => { try { ws.close(); } catch {} },
    }));
    ws.onerror = finish(() => reject(new Error('CDP 连接失败')));
    ws.onclose = finish(() => reject(new Error('CDP 连接被关闭')));
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id);
        pending.delete(m.id);
        m.error ? rej(new Error(m.error.message || 'CDP 调用失败')) : res(m.result);
      }
    };
  });
}

// 一次启动 Chrome 渲染多个页面（分页相册共用实例，省冷启动）。返回数组，渲染失败的页为 null。
async function renderPagesChrome(urls, budgetMs = 60000) {
  const chrome = findChrome();
  if (!chrome) throw new Error('本机未安装 Chrome/Edge 等浏览器，无法渲染 JS 页面');
  if (typeof WebSocket === 'undefined') throw new Error('Node 版本过低（需 22+），无法驱动 Chrome 渲染');
  const tmpd = fs.mkdtempSync(path.join(os.tmpdir(), 'manga-render-'));
  const child = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--mute-audio',
    `--user-data-dir=${tmpd}`, '--remote-debugging-port=0', 'about:blank',
  ], { stdio: 'ignore' });
  let cdp;
  try {
    let port = 0, wsPath = '';
    for (let t = 0; t < 10000 && !port; t += 200) {
      if (child.exitCode !== null) throw new Error('Chrome 启动失败（退出码 ' + child.exitCode + '）');
      try {
        const lines = fs.readFileSync(path.join(tmpd, 'DevToolsActivePort'), 'utf8').split('\n');
        port = +lines[0]; wsPath = (lines[1] || '').trim();
      } catch {}
      await sleep(200);
    }
    if (!port || !wsPath) throw new Error('Chrome 调试端口未就绪');
    cdp = await cdpConnect(`ws://127.0.0.1:${port}${wsPath}`);
    const out = [];
    for (const u of urls) {
      let html = null;
      try {
        // 浏览器级连接 + createTarget/attachToTarget，避免选到无关的空白标签
        const { targetId } = await cdp.send('Target.createTarget', { url: u });
        const expr = '(() => { const imgs = document.images.length;' +
          ' return JSON.stringify({ n: imgs, html: imgs ? document.documentElement.outerHTML : "" }); })()';
        const deadline = Date.now() + budgetMs;
        while (Date.now() < deadline) {
          await sleep(1500);
          try {
            // 每轮重新 attach：页面反爬重定向会跨进程导航，甩掉旧的 session
            const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
            const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId, 8000);
            const v = JSON.parse(r.result.value);
            if (v.n > 0) { html = v.html; break; }
          } catch {}
        }
        try { await cdp.send('Target.closeTarget', { targetId }); } catch {}
      } catch {}
      out.push(html);
    }
    return out;
  } finally {
    try { cdp && cdp.close(); } catch {}
    try { child.kill('SIGKILL'); } catch {}
    fs.rmSync(tmpd, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}

async function renderWithChrome(url, budgetMs = 60000) {
  const [html] = await renderPagesChrome([url], budgetMs);
  if (!html) throw new Error('页面渲染后仍未出现图片');
  return html;
}

// 识别同路径+页码的分页链接（/xxx.html/2、/xxx?page=2），按页码升序返回 [{n, href}]
function findPages(html, baseUrl) {
  let base; try { base = new URL(baseUrl); } catch { return []; }
  const bp = base.pathname.replace(/\/+$/, '');
  const map = new Map();
  for (const m of html.matchAll(/<a\b[^>]*>/gi)) {
    const href = parseAttrs(m[0]).href;
    if (!href) continue;
    let u; try { u = new URL(href, base); } catch { continue; }
    if (u.origin !== base.origin) continue;
    const p = u.pathname.replace(/\/+$/, '');
    let n = null;
    if (p.startsWith(bp + '/') && /^\d+$/.test(p.slice(bp.length + 1))) n = +p.slice(bp.length + 1);
    else if (p === bp) { const q = u.searchParams.get('page') || u.searchParams.get('p'); if (q && /^\d+$/.test(q)) n = +q; }
    if (n >= 2 && n <= 100 && !map.has(n)) map.set(n, u.href);
  }
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([n, href]) => ({ n, href }));
}

// ---------------- 缩略图过滤（设置面板可控） ----------------
// 从图片链接读尺寸线索：w1300 / h1500 前缀、_850x1158 或 resize=850,1158 成对标记
function urlSizeHints(u) {
  let s; try { s = decodeURIComponent(u); } catch { s = u; }
  const dims = [];
  for (const m of s.matchAll(/(?:^|[^a-z0-9])(\d{2,4})[x×](\d{2,4})(?![a-z0-9])/gi)) dims.push(Math.min(+m[1], +m[2]));
  for (const m of s.matchAll(/(?:^|[^0-9])(\d{2,4})\s*,\s*(\d{2,4})(?![0-9])/g)) dims.push(Math.min(+m[1], +m[2]));
  for (const m of s.matchAll(/[?&/=_-][wh](\d{3,4})(?![a-z0-9])/gi)) dims.push(+m[1]);
  return dims;
}

// dropThumbs（默认开）：剔除链接里带 resize=宽,高 缩放参数的图；
// minSide：剔除链接尺寸线索小于该像素的图，0 = 不按尺寸过滤；链接没有尺寸线索的一律保留。
function applyThumbFilter(images, opts) {
  const o = { dropThumbs: true, minSide: 0, ...(opts || {}) };
  const min = Math.max(0, +o.minSide || 0);
  if (!o.dropThumbs && !min) return images;
  return images.filter(u => {
    let s; try { s = decodeURIComponent(u); } catch { s = u; }
    if (o.dropThumbs && /[?&]resize=\d+/.test(s)) return false;
    if (min) { const d = urlSizeHints(s); if (d.length && Math.min(...d) < min) return false; }
    return true;
  });
}

// ---------------- 通用静态图廊兜底适配器 ----------------
// 不做站点专属解密，直接从 HTML 收集图片直链；放在 adapters 末尾，任何未专属支持的网站都走它。
function parseAttrs(tag) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m;
  while ((m = re.exec(tag))) {
    const k = m[1].toLowerCase();
    if (!(k in attrs)) attrs[k] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

function metaContent(html, prop) {
  const re = /<meta\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const a = parseAttrs(m[0]);
    if ((a.property || a.name || '').toLowerCase() === prop.toLowerCase()) return a.content || '';
  }
  return '';
}

const IMG_EXT = /\.(jpe?g|png|webp|gif|bmp|avif)(?:[?#]|$)/i;
const NON_IMG_EXT = /\.(html?|js|css|json|php|asp|aspx|svg)(?:[?#]|$)/i;
// 非内容图：图标/头像/logo/表情/二维码/广告/缩略图/占位图
const NON_CONTENT_URL = /(icon|logo|avatar|sprite|emoji|emotion|button|banner|qrcode|qr[-_.]|placeholder|lazyload|loading|blank|grey|gray|spacer|advert|\/thumb\/|_thumb|\/small\/|\/icons?\/|\/face\/)/i;
const NON_CONTENT_HINT = /(头像|avatar|icon|logo|二维码|qr\s*code|emoji|表情|广告|advert|banner)/i;
const THUMB_SIZE = /_\d{2,}x\d{2,}/; // _181x181 这类缩略尺寸标记

const firstCandidate = v => (v || '').trim().split(',')[0].trim().split(/\s+/)[0]; // srcset 取第一个候选
function absolutize(raw, base) {
  if (!raw || /^data:/i.test(raw)) return '';
  const fixed = raw.trim().replace(/&(?:amp|#0*38|#x0*26);/gi, '&'); // HTML 源码里的 &amp; 要还原
  try { const u = new URL(fixed, base); return /^https?:$/.test(u.protocol) ? u.href : ''; } catch { return ''; }
}

// 从 <img>/<a> 收集内容图：<img> 信任为图（允许无后缀），<a> 需图片后缀；过滤图标/头像/缩略
function collectImages(html, base) {
  const out = [], seen = new Set();
  const add = (abs, isImg) => {
    if (!abs || seen.has(abs) || NON_CONTENT_URL.test(abs) || THUMB_SIZE.test(abs)) return;
    if (isImg ? NON_IMG_EXT.test(abs) : !IMG_EXT.test(abs)) return;
    seen.add(abs); out.push(abs);
  };
  const re = /<img\b[^>]*>|<a\b[^>]*>/gi; // 按文档顺序扫描，保留图廊原始次序
  let m;
  while ((m = re.exec(html))) {
    const a = parseAttrs(m[0]);
    if (m[0][1].toLowerCase() === 'i') {
      if (NON_CONTENT_HINT.test([a.alt, a.class, a.title].join(' '))) continue;
      const w = parseInt(a.width, 10), h = parseInt(a.height, 10);
      if (w && h && w < 120 && h < 120) continue; // 显式小尺寸多为图标
      add(absolutize(firstCandidate(a['data-original'] || a['data-src'] || a['data-lazy-src'] || a['data-echo'] || a['data-srcset'] || a.src), base), true);
    } else if (a.href) {
      add(absolutize(firstCandidate(a.href), base), false);
    }
  }
  return out;
}

// 结构化正文图映射（如腾讯新闻 originAttribute.IMG_n）：取原图字段，按序号还原正文顺序
function extractContentMap(html) {
  const items = [];
  for (const m of html.matchAll(/"IMG_(\d+)":\{([^}]*)\}/g)) {
    const body = m[2];
    const get = k => ((body.match(new RegExp('"' + k + '":"([^"]+)"')) || [])[1] || '').replace(/\\\//g, '/');
    const u = get('bigOrigUrl') || get('origUrl') || get('originalUrl') || get('url') || get('src');
    if (u && !NON_CONTENT_URL.test(u) && !/thumb|compress/i.test(u)) items.push({ n: +m[1], u });
  }
  items.sort((a, b) => a.n - b.n);
  const seen = new Set(), out = [];
  for (const it of items) if (!seen.has(it.u)) { seen.add(it.u); out.push(it.u); }
  return out;
}

const generic = {
  name: '通用图廊',
  match: () => true,
  isChapter: () => true, // 任意页面都当作一个图廊（一话）
  async getChapter(url, opts) {
    const pick = (h, b) => { const im = extractContentMap(h); return im.length ? im : collectImages(h, b); };
    let html = await fetchText(url.href, url.href);
    // 优先用结构化正文图（权威、原图质量）；否则扫描 <img>/<a>
    let images = pick(html, url.href);
    let rendered = false;
    if (!images.length) { // 静态 HTML 收不到图 → 大概率是 JS 渲染页，借本机 Chrome 跑一遍再收
      html = await renderWithChrome(url.href);
      images = pick(html, url.href);
      rendered = true;
    }
    const pages = findPages(html, url.href);
    if (pages.length) { // 页面带分页：按页码顺序续采第 2、3... 页，去重合并
      const got = new Map();
      const todo = [];
      for (const pg of pages) {
        if (!rendered) { // 静态页能拿到，分页也先试静态；拿不到再交给 Chrome
          try { const h = await fetchText(pg.href, pg.href); const im = pick(h, pg.href); if (im.length) { got.set(pg.href, im); continue; } } catch {}
        }
        todo.push(pg.href);
      }
      if (todo.length) {
        const htmls = await renderPagesChrome(todo); // 某页渲染失败只跳过，不影响已拿到的页
        todo.forEach((href, i) => { if (htmls[i]) got.set(href, pick(htmls[i], href)); });
      }
      const seen = new Set(images);
      for (const pg of pages) for (const u of (got.get(pg.href) || [])) if (!seen.has(u)) { seen.add(u); images.push(u); }
    }
    images = applyThumbFilter(images, opts);
    const titleTag = ((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').replace(/\s+/g, ' ').trim();
    const book = metaContent(html, 'og:site_name') || url.hostname;
    const title = metaContent(html, 'og:title') || titleTag || url.hostname;
    const cover = metaContent(html, 'og:image') || images[0] || '';
    return { book, title, images, cover, referer: url.href, down: false };
  },
  async getBook(url, opts) {
    const ch = await this.getChapter(url, opts);
    return { book: ch.book, cover: ch.cover, chapters: [{ title: ch.title, url: url.href }] };
  },
};

const adapters = [cuimh, generic];

// ---------------- 下载引擎 ----------------
async function downloadImage(url, dest, referer, retries, signal) {
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return 'skip';
  for (let attempt = 1; ; attempt++) {
    if (signal && signal.aborted) throw new Error('已取消');
    try {
      const res = await fetchRes(url, referer, 30000, signal);
      const ct = res.headers.get('content-type') || '';
      if (!ct.startsWith('image/')) throw new Error(`返回的不是图片 (${ct})`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 100) throw new Error('文件过小，疑似错误页');
      fs.writeFileSync(dest + '.part', buf);
      fs.renameSync(dest + '.part', dest);
      return 'ok';
    } catch (e) {
      if (signal && signal.aborted) { try { fs.unlinkSync(dest + '.part'); } catch {} throw new Error('已取消'); }
      if (attempt > retries) { try { fs.unlinkSync(dest + '.part'); } catch {} throw e; }
      await sleep(2000 * attempt);
    }
  }
}

async function downloadChapter(ch, dir, opts) {
  const marker = path.join(dir, '.complete');
  if (fs.existsSync(marker)) return { ok: 0, skip: ch.images.length, fail: 0, cached: true };
  fs.mkdirSync(dir, { recursive: true });
  const queue = ch.images.map((url, i) => ({ url, i }));
  let ok = 0, skip = 0, fail = 0;
  const failed = [];
  const total = queue.length;
  const report = () => opts.onProgress && opts.onProgress({ done: ok + skip + fail, total, ok, skip, fail });
  const workers = Array.from({ length: Math.min(opts.concurrency, total || 1) }, async () => {
    while (queue.length) {
      if (opts.signal && opts.signal.aborted) return;
      const { url, i } = queue.shift();
      let ext = '.jpg';
      try { const e = path.extname(new URL(url).pathname); if (/^\.[a-z0-9]{1,5}$/i.test(e)) ext = e.toLowerCase(); } catch {}
      const dest = path.join(dir, String(i + 1).padStart(3, '0') + ext);
      try {
        const r = await downloadImage(url, dest, ch.referer, opts.retries, opts.signal);
        r === 'skip' ? skip++ : ok++;
      } catch (e) {
        if (opts.signal && opts.signal.aborted) return;
        fail++;
        failed.push({ n: i + 1, url, err: e.message });
      }
      report();
      if (process.stdout.isTTY && !opts.onProgress) {
        process.stdout.write(`\r  ${ok + skip + fail}/${total}  新下载 ${ok}  跳过 ${skip}  失败 ${fail}   `);
      }
      await sleep(opts.delay);
    }
  });
  await Promise.all(workers);
  if (process.stdout.isTTY && !opts.onProgress) process.stdout.write('\n');
  const aborted = !!(opts.signal && opts.signal.aborted);
  if (!aborted && fail === 0 && total > 0) fs.writeFileSync(marker, new Date().toISOString());
  return { ok, skip, fail, failed, aborted };
}

function packCbz(dir, title) {
  const files = fs.readdirSync(dir).filter(f => !f.startsWith('.') && !f.endsWith('.part')).sort();
  if (!files.length) return null;
  const cbz = path.join(path.dirname(dir), sanitize(title) + '.cbz');
  execFileSync('zip', ['-q', '-0', '-j', cbz, ...files.map(f => path.join(dir, f))]);
  return cbz;
}

// ---------------- EPUB 打包 ----------------
// 零依赖生成 EPUB3 固定版式漫画（Apple Books / Kobo / 各类电子书 App 可读）。
// 图片宽高直接从文件头解析（PNG/JPEG/GIF/WebP），用于每页 viewport。
const EPUB_MT = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.avif': 'image/avif' };
const xmlEsc = s => String(s).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

function getImageSize(file) {
  try {
    const head = Buffer.alloc(30);
    let fd;
    try { fd = fs.openSync(file, 'r'); fs.readSync(fd, head, 0, 30, 0); } finally { if (fd !== undefined) fs.closeSync(fd); }
    if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { w: head.readUInt32BE(16), h: head.readUInt32BE(20) };
    if (head.subarray(0, 4).toString('latin1') === 'GIF8') return { w: head.readUInt16LE(6), h: head.readUInt16LE(8) };
    const webp = head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP';
    if (!head.subarray(0, 2).equals(Buffer.from([0xff, 0xd8])) && !webp) return null;
    const data = fs.readFileSync(file);
    if (webp) {
      const tag = data.subarray(12, 16).toString('latin1');
      if (tag === 'VP8X') return { w: 1 + data.readUIntLE(24, 3), h: 1 + data.readUIntLE(27, 3) };
      if (tag === 'VP8L') { const b = data.readUInt32LE(21); return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 }; }
      if (tag === 'VP8 ') { const i = data.indexOf(Buffer.from([0x9d, 0x01, 0x2a])); if (i > 0) return { w: data.readUInt16LE(i + 3) & 0x3fff, h: data.readUInt16LE(i + 5) & 0x3fff }; }
      return null;
    }
    for (let i = 2; i < data.length - 9; ) {
      if (data[i] !== 0xff) { i++; continue; }
      const m = data[i + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: data.readUInt16BE(i + 7), h: data.readUInt16BE(i + 5) };
      if (m === 0x01 || (m >= 0xd0 && m <= 0xd9)) { i += 2; continue; }
      i += 2 + data.readUInt16BE(i + 2);
    }
    return null;
  } catch { return null; }
}

function packEpub(dir, title, meta = {}) {
  const files = fs.readdirSync(dir).filter(f => !f.startsWith('.') && !f.endsWith('.part') && EPUB_MT[path.extname(f).toLowerCase()]).sort();
  if (!files.length) return null;
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'manga-epub-'));
  try {
    fs.mkdirSync(path.join(staging, 'META-INF'));
    fs.mkdirSync(path.join(staging, 'OEBPS', 'images'), { recursive: true });
    fs.mkdirSync(path.join(staging, 'OEBPS', 'pages'), { recursive: true });
    fs.writeFileSync(path.join(staging, 'mimetype'), 'application/epub+zip');
    fs.writeFileSync(path.join(staging, 'META-INF', 'container.xml'), '<?xml version="1.0" encoding="UTF-8"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
    fs.writeFileSync(path.join(staging, 'OEBPS', 'style.css'), '@page{margin:0;padding:0}html,body{margin:0;padding:0;width:100%;height:100%;background:#000}body{display:flex;align-items:center;justify-content:center}img{max-width:100%;max-height:100%;object-fit:contain}');
    const pad = n => String(n).padStart(4, '0');
    const pages = files.map((f, i) => {
      const n = i + 1;
      const mt = EPUB_MT[path.extname(f).toLowerCase()];
      const size = getImageSize(path.join(dir, f)) || { w: 800, h: 1280 };
      fs.copyFileSync(path.join(dir, f), path.join(staging, 'OEBPS', 'images', f));
      fs.writeFileSync(path.join(staging, 'OEBPS', 'pages', `p${pad(n)}.xhtml`), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh">
<head><title>${n}</title><meta charset="utf-8"/><meta name="viewport" content="width=${size.w}, height=${size.h}"/><link rel="stylesheet" type="text/css" href="../style.css"/></head>
<body><img src="../images/${encodeURI(f)}" alt="${n}"/></body>
</html>`);
      return { f, n, mt };
    });
    const id = crypto.randomUUID();
    const modified = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    fs.writeFileSync(path.join(staging, 'OEBPS', 'content.opf'), `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bid" xml:lang="zh-CN">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bid">urn:uuid:${id}</dc:identifier>
    <dc:title>${xmlEsc(title)}</dc:title>
    <dc:creator>${xmlEsc(meta.book || title)}</dc:creator>
    <dc:language>zh-CN</dc:language>
    <dc:date>${modified.slice(0, 10)}</dc:date>
    <meta property="rendition:layout">pre-paginated</meta>
    <meta property="rendition:orientation">auto</meta>
    <meta property="rendition:spread">auto</meta>
    <meta property="dcterms:modified">${modified}</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="css" href="style.css" media-type="text/css"/>
${pages.map(p => `    <item id="img${p.n}" href="images/${encodeURI(p.f)}" media-type="${p.mt}" properties="page-image"/>
    <item id="pg${p.n}" href="pages/p${pad(p.n)}.xhtml" media-type="application/xhtml+xml"/>`).join('\n')}
  </manifest>
  <spine toc="ncx">
${pages.map(p => `    <itemref idref="pg${p.n}"/>`).join('\n')}
  </spine>
</package>`);
    fs.writeFileSync(path.join(staging, 'OEBPS', 'nav.xhtml'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh">
<head><title>${xmlEsc(title)}</title><meta charset="utf-8"/></head>
<body><nav epub:type="toc"><h1>${xmlEsc(title)}</h1><ol>
${pages.map(p => `<li><a href="pages/p${pad(p.n)}.xhtml">${p.n}</a></li>`).join('\n')}
</ol></nav></body></html>`);
    fs.writeFileSync(path.join(staging, 'OEBPS', 'toc.ncx'), `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="urn:uuid:${id}"/><meta name="dtb:depth" content="1"/><meta name="dtb:totalPageCount" content="0"/><meta name="dtb:maxPageNumber" content="0"/></head>
  <docTitle><text>${xmlEsc(title)}</text></docTitle>
  <navMap>
${pages.map(p => `    <navPoint id="np${p.n}" playOrder="${p.n}"><navLabel><text>${p.n}</text></navLabel><content src="pages/p${pad(p.n)}.xhtml"/></navPoint>`).join('\n')}
  </navMap>
</ncx>`);
    const epub = path.join(path.dirname(dir), sanitize(title) + '.epub');
    try { fs.unlinkSync(epub); } catch {} // 重新打包时避免 zip 追加出旧条目
    execFileSync('zip', ['-q', '-X', '-0', epub, 'mimetype'], { cwd: staging });
    execFileSync('zip', ['-q', '-X', '-r', '-9', epub, 'META-INF', 'OEBPS'], { cwd: staging });
    return epub;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

// ---------------- CLI ----------------
function parseArgs(argv) {
  const opts = { out: 'downloads', delay: 800, concurrency: 2, retries: 3, cbz: false, epub: false, list: false, dropThumbs: true, minSide: 0 };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') opts.out = argv[++i];
    else if (a === '--delay') opts.delay = Math.max(0, +argv[++i] || 0);
    else if (a === '--concurrency') opts.concurrency = Math.max(1, +argv[++i] || 1);
    else if (a === '--retries') opts.retries = Math.max(0, +argv[++i] || 0);
    else if (a === '--no-drop-thumbs') opts.dropThumbs = false;
    else if (a === '--min-side') opts.minSide = Math.max(0, +argv[++i] || 0);
    else if (a === '--cbz') opts.cbz = true;
    else if (a === '--epub') opts.epub = true;
    else if (a === '--list') opts.list = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else positional.push(a);
  }
  opts.url = positional[0];
  return opts;
}

const HELP = `用法: node manga-dl.js <章节或目录URL> [选项]

选项:
  --out <目录>       输出目录 (默认 downloads)
  --delay <毫秒>     每张图间隔 (默认 800，设 0 不限速)
  --concurrency <n>  同时下载几张 (默认 2)
  --retries <n>      失败重试次数 (默认 3)
  --cbz              每话打包成 .cbz (手机漫画App可直接读)
  --epub             每话打包成 .epub (固定版式，电子书App可读)
  --list             只列出目录页的章节清单，不下载
  --no-drop-thumbs   保留缩略图（默认剔除链接带 resize= 参数的图）
  --min-side <px>    剔除链接尺寸线索低于该像素的图 (默认 0 不过滤)

示例:
  node manga-dl.js https://www.cuimh.com/417375-214949.html
  node manga-dl.js https://www.cuimh.com/wotianmingdafanpai --list
  node manga-dl.js https://www.cuimh.com/wotianmingdafanpai --cbz
支持断点续传：中断后重跑同一命令，已下载的图片自动跳过。
JS 渲染的页面（静态 HTML 没有图）会自动借本机 Chrome/Edge 无头渲染后再解析；页面底部如有数字分页（/2、?page=2 等）会自动续采后续页。`

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.url) { console.log(HELP); process.exit(opts.help ? 0 : 1); }
  let url;
  try { url = new URL(opts.url.startsWith('http') ? opts.url : 'https://' + opts.url); }
  catch { console.error('URL 格式不对:', opts.url); process.exit(1); }
  const adapter = adapters.find(a => a.match(url));
  if (!adapter) { console.error(`暂不支持该网站: ${url.hostname}\n目前支持: ${adapters.map(a => a.name).join(', ')}`); process.exit(1); }
  url = adapter.normalize ? adapter.normalize(url) : url;

  if (opts.cbz || opts.epub) {
    try { execFileSync('which', ['zip'], { stdio: 'pipe' }); }
    catch { console.error('系统里没有 zip 命令，无法打包'); process.exit(1); }
  }

  if (adapter.isChapter(url)) {
    console.log('解析章节页…');
    const ch = await adapter.getChapter(url, opts);
    ch.images = applyThumbFilter(ch.images, opts); // 专用适配器在入口处统一过滤
    if (ch.down) { console.error('该章节已下架，跳过'); process.exit(1); }
    if (!ch.images.length) { console.error('没有解析到图片，可能是 VIP 章节或站点改版'); process.exit(1); }
    const dir = path.join(opts.out, sanitize(ch.book), sanitize(ch.title));
    console.log(`${ch.book} / ${ch.title}：共 ${ch.images.length} 张 → ${dir}`);
    const r = await downloadChapter(ch, dir, opts);
    console.log(`完成：新下载 ${r.ok}，跳过 ${r.skip}，失败 ${r.fail}`);
    if (r.failed && r.failed.length) console.log('失败清单:', JSON.stringify(r.failed, null, 2));
    if (opts.cbz && r.fail === 0) console.log('打包:', packCbz(dir, ch.title));
    if (opts.epub && r.fail === 0) console.log('打包:', packEpub(dir, ch.title, { book: ch.book }));
    process.exit(r.fail ? 1 : 0);
  }

  console.log('解析目录页…');
  const book = await adapter.getBook(url, opts);
  if (!book.chapters.length) { console.error('没有解析到章节链接'); process.exit(1); }
  if (opts.list) {
    console.log(`${book.book}：共 ${book.chapters.length} 章`);
    book.chapters.forEach((c, i) => console.log(`${String(i + 1).padStart(3, ' ')}. ${c.title}  ${c.url}`));
    return;
  }
  console.log(`${book.book}：共 ${book.chapters.length} 章 → ${path.join(opts.out, sanitize(book.book))}`);
  let done = 0, failedChapters = [];
  const usedNames = new Map(); // 同名章节（站点重复上传）追加序号，避免混进同一文件夹
  for (let i = 0; i < book.chapters.length; i++) {
    const c = book.chapters[i];
    console.log(`[${i + 1}/${book.chapters.length}] ${c.title}`);
    try {
      const ch = await adapter.getChapter(new URL(c.url), opts);
      ch.images = applyThumbFilter(ch.images, opts); // 专用适配器在入口处统一过滤
      if (ch.down || !ch.images.length) { console.log('  跳过（下架或 VIP 章节）'); failedChapters.push(c.title); continue; }
      let name = sanitize(ch.title);
      const n = (usedNames.get(name) || 0) + 1;
      usedNames.set(name, n);
      if (n > 1) name += `-${n}`;
      const dir = path.join(opts.out, sanitize(book.book), name);
      const r = await downloadChapter(ch, dir, opts);
      console.log(`  完成：新下载 ${r.ok}，跳过 ${r.skip}，失败 ${r.fail}${r.cached ? '（整话已缓存）' : ''}`);
      if (r.fail) failedChapters.push(c.title);
      else {
        done++;
        if (opts.cbz) packCbz(dir, c.title);
        if (opts.epub) packEpub(dir, c.title, { book: book.book });
      }
    } catch (e) {
      console.log(`  出错：${e.message}`);
      failedChapters.push(c.title);
    }
    await sleep(Math.max(opts.delay, 1000));
  }
  console.log(`\n全部结束：成功 ${done} 章，失败/跳过 ${failedChapters.length} 章`);
  if (failedChapters.length) console.log('失败清单:\n' + failedChapters.join('\n'));
}

module.exports = { adapters, downloadChapter, downloadImage, packCbz, packEpub, getImageSize, sanitize, fetchRes, fetchText, sleep, UA, renderWithChrome, renderPagesChrome, findChrome, findPages, collectImages, applyThumbFilter, urlSizeHints };

if (require.main === module) {
  main().catch(e => { console.error('出错:', e.message); process.exit(1); });
}