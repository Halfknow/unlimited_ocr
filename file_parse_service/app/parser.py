# -*- coding: utf-8 -*-
"""
核心解析器：sglang 返回的 content 字符串 → content_list + markdown。

Unlimited-OCR 真实输出格式（基于实测 sglang 返回，非文档描述）：

    <PAGE><|det|>title [118, 77, 304, 100]<|/det|>Page One Title
    <|det|>text [117, 142, 295, 159]<|/det|>Content of page one.
    <PAGE><|det|>title [118, 77, 304, 100]<|/det|>Page Two Title
    <|det|>text [118, 142, 293, 159]<|/det|>Content of page two.

规则（实测确认）：
  1. 页分隔符 <PAGE>（大写），每页前都有一个（含首页）
  2. 块格式：<|det|>{type} [{x1},{y1},{x2,y2}]<|/det|>{content}
  3. 类型只有 title 和 text（模型不做 equation/table/list/image 细分）
  4. content 是原始文本；公式内联为 LaTeX 反斜杠括号 或 $...$
  5. 坐标 [x1,y1,x2,y2]，实测接近 0-1000 归一化范围

由于模型只给 title/text，content_list 的细分类型（equation/table/list）
需从 content 文本特征启发式推断，对齐 MinerU content_list 字段
（见 MinerU vlm_middle_json_mkcontent.py 的 make_blocks_to_content_list）。
"""

from __future__ import annotations

import logging
import re
from typing import Any

from . import pdf_utils

logger = logging.getLogger("file_parse.parser")

# ---- 真实输出格式的正则 ----
# 页分隔符：<PAGE>（大写，实测）
PAGE_SPLIT_RE = re.compile(r"<PAGE>")

# 块 token：<|det|>{type} [{bbox}]<|/det|>{content}
# type 与 bbox 在同一对标签内，用空格分隔；content 紧跟 </|det|>
TOKEN_RE = re.compile(
    r"<\|det\|>\s*(?P<type>[a-z_]+)\s*(?P<box>\[\s*[\d.,\s]+\s*\])\s*<\|/det\|>",
)

# bbox 内的四元组数字
BOX_NUMS_RE = re.compile(r"\d+(?:\.\d+)?")


def _parse_bbox(box_str: str) -> list[float] | None:
    """从 [x1,y1,x2,y2] 解析出四个坐标。"""
    nums = [float(x) for x in BOX_NUMS_RE.findall(box_str)]
    if len(nums) >= 4:
        return nums[:4]
    return None


def _split_by_pages(content: str) -> list[tuple[int, str]]:
    """按 <PAGE> 切分，返回 [(page_idx, 该页文本), ...]。

    每页前都有一个 <PAGE>（含首页），故 page_idx = 该 <PAGE> 是第几个。
    单页且无 <PAGE> 时，视为第 0 页。
    """
    if "<PAGE>" not in content:
        return [(0, content)] if content.strip() else []

    # 不能过滤空串：空白页会表现为两个 <PAGE> 之间没有 token。
    # 若过滤空页，后续 page_idx 会前移，导致前端 PDF 定位错页。
    raw_parts = content.split("<PAGE>")
    parts = raw_parts[1:] if content.startswith("<PAGE>") else raw_parts
    return [(idx, seg) for idx, seg in enumerate(parts)]


def parse_content(content: str, page_image_paths: list[str] | None = None,
                  page_idx_offset: int = 0
                  ) -> tuple[list[dict], list[dict], dict[str, str]]:
    """解析 sglang 返回的 content 字符串。

    参数:
        content: sglang 返回的原始文本（含 <|det|>/<PAGE> 等）
        page_image_paths: 每页的页面图路径（用于按 bbox 裁切 image/table 区域），
                          索引对应 page_idx；为空则不裁图。
        page_idx_offset: 页面索引偏移。解析 PDF 子页范围时，content_list
                         中的 page_idx 应保持原 PDF 页码，便于前端定位。

    返回:
        (content_list, model_output, images)
        - content_list: 对齐 MinerU content_list 的列表
        - model_output: 每块的原始 (type, bbox, text) 三元组（调试/模型输出）
        - images: {文件名: data:mime;base64,...}（裁切出的图片）
    """
    content_list: list[dict] = []
    model_output: list[dict] = []
    images: dict[str, str] = {}

    page_image_paths = page_image_paths or []
    pages = _split_by_pages(content)
    if page_image_paths and len(pages) < len(page_image_paths):
        # 模型有时会省略尾部空白页的 <PAGE>，这里按输入页面图数量补齐，
        # 确保 middle_json 和 content_list 坐标体系以原 PDF 页码为准。
        pages.extend((idx, "") for idx in range(len(pages), len(page_image_paths)))

    for local_page_idx, seg in pages:
        page_idx = local_page_idx + page_idx_offset
        for m in TOKEN_RE.finditer(seg):
            raw_type = m.group("type").strip()
            bbox_raw = _parse_bbox(m.group("box"))

            # 取该 token 之后到下一个 <|det|> 之前的文本作为内容
            content_text = _take_segment_text(seg, m.end())

            # bbox: 实测接近 0-1000，直接取整（与 MinerU 0-1000 归一化一致）
            bbox_1000 = [int(round(v)) for v in bbox_raw] if bbox_raw else None
            if bbox_1000:
                bbox_1000 = [max(0, min(1000, v)) for v in bbox_1000]

            # 裁切页面图区域（image/table 类型且模型若给出，用于 img_path 回填）
            data_uri = None
            img_name = None
            # 注：实测模型只输出 title/text，无 image/table 类型，故裁图分支暂不触发
            # 保留逻辑以备模型未来输出 image/table 时生效
            if (bbox_raw and raw_type in {"image", "table", "chart"}
                    and local_page_idx < len(page_image_paths)):
                bbox_0_1 = [v / 1000.0 for v in bbox_raw]
                data_uri = pdf_utils.crop_region_to_data_uri(
                    page_image_paths[local_page_idx], bbox_0_1)
                img_name = pdf_utils.gen_image_name()
                images[img_name] = data_uri

            item = _build_content_list_item(
                raw_type, content_text, bbox_1000, page_idx, img_name)
            content_list.append(item)

            model_output.append({
                "type": raw_type,
                "bbox": bbox_1000,
                "page_idx": page_idx,
                "text": content_text,
            })

    logger.info("解析完成: %d 个内容块, %d 页, %d 张图",
                len(content_list), len(pages), len(images))
    return content_list, model_output, images


def _take_segment_text(seg: str, start: int) -> str:
    """从 start 位置取到下一个 <|det|> 之前的文本（本块内容）。"""
    next_pos = seg.find("<|det|>", start)
    if next_pos == -1:
        return seg[start:].strip()
    return seg[start:next_pos].strip()


def _build_content_list_item(raw_type: str, text: str,
                             bbox: list[int] | None, page_idx: int,
                             img_name: str | None) -> dict:
    """把单个块转成 MinerU content_list 项。

    模型实测只输出 title/text。content_list 细分类型从文本特征推断：
      - 标题（raw_type=title 或文本以 # 开头）→ type=text + text_level
      - 纯公式块（整块是 latex 包裹）→ type=equation
      - 列表（多行 - 或 1. 开头）→ type=list
      - 表格（含 <table> 或多列对齐）→ type=table
      - 其它 → type=text
    降级：caption/footnote 缺失时空数组。
    """
    base = {"bbox": bbox or [0, 0, 0, 0], "page_idx": page_idx}

    # --- 标题：模型直接标 title，或文本带 markdown 井号 ---
    if raw_type == "title" or _is_heading(text):
        level, clean = _parse_heading_level(text)
        item = {"type": "text", "text": clean}
        if level != 0:
            item["text_level"] = level
        return {**item, **base}

    # --- 纯公式块（整块是行间公式）---
    if _is_block_equation(text):
        latex = _strip_latex_fences(text)
        item = {"type": "equation", "text": latex, "text_format": "latex"}
        return {**item, **base}

    # --- 表格（含 HTML table 或明显的多列表格结构）---
    if _is_html_table(text):
        item = {
            "type": "table",
            "img_path": f"images/{img_name}" if img_name else "",
            "table_body": text,
            "table_caption": [],
            "table_footnote": [],
        }
        return {**item, **base}

    # --- 列表（多行 - 或数字. 开头）---
    if _is_list_block(text):
        items = _split_list_items(text)
        item = {"type": "list", "sub_type": "text", "list_items": items}
        return {**item, **base}

    # --- 普通文本（兜底，含行内公式 \( \) 的正文）---
    return {"type": "text", "text": text, **base}


# ---- 文本特征判定 ----
def _is_heading(text: str) -> bool:
    return bool(re.match(r"^#{1,6}\s+\S", text))


def _parse_heading_level(text: str) -> tuple[int, str]:
    """从 markdown 标题取 level 与纯文本。"""
    m = re.match(r"^(#{1,6})\s+(.*)$", text)
    if m:
        return min(len(m.group(1)), 4), m.group(2).strip()
    # raw_type=title 但无井号：默认 level=1（模型标了 title 但没给层级）
    return 1, text.strip()


def _is_block_equation(text: str) -> bool:
    r"""整块是否为行间公式（$$ ... $$ 或 \[ ... \] 或 \( ... \) 包裹）。"""
    t = text.strip()
    return (t.startswith("$$") and t.endswith("$$")) or \
           (t.startswith("\\[") and t.endswith("\\]"))


def _strip_latex_fences(text: str) -> str:
    """去掉公式包裹符，返回纯 latex。"""
    t = text.strip()
    for left, right in [("$$", "$$"), ("\\[", "\\]"), ("\\(", "\\)")]:
        if t.startswith(left) and t.endswith(right) and len(t) >= len(left) + len(right):
            return t[len(left):-len(right)].strip()
    return t


def _is_html_table(text: str) -> bool:
    return "<table" in text.lower()


def _is_list_block(text: str) -> bool:
    """多行列表：至少2行以 - / * / 数字. 开头。"""
    lines = [l for l in text.splitlines() if l.strip()]
    if len(lines) < 2:
        return False
    list_lines = sum(1 for l in lines if re.match(r"^\s*(?:[-*+]|\d+[.)])\s+", l))
    return list_lines >= 2


def _split_list_items(text: str) -> list[str]:
    """拆出列表项。- a / * a / 1. a 都支持。"""
    items: list[str] = []
    for line in text.splitlines():
        m = re.match(r"^\s*(?:[-*+]|\d+[.)])\s+(.*)$", line)
        if m:
            items.append(m.group(1).strip())
        elif line.strip() and items:
            items[-1] += " " + line.strip()
        elif line.strip():
            items.append(line.strip())
    return items


# ---- markdown 生成（对齐 MinerU union_make 的 \n\n 连接 + 渲染规则） ----
def content_list_to_markdown(content_list: list[dict],
                             formula_enable: bool = True,
                             table_enable: bool = True) -> str:
    """把 content_list 渲染成 markdown（对齐 MinerU vlm_middle_json_mkcontent.py）。

    - 标题: {'#'*level} text
    - 行间公式: $$ latex $$ （formula_enable=False 时降级为图片）
    - 表格: HTML 直接用（table_enable=False 时降级为图片）
    - 列表: 各项用 '  \\n' 连接（对齐 MinerU LIST 渲染）
    - 段落间: \\n\\n 连接
    """
    parts: list[str] = []
    for blk in content_list:
        btype = blk.get("type", "text")
        seg = ""
        if btype == "text" and "text_level" in blk and blk["text_level"]:
            seg = f"{'#' * blk['text_level']} {blk.get('text', '')}"
        elif btype == "text":
            seg = blk.get("text", "")
        elif btype == "equation":
            if formula_enable:
                seg = f"$$\n{blk.get('text', '')}\n$$"
            elif blk.get("img_path"):
                seg = f"![]({blk['img_path']})"
        elif btype == "table":
            if table_enable and blk.get("table_body"):
                seg = blk["table_body"]
            elif blk.get("img_path"):
                seg = f"![]({blk['img_path']})"
        elif btype in ("image", "chart"):
            cap = blk.get("image_caption") or blk.get("chart_caption") or []
            lines = []
            if blk.get("img_path"):
                lines.append(f"![]({blk['img_path']})")
            if cap:
                lines.append(cap[0])
            seg = "\n".join(lines)
        elif btype == "list":
            items = blk.get("list_items", [])
            seg = "".join(f"{it}  \n" for it in items)
        if seg.strip():
            parts.append(seg.strip())
    return "\n\n".join(parts)
