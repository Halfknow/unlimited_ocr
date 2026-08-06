# -*- coding: utf-8 -*-
"""表格文本层重建: 框线检测 → 真实单元格网格 → 单元格内墨迹行对齐。

背景: MinerU 的表格 span 只给"整表 bbox + 一整串 html"，没有任何单元格坐标。
text_layer 原先只能按"行高均分、列宽按各列文字总长加权"估算单元格位置，实测在
公文任务分解表上偏差极大——命中框中位高度 6.8pt（真实字高约 11pt）、46% 的框落在
空白处（框内墨迹密度 <5%），表现为搜索绿框普遍偏在文字下方且窄成一条下划线。

本模块改用页面位图上的框线做真实定位，三步:
  1. 长直线检测: 灰度二值化后按"连续墨迹长度"筛出横/竖框线 → 真实行列边界
  2. 网格对账:   检出的行数/列数与 html 的行数/列数比对，一致才采用（否则降级回估算）
  3. 行内对齐:   单元格内再做墨迹行投影，把 cell 文本按各行墨迹宽度比例切到真实文字行上

同时修正 html 解析: 原实现忽略 rowspan/colspan，合并单元格之后的行会整体左移错位。

跨页表格: MinerU 某些版本会把整个逻辑表的 html 全挂在首页 block 上、续页 block 只留
空 bbox（lines=[]）。这里把连续页的空壳 table block 收进同一组，按各页检出的行数依次
分配 html 行，并自动识别续页是否重复表头。

依赖 numpy。缺失时调用方回退到原估算算法（见 text_layer.rebuild_text_layer）。
"""
from __future__ import annotations

import logging
import os
import re

logger = logging.getLogger("file_parse.table_grid")

# --- 检测参数（针对 200~300dpi 扫描公文表格实测标定） ---
ZOOM = 2.0        # 位图放大倍数（pt → px）
INK_THR = 200     # 灰度二值化阈值。扫描件框线偏浅，170 会漏检约 30% 的框线，200 全检出
LINE_RATIO = 0.2  # "长直线"的最小连续长度占比（实测 0.06~0.35 结果一致，取中值）
PAD = 25.0        # table bbox 外扩量（pt）。MinerU 的 table bbox 常比真实表格小几 pt
MERGE_GAP = 4     # 相邻线段聚合间距（px），用于合并粗线/双线
MIN_ROW_PT = 6.0  # 小于此高度的"行"视为线检测噪声（双线边框会产生极窄的伪行）

_RE_TR = re.compile(r"<tr[^>]*>(.*?)</tr>", re.IGNORECASE | re.DOTALL)
_RE_CELL = re.compile(r"<(t[dh])([^>]*)>(.*?)</\1>", re.IGNORECASE | re.DOTALL)
_RE_TAG = re.compile(r"<[^>]+>")
_RE_COLSPAN = re.compile(r"colspan\s*=\s*['\"]?(\d+)", re.IGNORECASE)
_RE_ROWSPAN = re.compile(r"rowspan\s*=\s*['\"]?(\d+)", re.IGNORECASE)


# ---------------------------------------------------------------------------
# 1. html → 展开后的单元格（正确处理 rowspan / colspan）
# ---------------------------------------------------------------------------

class Cell:
    """一个单元格及其在网格中的行列区间（闭区间）。"""

    __slots__ = ("r0", "c0", "r1", "c1", "text")

    def __init__(self, r0, c0, r1, c1, text):
        self.r0, self.c0, self.r1, self.c1, self.text = r0, c0, r1, c1, text

    def __repr__(self):
        return f"Cell(r{self.r0}:{self.r1} c{self.c0}:{self.c1} {self.text[:12]!r})"


def parse_table_cells(html: str) -> tuple[list[Cell], int, int]:
    """解析表格 html → (cells, nrows, ncols)。

    用占位矩阵按 HTML 表格布局规则展开 rowspan/colspan，保证每个 cell 落在正确的行列
    区间上。MinerU 输出的 html 无 thead/tbody、属性无引号，正则解析即可。
    """
    if not isinstance(html, str) or "<tr" not in html.lower():
        return [], 0, 0
    cells: list[Cell] = []
    occupied: set[tuple[int, int]] = set()
    ncols = 0
    rows_raw = [m.group(1) for m in _RE_TR.finditer(html)]
    for r, row_html in enumerate(rows_raw):
        c = 0
        for m in _RE_CELL.finditer(row_html):
            attrs, inner = m.group(2), m.group(3)
            while (r, c) in occupied:      # 跳过被上方 rowspan 占用的列
                c += 1
            cs, rs = _RE_COLSPAN.search(attrs), _RE_ROWSPAN.search(attrs)
            cspan = max(1, int(cs.group(1))) if cs else 1
            rspan = max(1, int(rs.group(1))) if rs else 1
            text = re.sub(r"\s+", " ", _RE_TAG.sub("", inner)).strip()
            cells.append(Cell(r, c, r + rspan - 1, c + cspan - 1, text))
            for rr in range(r, r + rspan):
                for cc in range(c, c + cspan):
                    occupied.add((rr, cc))
            c += cspan
            ncols = max(ncols, c)
    return cells, len(rows_raw), ncols


# ---------------------------------------------------------------------------
# 2. 位图长直线检测
# ---------------------------------------------------------------------------

def _max_run(line) -> int:
    """一维布尔数组里最长的连续 True 长度。"""
    import numpy as np
    if not line.any():
        return 0
    d = np.diff(np.concatenate(([False], line, [False])).astype(np.int8))
    return int((np.flatnonzero(d < 0) - np.flatnonzero(d > 0)).max())


def _line_hits(ink, k: int, axis: int):
    """沿 axis 找"存在长度 ≥k 连续墨迹"的行/列，返回一维布尔数组。

    等价于 1×k 结构元素的形态学腐蚀后再沿该轴取 any，但改用两级判定，避免对整幅图
    做 O(log k) 次全数组与运算（那是本模块最初的瓶颈，占检测耗时的大头）：

      1. 分块预筛：把该方向切成 blk=k//2 长的对齐块，一次向量化 all 算出"哪些行/列
         存在全墨迹块"。长度 ≥k 的 run 必然完整覆盖至少一个对齐块（任意长度 L 的区间
         含 ⌊(L-blk+1)/blk⌋ 个完整对齐块，L≥k=2·blk 时该值 ≥1），所以这是必要条件，
         不会漏检。文字行不可能有连续 blk（≈10% 页宽）的全墨迹，因此只有真正的框线
         能进入候选，候选量从数千降到几十。
      2. 只对候选逐条做精确的最长 run 检测。

    结果与腐蚀实现逐位一致。
    """
    import numpy as np
    h, w = ink.shape
    n_along = w if axis == 1 else h        # run 延伸方向的长度
    n_out = h if axis == 1 else w          # 输出维度
    out = np.zeros(n_out, dtype=bool)
    if k > n_along or ink.size == 0:
        return out

    blk = max(1, k // 2)
    nb = n_along // blk
    if nb == 0:
        cand = np.arange(n_out)
    elif axis == 1:
        blocks = ink[:, :nb * blk].reshape(h, nb, blk).all(axis=2)
        cand = np.flatnonzero(blocks.any(axis=1))
    else:
        blocks = ink[:nb * blk, :].reshape(nb, blk, w).all(axis=1)
        cand = np.flatnonzero(blocks.any(axis=0))

    for i in cand:
        line = ink[i] if axis == 1 else ink[:, i]
        if _max_run(line) >= k:
            out[i] = True
    return out


def _group_centers(hits, merge_gap: int = MERGE_GAP) -> list[float]:
    """把相邻的命中索引聚合成一条线，返回各线中心索引（粗线/双线合成一条）。"""
    import numpy as np
    idx = np.where(hits)[0]
    if len(idx) == 0:
        return []
    out, cur = [], [idx[0]]
    for v in idx[1:]:
        if v - cur[-1] <= merge_gap:
            cur.append(v)
        else:
            out.append((cur[0] + cur[-1]) / 2.0)
            cur = [v]
    out.append((cur[0] + cur[-1]) / 2.0)
    return out


def _dedup_lines(vals: list[float], min_gap: float) -> list[float]:
    """去掉间距过小的重复线（双线边框、粗线被切成两条）。"""
    out: list[float] = []
    for v in sorted(vals):
        if not out or v - out[-1] >= min_gap:
            out.append(v)
        else:
            out[-1] = (out[-1] + v) / 2.0
    return out


class PageInk:
    """一页的墨迹位图（同页多个表格复用，避免重复渲染）。

    整页渲染，不要改成 clip 到表格区域。渲染占整个重建流程约 77% 的耗时，裁掉页边
    空白看似能省 40%，但扫描件每页是一整张位图，clip 会改变 MuPDF 对该图重采样的
    窗口划分——实测同一区域有 13.6% 的像素、二值化后 16647 个像素与整页渲染不同，
    墨迹总量少 4.4%，足以让细框线漏检、网格对账失败而降级。
    同理也不要降 zoom 换速度。get_pixmap 不释放 GIL，多线程渲染实测无加速。
    """

    def __init__(self, page, zoom: float = ZOOM):
        import fitz
        import numpy as np
        self.zoom = zoom
        self.rect = page.rect
        pm = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), colorspace=fitz.csGRAY)
        arr = np.frombuffer(pm.samples, dtype=np.uint8).reshape(pm.height, pm.width)
        self.ink = arr < INK_THR

    def sub(self, rect):
        """取 pt 矩形对应的墨迹子图（越界自动夹紧）。"""
        import numpy as np
        z, ox, oy = self.zoom, self.rect.x0, self.rect.y0
        x0 = max(0, int((rect[0] - ox) * z))
        y0 = max(0, int((rect[1] - oy) * z))
        x1 = min(self.ink.shape[1], int((rect[2] - ox) * z + 0.9999))
        y1 = min(self.ink.shape[0], int((rect[3] - oy) * z + 0.9999))
        if x1 <= x0 or y1 <= y0:
            return np.zeros((0, 0), dtype=bool)
        return self.ink[y0:y1, x0:x1]


def detect_grid(ink_page: PageInk, table_bbox) -> tuple[list[float], list[float]]:
    """检测表格框线，返回 (横线 y 列表, 竖线 x 列表)，pt 且升序。"""
    r = ink_page.rect
    clip = [max(r.x0, table_bbox[0] - PAD), max(r.y0, table_bbox[1] - PAD),
            min(r.x1, table_bbox[2] + PAD), min(r.y1, table_bbox[3] + PAD)]
    ink = ink_page.sub(clip)
    if ink.size == 0:
        return [], []
    h, w = ink.shape
    hm = _line_hits(ink, max(20, int(w * LINE_RATIO)), axis=1)
    vm = _line_hits(ink, max(20, int(h * LINE_RATIO)), axis=0)
    ys = [clip[1] + v / ink_page.zoom for v in _group_centers(hm)]
    xs = [clip[0] + v / ink_page.zoom for v in _group_centers(vm)]
    return _dedup_lines(ys, MIN_ROW_PT), _dedup_lines(xs, MIN_ROW_PT)


# ---------------------------------------------------------------------------
# 3. 单元格内墨迹行检测 —— 让每行文字落到它真实所在的那一行
# ---------------------------------------------------------------------------

def detect_text_bands(ink_page: PageInk, cell_rect, inset: float = 2.0,
                      min_band_pt: float = 3.0) -> list[tuple[float, float, float, float]]:
    """检测单元格内的文字行带，返回 [(y0, y1, x0, x1), ...]（pt，按 y 升序）。

    inset 内缩以避开单元格边框线。同时返回每行墨迹的水平跨度，供按"行宽比例"分配
    字符数使用——比按行数均分更贴合真实排版（末行通常较短）。
    """
    import numpy as np
    rect = [cell_rect[0] + inset, cell_rect[1] + inset,
            cell_rect[2] - inset, cell_rect[3] - inset]
    if rect[2] - rect[0] < 4 or rect[3] - rect[1] < 4:
        return []
    ink = ink_page.sub(rect)
    if ink.size == 0:
        return []
    z = ink_page.zoom
    row_has = ink.any(axis=1)
    min_px = max(2, int(min_band_pt * z))
    bands, start = [], None
    for i, v in enumerate(row_has):
        if v and start is None:
            start = i
        elif not v and start is not None:
            if i - start >= min_px:
                bands.append((start, i - 1))
            start = None
    if start is not None and len(row_has) - start >= min_px:
        bands.append((start, len(row_has) - 1))
    out = []
    for b0, b1 in bands:
        cidx = np.where(ink[b0:b1 + 1].any(axis=0))[0]
        if len(cidx) == 0:
            continue
        out.append((rect[1] + b0 / z, rect[1] + (b1 + 1) / z,
                    rect[0] + cidx[0] / z, rect[0] + (cidx[-1] + 1) / z))
    return out


def distribute_text(text: str, bands: list) -> list[tuple[str, tuple]]:
    """把单元格文本按各行带的墨迹宽度比例切分到各行。

    中文排版下每行字数 ∝ 该行的水平跨度，按宽度比例分配比按行数均分更接近真实断行点。
    返回 [(片段文本, 行带), ...]；无行带（空单元格/未检出墨迹）返回空。
    """
    text = (text or "").strip()
    if not text or not bands:
        return []
    if len(bands) == 1:
        return [(text, bands[0])]
    widths = [max(1e-6, b[3] - b[2]) for b in bands]
    total = sum(widths)
    n = len(text)
    cuts, acc = [], 0.0
    for w in widths[:-1]:
        acc += w / total * n
        cuts.append(int(round(acc)))
    pieces, prev = [], 0
    for i, cut in enumerate(cuts):
        cut = max(prev + 1, min(cut, n - (len(bands) - 1 - i)))
        pieces.append(text[prev:cut])
        prev = cut
    pieces.append(text[prev:])
    return [(p, b) for p, b in zip(pieces, bands) if p]


# ---------------------------------------------------------------------------
# 4. 跨页表格分组与 span 生成
# ---------------------------------------------------------------------------

def collect_table_groups(pdf_info: list) -> list[dict]:
    """把 table block 按"带 html 的首页 + 其后连续的空壳续页"聚成跨页表格组。

    MinerU 对跨页表格只在首个 block 上挂完整 html（含后续各页的行），续页的 table
    block 只有 bbox、lines=[]。页码不连续则不视为同一组（避免误吞无关的空表格）。
    """
    groups: list[dict] = []
    cur = None
    for page in pdf_info:
        if not isinstance(page, dict):
            continue
        pi = int(page.get("page_idx", 0))
        for b in page.get("para_blocks") or []:
            if not isinstance(b, dict) or b.get("type") != "table":
                continue
            bbox = b.get("bbox")
            if not bbox or len(bbox) < 4:
                continue
            html = _table_html(b)
            if html:
                cur = {"html": html, "pages": [(pi, list(bbox))]}
                groups.append(cur)
            elif cur is not None and pi == cur["pages"][-1][0] + 1:
                cur["pages"].append((pi, list(bbox)))
            else:
                cur = None       # 孤立的空表格块，无内容可写
    return groups


def _table_html(block: dict) -> str:
    for sb in block.get("blocks") or []:
        for ln in sb.get("lines") or []:
            for sp in ln.get("spans") or []:
                if isinstance(sp, dict) and sp.get("html"):
                    return sp["html"]
    return ""


def build_group_spans(group: dict, ink_pages: dict,
                      bbox_to_pt=None) -> tuple[dict[int, list], str]:
    """为一个表格组生成各页 span。返回 ({page_idx: [span]}, 状态)。

    状态 'ok' 表示网格对账通过；其它值表示应降级回估算算法。
    bbox_to_pt(page_idx, bbox) 用于把 middle_json 的 bbox 换算到 PDF pt 坐标
    （MinerU VLM 后端给的是 0-1 归一化），为 None 时视为已是 pt。
    """
    cells, nrows, ncols = parse_table_cells(group["html"])
    if not cells or nrows == 0 or ncols == 0:
        return {}, "html-empty"

    # 1) 逐页检测网格。pages_pt 是调用方预先换算好的 pt 坐标（并行时 group 需为纯数据，
    #    bbox_to_pt 是闭包不可 pickle），未提供则在此按 bbox_to_pt 现算。
    pages_pt = group.get("pages_pt")
    if pages_pt is None:
        pages_pt = [(pi, bbox_to_pt(pi, b) if bbox_to_pt else b)
                    for pi, b in group["pages"]]
    grids = []
    for pi, pt_bbox in pages_pt:
        ink = ink_pages.get(pi)
        if ink is None:
            return {}, f"no-page({pi})"
        ys, xs = detect_grid(ink, pt_bbox)
        if len(ys) < 2 or len(xs) < 2:
            return {}, f"grid-too-few(p{pi} {len(ys)}x{len(xs)})"
        grids.append({"page": pi, "ys": ys, "xs": xs, "rows": len(ys) - 1})

    # 2) 列数校验: 各页列数须一致且等于 html 列数
    col_counts = {len(g["xs"]) - 1 for g in grids}
    if len(col_counts) != 1:
        return {}, f"col-inconsistent({sorted(col_counts)})"
    det_cols = col_counts.pop()
    if det_cols != ncols:
        # 容错: 表格识别模型常给末列多加一个 colspan=2 的伪影，使展开列数多 1。
        # 仅当越界的 cell 全部起始于末列时判定为该伪影并 clamp；否则说明是竖线漏检
        # （会造成整体列错位），必须降级。
        overflow = [c for c in cells if c.c1 > det_cols - 1]
        if ncols - det_cols == 1 and overflow and all(c.c0 >= det_cols - 1 for c in overflow):
            for c in cells:
                c.c0 = min(c.c0, det_cols - 1)
                c.c1 = min(c.c1, det_cols - 1)
        else:
            return {}, f"col-mismatch(html={ncols} detected={det_cols})"

    # 3) 行数对账，顺带判定续页是否重复表头
    total_rows = sum(g["rows"] for g in grids)
    npages = len(grids)
    if total_rows == nrows:
        repeat_header = False
    elif total_rows - (npages - 1) == nrows:
        repeat_header = True
    else:
        return {}, f"row-mismatch(html={nrows} detected={total_rows} pages={npages})"

    # 4) html 行号 → 页面行槽位（重复表头模式下表头行有多个槽位）
    row_slots: dict[int, list[dict]] = {}
    next_row = 0
    for gi, g in enumerate(grids):
        for ri in range(g["rows"]):
            if repeat_header and gi > 0 and ri == 0:
                html_row = 0
            else:
                html_row = next_row
                next_row += 1
            row_slots.setdefault(html_row, []).append(
                {"page": g["page"], "y0": g["ys"][ri], "y1": g["ys"][ri + 1], "grid": g})

    # 5) 逐 cell 定位 → 单元格内墨迹行对齐 → 生成 span
    out: dict[int, list] = {}
    for cell in cells:
        if not cell.text.strip():
            continue
        for slot in row_slots.get(cell.r0, []):
            g = slot["grid"]
            y1 = slot["y1"]
            if cell.r1 > cell.r0:      # 纵向合并: 同页找结束行，跨页则截到本页表格底部
                same = [s for s in row_slots.get(cell.r1, []) if s["page"] == slot["page"]]
                y1 = same[0]["y1"] if same else g["ys"][-1]
            xs = g["xs"]
            x0 = xs[min(cell.c0, len(xs) - 2)]
            x1 = xs[min(cell.c1 + 1, len(xs) - 1)]
            if x1 - x0 < 2 or y1 - slot["y0"] < 2:
                continue
            bands = detect_text_bands(ink_pages[slot["page"]],
                                      [x0, slot["y0"], x1, y1])
            for piece, band in distribute_text(cell.text, bands):
                out.setdefault(slot["page"], []).append({
                    "bbox": [band[2], band[0], band[3], band[1]],
                    "text": piece,
                    "page_size": None,
                    "coord": "pt",     # 已是 PDF pt，写入时不再做归一化换算
                })
    return out, "ok"


# --- 并行执行 ---------------------------------------------------------------
# 渲染占重建耗时的大头且 get_pixmap 不释放 GIL（多线程实测零加速），只能靠多进程。
# 各表格组彼此独立、用的是同一个 MuPDF，并行结果与串行逐位一致。
#
# 只在 fork 可用的平台启用（Linux 容器即生产环境）：fork 下子进程以 copy-on-write
# 继承父进程，无需重新 import numpy/fitz；Windows 只能 spawn，每个子进程重新 import
# 约 300ms 打底，实测 32 组仅 1.28×，不值得，直接走串行。
_FORK_PDF: dict = {}      # fork 继承给子进程，避免把 PDF 字节 pickle 给每个 worker

_MIN_GROUPS_FOR_MP = 6    # 组太少时进程调度开销盖过收益
_MAX_WORKERS = 4          # 容器 CPU 配额通常有限，且 4 个 worker 已接近该场景的收益上限


def _worker_count(n_groups: int) -> int:
    """决定并行度。FP_TABLE_WORKERS=0 可关闭并行（回落串行）。"""
    import multiprocessing as mp
    env = os.environ.get("FP_TABLE_WORKERS")
    if env is not None:
        try:
            want = int(env)
        except ValueError:
            want = _MAX_WORKERS
        if want <= 0:
            return 1
    else:
        want = _MAX_WORKERS
    if n_groups < _MIN_GROUPS_FOR_MP:
        return 1
    if "fork" not in mp.get_all_start_methods():
        return 1
    return max(1, min(want, n_groups // 2, os.cpu_count() or 1))


def _shard(groups: list, n: int) -> list[list]:
    """把表格组分成 n 片。按组涉及的页数加权轮转，避免跨页大表堆在同一片。"""
    shards: list[list] = [[] for _ in range(n)]
    load = [0] * n
    for g in sorted(groups, key=lambda x: -len(x["pages"])):
        i = load.index(min(load))
        shards[i].append(g)
        load[i] += len(g["pages"])
    return [s for s in shards if s]


def _build_shard(doc, groups: list) -> list[tuple]:
    """串行处理一批表格组，同页位图在批内复用。返回与 groups 等长的结果列表。"""
    ink_pages: dict[int, PageInk] = {}
    out = []
    for g in groups:
        for pi, _ in g["pages_pt"]:
            if pi not in ink_pages and 0 <= pi < doc.page_count:
                ink_pages[pi] = PageInk(doc[pi])
        out.append(build_group_spans(g, ink_pages))
    return out


def _mp_worker(groups: list) -> list[tuple]:
    """子进程入口：从 fork 继承的字节重开 PDF，处理一个分片。"""
    import fitz
    doc = fitz.open(stream=_FORK_PDF["bytes"], filetype="pdf")
    try:
        return _build_shard(doc, groups)
    finally:
        doc.close()


def _run_groups(doc, groups: list, pdf_bytes) -> list[tuple]:
    """并行（可用时）或串行地处理所有表格组，返回与 groups 等长的结果。"""
    workers = _worker_count(len(groups)) if pdf_bytes else 1
    if workers <= 1:
        return _build_shard(doc, groups)
    shards = _shard(groups, workers)
    try:
        import multiprocessing as mp
        from concurrent.futures import ProcessPoolExecutor
        _FORK_PDF["bytes"] = pdf_bytes
        try:
            with ProcessPoolExecutor(len(shards),
                                     mp_context=mp.get_context("fork")) as ex:
                packed = list(ex.map(_mp_worker, shards))
        finally:
            _FORK_PDF.pop("bytes", None)
    except Exception as e:
        # 进程池不可用/子进程异常都不该影响功能，直接串行重算
        logger.info("表格并行重建不可用（%s），回落串行", e)
        return _build_shard(doc, groups)
    # 分片打乱了顺序，按 id 映射回原 groups 顺序
    by_id = {}
    for shard_groups, results in zip(shards, packed):
        for g, r in zip(shard_groups, results):
            by_id[id(g)] = r
    return [by_id[id(g)] for g in groups]


def rebuild_table_spans(doc, middle_json: dict, bbox_to_pt=None, pdf_bytes=None
                        ) -> tuple[dict[int, list], set[int], list[tuple]]:
    """入口: 为整份文档的表格重建 span。

    返回 (spans_by_page, 已接管的页集合, [(页列表, 状态), ...])。
    未接管的页由调用方沿用原估算算法，保证任何检测失败都能安全降级。
    传入 pdf_bytes 时会在 fork 可用的平台上多进程并行（结果与串行完全一致）。
    """
    groups = collect_table_groups(middle_json.get("pdf_info") or [])
    if not groups:
        return {}, set(), []
    # 预先换算 pt 坐标，使 group 成为可跨进程传递的纯数据
    for g in groups:
        g["pages_pt"] = [(pi, list(bbox_to_pt(pi, b)) if bbox_to_pt else list(b))
                         for pi, b in g["pages"] if pi < doc.page_count]

    results = _run_groups(doc, groups, pdf_bytes)

    out: dict[int, list] = {}
    taken: set[int] = set()
    report: list[tuple] = []
    for g, (spans, status) in zip(groups, results):
        pages = [pi for pi, _ in g["pages"]]
        report.append((pages, status))
        if status != "ok":
            logger.info("表格组 页%s 网格重建降级: %s", pages, status)
            continue
        taken.update(pages)
        for pi, sps in spans.items():
            out.setdefault(pi, []).extend(sps)
    return out, taken, report
