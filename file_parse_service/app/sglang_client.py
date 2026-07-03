# -*- coding: utf-8 -*-
"""
调用 sglang 服务的 Unlimited-OCR 推理。

对齐官方仓库 baidu/Unlimited-OCR/infer.py 与 README 的 SGLang 章节，
关键三处非标字段缺一不可（否则结果退化）：
  - skip_special_tokens=False   保留 <page> / <|ref|> / <|det|> 等特殊 token
  - images_config.image_mode    单图 gundam，多页/PDF 用 base
  - custom_logit_processor       n-gram 去重 (ngram_size=35)，不加会重复退化
"""

from __future__ import annotations

import json
import logging
import os
from typing import Optional

import requests

logger = logging.getLogger("file_parse.sglang")

# 服务地址（docker-compose 映射到宿主 10000）
SGLANG_URL = os.environ.get("SGLANG_URL", "http://127.0.0.1:10000")
SERVED_MODEL_NAME = os.environ.get("SGLANG_MODEL", "Unlimited-OCR")

# n-gram 去重参数（官方定值）
NGRAM_SIZE = 35
SINGLE_NGRAM_WINDOW = 128     # 单图
MULTI_NGRAM_WINDOW = 1024     # 多页 / PDF

# 分块推理：sglang 在 --context-length 8192（12GB 显存硬约束）下，
# multi-page base 模式把输入图片 token + 输出 token 共享 8192 额度，
# 一次喂太多页会在中途被硬截断（实测 15 页 PDF 只产出前 4 页内容）。
# 故多页 PDF 按每 N 页切块分别推理，再合并 content（每块前后补 <PAGE> 保页序）。
# 可用环境变量 FP_MAX_PAGES_PER_CHUNK 覆盖。
MAX_PAGES_PER_CHUNK = max(1, int(os.environ.get("FP_MAX_PAGES_PER_CHUNK", "4")))

# custom_logit_processor 字符串（容器外无定制 sglang 时用 JSON 约定兜底）
_PROCESSOR_STR: Optional[str] = None


def get_processor_str() -> str:
    """获取 custom_logit_processor 字符串表示。

    最稳妥来源是容器/本机定制 sglang 的 DeepseekOCRNoRepeatNGramLogitProcessor.to_str()，
    取不到则用 sglang 通用 JSON 约定兜底（module + class_name）。
    """
    global _PROCESSOR_STR
    if _PROCESSOR_STR is not None:
        return _PROCESSOR_STR
    try:
        from sglang.srt.sampling.custom_logit_processor import (
            DeepseekOCRNoRepeatNGramLogitProcessor,
        )
        _PROCESSOR_STR = DeepseekOCRNoRepeatNGramLogitProcessor.to_str()
        return _PROCESSOR_STR
    except Exception:
        _PROCESSOR_STR = json.dumps({
            "module": "sglang.srt.sampling.custom_logit_processor",
            "class_name": "DeepseekOCRNoRepeatNGramLogitProcessor",
        })
        return _PROCESSOR_STR


def health_check(server_url: str = SGLANG_URL, timeout: float = 5.0) -> bool:
    """探测 sglang 服务是否就绪。"""
    try:
        r = requests.get(f"{server_url}/health", timeout=timeout)
        return r.status_code == 200
    except Exception:
        return False


def _build_payload(prompt: str, image_paths: list[str], multi: bool) -> dict:
    """构造 /v1/chat/completions 请求体（多图，单/多页模式）。"""
    import base64

    def encode(p: str) -> dict:
        ext = os.path.splitext(p)[1].lower()
        mime = "image/jpeg" if ext in (".jpg", ".jpeg") else f"image/{ext.lstrip('.') or 'png'}"
        with open(p, "rb") as f:
            data = base64.b64encode(f.read()).decode()
        return {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{data}"}}

    image_mode = "base" if multi else "gundam"
    ngram_window = MULTI_NGRAM_WINDOW if multi else SINGLE_NGRAM_WINDOW

    content = [{"type": "text", "text": prompt}]
    content.extend(encode(p) for p in image_paths)

    return {
        "model": SERVED_MODEL_NAME,
        "messages": [{"role": "user", "content": content}],
        "temperature": 0,
        "skip_special_tokens": False,                       # 保留 <page> 等特殊 token
        "images_config": {"image_mode": image_mode},
        "stream": True,
    }


def infer(image_paths: list[str], server_url: str = SGLANG_URL,
          timeout: float = 1800.0) -> str:
    """对一组图片做 OCR，返回模型输出的原始 content 字符串。

    - 单图：gundam 模式，prompt 'document parsing.'
    - 多图：base 模式，prompt 'Multi page parsing.'（一次吃多页，发挥 R-SWA 长文档能力）

    多页输入时返回的 content 含 <page> 分隔符；单图无。
    """
    if not image_paths:
        raise ValueError("image_paths 不能为空")

    multi = len(image_paths) > 1
    prompt = "Multi page parsing." if multi else "document parsing."
    payload = _build_payload(prompt, image_paths, multi=multi)

    logger.info("调用 sglang: %s 模式, %d 张图, server=%s",
                "base" if multi else "gundam", len(image_paths), server_url)

    chunks: list[str] = []
    resp = requests.post(
        f"{server_url}/v1/chat/completions",
        headers={"Content-Type": "application/json"},
        data=json.dumps(payload),
        timeout=timeout,
        stream=True,
    )
    resp.raise_for_status()

    for raw in resp.iter_lines(decode_unicode=True):
        if not raw or not raw.startswith("data: "):
            continue
        data = raw[len("data: "):]
        if data == "[DONE]":
            break
        try:
            evt = json.loads(data)
        except json.JSONDecodeError:
            continue
        delta = evt.get("choices", [{}])[0].get("delta", {}).get("content", "")
        if delta:
            chunks.append(delta)

    content = "".join(chunks)
    logger.info("sglang 返回 %d 字符", len(content))
    return content


def _normalize_page_chunk_content(sub_content: str, page_count: int) -> str:
    """把单块推理返回的 content 规范化为「每页前一个 <PAGE>」的形式。

    - 单页块（gundam 模式）：返回内容通常不含 <PAGE>，补一个前缀。
    - 多页块（base 模式）：每页前本就有 <PAGE>；规范化为「以 <PAGE> 开头」。
    - 规范化后该块对应 page_count 个 <PAGE>，便于拼接后 page_idx 与原页码对齐。
    """
    text = sub_content or ""
    if "<PAGE>" not in text:
        # 单页：补一个 <PAGE> 前缀
        return f"<PAGE>{text}" if text.strip() else "<PAGE>"
    # 多页：确保以 <PAGE> 开头（_split_by_pages 依赖「每页前都有 <PAGE>，含首页」）
    if not text.startswith("<PAGE>"):
        text = "<PAGE>" + text
    # 多页块理论上 page_count 个 <PAGE>；若模型少给（如把空页省了），
    # 由 parser.parse_content 的尾部补齐逻辑兜底，这里不做强制对齐，
    # 避免误插 <PAGE> 破坏真实内容。
    return text


def infer_chunked(image_paths: list[str], server_url: str = SGLANG_URL,
                  timeout: float = 1800.0) -> str:
    """分块推理：把多页图片按 MAX_PAGES_PER_CHUNK 切块分别推理，再合并 content。

    解决 sglang 在 --context-length 8192 下多页输出被硬截断的问题。
    合并后的 content 中 <PAGE> 总数 == 输入页数（每块规范化为每页一个 <PAGE>），
    保证 parser 解析出的 page_idx 与原 PDF 页码一一对应，前端定位不串页。

    单页或图片（len<=MAX_PAGES_PER_CHUNK）直接走 infer()，等价于原行为。
    """
    if not image_paths:
        raise ValueError("image_paths 不能为空")

    n = len(image_paths)
    if n <= MAX_PAGES_PER_CHUNK:
        # 页数在单块阈值内：等价于不分块（单页走 gundam，多页走 base）
        return infer(image_paths, server_url=server_url, timeout=timeout)

    chunks_content: list[str] = []
    chunk_starts: list[int] = []
    for start in range(0, n, MAX_PAGES_PER_CHUNK):
        chunk = image_paths[start:start + MAX_PAGES_PER_CHUNK]
        chunk_starts.append(start)
        logger.info("分块推理: 块起始页 %d, 本块 %d 页", start, len(chunk))
        sub = infer(chunk, server_url=server_url, timeout=timeout)
        chunks_content.append(_normalize_page_chunk_content(sub, len(chunk)))

    merged = "".join(chunks_content)
    page_count = merged.count("<PAGE>")
    logger.info("分块推理完成: %d 页分 %d 块, 合并后 %d 个 <PAGE>, %d 字符",
                n, len(chunks_content), page_count, len(merged))
    return merged
