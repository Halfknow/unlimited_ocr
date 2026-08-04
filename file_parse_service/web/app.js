/* ===== 文档解析效果对比台 —— 前端逻辑（原生JS） ===== */
const $ = (id) => document.getElementById(id);

// 状态
let selectedFile = null;        // 当前选中的单个文件
let selectedFileKind = 'none';   // pdf / image / other
let currentFileMeta = null;      // 当前结果对应的文件元信息（历史快照也会用到）
let selectedSourceRef = null;    // tests/ 下的原文归档引用
let resultMap = {};             // {uocr: data|null, mineru: data|null}
let timeMap = {};               // {uocr: '12.3', mineru: '5.1'}，单位秒
let parseMetrics = {};          // {uocr: {time,page_count,avg_page_time}, mineru: ...}
let activeBackend = 'uocr';     // 当前查看的后端标签
let pdfDoc = null, pdfPageNum = 1, pdfTotalPages = 0;
let pdfRenderToken = 0, pdfPageObserver = null, pdfScrollTicking = false;
let pdfLoadToken = 0;           // PDF 文档加载竞态保护：连续加载时丢弃旧的过期请求
let activePdfHighlight = null;  // {pageNum, bbox, textQuery}
let highlightToken = 0;         // 高亮竞态保护：快速切换命中时丢弃旧的异步文字级绿框
let sourcePreviewMode = 'none'; // none / pdf / image
let sourceImageUrl = null;
let sourceImageUrlObject = false;
let sourceImageLoaded = false;
let historyFileSelect = {};    // {snapshotId: 选中的文件下标}，batch run 多文件下拉用
let currentViewedKey = '';     // 当前已展示的 "快照id::fileIndex"，相同则跳过重复加载（防连点卡死）
let batchResults = {};          // 批量解析结果 {filename: {uocr:{status,data,time}, mineru:{...}}}
let healthMisses = { uocr: 0, mineru: 0 };
let currentAbortController = null;
let currentWorkKind = null;
let backendTimers = {};
let toastTimer = null;
let searchMatches = [];        // [{blockIndex, pageIdx, pageNum, bbox, text}]
let activeSearchIndex = -1;
let activeSearchQuery = '';
let locateEngine = 'textlayer'; // 文字级定位引擎：textlayer/ccl/ink，搜索时可切换对比
let locateDebug = false;        // 调试开关：开启后可视化连通域/墨迹引擎的中间态（字符bbox/行带）
let lastLocateDebug = null;     // 引擎最近一次的调试中间态 {kind, rects[]} 供 addPreciseTextHighlight 渲染
// 重建文本层相关：仅当用户点击「重建文本层」按钮时才触发，把扫描件经 MinerU 解析后写入不可见文本层
let textLayerRebuilt = false;   // 当前预览是否已是重建文本层后的 PDF

// ============ 初始化 ============
window.addEventListener('DOMContentLoaded', () => {
  if (window.pdfjsLib) pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';
  refreshHealth(); setInterval(refreshHealth, 15000);
  loadSnapshots();
  bindUpload(); bindBackendTabs(); bindDataTabs(); bindPdfNav();
  bindParse(); bindCompare(); bindBatch(); bindHistory();
  bindResultSearch();
  bindRebuildTextLayer();
  bindModals();
  $('copy-current').addEventListener('click', copyCurrentView);
  $('cancel-btn').addEventListener('click', cancelCurrentWork);
  $('backend-mode').addEventListener('change', syncModeUi);
  ['start-page', 'end-page'].forEach(id => $(id).addEventListener('input', validatePageRange));
  $('bbox-mode').addEventListener('change', () => {
    if (activePdfHighlight) refreshActiveHighlight();
  });
  $('locate-engine').addEventListener('change', () => {
    locateEngine = $('locate-engine').value;
    if (activePdfHighlight) refreshActiveHighlight();   // 切引擎后立即重算当前命中
  });
  $('locate-debug').addEventListener('change', () => {
    locateDebug = $('locate-debug').checked;
    if (activePdfHighlight) refreshActiveHighlight();   // 切调试后重画
  });
  syncModeUi();
  updateSummary();
});

// ============ 健康检查 ============
async function refreshHealth() {
  try {
    const d = await (await fetch('api/health')).json();
    applyHealthStatus('uocr', 'status-uocr', 'UOCR', d.uocr);
    applyHealthStatus('mineru', 'status-mineru', 'MinerU', d.mineru);
  } catch {
    applyHealthStatus('uocr', 'status-uocr', 'UOCR', { ready: false, transient: true });
    applyHealthStatus('mineru', 'status-mineru', 'MinerU', { ready: false, transient: true });
  }
}
function applyHealthStatus(key, elId, name, info) {
  if (info && info.ready) {
    healthMisses[key] = 0;
    setStatus(elId, name, info);
    return;
  }
  if (isBackendActivelyWorking(key)) {
    healthMisses[key] = 0;
    setStatus(elId, name, {
      ready: true,
      detail: { status: 'busy', busy: true, health_source: 'frontend_active_parse' },
    });
    return;
  }
  healthMisses[key] = (healthMisses[key] || 0) + 1;
  if (healthMisses[key] >= 4) {
    setStatus(elId, name, info || { ready: false });
    return;
  }
  const el = $(elId);
  el.textContent = `${name}: 复核中`;
  el.className = 'status';
  el.title = '健康检查短暂失败，等待下一次复核';
}
function setStatus(elId, name, info) {
  const el = $(elId);
  const detail = (info && info.detail) || {};
  const status = detail.status || '';
  const busy = detail.busy || status === 'busy';
  const transient = detail.transient || detail.stale || status === 'recently_healthy_probe_timeout';
  let label = '离线';
  let cls = 'err';
  if (info && info.ready && busy) {
    label = '忙碌';
    cls = 'busy';
  } else if (info && info.ready && transient) {
    label = '复核中';
    cls = 'busy';
  } else if (info && info.ready) {
    label = '在线';
    cls = 'ok';
  }
  el.textContent = `${name}: ${label}`;
  el.className = 'status ' + cls;
  el.title = detail ? JSON.stringify(detail) : '';
}

function isBackendActivelyWorking(key) {
  if (!currentWorkKind) return false;
  if (currentWorkKind === 'batch' || currentWorkKind === 'concurrency') return true;
  const phase = $('phase-' + key);
  return !!(phase && phase.classList.contains('running'));
}

// ============ 上传 ============
function bindUpload() {
  const dz = $('dropzone'), input = $('file-input');
  dz.addEventListener('click', () => input.click());
  dz.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      input.click();
    }
  });
  input.addEventListener('change', (e) => {
    if (e.target.files.length > 1) toast('当前按单文件测试处理，已选择第一份文件', 'error');
    if (e.target.files[0]) addFile(e.target.files[0]);
  });
  ['dragover','dragenter'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('dragover'); }));
  ['dragleave','drop'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.remove('dragover'); }));
  dz.addEventListener('drop', e => {
    e.preventDefault();
    if (e.dataTransfer.files.length > 1) toast('当前按单文件测试处理，已选择第一份文件', 'error');
    if (e.dataTransfer.files[0]) addFile(e.dataTransfer.files[0]);
  });
}
function addFile(file) {
  cancelCurrentWork(true);
  selectedFile = file;
  selectedFileKind = getFileKind(file);
  currentFileMeta = { name: file.name, size: file.size, kind: selectedFileKind };
  selectedSourceRef = null;
  resetResultsForNewFile();
  $('file-name-display').textContent = file.name;
  $('parse-btn').disabled = false;
  if (selectedFileKind === 'pdf') loadPdfPreview(file);
  else if (selectedFileKind === 'image') loadImagePreview(file);
  else {
    clearPdfPreview();
    $('pdf-viewer').innerHTML = '<span class="placeholder">该文件类型暂不支持原文预览</span>';
    $('pdf-page-info').textContent = '无预览';
  }
  updateRebuildTlButton();
  updateSummary();
}

function getFileKind(file) {
  const name = (file && file.name || '').toLowerCase();
  if (name.endsWith('.pdf') || file.type === 'application/pdf') return 'pdf';
  if (/\.(png|jpe?g|webp|bmp|gif|tiff?)$/i.test(name) || (file.type || '').startsWith('image/')) return 'image';
  return 'other';
}

function resetResultsForNewFile() {
  resultMap = {};
  timeMap = {};
  currentViewedKey = '';        // 切换新文件，清空历史查看去重标记，允许重新点历史快照
  parseMetrics = {};
  parseMetrics = {};
  activeBackend = 'uocr';
  selectedSourceRef = null;
  clearSearchState({ clearInput: true });
  $('uocr-time').textContent = '';
  $('mineru-time').textContent = '';
  $('compare-btn').disabled = true;
  $('save-snap-btn').disabled = true;
  $('md-output').innerHTML = '<p class="placeholder">解析结果将在此显示</p>';
  $('cl-output').textContent = '等待解析结果';
  $('json-output').textContent = '等待解析结果';
  clearLocatorHint();
  document.querySelectorAll('.btab').forEach(t => {
    t.style.display = '';
    t.classList.toggle('active', t.dataset.backend === 'uocr');
  });
  setFlowPhase('uocr', 'idle');
  setFlowPhase('mineru', 'idle');
  syncModeUi();
}

// ============ 后端标签 / 数据标签切换 ============
function bindBackendTabs() {
  document.querySelectorAll('.btab').forEach(tab =>
    tab.addEventListener('click', () => {
      document.querySelectorAll('.btab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      activeBackend = tab.dataset.backend;
      renderCurrentBackend();
    })
  );
}
function bindDataTabs() {
  document.querySelectorAll('.dtab').forEach(tab =>
    tab.addEventListener('click', () => {
      activateDataView(tab.dataset.data);
    })
  );
}

function activateDataView(key) {
  document.querySelectorAll('.dtab').forEach(t => t.classList.toggle('active', t.dataset.data === key));
  ['md','cl','json'].forEach(k => {
    const v = $('view-' + k);
    if (v) v.classList.toggle('active', k === key);
  });
}

// ============ 解析（核心：双后端顺序执行） ============
function bindParse() { $('parse-btn').addEventListener('click', startParse); }

async function startParse() {
  if (!selectedFile) return;
  const pageConfig = validatePageRange();
  if (!pageConfig.ok) { toast(pageConfig.message, 'error'); return; }
  const mode = $('backend-mode').value;
  const targets = mode === 'both' ? ['uocr','mineru'] : [mode];
  resultMap = {}; timeMap = {}; parseMetrics = {};
  clearBackendTimers();

  // 重置时间标签
  $('uocr-time').textContent = ''; $('mineru-time').textContent = '';
  setFlowPhase('uocr', 'idle');
  setFlowPhase('mineru', 'idle');
  // 显示哪些后端标签
  document.querySelectorAll('.btab').forEach(t => {
    t.style.display = targets.includes(t.dataset.backend) ? '' : 'none';
    t.classList.toggle('active', t.dataset.backend === targets[0]);
  });
  activeBackend = targets[0];
  const controller = new AbortController();
  currentAbortController = controller;
  currentWorkKind = 'parse';
  setWorkBusy(true, '解析中');
  $('compare-btn').disabled = true;
  $('save-snap-btn').disabled = true;
  $('md-output').innerHTML = '<p class="placeholder parse-progress"><span class="spin">↻</span> 准备解析...</p>';
  $('cl-output').textContent = '解析中...';
  $('json-output').textContent = '解析中...';
  clearLocatorHint();

  let canceled = false;
  for (const b of targets) {
    if (controller.signal.aborted) { canceled = true; break; }
    if (b === 'mineru' && mode === 'both' && !resultMap.uocr) {
      $('mineru-time').textContent = '未执行';
      setFlowPhase('mineru', 'fail');
      toast('UOCR 未成功，已跳过 MinerU Pipeline', 'error');
      break;
    }
    setFlowPhase(b, 'running');
    startBackendTimer(b);
    try {
      const {data, time, pageCount, avgPageTime} = await parseOne(b, selectedFile, controller.signal, pageConfig);
      resultMap[b] = data; timeMap[b] = time;
      parseMetrics[b] = { time, page_count: pageCount, avg_page_time: avgPageTime };
      stopBackendTimer(b);
      $(b + '-time').textContent = time + 's';
      setFlowPhase(b, 'done');
      if (b === activeBackend || !resultMap[activeBackend]) {
        activeBackend = b;
        document.querySelectorAll('.btab').forEach(t => t.classList.toggle('active', t.dataset.backend === b));
      }
      renderCurrentBackend();
    } catch(e) {
      stopBackendTimer(b);
      if (isAbortError(e) || controller.signal.aborted) {
        canceled = true;
        $(b + '-time').textContent = '已取消';
        setFlowPhase(b, 'idle');
        break;
      }
      resultMap[b] = null; timeMap[b] = null;
      delete parseMetrics[b];
      $(b + '-time').textContent = '失败';
      setFlowPhase(b, 'fail');
      toast(`${backendLabel(b)} 解析失败: ${errorText(e)}`, 'error');
    }
  }

  clearBackendTimers();
  if (currentAbortController === controller) currentAbortController = null;
  currentWorkKind = null;
  setWorkBusy(false);
  const validCount = targets.filter(b => resultMap[b]).length;
  if (canceled) {
    toast('已取消当前解析等待', 'error');
  } else if (validCount >= 1) {
    $('compare-btn').disabled = validCount < 2;  // 单后端或部分失败无对比
    $('save-snap-btn').disabled = false;
    await saveCurrentRunSnapshot({ silent: true, kind: 'single' });
    toast('解析完成', 'success');
  }
  updateSummary();
}

async function parseOne(backend, file, signal, pageConfig) {
  const fd = new FormData();
  fd.append('files', file);
  if (selectedFileKind === 'pdf') {
    fd.append('start_page_id', String(pageConfig.start));
    if (pageConfig.end !== null) fd.append('end_page_id', String(pageConfig.end));
  } else {
    fd.append('start_page_id', '0');
  }
  if (backend === 'mineru') {
    fd.append('backend', 'pipeline');
    fd.append('parse_method', 'auto');
    // 重建文本层需要 middle_json 的精确 bbox，顺带取回（Pipeline 后端本就生成）
    fd.append('return_middle_json', 'true');
  }
  fd.append('return_md', 'true');
  fd.append('return_content_list', 'true');
  fd.append('return_images', 'true');
  fd.append('return_model_output', 'true');
  const t0 = performance.now();
  const r = await fetch(`api/parse?backend=${backend}`, { method: 'POST', body: fd, signal });
  if (!r.ok) {
    const err = await r.json().catch(() => ({ detail: r.statusText }));
    throw new Error(errorText(err.detail || err.error || `HTTP ${r.status}`));
  }
  const data = await r.json();
  const elapsed = (performance.now() - t0) / 1000;
  const pageCount = resolveParsedPageCount(selectedFileKind, pageConfig, pdfTotalPages, data);
  return {
    data,
    time: elapsed.toFixed(1),
    pageCount,
    avgPageTime: calcAvgPageTime(elapsed, pageCount),
  };
}

function resolveParsedPageCount(kind, pageConfig, totalPages, data) {
  if (kind === 'image') return 1;
  if (kind === 'pdf') {
    const rangeCount = pageCountFromRange(pageConfig, totalPages);
    if (rangeCount) return rangeCount;
  }
  return inferPageCountFromResult(data);
}

function pageCountFromRange(pageConfig, totalPages) {
  const total = Number(totalPages);
  if (!Number.isFinite(total) || total <= 0) return null;
  const start = Math.max(0, Number(pageConfig && pageConfig.start) || 0);
  const last = pageConfig && pageConfig.end !== null && pageConfig.end !== undefined
    ? Math.min(Number(pageConfig.end), total - 1)
    : total - 1;
  if (!Number.isFinite(last) || last < start) return 1;
  return Math.max(1, last - start + 1);
}

function inferPageCountFromResult(data) {
  const parts = data && data.results && Object.values(data.results)[0];
  const blocks = Array.isArray(parts && parts.content_list) ? parts.content_list : [];
  const pages = blocks
    .map(b => Number(b && b.page_idx))
    .filter(Number.isFinite);
  if (!pages.length) return 1;
  return Math.max(1, Math.max(...pages) - Math.min(...pages) + 1);
}

function calcAvgPageTime(seconds, pageCount) {
  const total = Number(seconds);
  const pages = Math.max(1, Number(pageCount) || 1);
  if (!Number.isFinite(total)) return null;
  return (total / pages).toFixed(2);
}

function validatePageRange() {
  const startEl = $('start-page');
  const endEl = $('end-page');
  const startRaw = startEl.value.trim();
  const endRaw = endEl.value.trim();
  const start = startRaw === '' ? 0 : Number(startRaw);
  const end = endRaw === '' ? null : Number(endRaw);
  let message = '';
  const invalidStart = !Number.isInteger(start) || start < 0;
  const invalidEnd = end !== null && (!Number.isInteger(end) || end < 0 || end < start);
  startEl.classList.toggle('invalid', invalidStart);
  endEl.classList.toggle('invalid', invalidEnd);
  if (invalidStart) message = '起始页必须是大于等于 0 的整数';
  else if (invalidEnd) message = '结束页必须是大于等于起始页的整数';
  return { ok: !invalidStart && !invalidEnd, start, end, message };
}

function setWorkBusy(isBusy, label) {
  $('parse-btn').disabled = isBusy || !selectedFile;
  $('parse-btn').textContent = isBusy ? (label || '处理中') : '解析';
  $('cancel-btn').disabled = !isBusy;
  $('backend-mode').disabled = isBusy;
  $('batch-btn').disabled = isBusy;
  $('batch-run').disabled = isBusy;
  $('concurrency-run').disabled = isBusy;
  // 解析过程不阻塞重建（重建是独立流程），但批量/并发时禁用避免抢资源
  updateRebuildTlButton();
}

function cancelCurrentWork(silent) {
  if (!currentAbortController) return;
  currentAbortController.abort();
  clearBackendTimers();
  if (!silent) toast('正在取消当前任务', 'error');
}

function startBackendTimer(backend) {
  stopBackendTimer(backend);
  const startedAt = performance.now();
  const el = $(backend + '-time');
  // 同时在 Markdown 主区域显示实时耗时进度，避免长任务盲等。
  // 仅在当前 activeBackend 与本后端一致、且 md-output 仍是「解析中」占位时更新，
  // 避免覆盖已渲染的真实结果。
  const tick = () => {
    const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
    el.textContent = seconds + 's';
    if (backend === activeBackend) updateParseProgress(backend, seconds);
  };
  tick();
  backendTimers[backend] = setInterval(tick, 500);
}

function updateParseProgress(backend, seconds) {
  const box = $('md-output');
  if (!box) return;
  // 只更新我们自己的进度占位，不覆盖已渲染结果
  const holder = box.querySelector('.parse-progress');
  if (!holder) return;
  holder.innerHTML = `<span class="spin">↻</span> ${backendLabel(backend)} 解析中 · 已耗时 ${seconds}s`;
}

function stopBackendTimer(backend) {
  if (backendTimers[backend]) clearInterval(backendTimers[backend]);
  delete backendTimers[backend];
}

function clearBackendTimers() {
  Object.keys(backendTimers).forEach(stopBackendTimer);
}

function isAbortError(e) {
  return e && (e.name === 'AbortError' || /abort|cancel/i.test(e.message || ''));
}

function errorText(err) {
  if (!err) return '未知错误';
  if (typeof err === 'string') return err;
  if (err.message) return err.message;
  if (err.detail) return errorText(err.detail);
  if (err.error) return errorText(err.error);
  try { return JSON.stringify(err); } catch { return String(err); }
}

function backendLabel(backend) {
  return backend === 'mineru' ? 'MinerU Pipeline' : 'UOCR';
}

function syncModeUi() {
  const mode = $('backend-mode').value;
  $('phase-uocr').classList.toggle('inactive', mode === 'mineru');
  $('phase-mineru').classList.toggle('inactive', mode === 'uocr');
  updateSummary();
}

function setFlowPhase(backend, phase) {
  const el = $('phase-' + backend);
  if (!el) return;
  el.classList.remove('idle', 'running', 'done', 'fail');
  el.classList.add(phase);
}

// ============ 渲染当前后端结果 ============
function renderCurrentBackend() {
  const data = resultMap[activeBackend];
  const boxMd = $('md-output'), boxCl = $('cl-output'), boxJson = $('json-output');
  if (!data) {
    boxMd.innerHTML = '<p class="placeholder" style="color:#ef4444;">该后端解析失败或未执行</p>';
    boxCl.textContent = '';
    boxJson.textContent = '';
    clearLocatorHint();
    clearSearchState({ clearInput: false });
    updateSummary();
    return;
  }
  const parts = getCurrentParts();
  // markdown：清空容器后构建 DOM（直接 append 节点，保留事件监听器，不用 innerHTML 序列化）
  boxMd.innerHTML = '';
  if (parts.content_list && parts.content_list.length) {
    buildBlocksInto(boxMd, parts.content_list, parts.images);
  } else if (parts.md_content) {
    boxMd.innerHTML = renderPlainMd(parts.md_content, parts.images);
  } else {
    boxMd.innerHTML = '<p class="placeholder">无内容</p>';
  }
  boxCl.textContent = parts.content_list ? JSON.stringify(parts.content_list, null, 2) : '无 content_list';
  boxJson.textContent = JSON.stringify(data, null, 2);
  clearLocatorHint();
  refreshSearchForRenderedResult();
  updateSummary();
}

function getCurrentParts() {
  const data = resultMap[activeBackend];
  return (data && data.results && Object.values(data.results)[0]) || {};
}

// 当前后端结果的额外信息：页数 + 耗时（从 parseMetrics 取），用于 metric-result 展示
function resultExtraInfo() {
  const m = parseMetrics[activeBackend];
  if (!m) return '';
  const parts = [];
  if (m.page_count) parts.push(`${m.page_count}页`);
  if (m.time) parts.push(`${m.time}s`);
  return parts.length ? ' · ' + parts.join(' · ') : '';
}

function updateSummary() {
  const meta = selectedFile || currentFileMeta;
  const fileText = meta ? `${meta.name} · ${formatSize(meta.size)}` : '未选择';
  $('metric-file').textContent = fileText;
  const parts = getCurrentParts();
  const cl = Array.isArray(parts.content_list) ? parts.content_list : [];
  const mdLen = (parts.md_content || '').length;
  const locatable = cl.filter(b => b.page_idx !== undefined && b.page_idx !== null && getBlockBbox(b)).length;
  const imageCount = cl.filter(b => ['image', 'chart'].includes(b.type) || b.img_path).length;
  const tableCount = cl.filter(b => b.type === 'table').length;
  $('metric-result').textContent = cl.length || mdLen
    ? `${backendLabel(activeBackend)} · ${cl.length} 块${resultExtraInfo()}`
    : '等待解析';
  $('metric-loc').textContent = cl.length
    ? `${locatable} / ${cl.length} · 图 ${imageCount} · 表 ${tableCount}`
    : '0 / 0';
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return '-';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)}MB`;
}

// 直接把 content_list 块构建进容器（每块可点击定位 PDF），保留 addEventListener
function buildBlocksInto(container, blocks, images) {
  // 标题行容器：把标题与紧随其后的同页内容收拢，视觉更紧凑
  blocks.forEach((blk, idx) => {
    const pageIdx = (blk.page_idx !== undefined && blk.page_idx !== null) ? blk.page_idx : null;
    const bbox = getBlockBbox(blk);
    const div = document.createElement('div');
    div.className = 'md-block';
    div.__blockData = blk;
    div.__blockIndex = idx;
    div.dataset.blockIndex = String(idx);
    div.dataset.type = blk.type || 'text';
    if (pageIdx !== null) {
      div.dataset.page = pageIdx;
      if (bbox) div.dataset.bbox = bbox.join(',');
      div.title = bbox
        ? `点击定位并高亮 PDF 第 ${pageIdx + 1} 页对应区域`
        : `点击定位到 PDF 第 ${pageIdx + 1} 页`;
      // 主点击：跳页 + 高亮反馈
      div.addEventListener('click', (ev) => {
        // 链接保留原本行为；图片、表格等内容都参与 PDF 定位。
        if (ev.target.closest('a')) return;
        gotoPdfPage(pageIdx, div, bbox);
      });
    } else {
      div.classList.add('no-loc');
      div.title = '该块无页码信息，无法定位';
    }
    const inner = document.createElement('div');
    inner.className = 'md-block-inner';
    inner.innerHTML = renderBlockInner(blk, images);
    div.appendChild(inner);
    // 类型标签（英文原 type，如 text/image/table/equation/list/chart）。
    // type=text 且带 text_level 时，实际是标题（parser 把模型 title 转成 text+text_level），
    // 显示成 title·L{level} 以区分标题层级与正文段落。
    const rawType = blk.type || 'text';
    const level = blk.text_level;
    const isTitle = rawType === 'text' && level;
    const typeTag = document.createElement('span');
    typeTag.className = 'type-tag type-' + (isTitle ? 'title' : rawType);
    typeTag.textContent = isTitle ? `title·L${level}` : rawType;
    div.appendChild(typeTag);
    // 页码标签
    if (pageIdx !== null) {
      const tag = document.createElement('span');
      tag.className = 'pg-tag';
      tag.textContent = 'P' + (pageIdx + 1);
      div.appendChild(tag);
    }
    container.appendChild(div);
  });
}

// ============ content_list 搜索与联动定位 ============
function bindResultSearch() {
  const form = $('result-search-form');
  const input = $('result-search-input');
  if (!form || !input) return;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    runResultSearch(1);
  });
  $('result-search-prev').addEventListener('click', () => runResultSearch(-1));
  $('result-search-next').addEventListener('click', () => runResultSearch(1));
  input.addEventListener('input', () => {
    if (!input.value.trim()) clearSearchState({ clearInput: false });
  });
}

function runResultSearch(step) {
  try {
    const input = $('result-search-input');
    const query = input ? input.value.trim() : '';
    if (!query) {
      clearSearchState({ clearInput: false });
      return;
    }

    const sameQuery = query === activeSearchQuery && searchMatches.length > 0;
    if (!sameQuery) applySearchQuery(query, { focus: false });

    if (!searchMatches.length) {
      updateSearchCount();
      toast('未在当前 content_list 中找到匹配内容', 'error');
      return;
    }

    const next = sameQuery
      ? wrapSearchIndex(activeSearchIndex + step)
      : (step < 0 ? searchMatches.length - 1 : 0);
    focusSearchMatch(next);
  } catch (e) {
    console.error('搜索定位失败:', e);
    updateSearchCount();
    toast('搜索定位失败，页面状态已保留', 'error');
  }
}

function refreshSearchForRenderedResult() {
  const input = $('result-search-input');
  const query = input ? input.value.trim() : '';
  if (!query) {
    clearSearchMarks();
    updateSearchCount();
    return;
  }
  applySearchQuery(query, { focus: false });
}

function applySearchQuery(query, options = {}) {
  activeSearchQuery = query;
  activeSearchIndex = -1;
  searchMatches = buildSearchMatches(query);
  renderSearchMarks();
  updateSearchCount();
  // 给已渲染的 PDF 页补画全局橘黄框（命中块跨页稳定可见）
  refreshAllSearchRects();
  if (options.focus && searchMatches.length) focusSearchMatch(0);
}

function buildSearchMatches(query) {
  const needle = normalizeSearchText(query);
  const parts = getCurrentParts();
  const blocks = Array.isArray(parts.content_list) ? parts.content_list : [];
  if (!needle || !blocks.length) return [];
  return blocks.map((blk, blockIndex) => {
    const text = getBlockSearchText(blk);
    if (!normalizeSearchText(text).includes(needle)) return null;
    const pageIdx = blk.page_idx !== undefined && blk.page_idx !== null ? Number(blk.page_idx) : null;
    return {
      blockIndex,
      pageIdx,
      pageNum: Number.isFinite(pageIdx) ? pageIdx + 1 : null,
      bbox: getBlockBbox(blk),
      text,
    };
  }).filter(Boolean);
}

function getBlockSearchText(blk) {
  if (!blk) return '';
  const pieces = [blockLabel(blk), blk.type];
  addSearchPiece(pieces, blk.text);
  addSearchPiece(pieces, blk.content);
  addSearchPiece(pieces, stripHtml(blk.table_body || blk.html));
  addSearchPiece(pieces, blk.latex);
  addSearchPiece(pieces, blk.img_path);
  addSearchPiece(pieces, blk.image_caption);
  addSearchPiece(pieces, blk.chart_caption);
  addSearchPiece(pieces, blk.caption);
  addSearchPiece(pieces, blk.list_items);
  addSearchPiece(pieces, blk.table_caption);
  return pieces.filter(Boolean).join(' ');
}

function addSearchPiece(pieces, value) {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    value.forEach(v => addSearchPiece(pieces, v));
    return;
  }
  if (typeof value === 'object') {
    Object.values(value).forEach(v => addSearchPiece(pieces, v));
    return;
  }
  const text = String(value).trim();
  if (text) pieces.push(text);
}

function normalizeSearchText(text) {
  return String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function stripHtml(html) {
  if (!html) return '';
  const tpl = document.createElement('template');
  tpl.innerHTML = String(html);
  return tpl.content.textContent || '';
}

function focusSearchMatch(index) {
  if (!searchMatches.length) return;
  activeSearchIndex = wrapSearchIndex(index);
  renderSearchMarks();
  updateSearchCount();
  activateDataView('md');

  const match = searchMatches[activeSearchIndex];
  const blockEl = document.querySelector(`.md-block[data-block-index="${match.blockIndex}"]`);
  if (!blockEl) return;
  markActiveMdBlock(blockEl);
  scrollElementIntoContainer(blockEl, $('view-md'), 42);
  if (match.pageIdx !== null && Number.isFinite(match.pageIdx)) {
    gotoPdfPage(match.pageIdx, blockEl, match.bbox, { textQuery: activeSearchQuery, matchText: match.text })
      .catch((e) => {
        console.error('搜索画布定位失败:', e);
        toast('已定位 Markdown，画布高亮失败', 'error');
      });
  } else {
    toast('该命中块缺少 page_idx，无法联动画布', 'error');
  }
}

function wrapSearchIndex(index) {
  if (!searchMatches.length) return -1;
  return (index + searchMatches.length) % searchMatches.length;
}

function renderSearchMarks() {
  clearSearchMarks();
  searchMatches.forEach((match, idx) => {
    const el = document.querySelector(`.md-block[data-block-index="${match.blockIndex}"]`);
    if (!el) return;
    el.classList.add('search-hit');
    if (idx === activeSearchIndex) el.classList.add('search-current');
  });
}

function clearSearchMarks() {
  document.querySelectorAll('.md-block.search-hit, .md-block.search-current').forEach(el => {
    el.classList.remove('search-hit', 'search-current');
  });
}

function clearSearchState(options = {}) {
  searchMatches = [];
  activeSearchIndex = -1;
  activeSearchQuery = '';
  clearSearchMarks();
  updateSearchCount();
  // 清空搜索时移除所有 PDF 高亮（橘黄框 + 当前蓝框/绿框）
  clearPdfHighlights();
  activePdfHighlight = null;
  refreshAllSearchRects();
  if (options.clearInput) {
    const input = $('result-search-input');
    if (input) input.value = '';
  }
}

function updateSearchCount() {
  const el = $('search-count');
  if (!el) return;
  if (!activeSearchQuery) {
    el.textContent = '未搜索';
    el.className = 'search-count';
    return;
  }
  const current = activeSearchIndex >= 0 ? activeSearchIndex + 1 : 0;
  el.textContent = `${current} / ${searchMatches.length}`;
  el.className = 'search-count ' + (searchMatches.length ? 'ok' : 'empty');
}

function markActiveMdBlock(blockEl) {
  document.querySelectorAll('.md-block.located-current').forEach(el => el.classList.remove('located-current'));
  if (blockEl) blockEl.classList.add('located-current');
}

function scrollElementIntoContainer(el, container, offset = 0) {
  if (!el || !container) return;
  const containerRect = container.getBoundingClientRect();
  const elRect = el.getBoundingClientRect();
  const target = container.scrollTop + elRect.top - containerRect.top - offset;
  container.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
}

// 取指定页的命中块列表。excludeIndex 提供时排除该 block（当前命中走蓝框，不画橘黄）。
function getSearchPageMatches(pageNum, excludeIndex) {
  if (!activeSearchQuery || !searchMatches.length) return [];
  return searchMatches.filter(match =>
    match.pageNum === pageNum &&
    match.bbox &&
    match.blockIndex !== excludeIndex
  );
}

// 给一个已渲染的 PDF 页画该页所有命中块的橘黄框（全局命中标记，跨页稳定可见）。
// excludeIndex 提供时排除该 block（当前命中用蓝框突出，不与橘黄重叠）。
// 每次调用先清掉该页旧的 pdf-search-rect，避免重复堆积。
function renderAllSearchRects(pageBox, excludeIndex = null) {
  if (!pageBox) return;
  const layer = pageBox.querySelector('.pdf-highlight-layer');
  const stage = pageBox.querySelector('.pdf-canvas-stage');
  if (!layer || !stage) return;
  layer.querySelectorAll('.pdf-search-rect').forEach(el => el.remove());
  if (!activeSearchQuery) return;
  const pageNum = Number(pageBox.dataset.page) || 1;
  getSearchPageMatches(pageNum, excludeIndex).forEach(match => {
    const norm = normalizePdfBbox(match.bbox, stage);
    if (!norm) return;
    const rect = document.createElement('div');
    rect.className = 'pdf-selection-rect pdf-search-rect';
    rect.style.left = `${norm.x0 * 100}%`;
    rect.style.top = `${norm.y0 * 100}%`;
    rect.style.width = `${(norm.x1 - norm.x0) * 100}%`;
    rect.style.height = `${(norm.y1 - norm.y0) * 100}%`;
    layer.appendChild(rect);
  });
}

// 给所有已渲染的 PDF 页补画橘黄框（搜索触发/切换命中时调用，覆盖懒加载已渲染的页）。
// excludePageNum 指定时跳过该页（该页已由调用方单独处理）。
function refreshAllSearchRects(excludePageNum) {
  document.querySelectorAll('.pdf-page[data-rendered="true"]').forEach(pageBox => {
    const num = Number(pageBox.dataset.page);
    if (excludePageNum && num === excludePageNum) return;  // 该页已由调用方处理
    const isCurrent = activePdfHighlight && num === activePdfHighlight.pageNum;
    // 当前命中页：排除当前命中块（它走蓝框）；其它页：全画
    const excludeIdx = isCurrent && activePdfHighlight.sourceIndex != null
      ? activePdfHighlight.sourceIndex : null;
    renderAllSearchRects(pageBox, excludeIdx);
  });
}

function appendSearchRects(layer, stage, pageNum, sourceIndex) {
  getSearchPageMatches(pageNum, sourceIndex).forEach(match => {
    const norm = normalizePdfBbox(match.bbox, stage);
    if (!norm) return;
    const rect = document.createElement('div');
    rect.className = 'pdf-selection-rect pdf-search-rect';
    rect.style.left = `${norm.x0 * 100}%`;
    rect.style.top = `${norm.y0 * 100}%`;
    rect.style.width = `${(norm.x1 - norm.x0) * 100}%`;
    rect.style.height = `${(norm.y1 - norm.y0) * 100}%`;
    layer.appendChild(rect);
  });
}

function getBlockBbox(blk) {
  if (!blk) return null;
  const candidates = [
    blk.bbox,
    blk.image_bbox,
    blk.img_bbox,
    blk.table_bbox,
    blk.block_bbox,
    blk.layout_bbox,
    blk.rect,
    blk.position,
  ];
  for (const candidate of candidates) {
    const bbox = normalizeBlockBbox(candidate);
    if (bbox) return bbox;
  }
  return null;
}

function normalizeBlockBbox(candidate) {
  if (!candidate) return null;
  let bbox = null;
  if (Array.isArray(candidate)) {
    bbox = candidate.slice(0, 4).map(Number);
  } else if (typeof candidate === 'object') {
    if (Array.isArray(candidate.bbox)) return normalizeBlockBbox(candidate.bbox);
    const x0 = candidate.x0 ?? candidate.x_0 ?? candidate.left ?? candidate.l ?? candidate.x;
    const y0 = candidate.y0 ?? candidate.y_0 ?? candidate.top ?? candidate.t ?? candidate.y;
    const x1 = candidate.x1 ?? candidate.x_1 ?? candidate.right ?? candidate.r;
    const y1 = candidate.y1 ?? candidate.y_1 ?? candidate.bottom ?? candidate.b;
    const width = candidate.width ?? candidate.w;
    const height = candidate.height ?? candidate.h;
    if (x0 !== undefined && y0 !== undefined && x1 !== undefined && y1 !== undefined) {
      bbox = [x0, y0, x1, y1].map(Number);
    } else if (x0 !== undefined && y0 !== undefined && width !== undefined && height !== undefined) {
      bbox = [Number(x0), Number(y0), Number(x0) + Number(width), Number(y0) + Number(height)];
    }
  }
  if (!bbox || bbox.length < 4 || bbox.some(v => !Number.isFinite(v))) return null;
  const [x0, y0, x1, y1] = bbox;
  if (x1 <= x0 || y1 <= y0) return null;
  const maxAbs = Math.max(...bbox.map(v => Math.abs(v)));
  const minSpan = maxAbs <= 1 ? 0.001 : 1;
  if (Math.abs(x1 - x0) < minSpan || Math.abs(y1 - y0) < minSpan) return null;
  return bbox.slice(0, 4);
}

function renderBlockInner(blk, images) {
  const t = blk.type || 'text';
  let html = '';
  if (t === 'text' && blk.text_level) html = `<h${Math.min(blk.text_level,4)}>${escapeHtml(blk.text||'')}</h${Math.min(blk.text_level,4)}>`;
  else if (t === 'text') html = `<p>${inlineMd(escapeHtml(blk.text||''))}</p>`;
  else if (t === 'equation') html = `<p><code>$$${escapeHtml(blk.text||'')}$$</code></p>`;
  else if (t === 'table') html = blk.table_body ? sanitizeHtml(blk.table_body) : (blk.img_path ? `<img class="md-image" src="${escapeAttr(imgUri(blk.img_path,images))}" alt="表格图片"/>` : '');
  else if (t === 'list') html = '<ul>' + (blk.list_items||[]).map(i => `<li>${escapeHtml(i)}</li>`).join('') + '</ul>';
  else if (t === 'image' || t === 'chart') html = renderImageBlock(blk, images, t);
  else html = `<p>${escapeHtml(blk.text||'')}</p>`;
  return html;
}

function renderImageBlock(blk, images, type) {
  const captions = blk.image_caption || blk.chart_caption || blk.caption || [];
  const captionText = Array.isArray(captions) ? captions.filter(Boolean).join(' ') : String(captions || '');
  const src = blk.img_path ? imgUri(blk.img_path, images) : '';
  const media = src
    ? `<img class="md-image" src="${escapeAttr(src)}" alt="${escapeAttr(captionText || (type === 'chart' ? '图表' : '图片'))}"/>`
    : `<div class="md-image-placeholder">${type === 'chart' ? '图表区域' : '图片区域'}</div>`;
  const caption = captionText ? `<figcaption>${escapeHtml(captionText)}</figcaption>` : '';
  return `<figure class="md-figure">${media}${caption}</figure>`;
}

function sanitizeHtml(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = String(html || '');
  tpl.content.querySelectorAll('script, style, iframe, object, embed').forEach(el => el.remove());
  tpl.content.querySelectorAll('*').forEach(el => {
    Array.from(el.attributes).forEach(attr => {
      const name = attr.name.toLowerCase();
      const value = String(attr.value || '').trim().toLowerCase();
      if (name.startsWith('on') || name === 'srcdoc' || ((name === 'href' || name === 'src') && value.startsWith('javascript:'))) {
        el.removeAttribute(attr.name);
      }
    });
  });
  return tpl.innerHTML;
}

function imgUri(path, images) {
  if (!images || !path) return path || '';
  const name = path.split('/').pop();
  return images[path] || images[name] || path;
}
function inlineMd(s) { return s; }  // 行内暂不渲染markdown语法（已在块级处理）

function renderPlainMd(md, images) {
  let text = md || '';
  if (images) for (const [n,u] of Object.entries(images)) { text = text.split(`](${n})`).join(`](${u})`); text = text.split(`](images/${n})`).join(`](${u})`); }
  const lines = text.split('\n'); const html = []; let inCode=false, buf=[];
  for (let line of lines) {
    if (line.trim().startsWith('```')) { if(inCode){html.push(`<pre><code>${escapeHtml(buf.join('\n'))}</code></pre>`);buf=[];inCode=false;}else inCode=true; continue; }
    if (inCode){buf.push(line);continue;}
    const imageMatch = line.trim().match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
    if (imageMatch) {
      const alt = imageMatch[1] || '图片';
      const src = imgUri(imageMatch[2], images);
      html.push(`<figure class="md-figure"><img class="md-image" src="${escapeAttr(src)}" alt="${escapeAttr(alt)}"/></figure>`);
      continue;
    }
    if (/<table[\s>]/i.test(line)){html.push(sanitizeHtml(line));continue;}
    const e = escapeHtmlInline(line);
    const m = e.match(/^(#{1,6})\s+(.*)$/);
    if(m){const l=Math.min(m[1].length,4);html.push(`<h${l}>${m[2]}</h${l}>`);continue;}
    if(/^\s*([-*+]|\d+[.)])\s+/.test(line)){html.push(`<li>${e.replace(/^\s*([-*+]|\d+[.)])\s+/,'')}</li>`);continue;}
    if(line.trim()===''){html.push('');continue;}
    html.push(`<p>${e}</p>`);
  }
  if(inCode&&buf.length)html.push(`<pre><code>${escapeHtml(buf.join('\n'))}</code></pre>`);
  return html.join('\n').replace(/(<li>[\s\S]*?<\/li>)/g,m=>`<ul>${m}</ul>`).replace(/<\/ul>\s*<ul>/g,'');
}

// ============ PDF 预览与跳转 ============
async function loadPdfPreview(file) {
  const token = ++pdfLoadToken;    // 竞态保护
  clearPdfPreview();
  sourcePreviewMode = 'pdf';
  $('preview-title').textContent = 'PDF 原文';
  $('pdf-viewer').classList.add('continuous');
  $('pdf-viewer').innerHTML = '<span class="placeholder">正在加载 PDF...</span>';
  try {
    const buf = await file.arrayBuffer();
    if (token !== pdfLoadToken) return;
    const doc = await pdfjsLib.getDocument({ data: buf }).promise;
    if (token !== pdfLoadToken) { if (doc.destroy) doc.destroy(); return; }
    pdfDoc = doc;
    pdfTotalPages = pdfDoc.numPages; pdfPageNum = 1;
    await renderPdfContinuous();
    updateRebuildTlButton();
  } catch(e) {
    if (token !== pdfLoadToken) return;
    $('pdf-viewer').innerHTML = `<span class="placeholder" style="color:#ef4444;">PDF加载失败: ${escapeHtml(errorText(e))}</span>`;
  }
}

async function loadPdfPreviewFromUrl(url, name) {
  const token = ++pdfLoadToken;    // 竞态保护：连续点击多篇时，丢弃过期请求的渲染
  clearPdfPreview();
  sourcePreviewMode = 'pdf';
  $('preview-title').textContent = name ? `PDF 原文 · ${name}` : 'PDF 原文';
  $('pdf-viewer').classList.add('continuous');
  $('pdf-viewer').innerHTML = '<span class="placeholder">正在加载历史 PDF...</span>';
  try {
    const resp = await fetch(url);
    if (token !== pdfLoadToken) return;   // 已有更新的加载请求，丢弃本次
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const buf = await resp.arrayBuffer();
    if (token !== pdfLoadToken) return;
    const doc = await pdfjsLib.getDocument({ data: buf }).promise;
    if (token !== pdfLoadToken) { if (doc.destroy) doc.destroy(); return; }  // 过期，释放并丢弃
    pdfDoc = doc;
    pdfTotalPages = pdfDoc.numPages; pdfPageNum = 1;
    await renderPdfContinuous();
    updateRebuildTlButton();   // PDF 加载完成后启用「重建文本层」按钮（历史快照也走这里）
  } catch(e) {
    if (token !== pdfLoadToken) return;   // 过期错误也忽略
    $('pdf-viewer').innerHTML = `<span class="placeholder" style="color:#ef4444;">历史 PDF 加载失败: ${escapeHtml(errorText(e))}</span>`;
  }
}

function loadImagePreview(file) {
  clearPdfPreview();
  sourcePreviewMode = 'image';
  sourceImageLoaded = false;
  sourceImageUrl = URL.createObjectURL(file);
  sourceImageUrlObject = true;
  $('preview-title').textContent = '图片原文';
  $('pdf-page-info').textContent = '图片';
  $('pdf-viewer').classList.add('continuous');
  $('pdf-viewer').innerHTML = `
    <div class="source-image-stage">
      <div class="source-image-box" id="source-image-box">
        <img id="source-image" alt="原始图片预览" />
        <div class="pdf-highlight-layer"></div>
      </div>
    </div>
  `;
  const img = $('source-image');
  img.onload = () => {
    sourceImageLoaded = true;
    const box = $('source-image-box');
    if (box) {
      box.dataset.naturalWidth = String(img.naturalWidth);
      box.dataset.naturalHeight = String(img.naturalHeight);
    }
    $('pdf-page-info').textContent = `${img.naturalWidth}×${img.naturalHeight}`;
    updateSummary();
  };
  img.onerror = () => {
    sourceImageLoaded = false;
    $('pdf-viewer').innerHTML = '<span class="placeholder" style="color:#ef4444;">图片预览加载失败</span>';
    $('pdf-page-info').textContent = '加载失败';
  };
  img.src = sourceImageUrl;
}

function loadImagePreviewFromUrl(url, name) {
  clearPdfPreview();
  sourcePreviewMode = 'image';
  sourceImageLoaded = false;
  sourceImageUrl = url;
  sourceImageUrlObject = false;
  $('preview-title').textContent = name ? `图片原文 · ${name}` : '图片原文';
  $('pdf-page-info').textContent = '图片';
  $('pdf-viewer').classList.add('continuous');
  $('pdf-viewer').innerHTML = `
    <div class="source-image-stage">
      <div class="source-image-box" id="source-image-box">
        <img id="source-image" alt="历史图片预览" />
        <div class="pdf-highlight-layer"></div>
      </div>
    </div>
  `;
  const img = $('source-image');
  img.onload = () => {
    sourceImageLoaded = true;
    const box = $('source-image-box');
    if (box) {
      box.dataset.naturalWidth = String(img.naturalWidth);
      box.dataset.naturalHeight = String(img.naturalHeight);
    }
    $('pdf-page-info').textContent = `${img.naturalWidth}×${img.naturalHeight}`;
    updateSummary();
  };
  img.onerror = () => {
    sourceImageLoaded = false;
    $('pdf-viewer').innerHTML = '<span class="placeholder" style="color:#ef4444;">历史图片预览加载失败</span>';
    $('pdf-page-info').textContent = '加载失败';
  };
  img.src = url;
}

function loadSourcePreviewFromRef(file) {
  // 兼容历史快照：早期版本把 source_url 存成了 /api/tests/... 绝对根路径，
  // 部署在子路径（如 nginx /uocr/ 反代）下会解析到域名根而 404，这里统一去掉开头的
  // 斜杠，让它按相对路径基于当前页面 <base> 解析，不管新旧数据、部署在哪个前缀都一样能用。
  const sourceUrl = file && (file.source_url || sourcePathToUrl(file.source_path));
  const relativeSourceUrl = sourceUrl ? sourceUrl.replace(/^\/+/, '') : sourceUrl;
  const name = file && file.file_name;
  const kind = file && (file.kind || getFileKind({ name, type: '' }));
  if (!sourceUrl) {
    clearPdfPreview();
    $('pdf-viewer').innerHTML = '<span class="placeholder">该历史快照没有保存原文路径</span>';
    $('pdf-page-info').textContent = '无预览';
    return;
  }
  if (kind === 'pdf') loadPdfPreviewFromUrl(relativeSourceUrl, name);
  else if (kind === 'image') loadImagePreviewFromUrl(relativeSourceUrl, name);
  else {
    clearPdfPreview();
    $('pdf-viewer').innerHTML = '<span class="placeholder">该文件类型暂不支持原文预览</span>';
    $('pdf-page-info').textContent = '无预览';
  }
}

function sourcePathToUrl(sourcePath) {
  if (!sourcePath) return '';
  const name = String(sourcePath).split(/[\\/]/).pop();
  return name ? `api/tests/${encodeURIComponent(name)}` : '';
}

// ============ 重建文本层（扫描件/图片型 PDF 启用精准搜索） ============
// 仅当用户点击「重建文本层」按钮时才触发：
//   1) 用 MinerU 解析当前 PDF 拿 middle_json（若已有 MinerU 结果含 middle_json 则复用）
//   2) 把 middle_json + 原 PDF POST 到 /api/rebuild_text_layer，PyMuPDF 写入不可见文本层
//   3) 加载重建 PDF 到 pdf.js 预览，标记 textLayerRebuilt=true
//   4) 自动切到「PDF文本层」引擎，搜索时即可命中真实墨迹位置（绿框）
function bindRebuildTextLayer() {
  const btn = $('rebuild-text-layer-btn');
  if (btn) btn.addEventListener('click', rebuildTextLayerForCurrent);
  const redo = $('rebuild-text-layer-redo');
  if (redo) redo.addEventListener('click', redoRebuildTextLayer);
}

function updateRebuildTlButton() {
  const btn = $('rebuild-text-layer-btn');
  if (!btn) return;
  // 仅当前预览为 PDF 且未在解析中时可用；图片/无文件/历史原文加载中先禁用，加载完成后再放开
  const isPdf = selectedFileKind === 'pdf' || sourcePreviewMode === 'pdf';
  const busy = !!(currentWorkKind && currentWorkKind !== 'parse');
  btn.disabled = !isPdf || busy || textLayerRebuilt;
  btn.classList.toggle('done', textLayerRebuilt);
  // 重新重建按钮：仅在已重建（done）后显示
  const redo = $('rebuild-text-layer-redo');
  if (redo) {
    redo.hidden = !textLayerRebuilt;
    redo.disabled = busy;
  }
}

function setRebuildTlState(state, label) {
  const btn = $('rebuild-text-layer-btn');
  if (!btn) return;
  btn.classList.remove('loading', 'done');
  btn.disabled = false;
  if (state === 'loading') {
    btn.classList.add('loading');
    btn.disabled = true;
  } else if (state === 'done') {
    btn.classList.add('done');
    btn.disabled = true;
  } else if (state === 'disabled') {
    btn.disabled = true;
  }
  const labelEl = btn.querySelector('.rebuild-tl-label');
  if (labelEl && label) labelEl.textContent = label;
}

function clearRebuiltTextLayer() {
  textLayerRebuilt = false;
  const btn = $('rebuild-text-layer-btn');
  if (btn) {
    btn.classList.remove('loading', 'done');
    const labelEl = btn.querySelector('.rebuild-tl-label');
    if (labelEl) labelEl.textContent = '重建文本层';
  }
  const redo = $('rebuild-text-layer-redo');
  if (redo) redo.hidden = true;
}

async function rebuildTextLayerForCurrent() {
  const btn = $('rebuild-text-layer-btn');
  if (!btn || btn.disabled) return;
  // 必须是 PDF 预览（上传的 File 或历史快照原文均可）
  if (selectedFileKind !== 'pdf' && sourcePreviewMode !== 'pdf') {
    toast('仅 PDF 文件支持重建文本层', 'error');
    return;
  }
  if (sourcePreviewMode !== 'pdf') {
    toast('请先加载 PDF 原文预览', 'error');
    return;
  }
  await _doRebuildTextLayer();
}

async function redoRebuildTextLayer() {
  const redo = $('rebuild-text-layer-redo');
  if (!redo || redo.disabled) return;
  // 重置已重建状态：解除主按钮 disabled，隐藏 redo，然后重新走一遍重建流程
  textLayerRebuilt = false;
  const btn = $('rebuild-text-layer-btn');
  if (btn) btn.disabled = false;
  redo.hidden = true;
  await _doRebuildTextLayer();
}

async function _doRebuildTextLayer() {
  // Step 1: 拿 middle_json —— 优先复用已有 MinerU 结果（含历史快照还原的结果）
  setRebuildTlState('loading', 'MinerU 解析中…');
  let middleJson = null;
  try {
    middleJson = await fetchMiddleJsonForRebuild();
  } catch (e) {
    if (isAbortError(e)) { setRebuildTlState('idle', '重建文本层'); return; }
    setRebuildTlState('idle', '重建文本层');
    toast('获取 middle_json 失败: ' + errorText(e), 'error');
    return;
  }
  if (!middleJson) {
    setRebuildTlState('idle', '重建文本层');
    return;
  }

  // Step 2: 准备原文 PDF 字节
  //   - 上传的文件：直接用 selectedFile (File 对象)
  //   - 历史快照：selectedFile 为 null，从 selectedSourceRef.url (api/tests/<name>) fetch 拿 Blob
  setRebuildTlState('loading', '加载原文中…');
  let pdfSource = selectedFile;
  let pdfName = (currentFileMeta && currentFileMeta.name) || 'source.pdf';
  if (!pdfSource) {
    const sourceUrl = selectedSourceRef && (selectedSourceRef.url || sourcePathToUrl(selectedSourceRef.path));
    if (!sourceUrl) {
      setRebuildTlState('idle', '重建文本层');
      toast('无法获取原文 PDF（无 selectedFile 且无历史原文 URL）', 'error');
      return;
    }
    try {
      const rel = sourceUrl.replace(/^\/+/, '');   // 兼容子路径部署
      const resp = await fetch(rel);
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      pdfSource = await resp.blob();
    } catch (e) {
      setRebuildTlState('idle', '重建文本层');
      toast('获取原文 PDF 失败: ' + errorText(e), 'error');
      return;
    }
  }

  // Step 3: 调重建接口
  setRebuildTlState('loading', '重建文本层中…');
  let rebuiltBlob;
  try {
    rebuiltBlob = await postRebuildTextLayer(pdfSource, middleJson, pdfName);
  } catch (e) {
    setRebuildTlState('idle', '重建文本层');
    toast('重建文本层失败: ' + errorText(e), 'error');
    return;
  }

  // Step 4: 加载重建 PDF 到预览（await 等渲染完成后再标 done，避免异步竞态把状态冲掉）
  try {
    await loadRebuiltPdfPreview(rebuiltBlob);
    setRebuildTlState('done', '已重建文本层');
    // 自动切到 PDF文本层 引擎，让用户立刻能用精准搜索
    const eng = $('locate-engine');
    if (eng) eng.value = 'textlayer';
    locateEngine = 'textlayer';
    toast('文本层已重建，可使用「PDF文本层」引擎搜索高亮', 'success');
  } catch (e) {
    setRebuildTlState('idle', '重建文本层');
    toast('加载重建 PDF 失败: ' + errorText(e), 'error');
  }
}

async function fetchMiddleJsonForRebuild() {
  // 优先复用当前 MinerU 结果里的 middle_json（双后端解析时已带 return_middle_json=true）
  const mineruData = resultMap.mineru;
  const mineruParts = mineruData && getResultPartsByName(mineruData, currentFileMeta && currentFileMeta.name);
  if (mineruParts && mineruParts.middle_json) {
    return mineruParts.middle_json;
  }
  // 否则单独发起一次 MinerU 解析（仅取 middle_json）—— 仅对上传的文件可用
  if (!selectedFile) {
    throw new Error('当前历史快照无 middle_json，且无原始文件可重新解析；请重新上传该 PDF 后再重建');
  }
  const fd = new FormData();
  fd.append('files', selectedFile);
  if (selectedFileKind === 'pdf') {
    const cfg = validatePageRange();
    fd.append('start_page_id', String(cfg.start));
    if (cfg.end !== null) fd.append('end_page_id', String(cfg.end));
  } else {
    fd.append('start_page_id', '0');
  }
  fd.append('backend', 'pipeline');
  fd.append('parse_method', 'auto');
  fd.append('return_middle_json', 'true');
  const r = await fetch('api/parse?backend=mineru', { method: 'POST', body: fd });
  if (!r.ok) {
    const err = await r.json().catch(() => ({ detail: r.statusText }));
    throw new Error(errorText(err.detail || err.error || `HTTP ${r.status}`));
  }
  const data = await r.json();
  const parts = getResultPartsByName(data, currentFileMeta && currentFileMeta.name);
  if (!parts || !parts.middle_json) {
    throw new Error('MinerU 未返回 middle_json（可能该文件无可识别文本）');
  }
  return parts.middle_json;
}

function getResultPartsByName(data, fileName) {
  // MinerU/UOCR results 信封: {results: {<stem>: {md_content, content_list, middle_json, ...}}}
  // key 是文件 stem（去后缀），用文件名 stem 匹配
  if (!data || !data.results) return null;
  const stem = (fileName || '').replace(/\.[^.]+$/, '');
  // 优先精确 stem，其次任意一个（单文件场景）
  return data.results[stem] || Object.values(data.results)[0] || null;
}

async function postRebuildTextLayer(fileOrBlob, middleJson, filename) {
  const fd = new FormData();
  // File 和 Blob 都能 append；历史原文是 fetch 来的 Blob，需显式指定文件名
  const name = filename || (fileOrBlob && fileOrBlob.name) || 'source.pdf';
  fd.append('files', fileOrBlob, name);
  fd.append('middle_json', typeof middleJson === 'string' ? middleJson : JSON.stringify(middleJson));
  const r = await fetch('api/rebuild_text_layer', { method: 'POST', body: fd });
  if (!r.ok) {
    let msg = `HTTP ${r.status}`;
    try {
      const ct = r.headers.get('content-type') || '';
      if (ct.includes('application/json')) {
        const err = await r.json();
        msg = errorText(err.detail || err.error || msg);
      } else {
        msg = (await r.text()) || msg;
      }
    } catch (_) {}
    throw new Error(msg);
  }
  return await r.blob();
}

async function loadRebuiltPdfPreview(blob) {
  // 直接从 blob 读字节加载，不创建 ObjectURL（避免 fetch blob: 在某些环境受限，
  // 也避免 clearPdfPreview→clearRebuiltTextLayer 提前 revokeObjectURL 导致 Failed to fetch）
  const token = ++pdfLoadToken;
  clearPdfPreview();
  textLayerRebuilt = true;   // 标记为已重建（clearPdfPreview 内部会先清掉，这里重新置上）
  sourcePreviewMode = 'pdf';
  const name = (currentFileMeta && currentFileMeta.name) || 'rebuilt.pdf';
  $('preview-title').textContent = `PDF 原文 · ${name}`;
  $('pdf-viewer').classList.add('continuous');
  $('pdf-viewer').innerHTML = '<span class="placeholder">正在加载重建文本层 PDF...</span>';
  try {
    const buf = await blob.arrayBuffer();
    if (token !== pdfLoadToken) return;
    const doc = await pdfjsLib.getDocument({ data: buf }).promise;
    if (token !== pdfLoadToken) { if (doc.destroy) doc.destroy(); return; }
    pdfDoc = doc;
    pdfTotalPages = pdfDoc.numPages; pdfPageNum = 1;
    await renderPdfContinuous();
  } catch (e) {
    if (token !== pdfLoadToken) return;
    $('pdf-viewer').innerHTML = `<span class="placeholder" style="color:#ef4444;">重建 PDF 加载失败: ${escapeHtml(errorText(e))}</span>`;
    throw e;   // 抛给上层 toast
  }
}

function bindPdfNav() {
  $('pdf-prev').addEventListener('click', () => { if(pdfDoc&&pdfPageNum>1) scrollToPdfPage(pdfPageNum-1); });
  $('pdf-next').addEventListener('click', () => { if(pdfDoc&&pdfPageNum<pdfTotalPages) scrollToPdfPage(pdfPageNum+1); });
  $('pdf-viewer').addEventListener('scroll', schedulePdfPageInfoUpdate);
}
async function gotoPdfPage(pageIdx, sourceBlock, bbox, options = {}) {
  const targetPage = pageIdx + 1;  // pdf.js 页码从1，page_idx 从0
  const sourceIndex = sourceBlock && Number.isFinite(sourceBlock.__blockIndex) ? sourceBlock.__blockIndex : null;
  // 高亮被点击的块（视觉反馈：闪动）
  if (sourceBlock) {
    markActiveMdBlock(sourceBlock);
    document.querySelectorAll('.md-block.flash').forEach(b => b.classList.remove('flash'));
    sourceBlock.classList.add('flash');
    setTimeout(() => sourceBlock.classList.remove('flash'), 1200);
  }
  if (pdfDoc) {
    await scrollToPdfPage(targetPage, bbox, sourceBlock && sourceBlock.__blockData, sourceIndex, options);
  } else if (sourcePreviewMode === 'image' && sourceImageLoaded) {
    if (targetPage !== 1) toast('图片原文只有第 1 页，已按当前图片定位', 'error');
    if (bbox) placeImageHighlight(bbox, sourceBlock && sourceBlock.__blockData, sourceIndex, options);
    else placeSearchOnlyImageHighlights(sourceIndex);
    $('pdf-viewer').scrollTo({ top: 0, behavior: 'smooth' });
  } else {
    toast('无原文预览，无法跳转', 'error');
    return;
  }
  if (!bbox) toast('该内容块没有可用 bbox，仅定位到页', 'error');
}
function clearPdfPreview() {
  pdfRenderToken++;
  if (pdfPageObserver) {
    pdfPageObserver.disconnect();
    pdfPageObserver = null;
  }
  pdfDoc = null;
  pdfPageNum = 1;
  pdfTotalPages = 0;
  activePdfHighlight = null;
  sourcePreviewMode = 'none';
  sourceImageLoaded = false;
  if (sourceImageUrl) {
    if (sourceImageUrlObject) URL.revokeObjectURL(sourceImageUrl);
    sourceImageUrl = null;
    sourceImageUrlObject = false;
  }
  // 释放重建文本层的 Blob URL（若有），并重置按钮状态
  clearRebuiltTextLayer();
  $('pdf-viewer').classList.remove('continuous');
  $('pdf-page-info').textContent = '未加载';
  $('preview-title').textContent = '原文预览';
  $('pdf-prev').disabled = true;
  $('pdf-next').disabled = true;
}

async function renderPdfContinuous() {
  if (!pdfDoc) return;
  const token = ++pdfRenderToken;
  if (pdfPageObserver) pdfPageObserver.disconnect();

  const container = $('pdf-viewer');
  container.innerHTML = '';
  container.classList.add('continuous');
  container.scrollTop = 0;

  for (let num = 1; num <= pdfTotalPages; num++) {
    const pageBox = document.createElement('article');
    pageBox.className = 'pdf-page';
    pageBox.id = `pdf-page-${num}`;
    pageBox.dataset.page = String(num);
    pageBox.innerHTML = `
      <div class="pdf-page-label">第 ${num} 页</div>
      <div class="pdf-canvas-wrap"><span class="placeholder">加载中...</span></div>
    `;
    container.appendChild(pageBox);
  }

  setPdfPageNum(1);
  const pages = Array.from(container.querySelectorAll('.pdf-page'));
  if ('IntersectionObserver' in window) {
    pdfPageObserver = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        const pageBox = entry.target;
        renderPdfPageCanvas(Number(pageBox.dataset.page), pageBox, token);
        pdfPageObserver.unobserve(pageBox);
      });
    }, { root: container, rootMargin: '900px 0px', threshold: 0.01 });
    pages.forEach((pageBox) => pdfPageObserver.observe(pageBox));
  } else {
    for (const pageBox of pages) await renderPdfPageCanvas(Number(pageBox.dataset.page), pageBox, token);
  }
  const first = container.querySelector('.pdf-page[data-page="1"]');
  if (first) renderPdfPageCanvas(1, first, token);
}

async function renderPdfPageCanvas(num, pageBox, token) {
  if (!pdfDoc || token !== pdfRenderToken || !pageBox) return;
  if (pageBox.dataset.rendered === 'true' || pageBox.dataset.rendering === 'true') return;
  pageBox.dataset.rendering = 'true';
  const holder = pageBox.querySelector('.pdf-canvas-wrap');
  try {
    const page = await pdfDoc.getPage(num);
    if (token !== pdfRenderToken) return;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const container = $('pdf-viewer');
    const targetW = Math.max(260, Math.min(940, container.clientWidth - 20));
    const vp0 = page.getViewport({ scale: 1 });
    const scale = targetW / vp0.width;
    const vp = page.getViewport({ scale });
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.floor(vp.width * dpr);
    canvas.height = Math.floor(vp.height * dpr);
    canvas.style.width = vp.width + 'px';
    canvas.style.height = vp.height + 'px';
    await page.render({ canvasContext: ctx, viewport: vp, transform: dpr !== 1 ? [dpr,0,0,dpr,0,0] : undefined }).promise;
    if (token !== pdfRenderToken) return;
    holder.innerHTML = '';
    const stage = document.createElement('div');
    stage.className = 'pdf-canvas-stage';
    stage.style.width = vp.width + 'px';
    stage.style.height = vp.height + 'px';
    stage.dataset.sourceWidth = String(vp0.width);
    stage.dataset.sourceHeight = String(vp0.height);
    stage.dataset.previewWidth = String(vp.width);
    stage.dataset.previewHeight = String(vp.height);
    const layer = document.createElement('div');
    layer.className = 'pdf-highlight-layer';
    stage.appendChild(canvas);
    stage.appendChild(layer);
    holder.appendChild(stage);
    pageBox.dataset.rendered = 'true';
    pageBox.__pdfPageProxy = page;
    pageBox.__pdfViewport = vp;
    // 该页所有命中块画橘黄框（全局命中标记，跨页稳定可见）
    const curIdx = (activePdfHighlight && activePdfHighlight.pageNum === num) ? activePdfHighlight.sourceIndex : null;
    renderAllSearchRects(pageBox, curIdx);
    // 当前命中块画蓝框 + 文字级绿框（替代该块的橘黄框）
    if (activePdfHighlight && activePdfHighlight.pageNum === num) {
      placePdfHighlight(pageBox, activePdfHighlight.bbox, activePdfHighlight.blk, activePdfHighlight.sourceIndex, { textQuery: activePdfHighlight.textQuery || '' });
    }
  } catch(e) {
    if (holder) holder.innerHTML = `<span class="placeholder" style="color:#ef4444;">第 ${num} 页渲染失败: ${escapeHtml(errorText(e))}</span>`;
  } finally {
    pageBox.dataset.rendering = 'false';
  }
}

async function scrollToPdfPage(num, bbox, blk, sourceIndex = null, options = {}) {
  if (!pdfDoc) return;
  const targetPage = Math.max(1, Math.min(pdfTotalPages, num));
  const container = $('pdf-viewer');
  const pageBox = $(`pdf-page-${targetPage}`);
  if (!pageBox) return;
  await renderPdfPageCanvas(targetPage, pageBox, pdfRenderToken);
  if (bbox) {
    activePdfHighlight = { pageNum: targetPage, bbox, blk, sourceIndex, textQuery: options.textQuery || '' };
    placePdfHighlight(pageBox, bbox, blk, sourceIndex, options);
  } else {
    activePdfHighlight = null;
    // 无 bbox 翻页：清当前命中标记，保留各页橘黄框
    clearCurrentPdfHighlight();
    placeSearchOnlyPdfHighlights(pageBox, targetPage, sourceIndex);
  }
  scrollPdfViewerToHighlight(container, pageBox, bbox);
  setPdfPageNum(targetPage);
  const pane = document.querySelector('.pane-right');
  if (pane) {
    pane.classList.add('pane-flash');
    setTimeout(() => pane && pane.classList.remove('pane-flash'), 600);
  }
}

function scrollPdfViewerToHighlight(container, pageBox, bbox) {
  if (!container || !pageBox) return;
  const stage = pageBox.querySelector('.pdf-canvas-stage');
  const norm = bbox && stage ? normalizePdfBbox(bbox, stage) : null;
  let target = pageBox.offsetTop - 8;
  if (stage && norm) {
    const highlightCenterY = ((norm.y0 + norm.y1) / 2) * stage.offsetHeight;
    const desiredViewportY = Math.min(
      Math.max(container.clientHeight * 0.38, 96),
      Math.max(120, container.clientHeight * 0.52),
    );
    target = pageBox.offsetTop + stage.offsetTop + highlightCenterY - desiredViewportY;
  }
  container.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
}

function clearPdfHighlights() {
  document.querySelectorAll('.pdf-selection-rect').forEach(el => el.remove());
  document.querySelectorAll('.pdf-text-selection-rect').forEach(el => el.remove());
  document.querySelectorAll('.pdf-page.located').forEach(el => el.classList.remove('located'));
  document.querySelectorAll('.source-image-box.located').forEach(el => el.classList.remove('located'));
}

// 只清当前命中标记（蓝框 pdf-current-rect + 绿框 pdf-text-selection-rect + located 状态），
// 保留各页的橘黄命中标记（pdf-search-rect），供切换命中/翻页时橘黄框稳定存在。
function clearCurrentPdfHighlight() {
  document.querySelectorAll('.pdf-current-rect').forEach(el => el.remove());
  document.querySelectorAll('.pdf-text-selection-rect').forEach(el => el.remove());
  document.querySelectorAll('.pdf-page.located').forEach(el => el.classList.remove('located'));
  document.querySelectorAll('.source-image-box.located').forEach(el => el.classList.remove('located'));
}

function placePdfHighlight(pageBox, bbox, blk, sourceIndex = null, options = {}) {
  const layer = pageBox && pageBox.querySelector('.pdf-highlight-layer');
  if (!layer) return;
  const stage = pageBox.querySelector('.pdf-canvas-stage');
  const pageNum = Number(pageBox.dataset.page) || 1;
  const norm = normalizePdfBbox(bbox, stage);
  // 只清全局的当前命中标记（蓝框/绿框/located），不动各页橘黄框（由 renderAllSearchRects 管理）
  clearCurrentPdfHighlight();
  if (!norm) {
    placeSearchOnlyPdfHighlights(pageBox, pageNum, sourceIndex);
    return;
  }
  pageBox.classList.add('located');
  const rect = document.createElement('div');
  rect.className = 'pdf-selection-rect pdf-current-rect';
  rect.style.left = `${norm.x0 * 100}%`;
  rect.style.top = `${norm.y0 * 100}%`;
  rect.style.width = `${(norm.x1 - norm.x0) * 100}%`;
  rect.style.height = `${(norm.y1 - norm.y0) * 100}%`;
  layer.appendChild(rect);
  // 该页其它命中块画橘黄框（当前块 sourceIndex 排除，已用蓝框）
  renderAllSearchRects(pageBox, sourceIndex);
  // 刷新其它已渲染页的橘黄框（跨页命中标记，避免切换命中时其它页橘黄框丢失）
  refreshAllSearchRects(pageNum);
  setLocatorHint(blk, pageNum, bbox);
  if (options.textQuery) {
    // 文本层引擎需 await getTextContent，异步执行不阻塞滚动定位
    // 传入本次 highlightToken，await 后校验：若已切到别的命中则丢弃本次绿框
    const myToken = ++highlightToken;
    addPreciseTextHighlight(pageBox, layer, stage, bbox, blk, options.textQuery, rect, myToken).catch(() => {});
  }
}

function placeSearchOnlyPdfHighlights(pageBox, pageNum, sourceIndex = null) {
  const layer = pageBox && pageBox.querySelector('.pdf-highlight-layer');
  const stage = pageBox && pageBox.querySelector('.pdf-canvas-stage');
  if (!layer || !stage) return;
  const matches = getSearchPageMatches(pageNum, sourceIndex);
  if (!matches.length) return;
  pageBox.classList.add('located');
  appendSearchRects(layer, stage, pageNum, sourceIndex);
}

function placeImageHighlight(bbox, blk, sourceIndex = null, options = {}) {
  const box = $('source-image-box');
  const layer = box && box.querySelector('.pdf-highlight-layer');
  if (!layer) return;
  const norm = normalizePdfBbox(bbox, box);
  activePdfHighlight = { pageNum: 1, bbox, blk, sourceIndex, textQuery: options.textQuery || '' };
  clearPdfHighlights();
  if (!norm) {
    placeSearchOnlyImageHighlights(sourceIndex);
    return;
  }
  box.classList.add('located');
  const rect = document.createElement('div');
  rect.className = 'pdf-selection-rect pdf-current-rect';
  rect.style.left = `${norm.x0 * 100}%`;
  rect.style.top = `${norm.y0 * 100}%`;
  rect.style.width = `${(norm.x1 - norm.x0) * 100}%`;
  rect.style.height = `${(norm.y1 - norm.y0) * 100}%`;
  layer.appendChild(rect);
  appendSearchRects(layer, box, 1, sourceIndex);
  setLocatorHint(blk, 1, bbox);
  if (options.textQuery) {
    // 图片路径：文本层引擎不适用（无 getTextContent），ccl/ink 同步可用；接口统一 async
    estimateVisualTextRectsFromBlock(box, blk, options.textQuery, norm).then(textRects => {
      if (textRects && textRects.length) {
        rect.classList.add('pdf-context-rect');
        renderPreciseTextRects(layer, textRects, 'visual');
        setLocatorHint(blk, 1, bbox, `视觉文字定位: ${options.textQuery}`);
        scrollImageViewerToTextRects(textRects);
      }
    }).catch(() => {});
  }
}

function placeSearchOnlyImageHighlights(sourceIndex = null) {
  const box = $('source-image-box');
  const layer = box && box.querySelector('.pdf-highlight-layer');
  if (!layer) return;
  clearPdfHighlights();
  const matches = getSearchPageMatches(1, sourceIndex);
  if (!matches.length) return;
  box.classList.add('located');
  appendSearchRects(layer, box, 1, sourceIndex);
}

function refreshActiveHighlight() {
  if (!activePdfHighlight) return;
  if (sourcePreviewMode === 'pdf' && pdfDoc) {
    const pageBox = $(`pdf-page-${activePdfHighlight.pageNum}`);
    if (pageBox) placePdfHighlight(pageBox, activePdfHighlight.bbox, activePdfHighlight.blk, activePdfHighlight.sourceIndex, { textQuery: activePdfHighlight.textQuery || '' });
  } else if (sourcePreviewMode === 'image' && sourceImageLoaded) {
    placeImageHighlight(activePdfHighlight.bbox, activePdfHighlight.blk, activePdfHighlight.sourceIndex, { textQuery: activePdfHighlight.textQuery || '' });
  }
}

async function addPreciseTextHighlight(pageBox, layer, stage, bbox, blk, textQuery, contextRect, token) {
  const query = String(textQuery || '').trim();
  if (!query || !layer || !stage) return 0;
  const blockNorm = normalizePdfBbox(bbox, stage);
  const rects = await estimateVisualTextRectsFromBlock(stage, blk, query, blockNorm);

  // 竞态保护：await 期间若已切到别的命中（token 过期），丢弃本次绿框，避免幽灵绿框/错位滚动
  if (token !== highlightToken) return 0;

  // 调试可视化：即使最终命中为空，也画中间态（字符连通域/墨迹行带），便于排查
  if (locateDebug && lastLocateDebug) {
    if (lastLocateDebug.kind === 'ccl' && Array.isArray(lastLocateDebug.chars)) {
      renderDebugRects(layer, lastLocateDebug.chars, 'char');
    } else if (lastLocateDebug.kind === 'ink' && Array.isArray(lastLocateDebug.bands)) {
      renderDebugRects(layer, lastLocateDebug.bands, 'band');
    }
  }

  if (!rects.length) return 0;
  if (contextRect) contextRect.classList.add('pdf-context-rect');
  renderPreciseTextRects(layer, rects, 'visual');
  setLocatorHint(blk, Number(pageBox.dataset.page) || 1, bbox, `视觉文字定位: ${query}`);
  scrollPdfViewerToTextRects($('pdf-viewer'), pageBox, stage, rects);
  return rects.length;
}

// 文字级定位分发器：按当前选定引擎调用对应实现（无 auto，纯按用户选择）。
// 所有引擎输出统一格式 [{x0,y0,x1,y1}, ...]（0-1 归一化），失败返回 []（退化为块级蓝框）。
// 文本层引擎是 async（getTextContent），故本函数为 async，调用者需 await。
async function estimateVisualTextRectsFromBlock(stage, blk, query, blockNorm) {
  lastLocateDebug = null;     // 每次重算前清空调试中间态
  const engine = (typeof locateEngine === 'string' ? locateEngine : 'textlayer') || 'textlayer';
  let rects;
  if (engine === 'textlayer') {
    if (sourcePreviewMode !== 'pdf' || !pdfDoc) return [];   // 图片无文本层，无绿框（块级蓝框兜底）
    rects = (await engineTextLayer(stage, blk, query, blockNorm)) || [];
  } else if (engine === 'ccl') {
    rects = engineConnectedComponents(stage, blk, query, blockNorm) || [];
  } else {
    rects = engineInk(stage, blk, query, blockNorm) || [];
  }
  // 统一收口：关键词绿框必须严格落在块级大框 blockNorm 内（不可能超出大框）。
  // 各引擎算出的 rect 可能因坐标换算/估算误差略微越界，这里全部 clamp 到块内，
  // clamp 后退化（面积为0）的丢弃。
  return clampRectsToBlock(rects, blockNorm);
}

// 把若干 0-1 归一化 rect 收紧到块大框 blockNorm 内，丢弃 clamp 后退化的。
function clampRectsToBlock(rects, blockNorm) {
  if (!Array.isArray(rects) || !rects.length || !blockNorm) return [];
  const out = [];
  for (const r of rects) {
    if (!r) continue;
    const x0 = Math.max(blockNorm.x0, r.x0);
    const y0 = Math.max(blockNorm.y0, r.y0);
    const x1 = Math.min(blockNorm.x1, r.x1);
    const y1 = Math.min(blockNorm.y1, r.y1);
    if (x1 - x0 > 0.0005 && y1 - y0 > 0.0005) {   // 面积过小视为退化丢弃
      out.push({ x0, y0, x1, y1 });
    }
  }
  return out;
}

// ============ 引擎：连通域 CCL（两遍扫描+Union-Find，纯视觉字符级 bbox） ============
// 在墨迹二值化(Otsu)基础上，用连通域标记找出每个字符的真实 bbox，
// 按阅读顺序排序后与搜索词字符序列对齐，命中段字符 bbox 合并 = 词的精确矩形。
// 无等宽假设，能处理拉丁字母宽度差异。
function engineConnectedComponents(stage, blk, query, blockNorm) {
  if (!stage || !blk || !query || !blockNorm) return [];
  const text = getBlockExactText(blk) || getBlockSearchText(blk);
  const queryNorm = normalizePreciseText(query);
  const indexed = buildPlainTextIndex(text);
  if (!queryNorm || !indexed.text || !blockNorm) return [];

  const source = getVisualAnalysisSource(stage);
  if (!source) return [];
  const crop = normRectToPixelCrop(blockNorm, source.width, source.height);
  if (!crop || crop.width < 6 || crop.height < 4) return [];

  let imageData;
  try { imageData = source.ctx.getImageData(crop.x, crop.y, crop.width, crop.height); }
  catch (e) { return []; }

  // 1. Otsu 自适应阈值二值化（替代固定 avg-34）
  const mask = buildOtsuInkMask(imageData);
  if (!mask) return [];

  // 2. 两遍扫描连通域标记 + 累积每个字符的 bbox
  const comps = connectedComponents(mask, crop.width, crop.height);
  if (!comps.length) return [];

  // 3. 去噪：丢弃过小（噪点）或过大（图形/整段）的连通块
  const totalArea = crop.width * crop.height;
  const minArea = Math.max(2, Math.round(totalArea * 0.0004));
  const maxArea = Math.round(totalArea * 0.35);
  const chars = comps.filter(c => c.area >= minArea && c.area <= maxArea);

  // 调试：把检测到的字符连通域 bbox（紫色）暴露给调试层
  if (locateDebug) {
    lastLocateDebug = { kind: 'ccl', chars: chars.map(c => toStageNorm(c.x0, c.y0, c.x1, c.y1, crop, source)) };
  }

  // 4. 按阅读顺序排序：先 y 中心分桶（同行），组内按 x 中心
  const rowTol = Math.max(3, Math.round(crop.height * 0.08));   // 同行 y 容差
  chars.sort((a, b) => a.cy - b.cy || a.cx - b.cx);
  const rows = [];
  for (const ch of chars) {
    let row = rows[rows.length - 1];
    if (row && Math.abs(row.cy - ch.cy) <= rowTol) {
      row.items.push(ch);
      row.cy = (row.cy * (row.items.length - 1) + ch.cy) / row.items.length;
    } else {
      rows.push({ cy: ch.cy, items: [ch] });
    }
  }
  rows.forEach(r => r.items.sort((a, b) => a.cx - b.cx));
  const ordered = rows.flatMap(r => r.items);   // 阅读顺序的字符 bbox

  // 5. 与规范化字符序列对齐。字符数与连通块数常不等（标点/粘连/空白），
  // 用贪心：若数量接近则按序一一对应；否则回退到等宽（连通域本意失效时降级）
  const charCount = indexed.map.length;
  let rects = [];
  if (ordered.length >= Math.max(2, charCount * 0.5) && ordered.length <= charCount * 2.5) {
    // 数量接近：把命中段映射到 ordered 字符范围
    const hits = findNormalizedTextHits(indexed.text, queryNorm, 12);
    // 字符索引 → ordered 下标（线性映射，处理 ordered 与 charCount 不等）
    const mapToOrdered = (charIdx) => Math.min(ordered.length - 1, Math.round(charIdx / Math.max(1, charCount - 1) * (ordered.length - 1)));
    for (const hit of hits) {
      const s = mapToOrdered(hit.start), e = mapToOrdered(Math.max(hit.start + 1, hit.end - 1));
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = s; i <= e && i < ordered.length; i++) {
        const c = ordered[i];
        x0 = Math.min(x0, c.x0); y0 = Math.min(y0, c.y0);
        x1 = Math.max(x1, c.x1); y1 = Math.max(y1, c.y1);
      }
      if (isFinite(x0)) rects.push(toStageNorm(x0, y0, x1, y1, crop, source));
    }
  }
  if (!rects.length) {
    // 降级：行级定位——命中行内的整行 bbox（比块级细，比字符级粗）
    const hits = findNormalizedTextHits(indexed.text, queryNorm, 12);
    const lines = splitIndexedLines(indexed.map);
    if (lines.length <= 1 || lines.length !== rows.length) return [];
    for (const hit of hits) {
      for (let li = 0; li < lines.length; li++) {
        const line = lines[li];
        if (hit.end <= line.start || hit.start >= line.end) continue;
        const r = rows[li];
        const x0 = Math.min(...r.items.map(c => c.x0));
        const x1 = Math.max(...r.items.map(c => c.x1));
        rects.push(toStageNorm(x0, r.items[0].y0, x1, r.items[0].y1, crop, source));
      }
    }
  }
  return mergeNearbyRects(rects.filter(Boolean)).slice(0, 12);
}

// crop 内像素坐标 → stage 0-1 归一化（与 analyzeVisualTextBlock 的换算一致）
function toStageNorm(x0, y0, x1, y1, crop, source) {
  return clampNormRect({
    x0: (crop.x + x0) / source.width,
    x1: (crop.x + x1) / source.width,
    y0: (crop.y + y0) / source.height,
    y1: (crop.y + y1) / source.height,
  });
}

// Otsu 自适应阈值二值化：返回 Uint8Array(1=墨迹)，失败返回 null
function buildOtsuInkMask(imageData) {
  const { width, height, data } = imageData;
  const n = width * height;
  // 灰度直方图（跳过透明像素）
  const hist = new Array(256).fill(0);
  const gray = new Uint8Array(n);
  let count = 0;
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    if (data[i + 3] < 16) { gray[p] = 255; continue; }
    const g = Math.round(0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]);
    gray[p] = g; hist[g]++; count++;
  }
  if (!count) return null;
  // Otsu：找使类间方差最大的阈值
  let sum = 0; for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sumB = 0, wB = 0, maxVar = -1, threshold = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue;
    const wF = count - wB; if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) { maxVar = between; threshold = t; }
  }
  threshold = Math.max(50, Math.min(230, threshold));   // 夹防极端
  const mask = new Uint8Array(n);
  for (let p = 0; p < n; p++) if (gray[p] < threshold) mask[p] = 1;
  return mask;
}

// 两遍扫描连通域标记（4-连通 + Union-Find），返回每个连通块的 bbox+面积+中心
function connectedComponents(mask, width, height) {
  const n = width * height;
  const labels = new Int32Array(n).fill(0);   // 0=未标记
  let nextLabel = 0;
  const parent = [0];                          // Union-Find，索引即标签
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[Math.max(a, b)] = Math.min(a, b); };

  // 第一遍：标记 + 记录左/上邻居等价
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      if (!mask[p]) continue;
      const left = x > 0 ? labels[p - 1] : 0;
      const up = y > 0 ? labels[p - width] : 0;
      if (!left && !up) {
        nextLabel++; parent.push(nextLabel); labels[p] = nextLabel;
      } else if (left && !up) labels[p] = left;
      else if (!left && up) labels[p] = up;
      else { labels[p] = Math.min(left, up); if (left !== up) union(left, up); }
    }
  }

  // 第二遍：flatten 标签 + 累积 bbox/面积/中心
  const canonical = new Map();   // find(l) → 连续新 id
  const comps = [];
  const ensureComp = (root) => {
    if (!canonical.has(root)) {
      const id = comps.length;
      canonical.set(root, id);
      comps.push({ x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, area: 0, cx: 0, cy: 0 });
    }
    return comps[canonical.get(root)];
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const l = labels[p];
      if (!l) continue;
      const root = find(l);
      const c = ensureComp(root);
      if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x;
      if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
      c.area++;
    }
  }
  for (const c of comps) { c.cx = (c.x0 + c.x1) / 2; c.cy = (c.y0 + c.y1) / 2; }
  return comps;
}

// ============ 引擎：PDF 文本层（getTextContent 字符级坐标，精度最高） ============
// 用 pdf.js page.getTextContent() 拿每个文本项的 transform(PDF pt 坐标)+str，
// 子串匹配搜索词，用 transform 的 e,f(平移)+a,d(缩放)算词的 PDF pt 矩形，
// 归一化(÷sourceWidth/sourceHeight，y 翻转)成 0-1。无等宽假设（单 item 内近似）。
async function engineTextLayer(stage, blk, query, blockNorm) {
  if (!stage || !blk || !query || !blockNorm) return [];
  const pageBox = stage.closest && stage.closest('.pdf-page');
  const page = pageBox && pageBox.__pdfPageProxy;
  if (!page) return [];
  // 缓存 getTextContent 结果到 pageBox.__textContent，避免重复请求
  let tc = pageBox.__textContent;
  if (!tc) {
    try { tc = await page.getTextContent(); } catch { return []; }
    pageBox.__textContent = tc;
  }
  const items = tc && tc.items;
  if (!Array.isArray(items) || !items.length) return [];

  const sourceW = Number(stage.dataset && stage.dataset.sourceWidth);
  const sourceH = Number(stage.dataset && stage.dataset.sourceHeight);
  if (!sourceW || !sourceH) return [];

  // 块范围过滤：blockNorm 是 CSS 坐标（y 向下），item.transform 的 f 是 PDF 坐标（y 向上）。
  const bx0 = blockNorm.x0 * sourceW;
  const bx1 = blockNorm.x1 * sourceW;
  const byLo = sourceH * (1 - blockNorm.y1);
  const byHi = sourceH * (1 - blockNorm.y0);
  const blockH = Math.max(1, byHi - byLo);

  const queryNorm = normalizePreciseText(query);
  if (!queryNorm) return [];

  // 1. 收集落在块范围内的 items，预计算每个的几何（PDF pt）
  //    PDF 的 text item 可能按单词/字母切分，需拼接后才能匹配跨 item 的词。
  const inBlock = [];
  for (const item of items) {
    if (!item || typeof item.str !== 'string') continue;
    const tr = item.transform;
    if (!Array.isArray(tr) || tr.length < 6) continue;
    const e = tr[4], f = tr[5];
    const a = tr[0], d = tr[3];
    const itemW = (typeof item.width === 'number' && item.width) || Math.abs(a) * Math.max(1, item.str.length);
    const itemH = (typeof item.height === 'number' && item.height) || Math.abs(d) || itemW * 0.1;
    if (e + itemW < bx0 || e > bx1) continue;            // x 严格
    if (f < byLo - blockH || f > byHi + blockH) continue; // y 宽松 ±1 块高
    inBlock.push({ str: item.str, e, f, itemW, itemH });
  }
  if (!inBlock.length) return [];

  // 2. 拼接匹配。用两种 item 顺序各跑一次取并集：
  //    - 内容流原序：重建的表格文本层按「单元格 → 单元格内每行」写入，同一单元格的
  //      多行在内容流里天然相邻；按视觉行重排会在这些行之间插进其它列的文字，单元格内
  //      跨行的词就拼不回来了（实测整表块下命中率 100% vs 77%）
  //    - 视觉行序：原生 PDF 的内容流可能本就乱序，需按 y/x 重排才拼得出阅读顺序
  const rowTol = Math.max(2, blockH * 0.25);
  const byReading = inBlock.slice().sort((p, q) => {
    const cyP = p.f, cyQ = q.f;             // 用基线 f 近似行
    if (Math.abs(cyP - cyQ) > rowTol) return cyQ - cyP;   // PDF y 大的（视觉上方）在前
    return p.e - q.e;                        // 同行按 x
  });
  const rects = [
    ...collectTextLayerHits(inBlock, queryNorm, sourceW, sourceH),
    ...collectTextLayerHits(byReading, queryNorm, sourceW, sourceH),
  ];
  return mergeNearbyRects(rects.filter(Boolean)).slice(0, 12);
}

// 把一组 text item 按给定顺序拼成整串文本做子串匹配，命中处映射回归一化矩形。
// 命中跨多个 item 时按基线分组，每行各出一个框（与浏览器选中跨行文本的表现一致），
// 避免用一个大框横跨多行——那会盖住行间其它列的内容。
function collectTextLayerHits(items, queryNorm, sourceW, sourceH) {
  let concatNorm = '';
  const charMap = [];                        // 每个 concatNorm 字符 → { itemIdx, ratioStart, ratioEnd }
  items.forEach((it, idx) => {
    const norm = normalizePreciseText(it.str);
    if (!norm) return;
    const normLen = norm.length;
    for (let k = 0; k < normLen; k++) {
      charMap.push({ itemIdx: idx, ratioStart: k / normLen, ratioEnd: (k + 1) / normLen });
    }
    concatNorm += norm;
  });
  const hits = findNormalizedTextHits(concatNorm, queryNorm, 12);
  if (!hits.length) return [];

  const rects = [];
  for (const hit of hits) {
    const lines = new Map();                 // 基线 f（取整分桶）→ 该行命中的 x 区间
    for (let ci = hit.start; ci < hit.end; ci++) {
      const m = charMap[ci];
      if (!m) continue;
      const it = items[m.itemIdx];
      const key = Math.round(it.f * 10);
      const cur = lines.get(key) || { x0: Infinity, x1: -Infinity, f: it.f, h: it.itemH };
      cur.x0 = Math.min(cur.x0, it.e + m.ratioStart * it.itemW);
      cur.x1 = Math.max(cur.x1, it.e + m.ratioEnd * it.itemW);
      lines.set(key, cur);
    }
    for (const g of lines.values()) {
      if (!isFinite(g.x0)) continue;
      const yTopPt = g.f + Math.abs(g.h) * 0.8;
      const yBotPt = g.f - Math.abs(g.h) * 0.2;
      rects.push(clampNormRect({
        x0: g.x0 / sourceW,
        x1: g.x1 / sourceW,
        y0: (sourceH - yTopPt) / sourceH,
        y1: (sourceH - yBotPt) / sourceH,
      }));
    }
  }
  return rects;
}

// ============ 引擎：改进墨迹（基于现有投影 profile，Otsu+宽度模型增强） ============
function engineInk(stage, blk, query, blockNorm) {
  const text = getBlockExactText(blk) || getBlockSearchText(blk);
  const queryNorm = normalizePreciseText(query);
  const indexed = buildPlainTextIndex(text);
  if (!queryNorm || !indexed.text || !blockNorm) return [];
  const charCount = indexed.map.length;
  const blockW = blockNorm.x1 - blockNorm.x0;
  const blockH = blockNorm.y1 - blockNorm.y0;
  if (!charCount || blockW <= 0 || blockH <= 0) return [];

  const hits = findNormalizedTextHits(indexed.text, queryNorm, 12);
  if (!hits.length) return [];

  // 改进点1：Otsu 自适应阈值（替代原固定 avg-34），适应深色/发灰背景
  const visual = analyzeVisualTextBlockOtsu(stage, blockNorm);
  // 调试：把检测到的墨迹行带 bbox（橙色）暴露给调试层
  if (locateDebug && visual && Array.isArray(visual.lines)) {
    lastLocateDebug = { kind: 'ink', bands: visual.lines };
  }
  const explicitLines = splitIndexedLines(indexed.map);
  const lines = explicitLines.length > 1
    ? explicitLines
    : buildEstimatedLinesForVisualBlock(indexed.map, text, blockW, blockH, visual);
  const lineGeometries = buildVisualLineGeometries(blockNorm, lines.length, visual);
  const rects = [];

  hits.forEach((hit) => {
    lines.forEach((line, lineIdx) => {
      const hitStart = Math.max(hit.start, line.start);
      const hitEnd = Math.min(hit.end, line.end);
      if (hitEnd <= hitStart) return;
      const lineLen = Math.max(1, line.end - line.start);
      const colStart = hitStart - line.start;
      const colEnd = hitEnd - line.start;
      const geom = lineGeometries[lineIdx] || fallbackLineGeometry(blockNorm, lineIdx, lines.length);
      const lineW = Math.max(0.001, geom.x1 - geom.x0);
      const charPad = Math.min(lineW * 0.015, lineW / Math.max(8, lineLen * 2));
      rects.push(clampNormRect({
        x0: geom.x0 + (colStart / lineLen) * lineW - charPad,
        x1: geom.x0 + (colEnd / lineLen) * lineW + charPad,
        y0: geom.y0,
        y1: geom.y1,
      }));
    });
  });
  return mergeNearbyRects(rects.filter(Boolean)).slice(0, 12);
}

function findNormalizedTextHits(text, query, limit = 12) {
  const hits = [];
  let at = text.indexOf(query);
  while (at !== -1 && hits.length < limit) {
    hits.push({ start: at, end: at + query.length });
    at = text.indexOf(query, at + Math.max(1, query.length));
  }
  return hits;
}

function buildEstimatedLinesForVisualBlock(map, text, blockW, blockH, visual) {
  const visualLineCount = visual && visual.lines && visual.lines.length ? visual.lines.length : 0;
  if (visualLineCount > 1) return estimateIndexedLinesByCount(map, visualLineCount);
  return estimateIndexedLines(map, text, blockW, blockH);
}

function estimateIndexedLinesByCount(map, lineCount) {
  const charCount = map.length;
  const count = Math.max(1, Math.min(charCount, lineCount || 1));
  const charsPerLine = Math.ceil(charCount / count);
  const lines = [];
  for (let start = 0; start < charCount; start += charsPerLine) {
    lines.push({ start, end: Math.min(charCount, start + charsPerLine) });
  }
  return lines;
}

function buildVisualLineGeometries(blockNorm, lineCount, visual) {
  const count = Math.max(1, lineCount || 1);
  const lines = [];
  const visualLines = visual && Array.isArray(visual.lines) ? visual.lines : [];
  if (visualLines.length) {
    if (visualLines.length === 1 && count > 1) {
      for (let i = 0; i < count; i++) lines.push(fallbackLineGeometry(blockNorm, i, count));
      return lines;
    }
    for (let i = 0; i < count; i++) {
      const visualIndex = count === 1
        ? 0
        : Math.round((i / Math.max(1, count - 1)) * (visualLines.length - 1));
      lines.push(expandVisualLineGeometry(visualLines[Math.min(visualLines.length - 1, visualIndex)], blockNorm));
    }
    return lines;
  }
  for (let i = 0; i < count; i++) lines.push(fallbackLineGeometry(blockNorm, i, count));
  return lines;
}

function expandVisualLineGeometry(line, blockNorm) {
  if (!line) return fallbackLineGeometry(blockNorm, 0, 1);
  const blockW = blockNorm.x1 - blockNorm.x0;
  const blockH = blockNorm.y1 - blockNorm.y0;
  const padX = Math.max(0.002, blockW * 0.006);
  const padY = Math.max(0.0015, blockH * 0.025);
  return clampNormRect({
    x0: Math.max(blockNorm.x0, line.x0 - padX),
    x1: Math.min(blockNorm.x1, line.x1 + padX),
    y0: Math.max(blockNorm.y0, line.y0 - padY),
    y1: Math.min(blockNorm.y1, line.y1 + padY),
  }) || fallbackLineGeometry(blockNorm, 0, 1);
}

function fallbackLineGeometry(blockNorm, lineIdx, lineCount) {
  const count = Math.max(1, lineCount || 1);
  const blockW = blockNorm.x1 - blockNorm.x0;
  const blockH = blockNorm.y1 - blockNorm.y0;
  const lineH = blockH / count;
  const y0 = blockNorm.y0 + lineIdx * lineH + lineH * 0.16;
  const y1 = blockNorm.y0 + (lineIdx + 1) * lineH - lineH * 0.10;
  return clampNormRect({
    x0: blockNorm.x0 + blockW * 0.012,
    x1: blockNorm.x1 - blockW * 0.012,
    y0,
    y1,
  });
}

function analyzeVisualTextBlock(stage, blockNorm) {
  const source = getVisualAnalysisSource(stage);
  if (!source || !blockNorm) return null;
  const crop = normRectToPixelCrop(blockNorm, source.width, source.height);
  if (!crop || crop.width < 8 || crop.height < 6) return null;
  let imageData;
  try {
    imageData = source.ctx.getImageData(crop.x, crop.y, crop.width, crop.height);
  } catch (e) {
    console.warn('视觉文字定位读取像素失败:', e);
    return null;
  }
  const maskStats = buildInkMaskStats(imageData);
  const bands = detectInkBands(maskStats.rows, crop.width, crop.height);
  if (!bands.length) return null;
  const lines = bands.map((band) => {
    const cols = detectInkColumns(maskStats.mask, crop.width, crop.height, band);
    return clampNormRect({
      x0: (crop.x + cols.x0) / source.width,
      x1: (crop.x + cols.x1) / source.width,
      y0: (crop.y + band.y0) / source.height,
      y1: (crop.y + band.y1) / source.height,
    });
  }).filter(Boolean);
  return lines.length ? { lines } : null;
}

// 改进墨迹引擎用：Otsu 阈值版视觉分析。二值化用 Otsu（自适应），
// 行检测/列检测复用现有 detectInkBands/detectInkColumns。
function analyzeVisualTextBlockOtsu(stage, blockNorm) {
  const source = getVisualAnalysisSource(stage);
  if (!source || !blockNorm) return null;
  const crop = normRectToPixelCrop(blockNorm, source.width, source.height);
  if (!crop || crop.width < 8 || crop.height < 6) return null;
  let imageData;
  try { imageData = source.ctx.getImageData(crop.x, crop.y, crop.width, crop.height); }
  catch (e) { return null; }
  const mask = buildOtsuInkMask(imageData);
  if (!mask) return null;
  // Otsu mask → 行墨迹计数数组（detectInkBands 需要这个格式）
  const { width, height } = imageData;
  const rows = new Array(height).fill(0);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (mask[y * width + x]) rows[y]++;
  const bands = detectInkBands(rows, width, height);
  if (!bands.length) return null;
  const lines = bands.map((band) => {
    const cols = detectInkColumns(mask, width, height, band);
    return clampNormRect({
      x0: (crop.x + cols.x0) / source.width,
      x1: (crop.x + cols.x1) / source.width,
      y0: (crop.y + band.y0) / source.height,
      y1: (crop.y + band.y1) / source.height,
    });
  }).filter(Boolean);
  return lines.length ? { lines } : null;
}

function getVisualAnalysisSource(stage) {
  if (!stage) return null;
  const canvas = stage.querySelector && stage.querySelector('canvas');
  if (canvas && canvas.width && canvas.height) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    return ctx ? { ctx, width: canvas.width, height: canvas.height } : null;
  }
  const img = stage.querySelector && stage.querySelector('img');
  if (!img || !img.complete || !img.naturalWidth || !img.naturalHeight) return null;
  try {
    const cached = stage.__analysisCanvas;
    const canvasReady = cached && cached.width === img.naturalWidth && cached.height === img.naturalHeight;
    const workCanvas = canvasReady ? cached : document.createElement('canvas');
    if (!canvasReady) {
      workCanvas.width = img.naturalWidth;
      workCanvas.height = img.naturalHeight;
      const workCtx = workCanvas.getContext('2d', { willReadFrequently: true });
      workCtx.drawImage(img, 0, 0, workCanvas.width, workCanvas.height);
      stage.__analysisCanvas = workCanvas;
    }
    const ctx = workCanvas.getContext('2d', { willReadFrequently: true });
    return ctx ? { ctx, width: workCanvas.width, height: workCanvas.height } : null;
  } catch (e) {
    console.warn('图片视觉定位准备失败:', e);
    return null;
  }
}

function normRectToPixelCrop(rect, width, height) {
  if (!rect || !width || !height) return null;
  const padX = Math.max(1, Math.round((rect.x1 - rect.x0) * width * 0.01));
  const padY = Math.max(1, Math.round((rect.y1 - rect.y0) * height * 0.03));
  const x = Math.max(0, Math.floor(rect.x0 * width) - padX);
  const y = Math.max(0, Math.floor(rect.y0 * height) - padY);
  const right = Math.min(width, Math.ceil(rect.x1 * width) + padX);
  const bottom = Math.min(height, Math.ceil(rect.y1 * height) + padY);
  if (right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y };
}

function buildInkMaskStats(imageData) {
  const { width, height, data } = imageData;
  const mask = new Uint8Array(width * height);
  const rows = new Array(height).fill(0);
  let lumaSum = 0;
  let sampleCount = 0;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3];
    if (alpha < 16) continue;
    lumaSum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    sampleCount += 1;
  }
  const avg = sampleCount ? lumaSum / sampleCount : 255;
  const threshold = Math.max(70, Math.min(225, avg - (avg > 225 ? 24 : 34)));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const alpha = data[i + 3];
      if (alpha < 16) continue;
      const luma = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      if (luma < threshold) {
        mask[y * width + x] = 1;
        rows[y] += 1;
      }
    }
  }
  return { mask, rows };
}

function detectInkBands(rows, width, height) {
  if (!rows.length) return [];
  const smoothed = rows.map((value, idx) => (
    (rows[idx - 1] || 0) + value + (rows[idx + 1] || 0)
  ) / 3);
  const maxRow = Math.max(...smoothed);
  if (maxRow < 2) return [];
  const threshold = Math.max(2, Math.min(maxRow * 0.34, width * 0.014));
  const raw = [];
  let start = null;
  smoothed.forEach((value, idx) => {
    if (value >= threshold && start === null) start = idx;
    if ((value < threshold || idx === smoothed.length - 1) && start !== null) {
      const end = value < threshold ? idx : idx + 1;
      raw.push({ y0: start, y1: end });
      start = null;
    }
  });
  const maxGap = Math.max(2, Math.round(height * 0.01));
  const merged = [];
  raw.forEach((band) => {
    const last = merged[merged.length - 1];
    if (last && band.y0 - last.y1 <= maxGap) {
      last.y1 = band.y1;
    } else {
      merged.push({ ...band });
    }
  });
  return merged
    .map(b => ({ y0: Math.max(0, b.y0 - 2), y1: Math.min(height, b.y1 + 2) }))
    .filter(b => b.y1 - b.y0 >= 2);
}

function detectInkColumns(mask, width, height, band) {
  const cols = new Array(width).fill(0);
  const y0 = Math.max(0, Math.floor(band.y0));
  const y1 = Math.min(height, Math.ceil(band.y1));
  for (let y = y0; y < y1; y++) {
    const offset = y * width;
    for (let x = 0; x < width; x++) {
      if (mask[offset + x]) cols[x] += 1;
    }
  }
  const maxCol = Math.max(...cols);
  if (maxCol < 1) return { x0: 0, x1: width };
  const threshold = Math.max(1, Math.min(maxCol * 0.28, Math.max(1, (y1 - y0) * 0.16)));
  let left = 0;
  let right = width - 1;
  while (left < width && cols[left] < threshold) left += 1;
  while (right > left && cols[right] < threshold) right -= 1;
  const pad = Math.max(2, Math.round(width * 0.006));
  return {
    x0: Math.max(0, left - pad),
    x1: Math.min(width, right + pad + 1),
  };
}

function getBlockExactText(blk) {
  if (!blk) return '';
  if (blk.text) return String(blk.text);
  if (Array.isArray(blk.list_items)) return blk.list_items.join('\n');
  if (blk.table_body) return stripHtml(blk.table_body);
  const captions = blk.image_caption || blk.chart_caption || blk.caption || blk.table_caption || [];
  if (Array.isArray(captions)) return captions.join('\n');
  return String(captions || '');
}

function buildPlainTextIndex(text) {
  const source = String(text || '');
  let normalized = '';
  const map = [];
  let line = 0;
  for (let offset = 0; offset < source.length;) {
    const cp = source.codePointAt(offset);
    const ch = String.fromCodePoint(cp);
    const next = offset + ch.length;
    if (ch === '\n') line += 1;
    const norm = normalizePreciseText(ch);
    if (norm) {
      Array.from(norm).forEach((nch) => {
        normalized += nch;
        map.push({ sourceOffset: offset, line });
      });
    }
    offset = next;
  }
  return { text: normalized, map };
}

function splitIndexedLines(map) {
  const lines = [];
  if (!map.length) return lines;
  let currentLine = map[0].line;
  let start = 0;
  map.forEach((entry, idx) => {
    if (entry.line !== currentLine) {
      lines.push({ start, end: idx });
      start = idx;
      currentLine = entry.line;
    }
  });
  lines.push({ start, end: map.length });
  return lines.filter(l => l.end > l.start);
}

function estimateIndexedLines(map, text, blockW, blockH) {
  const charCount = Math.max(1, map.length);
  const cjkCount = (String(text || '').match(/[\u3400-\u9fff]/g) || []).length;
  const aspect = cjkCount > charCount * 0.45 ? 1 : 0.56;
  const estimatedLineCount = Math.max(1, Math.min(12, Math.round(Math.sqrt(charCount * aspect * blockH / Math.max(blockW, 0.001)))));
  const charsPerLine = Math.ceil(charCount / estimatedLineCount);
  const lines = [];
  for (let start = 0; start < charCount; start += charsPerLine) {
    lines.push({ start, end: Math.min(charCount, start + charsPerLine) });
  }
  return lines;
}

function normalizePreciseText(text) {
  return String(text || '').toLowerCase().replace(/\s+/g, '');
}

function mergeNearbyRects(rects) {
  const out = [];
  rects
    .filter(Boolean)
    .sort((a, b) => ((a.y0 + a.y1) / 2) - ((b.y0 + b.y1) / 2) || a.x0 - b.x0)
    .forEach((rect) => {
    const last = out[out.length - 1];
    const sameLine = last && Math.abs(((last.y0 + last.y1) / 2) - ((rect.y0 + rect.y1) / 2)) < 0.01;
    const close = sameLine && rect.x0 <= last.x1 + 0.008;
    if (close) {
      last.x1 = Math.max(last.x1, rect.x1);
      last.y0 = Math.min(last.y0, rect.y0);
      last.y1 = Math.max(last.y1, rect.y1);
    } else {
      out.push({ ...rect });
    }
  });
  return out;
}

function renderPreciseTextRects(layer, rects, source) {
  rects.forEach((norm) => {
    const rect = document.createElement('div');
    rect.className = 'pdf-text-selection-rect' + (source === 'visual' ? ' visual' : '');
    rect.style.left = `${norm.x0 * 100}%`;
    rect.style.top = `${norm.y0 * 100}%`;
    rect.style.width = `${(norm.x1 - norm.x0) * 100}%`;
    rect.style.height = `${(norm.y1 - norm.y0) * 100}%`;
    layer.appendChild(rect);
  });
}

// 调试可视化：把引擎中间态（字符连通域/墨迹行带）画成半透明框，便于排查定位。
// kind: 'char'(字符bbox紫色) / 'band'(墨迹行带橙色) / 'ink-item'(连通域引擎命中的字符段红色)
function renderDebugRects(layer, rects, kind) {
  if (!locateDebug || !layer || !Array.isArray(rects)) return;
  rects.forEach((norm) => {
    if (!norm) return;
    const rect = document.createElement('div');
    rect.className = 'pdf-debug-rect debug-' + kind;
    rect.style.left = `${norm.x0 * 100}%`;
    rect.style.top = `${norm.y0 * 100}%`;
    rect.style.width = `${(norm.x1 - norm.x0) * 100}%`;
    rect.style.height = `${(norm.y1 - norm.y0) * 100}%`;
    layer.appendChild(rect);
  });
}

function scrollPdfViewerToTextRects(container, pageBox, stage, rects) {
  if (!container || !pageBox || !stage || !rects.length) return;
  const union = unionNormRects(rects);
  if (!union) return;
  const centerY = ((union.y0 + union.y1) / 2) * stage.offsetHeight;
  const target = pageBox.offsetTop + stage.offsetTop + centerY - Math.max(96, container.clientHeight * 0.42);
  container.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
}

function scrollImageViewerToTextRects(rects) {
  if (!rects.length) return;
  const union = unionNormRects(rects);
  if (!union) return;
  const box = $('source-image-box');
  const container = $('pdf-viewer');
  if (!box || !container) return;
  const target = box.offsetTop + ((union.y0 + union.y1) / 2) * box.offsetHeight - Math.max(80, container.clientHeight * 0.42);
  container.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
}

function unionNormRects(rects) {
  const valid = rects.filter(Boolean);
  if (!valid.length) return null;
  return valid.reduce((acc, r) => ({
    x0: Math.min(acc.x0, r.x0),
    y0: Math.min(acc.y0, r.y0),
    x1: Math.max(acc.x1, r.x1),
    y1: Math.max(acc.y1, r.y1),
  }), { ...valid[0] });
}

function clampNormRect(rect) {
  const out = {
    x0: Math.max(0, Math.min(1, rect.x0)),
    y0: Math.max(0, Math.min(1, rect.y0)),
    x1: Math.max(0, Math.min(1, rect.x1)),
    y1: Math.max(0, Math.min(1, rect.y1)),
  };
  if (out.x1 <= out.x0 || out.y1 <= out.y0) return null;
  return out;
}

function normalizePdfBbox(bbox, stage) {
  if (!bbox || bbox.length < 4) return null;
  const nums = bbox.slice(0, 4).map(v => Number(v));
  if (nums.some(v => !Number.isFinite(v))) return null;
  const maxAbs = Math.max(...nums.map(v => Math.abs(v)));
  const mode = $('bbox-mode') ? $('bbox-mode').value : 'thousand';
  const rect = stage ? stage.getBoundingClientRect() : null;
  const sourceWidth = Number(stage && stage.dataset && stage.dataset.sourceWidth);
  const sourceHeight = Number(stage && stage.dataset && stage.dataset.sourceHeight);
  let [x0, y0, x1, y1] = nums;
  const coordMode = resolveBboxCoordMode(mode, nums, stage, rect, sourceWidth, sourceHeight);
  if (coordMode === 'unit') {
    // already normalized
  } else if (coordMode === 'page') {
    if (!sourceWidth || !sourceHeight) return null;
    x0 /= sourceWidth; x1 /= sourceWidth;
    y0 /= sourceHeight; y1 /= sourceHeight;
  } else if (coordMode === 'pixel') {
    if (!rect || !rect.width || !rect.height) return null;
    const pixelWidth = Number(stage && stage.dataset && stage.dataset.naturalWidth) || rect.width;
    const pixelHeight = Number(stage && stage.dataset && stage.dataset.naturalHeight) || rect.height;
    x0 /= pixelWidth; x1 /= pixelWidth;
    y0 /= pixelHeight; y1 /= pixelHeight;
  } else {
    x0 /= 1000; x1 /= 1000;
    y0 /= 1000; y1 /= 1000;
  }
  x0 = Math.max(0, Math.min(1, x0));
  y0 = Math.max(0, Math.min(1, y0));
  x1 = Math.max(0, Math.min(1, x1));
  y1 = Math.max(0, Math.min(1, y1));
  if (x1 <= x0 || y1 <= y0) return null;
  return { x0, y0, x1, y1 };
}

function resolveBboxCoordMode(mode, nums, stage, rect, sourceWidth, sourceHeight) {
  if (mode !== 'auto') return mode;
  const [x0, y0, x1, y1] = nums;
  const maxAbs = Math.max(...nums.map(v => Math.abs(v)));
  if (maxAbs <= 1) return 'unit';

  // UOCR 与 MinerU 的 bbox 实测均为 0-1000 归一化（MinerU 全部坐标值 ≤ 1000，
  // page_number 等页脚块 y≈924-936 对应底部 92% 位置，证实非 PDF pt 坐标）。
  // 故 maxAbs 在 0-1000 区间内一律按 thousand（÷1000）处理，不再因「数值小于
  // 页面尺寸」误判成 page 坐标——那会让 sample.pdf 等小数值 bbox 除以页宽/页高，
  // 导致定位漂移。只有当坐标值明显超过 1000（如真正的 PDF pt 或像素坐标）时，
  // 才进入 page/pixel 启发式兜底。
  if (maxAbs <= 1000) return 'thousand';

  // 大数值坐标：判断是 PDF 页面坐标（pt）还是预览像素
  const pageLike = sourceWidth && sourceHeight
    && x0 >= 0 && y0 >= 0
    && x1 <= sourceWidth * 1.08
    && y1 <= sourceHeight * 1.08;
  if (pageLike) return 'page';

  const naturalWidth = Number(stage && stage.dataset && stage.dataset.naturalWidth);
  const naturalHeight = Number(stage && stage.dataset && stage.dataset.naturalHeight);
  const naturalLike = naturalWidth && naturalHeight
    && x0 >= 0 && y0 >= 0
    && x1 <= naturalWidth * 1.08
    && y1 <= naturalHeight * 1.08;
  if (naturalLike) return 'pixel';

  const previewLike = rect && rect.width && rect.height
    && x0 >= 0 && y0 >= 0
    && x1 <= rect.width * 1.08
    && y1 <= rect.height * 1.08;
  if (previewLike) return 'pixel';

  return 'thousand';
}

function setLocatorHint(blk, pageNum, bbox) {
  const type = blk ? blockLabel(blk) : '内容块';
  $('locator-hint').textContent = `已定位 P${pageNum} · ${type} · ${formatBbox(bbox)}`;
}

function clearLocatorHint() {
  $('locator-hint').textContent = '内容块定位';
  document.querySelectorAll('.md-block.located-current').forEach(el => el.classList.remove('located-current'));
}

function blockLabel(blk) {
  if (!blk) return '内容块';
  if (blk.type === 'text' && blk.text_level) return `标题 L${blk.text_level}`;
  const map = { text: '文本', table: '表格', image: '图片', chart: '图表', equation: '公式', list: '列表' };
  return map[blk.type] || (blk.type || '内容块');
}

function formatBbox(bbox) {
  if (!bbox || bbox.length < 4) return '无 bbox';
  return '[' + bbox.slice(0, 4).map(v => Number(v).toFixed(Number(v) % 1 === 0 ? 0 : 3)).join(', ') + ']';
}

function schedulePdfPageInfoUpdate() {
  if (pdfScrollTicking) return;
  pdfScrollTicking = true;
  requestAnimationFrame(() => {
    pdfScrollTicking = false;
    updateCurrentPdfPageFromScroll();
  });
}

function updateCurrentPdfPageFromScroll() {
  if (!pdfDoc) return;
  const container = $('pdf-viewer');
  const marker = container.scrollTop + container.clientHeight * 0.28;
  let current = 1;
  container.querySelectorAll('.pdf-page').forEach((pageBox) => {
    if (pageBox.offsetTop <= marker) current = Number(pageBox.dataset.page) || current;
  });
  if (current !== pdfPageNum) setPdfPageNum(current);
}

function setPdfPageNum(num) {
  pdfPageNum = Math.max(1, Math.min(pdfTotalPages || 1, num));
  $('pdf-page-info').textContent = pdfTotalPages ? `${pdfPageNum} / ${pdfTotalPages}` : '未加载';
  $('pdf-prev').disabled = !pdfDoc || pdfPageNum <= 1;
  $('pdf-next').disabled = !pdfDoc || pdfPageNum >= pdfTotalPages;
}

// ============ 对比弹窗（三类型） ============
function bindCompare() { $('compare-btn').addEventListener('click', () => openCompare(resultMap.uocr, resultMap.mineru)); }

function openCompare(aData, bData) {
  if (!aData || !bData) { toast('需要两个后端的结果才能对比', 'error'); return; }
  const a = (aData.results && Object.values(aData.results)[0]) || {};
  const b = (bData.results && Object.values(bData.results)[0]) || {};
  renderMdDiff(a.md_content||'', b.md_content||'');
  renderClDiff(a.content_list, b.content_list);
  renderStats(a, b, timeMap);
  document.querySelectorAll('.mtab').forEach(t => t.classList.toggle('active', t.dataset.mtab === 'md-diff'));
  document.querySelectorAll('.mtab-pane').forEach(p => p.classList.toggle('active', p.id === 'mtab-md-diff'));
  $('compare-modal').classList.remove('hidden');
}

function renderMdDiff(aMd, bMd) {
  const rows = buildAlignedLineRows(aMd || '', bMd || '');
  let added = 0, removed = 0, changed = 0;
  rows.forEach(r => { if (r.type === 'added') added++; else if (r.type === 'removed') removed++; else if (r.type === 'changed') changed++; });
  const rowsHtml = rows.map(renderDiffRow).join('');
  $('md-diff-output').innerHTML = `
    <div class="diff-summary"><span class="del">-${removed} 行</span><span class="add">+${added} 行</span><span class="chg">~${changed} 处改</span></div>
    <div class="diff-panel">
      <div class="diff-row diff-row-head">
        <div class="diff-panel-header left">Unlimited-OCR</div>
        <div class="diff-panel-header right">MinerU</div>
      </div>
      <div class="diff-lines">${rowsHtml}</div>
    </div>`;
}

// 行级 diff：先用 jsdiff 的 diffLines 分块，再把紧邻的"删除行块"和"新增行块"里
// 内容相似（而非完全一样）的行两两配对成 changed，避免整段被判成"删光重打"，
// 也为下面的字符级高亮提供配对基础。
function buildAlignedLineRows(aText, bText) {
  const changes = Diff.diffLines(aText, bText);
  const rows = [];
  let i = 0;
  while (i < changes.length) {
    const c = changes[i];
    if (!c.added && !c.removed) {
      splitDiffValue(c.value).forEach(t => rows.push({ type: 'same', left: t, right: t }));
      i++;
      continue;
    }
    const oldLines = [], newLines = [];
    while (i < changes.length && changes[i].removed) { oldLines.push(...splitDiffValue(changes[i].value)); i++; }
    while (i < changes.length && changes[i].added) { newLines.push(...splitDiffValue(changes[i].value)); i++; }
    rows.push(...pairChangedLines(oldLines, newLines));
  }
  return rows;
}

function splitDiffValue(value) {
  const arr = value.split('\n');
  if (arr.length && arr[arr.length - 1] === '') arr.pop();
  return arr;
}

const DIFF_SIM_THRESHOLD = 0.4;

// 贪心配对：相似度最高的一对先配上，直至没有候选超过阈值；配不上的行各自算纯删除/纯新增
function pairChangedLines(oldLines, newLines) {
  const candidates = [];
  for (let oi = 0; oi < oldLines.length; oi++) {
    for (let ni = 0; ni < newLines.length; ni++) {
      const sim = textSimilarity(oldLines[oi], newLines[ni]);
      if (sim >= DIFF_SIM_THRESHOLD) candidates.push({ oi, ni, sim });
    }
  }
  candidates.sort((a, b) => b.sim - a.sim);
  const matched = new Map();
  const usedNew = new Set();
  for (const cand of candidates) {
    if (matched.has(cand.oi) || usedNew.has(cand.ni)) continue;
    matched.set(cand.oi, cand.ni);
    usedNew.add(cand.ni);
  }
  const rows = [];
  for (let oi = 0; oi < oldLines.length; oi++) {
    if (matched.has(oi)) rows.push({ type: 'changed', left: oldLines[oi], right: newLines[matched.get(oi)] });
    else rows.push({ type: 'removed', left: oldLines[oi], right: '' });
  }
  for (let ni = 0; ni < newLines.length; ni++) {
    if (!usedNew.has(ni)) rows.push({ type: 'added', left: '', right: newLines[ni] });
  }
  return rows;
}

// Dice 系数（字符 bigram 重叠度）：中英文混排都能给出合理相似度，短串退化为整串比较
function textSimilarity(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const bigrams = (s) => {
    const m = new Map();
    for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); }
    return m;
  };
  const ma = bigrams(a), mb = bigrams(b);
  let inter = 0;
  for (const [g, cnt] of ma) if (mb.has(g)) inter += Math.min(cnt, mb.get(g));
  let totalA = 0; for (const cnt of ma.values()) totalA += cnt;
  let totalB = 0; for (const cnt of mb.values()) totalB += cnt;
  const total = totalA + totalB;
  return total ? (2 * inter / total) : 1;
}

// 左右两侧放进同一个 .diff-row（grid 两列），保证同一逻辑行左右等高——
// 不会因为某一侧文本更长换行撑高，就把后面所有行相对另一侧"挤歪"错位。
function renderDiffRow(row) {
  let left, right;
  if (row.type === 'same') {
    const t = escapeHtml(row.left) || ' ';
    left = `<div class="diff-line unchanged">${t}</div>`;
    right = `<div class="diff-line unchanged">${t}</div>`;
  } else if (row.type === 'removed') {
    left = `<div class="diff-line removed">${escapeHtml(row.left) || ' '}</div>`;
    right = `<div class="diff-line empty"> </div>`;
  } else if (row.type === 'added') {
    left = `<div class="diff-line empty"> </div>`;
    right = `<div class="diff-line added">${escapeHtml(row.right) || ' '}</div>`;
  } else {
    // changed：两侧同一行都渲染，内部用字符级 diff 精确高亮具体改动的字符
    const inline = inlineCharDiffHtml(row.left, row.right);
    left = `<div class="diff-line changed">${inline.left}</div>`;
    right = `<div class="diff-line changed">${inline.right}</div>`;
  }
  return `<div class="diff-row">${left}${right}</div>`;
}

// 字符级 diff：两段内容很接近时，精确高亮"具体哪几个字符"变了，而不是整行/整块标色。
// maxVisible 限制展示字符数（供 Content List 里的长文本块截断用），超长文本直接跳过逐字符比较避免卡顿。
function inlineCharDiffHtml(oldStr, newStr, maxVisible = Infinity) {
  if (oldStr === newStr) {
    const t = escapeHtml(capText(oldStr, maxVisible));
    return { left: t || ' ', right: t || ' ' };
  }
  if (oldStr.length + newStr.length > 3000) {
    return { left: escapeHtml(capText(oldStr, maxVisible)) || ' ', right: escapeHtml(capText(newStr, maxVisible)) || ' ' };
  }
  const parts = Diff.diffChars(oldStr, newStr);
  let left = '', right = '', leftLen = 0, rightLen = 0, leftDone = false, rightDone = false;
  for (const p of parts) {
    if (leftDone && rightDone) break;
    if (p.added) {
      if (!rightDone) rightDone = appendCapped('right');
    } else if (p.removed) {
      if (!leftDone) leftDone = appendCapped('left');
    } else {
      if (!leftDone) leftDone = appendCapped('left');
      if (!rightDone) rightDone = appendCapped('right');
    }
    function appendCapped(side) {
      const isLeft = side === 'left';
      const len = isLeft ? leftLen : rightLen;
      const remain = maxVisible - len;
      if (remain <= 0) { if (isLeft) left += '…'; else right += '…'; return true; }
      const chunk = p.value.slice(0, remain);
      const html = escapeHtml(chunk);
      const wrapped = p.added ? `<mark class="diff-inline-add">${html}</mark>`
        : p.removed ? `<mark class="diff-inline-del">${html}</mark>` : html;
      if (isLeft) left += wrapped; else right += wrapped;
      const newLen = len + p.value.length;
      if (isLeft) leftLen = newLen; else rightLen = newLen;
      if (newLen >= maxVisible) { if (isLeft) left += '…'; else right += '…'; return true; }
      return false;
    }
  }
  return { left: left || ' ', right: right || ' ' };
}

function capText(s, maxVisible) {
  if (!isFinite(maxVisible) || s.length <= maxVisible) return s;
  return s.slice(0, maxVisible) + '…';
}

function renderClDiff(aCl, bCl) {
  if (!aCl && !bCl) { $('cl-diff-output').innerHTML = '<span class="placeholder">无 content_list 数据</span>'; return; }
  aCl = aCl||[]; bCl = bCl||[];
  // 按 page_idx 分组
  const byPage = (cl) => { const m={}; cl.forEach(b=>{const p=b.page_idx??0; (m[p]=m[p]||[]).push(b);}); return m; };
  const am = byPage(aCl), bm = byPage(bCl);
  const pages = [...new Set([...Object.keys(am), ...Object.keys(bm)])].sort((x,y)=>+x-+y);

  let added=0, removed=0, changed=0;
  let html = '';
  for (const p of pages) {
    const A = am[p]||[], B = bm[p]||[];
    // 块级差异：用 (type+文本摘要) 作为对齐键，跑 LCS（diffArrays）
    const keyOf = (b) => {
      const t = b.type==='text'&&b.text_level ? `text_L${b.text_level}` : (b.type||'text');
      const raw = blockRawText(b);
      return `${t}::${normalizeSearchText(raw).slice(0,60)}`;
    };
    const changes = Diff.diffArrays(A.map(keyOf), B.map(keyOf));
    // 每个逻辑行输出为一个统一的 row（左右块配一对，配不上的一侧留空），
    // 而不是左右各自流动的两个列表——避免某侧块内容更长撑高后，后面的行跟着错位。
    const rows = [];
    let ai = 0, bi = 0, ci = 0;
    while (ci < changes.length) {
      const c = changes[ci];
      if (!c.added && !c.removed) {
        const n = c.value.length;
        for (let k=0;k<n;k++) rows.push({ type: 'unchanged', leftBlock: A[ai+k], rightBlock: B[bi+k] });
        ai += n; bi += n; ci++;
        continue;
      }
      const oldBlocks = [];
      while (ci < changes.length && changes[ci].removed) { const n = changes[ci].value.length; for (let k=0;k<n;k++) oldBlocks.push(A[ai+k]); ai += n; ci++; }
      const newBlocks = [];
      while (ci < changes.length && changes[ci].added) { const n = changes[ci].value.length; for (let k=0;k<n;k++) newBlocks.push(B[bi+k]); bi += n; ci++; }
      rows.push(...pairChangedBlocks(oldBlocks, newBlocks));
    }
    removed += rows.filter(r=>r.type==='removed').length;
    added += rows.filter(r=>r.type==='added').length;
    changed += rows.filter(r=>r.type==='changed').length;
    html += `<div class="cl-diff-page"><div class="cl-diff-page-head">第 ${+p+1} 页 · 左 ${A.length} 块 / 右 ${B.length} 块</div>
      <div class="cl-block-list">${rows.map(clRowHtml).join('') || '<span class="placeholder">（空）</span>'}</div></div>`;
  }
  const summary = `<div class="diff-summary"><span class="del">-${removed} 块</span><span class="add">+${added} 块</span><span class="chg">~${changed} 处改</span><span class="pages">共 ${pages.length} 页</span></div>`;
  $('cl-diff-output').innerHTML = summary + (html || '<span class="placeholder">无差异</span>');
}

function blockRawText(b) {
  return b.text || stripHtml(b.table_body||b.html||'') || (b.list_items||[]).join(' ') || '';
}

const CL_BLOCK_DISPLAY_CAP = 80;

// 紧邻的删除块 / 新增块之间，按文本相似度贪心配对成"改动"块，输出统一的 row 列表
// （配不上的一侧留空）；与 pairChangedLines 是同一套配对逻辑，只是配对对象从
// "行文本"换成"内容块的文本"。
function pairChangedBlocks(oldBlocks, newBlocks) {
  const candidates = [];
  for (let oi = 0; oi < oldBlocks.length; oi++) {
    for (let ni = 0; ni < newBlocks.length; ni++) {
      const sim = textSimilarity(blockRawText(oldBlocks[oi]), blockRawText(newBlocks[ni]));
      if (sim >= DIFF_SIM_THRESHOLD) candidates.push({ oi, ni, sim });
    }
  }
  candidates.sort((a, b) => b.sim - a.sim);
  const matched = new Map();
  const usedNew = new Set();
  for (const cand of candidates) {
    if (matched.has(cand.oi) || usedNew.has(cand.ni)) continue;
    matched.set(cand.oi, cand.ni);
    usedNew.add(cand.ni);
  }
  const rows = [];
  for (let oi = 0; oi < oldBlocks.length; oi++) {
    if (matched.has(oi)) {
      const ni = matched.get(oi);
      const diff = inlineCharDiffHtml(blockRawText(oldBlocks[oi]), blockRawText(newBlocks[ni]), CL_BLOCK_DISPLAY_CAP);
      rows.push({ type: 'changed', leftBlock: oldBlocks[oi], rightBlock: newBlocks[ni], leftDiffHtml: diff.left, rightDiffHtml: diff.right });
    } else {
      rows.push({ type: 'removed', leftBlock: oldBlocks[oi], rightBlock: null });
    }
  }
  for (let ni = 0; ni < newBlocks.length; ni++) {
    if (!usedNew.has(ni)) rows.push({ type: 'added', leftBlock: null, rightBlock: newBlocks[ni] });
  }
  return rows;
}

// 同一逻辑行的左右两个块放进同一个 .cl-row（grid 两列），保证左右等高对齐
function clRowHtml(row) {
  let left, right;
  if (row.type === 'unchanged') {
    left = clBlockHtml(row.leftBlock, 'unchanged');
    right = clBlockHtml(row.rightBlock, 'unchanged');
  } else if (row.type === 'removed') {
    left = clBlockHtml(row.leftBlock, 'removed');
    right = '<div class="cl-block empty"> </div>';
  } else if (row.type === 'added') {
    left = '<div class="cl-block empty"> </div>';
    right = clBlockHtml(row.rightBlock, 'added');
  } else {
    left = clBlockHtml(row.leftBlock, 'changed', row.leftDiffHtml);
    right = clBlockHtml(row.rightBlock, 'changed', row.rightDiffHtml);
  }
  return `<div class="cl-row">${left}${right}</div>`;
}

function clBlockHtml(b, cls, diffHtml) {
  const t = b.type||'text';
  const label = t==='text'&&b.text_level?`text(L${b.text_level})`:t;
  let body;
  if (cls === 'changed' && diffHtml != null) {
    body = diffHtml;
  } else {
    const full = b.text||b.table_body||'';
    const txt = full.slice(0, CL_BLOCK_DISPLAY_CAP);
    body = escapeHtml(txt) + (full.length > CL_BLOCK_DISPLAY_CAP ? '…' : '');
  }
  return `<div class="cl-block ${cls}"><span class="cl-type">${label}</span>${body}</div>`;
}

function renderStats(a, b, times) {
  const stat = (cl) => {
    cl = cl||[];
    return {
      blocks: cl.length,
      titles: cl.filter(x=>x.text_level||x.type==='title').length,
      equations: cl.filter(x=>x.type==='equation').length,
      tables: cl.filter(x=>x.type==='table').length,
      lists: cl.filter(x=>x.type==='list').length,
    };
  };
  const sa = { ...stat(a.content_list), mdChars: (a.md_content||'').length, time: times.uocr||'-' };
  const sb = { ...stat(b.content_list), mdChars: (b.md_content||'').length, time: times.mineru||'-' };
  const rows = [
    ['Markdown 字符数', sa.mdChars, sb.mdChars],
    ['内容块数', sa.blocks, sb.blocks],
    ['标题数', sa.titles, sb.titles],
    ['公式数', sa.equations, sb.equations],
    ['表格数', sa.tables, sb.tables],
    ['列表数', sa.lists, sb.lists],
    ['解析耗时(秒)', sa.time, sb.time],
  ];
  let html = '<table><thead><tr><th>指标</th><th class="stat-left">Unlimited-OCR</th><th class="stat-right">MinerU</th><th>差异</th></tr></thead><tbody>';
  for (const [name, va, vb] of rows) {
    let diff = '', cls = 'stat-diff zero';
    if (typeof va === 'number' && typeof vb === 'number') {
      const d = vb - va;
      diff = (d>0?'+':'') + d; cls = d===0?'stat-diff zero':(d>0?'stat-diff pos':'stat-diff neg');
    }
    html += `<tr><td>${name}</td><td class="stat-left">${va}</td><td class="stat-right">${vb}</td><td class="${cls}">${diff}</td></tr>`;
  }
  html += '</tbody></table>';
  $('stats-output').innerHTML = html;
}

// ============ 批量解析 ============
function bindBatch() {
  $('batch-btn').addEventListener('click', () => { $('batch-modal').classList.remove('hidden'); loadBatchList(); });
  $('batch-refresh').addEventListener('click', loadBatchList);
  $('batch-run').addEventListener('click', runBatch);
  $('concurrency-run').addEventListener('click', runConcurrentTest);
}
async function loadBatchList() {
  try {
    const list = await (await fetch('api/testfiles')).json();
    const tbody = $('batch-tbody');
    if (!list.length) { tbody.innerHTML = '<tr><td colspan="4" class="placeholder">test_files/ 目录为空，请放入测试 PDF</td></tr>'; $('batch-summary').textContent=''; return; }
    tbody.innerHTML = list.map((f, rowIndex) => {
      const r = batchResults[f.name] || {};
      return `<tr data-name="${escapeHtml(f.name)}" data-row="${rowIndex}">
        <td>${escapeHtml(f.name)}<br><span style="color:#9ca3af;font-size:10px;">${(f.size/1024).toFixed(0)}KB</span></td>
        <td id="batch-uocr-${rowIndex}">${batchStatusCell(r.uocr)}</td>
        <td id="batch-mineru-${rowIndex}">${batchStatusCell(r.mineru)}</td>
        <td><div class="b-actions">
          <button class="btn-mini batch-view" data-name="${escapeAttr(f.name)}" data-backend="uocr" ${r.uocr&&r.uocr.data?'':'disabled'}>UOCR</button>
          <button class="btn-mini batch-view" data-name="${escapeAttr(f.name)}" data-backend="mineru" ${r.mineru&&r.mineru.data?'':'disabled'}>MinerU</button>
          <button class="btn-mini batch-compare" data-name="${escapeAttr(f.name)}" ${r.uocr&&r.uocr.data&&r.mineru&&r.mineru.data?'':'disabled'}>对比</button>
        </div></td></tr>`;
    }).join('');
    $('batch-summary').textContent = `${list.length} 个文件`;
    bindBatchRowActions(tbody);
  } catch(e) { $('batch-tbody').innerHTML = `<tr><td colspan="4" class="placeholder" style="color:#ef4444;">加载失败: ${escapeHtml(errorText(e))}</td></tr>`; }
}

function bindBatchRowActions(tbody) {
  tbody.querySelectorAll('.batch-view').forEach(btn => btn.addEventListener('click', () => {
    batchView(btn.dataset.name, btn.dataset.backend);
  }));
  tbody.querySelectorAll('.batch-compare').forEach(btn => btn.addEventListener('click', () => {
    batchCompare(btn.dataset.name);
  }));
}

function batchStatusCell(s) {
  if (!s) return '<span class="b-status pending">等待</span>';
  if (s.status === 'running') return '<span class="b-status running"><span class="spin">↻</span> 解析中</span>';
  if (s.status === 'done') return `<span class="b-status done">${formatMetricText(s)}</span>`;
  if (s.status === 'skipped') return '<span class="b-status skipped">未执行</span>';
  if (s.status === 'fail') return `<span class="b-status fail" title="${escapeHtml(s.error||'')}">失败</span>`;
  return '<span class="b-status pending">等待</span>';
}

function formatMetricText(metric) {
  if (!metric) return '-';
  const time = metric.time !== undefined && metric.time !== null ? `${metric.time}s` : '-';
  const avg = metric.avg_page_time !== undefined && metric.avg_page_time !== null ? `${metric.avg_page_time}s/页` : '';
  const pages = metric.page_count ? `${metric.page_count}页` : '';
  return [time, avg, pages].filter(Boolean).join(' · ');
}

async function runConcurrentTest() {
  const pageConfig = validatePageRange();
  if (!pageConfig.ok) { toast(pageConfig.message, 'error'); return; }
  const list = await (await fetch('api/testfiles')).json();
  if (!list.length) { toast('test_files 为空', 'error'); return; }
  const backendMode = $('concurrency-backend').value;
  const backends = backendMode === 'both' ? ['uocr', 'mineru'] : [backendMode];
  const concurrency = clampInt($('concurrency-level').value, 1, 8, 2);
  const rounds = clampInt($('concurrency-rounds').value, 1, 10, 1);
  $('concurrency-level').value = String(concurrency);
  $('concurrency-rounds').value = String(rounds);

  const controller = new AbortController();
  currentAbortController = controller;
  currentWorkKind = 'concurrency';
  setWorkBusy(true, '并发中');
  const summary = $('concurrency-summary');
  const output = $('concurrency-results');
  output.innerHTML = '';
  summary.textContent = '正在准备测试文件...';

  try {
    const sources = await prepareConcurrentSources(list, pageConfig, controller.signal);
    const jobs = [];
    for (let round = 1; round <= rounds; round++) {
      sources.forEach(source => {
        backends.forEach(backend => jobs.push({ source, backend, round }));
      });
    }
    if (!jobs.length) throw new Error('没有可测试任务');

    let completed = 0, ok = 0, fail = 0;
    const startedAt = performance.now();
    const queue = jobs.slice();
    const workerCount = Math.min(concurrency, queue.length);
    summary.textContent = `并发 ${workerCount} · ${jobs.length} 个请求 · 运行中`;

    const runWorker = async () => {
      while (queue.length && !controller.signal.aborted) {
        const job = queue.shift();
        const row = { file: job.source.name, backend: job.backend, round: job.round };
        try {
          const metric = await parseConcurrentJob(job, pageConfig, controller.signal);
          ok += 1;
          appendConcurrencyRow({ ...row, ok: true, ...metric });
        } catch(e) {
          fail += 1;
          appendConcurrencyRow({ ...row, ok: false, error: errorText(e) });
        } finally {
          completed += 1;
          const elapsed = ((performance.now() - startedAt) / 1000).toFixed(1);
          summary.textContent = `并发 ${workerCount} · ${completed}/${jobs.length} · 成功 ${ok} · 失败 ${fail} · ${elapsed}s`;
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, runWorker));
    const totalSeconds = (performance.now() - startedAt) / 1000;
    if (controller.signal.aborted) {
      toast('并发测试已取消', 'error');
    } else {
      const avgReq = ok ? (totalSeconds / ok).toFixed(2) : '-';
      summary.textContent = `完成 · 并发 ${workerCount} · 成功 ${ok}/${jobs.length} · 失败 ${fail} · 总耗时 ${totalSeconds.toFixed(1)}s · 平均 ${avgReq}s/请求`;
      toast('并发测试完成', fail ? 'error' : 'success');
    }
  } catch(e) {
    if (isAbortError(e) || controller.signal.aborted) {
      toast('并发测试已取消', 'error');
    } else {
      summary.textContent = '并发测试失败';
      toast('并发测试失败: ' + errorText(e), 'error');
    }
  } finally {
    if (currentAbortController === controller) currentAbortController = null;
    currentWorkKind = null;
    setWorkBusy(false);
  }
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

async function prepareConcurrentSources(list, pageConfig, signal) {
  const sources = [];
  for (const f of list) {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const resp = await fetch('api/testfile/' + encodeURIComponent(f.name), { signal });
    if (!resp.ok) throw new Error(`读取测试文件失败: ${f.name} HTTP ${resp.status}`);
    const mime = resp.headers.get('Content-Type') || 'application/octet-stream';
    const kind = getFileKind(f);
    const blob = new Blob([await resp.arrayBuffer()], { type: mime });
    const pageCount = await getSourceParsedPageCount(blob, kind, pageConfig);
    sources.push({ name: f.name, blob, kind, mime, pageCount: pageCount || 1, size: blob.size });
  }
  return sources;
}

async function parseConcurrentJob(job, pageConfig, signal) {
  const fd = new FormData();
  fd.append('files', job.source.blob, job.source.name);
  if (job.source.kind === 'pdf') {
    fd.append('start_page_id', String(pageConfig.start));
    if (pageConfig.end !== null) fd.append('end_page_id', String(pageConfig.end));
  } else {
    fd.append('start_page_id', '0');
  }
  fd.append('return_md','true');
  fd.append('return_content_list','true');
  fd.append('return_images','true');
  fd.append('return_model_output','true');
  if (job.backend === 'mineru') {
    fd.append('backend', 'pipeline');
    fd.append('parse_method', 'auto');
  }
  const t0 = performance.now();
  const r = await fetch(`api/parse?backend=${job.backend}`, { method:'POST', body: fd, signal });
  if (!r.ok) {
    const err = await r.json().catch(() => ({ error: 'HTTP ' + r.status }));
    throw new Error(errorText(err));
  }
  const data = await r.json();
  const elapsed = (performance.now() - t0) / 1000;
  const pageCount = job.source.pageCount || resolveParsedPageCount(job.source.kind, pageConfig, null, data);
  return {
    time: elapsed.toFixed(1),
    page_count: pageCount,
    avg_page_time: calcAvgPageTime(elapsed, pageCount),
  };
}

function appendConcurrencyRow(row) {
  const output = $('concurrency-results');
  if (!output) return;
  const item = document.createElement('div');
  item.className = 'concurrency-row ' + (row.ok ? 'ok' : 'fail');
  const backend = row.backend === 'mineru' ? 'MinerU' : 'UOCR';
  const detail = row.ok
    ? `${row.time}s · ${row.avg_page_time || '-'}s/页 · ${row.page_count || 1}页`
    : errorText(row.error);
  item.innerHTML = `<strong>${escapeHtml(row.file)} · ${backend} · 第 ${row.round} 轮</strong><span>${escapeHtml(detail)}</span>`;
  output.prepend(item);
}

async function runBatch() {
  const pageConfig = validatePageRange();
  if (!pageConfig.ok) { toast(pageConfig.message, 'error'); return; }
  const list = await (await fetch('api/testfiles')).json();
  if (!list.length) { toast('test_files 为空', 'error'); return; }
  // 每次批量解析前清空旧结果并重建表格，避免多次批量之间状态残留/列表错位重叠。
  // （batchResults 累积 + 表格行未重建时，若 test_files 列表变化会导致 cell id 与行错位）
  batchResults = {};
  await loadBatchList();
  const controller = new AbortController();
  currentAbortController = controller;
  currentWorkKind = 'batch';
  setWorkBusy(true, '批量中');
  let completed = 0;
  let canceled = false;
  // 用行下标作为 DOM id（避免文件名去标点后的 id 碰撞，如 A-B.pdf 与 A_B.pdf）。
  // 把当前文件未完成的后端状态回写为 skipped，避免取消后残留“解析中”。
  const renderRowCells = (rowIndex, rec) => {
    ['uocr','mineru'].forEach(b => {
      const cell = $('batch-' + b + '-' + rowIndex);
      if (cell) cell.innerHTML = batchStatusCell(rec[b]);
    });
  };
  const finalizeCanceledRow = (name, rowIndex) => {
    const rec = batchResults[name] || {};
    ['uocr','mineru'].forEach(b => {
      const s = rec[b] && rec[b].status;
      if (!s || s === 'running' || s === 'pending') rec[b] = { status: 'skipped' };
    });
    batchResults[name] = rec;
    renderRowCells(rowIndex, rec);
  };
  // 文件间串行；每个文件先 UOCR，成功后再跑 MinerU Pipeline。
  for (const [rowIndex, f] of list.entries()) {
    if (controller.signal.aborted) { finalizeCanceledRow(f.name, rowIndex); canceled = true; break; }
    batchResults[f.name] = batchResults[f.name] || {};
    batchResults[f.name].uocr = { status: 'running' };
    batchResults[f.name].mineru = { status: 'pending' };
    renderRowCells(rowIndex, batchResults[f.name]);
    let sourceBlob = null;
    let sourceMime = 'application/octet-stream';
    const sourceKind = getFileKind(f);
    try {
      const fileResp = await fetch('api/testfile/' + encodeURIComponent(f.name), { signal: controller.signal });
      if (!fileResp.ok) throw new Error('读取测试文件失败: HTTP ' + fileResp.status);
      sourceMime = fileResp.headers.get('Content-Type') || sourceMime;
      sourceBlob = new Blob([await fileResp.arrayBuffer()], { type: sourceMime });
      batchResults[f.name].source = await saveSourceBlobToTests(f.name, sourceBlob, sourceMime);
      batchResults[f.name].kind = sourceKind;
      batchResults[f.name].size = sourceBlob.size;
      batchResults[f.name].pageCount = await getSourceParsedPageCount(sourceBlob, sourceKind, pageConfig);
    } catch(e) {
      const msg = errorText(e);
      batchResults[f.name].uocr = { status: isAbortError(e) ? 'skipped' : 'fail', error: msg };
      batchResults[f.name].mineru = { status: 'skipped' };
      renderRowCells(rowIndex, batchResults[f.name]);
      if (isAbortError(e) || controller.signal.aborted) { canceled = true; break; }
      completed += 1;
      $('batch-summary').textContent = `${completed} / ${list.length} 个文件完成`;
      continue;
    }

    const runBatchBackend = async (b) => {
      try {
        // 从 test_files 读取文件 → 调后端
        const fd = new FormData();
        fd.append('files', sourceBlob, f.name);
        if (sourceKind === 'pdf') {
          fd.append('start_page_id', String(pageConfig.start));
          if (pageConfig.end !== null) fd.append('end_page_id', String(pageConfig.end));
        } else {
          fd.append('start_page_id', '0');
        }
        fd.append('return_md','true');
        fd.append('return_content_list','true');
        fd.append('return_images','true');
        fd.append('return_model_output','true');
        if (b === 'mineru') {
          fd.append('backend', 'pipeline');
          fd.append('parse_method', 'auto');
        }
        const t0 = performance.now();
        const r = await fetch(`api/parse?backend=${b}`, { method:'POST', body: fd, signal: controller.signal });
        if (!r.ok) {
          const err = await r.json().catch(() => ({ error: 'HTTP ' + r.status }));
          throw new Error(errorText(err));
        }
        const data = await r.json();
        const elapsed = (performance.now() - t0) / 1000;
        const pageCount = batchResults[f.name].pageCount || resolveParsedPageCount(sourceKind, pageConfig, null, data);
        batchResults[f.name][b] = {
          status:'done',
          data,
          time: elapsed.toFixed(1),
          page_count: pageCount,
          avg_page_time: calcAvgPageTime(elapsed, pageCount),
        };
      } catch(e) {
        if (isAbortError(e) || controller.signal.aborted) {
          batchResults[f.name][b] = { status:'skipped' };
          canceled = true;
        } else {
          batchResults[f.name][b] = { status:'fail', error:errorText(e) };
        }
      }
      const cell = $('batch-' + b + '-' + rowIndex);
      if (cell) cell.innerHTML = batchStatusCell(batchResults[f.name][b]);
    };

    await runBatchBackend('uocr');
    if (canceled) { finalizeCanceledRow(f.name, rowIndex); break; }
    if (batchResults[f.name].uocr.status === 'done') {
      batchResults[f.name].mineru = { status: 'running' };
      const cell = $('batch-mineru-' + rowIndex);
      if (cell) cell.innerHTML = batchStatusCell(batchResults[f.name].mineru);
      await runBatchBackend('mineru');
      if (canceled) { finalizeCanceledRow(f.name, rowIndex); break; }
    } else {
      batchResults[f.name].mineru = { status: 'skipped' };
      const cell = $('batch-mineru-' + rowIndex);
      if (cell) cell.innerHTML = batchStatusCell(batchResults[f.name].mineru);
    }
    completed += 1;
    $('batch-summary').textContent = `${completed} / ${list.length} 个文件完成`;
  }
  if (currentAbortController === controller) currentAbortController = null;
  currentWorkKind = null;
  setWorkBusy(false);
  if (hasBatchSnapshotResults()) await saveBatchRunSnapshot(list, { silent: true });
  loadBatchList();
  toast(canceled ? '批量解析已取消' : '批量解析完成', canceled ? 'error' : 'success');
}

function hasBatchSnapshotResults() {
  return Object.values(batchResults).some((r) => r && ((r.uocr && r.uocr.data) || (r.mineru && r.mineru.data)));
}

async function getSourceParsedPageCount(blob, kind, pageConfig) {
  if (kind === 'image') return 1;
  if (kind !== 'pdf' || !window.pdfjsLib) return null;
  try {
    const buf = await blob.arrayBuffer();
    const doc = await pdfjsLib.getDocument({ data: buf }).promise;
    const count = pageCountFromRange(pageConfig, doc.numPages);
    if (doc.destroy) doc.destroy();
    return count || null;
  } catch (e) {
    console.warn('批量文件页数读取失败，将从 content_list 推断:', e);
    return null;
  }
}

async function saveBatchRunSnapshot(list, options = {}) {
  const silent = options.silent !== false;
  const files = list.map((f) => {
    const r = batchResults[f.name] || {};
    const results = collectResultSnapshotMap(
      { uocr: r.uocr && r.uocr.data, mineru: r.mineru && r.mineru.data },
      { uocr: r.uocr, mineru: r.mineru },
    );
    if (!Object.keys(results).length) return null;
    return {
      file_name: f.name,
      kind: r.kind || getFileKind(f),
      size: r.size || f.size || null,
      source_path: r.source && r.source.path,
      source_url: r.source && r.source.url,
      results,
    };
  }).filter(Boolean);
  if (!files.length) return false;
  return saveRunSnapshotPayload({
    schema: 'run_snapshot_v2',
    kind: 'batch',
    title: `批量解析 ${files.length} 个文件`,
    files,
  }, silent);
}

// 批量结果查看/对比
function batchView(name, backend) {
  const r = batchResults[name] && batchResults[name][backend];
  if (!r || !r.data) return;
  resultMap = { [backend]: r.data }; timeMap = { [backend]: r.time };
  parseMetrics = { [backend]: { time: r.time, page_count: r.page_count, avg_page_time: r.avg_page_time } };
  const meta = batchResults[name] || {};
  currentFileMeta = { name, size: meta.size || null, kind: meta.kind || getFileKind({ name }) };
  selectedFile = null;
  selectedFileKind = currentFileMeta.kind;
  selectedSourceRef = meta.source || null;
  if (selectedSourceRef) loadSourcePreviewFromRef({
    file_name: name,
    kind: currentFileMeta.kind,
    source_path: selectedSourceRef.path,
    source_url: selectedSourceRef.url,
  });
  activeBackend = backend;
  document.querySelectorAll('.btab').forEach(t => { t.style.display = t.dataset.backend===backend?'':'none'; t.classList.toggle('active', t.dataset.backend===backend); });
  renderCurrentBackend();
  $('batch-modal').classList.add('hidden');
}
function batchCompare(name) {
  const r = batchResults[name];
  if (!r || !r.uocr || !r.uocr.data || !r.mineru || !r.mineru.data) { toast('需要双后端结果', 'error'); return; }
  timeMap = { uocr: r.uocr.time, mineru: r.mineru.time };
  parseMetrics = {
    uocr: { time: r.uocr.time, page_count: r.uocr.page_count, avg_page_time: r.uocr.avg_page_time },
    mineru: { time: r.mineru.time, page_count: r.mineru.page_count, avg_page_time: r.mineru.avg_page_time },
  };
  openCompare(r.uocr.data, r.mineru.data);
}

// ============ 历史快照 ============
function bindHistory() {
  $('save-snap-btn').addEventListener('click', saveCurrentSnapshot);
  $('refresh-snap-btn').addEventListener('click', loadSnapshots);
}

async function saveCurrentSnapshot() {
  const ok = await saveCurrentRunSnapshot({ silent: false, kind: 'single' });
  if (ok) toast('运行快照已保存', 'success');
}

async function saveCurrentRunSnapshot(options = {}) {
  const silent = options.silent !== false;
  const results = collectResultSnapshotMap(resultMap, parseMetrics);
  if (!Object.keys(results).length) {
    if (!silent) toast('无可保存结果', 'error');
    return false;
  }
  if (!selectedFile || typeof selectedFile.arrayBuffer !== 'function') {
    if (!silent) toast('当前结果没有可归档的原文文件', 'error');
    return false;
  }
  try {
    selectedSourceRef = selectedSourceRef || await saveSourceBlobToTests(selectedFile.name, selectedFile, selectedFile.type);
  } catch (e) {
    if (!silent) toast('原文保存失败: ' + errorText(e), 'error');
    else console.warn('自动保存原文失败:', e);
    return false;
  }
  const payload = {
    schema: 'run_snapshot_v2',
    kind: options.kind || 'single',
    title: selectedFile.name,
    files: [{
      file_name: selectedFile.name,
      kind: selectedFileKind,
      size: selectedFile.size,
      source_path: selectedSourceRef.path,
      source_url: selectedSourceRef.url,
      results,
    }],
  };
  return saveRunSnapshotPayload(payload, silent);
}

function collectResultSnapshotMap(sourceMap, sourceTimeMap) {
  const out = {};
  ['uocr', 'mineru'].forEach((backend) => {
    const data = sourceMap[backend];
    if (!data) return;
    const metric = sourceTimeMap[backend] || {};
    const time = typeof metric === 'object' ? metric.time : metric;
    const pageCount = typeof metric === 'object' && metric.page_count
      ? metric.page_count
      : inferPageCountFromResult(data);
    const avgPageTime = typeof metric === 'object' && metric.avg_page_time
      ? metric.avg_page_time
      : calcAvgPageTime(time, pageCount);
    out[backend] = {
      status: 'done',
      time: time || null,
      page_count: pageCount,
      avg_page_time: avgPageTime,
      data,
    };
  });
  return out;
}

async function saveSourceBlobToTests(name, blob, contentType = '') {
  const resp = await fetch('api/tests/' + encodeURIComponent(name), {
    method: 'POST',
    headers: { 'Content-Type': contentType || 'application/octet-stream' },
    body: blob,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok) throw new Error(data.error || ('HTTP ' + resp.status));
  return data;
}

async function saveRunSnapshotPayload(payload, silent) {
  try {
    const d = await (await fetch('api/snapshots', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload) })).json();
    if (d.ok) {
      loadSnapshots();
      return true;
    }
    throw new Error(d.error);
  } catch(e) {
    if (!silent) toast('保存失败: ' + errorText(e), 'error');
    else console.warn('自动保存快照失败:', e);
    return false;
  }
}

async function loadSnapshots() {
  try {
    const list = await (await fetch('api/snapshots')).json();
    renderHistory(list);
  } catch { $('history-list').innerHTML = '<span class="placeholder">加载失败</span>'; }
}
function renderHistory(list) {
  $('snap-count').textContent = list.length ? `(${list.length})` : '';
  const box = $('history-list');
  if (!list.length) { box.innerHTML = '<span class="placeholder">解析后存为快照，此处显示历史</span>'; return; }
  box.innerHTML = '';
  list.forEach(s => {
    const item = document.createElement('div');
    item.className = 'history-item history-run';
    const time = new Date(s.ts).toLocaleString('zh-CN', { month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit' });
    const isRun = s.schema === 'run_snapshot_v2' || Array.isArray(s.files);
    const title = isRun
      ? (s.kind === 'batch' ? `批量运行 · ${s.file_count || 0} 文件` : `单次运行 · ${(s.files && s.files[0] && s.files[0].file_name) || s.title || ''}`)
      : `${s.file_name} · ${s.md_len}字`;
    const backendText = isRun
      ? `${s.result_count || 0} 结果`
      : (s.backend === 'mineru' ? 'MinerU' : 'UOCR');
    const resultHtml = renderHistoryRunResults(s);
    item.innerHTML = `<div class="hi-header">
        <div class="hi-main">
          <span class="hi-name" title="${escapeAttr(title)}">${escapeHtml(title)}</span>
          <span class="hi-sub">${time}</span>
        </div>
        <span class="hi-backend ${isRun ? 'run' : s.backend}">${escapeHtml(backendText)}</span>
        <button class="hi-del" data-id="${s.id}" type="button">删除</button>
      </div>
      ${resultHtml}`;
    box.appendChild(item);
  });
  // 文件行点击：用事件委托，避免 DOM 重建后绑定丢失（batch 下拉切换会替换行）。
  // 传 null：viewSnapshot 内部自动选第一个有结果的后端（优先有结果），并按需点亮右上角「对比」按钮。
  box.onclick = (e) => {
    const row = e.target.closest('.hi-file-clickable');
    if (!row) return;
    e.stopPropagation();
    viewSnapshot(row.dataset.id, Number(row.dataset.fileIndex || 0), null);
  };
  // batch run 文件下拉切换：局部刷新该 run 的结果行
  box.querySelectorAll('.hi-file-select').forEach(sel => sel.addEventListener('change', e => {
    e.stopPropagation();
    const id = e.target.dataset.id;
    const newIdx = Number(e.target.value);
    historyFileSelect[id] = newIdx;
    const snap = list.find(x => x.id === id);
    if (!snap) return;
    const files = Array.isArray(snap.files) ? snap.files : [];
    // 重新渲染该 batch run 的文件行（替换旧的 .hi-file-clickable）。
    // 点击事件由 box.onclick 事件委托处理，无需在此重绑。
    const runBox = e.target.parentElement;
    const oldRow = runBox.querySelector('.hi-file-clickable');
    if (oldRow && files[newIdx]) {
      const tmp = document.createElement('div');
      tmp.innerHTML = renderHistoryFileRow(snap, files[newIdx], newIdx);
      const newRow = tmp.firstElementChild;
      if (newRow) oldRow.replaceWith(newRow);
    }
  }));
  box.querySelectorAll('.hi-del').forEach(d => d.addEventListener('click', async e => {
    e.stopPropagation(); const id = e.target.dataset.id;
    if (!confirm('删除该运行快照？')) return;
    await fetch('api/snapshots/'+id, { method:'DELETE' }); loadSnapshots(); toast('已删除','success');
  }));
}

function renderHistoryRunResults(s) {
  const files = Array.isArray(s.files) ? s.files : [];
  if (!files.length) return '';
  // 单文件（single run 或 legacy 单结果）：直接展示，无需下拉
  if (files.length <= 1) {
    return `<div class="hi-run-results">${renderHistoryFileRow(s, files[0], 0)}</div>`;
  }
  // 多文件（batch run）：下拉选择文件，只展示选中文件的结果，避免列表拥挤
  const sel = historyFileSelect[s.id] != null ? historyFileSelect[s.id] : 0;
  const fileIndex = Math.min(sel, files.length - 1);
  const options = files.map((f, i) =>
    `<option value="${i}" ${i === fileIndex ? 'selected' : ''}>${escapeHtml(f.file_name || `文件 ${i+1}`)}</option>`
  ).join('');
  return `<div class="hi-run-results hi-run-batch">
    <select class="hi-file-select" data-id="${escapeAttr(s.id)}" title="选择该批量运行中的文件">${options}</select>
    ${renderHistoryFileRow(s, files[fileIndex], fileIndex)}
  </div>`;
}

// 渲染单个文件的可点击行：点击整行加载快照（默认优先有结果的后端）。
// data-id/data-file-index 供事件绑定用；data-snapshot 标识供 batch 下拉局部刷新定位。
function renderHistoryFileRow(s, file, fileIndex) {
  if (!file) return '<span class="placeholder">无文件</span>';
  const backends = Array.isArray(file.backends) && file.backends.length
    ? file.backends
    : (s.backend ? [s.backend] : []);
  // 结果摘要：一眼看到该文件有哪些结果。单后端显示「后端·块数·耗时」，
  // 双后端显示「2 后端 · 总块数」。不再是按钮——点击整行加载。
  let summary = '';
  if (backends.length === 1) {
    const b = backends[0];
    const parts = [b === 'mineru' ? 'MinerU' : 'UOCR'];
    if (file.blocks && file.blocks[b] !== undefined) parts.push(`${file.blocks[b]}块`);
    const t = historyTimingText(file, b).replace(/^\s*·\s*/, '');
    if (t) parts.push(t);
    summary = parts.join(' · ');
  } else if (backends.length > 1) {
    const total = backends.reduce((sum, b) => sum + ((file.blocks && file.blocks[b]) || 0), 0);
    summary = `${backends.length} 后端 · ${total}块`;
  }
  return `<div class="hi-file-clickable" data-id="${escapeAttr(s.id)}" data-file-index="${fileIndex}" data-snapshot="${escapeAttr(s.id)}" title="点击加载该文件结果">
    <span class="hi-file-name">${escapeHtml(file.file_name || s.file_name || '')}</span>
    ${summary ? `<span class="hi-file-summary">${escapeHtml(summary)}</span>` : ''}
  </div>`;
}

function historyTimingText(file, backend) {
  const time = file.times && file.times[backend];
  const avg = file.avg_page_times && file.avg_page_times[backend];
  const pages = file.page_counts && file.page_counts[backend];
  const parts = [];
  if (time !== undefined && time !== null && time !== '') parts.push(`${time}s`);
  if (avg !== undefined && avg !== null && avg !== '') parts.push(`${avg}s/页`);
  if (pages !== undefined && pages !== null && pages !== '') parts.push(`${pages}页`);
  return parts.length ? ` · ${parts.join(' · ')}` : '';
}

async function viewSnapshot(id, fileIndex = 0, backend = null) {
  // 同一篇（同快照同文件）已展示则跳过，避免连续点击重复 fetch + 重渲染大 PDF 卡死。
  // backend 传 null（默认优先有结果）时不参与去重——切后端仍走此函数但 backend 明确时不重复。
  const viewKey = `${id}::${fileIndex}`;
  if (backend === null && viewKey === currentViewedKey) return;
  currentViewedKey = viewKey;
  try {
    const snap = await (await fetch('api/snapshots/'+id)).json();
    if (snap.schema === 'run_snapshot_v2' || Array.isArray(snap.files)) {
      const file = snap.files[fileIndex] || snap.files[0];
      const available = Object.keys(file.results || {}).filter(b => file.results[b] && file.results[b].data);
      const targetBackend = available.includes(backend) ? backend : available[0];
      resultMap = {};
      timeMap = {};
      parseMetrics = {};
      available.forEach((b) => {
        resultMap[b] = file.results[b].data;
        timeMap[b] = file.results[b].time;
        parseMetrics[b] = {
          time: file.results[b].time,
          page_count: file.results[b].page_count,
          avg_page_time: file.results[b].avg_page_time,
        };
      });
      activeBackend = targetBackend;
      selectedFile = null;
      selectedFileKind = file.kind || getFileKind({ name: file.file_name, type: '' });
      currentFileMeta = { name: file.file_name, size: file.size, kind: selectedFileKind };
      selectedSourceRef = { path: file.source_path, url: file.source_url, name: file.file_name };
      $('file-name-display').textContent = file.file_name || '历史文件';
      $('parse-btn').disabled = true;
      $('save-snap-btn').disabled = true;
      $('compare-btn').disabled = available.length < 2;   // 双引擎都有结果时，右上角「对比」可直接点
      document.querySelectorAll('.btab').forEach(t => {
        const show = available.includes(t.dataset.backend);
        t.style.display = show ? '' : 'none';
        t.classList.toggle('active', t.dataset.backend === targetBackend);
      });
      loadSourcePreviewFromRef(file);
    } else {
      $('compare-btn').disabled = true;   // 旧版单后端快照没有第二引擎可比
      resultMap = { uocr: snap.backend==='uocr'?{results:{x:snap}}:null, mineru: snap.backend==='mineru'?{results:{x:snap}}:null };
      timeMap = {};
      parseMetrics = {};
      activeBackend = snap.backend;
      currentFileMeta = { name: snap.file_name, size: null, kind: 'unknown' };
      selectedFile = null;
      selectedFileKind = 'unknown';
      selectedSourceRef = null;
      $('file-name-display').textContent = snap.file_name || '历史文件';
      $('parse-btn').disabled = true;
      $('save-snap-btn').disabled = true;
      document.querySelectorAll('.btab').forEach(t => { t.style.display = t.dataset.backend === snap.backend ? '' : 'none'; t.classList.toggle('active', t.dataset.backend===snap.backend); });
      loadSourcePreviewFromRef(snap);
    }
    renderCurrentBackend();
    toast('已加载历史快照', 'success');
  } catch { toast('加载失败','error'); }
}

// ============ 弹窗关闭 ============
function bindModals() {
  document.querySelectorAll('.modal-close').forEach(b => b.addEventListener('click', () => $(b.dataset.close).classList.add('hidden')));
  document.querySelectorAll('.modal').forEach(m => m.addEventListener('click', e => { if (e.target === m) m.classList.add('hidden'); }));
  document.querySelectorAll('.mtab').forEach(t => t.addEventListener('click', () => {
    document.querySelectorAll('.mtab').forEach(x => x.classList.remove('active'));
    document.querySelectorAll('.mtab-pane').forEach(p => p.classList.remove('active'));
    t.classList.add('active'); $('mtab-'+t.dataset.mtab).classList.add('active');
  }));
}

// ============ 工具 ============
// 根据当前选中的数据视图（md/cl/json）复制对应内容到剪贴板。
// navigator.clipboard 在非安全上下文（非 https / 非 localhost，如局域网 IP 访问）会被禁用，
// 因此加 execCommand 降级方案，保证任何访问方式都能复制成功。
function copyCurrentView() {
  const active = document.querySelector('.dtab.active');
  const key = active ? active.dataset.data : 'md';
  const parts = getCurrentParts();
  const data = resultMap[activeBackend];
  let text = '';
  if (key === 'cl') {
    text = parts.content_list ? JSON.stringify(parts.content_list, null, 2) : (parts.md_content || '');
  } else if (key === 'json') {
    text = data ? JSON.stringify(data, null, 2) : (parts.md_content || '');
  } else {
    // md：复制后端生成的纯净 markdown 源码（带 #、**、![]() 等符号，不含前端加的类型标签/页码等辅助元素）
    text = parts.md_content || $('md-output').innerText;
  }
  if (!text) { toast('当前无内容可复制', 'error'); return; }

  const done = () => toast('已复制 ' + (key === 'md' ? 'Markdown' : key === 'cl' ? 'Content List' : 'JSON'), 'success');
  const fail = (err) => {
    // 降级：临时 textarea + execCommand('copy')
    if (copyViaExecCommand(text)) { done(); return; }
    console.warn('复制失败', err);
    toast('复制失败，请手动选中复制', 'error');
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done, fail);
  } else {
    fail(new Error('clipboard API 不可用'));
  }
}

// execCommand 降级复制：创建临时 textarea 选中后执行 copy。非安全上下文下 clipboard API 的兜底。
function copyViaExecCommand(text) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    ta.setAttribute('readonly', '');
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch (_) { return false; }
}
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function escapeAttr(s) { return escapeHtml(s).replace(/`/g, '&#96;'); }
function escapeHtmlInline(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
function toast(msg, type) {
  const t = $('toast');
  if (toastTimer) clearTimeout(toastTimer);
  t.textContent = msg;
  t.className = 'toast ' + (type || '');
  toastTimer = setTimeout(() => t.classList.add('hidden'), 2500);
}
