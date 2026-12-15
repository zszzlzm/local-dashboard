# 本地模型监控面板

把「任务管理器 + nvidia-smi + 8090 模型界面」汇总到一个网页里，只开一个页面就够。

## 使用

双击 **`启动面板.bat`** → 自动后台启动并打开 **http://localhost:8091/**

打开方式默认是**轻量窗口**（Chrome/Edge 应用模式 + 独立干净配置，无扩展无会话恢复）：
实测同一页面内存占用 **~340-400MB / 6 进程**，对比 Chrome 普通窗口（带扩展、会话恢复）**~930MB / 12 进程**；关窗后零残留。
专用配置目录在 `%LocalAppData%\local-dashboard\`，与你日常浏览器互不干扰，想换回普通窗口把 bat 里 `:openpanel` 段的 `--app=` 参数去掉即可。

- 服务在**后台运行，没有黑窗口**，关掉任何窗口都不影响它。
- 想停止：双击 **`停止面板.bat`**（按端口精确结束，不会误杀其它 node 程序）。
- 重复双击 `启动面板.bat` 不会起多个实例：检测到已在运行就直接开浏览器。

页面顶部三个标签：

- **系统监控**：GPU（利用率/显存/温度/功耗/频率/风扇/**电压/转速**）、正在使用 GPU 的进程、CPU（含**封装温度/功耗**）、内存、**磁盘（型号/类型/活动时间/响应时间/读写速度曲线）**、**网络（收发速度曲线/链路速度/IPv4/IPv6）**、进程前 15。每 2 秒刷新。
- **模型界面 (8090)**：内嵌 http://127.0.0.1:8090/ ，不用再单独开那个页面。
- **DeepSeek 用量**：直接调官方余额接口显示账户余额/赠送/充值明细（首次使用需在页面里粘贴一次 API key）。官方用量页本身设了 `frame-ancestors 'none'` 禁止被内嵌，所以这里用原生卡片展示，另配「打开用量详情页」按钮新窗口查看完整图表。

### 数据来源

| 数据 | 来源 |
|---|---|
| GPU 利用率/显存/温度/功耗/驱动 | 英伟达 `nvidia-smi`（驱动自带 CLI） |
| **GPU 核心电压、风扇转速(RPM)、CPU 封装温度/功耗** | **英伟达 FrameView SDK**（`C:\Program Files\NVIDIA Corporation\FrameViewSDK`，NVIDIA App 内置的同一套组件；本面板通过自带的 `fvsdk.exe` 读取） |
| CPU 使用率/型号、内存、磁盘容量/速度/型号、网卡速度/IP、进程 | 常驻 `collector.exe`（系统性能计数器/原生 API）+ 10 分钟一次 PowerShell（磁盘型号/网卡/IP） |
| DeepSeek 账户余额 | DeepSeek 官方接口 `api.deepseek.com/user/balance`（需自备 API key，存本机 `config.json`，仅本机可见） |

### 关于 FrameView SDK

`nvidia-smi` **不提供**电压，风扇只有百分比；Windows 自带的 WMI 在这台机器上也暴露不了 CPU 温度/功耗。
但 NVIDIA App 能做到，因为它自带的 **FrameView** 组件（`FvSvc` / `FvKMDSvc` 两个服务）直接读硬件传感器。

本面板直接调用这套已装好的 SDK，**不需要安装任何额外软件**：

- `fvsdk.cs` —— 读取器源码（仅用 Windows 自带 .NET Framework，无第三方依赖）
- `fvsdk.exe` —— 编译产物；`启动面板.bat` 发现它缺失时会用系统自带 `csc.exe` 自动重建
- `fvsdk-bridge.js` —— 常驻一个 `fvsdk.exe --serve` 子进程，每次轮询发一行请求取一次采样

拿到的额外数据：**CPU 封装温度、CPU 封装功耗(W)、CPU 实时频率、GPU 核心电压(mV)、GPU 风扇转速(RPM)**。
若 SDK 不可用（比如 FrameView 被卸载），这些位置显示「不可用」，其余功能不受影响。

> 手动重建：`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe -nologo -target:exe -platform:x64 -out:fvsdk.exe fvsdk.cs`
> 自检：`fvsdk.exe --once` 会输出一行 JSON。

### 常驻采集器 collector.exe

原先每 3 秒 / 15 秒各 spawn 一次 PowerShell（每次背 70-90MB 基线），现在改为一个常驻的 `collector.exe`：

- `collector.cs` —— 采集器源码（只用系统自带 .NET Framework，无第三方依赖）
- `collector.exe` —— 编译产物；`启动面板.bat` 发现它缺失时自动重建
- `collector-bridge.js` —— Node 拉起的子进程桥接，按行解析 stdout JSON；异常退出后冷却 10 秒自动重启

采集内容：内存、磁盘速度/响应时间、网络速度（5 秒快环）；进程表/pmap、CPU 频率、磁盘容量（30 秒慢环）。
全走 PerformanceCounter / 原生 API，不跑 WMI 查询、不 spawn 子进程。
静态信息（磁盘型号/网卡/IP/CPU 温度兜底）仍由 PowerShell 每 10 分钟查一次。

> 手动重建：`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe -nologo -codepage:65001 -target:exe -platform:x64 -out:collector.exe collector.cs`
> 自检：`collector.exe --once` 会输出 fast/med 两行 JSON。

## 可选参数（环境变量）

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | 8091 | 面板端口 |
| `EMBED_URL` | http://127.0.0.1:8090/ | 「模型界面」标签内嵌的地址 |

例如模型服务换成 8188：

```bat
set EMBED_URL=http://127.0.0.1:8188/ && node server.js
```

## 性能架构

后端分两层，**采集与请求解耦**：

- **`sampler.js`（后台采样环）**：所有周期采集集中在这里，每个环单飞（上一轮没跑完自动跳过）、失败保留旧值（serve-stale）：
  - CPU% 用 Node `os.cpus()` tick 差分（2 秒），**替代了 1.1 秒的 WMI `Win32_Processor` 查询**
  - GPU 基础指标 4 秒（nvidia-smi 仅 ~60ms）；GPU 进程表 20 秒（pmon 较重）
  - 常驻 `collector.exe`：5 秒快环（内存/磁盘/网络速度）+ 30 秒慢环（进程表/频率/容量）
  - FrameView 强制采样 5 秒；静态信息（磁盘型号/网卡）10 分钟
  - 后台栈内存：node ~64MB（`--max-old-space-size=48` 封顶）+ collector ~25MB + fvsdk ~26MB，且**不再有 PowerShell 瞬态峰值**
- **`server.js`（HTTP 层）**：`/api/stats` 纯同步读缓存组装，**不启动任何子进程，响应 ~1ms**（优化前缓存未命中要 2.4 秒）

前端配套优化：页面切到后台时暂停轮询，回到前台立即拉一次；在飞请求去重。

自检接口：`http://localhost:8091/api/debug` 可看各数据源年龄（ms）、最近错误、node 内存。

## 排错

**页面状态栏显示「后端未连接，正在重试…」**

说明浏览器页面还在、但后端进程没在跑（比如启动面板的黑窗口被关了，或 node 报错退出）。
页面每 2 秒会重试一次，**后端一恢复就会自动连上**；如果一直连不上：

1. 双击 `停止面板.bat`（清掉残留实例）
2. 双击 `启动面板.bat`
3. 回到浏览器页面等 2 秒，一般不用刷新。

**启动失败**

`启动面板.bat` 会等到端口就绪才打开浏览器；失败时会把 `server.err.log` / `server.log` 的内容直接打印在窗口里并停住（不会一闪而过）。常见原因：

- 端口被占用 → 用 `停止面板.bat`，或设 `PORT` 换端口
- 杀软拦截 node 后台启动
- 找不到 node → 检查 PATH 里有没有 node

## 开机自启（可选）

`Win+R` → `shell:startup` → 把 `启动面板.bat` 的**快捷方式**放进去。
（快捷方式放哪都行，bat 内部用 `%~dp0` 定位自己所在目录，移动文件夹后快捷方式需要重建。）

## 说明

- 纯 Node.js（后端/前端）无第三方依赖；GPU 基础数据来自 `nvidia-smi`，传感器细节来自已安装的 NVIDIA FrameView SDK，内存/磁盘/网络/进程来自常驻 C# 采集器 `collector.exe`，静态硬件信息来自 PowerShell。
- 所有硬件/系统数据只在本机流转；唯一的例外是「DeepSeek 用量」标签，它用你自己的 API key 调 DeepSeek 官方余额接口（不绑定 key 就完全不发起外部请求）。key 明文存在本目录 `config.json`，分享/备份文件夹时注意。
- WDDM 驱动模式下 `nvidia-smi` 不提供**单进程显存**，所以进程级只有利用率，显存只有总量；「挂着 GPU 上下文但空闲」的进程会单独用小字列出（你的模型进程空闲时属于这一类）。
- 关掉面板不影响 8090 的模型服务。
