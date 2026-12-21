@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 纪念币查询 - 本地服务

set SERVER_SERVE_STATIC=true

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] 未检测到 Node.js，请先安装 Node.js 18 及以上版本：https://nodejs.org
  pause
  exit /b 1
)

if not exist "dist\index.html" (
  echo [INFO] 未找到前端构建产物，正在执行 npm run build ...
  call npm run build
  if errorlevel 1 (
    echo [ERROR] 前端构建失败，请检查依赖是否安装完整。
    pause
    exit /b 1
  )
)

echo [INFO] 服务即将启动，浏览器将打开 http://127.0.0.1:3001
start "open-browser" cmd /c "ping -n 3 127.0.0.1 >nul & rundll32 url.dll,FileProtocolHandler http://127.0.0.1:3001"

node server/index.js

echo.
echo [INFO] 服务已停止。
pause
