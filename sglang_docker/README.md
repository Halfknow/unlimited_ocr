# Unlimited-OCR + SGLang Docker 部署

在 Windows 上用 Docker（WSL2 后端）拉起一个 GPU 直通的 sglang 服务，
对外暴露 OpenAI 兼容接口，可直接以 HTTP 接口形式调用 Unlimited-OCR。

```
Windows 宿主
  └─ Docker Desktop (WSL2 后端)
       └─ 容器 unlimited-ocr-sglang  ←  本目录构建
            └─ sglang serve :10000    (GPU 直通, OpenAI 兼容 API)
                 ↑
   test_client.py / 你的应用  通过 http://127.0.0.1:10000 调用
```

---

## 目录文件

| 文件 | 作用 |
|------|------|
| `Dockerfile` | 基于 `lmsysorg/sglang:v0.5.14-cu129-runtime` + 仓库定制 wheel 构建 |
| `docker-compose.yml` | 一键拉起服务（GPU 直通 / shm / 端口 / 模型卷） |
| `test_client.py` | 接口验证脚本（单图 / 多图 / PDF 三种输入） |
| `.dockerignore` | 构建上下文过滤 |
| `README.md` | 本文件 |

> **注意**：`Dockerfile` 通过 `COPY wheel/...` 和 `COPY infer.py ...` 引用仓库文件，
> 这两个文件位于 `../repo/`，已通过 compose 的 `build.context: ../repo` 正确接入，
> 无需手动复制。

---

## 一、前置条件（Windows 侧，一次性）

1. **NVIDIA GPU + 驱动**
   - 显存建议 ≥16GB（长文档建议 24GB+）。
   - 装最新 Windows NVIDIA 驱动（自带 WSL CUDA 支持，**无需在 WSL 单独装驱动**）。

2. **WSL2 + Ubuntu**
   ```powershell
   wsl --install -d Ubuntu-24.04
   wsl --set-default-version 2
   ```

3. **Docker Desktop（WSL2 后端）**
   - 安装时勾选 "Use WSL 2 based engine"。
   - Settings → Resources → WSL Integration → 开启你的 Ubuntu。

4. **验证 GPU 直通**（在 WSL 终端）
   ```bash
   docker run --rm --gpus all lmsysorg/sglang:v0.5.14-cu129-runtime nvidia-smi
   ```
   能看到 GPU 表格即成功。

---

## 二、构建并启动

在 **WSL 终端**（或 Docker Desktop 所在环境），进入本目录：

```bash
cd /mnt/d/open_source_project/2.3_doc_process/unlimited_ocr/sglang_docker

# 构建镜像 + 后台启动
docker compose up -d --build
```

首次构建会拉取 sglang 基础镜像（~15GB）+ 下载 Unlimited-OCR 模型（~6GB），耗时较长。
后续启动秒级（模型已缓存到 `unlimited-ocr-models` 卷）。

**看启动日志**（等到出现 `ready to roll` 即就绪，约 1-3 分钟）：
```bash
docker compose logs -f sglang
```

**健康检查**：
```bash
curl http://127.0.0.1:10000/health
# 返回 200 即 OK
```

---

## 三、接口验证（任务完成标志）

### 方式 A：用本目录的验证脚本

```bash
# 安装客户端依赖（仅 requests + pymupdf，无需 sglang/torch）
pip install requests pymupdf

cd /mnt/d/open_source_project/2.3_doc_process/unlimited_ocr/sglang_docker

# 单张图片（gundam 模式）
python test_client.py --image /path/to/page.png --out result.md

# 多张图片一次性推理（base 模式，发挥长文档能力）
python test_client.py --images page1.png page2.png page3.png --out result.md

# PDF 整本一次性推理（先转图，再单请求多页）
python test_client.py --pdf /path/to/doc.pdf --out result.md
```

看到 markdown 流式输出且无报错，即 **任务完成**。

### 方式 B：用官方 infer.py（容器内批量）

```bash
# 图片目录批量
docker compose exec sglang python /app/infer.py \
    --image_dir /app/examples/images --output_dir /app/outputs --concurrency 8 --image_mode gundam

# PDF 批量（逐页并发）
docker compose exec sglang python /app/infer.py \
    --pdf /app/examples/document.pdf --output_dir /app/outputs --concurrency 8
```

---

## 四、使用本地预下载模型（推荐，秒启动）

避免每次重建容器重复下模型：

```bash
# 1) 宿主预下载（WSL 内）
pip install -U "huggingface_hub[cli]"
export HF_ENDPOINT=https://hf-mirror.com
huggingface-cli download baidu/Unlimited-OCR --local-dir /mnt/d/models/Unlimited-OCR

# 2) 编辑 docker-compose.yml：按文件内注释切换到 "local 模式"
#    - volumes 加：- /mnt/d/models/Unlimited-OCR:/models_local/Unlimited-OCR:ro
#    - command 改：--model /models_local/Unlimited-OCR

# 3) 重启
docker compose up -d
```

---

## 五、常用运维

```bash
docker compose up -d --build     # 构建并启动
docker compose logs -f sglang    # 跟踪日志
docker compose restart sglang    # 重启
docker compose stop              # 停止
docker compose down              # 停止并删容器（模型卷保留）
docker compose exec sglang bash  # 进容器调试
```

---

## 六、调用要点（写自己客户端时务必遵守）

发 `/v1/chat/completions` 时，**三个非标字段缺一不可**，否则结果退化：

| 字段 | 值 | 作用 |
|------|-----|------|
| `skip_special_tokens` | `false` | 保留 `<page>` 等特殊 token（多页分页靠它） |
| `images_config.image_mode` | `gundam`(单图) / `base`(多页) | 图片预处理模式 |
| `custom_logit_processor` + `custom_params` | `ngram_size=35` | n-gram 去重，不加会重复 |

prompt 也别乱改：单图用 `"document parsing."`，多页/PDF 用 `"Multi page parsing."`。

完整请求体示例见 `test_client.py` 的 `build_payload()`。

---

## 七、常见问题

| 现象 | 解决 |
|------|------|
| `could not select device driver "nvidia"` | WSL 内装 NVIDIA Container Toolkit；或确认 Docker Desktop 用 WSL2 后端 |
| 容器内 `nvidia-smi` 找不到 GPU | compose 的 `deploy.resources` 没生效；确认 Docker Desktop 版本支持 GPU |
| OOM / Killed | 把 compose 的 `shm_size` 调到 16g；或在 Dockerfile 改 `--mem-fraction-static 0.7` |
| 输出大量重复 | 没传 `custom_logit_processor` + `custom_params` |
| 多页输出无 `<page>` 分隔 | `skip_special_tokens` 没设 `false` |
| 首次启动卡很久 | 在下模型；配 `HF_ENDPOINT` 镜像或改本地模型模式 |
| 基础镜像拉不动 | 用国内镜像加速，或换 `cu124` 变体 |

---

## 八、与后续 MinerU 接口对接的衔接

本服务部署完成后，对宿主暴露的就是 `http://127.0.0.1:10000`。
后续的 file_parse 胶水层（FastAPI）只需把请求打到这个地址即可，部署与业务解耦。

```
你的 file_parse 服务 (FastAPI, 待实现)
   └─ 调 http://127.0.0.1:10000/v1/chat/completions
      └─ 本服务 (sglang + Unlimited-OCR, 本目录已部署)
```
