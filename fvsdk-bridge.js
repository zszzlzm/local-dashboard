// FrameView SDK 桥接 —— 常驻 fvsdk.exe --serve 子进程，按需拉取一次采样
// 依赖：同目录的 fvsdk.exe（由 fvsdk.cs 用系统自带 csc.exe 编译）
// 若 exe 不存在或 SDK 不可用，所有接口返回 null，面板其它功能不受影响。
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const EXE = path.join(__dirname, 'fvsdk.exe');
const REQ_TIMEOUT = 4000;   // 单次采样超时
const RESTART_COOL = 15000; // 子进程异常退出后的冷却时间

let child = null;
let buffer = '';
let pending = null;       // { resolve, timer }
let last = null;          // 最近一次成功结果
let lastAt = 0;
let coolUntil = 0;
let starting = false;
let lastError = null;

function start() {
  if (starting) return;
  if (Date.now() < coolUntil) return;
  if (child) return;
  if (!fs.existsSync(EXE)) { lastError = 'fvsdk.exe 不存在'; return; }

  starting = true;
  try {
    child = spawn(EXE, ['--serve'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    lastError = 'spawn 失败: ' + e.message;
    child = null; starting = false; coolUntil = Date.now() + RESTART_COOL;
    return;
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let obj = null;
      try { obj = JSON.parse(line); } catch { continue; }
      if (pending) {
        clearTimeout(pending.timer);
        const p = pending; pending = null;
        p.resolve(obj);
      }
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { lastError = String(d).trim().slice(0, 300); });

  child.on('error', (e) => {
    lastError = '子进程错误: ' + e.message;
  });

  child.on('exit', () => {
    child = null; starting = false; buffer = '';
    if (pending) {
      clearTimeout(pending.timer);
      const p = pending; pending = null;
      p.resolve(null);
    }
    coolUntil = Date.now() + RESTART_COOL;
  });

  starting = false;
}

function ask() {
  return new Promise((resolve) => {
    start();
    if (!child || !child.stdin.writable) { resolve(null); return; }
    if (pending) { resolve(null); return; } // 上一个还没回来，跳过本次
    const timer = setTimeout(() => {
      if (pending) { pending = null; resolve(null); }
    }, REQ_TIMEOUT);
    pending = { resolve, timer };
    try { child.stdin.write('S\n'); } catch { clearTimeout(timer); pending = null; resolve(null); }
  });
}

// 供 sampler.js 调用：返回最近一次可用的 FrameView 指标（可能为 null）
// force=true 时跳过内部缓存强制采新样（采样环用；普通读取用缓存）
async function getFv(force) {
  const fresh = !force && last && (Date.now() - lastAt) < 4000;
  if (fresh) return last;

  const obj = await ask();
  if (obj && obj.ok) {
    last = obj;
    lastAt = Date.now();
    lastError = null;
    return obj;
  }
  if (obj && !obj.ok) lastError = obj.error || '未知错误';
  // 失败时退回旧数据（标记 stale），没有旧数据则 null
  if (last) { last.stale = true; return last; }
  return null;
}

function status() {
  return { running: !!child, hasData: !!last, ageMs: last ? Date.now() - lastAt : null, error: lastError };
}

function shutdown() {
  if (child) { try { child.stdin.write('Q\n'); } catch {} try { child.kill(); } catch {} child = null; }
}

process.on('exit', shutdown);
process.on('SIGINT', () => { shutdown(); process.exit(0); });

module.exports = { getFv, status, shutdown, EXE };
