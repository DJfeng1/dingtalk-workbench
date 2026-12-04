/**
 * 桌面窗口启动器
 * 用 Edge 的 --app 模式把工作台包成一个独立桌面窗口（无地址栏、无标签页）
 * 同时负责：启动后端服务 → 等待就绪 → 打开窗口 → 退出时清理
 */
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)));
const PORT = 17653;
const URL_BASE = `http://127.0.0.1:${PORT}`;

const EDGE_PATHS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

function findBrowser() {
  for (const p of EDGE_PATHS) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function ping() {
  return new Promise((resolve) => {
    const req = http.get(`${URL_BASE}/api/health`, { timeout: 1500 }, (res) => {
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

async function main() {
  let serverProc = null;

  // 1) 若服务已在跑，直接开窗口
  const already = await ping();
  if (!already) {
    console.log('[desktop] 启动后端服务…');
    serverProc = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'src', 'index.mjs')], {
      cwd: ROOT,
      stdio: 'inherit',
      windowsHide: true,
    });

    let ready = false;
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      if (await ping()) {
        ready = true;
        break;
      }
    }
    if (!ready) {
      console.error('[desktop] 后端启动超时');
      process.exit(1);
    }
  } else {
    console.log('[desktop] 检测到服务已在运行，直接打开窗口');
  }

  // 2) 打开桌面窗口
  const browser = findBrowser();
  if (!browser) {
    console.error('[desktop] 未找到 Edge/Chrome，请手动打开', URL_BASE);
    return;
  }

  const userDataDir = path.join(ROOT, 'data', 'app-profile');
  fs.mkdirSync(userDataDir, { recursive: true });

  const win = spawn(
    browser,
    [
      `--app=${URL_BASE}`,
      `--user-data-dir=${userDataDir}`,
      '--window-size=1500,950',
      '--window-position=80,40',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=Translate,MediaRouter',
      '--app-auto-launched',
    ],
    { detached: false, stdio: 'ignore', windowsHide: false }
  );

  console.log('[desktop] 窗口已打开');

  // 3) 窗口关闭时，如果服务是本进程拉起的，一并关闭
  win.on('exit', () => {
    if (serverProc && !serverProc.killed) {
      console.log('[desktop] 窗口已关闭，停止服务');
      try {
        serverProc.kill();
      } catch {}
    }
    setTimeout(() => process.exit(0), 300);
  });

  process.on('SIGINT', () => {
    try {
      win.kill();
    } catch {}
    try {
      serverProc?.kill();
    } catch {}
    process.exit(0);
  });
}

main().catch((e) => {
  console.error('[desktop]', e);
  process.exit(1);
});
