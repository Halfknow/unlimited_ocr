# Changelog

本项目所有重要变更记录。格式参考 [Keep a Changelog](https://keepachangelog.com/)。

## [Unreleased]

### 待办 / 规划中
- content_list 的 equation/table/list 细分类型识别优化（当前靠文本特征启发式）
- middle_json 完整 para_blocks 嵌套结构
- `response_format_zip=true` 支持（当前返回 400）
- 跨页表格合并
- 异步 /tasks 轮询接口

---

## [1.2.0] - 2026-06-28

### 核心修复：MinerU 定位漂移（坐标归一化误判）

#### 根因
MinerU 的 bbox 实测为 **0-1000 归一化坐标**（He2015_ResNet 全部 708 个坐标值 min=22 max=936，无一超过 1000；page_number 页脚块 y≈924-936 对应页面底部 92% 位置，证实非 PDF pt 坐标）。但前端 `resolveBboxCoordMode`（auto 模式）有一条危险判断：bbox 数值 < 页面尺寸×1.08 时**误判为 PDF page 坐标**（÷ 页宽/页高）。由于 0-1000 归一化的数值经常小于页面 pt 尺寸，触发误判后除以错误的分母，导致高亮框漂移到错误位置。

#### 表现（实测印证）
- `sample.pdf` MinerU 全错：内容简单，所有 bbox（如 `[115,77,310,98]`）都 < 页面宽 595，全部触发 page 误判 → ÷595/842 而非 ÷1000 → 定位漂移。
- `He2015_ResNet.pdf` MinerU「表格对、图片/段落漂」：bbox 数值大的块（如页码 y=924 > 页宽 612）触发不了误判走 thousand 正确；bbox 数值小的块（49 个，如某些图片、短段落 bbox max=320 < 612）触发 page 误判 → 漂移。表格因 bbox 数值大幸免。
- UOCR 不受影响：前端给 UOCR 写死了 thousand，不走危险的自动判断。

#### 修复
- `web/app.js` 的 `resolveBboxCoordMode` 重写：auto 模式下按 bbox 绝对值统一判断——≤1 → 0-1 归一化；≤1000 → 0-1000 归一化（÷1000，UOCR 与 MinerU 一致）；明显 > 1000 才进入 page/pixel 启发式兜底。删除「backend===uocr 硬编码 thousand」特殊分支和「bbox < 页面尺寸 → page 坐标」的误判逻辑。
- 验证：sample.pdf（2块）+ He2015（177块）MinerU 全部正确判为 thousand；UOCR 回归无变化。
- 同步修正 `AGENTS.md` 关键约定 #4：删除「MinerU bbox 落在 page width/height 内按 page 坐标处理」的错误指导（这正是 bug 根源），改为「UOCR/MinerU 均为 0-1000 归一化，按数值判断」。

---

### 核心修复：多页 PDF 内容截断 + 定位错页（B1）

#### 根因
sglang 在 `--context-length 8192`（12GB 显存硬约束，见 `sglang_docker/Dockerfile`）下，multi-page base 模式把输入图片 token + 输出 token 共享 8192 额度。一次喂多页 PDF 时，模型在产出前几页后就被 context 上限**硬截断**，后续页内容根本未生成（实测：15 页 PDF 输入只产出前 4 页约 15k 字符且句子未说完；4 页输入则完整产出 19k 字符并自然收尾）。这导致 content_list 的 `page_idx` 只覆盖前几页，前端点击后续页的 Markdown 块无法定位、内容缺失。

#### 修复：Python 层分块推理（`infer_chunked`）
- `app/sglang_client.py` 新增 `infer_chunked()`：多页 PDF 按每 `MAX_PAGES_PER_CHUNK`（默认 4，可用环境变量 `FP_MAX_PAGES_PER_CHUNK` 覆盖）切块分别推理，再把各块 content 按 `<PAGE>` 规范化拼接合并。
- 合并后 `<PAGE>` 总数 == 输入页数，parser 解析出的 `page_idx` 与原 PDF 页码一一对应，前端定位不再串页。
- 单页或图片（页数 ≤ 阈值）直接走原 `infer()`（gundam 模式），行为不变。
- `app/main.py` 的 `_parse_one` 改用 `infer_chunked`。
- 实测：Bahdanau（15 页）修复后 content_list 块数 64→274，page_idx 覆盖 0-14，md 字符数 12727→55255，末尾自然收尾。
- 不改 sglang Dockerfile 的 `--context-length`（8192 是 12GB 显存 OOM 硬约束；分块是兼顾显存与完整性的正确解法）。

### 体验与健壮性优化

#### 修复
- **批量解析取消状态残留（B3）**：`web/app.js` 的 `runBatch` 在取消时把当前文件处于 `running`/`pending` 的后端状态回写为 `skipped`，避免刷新列表后永远显示「解析中」。
- **批量表格 DOM id 碰撞（C1）**：批量表格的单元格 id 从「文件名去标点」（`A-B.pdf` 与 `A_B.pdf` 会撞 id 串台）改为「行下标」，彻底避免碰撞；删除已无引用的 `idx()` 函数。

#### 新增
- **解析进度反馈（U1）**：解析期间 Markdown 主区域显示实时累计耗时（「UOCR 解析中 · 已耗时 X.Xs」），复用已有计时器，避免多页长任务盲等。不改 Node/Python 流式协议。

#### 变更
- **Content List Diff 改为真差异（U4）**：对比弹窗的 Content List Diff 此前仅左右并排列出（全部标 `same`），现重写为按页分组的块级 LCS 差异：左独有标红（removed）、右独有标绿（added）、共有标灰（unchanged），并显示「-X 块 / +Y 块」摘要。
- **清理 `renderStats` 死代码（C2）**：移除统计函数中算了却从未使用的 `chars` 字段（含 `*0` 残留）。

### 界面布局调整

#### 变更
- **操作按钮迁移到侧边栏**：`解析`/`取消`/`批量` 三个按钮从顶栏移到左侧边栏「输入文件」区下方的「操作」区，符合「选文件 → 操作」的自上而下动线；解析按钮为主操作撑满宽度，取消/批量并排。顶栏仅保留 `对比`/`历史`。
- **批量历史快照改用文件下拉框**：batch run 此前把每个文件平铺成一行（N 文件占 N 行，多个批量运行累积后历史列表拥挤），现改为文件下拉选择框 + 仅展示选中文件的结果按钮。single run（单文件）保持直接展示，不下拉。下拉切换时局部刷新该 run 结果行，并同步迁移对比（diff）选中键到新文件。

---

## [1.1.0] - 2026-06-28

## [1.1.0] - 2026-06-28

### UI 与解析流程重构

#### 新增
- 参考 `duplicate_detect_agent` 的设计风格，将前端改为白底细线、高密度工具台布局：顶栏状态区 + 左侧控制面板 + 右侧解析结果/PDF 工作区。
- 新增前端解析流程状态：默认展示 `Unlimited-OCR → MinerU Pipeline` 的执行链路。
- 页面新增内联 favicon，避免浏览器加载 `/favicon.ico` 产生 404 控制台噪声。
- Markdown 预览中的文本、表格、图片/图表等 content_list 块点击后均可定位到连续 PDF 画布，并按 bbox 高亮对应区域。
- 增加测试产品向的动态概览：当前文件、解析链路、当前结果块数/字数、可定位块数、图片数、表格数。
- 增加图片文件原文预览，图片输入也可以通过 content_list bbox 在右侧原文舞台定位高亮。
- 增加解析/批量任务取消按钮，以及后端实时耗时显示。
- 增加 bbox 坐标模式选择：0-1000、0-1、按预览像素、自动识别。
- 解析成功后自动保存历史快照；左侧历史面板常驻显示，历史较多时列表内部滚动。
- 历史记录增加明确的单条“删除”按钮，替代不明显的小叉入口。
- 历史快照升级为“运行快照”：单次运行保存一个 single run，批量运行保存一个 batch run；每个 run 下可直接打开不同文件、不同后端的解析结果。
- 新增 `file_parse_service/tests/` 原文归档目录与 `/api/tests/<name>` 读写接口；运行完成后将原始 PDF/图片按文件名保存到 `tests/`，快照只保存路径/URL 引用，同名文件视为同一历史原文并复用。
- 运行快照新增后端耗时指标：每个文件的每个后端结果记录总解析耗时、解析页数和单页平均耗时，并在历史列表中直接展示。
- Markdown 预览新增 content_list 搜索框：回车定位当前命中块，联动高亮 Markdown 与 PDF/图片画布 bbox，并用弱高亮标出同页其他命中。
- 搜索定位新增视觉文字级高亮：基于 PDF canvas/图片像素在块 bbox 内检测真实墨迹行，再用 content_list 文本将搜索词映射到视觉行和横向位置；原块级高亮仍作为上下文保留。
- 批量弹窗新增并发测试面板：可选择 UOCR、MinerU Pipeline 或双后端，设置并发数与轮次，对 `test_files/` 文件并发请求解析接口并实时展示成功/失败、总耗时、平均请求耗时和单页平均耗时。

#### 变更
- 默认网页端口从 `8008` 改为 `9009`，涉及 `server.js`、`start.bat`、README 与 AGENTS 文档。
- 双后端解析从并行改为顺序执行：先解析 Unlimited-OCR，成功后再解析 MinerU；UOCR 失败时跳过 MinerU。
- 批量解析也改为「文件间串行，单文件内 UOCR → MinerU」以降低本地推理资源竞争。
- MinerU 对比基准固定使用 `backend=pipeline` + `parse_method=auto`；前端请求显式传参，Node 代理层对 multipart 请求兜底补 `backend=pipeline`。
- 批量弹窗和对比弹窗文案更新为 MinerU Pipeline 语义。
- PDF 预览改为连续单页纵向模式；Markdown 定位支持 0-1 与 0-1000 bbox，并兼容 `image_bbox`、`img_bbox`、`table_bbox` 等常见字段。
- PDF 连续预览改为更紧凑的页面间距和 padding；页码标签改为叠放在 canvas 右上角，不再额外占用页间空间，并避免遮住左侧正文高亮。
- PDF 定位滚动改为按 bbox 中心滚动到可视区域，避免只跳页顶导致高亮区域被组件上沿遮挡。
- PDF 高亮层改为与 canvas 完全同尺寸，canvas 边框改为不参与盒模型的 outline，减少坐标层整体偏移。
- 定位坐标默认改为自动识别，并新增 PDF 页面坐标模式；UOCR 保持 0-1000，MinerU/历史结果可按 PDF page width/height 换算，缓解 y 轴整体偏上的问题。
- 解析和批量解析请求显式追加 `return_images=true` 与 `return_model_output=true`，便于核验图片、表格和模型原始输出。
- 切换新文件时清空旧结果、旧定位和旧可保存状态，避免测试误判。
- 批量列表操作按钮从内联 `onclick` 改为事件绑定，提升特殊文件名下的稳定性。
- Markdown 复制改为优先复制后端原始 `md_content`，不再复制渲染后的纯文本。
- Node 代理层对 MinerU multipart 请求同时兜底补 `backend=pipeline` 和 `parse_method=auto`。
- Unlimited-OCR parser 保留 `<PAGE>` 空页占位，并在解析子页范围时把 `page_idx` 偏移回原 PDF 页码。
- 历史入口从顶部弹隐面板改为左侧常驻面板；顶部“历史”按钮改为滚动定位到历史区。

#### 修复
- 修复快照删除接口 `sendJson` 调用参数顺序错误。
- 修复点击 Markdown 预览图片时不会触发 PDF 定位的问题。
- 修复页码范围缺少前端校验导致无效请求直接打到后端的问题。
- 修复 Markdown-only 结果中的图片语法无法渲染为图片的问题。
- 修复 toast 连续出现时旧定时器可能隐藏新消息的问题。
- 修复 `test_files` 图片 MIME 与 `.tif` 文件识别不完整的问题。
- 修复 Unlimited-OCR 遇到空白页时 content_list 页码重新连续编号，导致前端定位到错误 PDF 页的问题。
- 修复 UOCR 解析期间 FastAPI 事件循环被同步推理阻塞，导致 `/health` 超时并被前端误判为离线的问题；解析改为线程池执行并串行加锁，健康检查新增 busy/缓存语义，前端显示“忙碌/复核中”。
- 修复搜索定位旧实现创建 PDF 文本层后可能触发 UI 状态异常的问题；搜索异常现在会保留页面状态并提示，不再让界面消失。
- 修复文字级绿色框与 PDF 画布视觉坐标偏差较大的问题：移除 PDF text layer/DOM Range 路径，统一改为 PDF canvas/图片像素坐标系。

---

## [1.0.0] - 2026-06-28

### 双后端对比台重设计（file_parse_service）
本次将项目从"单后端上传工具"重设计为"双后端解析效果对比台"。

#### 新增
- **双后端并行解析**：上传后默认同时调 Unlimited-OCR 与 MinerU（`Promise.all` 并发），各自计时，左侧标签切换查看
- **后端模式切换**：工具栏下拉可选「双后端并行 / 仅 Unlimited-OCR / 仅 MinerU」
- **Markdown 点击定位 PDF**：基于 content_list 渲染可点击内容块（带 `data-page`），点击 → 右侧 PDF 跳转到对应页（pdf.js 页码 = page_idx + 1）
- **对比弹窗（独立遮罩层）**，支持三种数据类型对比：
  - Markdown Diff：jsdiff 行级 diff，左右并排红绿高亮（+N增/-M删统计）
  - Content List Diff：按 page_idx 分页，块级对齐表
  - 统计对比：Markdown字符数/块数/标题数/公式数/表格数/解析耗时差异表
- **批量解析**：`test_files/` 目录多文件双后端解析，表格展示实时进度（⏳等待/🔄解析中/✓完成/✗失败）
- 新增接口：`GET /api/testfiles`（列目录）、`GET /api/testfile/:name`（读单文件）
- 网页全新布局：顶栏 + 工具栏 + 左右分屏主工作区 + 历史面板 + 双弹窗

#### 变更
- `server.js` 代理层新增 **MinerU 异步协议适配**：MinerU 3.4.0 的 `/file_parse` 返回 task（含 `result_url`），代理层自动轮询跟踪取真实结果，并统一 `content_list`（MinerU 返回字符串→parse 成数组），前端无感知
- 前端三件套（index.html / style.css / app.js）完全重写
- 网页从"单后端 + Tab 切换"改为"分屏 + 标签 + 弹窗"结构

---

## [0.3.0] - 2026-06-27

### 网页增强：PDF 预览 + 历史快照 + Diff

#### 新增
- **PDF 预览**：用 pdf.js（v3.11.174，本地托管）canvas 渲染原文档，支持翻页
- **历史快照**（服务端文件存储）：每次解析可存为 JSON 快照到 `snapshots/`，支持列表/查看/删除/重命名
  - 接口：`GET /api/snapshots`、`GET /api/snapshots/:id`、`POST /api/snapshots`、`DELETE /api/snapshots/:id`
- **双后端 Diff**：选 2 个历史快照做 Markdown 文本 diff（jsdiff 库，行级红绿高亮）
- 新增 `web/vendor/` 目录，离线托管第三方库（diff.min.js / pdf.min.js / pdf.worker.min.js）

#### 变更
- `server.js` 加快照 CRUD 接口 + vendor 静态托管
- 保持 Node 零依赖原则（仅用内置模块）

---

## [0.2.0] - 2026-06-27

### Unlimited-OCR file_parse 服务实现

#### 新增
- **file_parse_service** 核心服务（FastAPI，端口 8001）：
  - `POST /file_parse`：入参出参与 MinerU 一字不差（files/return_md/return_content_list/...）
  - 出参信封：`{backend:"unlimited-ocr", version, results:{<文件名>:{md_content, content_list, ...}}}`
  - `GET /health`：含 sglang 就绪状态探测
- **核心解析器** `parser.py`：sglang content 字符串 → content_list + markdown
  - 按 `<PAGE>` 切分页码
  - `<|det|>{type} [{bbox}]<|/det|>{content}` 配对切块
  - markdown 结构判定（标题 `#`=level、公式 `$$`、表格 HTML、列表）
  - bbox 坐标归一化（对齐 MinerU 0-1000）
- **sglang 调用客户端** `sglang_client.py`：单图 gundam / 多页 base 模式
- **PDF 工具** `pdf_utils.py`：PDF→图片(pymupdf)、按 bbox 裁图、坐标换算
- **可视化网页** v1：`server.js`（Node 零依赖）+ index.html/style.css/app.js
  - 拖拽上传、单后端解析、Tab 切换（Markdown/ContentList/JSON/图片）
  - 后端健康检查、轻量 Markdown 渲染
- `start.bat`（Windows 一键启动）

#### 端到端验证
- 同一 PDF 经双后端解析，content_list 结构对齐成功（type/bbox/page_idx/text_level 齐全）

---

## [0.1.0] - 2026-06-27

### SGLang 推理服务 Docker 部署

#### 新增
- **sglang_docker** 部署套件：
  - `Dockerfile`：基于 `lmsysorg/sglang:v0.5.14-cu129-runtime` + 仓库定制 wheel 覆盖安装 + `kernels==0.11.7` + `pymupdf`
  - `docker-compose.yml`：GPU 直通 + 本地模型挂载 + 端口映射
  - `test_client.py`：sglang 接口验证脚本（单图/多图/PDF）
- Unlimited-OCR 官方仓库克隆到 `repo/`

#### 关键问题解决（按发现顺序）
- wheel 文件名改名 → `Invalid wheel filename`（保留原始名）
- `--no-deps` 漏依赖 → `No module named 'distro'`（补装）
- GPU 直通失效 → `No accelerator`（修复 `CUDA_VISIBLE_DEVICES` + NVIDIA runtime）
- 显存调参：`mem-fraction 0.55` → KV池分配失败；`0.8` → 推理 OOM
- `--enable-custom-logit-processor` → `KeyError: 'callable'`（去掉该开关）
- 最终 12GB 卡稳定参数：`mem-fraction 0.7` + `cpu-offload-gb 3` + `context-length 8192`
- HuggingFace 网络不通 → 改用 ModelScope 下载模型（`PaddlePaddle/Unlimited-OCR`）

---

## 版本说明

- **版本号规则**：`MAJOR.MINOR.PATCH`，较大功能迭代用 MINOR，部署/调试用 PATCH
- **file_parse 服务内部版本**：`SERVICE_VERSION = "1.0.0-unlimited-ocr"`（见 `app/mineru_schema.py`）
- 项目整体版本与 file_parse 服务版本同步
