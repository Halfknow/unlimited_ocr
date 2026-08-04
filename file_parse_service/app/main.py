# -*- coding: utf-8 -*-
"""
Unlimited-OCR file_parse 服务 —— FastAPI 入口。

入参/出参与 MinerU 公开 API 一致（JSON 形态），底层接 sglang 的 Unlimited-OCR。
参考: MinerU/mineru/cli/fast_api.py 的 /file_parse 与 build_result_dict。

启动:
    cd file_parse_service
    pip install -r requirements.txt
    python -m uvicorn app.main:app --host 0.0.0.0 --port 8001
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from pathlib import Path
from typing import Annotated, Optional

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from starlette.concurrency import run_in_threadpool

from . import mineru_schema as schema
from . import pdf_utils, sglang_client, text_layer
from .parser import content_list_to_markdown, parse_content

logging.basicConfig(
    level=os.environ.get("FP_LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("file_parse")

parse_lock = asyncio.Lock()
parse_active_jobs = 0
last_sglang_health: dict[str, object] = {"ok": None, "ts": 0.0}

app = FastAPI(
    title="Unlimited-OCR file_parse (MinerU-compatible)",
    version=schema.SERVICE_VERSION,
)

# 允许网页直接调用（Node 同源代理时不需要，但保留方便调试）
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
async def health():
    """健康检查（与 MinerU /health 风格一致）。"""
    busy = parse_lock.locked() or parse_active_jobs > 0
    if busy:
        cached_ok = last_sglang_health.get("ok")
        sglang_ok = True if cached_ok is None else bool(cached_ok)
        return {
            "status": "busy",
            "version": schema.SERVICE_VERSION,
            "backend": "unlimited-ocr",
            "sglang_url": sglang_client.SGLANG_URL,
            "sglang_ready": sglang_ok,
            "busy": True,
            "active_jobs": parse_active_jobs,
            "health_source": "cached_during_parse",
            "last_sglang_health_ts": last_sglang_health.get("ts"),
        }

    sglang_ok = await run_in_threadpool(sglang_client.health_check)
    last_sglang_health.update({"ok": sglang_ok, "ts": time.time()})
    return {
        "status": "healthy" if sglang_ok else "degraded",
        "version": schema.SERVICE_VERSION,
        "backend": "unlimited-ocr",
        "sglang_url": sglang_client.SGLANG_URL,
        "sglang_ready": sglang_ok,
    }


@app.post("/file_parse")
async def file_parse(
    files: Annotated[list[UploadFile], File(description="上传 PDF/图片进行解析")],
    lang_list: Annotated[list[str], Form()] = ["ch"],
    backend: Annotated[str, Form()] = "vlm-engine",
    effort: Annotated[str, Form()] = "medium",
    parse_method: Annotated[str, Form()] = "auto",
    formula_enable: Annotated[bool, Form()] = True,
    table_enable: Annotated[bool, Form()] = True,
    image_analysis: Annotated[bool, Form()] = True,
    server_url: Annotated[Optional[str], Form()] = None,
    return_md: Annotated[bool, Form()] = True,
    return_middle_json: Annotated[bool, Form()] = False,
    return_model_output: Annotated[bool, Form()] = False,
    return_content_list: Annotated[bool, Form()] = False,
    return_images: Annotated[bool, Form()] = False,
    response_format_zip: Annotated[bool, Form()] = False,
    return_original_file: Annotated[bool, Form()] = False,
    client_side_output_generation: Annotated[bool, Form()] = False,
    start_page_id: Annotated[int, Form()] = 0,
    end_page_id: Annotated[int, Form()] = 99999,
):
    """与 MinerU /file_parse 同名同参（JSON 形态）。底层走 Unlimited-OCR。"""
    # 本期边界：只支持 JSON，不实现 ZIP
    if response_format_zip:
        raise HTTPException(
            status_code=400,
            detail="本期暂不支持 response_format_zip=true，请使用 JSON 返回。",
        )
    if not files:
        raise HTTPException(status_code=400, detail="未提供 files")

    # 校验后缀
    for f in files:
        suffix = Path(f.filename or "").suffix.lstrip(".").lower()
        if suffix not in schema.SUPPORTED_UPLOAD_SUFFIXES:
            raise HTTPException(
                status_code=400,
                detail=f"不支持的后缀: .{suffix}，当前仅支持 "
                       f"{sorted(schema.SUPPORTED_UPLOAD_SUFFIXES)}",
            )

    results: dict[str, dict] = {}
    async with parse_lock:
        global parse_active_jobs
        parse_active_jobs += 1
        try:
            # 探测 sglang（提前给清晰错误）。放在线程池里，避免阻塞事件循环和 /health。
            sglang_ok = await run_in_threadpool(sglang_client.health_check)
            last_sglang_health.update({"ok": sglang_ok, "ts": time.time()})
            if not sglang_ok:
                raise HTTPException(
                    status_code=503,
                    detail=f"sglang 服务不可达: {sglang_client.SGLANG_URL}，请先启动 Unlimited-OCR sglang 服务",
                )

            for f in files:
                stem = Path(f.filename or "upload").stem
                raw = await f.read()
                try:
                    parts = await run_in_threadpool(
                        _parse_one,
                        raw_bytes=raw,
                        filename=f.filename or "upload.pdf",
                        start_page_id=start_page_id,
                        end_page_id=end_page_id,
                        formula_enable=formula_enable,
                        table_enable=table_enable,
                        return_md=return_md,
                        return_middle_json=return_middle_json,
                        return_model_output=return_model_output,
                        return_content_list=return_content_list,
                        return_images=return_images,
                    )
                    results[stem] = parts
                except Exception as e:
                    logger.exception("解析失败: %s", f.filename)
                    raise HTTPException(status_code=500, detail=f"解析失败: {e}")
        finally:
            parse_active_jobs -= 1

    return JSONResponse({
        "backend": "unlimited-ocr",
        "version": schema.SERVICE_VERSION,
        "results": results,
    })


def _parse_one(raw_bytes: bytes, filename: str,
               start_page_id: int, end_page_id: int,
               formula_enable: bool, table_enable: bool,
               return_md: bool, return_middle_json: bool,
               return_model_output: bool, return_content_list: bool,
               return_images: bool) -> dict:
    """解析单个上传文件，返回该文件的 parts 字典（对齐 MinerU results[<name>] 结构）。"""
    suffix = Path(filename).suffix.lstrip(".").lower()

    # 统一转成 PDF → 再转图片（图片包成单页 PDF，对齐 MinerU read_fn）
    if suffix == "pdf":
        pdf_bytes = raw_bytes
    else:
        pdf_bytes = pdf_utils.image_bytes_to_pdf_bytes(raw_bytes)

    # PDF → 页面图
    page_imgs = pdf_utils.pdf_to_images(
        pdf_bytes, start_page=start_page_id, end_page=end_page_id)
    if not page_imgs:
        return {}
    page_paths = [p[0] for p in page_imgs]

    # 调 sglang（多页 PDF 自动分块推理，避免 context-length 8192 截断）
    content = sglang_client.infer_chunked(page_paths)

    # 解析 content → content_list + model_output + images
    content_list, model_output, images_map = parse_content(
        content, page_paths, page_idx_offset=start_page_id)

    parts: dict = {}
    if return_md:
        parts["md_content"] = content_list_to_markdown(
            content_list, formula_enable=formula_enable, table_enable=table_enable)
    if return_middle_json:
        parts["middle_json"] = _build_middle_json(
            content_list, page_imgs, page_idx_offset=start_page_id)
    if return_model_output:
        parts["model_output"] = model_output
    if return_content_list:
        parts["content_list"] = content_list
    if return_images:
        parts["images"] = images_map
    return parts


def _build_middle_json(content_list: list[dict],
                       page_imgs: list[tuple[str, int, int]],
                       page_idx_offset: int = 0) -> dict:
    """构造简化版 middle_json（对齐 MinerU 顶层结构: pdf_info/_backend/_version_name）。

    本服务不做 MinerU 的 para_blocks 嵌套细化，提供按页聚合的简化结构。
    """
    by_page: dict[int, list] = {}
    for blk in content_list:
        by_page.setdefault(blk.get("page_idx", 0), []).append(blk)

    pdf_info = []
    for local_idx, (_, w, h) in enumerate(page_imgs):
        idx = local_idx + page_idx_offset
        pdf_info.append({
            "page_idx": idx,
            "page_size": [w, h],
            "para_blocks": by_page.get(idx, []),
            "discarded_blocks": [],
        })
    return {
        "pdf_info": pdf_info,
        "_backend": "unlimited-ocr",
        "_version_name": schema.SERVICE_VERSION,
    }


@app.post("/rebuild_text_layer")
async def rebuild_text_layer_route(
    files: Annotated[list[UploadFile], File(description="待重建文本层的 PDF")],
    middle_json: Annotated[str, Form(description="MinerU middle_json（JSON 字符串）")] = "",
):
    """基于 MinerU middle_json 给 PDF 写入不可见文本层（render_mode=3）。

    独立于 /file_parse 的纯 PDF 加工接口，不调用 sglang/MinerU。
    middle_json 由前端先用 MinerU 解析获得（return_middle_json=true）。
    """
    if not files:
        raise HTTPException(status_code=400, detail="未提供 files")
    if len(files) > 1:
        raise HTTPException(status_code=400, detail="重建文本层一次仅支持单个 PDF")
    f = files[0]
    suffix = Path(f.filename or "").suffix.lstrip(".").lower()
    if suffix != "pdf":
        raise HTTPException(
            status_code=400,
            detail=f"重建文本层仅支持 PDF，收到 .{suffix}",
        )
    if not middle_json or not middle_json.strip():
        raise HTTPException(status_code=400, detail="未提供 middle_json")

    pdf_bytes = await f.read()
    # 复用 parse_lock 串行 + 线程池，避免与解析抢 12GB 显存/CPU 资源
    async with parse_lock:
        global parse_active_jobs
        parse_active_jobs += 1
        try:
            rebuilt = await run_in_threadpool(
                text_layer.rebuild_text_layer, pdf_bytes, middle_json)
        except json.JSONDecodeError as e:
            raise HTTPException(status_code=400, detail=f"middle_json 不是合法 JSON: {e}")
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        except Exception as e:
            logger.exception("重建文本层失败: %s", f.filename)
            raise HTTPException(status_code=500, detail=f"重建文本层失败: {e}")
        finally:
            parse_active_jobs -= 1

    return Response(
        content=rebuilt,
        media_type="application/pdf",
        headers={"Content-Disposition": 'inline; filename="rebuilt.pdf"'},
    )
