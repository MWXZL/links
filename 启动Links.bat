@echo off
setlocal EnableExtensions
chcp 65001 >nul
title Links · 开发启动
cd /d "%~dp0"

echo.
echo   ========================================
echo     Links · 开发版启动
echo   ========================================
echo   目录: %CD%
echo.

rem Explorer double-click may have incomplete PATH
set "PATH=%PATH%;C:\Program Files\nodejs;%LOCALAPPDATA%\Programs\nodejs;%USERPROFILE%\.cargo\bin"

if not exist "%~dp0app\package.json" (
  echo   [错误] 找不到 app\package.json
  echo   请确认本 bat 与 app 文件夹在同一目录。
  goto fail
)

cd /d "%~dp0app"
if errorlevel 1 (
  echo   [错误] 无法进入 app 目录
  goto fail
)

where node >nul 2>&1
if errorlevel 1 (
  echo   [错误] 未找到 Node.js
  echo   请安装 https://nodejs.org 并勾选 Add to PATH，然后重开本窗口。
  goto fail
)

where npm.cmd >nul 2>&1
if errorlevel 1 (
  echo   [错误] 未找到 npm.cmd
  echo   请重装 Node.js。
  goto fail
)

where cargo >nul 2>&1
if errorlevel 1 (
  echo   [错误] 未找到 Rust/Cargo
  echo   请安装 https://rustup.rs 后重开本窗口。
  goto fail
)

if not exist "node_modules\" (
  echo   首次运行：正在 npm install ...
  echo.
  call npm.cmd install
  if errorlevel 1 (
    echo.
    echo   [错误] npm install 失败。
    goto fail
  )
  echo.
)

echo   Node 版本:
call node -v
echo   npm 版本:
call npm.cmd -v
echo.
echo   正在启动 tauri dev ...
echo   首次编译可能需要几分钟，请勿关闭本窗口。
echo.

call npm.cmd run tauri dev
set "EC=%ERRORLEVEL%"

echo.
if not "%EC%"=="0" (
  echo   [错误] 启动失败，退出码 %EC%
  echo   可在 app 目录手动执行: npm run tauri dev
  goto fail
)

echo   开发服务已结束。
goto end

:fail
echo.
echo   窗口会停留，方便查看上方错误信息。
echo   也可在 app 目录打开终端执行: npm run tauri dev
echo.
pause
exit /b 1

:end
echo.
pause
endlocal
