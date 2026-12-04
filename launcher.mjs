/**
 * 安装版 / 离线版启动器（单入口）
 *
 * 职责：
 *  1. 确保后台服务在运行（独立进程，不随本启动器/窗口退出而停止）
 *  2. 打开桌面窗口指向它
 *  3. 本启动器本身可以立即退出
 *
 * 为什么服务要独立常驻：
 *  工作台需要持续监听钉钉消息。原来"窗口一关就杀服务"会导致
 *  ① 关窗即停止采集 ② Edge 把新启动请求转交给已有实例并立刻退出时，
 *  被误判为"窗口已关闭"而杀掉服务，用户看到 ERR_CONNECTION_REFUSED。
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.DTW_PORT || 17653);
const BASE = `http://127.0.0.1:${PORT}`;

const logDir = path.join(ROOT, 'data', 'logs');
fs.mkdirSync(logDir, { recursive: true });
const logFile = path.join(logDir, 'launcher.log');

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(logFile, line, 'utf8');
  } catch {}
  process.stdout.write(line);
}

function ping(url, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

/** 端口是否被占用（用于判断是否有僵死进程占着端口但服务不健康） */
function portBusy(port) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: '127.0.0.1', port, timeout: 800 });
    s.on('connect', () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
    s.on('timeout', () => { s.destroy(); resolve(false); });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBrowser() {
  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env['ProgramFiles'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env['ProgramFiles'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c)) return c;
    } catch {}
  }
  return null;
}

/** 查找所有使用指定 profile 的浏览器进程 PID */
function findProfileProcs(profile) {
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command',
        `Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${profile.replace(/\\/g, '\\\\')}*' } | Select-Object -ExpandProperty ProcessId`],
      { encoding: 'utf8', timeout: 15000, windowsHide: true }
    );
    return out.split(/\r?\n/).map((x) => x.trim()).filter((x) => /^\d+$/.test(x));
  } catch {
    return [];
  }
}

/** 清理残留 profile 占用：只结束真正占着 profile 的浏览器进程 */
function clearStaleProfile(profile) {
  const pids = findProfileProcs(profile);
  if (!pids.length) return 0;
  log(`[窗口] 清理残留窗口进程 ${pids.length} 个`);
  for (const pid of pids) {
    try {
      execFileSync('taskkill', ['/PID', pid, '/F', '/T'], { stdio: 'ignore', timeout: 10000, windowsHide: true });
    } catch {}
  }
  // 清掉锁文件
  for (const f of ['lockfile', 'SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try {
      const p = path.join(profile, f);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {}
  }
  return pids.length;
}

/** 确保服务在跑；返回 true 表示可用 */
async function ensureServer() {
  if (await ping(`${BASE}/api/health`, 1500)) {
    log('[服务] 已在运行');
    return true;
  }

  // 端口被占但不健康：清掉占端口的旧 node 进程
  if (await portBusy(PORT)) {
    log('[服务] 端口被占但服务不健康，清理旧进程');
    try {
      execFileSync('powershell.exe', ['-NoProfile', '-Command',
        `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*${ROOT.replace(/\\/g, '\\\\')}*src*index.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`],
        { stdio: 'ignore', timeout: 15000, windowsHide: true });
    } catch {}
    await sleep(1200);
  }

  log('[服务] 启动工作台服务…');
  const out = fs.openSync(path.join(logDir, 'server.log'), 'a');
  const p = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'src', 'index.mjs')], {
    cwd: ROOT,
    windowsHide: true,
    // 关键：detached + unref，让服务脱离启动器独立存活
    detached: true,
    stdio: ['ignore', out, out],
  });
  p.unref();

  for (let i = 0; i < 40; i++) {
    await sleep(500);
    if (await ping(`${BASE}/api/health`, 1200)) {
      log('[服务] 就绪（独立进程，pid=' + p.pid + '）');
      return true;
    }
  }
  log('[服务] 启动超时');
  return false;
}

function openWindow() {
  const browser = findBrowser();
  if (!browser) {
    log('[窗口] 未找到 Edge/Chrome，请手动打开 ' + BASE);
    return false;
  }

  const profile = path.join(ROOT, 'data', 'app-profile');
  fs.mkdirSync(profile, { recursive: true });

  // 先清掉占着 profile 的残留进程，否则新窗口会被转交给它们并立即退出
  clearStaleProfile(profile);

  log('[窗口] 打开工作台窗口');
  const win = spawn(
    browser,
    [
      `--app=${BASE}`,
      `--user-data-dir=${profile}`,
      '--window-size=1500,950',
      '--window-position=80,40',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate,MediaRouter',
      // 关掉后台常驻，避免窗口关闭后残留进程再次占住 profile
      '--disable-background-mode',
      '--disable-backgrounding-occluded-windows',
    ],
    { stdio: 'ignore', detached: true, windowsHide: false }
  );
  win.unref();
  return true;
}

async function main() {
  log('=== 钉钉智能工作台启动 ===');
  log(`安装目录: ${ROOT}`);

  const ok = await ensureServer();
  if (!ok) {
    log('[致命] 服务未能启动，请查看 data/logs/server.log');
    process.exit(1);
  }

  openWindow();
  log('[完成] 启动器退出，服务继续在后台运行');
  // 启动器立即退出，不再等待窗口（窗口关闭与否都不影响服务）
  setTimeout(() => process.exit(0), 300);
}

process.on('uncaughtException', (e) => log('[未捕获] ' + e.message));
process.on('unhandledRejection', (e) => log('[未处理] ' + String(e)));

main().catch((e) => {
  log('[致命] ' + (e?.message || e));
  process.exit(1);
});
