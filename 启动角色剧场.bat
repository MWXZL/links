@echo off
chcp 65001 >nul
cd /d "%~dp0app"
echo.
echo   正在启动角色剧场开发版...
echo   首次启动需要编译 Rust，可能需要一两分钟。
echo.
call npm run tauri dev
if errorlevel 1 (
  echo.
  echo   启动失败。请先安装 Node.js、Rust 和 Cargo，并在 app 目录运行 npm install。
  pause
)
