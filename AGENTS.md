# AGENTS.md

> 本文档面向后续接手的 AI agent 或开发者，是本项目的「导航地图」。
> 阅读本文可快速理解项目意图、架构、关键约定与已知坑。

## 项目意图

**一句话**：基于百度 [Unlimited-OCR](https://github.com/baidu/Unlimited-OCR)（经 SGLang 推理）实现与 [MinerU](https://github.com/opendatalab/MinerU) `/file_parse` 入参出参兼容的文档解析服务，并提供可视化网页**对比两个后端的解析效果差异**。

**核心价值**：不是"复刻 MinerU"，而是"**用 Unlimited-OCR 做推理引擎，输出 MinerU 兼容格式，并在一个台子上直观对比两者的解析效果**"。

## 目录结构

```
unlimited_ocr/
├── repo/                    # Unlimited-OCR 官方仓库克隆（含定制 sglang wheel + infer.py）
├── sglang_docker/           # SGLang 推理服务 Docker 部署
│   ├── Dockerfile           # 基础镜像 + 定制 wheel + 12GB 显存优化参数
│   ├── docker-compose.yml   # GPU 直通 + 本地模型挂载
│   └── test_client.py       # sglang 接口验证脚本
└── file_parse_service/      # MinerU 兼容解析服务 + 对比网页（主交付物）
    ├── app/                 # Python FastAPI 后端
    │   ├── main.py          # POST /file_parse + GET /health
    │   ├── parser.py        # 核心：sglang content → content_list + markdown
    │   ├── sglang_client.py # 调 sglang（OpenAI 兼容接口）
    │   ├── pdf_utils.py     # PDF→图片、bbox 裁切、坐标换算
    │   └── mineru_schema.py # 入参出参字段定义（对齐 MinerU）
    ├── web/                 # 前端（原生 JS，零框架）
    │   ├── index.html       # 双后端分屏对比台布局
    │   ├── style.css
    │   ├── app.js           # 双后端顺序解析/可点击定位/对比弹窗/批量解析
    │   └── vendor/          # 离线第三方库（pdf.js / jsdiff）
    ├── server.js            # Node 零依赖：静态托管 + 双后端代理 + 快照/批量接口
    ├── snapshots/           # 历史快照 JSON 存储（运行时生成）
    ├── tests/               # 历史快照引用的原文归档目录（运行时生成，同名视为同一历史文件）
    ├── test_files/          # 批量解析的测试 PDF 目录
    └── start.bat            # Windows 一键启动
```

## 三个服务的运行架构

```
浏览器 (http://localhost:9009)
   ├─ Node server.js (9009)：托管网页 + 代理双后端 + 快照/批量接口
   │     ├─ /api/parse?backend=uocr   → 转发 file_parse 服务 (8001)
   │     └─ /api/parse?backend=mineru → 转发 MinerU (8000，含异步协议适配)
   │
   ├─ file_parse 服务 (8001)：MinerU 兼容接口，底层调 sglang
   │     └─ Unlimited-OCR sglang 容器 (10000)：GPU 推理
   │
   └─ MinerU 服务 (8000)：用户本地起的真实 MinerU（对比基准）
```

## 关键约定（改代码前必读）

### 1. MinerU 兼容性是硬约束
- `file_parse_service/app/main.py` 的 `/file_parse` 入参字段（files/return_md/return_content_list/...）与 MinerU **一字不差**，保证客户端零改造切换。
- 出参信封：`{backend, version, results: {<文件名>: {md_content, content_list, ...}}}`。
- **不要随意改字段名**，会破坏兼容性。

### 2. Unlimited-OCR 真实输出格式（实测，非文档描述）
sglang 返回的 content 字符串格式（`skip_special_tokens=False` 保留特殊 token）：
```
<PAGE><|det|>title [118, 77, 304, 100]<|/det|>标题文本
<|det|>text [117, 142, 295, 159]<|/det|>正文内容
```
- **页分隔符是 `<PAGE>`（大写）**，每页前都有一个（含首页）
- 块格式：`<|det|>{type} [{x1,y1,x2,y2}]<|/det|>{content}`
- **类型只有 `title` 和 `text`**（模型不做 equation/table/list 细分）
- 坐标接近 0-1000 归一化范围

**这与 DeepSeek-OCR 文档描述的 `<|ref|>/<|det|>` 格式不同！** parser.py 按实测格式实现。若模型升级改变输出格式，需同步改 parser.py 的正则。

**空页保序很重要**：`parser.py` 的 `_split_by_pages()` 不允许过滤 `<PAGE>` 之间的空串。空白页没有内容块，但必须保留页位，否则后续页面的 `page_idx` 会前移，前端点击 Markdown 块时会定位到错误 PDF 页。解析子页范围时，`parse_content(..., page_idx_offset=start_page_id)` 要保持原 PDF 页码。

**多页 PDF 必须分块推理**：sglang 在 `--context-length 8192`（12GB 显存硬约束，见 `sglang_docker/Dockerfile`）下，multi-page base 模式把输入图片 token + 输出 token 共享 8192 额度，一次喂多页 PDF 会在产出前几页后**硬截断**，后续页内容缺失、page_idx 错位、前端定位串页。`app/sglang_client.py` 的 `infer_chunked()` 把多页 PDF 按每 `MAX_PAGES_PER_CHUNK`（默认 4，环境变量 `FP_MAX_PAGES_PER_CHUNK` 可调）切块分别推理，各块 content 规范化为「每页前一个 `<PAGE>`」后拼接，保证合并后 `<PAGE>` 总数 == 输入页数、page_idx 与原 PDF 页码一一对应。`main.py` 的 `_parse_one` 必须调 `infer_chunked`（不能直接调 `infer`）。单页或图片（页数 ≤ 阈值）仍走 `infer`（gundam 模式）。**不要为了省请求数调大块阈值**，4 页是实测 8192 context 下能完整输出的安全值；调大可能重新触发截断。若 sglang 升级到更大 context（如 16GB 卡去掉 cpu-offload + context 32768），可调大 `FP_MAX_PAGES_PER_CHUNK` 减少请求数。

### 3. 双解析流程：先 Unlimited-OCR，再 MinerU Pipeline
- 前端默认后端模式是「双后端顺序：UOCR → MinerU」，不是并行 `Promise.all`。
- `file_parse_service/web/app.js` 中 `startParse()` 按目标后端顺序循环执行：UOCR 成功后才触发 MinerU；若 UOCR 失败，MinerU 会被跳过。
- 批量解析同样遵循「文件间串行、单文件内 UOCR → MinerU」以避免 12GB 显存环境中同时抢资源。
- 批量弹窗另有“并发测试”入口，用于压测而非默认解析流程：从 `test_files/` 读取文件，可选择 UOCR、MinerU Pipeline 或双后端，按用户设置的并发数/轮次同时请求 `/api/parse`，并展示成功/失败、总耗时、单页平均耗时等指标。该功能不改变默认顺序批量策略。
- MinerU 对比基准必须走 `backend=pipeline`，前端请求会附带 `backend=pipeline` + `parse_method=auto`。
- `file_parse_service/server.js` 的 MinerU 代理层也会兜底为 multipart 请求补 `backend=pipeline`，避免 MinerU 3.4 默认走 hybrid。

### 4. PDF 预览与 Markdown 定位
- 原文预览支持 PDF 与单张图片：PDF 使用 pdf.js 连续单页纵向渲染；图片文件使用右侧图片原文舞台渲染。
- Markdown 预览优先基于 `content_list` 渲染可点击块；`text/table/image/chart/list/equation` 只要带 `page_idx` + 有效 bbox，点击后都应滚动到 PDF 对应页或图片原文舞台并高亮区域。
- Markdown 工具栏的搜索框必须基于 `content_list` 建索引，而不是扫渲染后的 DOM。搜索范围应覆盖文本、表格文本、列表项、图片/图表 caption 与图片路径；回车后定位当前命中块，同步高亮 Markdown 块和 PDF/图片画布 bbox，同页其他命中可用弱高亮辅助核验。
- 搜索命中块后还应尝试文字级高亮，但必须基于视觉画布完成：不要再依赖 PDF 内嵌文本层、`renderTextLayer` 或 DOM Range。前端应读取已渲染 PDF canvas/图片像素，在块 bbox 内检测真实墨迹行，再用 `content_list` 文本把搜索词映射到视觉行和横向位置。该能力是块级定位的增强，不能删除块级高亮，块级框应作为上下文保留。
- 图片块点击本身也要触发定位；只保留 Markdown 链接的默认点击行为。
- bbox 支持 MinerU/后端常见字段：`bbox`、`image_bbox`、`img_bbox`、`table_bbox`、`block_bbox`、`layout_bbox`、`rect`、`position`。**UOCR 和 MinerU 输出的 bbox 实测均为 0-1000 归一化**（非 PDF pt 坐标），历史快照或未来后端理论上可能出现 0-1 归一化或 PDF 页面坐标/预览像素。
- PDF 连续预览应保持紧凑：页码标签叠放在页面 canvas 组件上，不再占用独立行；页间距和 viewer padding 不要过大，方便对照 Markdown 搜索命中。
- 前端提供 `定位坐标` 模式：默认自动识别。**UOCR 与 MinerU 的 bbox 实测均为 0-1000 归一化**（MinerU 全部坐标值 ≤ 1000，page_number 等页脚块 y≈924-936 对应底部 92% 位置，证实非 PDF pt 坐标）。auto 模式下 `resolveBboxCoordMode` 按 bbox 绝对值判断：≤1 → 0-1 归一化；≤1000 → 0-1000 归一化（÷1000）；明显 > 1000 才考虑 PDF 页面坐标/预览像素。**不要**用「bbox 数值是否落在 PDF page width/height 内」来判断 page 坐标——0-1000 归一化的数值经常小于页面 pt 尺寸（如 sample.pdf bbox 全 < 595），那会把 0-1000 误判成 page 坐标导致定位漂移（历史教训，已修复）。
- PDF 定位滚动不能只滚到页顶，应根据 bbox 中心把高亮区域带到 viewer 可视区域中部；坐标层必须与 canvas 同尺寸，避免 border/inset 参与坐标换算。
- 图片原文预览在“按预览像素”定位模式下应优先按图片 naturalWidth/naturalHeight 归一化，避免显示缩放后 bbox 偏移。
- 解析请求和批量解析都应显式传 `return_images=true`，否则图片/表格裁图无法在页面中完整核验。
- 切换新文件必须清空旧结果和定位状态，避免测试时把旧文件结果误判为当前文件结果。
- 页面顶部概览是测试辅助信息，应动态反映当前文件、链路、当前结果块数/字数、可定位块数、图片数、表格数。
- 历史快照常驻左侧，不再默认隐藏；列表多时只滚动历史列表。历史模型是“运行快照”：一次单文件解析保存为 single run，一次批量解析保存为 batch run；每个 run 下可查看不同文件、不同后端的结果。
- 每次成功运行都应把原文 PDF/图片归档到 `file_parse_service/tests/`，快照只保存 `tests/<文件名>` 路径和 `/api/tests/<文件名>` 预览 URL；同名文件不覆盖，视为同一历史原文。`test_files/` 只作为批量解析输入目录。
- 运行快照内每个文件、每个后端结果都应记录 `time`（总解析秒数）、`page_count`（本次解析页数）和 `avg_page_time`（平均每页秒数）。PDF 页数优先按用户选择的页码范围和实际 PDF 总页数计算；图片按 1 页；无法读取 PDF 页数时可从 `content_list.page_idx` 范围兜底推断。
- UOCR 健康状态不能把解析中的超时误判为离线：`app/main.py` 的长耗时解析必须放在线程池中执行，并由 `parse_lock` 串行保护；`/health` 在解析中应快速返回 `status=busy`。Node `/api/health` 对健康探测 timeout 会复用最近健康缓存，前端应显示“忙碌/复核中”，只有明确连接失败或连续多次失败才显示离线。

### 5. MinerU 异步协议适配（Node 代理层）
MinerU 3.4.0 用异步任务：`POST /file_parse` 返回 `{task_id, result_url}`，需再 `GET result_url` 取真实结果。`server.js` 的 `handleMineruResponse` + `pollMineruResult` 做了透明适配，并统一 content_list（MinerU 返回字符串→parse 成数组）。前端无感知。

### 6. SGLang 部署的关键参数（12GB 显存）
经反复调试确定的稳定参数（见 sglang_docker/Dockerfile）：
```
--mem-fraction-static 0.7    # KV池
--cpu-offload-gb 3           # 卸3GB权重到CPU（12GB卡必需，否则推理OOM）
--context-length 8192        # 降到8192（默认32768在12GB卡会让SWA最小KV占用过大）
--cuda-graph-max-bs 1        # 只捕获bs=1
--chunked-prefill-size 1024
```
**不要加 `--enable-custom-logit-processor`**！它会要求每个请求带 dill 序列化的 processor 串，容器外无法生成，导致 sglang 崩溃。

### 7. 模型来源
不能用 HuggingFace（网络问题），用 **ModelScope**：路径 `PaddlePaddle/Unlimited-OCR`，已下载到 `D:\open_source_project\2.3_doc_process\models\Unlimited-OCR`，docker-compose 挂载该路径。

## 已知坑（踩过的雷）

| 现象 | 根因 | 解法 |
|------|------|------|
| `Invalid wheel filename` | COPY 时改了 wheel 文件名 | 保留原始 wheel 文件名 |
| `No module named 'distro'` | `--no-deps` 装定制 wheel 漏了 openai 隐式依赖 | Dockerfile 补装 distro |
| 容器内 `No accelerator` | `CUDA_VISIBLE_DEVICES=""` 禁用了所有GPU | 改 `=0` + 显式 NVIDIA runtime |
| `Not enough memory` 启动崩 | `mem-fraction` 太低 KV池分配不出来 | 调到 0.7 + context 降 8192 |
| `KeyError: 'callable'` 推理崩 | `--enable-custom-logit-processor` 要求 dill 串 | 去掉该开关 |
| `CUDA out of memory` 推理崩 | 12GB卡权重+激活撑爆 | `--cpu-offload-gb 3` |
| MinerU 解析超时/拿不到结果 | MinerU 异步协议，结果在 result_url | Node 代理层自动轮询跟踪 |
| `HF 无法下载模型` | HuggingFace 网络不通 | 改用 ModelScope |
| 多页 PDF 只解析出前几页、后续页内容缺失/定位错页 | `--context-length 8192`（12GB 显存硬约束）下 multi-page base 模式输入图 token + 输出 token 共享额度，喂多页时输出中途被硬截断 | Python 层分块推理 `infer_chunked`（默认 4 页/块，`FP_MAX_PAGES_PER_CHUNK` 可调），分块合并后 page_idx 与原 PDF 页码对齐 |

## 常用命令

```bash
# 启动三服务（Windows）
cd file_parse_service && start.bat
# 或分别启动：
python -m uvicorn app.main:app --port 8001        # file_parse 服务
node server.js                                      # 网页服务
docker compose -f ../sglang_docker/docker-compose.yml up -d   # sglang

# ModelScope 下载模型
python -c "from modelscope import snapshot_download; snapshot_download('PaddlePaddle/Unlimited-OCR', local_dir='/path/to/Unlimited-OCR')"

# 验证接口
curl http://127.0.0.1:8001/health
curl -X POST http://127.0.0.1:8001/file_parse -F "files=@test.pdf" -F "return_md=true" -F "return_content_list=true"
```

## 当前边界（未实现）

- `response_format_zip=true` → 返回 400（只支持 JSON）
- `middle_json` 是简化版（按页聚合，非 MinerU 完整 para_blocks 嵌套）
- 跨页表格合并不支持
- content_list 的细分类型（equation/table/list）靠文本特征启发式推断（模型只给 title/text）
- 异步 /tasks 轮询接口未实现（file_parse 是同步的）

## 相关参考

- [baidu/Unlimited-OCR](https://github.com/baidu/Unlimited-OCR)（推理引擎）
- [opendatalab/MinerU](https://github.com/opendatalab/MinerU)（兼容基准）
- [sglang issue #18358](https://github.com/sgl-project/sglang/issues/18358)（输出格式实证来源）
- [PaddlePaddle/Unlimited-OCR on ModelScope](https://modelscope.cn/models/PaddlePaddle/Unlimited-OCR)（模型下载）
