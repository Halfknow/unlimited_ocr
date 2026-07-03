#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Unlimited-OCR (SGLang) 接口验证脚本

用途：验证 docker-compose 拉起的 sglang 服务能正常以 OpenAI 兼容接口工作，
      完成从"图片/PDF -> markdown"的端到端调用。

支持三种输入：
  1) 单张图片     —— gundam 模式，ngram_window=128
  2) 多张图片     —— base 模式，ngram_window=1024（一次吃多页，发挥 R-SWA 长文档能力）
  3) PDF 文件     —— base 模式，ngram_window=1024（先 pymupdf 转图，再整本一次性推理）

用法：
  pip install requests pymupdf
  python test_client.py --image path/to/page.png
  python test_client.py --images page1.png page2.png
  python test_client.py --pdf path/to/doc.pdf
  python test_client.py --pdf doc.pdf --out result.md

关键点（缺一不可，否则结果退化）：
  - skip_special_tokens=False   保留 <page> 等特殊 token（多页分页依赖它）
  - images_config.image_mode    单图用 gundam，多页/PDF 用 base
  - custom_logit_processor       n-gram 去重，ngram_size=35，不加会重复退化
"""

import argparse
import base64
import json
import os
import sys
import tempfile
import time

import requests

# 服务地址：默认指向 docker-compose 映射的宿主端口
SERVER_URL = os.environ.get("UNLIMITED_OCR_URL", "http://127.0.0.1:10000")
SERVED_MODEL_NAME = os.environ.get("UNLIMITED_OCR_MODEL", "Unlimited-OCR")

# n-gram 去重参数（官方定值，勿改）
NGRAM_SIZE = 35
# 单图 window=128，多页 window=1024
SINGLE_NGRAM_WINDOW = 128
MULTI_NGRAM_WINDOW = 1024

# custom_logit_processor 字符串缓存
_PROCESSOR_STR = None


def get_processor_str(server_url: str) -> str:
    """
    获取 custom_logit_processor 的字符串表示。

    最稳妥的来源是容器内定制 sglang 的 DeepseekOCRNoRepeatNGramLogitProcessor.to_str()。
    优先尝试本机 import；失败则用 sglang 通用的 JSON 序列化约定作为兜底。
    若两者都不可用，发出警告并返回空串（不加去重，仅用于跑通连通性）。
    """
    global _PROCESSOR_STR
    if _PROCESSOR_STR is not None:
        return _PROCESSOR_STR

    # 尝试本机已装定制 sglang
    try:
        from sglang.srt.sampling.custom_logit_processor import (
            DeepseekOCRNoRepeatNGramLogitProcessor,
        )
        _PROCESSOR_STR = DeepseekOCRNoRepeatNGramLogitProcessor.to_str()
        print("[processor] 使用本机 sglang 提供的 processor 字符串")
        return _PROCESSOR_STR
    except Exception:
        pass

    # 兜底：sglang 通用 JSON 约定（module + class_name）
    fallback = json.dumps({
        "module": "sglang.srt.sampling.custom_logit_processor",
        "class_name": "DeepseekOCRNoRepeatNGramLogitProcessor",
    })
    _PROCESSOR_STR = fallback
    print("[processor] 本机未安装定制 sglang，使用兜底 JSON 约定字符串")
    print("[processor]   （若服务报 processor 相关错误，请改用容器内取到的真实串）")
    return _PROCESSOR_STR


def encode_image(image_path: str) -> dict:
    """把本地图片编码成 OpenAI 多模态格式的 image_url 块。"""
    ext = os.path.splitext(image_path)[1].lower()
    mime = "image/jpeg" if ext in (".jpg", ".jpeg") else f"image/{ext.lstrip('.') or 'png'}"
    with open(image_path, "rb") as f:
        data = base64.b64encode(f.read()).decode("utf-8")
    return {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{data}"}}


def pdf_to_images(pdf_path: str, dpi: int = 300) -> list[str]:
    """用 PyMuPDF 把 PDF 每页渲染成 PNG，返回临时文件路径列表。"""
    import fitz  # PyMuPDF

    doc = fitz.open(pdf_path)
    tmp_dir = tempfile.mkdtemp(prefix="pdf_ocr_")
    mat = fitz.Matrix(dpi / 72, dpi / 72)
    paths = []
    for i, page in enumerate(doc):
        out = os.path.join(tmp_dir, f"page_{i + 1:04d}.png")
        page.get_pixmap(matrix=mat).save(out)
        paths.append(out)
    doc.close()
    print(f"[pdf] {pdf_path} -> {len(paths)} 页图片 (dpi={dpi}, tmp={tmp_dir})")
    return paths


def build_payload(prompt: str, image_paths: list[str], multi: bool) -> dict:
    """构造 /v1/chat/completions 请求体。multi=True 用 base 模式 + 大 window。"""
    image_mode = "base" if multi else "gundam"
    ngram_window = MULTI_NGRAM_WINDOW if multi else SINGLE_NGRAM_WINDOW

    content = [{"type": "text", "text": prompt}]
    content.extend(encode_image(p) for p in image_paths)

    return {
        "model": SERVED_MODEL_NAME,
        "messages": [{"role": "user", "content": content}],
        "temperature": 0,
        "skip_special_tokens": False,  # 保留 <page> 等特殊 token
        "images_config": {"image_mode": image_mode},
        "custom_logit_processor": get_processor_str(SERVER_URL),
        "custom_params": {"ngram_size": NGRAM_SIZE, "window_size": ngram_window},
        "stream": True,
    }


def stream_generate(payload: dict, out_path: str | None = None) -> str:
    """流式调用接口，实时打印并可选落盘。返回完整文本。"""
    print(f"[req] POST {SERVER_URL}/v1/chat/completions ...")
    t0 = time.time()
    chunks = []

    resp = requests.post(
        f"{SERVER_URL}/v1/chat/completions",
        headers={"Content-Type": "application/json"},
        data=json.dumps(payload),
        timeout=1200,
        stream=True,
    )
    resp.raise_for_status()

    first_token_time = None
    f = open(out_path, "w", encoding="utf-8") if out_path else None
    try:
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
                if first_token_time is None:
                    first_token_time = time.time()
                    print(f"[resp] 首字延迟 {first_token_time - t0:.2f}s")
                print(delta, end="", flush=True)
                chunks.append(delta)
                if f:
                    f.write(delta)
    finally:
        if f:
            f.close()

    full = "".join(chunks)
    print(f"\n\n[done] 共 {len(full)} 字符，总耗时 {time.time() - t0:.2f}s")
    if out_path:
        print(f"[done] 结果已保存至 {out_path}")
    return full


def check_server() -> bool:
    """启动前探测服务健康。"""
    try:
        r = requests.get(f"{SERVER_URL}/health", timeout=5)
        if r.status_code == 200:
            print(f"[ok] 服务健康: {SERVER_URL}/health")
            return True
        print(f"[warn] /health 返回 {r.status_code}")
    except Exception as e:
        print(f"[err] 无法连接 {SERVER_URL}: {e}")
    print("       请确认 docker compose up -d 已启动且日志中出现 'ready to roll'")
    return False


def main():
    ap = argparse.ArgumentParser(description="Unlimited-OCR (SGLang) 接口验证脚本")
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--image", help="单张图片路径（gundam 模式）")
    g.add_argument("--images", nargs="+", help="多张图片路径（base 模式，一次性多页）")
    g.add_argument("--pdf", help="PDF 文件路径（base 模式，整本一次性推理）")
    ap.add_argument("--out", "-o", help="结果保存路径（默认只打印）")
    ap.add_argument("--server", default=SERVER_URL, help=f"服务地址（默认 {SERVER_URL}）")
    args = ap.parse_args()

    global SERVER_URL
    SERVER_URL = args.server

    if not check_server():
        sys.exit(1)

    if args.image:
        image_paths = [args.image]
        multi = False
        prompt = "document parsing."
    elif args.images:
        image_paths = args.images
        multi = True
        prompt = "Multi page parsing."
    else:  # pdf
        image_paths = pdf_to_images(args.pdf, dpi=300)
        multi = True
        prompt = "Multi page parsing."

    payload = build_payload(prompt, image_paths, multi=multi)
    stream_generate(payload, out_path=args.out)


if __name__ == "__main__":
    main()
