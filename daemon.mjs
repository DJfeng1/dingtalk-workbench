/**
 * 后台守护进程：静默运行工作台，不打开窗口
 * 适合开机自启、后台常驻采集
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)));
const PORT = 17653;

function ping() {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${PORT}/api/health`, { timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  if (await ping()) {
    console.log('[daemon] 服务已在运行');
    process.exit(0);
  }

  const logDir = path.join(ROOT, 'data', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const out = fs.openSync(path.join(logDir, 'daemon.out.log'), 'a');
  const err = fs.openSync(path.join(logDir, 'daemon.err.log'), 'a');

  const child = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'src', 'index.mjs')], {
    cwd: ROOT,
    stdio: ['ignore', out, err],
    detached: true,
    windowsHide: true,
  });
  child.unref();

  console.log(`[daemon] 已在后台启动 (pid=${child.pid})`);

  for (let i = 0; i < 40; i++) {
    await sleep(500);
    if (await ping()) {
      console.log('[daemon] 服务就绪 http://127.0.0.1:' + PORT);
      process.exit(0);
    }
  }
  console.error('[daemon] 启动超时，请查看 data/logs/daemon.err.log');
  process.exit(1);
})();
