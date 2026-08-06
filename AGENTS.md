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
    │   ├── main.py          # POST /file_parse + POST /rebuild_text_layer + GET /health
    │   ├── parser.py        # 核心：sglang content → content_list + markdown
    │   ├── sglang_client.py # 调 sglang（OpenAI 兼容接口）
    │   ├── pdf_utils.py     # PDF→图片、bbox 裁切、坐标换算
    │   ├── text_layer.py    # 基于 MinerU middle_json 给 PDF 写入不可见文本层（render_mode=3）
    │   └── mineru_schema.py # 入参出参字段定义（对齐 MinerU）
    ├── web/                 # 前端（原生 JS，零框架）
    │   ├── index.html       # 双后端分屏对比台布局
    │   ├── style.css
    │   ├── app.js           # 双后端顺序解析/可点击定位/对比弹窗/批量解析/重建文本层
    │   └── vendor/          # 离线第三方库（pdf.js / jsdiff）
    ├── server.js            # Node 零依赖：静态托管 + 双后端代理 + 快照/批量/重建文本层接口
    ├── snapshots/           # 历史快照 JSON 存储（运行时生成）
    ├── tests/               # 历史快照引用的原文归档目录（运行时生成，同名视为同一历史文件）
    ├── test_files/          # 批量解析的测试 PDF 目录
    └── start.bat            # Windows 一键启动
```

## 三个服务的运行架构

```
浏览器 (http://localhost:9009)
   ├─ Node server.js (9009)：托管网页 + 代理双后端 + 快照/批量/重建文本层接口
   │     ├─ /api/parse?backend=uocr   → 转发 file_parse 服务 (8001)
   │     ├─ /api/parse?backend=mineru → 转发 MinerU (8000，含异步协议适配)
   │     └─ /api/rebuild_text_layer    → 转发 file_parse 服务 (8001) 纯 PDF 加工
   │
   ├─ file_parse 服务 (8001)：MinerU 兼容接口，底层调 sglang
   │     ├─ Unlimited-OCR sglang 容器 (10000)：GPU 推理
   │     └─ /rebuild_text_layer：PyMuPDF 按 middle_json 写不可见文本层（不调 sglang）
   │
   └─ MinerU 服务 (8000)：用户本地起的真实 MinerU（对比基准）
```

### 3.1 容器化部署（生产形态）

`file_parse_service/docker-compose.yml` 编排前两个服务（`api` = file_parse:8001、
`web` = Node:9009），**sglang 与 MinerU 都留在容器外**——前者要 GPU、后者通常是宿主机上
已有的实例，容器只通过 URL 指过去：

```bash
cd file_parse_service && cp .env.example .env && docker compose up -d --build
```

- 容器访问宿主机走 `host.docker.internal`；Linux 靠 compose 里的
  `extra_hosts: "host.docker.internal:host-gateway"` 提供，Docker Desktop 自带。
  依赖若在别的机器就改 `.env`，若与本 compose 同网络则直接写服务名。
- `web` 容器用 `http://api:8001` 走内部网络直连，不绕宿主机端口。
- `snapshots/`、`tests/`、`test_files/` 挂卷，容器重建不丢数据。
- **api 必须单 uvicorn worker**：`/file_parse` 靠进程内的 asyncio `parse_lock` 串行化
  推理，多 worker 会让锁失效、并发打爆下游 sglang。表格重建的并行是在进程内部用
  多进程做的，与 worker 数无关。
- 容器是 Linux，表格重建的 fork 并行会生效，端到端约 0.8s/34 页；同一份文件在
  Windows 本机跑约 1.8s（只能 spawn，代码自动退回串行）。**本地慢是预期的，不是 bug。**
- 本机直跑（`start.bat` / PM2）与容器方式端口相同，两者不能同时开，否则 8001/9009 冲突。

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
- **搜索高亮三层框机制**（PDF 画布，CSS class 见 `web/style.css`）：
  - 🔵 蓝框 `pdf-current-rect`：当前命中块（粗框，脉冲动画），由 `placePdfHighlight` 画。
  - 🟠 橘黄框 `pdf-search-rect`：**全局命中标记**——所有命中块（含跨页）在各自 PDF 页画淡橘黄框，当前命中块除外（它走蓝框）。由 `renderAllSearchRects`/`refreshAllSearchRects` 统一管理，页面渲染（`renderPdfPageCanvas`）、搜索触发（`applySearchQuery`）、切换命中（`placePdfHighlight` 末尾刷新）都会补画。**橘黄框必须跨页稳定**：无论当前命中在哪页，翻到任一命中页都应看到该页命中块的橘黄框，不能忽隐忽现。早期实现只画"同页其它命中"导致翻页时橘黄框消失，已改为全局。
  - 🟢 绿框 `pdf-text-selection-rect`：文字级精确高亮，由 `engineTextLayer`（依赖重建文本层）/ccl/ink（视觉引擎）算出字符位置后 `renderPreciseTextRects` 画。
- **清框分两级**：`clearPdfHighlights` 全清（含橘黄框，用于切换文件/清空搜索）；`clearCurrentPdfHighlight` 只清蓝框+绿框+located 状态，**保留各页橘黄框**（切换命中时用，避免橘黄框闪烁）。`placePdfHighlight` 必须用后者，否则会把刚画好的全局橘黄框清掉。
- **异步绿框竞态保护**：`addPreciseTextHighlight` 是 async（textlayer 引擎需 await `getTextContent`），调用处不 await。快速切换命中时旧 Promise 可能在新命中清框后才返回，无校验会插入"幽灵绿框"并抢滚动。用全局 `highlightToken`（`placePdfHighlight` 开头 `++` 并捕获本次值，传给 `addPreciseTextHighlight`），await 后 `if (token !== highlightToken) return` 丢弃过期绿框。**新增任何异步高亮路径都要带 token 校验**。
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

### 5.1 MinerU 跨页表格合并已关闭（重建文本层精度相关）
MinerU 容器（`D:\open_source_project\2.3_doc_process\MinerU\docker\compose.yaml` 的 `mineru-api` 段）已设环境变量 `MINERU_TABLE_MERGE_ENABLE=false`，关闭跨页表格拼接。原因：合并会让跨页大表的 html 拼接成超长字符串，重建文本层时单元格 bbox 估算严重失真；关闭后每页表格独立 html，定位更准。
- 这个开关由 `mineru/backend/utils/runtime_utils.py` 的 `cross_page_table_merge` 读取，**只控制跨页拼接，不影响单页表格的 html 化**（已实测对照，单页表格 middle_json 完全相同）。
- **表格文字进 html 是 `wired_table_model` 的固有输出，MinerU pipeline 后端没有配置项能让它输出单元格级 span**（查遍 CLI/API/pipeline 源码确认）。要实现表格内文字精确定位，只能在 `text_layer.py` 侧自行还原单元格坐标，无法从 MinerU 源头解决。现由 `app/table_grid.py` 从页面位图检测表格框线得到**真实**网格（见第 8 节），不再依赖估算；`model_output` 的 `layout_dets` 也只有整表 bbox + html，同样没有单元格坐标（已核对）。
- 该开关关闭后跨页表格不再合并，但 `table_grid.py` 仍保留跨页表格组的处理逻辑（首页带 html、续页 `lines=[]` 空壳），以兼容开关被打开或换用其他 MinerU 部署的情况。
- 重启 MinerU：`cd D:\open_source_project\2.3_doc_process\MinerU\docker && docker compose -f compose.yaml --profile api -p mineru up -d`（保持 8000 端口）。改 compose 后必须用此命令重建容器，单纯 restart 不会重读 compose 的 environment。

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

### 8. 重建文本层（扫描件启用精准搜索，按需触发）
扫描件/图片型 PDF 无文本层，前端 `engineTextLayer` 搜索引掣读 `page.getTextContent()` 返回空，降级为块级蓝框（无文字级绿框）。**「重建文本层」按钮**解决此问题，但**只有用户主动点击才触发**（不并入默认解析流程）：
- 流程：前端先调 `/api/parse?backend=mineru`（附带 `return_middle_json=true`，若已有 MinerU 结果含 middle_json 则直接复用）→ 再把 `middle_json` + 原 PDF POST 到 `/api/rebuild_text_layer` → 返回重建后的 PDF。
- 后端 `app/text_layer.py` 用 PyMuPDF 按 middle_json 的 span `bbox` 写入文本，**渲染模式 `render_mode=3`**（PDF 标准"不可见"模式，与 OCRmyPDF/Tesseract 同原理）：文本可搜索/选中但不绘制，不遮盖原图。CJK 用 PyMuPDF 内置 `china-s` 字体（PDF 阅读器/pdf.js 自带 CMap，无需嵌入字体文件）。
- `extract_spans` 递归兼容三种 middle_json 结构：MinerU Pipeline/VLM 真实嵌套（`para_blocks → lines → spans`）、para_blocks 平铺（UOCR 简化版）、span 无 `content` 只有 `text`。`normalize_bbox_to_pt` auto 检测坐标范围（≤1 → 0-1 归一化；≤1000 → 0-1000；否则 pt），并按 middle_json `page_size` 与实际 PDF 页面比例二次换算（防 PDF 缩放）。
- **空壳 block 回填（跨页落段修复）**：MinerU 偶尔在 `para_blocks` 留下 `lines=[]` 的 `type=text` 空壳 block（跨页落段、版面重排段落），真实内容在同页 `preproc_blocks` 里。`extract_spans` 遍历完 para+discarded 后，对每个 text 空壳按 bbox（IoU≥0.7）从 `preproc_blocks` 找匹配 block，`_walk_block` 回填其 lines/spans。image 类型空壳不回填。**不要**用全局 bbox IoU 对所有 preproc span 去重——实测 MinerU 会把不同段落标到同位置（IoU>0.9 但内容无关），误判会丢字。只补"para 明确留了空壳"的位置。
- **表格框线网格定位（`app/table_grid.py`，表格内文字精确定位）**：MinerU pipeline 后端把表格 OCR 结果压成单个 `type=table` span，文字全在 `html` 字段（`<table><tr><td>...`），**无 `content` 键，无单元格级 bbox**，只有整表 bbox。早期实现按"列宽 ∝ 各列文字总长加权、行高均分"估算单元格 bbox（`_parse_table_html` + `_estimate_cell_bboxes`，现作为降级路径保留），实测在公文任务分解表上偏差很大：命中框中位高度 6.8pt（真实字高约 11pt）、46% 的框落在空白处，表现为绿框普遍偏在文字下方、窄成一条下划线。现改为从页面位图还原**真实**网格，三步：
  1. **长直线检测**：灰度二值化（阈值 200——扫描件框线偏浅，170 会漏检约 30% 的线）后求"连续墨迹长度 ≥ 20% 边长"的行/列，得到真实行列边界。纯 numpy，无需 opencv。两级判定：先把该方向切成 `k//2` 的对齐块，一次向量化 `all` 筛出"存在全墨迹块"的行/列（长度 ≥k 的 run 必然完整覆盖至少一个对齐块，是必要条件；文字行不可能有连续 10% 页宽的全墨迹，故候选量从数千降到几十），再对候选逐条做精确的最长 run 检测。早期用倍增腐蚀（O(log k) 次全数组与运算）实测 248ms，改两级判定后 38.8ms（6.4×），结果逐位一致。
  2. **网格对账**：检出的行数/列数与 html 的行数/列数比对，一致才采用。`parse_table_cells` 用占位矩阵展开 `rowspan/colspan`（旧的 `_parse_table_html` 忽略 span 属性，合并单元格之后的行会整体左移错位）。表格识别模型常给末列多加 `colspan=2` 伪影，仅当越界 cell 全部起始于末列时 clamp，否则判为竖线漏检并降级。
  3. **单元格内墨迹行对齐**：cell 区域内做墨迹行投影得到真实文字行带，按各行墨迹宽度比例把 cell 文本切到对应行上（中文每行字数 ∝ 行宽，比按行数均分更贴合真实断行）。
  实测（2026 年政府工作报告任务分解，34 页、400 个查询词）：命中框内墨迹密度 7.4%→24.5%（3.3×），错位框（密度<5%）46.2%→0.5%，框高中位 6.8pt→10.7pt，命中率维持 100%。耗时约 1.7s/34 页，其中渲染 668ms、检测+生成 130ms、文本写入与 save 578ms。
  **单页渲染耗时压不掉，别再试**（都验证过）：① 降 zoom——zoom=1.5 时 32 组只剩 10 组能通过网格对账、密度掉到 11%，zoom=1.0 全部降级、指标直接退回优化前，细框线在低 dpi 下断裂是硬约束；② clip 到表格区域——看似省 40%，但扫描件每页是一整张位图，clip 改变 MuPDF 重采样的窗口划分，同区域 13.6% 的像素与整页渲染不同、墨迹总量少 4.4%，同样会让线检测失效；③ 多线程——`get_pixmap` 不释放 GIL，2/4/8 线程实测与单线程持平；④ 换渲染库——pypdfium2 单线程 1118ms 比 PyMuPDF 的 501ms 慢 2.2×，它虽释放 GIL 但 PDFium 非线程安全，多线程实测直接崩在 `WinError 0xc000001d`；直接用 PIL 解码嵌入图更慢（1610ms），且页图是 PNG 使 `draft()` 失效、缩放算法不同导致墨迹量差 22%。

  **只有多进程有效**（见下节）。
  **任一环节对不上都保持旧的估算结果不变**（无框线表格、行列数与 html 不符、numpy 缺失均自动降级），只增不减。评估脚本见 `eval_table_textlayer.py`。
- **表格重建的多进程并行**：各表格组彼此独立、用的是同一个 MuPDF，并行结果与串行**逐位一致**（已验证）。`_run_groups` 按组的页数加权分片，每个子进程只 `fitz.open` 一次、组内同页位图复用。
  **只在 fork 可用的平台启用**（Linux 容器即生产）：fork 下子进程以 copy-on-write 继承父进程，无需重新 import numpy/fitz；Windows 只能 spawn，每子进程重新 import 约 300ms 打底，实测 32 组仅 1.28×，故直接走串行——**本地开发机看不到并行效果是预期的**，别以为没生效。
  Linux 容器实测（32 组、32 核）：串行 1024ms → x2 377ms(2.72×) → **x4 162ms(6.34×)** → x8 233ms(4.40×)，超过 4 个进程反而变慢，故 `_MAX_WORKERS=4`。端到端 `rebuild_text_layer` 2060ms → 1373ms。
  `FP_TABLE_WORKERS` 可调并行度，**设 0 关闭并行**（怀疑并发问题时的第一手段）；表格组少于 6 个时自动串行（调度开销盖过收益）。
  fork 发生在 FastAPI 的多线程进程里，理论上有"其他线程持锁时 fork 导致子进程死锁"的风险；已在 4 个竞争线程下实测均正常（子进程只做 `fitz.open`+numpy，不碰 logging 等带锁设施）。真出问题就用 `FP_TABLE_WORKERS=0` 关掉。
- **写入性能**：`rebuild_text_layer` 对每个 span 用**整段 `tw.append`** 一次写入（render_mode=3 不可见，字间距只影响视觉不影响搜索）。早期为控制 justify 间距用逐字 append，实测每次调用 ~120μs 固定开销，2000+ 字占重建耗时 70%+；改整段后降到 ~7μs/字，重建提速约 2 倍（~370ms→~150ms）。字号由 bbox 高度约束，超宽则按宽度比例缩小。**不要再退回逐字写入**——除非未来要支持可见文本层且需要精确字间距。
- 重建后前端把 Blob URL 加载到 pdf.js 预览（`loadPdfPreviewFromUrl` 复用），标记 `textLayerRebuilt=true`，自动切到「PDF文本层」引掣，搜索即可命中真实墨迹位置（绿框）。`rebuiltPdfUrl` 在切换文件/后端/历史快照时由 `clearPdfPreview → clearRebuiltTextLayer` 释放，避免内存泄漏。
- `/rebuild_text_layer` 是独立路由（纯 PDF 加工，**不调 sglang/MinerU**），不破坏 `/file_parse` 的 MinerU 兼容入参出参。复用 `parse_lock` 串行 + 线程池避免抢资源。仅支持单个 PDF，图片不支持。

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
| 重建文本层后某些页文字搜不到（content_list 有但 PDF 文本层空） | MinerU 把跨页落段真实内容放进 `preproc_blocks`，`para_blocks` 只留 `lines=[]` 空壳，`extract_spans` 不遍历 preproc 就漏了 | `extract_spans` 对 para 里 text 空壳按 bbox(IoU≥0.7) 从 preproc_blocks 回填；**不要**全局 IoU 去重（MinerU 会把不同段落标同位置） |
| 表格内文字重建文本层后搜不到、绿框只盖整表 | MinerU 表格 OCR 输出单个 `type=table` span，文字全在 `html` 字段（无 content、无单元格 bbox），`_leaf_text` 不读 html 就整表丢字 | `_walk_block` 检测 html 字段走专用分支，解析 `<tr>/<td>` 拆成独立 span |
| 表格绿框偏在文字下方、窄成一条下划线（"定位很一般"） | 单元格 bbox 靠"行高均分 + 列宽按字数加权"估算，与真实排版差距大（实测 46% 的框落在空白处、框高只有真实字高的 60%）；且旧解析忽略 `rowspan/colspan`，合并单元格之后的行整体左移 | `app/table_grid.py` 从页面位图检测表格框线还原真实网格 + 单元格内墨迹行对齐；`parse_table_cells` 用占位矩阵展开 span 属性。对不上时自动降级回估算 |
| 表格内跨行的词在前端搜不出绿框 | `engineTextLayer` 把 item 按视觉行重排后再拼接，同一单元格的多行之间会插进其它列的文字，跨行词拼不回来（实测整表块下命中率 100%→77%） | 内容流原序与视觉行序**两路各匹配一次取并集**（`collectTextLayerHits`）；命中跨多行时按基线分组、每行各出一个框，不再用一个大框横跨多行 |
| 重建文本层慢（~370ms，多页 PDF 卡顿） | 逐字 `tw.append`（justify/fill 模式控字间距）每次调用 ~120μs 固定开销，2000+ 字占 70% | 改整段 `tw.append`（render_mode=3 不可见，字间距无关搜索），降到 ~150ms |
| 搜索切换命中时 PDF 出现"幽灵绿框"/页面错位滚动 | `addPreciseTextHighlight` async 不 await，旧 Promise 返回后无校验直接插绿框+抢滚动 | 全局 `highlightToken`，`placePdfHighlight` 开头 `++` 捕获，async await 后 `if (token !== highlightToken) return` 丢弃过期 |
| 搜索橘黄框翻页后消失（"忽隐忽现"） | `getSearchPageMatches` 只画同页其它命中，跨页命中不画 | 改全局：`renderAllSearchRects`/`refreshAllSearchRects` 给所有命中页画橘黄框，`placePdfHighlight` 切换命中时刷新其它页 |
| MinerU 容器改 compose 后环境变量没生效 | `docker restart` / `docker compose restart` 不重读 compose 的 environment | `docker compose -f compose.yaml --profile api -p mineru up -d`（up 会检测变化重建容器） |
| file_parse 服务手动 taskkill 后又自动起来 | 服务由 PM2 守护（`pm2 list` 的 `file_parse`），kill 后立即被拉起 | 用 `pm2 restart file_parse`，不要手动 kill |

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
- 跨页表格合并不支持（已通过 MinerU `MINERU_TABLE_MERGE_ENABLE=false` 关闭，不再合并）
- **表格单元格 bbox 是估算**（MinerU 不提供单元格坐标，`text_layer.py` 按 html 行列网格 + 列文字加权估算），精度为行/列级非像素级。`lines_deleted:true` 的纯占位表格（无 html）无法定位文字，只能整表蓝框兜底。
- content_list 的细分类型（equation/table/list）靠文本特征启发式推断（模型只给 title/text）
- 异步 /tasks 轮询接口未实现（file_parse 是同步的）

## 相关参考

- [baidu/Unlimited-OCR](https://github.com/baidu/Unlimited-OCR)（推理引擎）
- [opendatalab/MinerU](https://github.com/opendatalab/MinerU)（兼容基准）
- [sglang issue #18358](https://github.com/sgl-project/sglang/issues/18358)（输出格式实证来源）
- [PaddlePaddle/Unlimited-OCR on ModelScope](https://modelscope.cn/models/PaddlePaddle/Unlimited-OCR)（模型下载）
