# =============================================================================
# Unlimited-OCR on SGLang —— Docker 镜像
#
# 设计说明（改这个文件前务必读懂）：
#   1. 官方仓库 baidu/Unlimited-OCR 不支持任意 sglang 正式版。它内置了一个定制
#      开发版 sglang wheel（dev11416, commit 92e8bb79e），用于支持 DeepSeek-OCR 系的
#      R-SWA 注意力 + page-size=1 恒定 KV 缓存机制。
#   2. 因此本镜像思路：用官方 sglang 预构建镜像打底（提供 torch / CUDA / flashinfer /
#      FA3 后端等已编译好的 C 扩展），再用定制 wheel 覆盖安装其中的 sglang Python 代码。
#      —— wheel 是纯 Python（py3-none-any），平台无关，只覆盖 Python 层即可。
#   3. kernels 必须钉死 0.11.7（以本地仓库 README 为准），版本错配会触发 API 不兼容。
#
# 基础镜像选择：
#   cu129 对应 README 标注的测试环境 CUDA 12.9；-runtime 变体不含 dev 工具链，
#   体积更小（~15GB）。若拉取失败或显卡较旧，可改用 cu124/cu121 变体。
# =============================================================================

FROM lmsysorg/sglang:v0.5.14-cu129-runtime

# ---- 环境变量：免缓存写入、不缓冲输出、模型缓存目录 ----
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HF_HOME=/models \
    HF_HUB_CACHE=/models \
    TRANSFORMERS_CACHE=/models

WORKDIR /app

# ---- 第 1 步：复制定制 sglang wheel 并覆盖安装 ----
# 这是整个镜像的核心：用 Unlimited-OCR 配套的定制 sglang 替换基础镜像里的正式版。
#   --force-reinstall : 强制覆盖已安装的 sglang
#   --no-deps         : 不重算依赖，避免把基础镜像里已验证的 torch / flashinfer 拉乱
# 注意1：构建上下文是 unlimited_ocr 根目录（见 docker-compose.yml 的 build.context），
#        仓库文件在 repo/ 子目录下，故 COPY 路径以 repo/ 开头。
# 注意2：必须保留 wheel 原始文件名（{name}-{version}-{pytag}-{abitag}-{platform}.whl），
#        pip 会校验 wheel 文件名格式，改名会导致 "Invalid wheel filename" 报错。
COPY repo/wheel/sglang-0.0.0.dev11416+g92e8bb79e-py3-none-any.whl /tmp/
RUN pip install --force-reinstall --no-deps /tmp/sglang-0.0.0.dev11416+g92e8bb79e-py3-none-any.whl \
    && rm -f /tmp/sglang-0.0.0.dev11416+g92e8bb79e-py3-none-any.whl

# ---- 第 2 步：按官方 README 顺序补齐运行依赖 ----
# kernels 必须是 0.11.7；pymupdf 用于 PDF→图片转换；requests 用于推理客户端。
# distro 是 openai 库的隐式依赖（基础镜像未预装，缺它 sglang 启动即崩 ModuleNotFoundError）。
# openai 是 sglang 间接依赖，用 --no-deps 装 sglang wheel 时不会被自动带入，需手动补齐。
RUN pip install distro \
    && pip install kernels==0.11.7 \
    && pip install pymupdf==1.27.2.2 requests

# ---- 第 3 步：复制推理脚本（容器内可跑批量推理） ----
COPY repo/infer.py /app/infer.py

# ---- 第 4 步：暴露 sglang 服务端口 ----
EXPOSE 10000

# ---- 健康检查：sglang 启动较慢，给足宽限（start-period 300s） ----
HEALTHCHECK --interval=30s --timeout=10s --start-period=300s --retries=3 \
    CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:10000/health', timeout=5).status==200 else 1)" || exit 1

# ---- 第 5 步：启动命令（与官方 README 完全一致，参数勿随意改） ----
# 参数说明：
#   --attention-backend fa3        FlashAttention-3，DeepSeek-OCR 系必需，勿改
#   --page-size 1                  R-SWA 恒定 KV 缓存的核心，必须为 1，勿改
#   --mem-fraction-static 0.8      预分配 80% 显存给 KV 池；OOM 时可降
#   --context-length 32768         单次输入/输出上限
#   --enable-custom-logit-processor 必须开，否则去重 processor 不生效
#   --disable-overlap-schedule     该模型与 overlap schedule 不兼容
#   --skip-server-warmup           跳过预热，加快启动
#
# 使用 exec form 以便 docker-compose 可用 command 覆盖（如把 --model 指向本地挂载路径）。
# 默认 --model baidu/Unlimited-OCR 会从 HuggingFace 拉取；改本地路径见 compose 的 command。
#
# 12GB 显存优化（RTX 4070 等消费卡）：
#   模型权重 6.27GB + KV池 1.82GB + 框架开销 ≈ 9GB，12GB 卡推理激活只剩 ~1GB，
#   多模态 prefill（图像编码）激活峰值远超 1GB，必触发 CUDA out of memory。
#   解法：--cpu-offload-gb 3  把 3GB 权重卸到 CPU 内存，给 GPU 腾出空间给推理激活。
#   代价：权重在 CPU↔GPU 间搬运，推理变慢（约慢 30-50%），但能稳定跑通。
#   + mem-fraction-static 0.7（KV池适中）+ context-length 8192 + cuda-graph-max-bs 1
# 显存 ≥16GB 的卡：删掉 --cpu-offload-gb，mem-fraction 调 0.85，context 调 32768。
ENTRYPOINT ["python", "-m", "sglang.launch_server", \
    "--model", "baidu/Unlimited-OCR", \
    "--served-model-name", "Unlimited-OCR", \
    "--attention-backend", "fa3", \
    "--page-size", "1", \
    "--mem-fraction-static", "0.7", \
    "--cuda-graph-max-bs", "1", \
    "--chunked-prefill-size", "1024", \
    "--context-length", "8192", \
    "--cpu-offload-gb", "3", \
    "--disable-overlap-schedule", \
    "--skip-server-warmup", \
    "--host", "0.0.0.0", \
    "--port", "10000"]
