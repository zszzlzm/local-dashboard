@echo off
chcp 65001 >nul
setlocal
setlocal enabledelayedexpansion
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 找不到 node，请先安装 Node.js 或把它的目录加入 PATH。
  pause
  exit /b 1
)

rem ---- 已经在运行就直接开页面 ----
netstat -ano | findstr ":8091" | findstr /i "LISTENING" >nul
if not errorlevel 1 (
  echo 面板已经在运行，直接打开页面。
  goto openpanel
)

rem ---- 采集器 collector.exe / 传感器读取器 fvsdk.exe 不在时自动重建（用系统自带 .NET 编译器，无需联网）----
set "CSC="
if exist "%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe" set "CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not defined CSC if exist "%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe" set "CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe"
if defined CSC (
  if not exist "%~dp0collector.exe" if exist "%~dp0collector.cs" (
    echo 正在编译采集器 collector.exe ...
    "!CSC!" -nologo -codepage:65001 -target:exe -platform:x64 -out:"%~dp0collector.exe" "%~dp0collector.cs" >nul 2>nul
  )
  if not exist "%~dp0fvsdk.exe" if exist "%~dp0fvsdk.cs" (
    echo 正在编译传感器读取器 fvsdk.exe ...
    "!CSC!" -nologo -target:exe -platform:x64 -out:"%~dp0fvsdk.exe" "%~dp0fvsdk.cs" >nul 2>nul
  )
)

rem ---- 后台启动（无窗口，关掉这个黑窗口也不影响）----
echo 正在启动监控面板...
if exist "%~dp0server.err.log" del /q "%~dp0server.err.log" >nul 2>nul
powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath 'node' -ArgumentList '--max-old-space-size=48','--max-semi-space-size=4','server.js' -WorkingDirectory '%~dp0.' -WindowStyle Hidden -RedirectStandardOutput '%~dp0server.log' -RedirectStandardError '%~dp0server.err.log'"

rem ---- 等它就绪（最多 15 秒）----
set /a n=0
:wait
ping -n 2 127.0.0.1 >nul
netstat -ano | findstr ":8091" | findstr /i "LISTENING" >nul
if not errorlevel 1 goto ready
set /a n+=1
if %n% lss 15 goto wait

echo.
echo [启动失败] 15 秒内 8091 端口没起来。错误信息：
echo --------------------------------------------------
type "%~dp0server.err.log" 2>nul
type "%~dp0server.log" 2>nul
echo --------------------------------------------------
echo 常见原因：端口被占用、node 被杀软拦截、文件夹路径含特殊字符。
pause
exit /b 1

:ready
echo 启动成功，正在打开监控窗口...
goto openpanel

rem ==== 轻量窗口：应用模式 + 独立干净配置 ====
rem 实测对比（同一个面板页）：
rem   Chrome 普通窗口(带会话恢复/扩展)  ~930MB / 12 进程
rem   Edge   应用模式+干净配置          ~880MB / 16 进程
rem   Chrome 应用模式+干净配置+精简参数 ~340MB /  6 进程，关窗后零残留
rem 专用 profile 在 %LocalAppData%\local-dashboard\，与日常浏览器互不干扰
:openpanel
set "CHROME_EXE="
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "CHROME_EXE=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not defined CHROME_EXE if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "CHROME_EXE=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not defined CHROME_EXE if exist "%LocalAppData%\Google\Chrome\Application\chrome.exe" set "CHROME_EXE=%LocalAppData%\Google\Chrome\Application\chrome.exe"
if defined CHROME_EXE goto open_chrome
set "EDGE_EXE="
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "EDGE_EXE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not defined EDGE_EXE if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "EDGE_EXE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
if defined EDGE_EXE goto open_edge
start "" http://localhost:8091/
exit /b 0

:open_chrome
start "" "%CHROME_EXE%" --app=http://localhost:8091/ --user-data-dir="%LocalAppData%\local-dashboard\browser" --no-first-run --no-default-browser-check --disable-background-networking --disable-sync --disable-breakpad --disable-component-update --disable-extensions
exit /b 0

:open_edge
start "" "%EDGE_EXE%" --app=http://localhost:8091/ --user-data-dir="%LocalAppData%\local-dashboard\browser-edge" --no-first-run --no-default-browser-check
exit /b 0
