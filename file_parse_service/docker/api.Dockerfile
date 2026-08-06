# file_parse Python 服务（FastAPI，端口 8001）
#
# 只做 PDF/图片解析与文本层重建，不含任何模型推理——sglang 与 MinerU 都在容器外，
# 通过 SGLANG_URL / MINERU_URL 指过去（见 docker-compose.yml）。故无需 GPU、无需
# CUDA 基础镜像，slim 足够：PyMuPDF / numpy / Pillow 都有自包含的 manylinux wheel。
FROM python:3.12-slim

WORKDIR /app

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY app ./app
# 公文黑体，文本层重建用。缺失时 text_layer 自动降级到 PyMuPDF 内置 china-s，
# 功能不受影响；此目录被 .gitignore 忽略，clone 后没有就把这行删掉即可。
COPY vendor ./vendor

EXPOSE 8001

# 必须单 worker：/file_parse 用进程内的 asyncio parse_lock 串行化推理请求，
# 多 worker 会让这把锁失效、并发打爆下游 sglang。
# 表格重建的并行在进程内部用多进程完成（FP_TABLE_WORKERS，见 app/table_grid.py）。
CMD ["python", "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8001", "--workers", "1"]
