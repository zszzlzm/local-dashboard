@echo off
chcp 65001 >nul
setlocal
echo 正在停止监控面板...
set found=0
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8091" ^| findstr /i "LISTENING"') do (
  taskkill /F /PID %%p >nul 2>nul && echo 已结束进程 PID %%p
  set found=1
)
if "%found%"=="0" echo 面板当前没有在运行。
ping -n 3 127.0.0.1 >nul
