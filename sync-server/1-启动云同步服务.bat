@echo off
chcp 65001 >nul
title 智能摸鱼云同步服务 (运行中)
cd /d "%~dp0"

if exist "%~dp0sync-server-old.exe" del /f /q "%~dp0sync-server-old.exe" 2>nul

rem 从同目录 config.json 动态读取监听端口（未配置或解析失败时回退默认 8443），通过环境变量传路径以避免中文/空格转义问题
set "SYNC_PORT=8443"
set "SYNC_CFG=%~dp0config.json"
if exist "%SYNC_CFG%" (
    for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "try { $c = Get-Content -LiteralPath $env:SYNC_CFG -Raw -Encoding UTF8 | ConvertFrom-Json; if ($c.listen -match ':(\d+)$') { $matches[1] } } catch {}"`) do (
        if not "%%i"=="" set "SYNC_PORT=%%i"
    )
)

echo ====================================================
echo  智能摸鱼云同步服务正在启动...
echo  当前监听端口: %SYNC_PORT%
echo  本地测试地址: http://127.0.0.1:%SYNC_PORT%
echo.
echo  [使用说明]
echo  1. 保持此黑色窗口开启，云同步服务即处于运行状态。
echo  2. 关掉此黑色窗口，云同步服务即刻停止，零资源占用。
echo  3. 本地默认账号密码   admin2 a16
echo ====================================================
echo.

"%~dp0sync-server.exe" serve
pause
