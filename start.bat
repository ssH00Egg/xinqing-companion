@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 心晴陪伴 - 本地服务

echo ==========================================
echo   心晴陪伴  本地服务
echo   地址：http://localhost:5173
echo   关闭此窗口即停止服务
echo ==========================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node 18 或以上版本。
  echo.
  pause
  exit /b 1
)

start "" http://localhost:5173
node server.js

echo.
echo 服务已停止。
pause
