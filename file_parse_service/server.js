/*
 * Unlimited-OCR file_parse —— 可视化网页服务（零依赖，Node 原生 http）
 *
 * 作用：
 *   1. 托管 web/ 下的静态页面（含 vendor/ 第三方库：pdf.js / jsdiff）
 *   2. 代理两个解析后端（避免浏览器跨域）：
 *        POST /api/parse?backend=uocr   → http://127.0.0.1:8001/file_parse
 *        POST /api/parse?backend=mineru → {MINERU_URL}/file_parse
 *   3. 历史运行快照 CRUD（服务端文件存储）：
 *        GET    /api/snapshots          列出所有快照
 *        GET    /api/snapshots/:id      取单个快照详情
 *        POST   /api/snapshots          保存快照
 *        DELETE /api/snapshots/:id      删除快照
 *        POST   /api/tests/:name        归档历史快照原文（同名复用，不覆盖）
 *        GET    /api/tests/:name        读取历史快照原文预览
 *
 * 启动： node server.js   （默认 9009，可用 PORT 环境变量改）
 *
 * 无需 npm install，仅用 Node 内置模块。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 9009;
const WEB_DIR = path.join(__dirname, 'web');
const SNAPSHOTS_DIR = path.join(__dirname, 'snapshots');
const TESTFILES_DIR = path.join(__dirname, 'test_files');
const TESTS_DIR = path.join(__dirname, 'tests');

// 后端地址（可用环境变量覆盖）
const UOCR_URL = process.env.UOCR_URL || 'http://127.0.0.1:8001';
const MINERU_URL = process.env.MINERU_URL || 'http://127.0.0.1:8000';
const HEALTH_TIMEOUT_MS = Number(process.env.HEALTH_TIMEOUT_MS || 12000);
const HEALTH_STALE_MS = Number(process.env.HEALTH_STALE_MS || 10 * 60 * 1000);
const healthCache = { uocr: null, mineru: null };

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.svg': 'image/svg+xml',
  '.map': 'application/json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

// 确保快照目录存在
if (!fs.existsSync(SNAPSHOTS_DIR)) {
  fs.mkdirSync(SNAPSHOTS_DIR, { recursive: true });
}
// 确保 test_files 目录存在（批量解析的测试文件目录）
if (!fs.existsSync(TESTFILES_DIR)) {
  fs.mkdirSync(TESTFILES_DIR, { recursive: true });
}
// 确保 tests 目录存在（历史快照引用的统一原文归档目录）
if (!fs.existsSync(TESTS_DIR)) {
  fs.mkdirSync(TESTS_DIR, { recursive: true });
}

// ---------- 列出 test_files 目录（批量解析用） ----------
function listTestFiles() {
  if (!fs.existsSync(TESTFILES_DIR)) return [];
  const supported = /\.(pdf|png|jpg|jpeg|webp|bmp|gif|tif|tiff)$/i;
  return fs.readdirSync(TESTFILES_DIR)
    .filter((f) => supported.test(f))
    .map((f) => {
      const stat = fs.statSync(path.join(TESTFILES_DIR, f));
      return { name: f, size: stat.size, mtime: stat.mtimeMs };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ---------- 原文归档（历史快照统一引用 tests/ 下的文件） ----------
function isSupportedSourceFile(name) {
  return /\.(pdf|png|jpg|jpeg|webp|bmp|gif|tif|tiff)$/i.test(name || '');
}

function safeSourceName(name) {
  const base = path.basename(String(name || '')).replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim();
  return base || `source-${Date.now()}`;
}

function sourceFileRef(name) {
  const safe = safeSourceName(name);
  const abs = path.resolve(TESTS_DIR, safe);
  const root = path.resolve(TESTS_DIR);
  if (!abs.startsWith(root + path.sep)) return null;
  return {
    name: safe,
    abs,
    rel: `tests/${safe}`,
    url: `api/tests/${encodeURIComponent(safe)}`,
  };
}

function saveSourceFile(name, data) {
  const ref = sourceFileRef(name);
  if (!ref) throw new Error('无效文件名');
  if (!isSupportedSourceFile(ref.name)) throw new Error('不支持的原文类型');
  const existed = fs.existsSync(ref.abs);
  if (!existed) fs.writeFileSync(ref.abs, data);
  const stat = fs.statSync(ref.abs);
  return { name: ref.name, path: ref.rel, url: ref.url, size: stat.size, reused: existed };
}

function readRawBody(req, cb) {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => cb(null, Buffer.concat(chunks)));
  req.on('error', (e) => cb(e, null));
}

// ---------- 快照存储（服务端文件） ----------
function summarizeRunSnapshot(raw) {
  const files = Array.isArray(raw.files) ? raw.files : [];
  let resultCount = 0;
  const backends = new Set();
  files.forEach((file) => {
    Object.entries(file.results || {}).forEach(([backend, result]) => {
      if (result && result.data) {
        resultCount += 1;
        backends.add(backend);
      }
    });
  });
  return {
    id: raw.id,
    schema: raw.schema || 'run_snapshot_v2',
    ts: raw.ts,
    kind: raw.kind || (files.length > 1 ? 'batch' : 'single'),
    title: raw.title || '',
    file_count: files.length,
    result_count: resultCount,
    backends: Array.from(backends),
    files: files.map((file) => ({
      file_name: file.file_name,
      source_path: file.source_path,
      source_url: file.source_url,
      kind: file.kind,
      size: file.size,
      backends: Object.keys(file.results || {}).filter((b) => file.results[b] && file.results[b].data),
      blocks: Object.fromEntries(Object.entries(file.results || {}).map(([b, r]) => [
        b,
        countResultBlocks(r && r.data),
      ])),
      times: Object.fromEntries(Object.entries(file.results || {}).map(([b, r]) => [b, r && r.time ? r.time : null])),
      page_counts: Object.fromEntries(Object.entries(file.results || {}).map(([b, r]) => [b, r && r.page_count ? r.page_count : null])),
      avg_page_times: Object.fromEntries(Object.entries(file.results || {}).map(([b, r]) => [b, r && r.avg_page_time ? r.avg_page_time : null])),
    })),
  };
}

function summarizeLegacySnapshot(raw) {
  return {
    id: raw.id,
    schema: 'legacy_backend_snapshot',
    ts: raw.ts,
    kind: 'legacy',
    title: raw.file_name || 'legacy snapshot',
    file_count: 1,
    result_count: 1,
    backends: raw.backend ? [raw.backend] : [],
    file_name: raw.file_name,
    backend: raw.backend,
    file_hash: raw.file_hash,
    md_len: (raw.md_content || '').length,
    blocks: (raw.content_list || []).length,
    files: [{
      file_name: raw.file_name,
      kind: 'unknown',
      backends: raw.backend ? [raw.backend] : [],
      blocks: { [raw.backend || 'unknown']: (raw.content_list || []).length },
      times: {},
      page_counts: {},
      avg_page_times: {},
    }],
  };
}

function countResultBlocks(data) {
  const parts = data && data.results && Object.values(data.results)[0];
  return Array.isArray(parts && parts.content_list) ? parts.content_list.length : 0;
}

function listSnapshots() {
  const files = fs.readdirSync(SNAPSHOTS_DIR).filter((f) => f.endsWith('.json'));
  // 只返回轻量元信息列表（不含 md/content_list 大字段），前端列表展示用
  return files.map((f) => {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(SNAPSHOTS_DIR, f), 'utf-8'));
      return raw.schema === 'run_snapshot_v2' || Array.isArray(raw.files)
        ? summarizeRunSnapshot(raw)
        : summarizeLegacySnapshot(raw);
    } catch {
      return null;
    }
  }).filter(Boolean).sort((a, b) => b.ts - a.ts);
}

function getSnapshot(id) {
  const files = fs.readdirSync(SNAPSHOTS_DIR).filter((f) => f.endsWith('.json'));
  for (const f of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(SNAPSHOTS_DIR, f), 'utf-8'));
      if (raw.id === id) return raw;
    } catch {}
  }
  return null;
}

function saveSnapshot(data) {
  if (data && (data.schema === 'run_snapshot_v2' || Array.isArray(data.files))) {
    return saveRunSnapshot(data);
  }
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const record = {
    id,
    ts: Date.now(),
    file_name: data.file_name,
    file_hash: data.file_hash,
    backend: data.backend,
    md_content: data.md_content || '',
    content_list: data.content_list || null,
    model_output: data.model_output || null,
    images: data.images || null,
  };
  // 文件名：时间-后端-hash前8位，便于人工浏览
  const fname = `${record.ts}-${record.backend}-${(record.file_hash || 'nohash').slice(0, 8)}.json`;
  fs.writeFileSync(path.join(SNAPSHOTS_DIR, fname), JSON.stringify(record, null, 2));
  return { id, fname };
}

function saveRunSnapshot(data) {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const files = Array.isArray(data.files) ? data.files : [];
  const record = {
    schema: 'run_snapshot_v2',
    id,
    ts: Date.now(),
    kind: data.kind === 'batch' ? 'batch' : 'single',
    title: data.title || '',
    files: files.map((file) => ({
      file_name: file.file_name || 'unknown',
      kind: file.kind || 'unknown',
      size: file.size || null,
      source_path: file.source_path || null,
      source_url: file.source_url || null,
      results: normalizeRunResults(file.results || {}),
    })),
  };
  const safeKind = record.kind === 'batch' ? 'batch' : 'single';
  const fname = `${record.ts}-run-${safeKind}.json`;
  fs.writeFileSync(path.join(SNAPSHOTS_DIR, fname), JSON.stringify(record, null, 2));
  return { id, fname };
}

function normalizeRunResults(results) {
  const out = {};
  ['uocr', 'mineru'].forEach((backend) => {
    const result = results[backend];
    if (!result || !result.data) return;
    out[backend] = {
      status: result.status || 'done',
      time: result.time || null,
      page_count: result.page_count || null,
      avg_page_time: result.avg_page_time || null,
      data: result.data,
    };
  });
  return out;
}

function deleteSnapshot(id) {
  const files = fs.readdirSync(SNAPSHOTS_DIR).filter((f) => f.endsWith('.json'));
  for (const f of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(SNAPSHOTS_DIR, f), 'utf-8'));
      if (raw.id === id) {
        fs.unlinkSync(path.join(SNAPSHOTS_DIR, f));
        return true;
      }
    } catch {}
  }
  return false;
}

// ---------- 后端代理 ----------
// 对 MinerU 后端做异步协议适配：/file_parse 返回 task{result_url}，
// 需再 GET result_url 取真实结果；并统一 content_list(字符串→数组) 格式。
function getMultipartBoundary(contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  return m ? (m[1] || m[2]) : '';
}

function multipartHasField(payload, fieldName) {
  return payload.includes(Buffer.from(`name="${fieldName}"`));
}

function appendMultipartField(payload, contentType, fieldName, value) {
  const boundary = getMultipartBoundary(contentType);
  if (!boundary || multipartHasField(payload, fieldName)) return payload;

  const closing = Buffer.from(`--${boundary}--`);
  const closingAt = payload.lastIndexOf(closing);
  if (closingAt < 0) return payload;

  const beforeClosing = payload.subarray(0, closingAt);
  const closingAndTail = payload.subarray(closingAt);
  const needsBreak = beforeClosing.length > 1
    && beforeClosing.subarray(beforeClosing.length - 2).toString('latin1') !== '\r\n';
  const fieldPart = Buffer.from(
    `${needsBreak ? '\r\n' : ''}--${boundary}\r\n` +
    `Content-Disposition: form-data; name="${fieldName}"\r\n\r\n` +
    `${value}\r\n`,
    'utf8'
  );
  return Buffer.concat([beforeClosing, fieldPart, closingAndTail]);
}

function ensureMineruPipelinePayload(payload, contentType) {
  if (!/multipart\/form-data/i.test(contentType || '')) return payload;
  payload = appendMultipartField(payload, contentType, 'backend', 'pipeline');
  payload = appendMultipartField(payload, contentType, 'parse_method', 'auto');
  return payload;
}

function proxyTo(req, res, targetBase, pathname, isMineru) {
  const target = new URL(pathname || '/file_parse', targetBase);
  const body = [];
  req.on('data', (chunk) => body.push(chunk));
  req.on('end', () => {
    let payload = Buffer.concat(body);
    const contentType = req.headers['content-type'] || 'application/octet-stream';
    if (isMineru) payload = ensureMineruPipelinePayload(payload, contentType);
    const headers = {
      'Content-Type': contentType,
      'Content-Length': payload.length,
    };
    const upstream = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + buildForwardQuery(req.url),
        method: 'POST',
        headers,
        timeout: 1800000,
      },
      (up) => {
        // UOCR：直接流式透传；MinerU：缓冲后做协议适配
        if (!isMineru) {
          res.writeHead(up.statusCode || 200, up.headers);
          up.pipe(res);
          return;
        }
        // MinerU：缓冲完整响应
        const chunks = [];
        up.on('data', (c) => chunks.push(c));
        up.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf-8');
          handleMineruResponse(res, raw, targetBase);
        });
      }
    );
    upstream.on('timeout', () => {
      upstream.destroy();
      if (!res.headersSent) {
        res.writeHead(504, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '后端响应超时' }));
      }
    });
    upstream.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          error: `无法连接后端 ${targetBase}: ${err.message}`,
          hint: err.code === 'ECONNREFUSED' ? '后端服务未启动，请检查对应服务是否在运行' : undefined,
        }));
      }
    });
    upstream.write(payload);
    upstream.end();
  });
  req.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '请求读取失败' }));
    }
  });
}

function buildForwardQuery(reqUrl) {
  const u = new URL(reqUrl, 'http://localhost');
  u.searchParams.delete('backend');
  const qs = u.searchParams.toString();
  return qs ? `?${qs}` : '';
}

// MinerU 异步协议适配：若返回 task（含 result_url），则 GET 取真实结果
function handleMineruResponse(res, raw, mineruBase) {
  let task;
  try { task = JSON.parse(raw); } catch {
    sendJson(res, 502, { error: 'MinerU 返回非 JSON', raw: raw.slice(0, 200) }); return;
  }
  // 若直接就是结果格式（含 results），直接返回（兼容旧版）
  if (task.results) { sendJson(res, 200, normalizeMineruResult(task)); return; }
  // 异步任务：取 result_url
  const resultUrl = task.result_url || task.status_url;
  if (!resultUrl) { sendJson(res, 502, { error: 'MinerU 响应无 result_url', task }); return; }
  // 轮询等待完成（最多 30 次 × 2s = 60s）
  pollMineruResult(res, resultUrl, mineruBase, 30);
}

function pollMineruResult(res, taskUrl, mineruBase, retries) {
  const u = new URL(taskUrl);
  const getter = http.get({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, timeout: 10000 }, (up) => {
    const chunks = [];
    up.on('data', (c) => chunks.push(c));
    up.on('end', () => {
      let data;
      try { data = JSON.parse(Buffer.concat(chunks).toString('utf-8')); }
      catch { sendJson(res, 502, { error: 'MinerU 结果非 JSON' }); return; }
      // 仍为 task 且未完成：等待重试
      if (data.status && data.status !== 'completed' && data.status !== 'success' && !data.results) {
        if (retries > 0) { setTimeout(() => pollMineruResult(res, taskUrl, mineruBase, retries - 1), 2000); return; }
        sendJson(res, 504, { error: 'MinerU 任务超时未完成', task: data }); return;
      }
      // 已完成：若该响应是 task（含 result_url）则再取一次结果
      const resultUrl = data.result_url || (data.results ? null : data.status_url);
      if (resultUrl && !data.results) { pollMineruResult(res, resultUrl, mineruBase, retries); return; }
      sendJson(res, 200, normalizeMineruResult(data));
    });
  });
  getter.on('error', (e) => sendJson(res, 502, { error: '获取 MinerU 结果失败: ' + e.message }));
  getter.on('timeout', () => { getter.destroy(); if (retries > 0) setTimeout(() => pollMineruResult(res, taskUrl, mineruBase, retries - 1), 2000); else sendJson(res, 504, { error: 'MinerU 轮询超时' }); });
}

// 统一 MinerU 结果格式：content_list 字符串→数组；标记 backend
function normalizeMineruResult(data) {
  if (!data.results) return data;
  for (const k of Object.keys(data.results)) {
    const parts = data.results[k];
    // content_list 可能是字符串（JSON 序列化），parse 成数组以与 UOCR 统一
    if (typeof parts.content_list === 'string') {
      try { parts.content_list = JSON.parse(parts.content_list); } catch {}
    }
    if (typeof parts.middle_json === 'string') {
      try { parts.middle_json = JSON.parse(parts.middle_json); } catch {}
    }
  }
  return data;
}

function checkHealth(key, targetBase, cb) {
  const target = new URL('/health', targetBase);
  let settled = false;
  const finish = (ok, data) => {
    if (settled) return;
    settled = true;
    cb(ok, data);
  };
  const useCachedTimeout = (reason) => {
    const cached = healthCache[key];
    const now = Date.now();
    if (cached && cached.ready && now - cached.ts <= HEALTH_STALE_MS) {
      finish(true, {
        ...(cached.detail || {}),
        status: 'recently_healthy_probe_timeout',
        transient: true,
        stale: true,
        last_health_ok_ts: cached.ts,
        last_probe_error: reason,
      });
      return;
    }
    finish(false, { status: 'unreachable', error: reason });
  };
  const r = http.get(
    { hostname: target.hostname, port: target.port, path: target.pathname, timeout: HEALTH_TIMEOUT_MS },
    (up) => {
      let data = '';
      up.on('data', (c) => (data += c));
      up.on('end', () => {
        const ready = up.statusCode === 200;
        let detail = null;
        try { detail = JSON.parse(data); } catch {}
        if (ready) healthCache[key] = { ready: true, ts: Date.now(), detail };
        finish(ready, detail);
      });
    }
  );
  r.on('error', (e) => {
    if (e.code === 'ECONNREFUSED') finish(false, { status: 'connection_refused', error: e.message });
    else useCachedTimeout(e.message);
  });
  r.on('timeout', () => {
    r.destroy();
    useCachedTimeout(`timeout after ${HEALTH_TIMEOUT_MS}ms`);
  });
}

// ---------- JSON body 读取 ----------
function readJsonBody(req, cb) {
  const body = [];
  req.on('data', (c) => body.push(c));
  req.on('end', () => {
    try {
      cb(null, JSON.parse(Buffer.concat(body).toString('utf-8')));
    } catch (e) {
      cb(e, null);
    }
  });
  req.on('error', (e) => cb(e, null));
}

function sendJson(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

// ---------- HTTP 服务 ----------
const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = urlObj.pathname;

  // ---- 代理：解析 ----
  if (req.method === 'POST' && pathname === '/api/parse') {
    const backend = urlObj.searchParams.get('backend') || 'uocr';
    const isMineru = backend === 'mineru';
    proxyTo(req, res, isMineru ? MINERU_URL : UOCR_URL, '/file_parse', isMineru);
    return;
  }

  // ---- 代理：重建 PDF 文本层（纯 PDF 加工，透传 UOCR Python 服务） ----
  if (req.method === 'POST' && pathname === '/api/rebuild_text_layer') {
    proxyTo(req, res, UOCR_URL, '/rebuild_text_layer', false);
    return;
  }

  // ---- 健康检查 ----
  if (req.method === 'GET' && pathname === '/api/health') {
    let pending = 2;
    const result = {};
    const done = () => { if (--pending === 0) sendJson(res, 200, result); };
    checkHealth('uocr', UOCR_URL, (ok, data) => { result.uocr = { url: UOCR_URL, ready: ok, detail: data }; done(); });
    checkHealth('mineru', MINERU_URL, (ok, data) => { result.mineru = { url: MINERU_URL, ready: ok, detail: data }; done(); });
    return;
  }

  // ---- tests 原文归档：保存/读取历史快照引用的源文件 ----
  if (req.method === 'POST' && pathname.startsWith('/api/tests/')) {
    const name = decodeURIComponent(pathname.replace('/api/tests/', ''));
    readRawBody(req, (err, data) => {
      if (err) return sendJson(res, 500, { error: '读取上传内容失败' });
      try {
        const ref = saveSourceFile(name, data);
        sendJson(res, 200, { ok: true, ...ref });
      } catch (e) {
        sendJson(res, 400, { error: e.message });
      }
    });
    return;
  }

  if (req.method === 'GET' && pathname.startsWith('/api/tests/')) {
    const name = decodeURIComponent(pathname.replace('/api/tests/', ''));
    const ref = sourceFileRef(name);
    if (!ref || !fs.existsSync(ref.abs)) {
      sendJson(res, 404, { error: '文件不存在' });
      return;
    }
    fs.readFile(ref.abs, (err, data) => {
      if (err) { sendJson(res, 500, { error: '读取失败' }); return; }
      const ext = path.extname(ref.abs).toLowerCase();
      const mime = {
        '.pdf': 'application/pdf',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
        '.bmp': 'image/bmp',
        '.tif': 'image/tiff',
        '.tiff': 'image/tiff',
      }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime, 'Content-Length': data.length });
      res.end(data);
    });
    return;
  }

  // ---- 快照 CRUD ----
  // 列表
  if (req.method === 'GET' && pathname === '/api/snapshots') {
    sendJson(res, 200, listSnapshots());
    return;
  }
  // 取单个
  if (req.method === 'GET' && pathname.startsWith('/api/snapshots/')) {
    const id = decodeURIComponent(pathname.split('/').pop());
    const snap = getSnapshot(id);
    if (snap) sendJson(res, 200, snap);
    else sendJson(res, 404, { error: '快照不存在' });
    return;
  }
  // 保存
  if (req.method === 'POST' && pathname === '/api/snapshots') {
    readJsonBody(req, (err, data) => {
      if (err) return sendJson(res, 400, { error: '无效的 JSON' });
      try {
        const r = saveSnapshot(data);
        sendJson(res, 200, { ok: true, ...r });
      } catch (e) {
        sendJson(res, 500, { error: '保存失败: ' + e.message });
      }
    });
    return;
  }
  // 删除
  if (req.method === 'DELETE' && pathname.startsWith('/api/snapshots/')) {
    const id = decodeURIComponent(pathname.split('/').pop());
    const ok = deleteSnapshot(id);
    sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: '快照不存在' });
    return;
  }

  // ---- test_files 列表（批量解析用） ----
  if (req.method === 'GET' && pathname === '/api/testfiles') {
    sendJson(res, 200, listTestFiles());
    return;
  }

  // ---- test_files 单个文件读取（批量解析时前端取文件内容用） ----
  if (req.method === 'GET' && pathname.startsWith('/api/testfile/')) {
    const name = decodeURIComponent(pathname.replace('/api/testfile/', ''));
    const root = path.resolve(TESTFILES_DIR);
    const filePath = path.resolve(TESTFILES_DIR, path.basename(name));  // basename 防穿越
    if (!filePath.startsWith(root + path.sep) || !fs.existsSync(filePath)) {
      sendJson(res, 404, { error: '文件不存在' }); return;
    }
    fs.readFile(filePath, (err, data) => {
      if (err) { sendJson(res, 500, { error: '读取失败' }); return; }
      const ext = path.extname(filePath).toLowerCase();
      const mime = {
        '.pdf': 'application/pdf',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
        '.bmp': 'image/bmp',
        '.tif': 'image/tiff',
        '.tiff': 'image/tiff',
      }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime, 'Content-Length': data.length });
      res.end(data);
    });
    return;
  }

  // ---- 静态文件托管（含 web/vendor/ 下的库）----
  if (req.method === 'GET') {
    let rel = pathname === '/' ? '/index.html' : pathname;
    rel = rel.replace(/\.\./g, '');
    const filePath = path.join(WEB_DIR, rel);
    if (!filePath.startsWith(WEB_DIR)) {
      res.writeHead(403); res.end('Forbidden'); return;
    }
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found: ' + pathname);
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      // CSS/JS/HTML 禁用启发式缓存：开发期频繁改动，避免浏览器复用旧版本造成「改了没生效」
      const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
      if (ext === '.css' || ext === '.js' || ext === '.html') {
        headers['Cache-Control'] = 'no-cache, must-revalidate';
      }
      res.writeHead(200, headers);
      res.end(data);
    });
    return;
  }

  sendJson(res, 405, { error: 'Method Not Allowed' });
});

server.listen(PORT, () => {
  console.log('========================================================');
  console.log('  Unlimited-OCR file_parse 可视化网页');
  console.log('  打开浏览器访问: http://localhost:' + PORT);
  console.log('--------------------------------------------------------');
  console.log('  后端地址:');
  console.log('    Unlimited-OCR : ' + UOCR_URL);
  console.log('    MinerU        : ' + MINERU_URL);
  console.log('  快照目录: ' + SNAPSHOTS_DIR);
  console.log('  (可用环境变量 UOCR_URL / MINERU_URL / PORT 覆盖)');
  console.log('========================================================');
});
