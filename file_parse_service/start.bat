@echo off
chcp 65001 >nul
title Unlimited-OCR file_parse 服务启动器

echo ========================================================
echo   Unlimited-OCR file_parse 一键启动
echo ========================================================
echo.

REM ---- 激活 Node (fnm) ----
where fnm >nul 2>nul
if %errorlevel%==0 (
    for /f "tokens=*" %%i in ('fnm env --use-on-cd --shell cmd') do %%i
    echo [ok] 已通过 fnm 激活 Node
) else (
    echo [warn] 未找到 fnm，假设 node 已在 PATH 中
)

REM ---- 安装 Python 依赖（若缺）----
echo.
echo [step] 检查 Python 依赖...
python -c "import fastapi, uvicorn, fitz, PIL" 2>nul
if errorlevel 1 (
    echo [step] 安装依赖中...
    pip install -r requirements.txt
) else (
    echo [ok] Python 依赖已就绪
)

REM ---- 启动 Python file_parse 服务 (8001) ----
echo.
echo [step] 启动 file_parse 服务 (端口 8001)...
start "file_parse (8001)" cmd /k "cd /d %~dp0 && python -m uvicorn app.main:app --host 0.0.0.0 --port 8001"

REM ---- 启动 Node 网页服务 (9009) ----
echo [step] 启动网页服务 (端口 9009)...
start "web (9009)" cmd /k "cd /d %~dp0 && set PORT=9009&& node server.js"

echo.
echo ========================================================
echo   启动完成！
echo   网页地址:  http://localhost:9009
echo   API 地址:  http://localhost:8001/file_parse
echo   API 文档:  http://localhost:8001/docs
echo ========================================================
echo.
echo   前置: Unlimited-OCR sglang 服务需运行在 :10000
echo         MinerU 服务需运行在 :8000 (可选，对比用)
echo.
pause
