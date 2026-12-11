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

rem ---- 已经在运行就直接开浏览器 ----
netstat -ano | findstr ":8091" | findstr /i "LISTENING" >nul
if not errorlevel 1 (
  echo 面板已经在运行，直接打开页面。
  start "" http://localhost:8091/
  exit /b 0
)

rem ---- 传感器读取器 fvsdk.exe 不在时自动重建（用系统自带 .NET 编译器，无需联网）----
if not exist "%~dp0fvsdk.exe" if exist "%~dp0fvsdk.cs" (
  set "CSC="
  if exist "%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe" set "CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
  if not defined CSC if exist "%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe" set "CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe"
  if defined CSC (
    echo 正在编译传感器读取器 fvsdk.exe ...
    "!CSC!" -nologo -target:exe -platform:x64 -out:"%~dp0fvsdk.exe" "%~dp0fvsdk.cs" >nul 2>nul
  )
)

rem ---- 后台启动（无窗口，关掉这个黑窗口也不影响）----
echo 正在启动监控面板...
if exist "%~dp0server.err.log" del /q "%~dp0server.err.log" >nul 2>nul
powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory '%~dp0.' -WindowStyle Hidden -RedirectStandardOutput '%~dp0server.log' -RedirectStandardError '%~dp0server.err.log'"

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
echo 启动成功，正在打开浏览器...
start "" http://localhost:8091/
exit /b 0
