# Unlimited-OCR file_parse 服务 + 可视化网页

实现一个与 **MinerU `/file_parse` 入参出参一致** 的解析接口（JSON 形态），底层接 sglang 的 Unlimited-OCR；并提供一个可视化网页，可切换接入「我们的 Unlimited-OCR 服务」或「本地 MinerU 服务」对比解析 PDF。

```
浏览器 (localhost:9009)
   ├─ /api/parse?backend=uocr   ─→ Node 转发 ─→ Python file_parse (8001)
   │                                          └─ sglang Unlimited-OCR (10000)
   └─ /api/parse?backend=mineru ─→ Node 转发 ─→ MinerU-api (8000, 本地)
```

## 目录结构

```
file_parse_service/
├── app/
│   ├── __init__.py
│   ├── main.py          # FastAPI: POST /file_parse + GET /health
│   ├── mineru_schema.py # 入参出参字段（对齐 MinerU api_request.py）
│   ├── sglang_client.py # 调 sglang（含 custom_logit_processor 等非标字段）
│   ├── pdf_utils.py     # PDF→图片、裁切、bbox 换算
│   └── parser.py        # 核心: content字符串 → content_list + markdown
├── web/
│   ├── index.html       # 上传 + 配置 + Tab 结果展示
│   ├── style.css
│   └── app.js
├── server.js            # Node 零依赖: 静态托管 + 双后端代理
├── docker/
│   ├── api.Dockerfile   # Python file_parse 镜像
│   └── web.Dockerfile   # Node 网页/代理镜像
├── docker-compose.yml   # 两服务编排（sglang/MinerU 在容器外）
├── .env.example         # 复制为 .env 覆盖地址与端口
├── requirements.txt
├── start.bat            # Windows 一键启动（本机方式）
├── eval_table_textlayer.py  # 表格文本层定位精度评估
└── README.md
```

## 快速启动

### 方式 A：Docker Compose（推荐，生产用这个）

```bash
cd file_parse_service
cp .env.example .env      # 按需改 SGLANG_URL / MINERU_URL / 端口
docker compose up -d --build
```

打开 **http://localhost:9009**。

容器里只跑两个无状态服务（`api` = file_parse:8001，`web` = 网页与代理:9009），
**sglang 与 MinerU 都在容器外**——默认按"跑在宿主机上"配置，走 `host.docker.internal`
（Linux 由 compose 里的 `extra_hosts: host-gateway` 提供）。它们在别的机器就改 `.env`
里的地址；若与本 compose 同在一个 docker 网络，直接写对方服务名即可。

`snapshots/`、`tests/`、`test_files/` 以卷挂载，容器重建不丢数据，宿主机上仍可直接用
`eval_table_textlayer.py` 分析快照。

常用命令：

```bash
docker compose logs -f api
docker compose up -d --build api
docker compose down
```

> 容器是 Linux，表格文本层重建会用 fork 多进程并行（实测 6.3×，端到端约 0.8s/34 页；
> 同一份文件在 Windows 上跑约 1.8s，因为 Windows 只能 spawn、代码会自动退回串行）。
> 并行度由 `FP_TABLE_WORKERS` 控制，**怀疑并发问题就设 0 关掉**。
> 调大它时记得同步调大 `API_CPUS`，否则子进程互相抢核反而更慢。

### 方式 B：本机直接跑

#### 1. 安装依赖
```bash
cd file_parse_service
pip install -r requirements.txt   # fastapi uvicorn PyMuPDF Pillow python-multipart requests
# Node 无需安装依赖（server.js 仅用内置模块）
```

#### 2. 一键启动（Windows）
双击 `start.bat`，或手动分别启动：
```bash
# 终端1: Python file_parse 服务 (8001)
python -m uvicorn app.main:app --host 0.0.0.0 --port 8001

# 终端2: Node 网页服务 (9009)
node server.js
```

#### 3. 打开网页
浏览器访问 **http://localhost:9009**

#### 前置服务
- **Unlimited-OCR sglang 服务** 需运行在 `http://127.0.0.1:10000`（见 `../sglang_docker`）
- **MinerU 服务**（可选，对比用）运行在 `http://127.0.0.1:8000`：
  ```
  cd ../MinerU && mineru-api -p 8000 -b vlm-engine
  ```

## 接口说明（与 MinerU 一致）

### `POST /file_parse`（multipart 表单）

**入参**（字段名/默认值与 MinerU 完全一致）：

| 字段 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `files` | file[] | 必填 | PDF/图片 |
| `start_page_id` / `end_page_id` | int | 0/99999 | PDF 页范围 |
| `return_md` | bool | true | 返回 markdown |
| `return_content_list` | bool | false | 返回 content_list |
| `return_middle_json` | bool | false | 返回 middle_json（简化版） |
| `return_model_output` | bool | false | 返回模型原始输出 |
| `return_images` | bool | false | 返回裁切图片（base64） |
| `backend`/`effort`/`parse_method`/... | - | - | 照收，内部恒走 Unlimited-OCR |
| `response_format_zip` | bool | false | **本期不支持**，传 true 返回 400 |

**出参**（JSON 信封与 MinerU 一致）：
```json
{
  "backend": "unlimited-ocr",
  "version": "1.0.0-unlimited-ocr",
  "results": {
    "<文件名>": {
      "md_content": "# 标题\n\n正文...",
      "content_list": [
        {"type":"text","text":"标题","text_level":1,"bbox":[...],"page_idx":0},
        {"type":"equation","text":"E=mc^2","text_format":"latex","bbox":[...],"page_idx":0}
      ],
      "images": {"abc.png":"data:image/png;base64,..."}
    }
  }
}
```

### curl 示例
```bash
curl -X POST http://127.0.0.1:8001/file_parse \
  -F "files=@test.pdf" \
  -F "return_md=true" \
  -F "return_content_list=true"
```

## 核心解析逻辑

sglang 返回的 Unlimited-OCR 原始输出（`skip_special_tokens=false` 保留特殊 token）形如：
```
<|ref|>title<|/ref|><|det|>[[10,19,528,85]]<|/det|>
## 标题
<|ref|>text<|/ref|><|det|>[[7,120,974,249]]<|/det|>
正文...
```
多页时用 `<page>` 分隔。

`parser.py` 做的事：
1. `<page>` 切分 → `page_idx`
2. `<|ref|>type<|/ref|><|det|>[bbox]<|/det|>` 配对切块
3. bbox 999→1000 归一化（对齐 MinerU）
4. markdown 结构判定 → type/text_level（`#`=level、`$$`=equation、`<table>`=table、`-`=list）
5. 按 bbox 从页面图裁切 image/table 区域 → images 字段

## 与 MinerU 的对齐情况

| 维度 | 对齐情况 |
|------|---------|
| 入参字段名/默认值 | ✅ 完全一致 |
| 出参 JSON 信封结构 | ✅ 完全一致 |
| md_content | ✅ 语义一致，`\n\n` 连接 |
| content_list 字段 | ✅ type/bbox/page_idx/text_level 齐全 |
| bbox 数值精度 | ⚠️ 真实坐标，但精度不如 MinerU（不同模型） |
| response_format_zip | ❌ 本期返回 400 |
| middle_json para_blocks 嵌套 | ⚠️ 简化版（按页聚合，非完整嵌套） |
| 跨页表格合并 | ❌ 不支持（按独立表格输出） |

## 配置（环境变量）

| 变量 | 默认 | 说明 |
|------|------|------|
| `SGLANG_URL` | http://127.0.0.1:10000 | sglang 服务地址 |
| `SGLANG_MODEL` | Unlimited-OCR | sglang served-model-name |
| `PORT` (Node) | 9009 | 网页端口 |
| `UOCR_URL` (Node) | http://127.0.0.1:8001 | 我们的 file_parse 地址 |
| `MINERU_URL` (Node) | http://127.0.0.1:8000 | MinerU 地址 |
| `FP_LOG_LEVEL` | INFO | Python 日志级别 |
| `FP_TABLE_WORKERS` | 4 | 表格文本层重建的多进程并行度；**0 = 关闭并行**。仅在支持 fork 的平台（Linux 容器）生效，Windows 自动串行 |
| `FP_MAX_PAGES_PER_CHUNK` | 4 | 分块推理的每块页数（受 sglang context-length 约束）|
| `API_CPUS` / `API_MEM` | 4.0 / 2g | 仅 compose：api 容器的 CPU/内存配额，应 ≥ `FP_TABLE_WORKERS` |
