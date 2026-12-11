// 后台采样器 —— 所有周期性数据采集集中在这里，HTTP 请求只读缓存
// 设计原则：
//   1. 请求路径零进程启动、零阻塞（响应 <10ms）
//   2. CPU% 用 Node os.cpus() tick 差分，替代 1.1 秒的 WMI Win32_Processor 查询
//   3. PowerShell 拆成 3 秒快环（磁盘/网络速度）和 15 秒慢环（进程表/频率/容量），
//      避免每 3 秒背 2.2 秒的全量脚本
//   4. 每个环单飞（busy 时跳过），失败保留旧值（serve-stale），并记录错误供 /api/debug
'use strict';
const os = require('os');
const { execFile } = require('child_process');
const fvBridge = require('./fvsdk-bridge');

// ---------- 基础工具 ----------
function run(cmd, args, timeout) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: timeout || 10000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => resolve(err ? null : stdout));
  });
}

async function smiCsv(kind, fields) {
  const q = kind === 'gpu' ? `--query-gpu=${fields}` : `--query-compute-apps=${fields}`;
  const out = await run('cmd', ['/c', `chcp 65001>nul & nvidia-smi ${q} --format=csv,noheader,nounits`]);
  if (!out) return [];
  return out.split('\n').map(l => l.trim()).filter(Boolean)
    .map(l => l.split(',').map(s => s.trim()));
}

const num = (s) => {
  if (s === undefined || s === null) return null;
  const t = String(s).trim();
  if (!t || t === '[N/A]' || t === 'Not Supported' || t === 'N/A') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};

// ---------- 采样缓存（server.js 只读这里） ----------
const cache = {
  gpu: null,
  gpuProcs: { active: [], idle: [] },
  cpuPercent: null,     // Node os.cpus() 差分
  cpuFreq: null,        // WMI 频率（FrameView 可用时 server 优先用 fv 的）
  mem: null,
  disks: [],            // 容量
  procs: [],            // top15
  pmap: {},
  diskPerf: [],
  netPerf: [],
  static: null,         // 磁盘型号/网卡/CPU温度源
  fv: null,             // FrameView 最近一次结果
  ts: {},               // 各源最后成功时间
  err: {},              // 各源最近一次错误
};

const errors = [];       // 环形错误日志（/api/debug 用）
function logErr(src, e) {
  cache.err[src] = String(e && e.message || e).slice(0, 200);
  errors.push({ t: Date.now(), src, msg: cache.err[src] });
  if (errors.length > 50) errors.shift();
}
function markOk(src) { cache.ts[src] = Date.now(); delete cache.err[src]; }

// ---------- CPU%：os.cpus() tick 差分 ----------
let prevTicks = null;
function sampleCpu() {
  const cpus = os.cpus();
  let idle = 0, total = 0;
  for (const c of cpus) {
    for (const k in c.times) { total += c.times[k]; if (k === 'idle') idle += c.times[k]; }
  }
  if (prevTicks) {
    const dTotal = total - prevTicks.total;
    const dIdle = idle - prevTicks.idle;
    if (dTotal > 0) {
      cache.cpuPercent = Math.max(0, Math.min(100, Math.round((1 - dIdle / dTotal) * 100)));
      markOk('cpu');
    }
  }
  prevTicks = { total, idle };
}

// ---------- GPU ----------
const GPU_FIELDS = 'name,utilization.gpu,utilization.memory,memory.used,memory.free,memory.total,temperature.gpu,power.draw,power.max_limit,clocks.current.graphics,clocks.current.memory,fan.speed,driver_version';

async function sampleGpu() {
  const rows = await smiCsv('gpu', GPU_FIELDS);
  if (!rows.length) throw new Error('nvidia-smi 无输出');
  const r = rows[0];
  cache.gpu = {
    name: r[0],
    utilGpu: num(r[1]), utilMem: num(r[2]),
    memUsed: num(r[3]), memFree: num(r[4]), memTotal: num(r[5]),
    temp: num(r[6]),
    powerDraw: num(r[7]), powerMax: num(r[8]),
    clockGpu: num(r[9]), clockMem: num(r[10]),
    fan: num(r[11]),
    driver: r[12] || null,
  };
  markOk('gpu');
}

async function sampleGpuProcs() {
  const out = await run('cmd', ['/c', 'chcp 65001>nul & nvidia-smi pmon -c 1']);
  if (out === null) throw new Error('pmon 失败');
  const pmap = cache.pmap;
  const active = [], idle = [];
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*\d+\s+(\d+)\s+\S+\s+(\S+)\s+(\S+)\s+\S+\s+\S+\s+\S+\s+\S+\s+(.+?)\s*$/);
    if (!m) continue;
    const sm = m[2] === '-' ? null : num(m[2]);
    const mem = m[3] === '-' ? null : num(m[3]);
    const pid = num(m[1]);
    const name = (pmap && pmap[String(pid)]) || m[4];
    if (sm === null && mem === null) idle.push({ pid, name });
    else active.push({ pid, name, sm, mem });
  }
  active.sort((a, b) => (b.sm ?? -1) - (a.sm ?? -1));
  cache.gpuProcs = { active, idle };
  markOk('gpuProcs');
}

// ---------- PowerShell 快环（3 秒）：磁盘/网络实时速度 + 内存 ----------
const PS_FAST = [
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8;",
  "$ErrorActionPreference='SilentlyContinue';",
  "$os=Get-CimInstance Win32_OperatingSystem;",
  "$mem=@{total=[long]$os.TotalVisibleMemorySize*1024; free=[long]$os.FreePhysicalMemory*1024};",
  "$diskPerf=@(Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk | Where-Object { $_.Name -ne '_Total' } | ForEach-Object { @{name=$_.Name; busy=$_.PercentDiskTime; resp=[math]::Round($_.AvgDisksecPerTransfer/10000,1); r=[long]$_.DiskReadBytesPersec; w=[long]$_.DiskWriteBytesPersec} });",
  "$netPerf=@(Get-CimInstance Win32_PerfFormattedData_Tcpip_NetworkInterface | Where-Object { $_.Name -notmatch 'Loopback|Pseudo' } | ForEach-Object { @{name=$_.Name; rx=[long]$_.BytesReceivedPersec; tx=[long]$_.BytesSentPersec; bw=[long]$_.CurrentBandwidth} });",
  "@{mem=$mem; diskPerf=$diskPerf; netPerf=$netPerf} | ConvertTo-Json -Compress -Depth 5"
].join(' ');

// ---------- PowerShell 慢环（15 秒）：进程表 + pmap + WMI 频率 + 磁盘容量 ----------
const PS_MED = [
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8;",
  "$ErrorActionPreference='SilentlyContinue';",
  "$all=Get-Process;",
  "$pmap=@{}; $all | ForEach-Object { $pmap[[string]$_.Id] = $_.ProcessName };",
  "$procs=@($all | Where-Object { $_.MainWindowTitle -or $_.WorkingSet64 -gt 30MB } | Sort-Object WorkingSet64 -Descending | Select-Object -First 15 | ForEach-Object { @{name=$_.ProcessName; pid=$_.Id; mem=[long]($_.WorkingSet64/1MB); cpu=if($_.CPU){[math]::Round($_.CPU,1)}else{0}} });",
  "$pi=Get-CimInstance Win32_PerfFormattedData_Counters_ProcessorInformation -Filter \"Name='_Total'\";",
  "$disks=@(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { @{device=$_.DeviceID; total=[long]$_.Size; free=[long]$_.FreeSpace} });",
  "@{procs=$procs; pmap=$pmap; cpuFreq=if($pi){$pi.ProcessorFrequency}else{$null}; disks=$disks} | ConvertTo-Json -Compress -Depth 5"
].join(' ');

// ---------- 静态块（10 分钟）：磁盘型号/网卡/CPU 温度源 ----------
const PS_STATIC = [
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8;",
  "$ErrorActionPreference='SilentlyContinue';",
  "$drives=@(Get-Partition | Where-Object DriveLetter | ForEach-Object { $ph=Get-PhysicalDisk -DeviceNumber $_.DiskNumber; @{letter=[string]$_.DriveLetter; disk=[int]$_.DiskNumber; model=$ph.FriendlyName; media=[string]$ph.MediaType; bus=[string]$ph.BusType} });",
  "$nics=@(Get-NetAdapter -Physical | ForEach-Object { $i4=Get-NetIPAddress -InterfaceAlias $_.Name -AddressFamily IPv4 | Where-Object { $_.IPAddress -notmatch '^169' } | Select-Object -First 1; $i6=Get-NetIPAddress -InterfaceAlias $_.Name -AddressFamily IPv6 | Where-Object { $_.IPAddress -notmatch '^fe80' } | Select-Object -First 1; @{desc=$_.InterfaceDescription; alias=$_.Name; status=[string]$_.Status; ip4=$i4.IPAddress; ip6=$i6.IPAddress} });",
  "$temp=$null; $src=$null;",
  "$lh=Get-CimInstance -Namespace Root/LibreHardwareMonitor -ClassName Sensor -ErrorAction SilentlyContinue | Where-Object { $_.SensorType -eq 'Temperature' -and $_.Name -match 'CPU|Core' };",
  "if($lh){ $t=($lh | Measure-Object -Property Value -Average).Average; if($t){ $temp=[math]::Round($t,1); $src='LibreHardwareMonitor' } };",
  "if(-not $temp){ $tz=Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction SilentlyContinue; if($tz){ $t=($tz | Measure-Object -Property CurrentTemperature -Average).Average; if($t){ $temp=[math]::Round(($t-2732)/10,1); $src='WMI热区' } } };",
  "@{drives=$drives; nics=$nics; cpuTemp=$temp; cpuTempSrc=$src} | ConvertTo-Json -Compress -Depth 5"
].join(' ');

async function psJson(script, src) {
  const out = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], 30000);
  if (!out) throw new Error('PowerShell 无输出');
  return JSON.parse(out);
}

// ---------- 单飞循环 ----------
const busy = {};
function loop(name, intervalMs, fn) {
  busy[name] = false;
  const tick = async () => {
    if (busy[name]) return;           // 上一轮没跑完，跳过本轮（单飞）
    busy[name] = true;
    try { await fn(); }
    catch (e) { logErr(name, e); }    // 失败保留旧缓存
    finally { busy[name] = false; }
  };
  setInterval(tick, intervalMs);
  tick(); // 立即跑第一轮
}

function start() {
  // CPU%：Node 原生，零成本，2 秒
  loop('cpu', 2000, async () => { sampleCpu(); });

  // GPU 基础指标：2.5 秒（nvidia-smi 仅 ~60ms）
  loop('gpu', 2500, sampleGpu);

  // GPU 进程：10 秒（pmon 较重，进程级变化慢）
  loop('gpuProcs', 10000, sampleGpuProcs);

  // PS 快环：磁盘/网络速度 + 内存，3 秒（~600ms 后台均摊）
  loop('psFast', 3000, async () => {
    const d = await psJson(PS_FAST, 'psFast');
    if (d.mem) cache.mem = d.mem;
    if (d.diskPerf) cache.diskPerf = d.diskPerf;
    if (d.netPerf) cache.netPerf = d.netPerf;
    markOk('psFast');
  });

  // PS 慢环：进程表/pmap/频率/容量，15 秒
  loop('psMed', 15000, async () => {
    const d = await psJson(PS_MED, 'psMed');
    if (d.procs) cache.procs = d.procs;
    if (d.pmap) cache.pmap = d.pmap;
    if (d.cpuFreq != null) cache.cpuFreq = d.cpuFreq;
    if (d.disks) cache.disks = d.disks;
    markOk('psMed');
  });

  // FrameView 预热：3.5 秒强制采一次，保证请求路径永远命中新缓存
  loop('fv', 3500, async () => {
    const r = await fvBridge.getFv(true);
    if (r && !r.stale) { cache.fv = r; markOk('fv'); }
    else throw new Error(fvBridge.status().error || 'FrameView 无数据');
  });

  // 静态信息：启动时拉一次，之后每 10 分钟检查
  loop('static', 600000, async () => {
    cache.static = await psJson(PS_STATIC, 'static');
    markOk('static');
  });
}

function getErrors() { return { recent: errors.slice(-20), perSource: cache.err }; }

module.exports = { cache, start, getErrors };
