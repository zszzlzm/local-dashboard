// 本地模型监控面板 —— 单文件后端，无第三方依赖
// 用法: node server.js   然后打开 http://localhost:8091/
// 可用环境变量: PORT (默认 8091), EMBED_URL (默认 http://127.0.0.1:8090/)
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const fvBridge = require('./fvsdk-bridge');

const PORT = Number(process.env.PORT || 8091);
const EMBED_URL = process.env.EMBED_URL || 'http://127.0.0.1:8090/';
const HTML_FILE = path.join(__dirname, 'index.html');

// ---------- 工具 ----------
function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: 10000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => resolve(err ? null : stdout));
  });
}

// nvidia-smi 走 cmd 并切 UTF-8 代码页，避免中文进程名乱码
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

// ---------- GPU ----------
const GPU_FIELDS = 'name,utilization.gpu,utilization.memory,memory.used,memory.free,memory.total,temperature.gpu,power.draw,power.max_limit,clocks.current.graphics,clocks.current.memory,fan.speed,driver_version';

async function getGpu() {
  const rows = await smiCsv('gpu', GPU_FIELDS);
  if (!rows.length) return null;
  const r = rows[0];
  return {
    name: r[0],
    utilGpu: num(r[1]), utilMem: num(r[2]),
    memUsed: num(r[3]), memFree: num(r[4]), memTotal: num(r[5]),   // MiB
    temp: num(r[6]),
    powerDraw: num(r[7]), powerMax: num(r[8]),                     // W
    clockGpu: num(r[9]), clockMem: num(r[10]),                     // MHz
    fan: num(r[11]),
    driver: r[12] || null,
  };
}

async function getGpuProcs(pmap) {
  // pmon: 每进程 GPU 利用率(sm%)与显存带宽利用率(mem%)
  // WDDM 下 nvidia-smi 不报单个进程的显存占用量，只能分“活跃 / 空闲”两类
  const out = await run('cmd', ['/c', 'chcp 65001>nul & nvidia-smi pmon -c 1']);
  const active = [], idle = [];
  if (out) {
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
  }
  active.sort((a, b) => (b.sm ?? -1) - (a.sm ?? -1));
  return { active, idle };
}

// ---------- 主块: CPU/内存/磁盘容量/进程 + 磁盘与网络实时速度 (缓存 3 秒) ----------
const PS_SCRIPT = [
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8;",
  "$ErrorActionPreference='SilentlyContinue';",
  "$cpu=(Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average;",
  "$os=Get-CimInstance Win32_OperatingSystem;",
  "$mem=@{total=[long]$os.TotalVisibleMemorySize*1024; free=[long]$os.FreePhysicalMemory*1024};",
  "$disks=@(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { @{device=$_.DeviceID; total=[long]$_.Size; free=[long]$_.FreeSpace} });",
  "$all=Get-Process;",
  "$pmap=@{}; $all | ForEach-Object { $pmap[[string]$_.Id] = $_.ProcessName };",
  "$procs=@($all | Where-Object { $_.MainWindowTitle -or $_.WorkingSet64 -gt 30MB } | Sort-Object WorkingSet64 -Descending | Select-Object -First 15 | ForEach-Object { @{name=$_.ProcessName; pid=$_.Id; mem=[long]($_.WorkingSet64/1MB); cpu=if($_.CPU){[math]::Round($_.CPU,1)}else{0}} });",
  "$diskPerf=@(Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk | Where-Object { $_.Name -ne '_Total' } | ForEach-Object { @{name=$_.Name; busy=$_.PercentDiskTime; resp=[math]::Round($_.AvgDisksecPerTransfer/10000,1); r=[long]$_.DiskReadBytesPersec; w=[long]$_.DiskWriteBytesPersec} });",
  "$netPerf=@(Get-CimInstance Win32_PerfFormattedData_Tcpip_NetworkInterface | Where-Object { $_.Name -notmatch 'Loopback|Pseudo' } | ForEach-Object { @{name=$_.Name; rx=[long]$_.BytesReceivedPersec; tx=[long]$_.BytesSentPersec; bw=[long]$_.CurrentBandwidth} });",
  "$pi=Get-CimInstance Win32_PerfFormattedData_Counters_ProcessorInformation -Filter \"Name='_Total'\";",
  "@{cpuPercent=$cpu; cpuFreq=if($pi){$pi.ProcessorFrequency}else{$null}; mem=$mem; disks=$disks; procs=$procs; pmap=$pmap; diskPerf=$diskPerf; netPerf=$netPerf} | ConvertTo-Json -Compress -Depth 5"
].join(' ');

// ---------- 静态块: 磁盘型号/类型 + 网卡信息 + CPU温度尝试 (缓存 10 分钟) ----------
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

let slowCache = { ts: 0, data: null };
let staticCache = { ts: 0, data: null };
async function getSlow() {
  const now = Date.now();
  if (slowCache.data && now - slowCache.ts < 3000) return slowCache.data;
  const out = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT]);
  if (out) {
    try {
      const data = JSON.parse(out);
      slowCache = { ts: now, data };
      return data;
    } catch { /* fallthrough */ }
  }
  return slowCache.data; // 失败时返回旧缓存
}
async function getStatic() {
  const now = Date.now();
  if (staticCache.data && now - staticCache.ts < 600000) return staticCache.data;
  const out = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_STATIC]);
  if (out) {
    try {
      const data = JSON.parse(out);
      staticCache = { ts: now, data };
      return data;
    } catch { /* fallthrough */ }
  }
  return staticCache.data;
}

// ---------- DeepSeek 用量（官方 API） ----------
// 官方用量页 platform.deepseek.com/usage 返回 CSP: frame-ancestors 'none'，
// 禁止被任何 iframe 内嵌，因此本标签页直接调官方余额 API 原生展示。
// key 只存本机 config.json，且只发给 api.deepseek.com。
const CONFIG_FILE = path.join(__dirname, 'config.json');
const DS_USAGE_URL = 'https://platform.deepseek.com/usage';

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; }
}
function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}
function getDsKey() {
  return (process.env.DEEPSEEK_API_KEY || loadConfig().deepseekApiKey || '').trim();
}

let dsCache = { ts: 0, data: null };
function fetchDsBalance() {
  return new Promise((resolve) => {
    const key = getDsKey();
    if (!key) { resolve({ configured: false }); return; }
    const req = https.get('https://api.deepseek.com/user/balance', {
      headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
      timeout: 8000,
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          let msg = 'HTTP ' + res.statusCode;
          try { const j = JSON.parse(body); if (j.error && j.error.message) msg = j.error.message; } catch {}
          resolve({ configured: true, ok: false, error: msg });
          return;
        }
        try { resolve({ configured: true, ok: true, data: JSON.parse(body) }); }
        catch { resolve({ configured: true, ok: false, error: '响应解析失败' }); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ configured: true, ok: false, error: '请求超时（检查网络）' }); });
    req.on('error', (e) => resolve({ configured: true, ok: false, error: e.message }));
  });
}
async function getDeepseek(force) {
  const now = Date.now();
  if (!force && dsCache.data && now - dsCache.ts < 300000) return dsCache.data; // 缓存 5 分钟
  const r = await fetchDsBalance();
  r.usageUrl = DS_USAGE_URL;
  dsCache = { ts: now, data: r };
  return r;
}

// ---------- HTTP ----------
const server = http.createServer(async (req, res) => {
  const full = req.url || '/';
  const url = full.split('?')[0];
  const json = (obj, code) => {
    res.writeHead(code || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  };

  // DeepSeek 余额（官方 API，带 5 分钟缓存；?refresh=1 强制刷新）
  if (url === '/api/deepseek') {
    const r = await getDeepseek(full.includes('refresh'));
    return json(r);
  }

  // 绑定/更换 DeepSeek API key（只写入本机 config.json）
  if (url === '/api/deepseek-key' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 8192) req.destroy(); });
    req.on('end', async () => {
      let key = '';
      try { key = String((JSON.parse(body) || {}).key || '').trim(); } catch {}
      if (!key.startsWith('sk-') || key.length < 20) {
        return json({ ok: false, error: '无效的 API key（应以 sk- 开头）' }, 400);
      }
      const cfg = loadConfig();
      cfg.deepseekApiKey = key;
      saveConfig(cfg);
      dsCache = { ts: 0, data: null };
      const r = await getDeepseek(true);
      r.saved = true;
      return json(r);
    });
    return;
  }

  if (url === '/' || url === '/index.html') {
    try {
      const html = fs.readFileSync(HTML_FILE);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    } catch (e) {
      res.writeHead(500); res.end('index.html 读取失败: ' + e.message);
    }
    return;
  }

  if (url === '/api/stats') {
    const [gpu, slow, st] = await Promise.all([getGpu(), getSlow(), getStatic()]);
    const gp = await getGpuProcs(slow && slow.pmap);
    const fv = await fvBridge.getFv();  // FrameView SDK: CPU包温/功耗、GPU电压/风扇RPM
    const cpus = os.cpus();

    // 磁盘: 静态型号信息 + 实时性能 合并
    const capByDevice = {};
    for (const d of (slow && slow.disks) || []) capByDevice[d.device] = d;
    const perfByDisk = {};
    for (const p of (slow && slow.diskPerf) || []) {
      const m = String(p.name || '').match(/^\s*(\d+)\s+([A-Z]):/i);
      if (m) perfByDisk[m[1] + ' ' + m[2].toUpperCase() + ':'] = p;
    }
    const diskList = ((st && st.drives) || []).map(d => {
      const cap = capByDevice[d.letter + ':'] || {};
      const perf = perfByDisk[d.disk + ' ' + d.letter + ':'] || {};
      return {
        device: d.letter + ':', model: d.model || null, media: d.media || null, bus: d.bus || null,
        total: cap.total ?? null, free: cap.free ?? null,
        busy: perf.busy ?? null, respMs: perf.resp ?? null,
        readBps: perf.r ?? null, writeBps: perf.w ?? null,
      };
    });

    // 网络: 静态网卡信息 + 实时速度 合并 (按网卡描述匹配)
    const netByDesc = {};
    for (const n of (slow && slow.netPerf) || []) netByDesc[n.name] = n;
    const nets = ((st && st.nics) || []).map(n => {
      const p = netByDesc[n.desc] || {};
      return {
        alias: n.alias || null, desc: n.desc || null, status: n.status || null,
        ip4: n.ip4 || null, ip6: n.ip6 || null,
        linkBps: p.bw || 0, rxBps: p.rx || 0, txBps: p.tx || 0,
      };
    });

    const body = {
      ts: Date.now(),
      embedUrl: EMBED_URL,
      deepseek: { configured: !!getDsKey(), usageUrl: DS_USAGE_URL },
      host: { hostname: os.hostname(), platform: os.platform(), uptime: os.uptime() },
      cpu: {
        percent: slow && slow.cpuPercent != null ? slow.cpuPercent : null,
        // 频率优先用 FrameView（更贴近实际运行频率），退化到 WMI
        freq: (fv && fv.cpuFreq != null) ? fv.cpuFreq : ((slow && slow.cpuFreq != null) ? slow.cpuFreq : null),
        freqSrc: (fv && fv.cpuFreq != null) ? 'FrameView' : ((slow && slow.cpuFreq != null) ? 'WMI' : null),
        // 温度优先用 FrameView 的 CPU 封装温度，退化到 WMI 热区
        temp: (fv && fv.cpuPkgTemp != null) ? fv.cpuPkgTemp : ((st && st.cpuTemp != null) ? st.cpuTemp : null),
        tempSrc: (fv && fv.cpuPkgTemp != null) ? 'FrameView (CPU Package)' : ((st && st.cpuTempSrc) || null),
        power: (fv && fv.cpuPwr != null) ? fv.cpuPwr : null,   // CPU 封装功耗 W
        model: (cpus[0] && cpus[0].model || '').trim(),
        cores: cpus.length,
        loadavg: os.loadavg(),
      },
      mem: slow && slow.mem ? {
        total: slow.mem.total, free: slow.mem.free,
        used: slow.mem.total - slow.mem.free,
      } : { total: os.totalmem(), free: os.freemem() },
      disks: diskList,
      nets,
      procs: (slow && slow.procs) || [],
      gpu, gpuProcs: gp.active, gpuIdle: gp.idle,
      // FrameView SDK 补充值（nvidia-smi 拿不到的）：电压 mV、风扇 RPM、显存频率
      fv: fv ? {
        ok: true, stale: !!fv.stale,
        gpuVoltageMv: fv.gpuVoltageMv ?? null,
        gpuFanRpm: fv.gpuFanRpm ?? null,
        gpuFans: fv.gpuFans ?? null,
        gpuFreqMHz: fv.gpuFreq ?? null,
        gpuMemFreqMHz: fv.gpuMemFreq ?? null,
        gpuTempC: fv.gpuTemp ?? null,
      } : { ok: false, status: fvBridge.status() },
    };
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
    return;
  }

  res.writeHead(404); res.end('not found');
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用。可能面板已经在运行，直接打开 http://localhost:${PORT}/ 即可。`);
  } else {
    console.error(e);
  }
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`监控面板已启动: http://localhost:${PORT}/`);
  console.log(`内嵌模型界面: ${EMBED_URL}`);
});
