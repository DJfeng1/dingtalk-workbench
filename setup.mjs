/**
 * 首次运行检查：确认钉钉登录态
 * 未登录时自动触发扫码登录，把二维码显示在控制台
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DWS = path.join(ROOT, 'runtime', 'dws.exe');

function log(msg) {
  const dir = path.join(ROOT, 'data', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const line = `[${new Date().toISOString()}] [setup] ${msg}\n`;
  try {
    fs.appendFileSync(path.join(dir, 'setup.log'), line, 'utf8');
  } catch {}
  console.log(line.trim());
}

/** 检查是否已登录 */
export function checkLogin() {
  return new Promise((resolve) => {
    if (!fs.existsSync(DWS)) {
      resolve({ ok: false, reason: 'no_dws' });
      return;
    }
    const p = spawn(DWS, ['auth', 'status', '--format', 'json'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    p.stdout.on('data', (d) => (out += d.toString()));
    p.on('error', () => resolve({ ok: false, reason: 'spawn_error' }));
    p.on('close', (code) => {
      // dws 实际返回 {"authenticated":true,"token_valid":true,...}
      let loggedIn = false;
      let info = {};
      try {
        const j = JSON.parse(out);
        loggedIn = j.authenticated === true && j.token_valid === true;
        info = {
          corpName: j.corp_name,
          userId: j.user_id,
          expiresAt: j.expires_at,
          tokenValid: j.token_valid,
          refreshValid: j.refresh_token_valid,
        };
      } catch {
        loggedIn = /"authenticated"\s*:\s*true/i.test(out);
      }
      resolve({ ok: loggedIn, reason: loggedIn ? 'ok' : 'not_logged_in', info, raw: out.slice(0, 400) });
    });
    setTimeout(() => {
      try {
        p.kill();
      } catch {}
      resolve({ ok: false, reason: 'timeout' });
    }, 15000);
  });
}

/** 触发扫码登录（二维码会显示在终端） */
export function startLogin() {
  if (!fs.existsSync(DWS)) {
    log('未找到内置 dws.exe，无法登录');
    return null;
  }
  log('启动钉钉扫码登录，请用钉钉扫描终端里的二维码…');
  const p = spawn(DWS, ['auth', 'login'], {
    windowsHide: false,
    stdio: 'inherit',
  });
  return p;
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}`) {
  const r = await checkLogin();
  if (r.ok) {
    console.log(`✓ 已登录：${r.info?.corpName || ''} / ${r.info?.userId || ''}`);
  } else {
    console.log(`✗ 未登录（${r.reason}）`);
    if (r.reason === 'no_dws') console.log('  未找到内置 dws.exe');
    else console.log('  请运行：runtime\\dws.exe auth login 扫码登录');
  }
}
