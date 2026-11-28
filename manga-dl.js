#!/usr/bin/env node
// 漫画下载器：node manga-dl.js <章节或目录URL> [选项]
// 新站点接入：在 adapters 里加一个 { name, match, isChapter, getChapter, getBook }
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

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
  return (name || '').replace(/[\/\\:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || 'untitled';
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
  try { const u = new URL(raw, base); return /^https?:$/.test(u.protocol) ? u.href : ''; } catch { return ''; }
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
  async getChapter(url) {
    const html = await fetchText(url.href, url.href);
    // 优先用结构化正文图（权威、原图质量）；否则扫描 <img>/<a>
    let images = extractContentMap(html);
    if (!images.length) images = collectImages(html, url.href);
    const titleTag = ((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').replace(/\s+/g, ' ').trim();
    const book = metaContent(html, 'og:site_name') || url.hostname;
    const title = metaContent(html, 'og:title') || titleTag || url.hostname;
    const cover = metaContent(html, 'og:image') || images[0] || '';
    return { book, title, images, cover, referer: url.href, down: false };
  },
  async getBook(url) {
    const ch = await this.getChapter(url);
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
      const ext = path.extname(new URL(url).pathname) || '.jpg';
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

// ---------------- CLI ----------------
function parseArgs(argv) {
  const opts = { out: 'downloads', delay: 800, concurrency: 2, retries: 3, cbz: false, list: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') opts.out = argv[++i];
    else if (a === '--delay') opts.delay = Math.max(0, +argv[++i] || 0);
    else if (a === '--concurrency') opts.concurrency = Math.max(1, +argv[++i] || 1);
    else if (a === '--retries') opts.retries = Math.max(0, +argv[++i] || 0);
    else if (a === '--cbz') opts.cbz = true;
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
  --list             只列出目录页的章节清单，不下载

示例:
  node manga-dl.js https://www.cuimh.com/417375-214949.html
  node manga-dl.js https://www.cuimh.com/wotianmingdafanpai --list
  node manga-dl.js https://www.cuimh.com/wotianmingdafanpai --cbz
支持断点续传：中断后重跑同一命令，已下载的图片自动跳过。`

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.url) { console.log(HELP); process.exit(opts.help ? 0 : 1); }
  let url;
  try { url = new URL(opts.url.startsWith('http') ? opts.url : 'https://' + opts.url); }
  catch { console.error('URL 格式不对:', opts.url); process.exit(1); }
  const adapter = adapters.find(a => a.match(url));
  if (!adapter) { console.error(`暂不支持该网站: ${url.hostname}\n目前支持: ${adapters.map(a => a.name).join(', ')}`); process.exit(1); }
  url = adapter.normalize ? adapter.normalize(url) : url;

  if (opts.cbz) {
    try { execFileSync('which', ['zip'], { stdio: 'pipe' }); }
    catch { console.error('系统里没有 zip 命令，无法打包 cbz'); process.exit(1); }
  }

  if (adapter.isChapter(url)) {
    console.log('解析章节页…');
    const ch = await adapter.getChapter(url);
    if (ch.down) { console.error('该章节已下架，跳过'); process.exit(1); }
    if (!ch.images.length) { console.error('没有解析到图片，可能是 VIP 章节或站点改版'); process.exit(1); }
    const dir = path.join(opts.out, sanitize(ch.book), sanitize(ch.title));
    console.log(`${ch.book} / ${ch.title}：共 ${ch.images.length} 张 → ${dir}`);
    const r = await downloadChapter(ch, dir, opts);
    console.log(`完成：新下载 ${r.ok}，跳过 ${r.skip}，失败 ${r.fail}`);
    if (r.failed && r.failed.length) console.log('失败清单:', JSON.stringify(r.failed, null, 2));
    if (opts.cbz && r.fail === 0) console.log('打包:', packCbz(dir, ch.title));
    process.exit(r.fail ? 1 : 0);
  }

  console.log('解析目录页…');
  const book = await adapter.getBook(url);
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
      const ch = await adapter.getChapter(new URL(c.url));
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

module.exports = { adapters, downloadChapter, downloadImage, packCbz, sanitize, fetchRes, fetchText, sleep, UA };

if (require.main === module) {
  main().catch(e => { console.error('出错:', e.message); process.exit(1); });
}