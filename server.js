// 本地模型监控面板 —— 单文件后端，无第三方依赖
// 用法: node server.js   然后打开 http://localhost:8091/
// 可用环境变量: PORT (默认 8091), EMBED_URL (默认 http://127.0.0.1:8090/)
//
// 性能架构（优化后）：
//   - 所有周期采集在 sampler.js 后台循环里完成（单飞 + serve-stale）
//   - /api/stats 只做缓存组装，同步返回，不启动任何子进程，响应 <10ms
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const sampler = require('./sampler');
const fvBridge = require('./fvsdk-bridge');

const PORT = Number(process.env.PORT || 8091);
const EMBED_URL = process.env.EMBED_URL || 'http://127.0.0.1:8090/';
const HTML_FILE = path.join(__dirname, 'index.html');

// CPU 型号/核数不会变，启动时取一次
const CPU_INFOS = os.cpus();
const CPU_MODEL = (CPU_INFOS[0] && CPU_INFOS[0].model || '').trim();
const CPU_CORES = CPU_INFOS.length;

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

// ---------- /api/stats 组装（纯同步读缓存） ----------
function buildStats() {
  const c = sampler.cache;
  const fv = c.fv;
  const st = c.static;

  // 磁盘: 静态型号信息 + 实时性能 合并
  const capByDevice = {};
  for (const d of c.disks || []) capByDevice[d.device] = d;
  const perfByDisk = {};
  for (const p of c.diskPerf || []) {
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
  for (const n of c.netPerf || []) netByDesc[n.name] = n;
  const nets = ((st && st.nics) || []).map(n => {
    const p = netByDesc[n.desc] || {};
    return {
      alias: n.alias || null, desc: n.desc || null, status: n.status || null,
      ip4: n.ip4 || null, ip6: n.ip6 || null,
      linkBps: p.bw || 0, rxBps: p.rx || 0, txBps: p.tx || 0,
    };
  });

  return {
    ts: Date.now(),
    embedUrl: EMBED_URL,
    deepseek: { configured: !!getDsKey(), usageUrl: DS_USAGE_URL },
    host: { hostname: os.hostname(), platform: os.platform(), uptime: os.uptime() },
    cpu: {
      percent: c.cpuPercent,                                     // Node os.cpus() 差分，2 秒
      // 频率优先用 FrameView（更贴近实际运行频率），退化到 WMI
      freq: (fv && fv.cpuFreq != null) ? fv.cpuFreq : c.cpuFreq,
      freqSrc: (fv && fv.cpuFreq != null) ? 'FrameView' : (c.cpuFreq != null ? 'WMI' : null),
      // 温度优先用 FrameView 的 CPU 封装温度，退化到 WMI 热区
      temp: (fv && fv.cpuPkgTemp != null) ? fv.cpuPkgTemp : ((st && st.cpuTemp != null) ? st.cpuTemp : null),
      tempSrc: (fv && fv.cpuPkgTemp != null) ? 'FrameView (CPU Package)' : ((st && st.cpuTempSrc) || null),
      power: (fv && fv.cpuPwr != null) ? fv.cpuPwr : null,        // CPU 封装功耗 W
      model: CPU_MODEL,
      cores: CPU_CORES,
      loadavg: os.loadavg(),
    },
    mem: c.mem ? {
      total: c.mem.total, free: c.mem.free,
      used: c.mem.total - c.mem.free,
    } : { total: os.totalmem(), free: os.freemem() },
    disks: diskList,
    nets,
    procs: c.procs || [],
    gpu: c.gpu, gpuProcs: (c.gpuProcs && c.gpuProcs.active) || [], gpuIdle: (c.gpuProcs && c.gpuProcs.idle) || [],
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
    return json(buildStats());   // 纯缓存组装，同步，<10ms
  }

  // 采样器健康状态（各数据源最后成功时间 + 最近错误）
  if (url === '/api/debug') {
    const age = (src) => sampler.cache.ts[src] ? Date.now() - sampler.cache.ts[src] : null;
    const mm = process.memoryUsage();
    return json({
      sources: {
        cpu: age('cpu'), gpu: age('gpu'), gpuProcs: age('gpuProcs'),
        collectorFast: age('collectorFast'), collectorMed: age('collectorMed'),
        fv: age('fv'), static: age('static'),
      },
      collector: sampler.getCollectorStatus(),
      ...sampler.getErrors(),
      mem: {
        rssMB: Math.round(mm.rss / 1048576),
        heapMB: Math.round(mm.heapUsed / 1048576),
        heapTotalMB: Math.round(mm.heapTotal / 1048576),
        uptimeS: Math.round(process.uptime()),
      },
    });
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

sampler.start();
server.listen(PORT, '127.0.0.1', () => {
  console.log(`监控面板已启动: http://localhost:${PORT}/`);
  console.log(`内嵌模型界面: ${EMBED_URL}`);
});
