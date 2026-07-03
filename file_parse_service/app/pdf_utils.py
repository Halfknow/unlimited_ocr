# -*- coding: utf-8 -*-
"""
PDF / 图片处理工具。

- PDF → 页面图片 (PyMuPDF, 300dpi)
- 按 bbox 从页面图裁切图片区域（用于 content_list 的 image/table img_path 回填）
- bbox 归一化坐标 (0-999 Unlimited-OCR → 0-1000 MinerU) 的换算
"""

from __future__ import annotations

import base64
import io
import logging
import os
import tempfile
import uuid
from typing import Optional

logger = logging.getLogger("file_parse.pdf")

PDF_DPI = 300  # 官方 infer.py 使用 300

# Unlimited-OCR 的 det 坐标是 0-999 归一化；MinerU content_list.bbox 是 0-1000 归一化
UOCR_COORD_MAX = 999.0
MINERU_COORD_MAX = 1000.0


def guess_suffix(path: str) -> str:
    """从路径推断小写后缀（无点）。"""
    return os.path.splitext(path)[1].lstrip(".").lower()


def pdf_to_images(pdf_bytes: bytes, dpi: int = PDF_DPI,
                  start_page: int = 0, end_page: Optional[int] = None) -> list[tuple[str, int, int]]:
    """把 PDF 每页渲染成 PNG，返回 [(临时图片路径, 原始宽pt, 原始高pt), ...]。

    应用 start_page / end_page 切片（对齐 MinerU 的 start_page_id / end_page_id）。
    PyMuPDF 的 page.get_size() 返回 pt (1/72 inch)；渲染用 matrix 缩放到目标 dpi。
    """
    import fitz  # PyMuPDF

    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    tmp_dir = tempfile.mkdtemp(prefix="fp_pdf_")
    mat = fitz.Matrix(dpi / 72, dpi / 72)

    total = doc.page_count
    e = total if end_page is None or end_page >= total else end_page + 1
    s = max(0, start_page)

    out: list[tuple[str, int, int]] = []
    for i in range(s, e):
        page = doc[i]
        w_pt, h_pt = page.rect.width, page.rect.height
        out_path = os.path.join(tmp_dir, f"page_{i:04d}.png")
        page.get_pixmap(matrix=mat).save(out_path)
        out.append((out_path, int(w_pt), int(h_pt)))
    doc.close()
    logger.info("PDF → %d 页图片 (dpi=%d, pages %d-%d)", len(out), dpi, s, e - 1)
    return out


def image_bytes_to_pdf_bytes(image_bytes: bytes) -> bytes:
    """单图 → 单页 PDF（对齐 MinerU read_fn 对图片的处理）。"""
    import fitz
    from PIL import Image

    img = Image.open(io.BytesIO(image_bytes)).convert("RGB")
    w, h = img.size
    pdf_bytes_io = io.BytesIO()
    img.save(pdf_bytes_io, format="PDF", resolution=72.0)
    # 用 fitz 包一层，保证统一走 pdf 路径
    doc = fitz.open(stream=pdf_bytes_io.getvalue(), filetype="pdf")
    out = io.BytesIO()
    doc.save(out)
    doc.close()
    _ = w, h
    return out.getvalue()


def scale_bbox_uocr_to_mineru(bbox: list[float]) -> list[int]:
    """0-999 归一化 bbox → 0-1000 归一化 bbox（四舍五入，夹紧到 [0,1000]）。"""
    scale = MINERU_COORD_MAX / UOCR_COORD_MAX
    out = []
    for v in bbox[:4]:
        iv = int(round(v * scale))
        iv = max(0, min(int(MINERU_COORD_MAX), iv))
        out.append(iv)
    return out


def crop_region_to_data_uri(page_image_path: str, bbox_0_1: list[float],
                            fmt: str = "png") -> str:
    """从页面图按 [x0,y0,x1,y1](0-1 归一化) 裁切区域，返回 data URI。

    用于 content_list 的 image/table img_path：在 markdown 里是文件名引用，
    这里把裁切图编码成 base64 data URI 回填到 images 字典。
    """
    from PIL import Image

    img = Image.open(page_image_path)
    w, h = img.size
    x0 = max(0, int(bbox_0_1[0] * w))
    y0 = max(0, int(bbox_0_1[1] * h))
    x1 = min(w, int(bbox_0_1[2] * w))
    y1 = min(h, int(bbox_0_1[3] * h))
    if x1 <= x0 or y1 <= y0:
        # 无效区域：返回整页缩略
        crop = img
    else:
        crop = img.crop((x0, y0, x1, y1))

    bio = io.BytesIO()
    save_fmt = "JPEG" if fmt.lower() in ("jpg", "jpeg") else "PNG"
    mime = "image/jpeg" if save_fmt == "JPEG" else "image/png"
    crop.save(bio, format=save_fmt)
    b64 = base64.b64encode(bio.getvalue()).decode()
    return f"data:{mime};base64,{b64}"


def gen_image_name(ext: str = "png") -> str:
    """生成 images 字典用的图片文件名（对齐 MinerU 的 md5 命名风格）。"""
    return f"{uuid.uuid4().hex}.{ext}"
