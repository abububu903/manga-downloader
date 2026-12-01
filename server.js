#!/usr/bin/env node
// 漫画下载器本地服务：node server.js  →  http://localhost:8765
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const engine = require('./manga-dl.js');

const PORT = 8765;
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const HISTORY_FILE = path.join(ROOT, 'history.json');
const DEFAULT_OUT = path.join(os.homedir(), 'Downloads', '漫画下载');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon' };

function sendJson(res, code, obj) {
  if (res.headersSent || res.writableEnded) return; // 响应已发出时再写会抛异常，把 handler 拖进二次错误
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 5e6) { req.destroy(); reject(new Error('请求体过大')); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function expandHome(p) {
  if (!p) return DEFAULT_OUT;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}
function loadHistory() {
  try { return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); } catch { return []; }
}
function saveHistory(list) {
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(list.slice(-100), null, 2));
}
// 沿 e.cause 链拼出真实原因，避免只显示笼统的 "fetch failed"
function errText(e) {
  const parts = [];
  let cur = e, depth = 0;
  while (cur && depth < 5) {
    parts.push((cur.message || String(cur)) + (cur.code ? ` [${cur.code}]` : ''));
    cur = cur.cause; depth++;
  }
  return parts.join(' ← ');
}

// ---------------- 任务管理 ----------------
let activeJob = null;
const jobs = new Map();

// ---------------- 页面心跳：所有网页标签关闭后自动退出 ----------------
const IDLE_EXIT = process.env.MANGA_KEEP !== '1'; // MANGA_KEEP=1 时禁用（调试用）
const BOOT_AT = Date.now();
const viewers = new Map(); // sid -> 最近心跳时间
let exitTimer = null;
function scheduleExit(delay) {
  if (!IDLE_EXIT || exitTimer) return;
  exitTimer = setTimeout(() => {
    exitTimer = null;
    if (activeJob || viewers.size) return;
    console.log('页面已全部关闭，服务自动退出');
    process.exit(0);
  }, delay);
}
function cancelExit() { if (exitTimer) { clearTimeout(exitTimer); exitTimer = null; } }
setInterval(() => {
  const now = Date.now();
  for (const [sid, t] of viewers) if (now - t > 90000) viewers.delete(sid); // 后台标签限频1分钟，90秒容忍
  if (!viewers.size && !activeJob && now - BOOT_AT > 120000) scheduleExit(15000);
}, 10000).unref();

function emit(job, event) {
  const line = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of job.clients) {
    try { client.write(line); } catch { job.clients.delete(client); }
  }
}
function snapshot(job) {
  return {
    type: 'snapshot', id: job.id, status: job.status, book: job.book, outDir: job.outDir,
    total: job.total, currentIndex: job.currentIndex, current: job.current,
    results: job.results, ok: job.ok, fail: job.fail, startedAt: job.startedAt, formats: job.formats,
  };
}

async function runJob(job) {
  const { chapters, book, outDir, formats, delay, concurrency } = job;
  const usedNames = new Map();
  try {
    for (let i = 0; i < chapters.length; i++) {
      if (job.controller.signal.aborted) break;
      const c = chapters[i];
      job.currentIndex = i;
      job.current = { title: c.title, done: 0, total: 0, ok: 0, skip: 0, fail: 0, phase: 'parse' };
      emit(job, { type: 'chapter-start', index: i, title: c.title, total: chapters.length });
      let ch;
      try {
        const cu = new URL(c.url);
        const ca = engine.adapters.find(a => a.match(cu)) || engine.adapters[0];
        ch = await ca.getChapter(cu, job.opts);
        ch.images = engine.applyThumbFilter(ch.images, job.opts); // 兜底适配器内部已过滤，这里覆盖专用适配器（幂等）
      } catch (e) {
        job.results.push({ title: c.title, status: 'error', error: errText(e) });
        job.fail++;
        emit(job, { type: 'chapter-done', index: i, title: c.title, status: 'error', error: errText(e) });
        continue;
      }
      if (ch.down || !ch.images.length) {
        job.results.push({ title: c.title, status: 'skip', error: ch.down ? '已下架' : 'VIP 或无图片' });
        emit(job, { type: 'chapter-done', index: i, title: c.title, status: 'skip' });
        continue;
      }
      let name = engine.sanitize(ch.title);
      const n = (usedNames.get(name) || 0) + 1;
      usedNames.set(name, n);
      if (n > 1) name += `-${n}`;
      const dir = path.join(outDir, engine.sanitize(book), name);
      job.current = { title: ch.title, done: 0, total: ch.images.length, ok: 0, skip: 0, fail: 0, phase: 'download' };
      emit(job, { type: 'chapter-images', index: i, title: ch.title, total: ch.images.length });

      const r = await engine.downloadChapter(ch, dir, {
        delay, concurrency, retries: 3, signal: job.controller.signal,
        onProgress: p => { job.current = { ...job.current, ...p }; emit(job, { type: 'progress', index: i, ...p }); },
      });
      if (r.aborted) break;
      const fin = { done: r.ok + r.skip + r.fail, total: ch.images.length, ok: r.ok, skip: r.skip, fail: r.fail };
      job.current = { ...job.current, ...fin };
      emit(job, { type: 'progress', index: i, ...fin });

      const item = { title: ch.title, dir, status: r.fail ? 'partial' : 'ok', ok: r.ok, skip: r.skip, fail: r.fail, images: ch.images.length };
      if (!r.fail) {
        job.current.phase = 'pack';
        emit(job, { type: 'packing', index: i, title: ch.title });
        try {
          if (formats.cbz) item.cbz = engine.packCbz(dir, ch.title);
        } catch (e) { item.packError = e.message; }
        try {
          if (formats.epub) item.epub = engine.packEpub(dir, ch.title, { book });
        } catch (e) { item.packError = (item.packError ? item.packError + '；' : '') + e.message; }
        // 取消勾选「保留散图」：至少一个压缩包打包成功后，删除散图目录（含 .complete，重下时会重新获取）
        if (!formats.images && (item.cbz || item.epub)) {
          try { fs.rmSync(dir, { recursive: true, force: true }); item.dir = null; } catch (e) { item.packError = (item.packError ? item.packError + '；' : '') + '清理散图失败：' + e.message; }
        }
      }
      job.results.push(item);
      r.fail ? job.fail++ : job.ok++;
      emit(job, { type: 'chapter-done', index: i, ...item });
      await engine.sleep(Math.max(delay, 800));
    }
    job.status = job.controller.signal.aborted ? 'cancelled' : 'done';
  } catch (e) {
    job.status = 'error';
    job.error = errText(e);
  }
  try {
    job.finishedAt = Date.now();
    emit(job, { type: 'done', status: job.status, ok: job.ok, fail: job.fail, results: job.results, error: job.error });
    const hist = loadHistory();
    hist.push({
      id: job.id, book, outDir, formats, chapterCount: chapters.length, ok: job.ok, fail: job.fail,
      status: job.status, finishedAt: job.finishedAt,
      items: job.results.filter(r => r.dir || r.cbz || r.epub).map(r => ({ title: r.title, dir: r.dir, cbz: r.cbz, epub: r.epub, status: r.status })),
    });
    saveHistory(hist);
  } catch (e) {
    console.error('[finish]', errText(e));
  }
}

// ---------------- 路由 ----------------
const server = http.createServer(async (req, res) => {
  // 只接受本机域名访问：挡 DNS rebinding（外部域名解析到 127.0.0.1 后借浏览器读写本地文件）
  const host = (req.headers.host || '').replace(/:\d+$/, '');
  if (!/^(localhost|127\.0\.0\.1|::1|\[::1\])$/i.test(host)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('forbidden host');
  }
  const u = new URL(req.url, `http://localhost:${PORT}`);
  const p = u.pathname;
  try {
    if (p === '/' || p === '/index.html') {
      const file = path.join(PUBLIC, 'index.html');
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(file));
    }
    if (p.startsWith('/assets/')) {
      const file = path.join(PUBLIC, p.slice(1));
      if (!file.startsWith(PUBLIC) || !fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      return res.end(fs.readFileSync(file));
    }

    if (p === '/api/defaults' && req.method === 'GET') {
      return sendJson(res, 200, { outDir: DEFAULT_OUT, sites: engine.adapters.map(a => a.name), busy: !!activeJob });
    }

    if (p === '/api/parse' && req.method === 'POST') {
      const body = await readBody(req);
      const url = body.url;
      const opts = { dropThumbs: body.dropThumbs !== false, minSide: Math.max(0, +body.minSide || 0) };
      if (typeof url !== 'string' || !url.trim()) return sendJson(res, 400, { error: '请先粘贴漫画链接' });
      let parsed;
      try { parsed = new URL(url.startsWith('http') ? url : 'https://' + url); }
      catch { return sendJson(res, 400, { error: 'URL 格式不对' }); }
      const adapter = engine.adapters.find(a => a.match(parsed));
      if (!adapter) return sendJson(res, 400, { error: `暂不支持该网站：${parsed.hostname}（目前支持 ${engine.adapters.map(a => a.name).join('、')}）` });
      parsed = adapter.normalize ? adapter.normalize(parsed) : parsed;
      if (adapter.isChapter(parsed)) {
        const ch = await adapter.getChapter(parsed, opts);
        ch.images = engine.applyThumbFilter(ch.images, opts); // 兜底适配器内部已过滤，这里覆盖专用适配器（幂等）
        return sendJson(res, 200, { type: 'chapter', book: ch.book, cover: ch.cover, chapters: [{ title: ch.title, url: parsed.href, images: ch.images.length }] });
      }
      const book = await adapter.getBook(parsed, opts);
      return sendJson(res, 200, { type: 'book', book: book.book, cover: book.cover, chapters: book.chapters });
    }

    if (p === '/api/download' && req.method === 'POST') {
      if (activeJob) return sendJson(res, 409, { error: '已有下载任务在进行，请先完成或取消' });
      const body = await readBody(req);
      const chapters = body.chapters;
      if (!Array.isArray(chapters) || !chapters.length) return sendJson(res, 400, { error: '没有选择章节' });
      const outDir = expandHome(typeof body.outDir === 'string' ? body.outDir : '');
      const formats = { cbz: !!body.formats?.cbz, epub: !!body.formats?.epub, images: body.formats?.images !== false };
      const out = { dropThumbs: body.dropThumbs !== false, minSide: Math.max(0, +body.minSide || 0) };
      const job = {
        id: 'job-' + Date.now().toString(36), status: 'running', book: body.book || '漫画',
        outDir, formats, opts: out, delay: Math.max(0, +body.delay || 800), concurrency: Math.max(1, +body.concurrency || 2),
        chapters, total: chapters.length, currentIndex: 0, current: null, results: [], ok: 0, fail: 0,
        controller: new AbortController(), clients: new Set(), startedAt: Date.now(),
      };
      jobs.set(job.id, job);
      activeJob = job;
      runJob(job).catch(e => {
        console.error('[job]', errText(e));
        job.status = 'error'; job.error = errText(e);
        try { emit(job, { type: 'done', status: job.status, ok: job.ok, fail: job.fail, results: job.results, error: job.error }); } catch {}
      }).finally(() => {
        if (activeJob === job) activeJob = null;
        while (jobs.size > 20) jobs.delete(jobs.keys().next().value);
        if (!viewers.size) scheduleExit(15000); // 无页面在看：任务结束后退出
      });
      return sendJson(res, 200, { jobId: job.id });
    }

    if (p === '/api/cancel' && req.method === 'POST') {
      const { jobId } = await readBody(req);
      const job = jobs.get(jobId);
      if (job && job.status === 'running') { job.controller.abort(); return sendJson(res, 200, { ok: true }); }
      return sendJson(res, 404, { error: '任务不存在或已结束' });
    }

    if (p === '/api/events' && req.method === 'GET') {
      const job = jobs.get(u.searchParams.get('jobId'));
      if (!job) { res.writeHead(404); return res.end('no job'); }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify(snapshot(job))}\n\n`);
      job.clients.add(res);
      const hb = setInterval(() => res.write(': hb\n\n'), 15000);
      req.on('close', () => { clearInterval(hb); job.clients.delete(res); });
      return;
    }

    if (p === '/api/ping' && req.method === 'POST') {
      const body = await readBody(req);
      const sid = typeof body.sid === 'string' ? body.sid : '';
      if (!sid) return sendJson(res, 400, { error: 'no sid' });
      if (body.bye) viewers.delete(sid); else viewers.set(sid, Date.now());
      if (viewers.size) cancelExit();
      else if (!activeJob) scheduleExit(body.bye ? 3000 : 15000);
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/history' && req.method === 'GET') {
      return sendJson(res, 200, { history: loadHistory().reverse() });
    }

    if (p === '/api/history' && req.method === 'POST') {
      const body = await readBody(req);
      const hist = loadHistory();
      if (body.action === 'clear') {
        saveHistory([]);
        return sendJson(res, 200, { ok: true });
      }
      if (body.action === 'delete') {
        const kept = hist.filter(h => h.id !== body.id);
        if (kept.length === hist.length) return sendJson(res, 404, { error: '记录不存在' });
        saveHistory(kept);
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 400, { error: '未知操作' });
    }

    if (p === '/api/pick-folder' && req.method === 'POST') {
      if (process.platform !== 'darwin') return sendJson(res, 501, { error: '仅 macOS 支持系统文件夹选择，可直接在输入框填路径' });
      execFile('osascript', ['-e', 'try', '-e', 'set f to choose folder with prompt "选择下载保存位置"', '-e', 'return POSIX path of f', '-e', 'on error', '-e', 'return ""', '-e', 'end try'],
        { timeout: 180000 }, (err, stdout) => {
          const dir = (stdout || '').trim();
          sendJson(res, 200, { path: dir || null });
        });
      return;
    }

    if (p === '/api/reveal' && req.method === 'POST') {
      if (process.platform !== 'darwin') return sendJson(res, 501, { error: '仅 macOS 支持打开目录' });
      const { path: target } = await readBody(req);
      if (!target || !fs.existsSync(target)) return sendJson(res, 400, { error: '路径不存在' });
      const isDir = fs.statSync(target).isDirectory();
      execFile('open', isDir ? [target] : ['-R', target], () => {});
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/cover' && req.method === 'GET') {
      const target = u.searchParams.get('url');
      if (!target || !/^https?:\/\//.test(target)) { res.writeHead(400); return res.end('bad url'); }
      try {
        const r = await engine.fetchRes(target, 'https://www.cuimh.com/', 20000);
        const len = +r.headers.get('content-length') || 0;
        if (len > 25e6) { res.writeHead(413); return res.end('cover too large'); } // 防超大响应吃光内存
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > 25e6) { res.writeHead(413); return res.end('cover too large'); }
        res.writeHead(200, { 'Content-Type': r.headers.get('content-type') || 'image/jpeg', 'Cache-Control': 'max-age=86400' });
        return res.end(buf);
      } catch { res.writeHead(502); return res.end('cover fetch failed'); }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  } catch (e) {
    console.error('[api]', errText(e));
    sendJson(res, 500, { error: errText(e) });
  }
});

server.on('error', e => {
  if (e.code === 'EADDRINUSE') console.error(`端口 ${PORT} 已被占用——漫画下载器可能已经在运行了：http://localhost:${PORT}`);
  else console.error('启动失败：' + errText(e));
  process.exit(1);
});
// 本地便民工具：意外异步错误记日志继续服务，不让一次异常带走整个后台
process.on('unhandledRejection', e => console.error('[unhandledRejection]', errText(e)));
process.on('uncaughtException', e => console.error('[uncaughtException]', errText(e)));
server.listen(PORT, '127.0.0.1', () => {
  console.log(`漫画下载器已启动：http://localhost:${PORT}`);
  console.log(`默认下载目录：${DEFAULT_OUT}`);
});