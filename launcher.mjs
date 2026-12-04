/**
 * 安装版 / 离线版启动器（单入口）
 *
 * 职责：
 *  1. 用内置 Node 启动服务
 *  2. 等就绪后打开桌面窗口
 *  3. 关闭窗口时清理所有子进程
 *
 * 同事双击桌面图标即走这里，无需任何外部依赖。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { checkLogin } from './src/login.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = 17653;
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

function ping(url, timeoutMs = 1500) {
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

const children = [];

async function startServer() {
  if (await ping(`${BASE}/api/health`, 1500)) {
    log('[服务] 已在运行，直接打开窗口');
    return null;
  }

  log('[服务] 启动工作台服务…');
  const p = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'src', 'index.mjs')], {
    cwd: ROOT,
    windowsHide: true,
    stdio: 'ignore',
  });
  children.push(p);

  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if (await ping(`${BASE}/api/health`, 1200)) {
      log('[服务] 就绪');
      return p;
    }
  }
  log('[服务] 启动超时');
  return p;
}

function openWindow() {
  const browser = findBrowser();
  if (!browser) {
    log('[窗口] 未找到 Edge/Chrome，请手动打开 ' + BASE);
    return null;
  }

  const profile = path.join(ROOT, 'data', 'app-profile');
  fs.mkdirSync(profile, { recursive: true });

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
    ],
    { stdio: 'ignore', windowsHide: false }
  );
  return win;
}

function cleanup() {
  for (const c of children) {
    try {
      if (c && !c.killed) c.kill();
    } catch {}
  }
}

async function main() {
  log('=== 钉钉智能工作台启动 ===');
  log(`安装目录: ${ROOT}`);

  // 首次运行：确认钉钉登录态
  const login = await checkLogin();
  if (login.ok) {
    log(`[登录] 已登录：${login.info?.corpName || ''} / ${login.info?.userName || login.info?.userId || ''}`);
  } else if (login.reason === 'no_dws') {
    log('[登录] 未找到内置 dws，消息采集不可用');
  } else {
    // 不再在终端里走 loopback 登录（同事机器端口回调容易失败）
    // 改为提示用户在工作台界面里用「设备流」登录
    log('[登录] 未登录钉钉。启动后请在界面点「立即登录」，用手机钉钉确认授权码。');
  }

  await startServer();

  const win = openWindow();

  if (win) {
    win.on('exit', () => {
      log('[窗口] 已关闭，清理进程');
      cleanup();
      setTimeout(() => process.exit(0), 300);
    });
  } else {
    log('窗口未打开，服务保持运行。关闭本程序即可停止。');
  }

  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
}

process.on('uncaughtException', (e) => log('[未捕获] ' + e.message));
process.on('unhandledRejection', (e) => log('[未处理] ' + String(e)));

main().catch((e) => {
  log('[致命] ' + (e?.message || e));
  process.exit(1);
});
