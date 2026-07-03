# -*- coding: utf-8 -*-
"""
入参 / 出参字段定义，严格对齐 MinerU 公开 API。

参考: MinerU/mineru/cli/api_request.py 的 ParseRequestOptions
      MinerU/mineru/cli/fast_api.py 的 build_result_dict / build_result_response

字段名、默认值、类型与 MinerU 完全一致，保证客户端无需改造即可切换。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Optional

# 本服务的版本（独立于 MinerU，便于调用方区分来源）
SERVICE_VERSION = "1.0.0-unlimited-ocr"

# 对齐 MinerU 的 backend 取值校验（mineru/cli/backend_options.py）
ALLOWED_BACKENDS = {
    "pipeline", "vlm-engine", "vlm-http-client",
    "hybrid-engine", "hybrid-http-client",
}
ALLOWED_PARSE_METHODS = {"auto", "txt", "ocr"}

# 对齐 MinerU 支持的上传后缀（mineru/cli/common.py）
PDF_SUFFIXES = {"pdf"}
IMAGE_SUFFIXES = {"png", "jpeg", "jpg", "webp", "gif", "bmp", "tiff", "jp2"}
OFFICE_SUFFIXES = {"docx", "pptx", "xlsx"}
SUPPORTED_UPLOAD_SUFFIXES = PDF_SUFFIXES | IMAGE_SUFFIXES  # 本期只支持 pdf/图片


@dataclass
class ParseRequestOptions:
    """与 MinerU ParseRequestOptions 字段一一对应。

    backend / parse_method / lang_list 等在本服务中大多被忽略（恒走 Unlimited-OCR），
    但照收照验，保证表单字段名与 MinerU 完全一致，客户端可无缝切换。
    """
    files: list  # list[UploadFile]
    lang_list: list[str]
    backend: str
    effort: str
    parse_method: str
    formula_enable: bool
    table_enable: bool
    image_analysis: bool
    server_url: Optional[str]
    return_md: bool
    return_middle_json: bool
    return_model_output: bool
    return_content_list: bool
    return_images: bool
    response_format_zip: bool
    return_original_file: bool
    client_side_output_generation: bool
    start_page_id: int
    end_page_id: int


def default_options() -> dict[str, Any]:
    """返回 MinerU 默认值（与 api_request.py 的 Form 默认值一致），供 FastAPI 表单解析。"""
    return dict(
        lang_list=["ch"],
        backend="vlm-engine",
        effort="medium",
        parse_method="auto",
        formula_enable=True,
        table_enable=True,
        image_analysis=True,
        server_url=None,
        return_md=True,
        return_middle_json=False,
        return_model_output=False,
        return_content_list=False,
        return_images=False,
        response_format_zip=False,
        return_original_file=False,
        client_side_output_generation=False,
        start_page_id=0,
        end_page_id=99999,
    )


def build_result_envelope(file_name: str, parts: dict[str, Any]) -> dict[str, Any]:
    """构造与 MinerU 一致的顶层返回信封。

    MinerU 结构 (fast_api.py build_result_response):
        {"backend": ..., "version": ..., "results": {<file_name>: {...}}}
    """
    return {
        "backend": "unlimited-ocr",
        "version": SERVICE_VERSION,
        "results": {
            file_name: parts,
        },
    }
