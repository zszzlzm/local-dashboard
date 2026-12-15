// 常驻采集器桥接 —— 拉起 collector.exe，按行解析 stdout 的 JSON 并回调
// collector.exe 自己带 5 秒快环 / 30 秒慢环定时器；异常退出后由 sampler 看门狗冷却重启
// 依赖：同目录 collector.exe（由 collector.cs 用系统自带 csc.exe 编译）
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const EXE = path.join(__dirname, 'collector.exe');
const RESTART_COOL = 10000; // 子进程异常退出后的冷却时间

let child = null;
let buffer = '';
let handlers = null;   // { onFast, onMed }
let lastError = null;
let coolUntil = 0;

function start() {
  if (child) return;
  if (Date.now() < coolUntil) return;
  if (!fs.existsSync(EXE)) { lastError = 'collector.exe 不存在'; return; }

  try {
    child = spawn(EXE, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    lastError = 'spawn 失败: ' + e.message;
    child = null; coolUntil = Date.now() + RESTART_COOL;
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
      lastError = null;   // 收到有效数据即视为恢复正常
      try {
        if (obj.t === 'fast' && handlers && handlers.onFast) handlers.onFast(obj);
        else if (obj.t === 'med' && handlers && handlers.onMed) handlers.onMed(obj);
      } catch (e) { lastError = '处理采样失败: ' + e.message; }
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { lastError = String(d).trim().slice(0, 300); });

  child.on('error', (e) => { lastError = '子进程错误: ' + e.message; });

  child.on('exit', (code) => {
    child = null; buffer = '';
    if (code) lastError = 'collector.exe 退出码 ' + code;
    coolUntil = Date.now() + RESTART_COOL;
  });
}

function startWithHandlers(h) {
  handlers = h;
  start();
}

// 看门狗调用：子进程挂掉且在冷却期外则重新拉起
function ensure() {
  if (!child) start();
}

function status() {
  return { running: !!child, error: lastError };
}

function shutdown() {
  if (child) {
    try { child.stdin.end(); } catch {}
    try { child.kill(); } catch {}
    child = null;
  }
}

process.on('exit', shutdown);
process.on('SIGINT', () => { shutdown(); process.exit(0); });

module.exports = { startWithHandlers, ensure, status, shutdown, EXE };
