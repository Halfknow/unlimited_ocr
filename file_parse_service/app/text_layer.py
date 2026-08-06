# -*- coding: utf-8 -*-
"""
基于 MinerU middle_json 重建 PDF 文本层（让扫描件/图片型 PDF 可被搜索、可被 pdf.js 文本层提取）。

原理（与 OCRmyPDF / Tesseract 一致）：
  - MinerU 解析给出每个文本块的精确 bbox（MinerU Pipeline 后端为 pt 绝对坐标，VLM 后端为 0-1 归一化）
  - 用 PyMuPDF 把文本按 bbox 位置写入 PDF，渲染模式 render_mode=3（PDF 标准的"不可见"模式）
  - 文本可被搜索、选中、复制，但视觉上完全不绘制（不遮盖原图）
  - pdf.js 的 getTextContent() 能正常读出 items，前端 textlayer 搜索引掣立即生效

兼容三种 middle_json 结构：
  1. MinerU Pipeline/VLM 真实结构: pdf_info → para_blocks → (Level1 blocks) → lines → spans
     span 字段: bbox, content/image_path, type
  2. para_blocks 无 lines 嵌套: 直接用 block 级 bbox + text/content
  3. UOCR 简化版 middle_json: para_blocks 直接是 content_list 平铺块
"""

from __future__ import annotations

import io
import json
import logging
import os
import re
from typing import Iterable

logger = logging.getLogger("file_parse.text_layer")


# ---------------------------------------------------------------------------
# 1. middle_json → 按页聚合的 span 列表
# ---------------------------------------------------------------------------

def extract_spans(middle_json: dict) -> dict[int, list[dict]]:
    """从 middle_json 提取所有"可写文本 span"，按 page_idx 分组。

    返回: {page_idx: [{"bbox": [x0,y0,x1,y1], "text": "...", "page_size": [w,h]}, ...]}

    兼容:
      - MinerU para_blocks → lines → spans（span 有 bbox + content）
      - para_blocks 直接含 lines（无 Level1 blocks 嵌套）
      - para_blocks 平铺（无 lines，直接用 block 级 bbox + text/content）—— UOCR 简化版
    跳过: image/table_body 类型（其文本是 caption/footnote 子块，会被单独遍历到）
    同时遍历 discarded_blocks: MinerU 会把页脚/页码/落款等标记为 footer/page_number 丢弃，
    这些文字在"重建可搜索文本层"场景下同样需要写入（用户期望能搜到所有可见文字）。

    空壳 block 回填: MinerU 偶尔在 para_blocks 里留下 lines=[] 的空壳 block
    （通常发生在跨页落段、版面重排后的段落），其真实内容在同页的 preproc_blocks 里。
    这里对 para 里 type=text 的空壳 block，按 bbox 从 preproc_blocks 找匹配 block，
    把匹配 block 的 lines/spans 回填，保证文本层完整（实测：跨页段落文字、关键词等
    会被遗漏，导致重建后 PDF 搜不到、前端文字级高亮缺失）。
    """
    by_page: dict[int, list[dict]] = {}
    pdf_info = middle_json.get("pdf_info") or []
    if not isinstance(pdf_info, list):
        return by_page

    for page in pdf_info:
        if not isinstance(page, dict):
            continue
        page_idx = int(page.get("page_idx", 0))
        page_size = page.get("page_size") or [0, 0]
        # para_blocks: 正文结构化块
        para_blocks = page.get("para_blocks") or []
        for block in para_blocks:
            _walk_block(block, page_idx, page_size, by_page)
        # discarded_blocks: 被丢弃的页脚/页码/落款等，同样含可见文本，需写入文本层
        discarded_blocks = page.get("discarded_blocks") or []
        for block in discarded_blocks:
            _walk_block(block, page_idx, page_size, by_page)
        # 空壳 block 回填: para 里 lines=[] 的 text 块，从 preproc_blocks 找同 bbox 内容
        preproc_blocks = page.get("preproc_blocks") or []
        if preproc_blocks:
            before = len(by_page.get(page_idx, []))
            _backfill_empty_shells(para_blocks, preproc_blocks, page_idx, page_size, by_page)
            added = len(by_page.get(page_idx, [])) - before
            if added:
                logger.debug("page_idx=%d preproc_blocks 回填 %d 个 span", page_idx, added)
    return by_page


def _block_has_text(block) -> bool:
    """block 是否含实际文本（lines 非空且至少一个 span/叶子有内容）。"""
    if not isinstance(block, dict):
        return False
    lines = block.get("lines")
    if not isinstance(lines, list) or not lines:
        return False
    for line in lines:
        if not isinstance(line, dict):
            continue
        spans = line.get("spans")
        if isinstance(spans, list) and spans:
            for sp in spans:
                if isinstance(sp, dict) and (_leaf_text(sp) or _leaf_text(line)):
                    return True
        elif _leaf_text(line):
            return True
    return False


def _backfill_empty_shells(para_blocks: list, preproc_blocks: list, page_idx: int,
                           page_size: list, by_page: dict[int, list[dict]]) -> None:
    """对 para 里 lines=[] 的 type=text 空壳 block，从 preproc_blocks 找同 bbox 的 block
    回填其文本内容。image/空 preproc 等情况跳过。
    """
    if not isinstance(para_blocks, list) or not isinstance(preproc_blocks, list):
        return
    shells = [b for b in para_blocks
              if isinstance(b, dict)
              and b.get("type", "text") == "text"
              and not _block_has_text(b)
              and _is_valid_bbox(b.get("bbox"))]
    if not shells:
        return
    for shell in shells:
        sbbox = shell.get("bbox")
        # 在 preproc 找 bbox 最佳匹配（IoU 最大，要求 ≥ 0.7 视为同块）
        best, best_iou = None, 0.0
        for pb in preproc_blocks:
            if not isinstance(pb, dict):
                continue
            pbbox = pb.get("bbox")
            if not _is_valid_bbox(pbbox):
                continue
            iou = _bbox_iou(sbbox, pbbox)
            if iou > best_iou:
                best_iou, best = iou, pb
        if best is None or best_iou < 0.7 or not _block_has_text(best):
            continue
        _walk_block(best, page_idx, page_size, by_page)


def _walk_block(node: dict, page_idx: int, page_size: list,
                by_page: dict[int, list[dict]]) -> None:
    """递归遍历 block，把所有"含文本的 span/line/block"收集到 by_page。

    处理顺序兼容 Level1 → Level2 → lines → spans 的嵌套，以及平铺结构。
    """
    if not isinstance(node, dict):
        return

    # 1) 节点本身直接是 span（含 content/image_path + bbox）
    #    表格特殊处理: MinerU 表格 OCR 把整表文字压成单个 html 字符串（span 无 content，
    #    文字全在 html 里，bbox 是整表大框）。这里解析 html 的 <tr>/<td>，按行列网格把每个
    #    单元格拆成独立 span（估算 bbox），让重建后的文本层能按单元格定位，搜索绿框落到
    #    大致正确的行列区域而非盖整张表。无 html 的表格（图片型/lines_deleted）跳过。
    html_str = node.get("html")
    if isinstance(html_str, str) and html_str.strip() and "<table" in html_str.lower():
        grid = _parse_table_html(html_str)
        cell_bboxes = _estimate_cell_bboxes(node.get("bbox"), grid)
        if cell_bboxes:
            for r, row_bboxes in enumerate(cell_bboxes):
                for c, cbbox in enumerate(row_bboxes):
                    text = grid[r][c] if c < len(grid[r]) else ""
                    if text and _is_valid_bbox(cbbox):
                        by_page.setdefault(page_idx, []).append({
                            "bbox": list(cbbox[:4]),
                            "text": text,
                            "page_size": list(page_size) if page_size else None,
                            # 标记来源，便于 rebuild_text_layer 在框线网格重建成功时整体替换
                            "src": "table_html",
                        })
    elif _is_text_leaf(node):
        text = _leaf_text(node)
        bbox = node.get("bbox")
        if text and _is_valid_bbox(bbox):
            by_page.setdefault(page_idx, []).append({
                "bbox": list(bbox[:4]),
                "text": text,
                "page_size": list(page_size) if page_size else None,
            })

    # 2) MinerU 结构: block 下挂 lines（每 line 含 spans）
    lines = node.get("lines")
    if isinstance(lines, list):
        for line in lines:
            if isinstance(line, dict):
                spans = line.get("spans")
                if isinstance(spans, list):
                    for sp in spans:
                        _walk_block(sp, page_idx, page_size, by_page)
                else:
                    # line 本身可能是叶子
                    _walk_block(line, page_idx, page_size, by_page)

    # 3) Level1 block (table/image/chart) 下挂 Level2 sub-blocks
    sub_blocks = node.get("blocks")
    if isinstance(sub_blocks, list):
        for sub in sub_blocks:
            _walk_block(sub, page_idx, page_size, by_page)


def _is_text_leaf(node: dict) -> bool:
    """判断 node 是否是一个"可直接取文本的叶子"（span 或平铺 block）。"""
    if "bbox" not in node:
        return False
    # span: 有 content（文本）或 image_path（跳过，不算文本叶子）
    if "content" in node:
        # image_path 类型 span 不写入文本层（其本身是图片）
        ntype = node.get("type", "")
        if ntype in ("image", "image_body"):
            return False
        return True
    # 平铺 block: 有 text 字段（UOCR 简化版 content_list）
    if "text" in node:
        return True
    return False


def _leaf_text(node: dict) -> str:
    """从叶子节点取文本（兼容 content / text 两种字段）。"""
    if "content" in node:
        return _to_str(node.get("content"))
    if "text" in node:
        return _to_str(node.get("text"))
    return ""


def _to_str(v) -> str:
    """容错: 把任意 content 值转成字符串（MinerU 偶尔返回 list/None）。"""
    if v is None:
        return ""
    if isinstance(v, str):
        return v
    if isinstance(v, list):
        # 列表项拼接（list_items 场景）
        return "\n".join(_to_str(x) for x in v)
    return str(v)


# 表格 html 解析正则。MinerU 表格 OCR 模型输出的 html 形如:
#   <table><tr><td rowspan=1 colspan=1>序号</td>...</tr>...</table>
# 无属性引号、无 thead/tbody，<td>/<th> 带 rowspan/colspan 数字属性。
_RE_TR = re.compile(r"<tr[^>]*>(.*?)</tr>", re.IGNORECASE | re.DOTALL)
_RE_CELL = re.compile(r"<t[dh][^>]*>(.*?)</t[dh]>", re.IGNORECASE | re.DOTALL)
_RE_TAG = re.compile(r"<[^>]+>")
_RE_COLSPAN = re.compile(r"colspan\s*=\s*['\"]?(\d+)", re.IGNORECASE)
_RE_ROWSPAN = re.compile(r"rowspan\s*=\s*['\"]?(\d+)", re.IGNORECASE)


def _parse_table_html(html_str: str) -> list[list[str]]:
    """解析 MinerU 表格 html，返回行列网格 [[cell_text, ...], ...]。

    每个 <tr> 一行，<td>/<th> 一个单元格，剥嵌套标签得纯文本（空白折叠）。
    兼容 colspan（占多列时后续列留空字符串占位）、rowspan（简化：重复单元格文字不跨行复制，
    只在原位置保留文字——重建文本层只需文字落点近似，不需要完整表格语义）。
    """
    if not html_str or not isinstance(html_str, str):
        return []
    grid: list[list[str]] = []
    for tr_match in _RE_TR.finditer(html_str):
        row: list[str] = []
        for cell_match in _RE_CELL.finditer(tr_match.group(1)):
            text = _RE_TAG.sub("", cell_match.group(1))
            text = re.sub(r"\s+", " ", text).strip()
            row.append(text)
        if row:
            grid.append(row)
    return grid


def _estimate_cell_bboxes(table_bbox: list, grid: list[list[str]]) -> list[list[list[float]]]:
    """基于整表 bbox 和行列网格，估算每个单元格的 bbox。

    返回与 grid 同构的二维列表，每个元素是该单元格的 [x0,y0,x1,y1]。
    MinerU 不提供单元格级坐标，这里按"列宽 ∝ 各列文字总长加权、行高均分"估算:
      - 列宽: 每列所有单元格文字长度求和，加最小宽度保底（避免空列宽度为0），
        归一化到整表宽。文字多的列（如"目标任务"）更宽，符合表格视觉直觉。
      - 行高: 简单均分 table_h / nrows（无文字高度信息）。
    这是估算定位（非真实坐标），精度为行/列级，用于让搜索绿框落到大致正确的单元格区域，
    而非盖整张表。
    """
    if not grid or not _is_valid_bbox(table_bbox):
        return []
    tx0, ty0, tx1, ty1 = [float(v) for v in table_bbox[:4]]
    table_w = tx1 - tx0
    table_h = ty1 - ty0
    nrows = len(grid)
    ncols = max((len(r) for r in grid), default=0)
    if ncols == 0:
        return []

    # 列宽：按各列文字总长加权
    col_weights = []
    for c in range(ncols):
        total_len = sum(len(row[c]) if c < len(row) else 0 for row in grid)
        col_weights.append(max(total_len, 1))   # 最小权重1，避免空列宽度为0
    total_weight = sum(col_weights)
    # 累积列边界 x 坐标
    col_x = [tx0]
    acc = tx0
    for w in col_weights:
        acc += table_w * (w / total_weight)
        col_x.append(acc)
    col_x[-1] = tx1   # 修正浮点误差，确保末列右边界 = 表右边界

    row_h = table_h / nrows
    result: list[list[list[float]]] = []
    for r, row in enumerate(grid):
        y0 = ty0 + r * row_h
        y1 = ty0 + (r + 1) * row_h if r < nrows - 1 else ty1
        row_cells: list[list[float]] = []
        for c in range(len(row)):
            x0 = col_x[c] if c < len(col_x) else tx1
            x1 = col_x[c + 1] if c + 1 < len(col_x) else tx1
            row_cells.append([x0, y0, x1, y1])
        result.append(row_cells)
    return result


def _is_valid_bbox(bbox) -> bool:
    """bbox 必须是 4 个正数且 x1>x0, y1>y0（否则跳过）。"""
    if not isinstance(bbox, (list, tuple)) or len(bbox) < 4:
        return False
    try:
        x0, y0, x1, y1 = [float(v) for v in bbox[:4]]
    except (TypeError, ValueError):
        return False
    return x1 > x0 and y1 > y0 and x0 >= 0 and y0 >= 0


def _bbox_iou(a: list | tuple, b: list | tuple) -> float:
    """两矩形交并比（IoU）。任一非法返回 0。用于 para 空壳 block 与 preproc block 的同位置匹配。"""
    try:
        ax0, ay0, ax1, ay1 = [float(v) for v in a[:4]]
        bx0, by0, bx1, by1 = [float(v) for v in b[:4]]
    except (TypeError, ValueError):
        return 0.0
    ix0, iy0 = max(ax0, bx0), max(ay0, by0)
    ix1, iy1 = min(ax1, bx1), min(ay1, by1)
    if ix1 <= ix0 or iy1 <= iy0:
        return 0.0
    inter = (ix1 - ix0) * (iy1 - iy0)
    area_a = (ax1 - ax0) * (ay1 - ay0)
    area_b = (bx1 - bx0) * (by1 - by0)
    union = area_a + area_b - inter
    return inter / union if union > 0 else 0.0


# ---------------------------------------------------------------------------
# 2. 坐标归一化
# ---------------------------------------------------------------------------

def detect_coord_mode(spans: list[dict], declared_page_size: list | None) -> str:
    """根据一页所有 span 的 bbox 统计特征判定坐标体系。

    返回 'unit'（0-1 归一化）或 'pt'（绝对坐标）。

    MinerU middle_json 只有两种坐标体系（据官方文档）:
      - Pipeline 后端: pt 绝对坐标（与 page_size 同量级）
      - VLM 后端:      0-1 归一化（bbox 值 ∈ [0,1]）
    content_list.json 才用 0-1000 归一化，但重建文本层用的是 middle_json，不会遇到 0-1000。
    故此处只需区分 unit 和 pt，避免历史上把 A4 pt 坐标（宽595，天然<1000）误判成 0-1000。

    判据: 取所有 bbox max 值的中位数，≤ 1.0 视为 unit，否则视为 pt。
    """
    if not spans:
        return "pt"
    maxes = []
    for s in spans:
        b = s.get("bbox")
        if isinstance(b, (list, tuple)) and len(b) >= 4:
            try:
                maxes.append(max(abs(float(v)) for v in b[:4]))
            except (TypeError, ValueError):
                pass
    if not maxes:
        return "pt"
    maxes.sort()
    median = maxes[len(maxes) // 2]
    # 0-1 归一化的中位数 ≤ 1；留 1.5 容差应对个别边界（如 1.0 出现在归一化坐标里）
    return "unit" if median <= 1.5 else "pt"


def normalize_bbox_to_pt(bbox: list[float],
                         declared_page_size: list | None,
                         actual_w: float, actual_h: float,
                         coord_mode: str = "auto") -> tuple[float, float, float, float]:
    """把 middle_json 的 bbox 换算到 PDF 实际页面的 pt 坐标。

    coord_mode: 'unit'(0-1归一化) / 'thousand'(0-1000归一化) / 'pt'(绝对坐标) / 'auto'(单bbox启发式，不推荐)
    推荐由 detect_coord_mode 整页判定后传入明确模式，避免单个小 bbox 误判。

    返回 (x0, y0, x1, y1) pt，y 向下（PyMuPDF 坐标系）。
    """
    x0, y0, x1, y1 = [float(v) for v in bbox[:4]]

    # 解析声明的 page_size（middle_json 里每页都有，是 bbox 坐标系的基准）
    dw = dh = 0.0
    if isinstance(declared_page_size, (list, tuple)) and len(declared_page_size) >= 2:
        try:
            dw, dh = float(declared_page_size[0]), float(declared_page_size[1])
        except (TypeError, ValueError):
            dw = dh = 0.0
    ref_w = dw if dw > 0 else actual_w     # 无声明时按实际页面当基准
    ref_h = dh if dh > 0 else actual_h

    # auto 模式：单 bbox 启发式（向后兼容，但不如整页判定可靠）
    if coord_mode == "auto":
        max_v = max(abs(x0), abs(y0), abs(x1), abs(y1))
        if max_v <= 1.0:
            coord_mode = "unit"
        elif max_v <= 1000.0 and max_v < min(ref_w, ref_h) * 0.5:
            coord_mode = "thousand"
        else:
            coord_mode = "pt"

    if coord_mode == "unit":
        # 0-1 归一化（MinerU VLM 后端）: × page_size 得到声明坐标系的 pt
        x0, x1 = x0 * ref_w, x1 * ref_w
        y0, y1 = y0 * ref_h, y1 * ref_h
    elif coord_mode == "thousand":
        # 0-1000 归一化: ÷1000 × page_size
        x0, x1 = x0 / 1000.0 * ref_w, x1 / 1000.0 * ref_w
        y0, y1 = y0 / 1000.0 * ref_h, y1 / 1000.0 * ref_h
    # else: pt，无需归一化

    # 若声明的 page_size 与实际 PDF 页面不一致（PDF 被缩放过），按比例换算到实际坐标系
    if dw > 0 and dh > 0 and (abs(dw - actual_w) > 1 or abs(dh - actual_h) > 1):
        sx, sy = actual_w / dw, actual_h / dh
        x0, x1 = x0 * sx, x1 * sx
        y0, y1 = y0 * sy, y1 * sy

    # 夹紧到页面内
    x0 = max(0.0, min(actual_w, x0))
    x1 = max(0.0, min(actual_w, x1))
    y0 = max(0.0, min(actual_h, y0))
    y1 = max(0.0, min(actual_h, y1))
    return x0, y0, x1, y1


# ---------------------------------------------------------------------------
# 3. 主函数: 写入不可见文本层
# ---------------------------------------------------------------------------

# 公文常用黑体字体文件：优先复用项目内已有的 simhei.ttf，保证 Linux/Windows 跨平台一致
# （不依赖系统字体）；都找不到则降级 PyMuPDF 内置 china-s。
# 按优先级搜索多个候选位置（本项目本地 → 同级项目 document_conversion_service）
_HERE = os.path.dirname(os.path.abspath(__file__))
_FONT_CANDIDATES = [
    # 1) 本项目自带字体目录（自包含，最稳定）
    os.path.join(_HERE, "..", "vendor", "fonts", "simhei.ttf"),
    # 2) 同级项目 document_conversion_service 的字体目录（避免重复下载）
    os.path.join(_HERE, "..", "..", "..", "document_conversion_service", "vendor", "fonts", "simhei.ttf"),
]
_FALLBACK_FONT = "china-s"   # PyMuPDF 内置简体中文（黑体类），无需字体文件


def _load_cjk_font():
    """加载中文字体：优先 simhei.ttf（公文黑体），降级 china-s。

    返回 (fitz.Font, source_desc)，source_desc 用于日志说明实际用了哪个字体。
    """
    import fitz
    for path in _FONT_CANDIDATES:
        ap = os.path.abspath(path)
        if os.path.exists(ap):
            try:
                font = fitz.Font(fontfile=ap)
                logger.info("文本层使用字体: simhei.ttf (%s)", ap)
                return font, f"simhei.ttf@{ap}"
            except Exception as e:
                logger.warning("加载 simhei.ttf 失败，降级内置字体: %s", e)
                break
    # 降级：PyMuPDF 内置 china-s（无需字体文件，跨平台稳定）
    font = fitz.Font(_FALLBACK_FONT)
    logger.info("文本层使用内置降级字体: %s", _FALLBACK_FONT)
    return font, _FALLBACK_FONT


def _apply_table_grid(doc, middle_json: dict, spans_by_page: dict,
                      coord_modes: dict, pdf_bytes=None) -> None:
    """用框线网格重建表格 span，就地替换 spans_by_page 中的 html 估算 span。

    MinerU 的表格 span 只给整表 bbox + html，没有单元格坐标，按行高均分/列宽按字数
    估算出来的位置与真实排版偏差极大（实测 46% 的搜索命中框落在空白处）。这里改用
    页面框线检测出真实网格；任一环节对不上（无框线表格、行列数与 html 不符、numpy
    缺失）都保持原估算结果不变，保证只增不减。
    """
    try:
        from .table_grid import rebuild_table_spans
    except ImportError as e:      # numpy 未安装等
        logger.info("表格网格重建不可用，沿用估算定位: %s", e)
        return

    page_sizes = {}
    for page in middle_json.get("pdf_info") or []:
        if isinstance(page, dict):
            page_sizes[int(page.get("page_idx", 0))] = page.get("page_size")

    def bbox_to_pt(page_idx: int, bbox):
        page = doc[page_idx]
        return normalize_bbox_to_pt(bbox, page_sizes.get(page_idx),
                                    page.rect.width, page.rect.height,
                                    coord_modes.get(page_idx, "pt"))

    try:
        table_spans, taken, report = rebuild_table_spans(
            doc, middle_json, bbox_to_pt, pdf_bytes)
    except Exception as e:        # 检测过程异常不应影响整体重建
        logger.warning("表格网格重建失败，沿用估算定位: %s", e)
        return

    for page_idx in taken:
        spans_by_page[page_idx] = [s for s in spans_by_page.get(page_idx, [])
                                   if s.get("src") != "table_html"]
    added = 0
    for page_idx, sps in table_spans.items():
        spans_by_page.setdefault(page_idx, []).extend(sps)
        added += len(sps)
    if report:
        ok = sum(1 for _, st in report if st == "ok")
        logger.info("表格网格重建: %d/%d 组成功，覆盖 %d 页，写入 %d 个单元格行 span",
                    ok, len(report), len(taken), added)


def rebuild_text_layer(pdf_bytes: bytes, middle_json) -> bytes:
    """给 PDF 写入不可见文本层（render_mode=3）。

    Args:
        pdf_bytes: 原始 PDF 字节
        middle_json: MinerU middle_json（dict 或 JSON 字符串）

    Returns:
        重建文本层后的 PDF 字节（新对象，不修改入参）
    """
    import fitz  # PyMuPDF

    if isinstance(middle_json, (str, bytes)):
        middle_json = json.loads(middle_json)
    if not isinstance(middle_json, dict):
        raise ValueError("middle_json 必须是 dict 或 JSON 字符串")

    spans_by_page = extract_spans(middle_json)
    if not spans_by_page:
        raise ValueError(
            "middle_json 中未提取到任何带 bbox 的文本 span，无法重建文本层"
        )

    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    total_pages = doc.page_count

    # 整页坐标体系必须在表格网格 span（已是 pt）混入之前判定，否则会污染 unit/pt 判据
    coord_modes = {pi: detect_coord_mode(sps, sps[0].get("page_size") if sps else None)
                   for pi, sps in spans_by_page.items()}
    _apply_table_grid(doc, middle_json, spans_by_page, coord_modes, pdf_bytes)
    font, font_source = _load_cjk_font()  # 优先 simhei.ttf（公文黑体），降级 china-s
    # 字体度量（归一化值，需 ×fontsize 得实际 pt）：用于把文本精确放入 bbox
    # 不同字体度量不同（simhei asc≈0.859, china-s asc≈1.043），这里动态读取保证字号计算正确
    font_asc = font.ascender
    font_desc = font.descender
    font_full_height = font_asc - font_desc
    written = 0

    try:
        for page_idx in range(total_pages):
            spans = spans_by_page.get(page_idx)
            if not spans:
                continue
            page = doc[page_idx]
            page_w, page_h = page.rect.width, page.rect.height
            tw = fitz.TextWriter(page.rect, color=(1, 1, 1))  # 颜色无意义，render_mode=3 不绘制
            # 整页坐标体系已在表格重建前判定（见上），此处直接取用
            coord_mode = coord_modes.get(page_idx, "pt")

            for sp in spans:
                bbox = sp.get("bbox")
                text = sp.get("text", "").strip()
                declared_size = sp.get("page_size")
                if not text or not _is_valid_bbox(bbox):
                    continue
                # 框线网格重建出的 span 已是 PDF pt 坐标，跳过归一化换算
                sp_mode = "pt" if sp.get("coord") == "pt" else coord_mode
                x0, y0, x1, y1 = normalize_bbox_to_pt(
                    bbox, declared_size, page_w, page_h, sp_mode)
                bbox_w, bbox_h = x1 - x0, y1 - y0
                if bbox_w < 1 or bbox_h < 1:
                    continue

                # === 字号 + 整段写入 ===
                #
                # MinerU 只给整行 span 的 bbox，不提供每字位置。把整段文字一次 append 到
                # bbox 左边界，字号由 bbox 高度约束（垂直填满）。若文字超宽（半角多/字号过大）
                # 则按宽度比例缩小字号，保证不溢出 bbox。
                #
                # 历史背景: 此前用 batch/justify/fill 三段决策 + 逐字 append 控制字间距，
                # 意图让公文两端对齐的字符均匀分布且多字词可搜。但文本层 render_mode=3
                # 不可见，字间距只影响视觉不影响搜索——整段 append 写入的字符天然连续
                # （同一起点顺序排列），search_for / getTextContent 都能匹配多字词。
                # 实测逐字 append 每次调用 ~120μs 固定开销，2000+ 字累积占重建耗时 70%+；
                # 改整段后单字开销降到 ~7μs，重建提速约 2 倍，搜索命中完全一致。
                fontsize = bbox_h / font_full_height
                est_text_w = font.text_length(text, fontsize=fontsize)
                if est_text_w > bbox_w:
                    # 文字超宽 → 按宽度比例缩小字号
                    fontsize = fontsize * bbox_w / est_text_w
                fontsize = max(4.0, fontsize)

                # 插入点（baseline）: 让文字垂直居中于 bbox
                text_actual_h = fontsize * font_full_height
                y_offset = (bbox_h - text_actual_h) / 2
                baseline_y = y0 + y_offset + font_asc * fontsize

                # 整段一次 append（字符连续，多字词可搜；不可见故无需控制字间距）
                try:
                    tw.append(fitz.Point(x0, baseline_y), text,
                              font=font, fontsize=fontsize)
                    written += 1
                except Exception as e:
                    # 个别 span 写入失败不应中断整体（如超宽文本被 TextWriter 拒绝）
                    logger.debug("跳过 span (page=%d): %r 失败: %s",
                                 page_idx, text[:30], e)
                    continue

            # render_mode=3: 不可见（neither fill nor stroke nor clip），但仍可搜索/选中
            tw.write_text(page, render_mode=3)

        out = io.BytesIO()
        # 不用 deflate: zlib 压缩占 save 耗时的 95%+（726ms→14ms），且浏览器本地加载对体积不敏感。
        # garbage=0 跳过对象树垃圾回收（实测 garbage 等级对耗时无影响，但 0 最轻量）。
        doc.save(out, garbage=0, deflate=False)
        logger.info("文本层重建完成: %d 页, 写入 %d 个 span", total_pages, written)
        return out.getvalue()
    finally:
        doc.close()
