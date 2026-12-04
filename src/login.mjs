/**
 * 钉钉登录模块
 *
 * 两种登录方式：
 *  - loopback（dws 默认）：起本地 127.0.0.1 端口收回调
 *    问题：端口被占/防火墙拦截/终端与浏览器不同机 → 登录失败
 *  - device（设备流）：终端显示授权码，手机钉钉确认
 *    优点：不监听本地端口，只访问 login.dingtalk.com，最稳
 *
 * 本项目默认走 device 设备流，并把授权码推给前端展示。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { resolveDwsPath } from './config.mjs';

// login.mjs 位于 src/ 子目录，安装根目录是上一级
const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(SRC_DIR);

export const loginBus = new EventEmitter();

/** 当前登录流程状态 */
const state = {
  running: false,
  stage: 'idle', // idle | requesting | waiting | success | failed
  userCode: '',
  verifyUrl: '',
  error: '',
  permissionDenied: false, // 组织未开放 CLI 数据权限
  profile: null,
  startedAt: null,
};

export function getLoginState() {
  return { ...state };
}

function resolveDws() {
  // 复用 config.mjs 的统一解析逻辑，避免两处实现不一致
  return resolveDwsPath();
}

/**
 * dws 的网络库不接受 NO_PROXY 里带 "/"（CIDR）或方括号（IPv6）的条目，
 * 遇到会以退出码 3 报 "network: invalid NO_PROXY entry"，导致假性未登录。
 * 所有 dws 子进程都传这份清理过的环境，双保险（index.mjs 也会全局清理）。
 */
function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of ['NO_PROXY', 'no_proxy']) {
    const val = env[key];
    if (!val) continue;
    const kept = val.split(',').map((s) => s.trim())
      .filter((s) => s && !s.includes('/') && !s.startsWith('['));
    env[key] = kept.join(',');
  }
  return env;
}

/**
 * 检查登录态
 *
 * 关键：区分「真未登录」和「检测失败」
 *  - authenticated=true 就算已登录，即使 token_valid=false
 *    （token 过期但 refresh token 有效时 dws 会自动刷新，仍能正常收消息）
 *  - 检测过程出错（超时/解析失败）不能判定为未登录，否则会误报
 *  - 带缓存，避免每次健康检查都起子进程
 */
let cachedStatus = null;
let cachedAt = 0;
const CACHE_TTL = 60 * 1000; // 60 秒缓存

export function checkLogin({ force = false } = {}) {
  // 缓存命中
  if (!force && cachedStatus && Date.now() - cachedAt < CACHE_TTL) {
    return Promise.resolve(cachedStatus);
  }

  return new Promise((resolve) => {
    const dws = resolveDws();
    if (!dws) {
      const r = { ok: false, reason: 'no_dws', error: '未找到 dws.exe' };
      cachedStatus = r;
      cachedAt = Date.now();
      return resolve(r);
    }

    const p = spawn(dws, ['auth', 'status', '--format', 'json'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cleanEnv(),
    });

    let out = '';
    let settled = false;

    const finish = (r) => {
      if (settled) return;
      settled = true;
      // 只有明确的「未登录」才缓存，检测失败不缓存（下次重试）
      if (r.reason === 'ok' || r.reason === 'not_logged_in') {
        cachedStatus = r;
        cachedAt = Date.now();
      }
      resolve(r);
    };

    p.stdout.on('data', (d) => (out += d.toString()));
    p.stderr.on('data', (d) => (out += d.toString()));

    p.on('error', (e) => {
      finish({ ok: false, reason: 'spawn_error', error: String(e.message || e) });
    });

    p.on('close', () => {
      try {
        const start = out.indexOf('{');
        if (start < 0) throw new Error('no json');
        const j = JSON.parse(out.slice(start));

        // authenticated=true 即视为已登录；token 过期由 dws 自动刷新
        const authed = j.authenticated === true;
        const ok = authed;

        finish({
          ok,
          reason: ok ? 'ok' : 'not_logged_in',
          info: {
            corpName: j.corp_name,
            userName: j.user_name,
            userId: j.user_id,
            expiresAt: j.expires_at,
            tokenValid: j.token_valid === true,
            refreshValid: j.refresh_token_valid === true,
          },
        });
      } catch (e) {
        // 解析失败 ≠ 未登录，标记为检测失败
        finish({
          ok: false,
          reason: 'check_failed',
          error: '无法解析 dws 返回结果',
          raw: out.slice(0, 300),
        });
      }
    });

    // 15 秒超时（检测失败，不判定未登录）
    setTimeout(() => {
      if (settled) return;
      try {
        p.kill();
      } catch {}
      finish({ ok: false, reason: 'check_failed', error: '检测超时' });
    }, 15000);
  });
}

/**
 * 启动时清理卡死的登录锁
 *
 * 卸载重装不会清理 ~/.dws/events 下的锁文件，
 * 残留的 bus.lock / personal_subscription_attempts.lock 会让登录一直卡住。
 * 这里在服务启动时自动清理一次。
 */
export function cleanupStaleLocks() {
  try {
    const home = process.env.USERPROFILE || process.env.HOME || '';
    const eventsDir = path.join(home, '.dws', 'events');
    if (!fs.existsSync(eventsDir)) return { cleaned: 0 };

    let cleaned = 0;

    const walk = (dir) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          walk(p);
        } else if (/^(bus\.lock|bus\.meta|personal_subscriptions\.lock|personal_subscription_attempts\.lock)$/.test(e.name)) {
          // 只清理超过 2 分钟没更新的锁（避免误删正在用的）
          try {
            const st = fs.statSync(p);
            if (Date.now() - st.mtimeMs > 2 * 60 * 1000) {
              fs.unlinkSync(p);
              cleaned++;
            }
          } catch {}
        }
      }
    };

    walk(eventsDir);
    return { cleaned };
  } catch {
    return { cleaned: 0 };
  }
}

/** 登录成功后清缓存，让下次检测拿到最新状态 */
export function invalidateLoginCache() {
  cachedStatus = null;
  cachedAt = 0;
}

/** 当前登录子进程（用于强制终止） */
let currentProc = null;
let loginWatchdog = null;

/** 强制重置登录状态（用户点「重新登录」或流程卡死时调用） */
export function resetLoginState() {
  // 杀掉残留子进程
  if (currentProc && !currentProc.killed) {
    try {
      currentProc.kill();
    } catch {}
  }
  currentProc = null;

  if (loginWatchdog) {
    clearTimeout(loginWatchdog);
    loginWatchdog = null;
  }

  Object.assign(state, {
    running: false,
    stage: 'idle',
    userCode: '',
    verifyUrl: '',
    error: '',
    permissionDenied: false,
    startedAt: null,
  });
  loginBus.emit('state', getLoginState());
  return getLoginState();
}

/**
 * 用设备流登录
 * 解析 dws 输出里的授权码和链接，推给前端
 */
export function loginWithDevice({ onCode, onSuccess, onError } = {}) {
  if (state.running) {
    // 超过 5 分钟还在跑，判定为卡死，自动重置
    const age = Date.now() - (state.startedAt || 0);
    if (age > 5 * 60 * 1000) {
      console.warn('[login] 上次登录流程卡死超过 5 分钟，自动重置');
      resetLoginState();
    } else {
      // 还在正常进行中，但如果已经拿到授权码，就返回当前状态而不是报错
      if (state.userCode) {
        return { ok: true, already: true, state: getLoginState() };
      }
      return {
        ok: false,
        error: `登录流程正在进行中（已等待 ${Math.floor(age / 1000)} 秒）。如果界面卡住，请点「强制重置」。`,
        state: getLoginState(),
      };
    }
  }

  const dws = resolveDws();
  if (!dws) {
    state.stage = 'failed';
    state.running = false;
    state.error =
      '安装不完整：找不到 runtime\\dws.exe。请重新安装，或检查杀毒软件是否删除了该文件。';
    loginBus.emit('state', getLoginState());
    return { ok: false, error: state.error };
  }

  Object.assign(state, {
    running: true,
    stage: 'requesting',
    userCode: '',
    verifyUrl: '',
    error: '',
    startedAt: Date.now(),
  });
  loginBus.emit('state', getLoginState());

  const p = spawn(dws, ['auth', 'login', '--device'], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: cleanEnv({ NO_COLOR: '1', TERM: 'dumb' }),
  });
  currentProc = p;

  // 看门狗：90 秒内拿不到授权码就判定失败，避免永久卡在 requesting
  if (loginWatchdog) clearTimeout(loginWatchdog);
  loginWatchdog = setTimeout(() => {
    if (state.running && !state.userCode) {
      console.warn('[login] 90 秒未获取到授权码，判定失败');
      try {
        p.kill();
      } catch {}
      state.running = false;
      state.stage = 'failed';
      state.error =
        '获取授权码超时（90 秒）。可能是网络不通（需要配代理）或钉钉服务异常。\n请点「重新登录」重试，或先点「测试代理」确认网络。';
      loginBus.emit('state', getLoginState());
      onError?.(state.error);
    }
  }, 90000);

  let buf = '';
  let lastRaw = '';

  /**
   * 清理 ANSI 转义码
   * dws 输出带颜色控制符，会把 "device" 拆成 "d<ESC>vic<ESC>" 这样的形式，
   * 不清理的话正则完全匹配不上
   */
  const stripAnsi = (s) =>
    s
      .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '') // CSI 序列
      .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '') // OSC 序列
      .replace(/\x1b[()][A-Z0-9]/g, '')
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');

  const handleChunk = (rawText) => {
    const text = stripAnsi(rawText);
    lastRaw = text;
    buf += text;
    // 只保留最近 8000 字符，避免无限增长
    if (buf.length > 8000) buf = buf.slice(-8000);

    // 提取授权码，形如「授权码: XHRN-BGFR」
    const codeMatch = buf.match(/授权码[:：]\s*([A-Za-z0-9]{4}-[A-Za-z0-9]{4})/);
    if (codeMatch) {
      const code = codeMatch[1].toUpperCase();
      if (code !== state.userCode) {
        state.userCode = code;
        state.stage = 'waiting';
        state.error = '';
        loginBus.emit('state', getLoginState());
        onCode?.(code);
      }
    }

    // 提取授权链接
    // 注意：dws 输出里的 ANSI 转义码会把 URL 中间的字符打断（如 device→dvicrify），
    // 清理后仍可能残缺。所以这里不依赖解析出的 URL，
    // 而是用「标准授权页 + 授权码」自己拼一个，最可靠。
    if (state.userCode && !state.verifyUrl) {
      state.verifyUrl = `https://login.dingtalk.com/oauth2/device/verify.htm?user_code=${encodeURIComponent(state.userCode)}`;
      loginBus.emit('state', getLoginState());
    }

    // 权限不足：明确提示（这是同事最常见的问题）
    if (/暂无 CLI 数据访问权限|未授权您通过 CLI 访问/.test(buf)) {
      state.permissionDenied = true;
      loginBus.emit('state', getLoginState());
    }

    if (/授权成功|login success/i.test(buf)) {
      loginBus.emit('state', getLoginState());
    }
  };

  p.stdout.on('data', (d) => handleChunk(d.toString()));
  p.stderr.on('data', (d) => handleChunk(d.toString()));

  p.on('error', (e) => {
    state.running = false;
    state.stage = 'failed';
    state.error = String(e.message || e);
    loginBus.emit('state', getLoginState());
    onError?.(state.error);
  });

  p.on('close', async (code) => {
    state.running = false;
    currentProc = null;
    if (loginWatchdog) {
      clearTimeout(loginWatchdog);
      loginWatchdog = null;
    }
    // 登录流程结束，清缓存后复查真实状态
    invalidateLoginCache();
    const r = await checkLogin({ force: true });
    if (r.ok) {
      state.stage = 'success';
      state.profile = r.info;
      state.error = '';
      state.permissionDenied = false;
      loginBus.emit('state', getLoginState());
      onSuccess?.(r.info);
    } else {
      state.stage = 'failed';

      // 按真实原因给出可操作的提示，而不是笼统的「退出码 N」
      if (state.permissionDenied) {
        state.error =
          '你的钉钉组织还没有开放 CLI 数据访问权限。\n' +
          '请让组织管理员在「开放平台 → 开发者设置」里为你开启后，再点重新登录。';
      } else if (/暂无 CLI|未授权您通过 CLI|permission/i.test(lastRaw)) {
        state.permissionDenied = true;
        state.error =
          '你的钉钉组织还没有开放 CLI 数据访问权限。\n' +
          '请让组织管理员在「开放平台 → 开发者设置」里为你开启后，再点重新登录。';
      } else if (code === 2) {
        state.error =
          '授权码已过期（有效期 15 分钟）。\n' +
          '点「重新登录」获取新的授权码，并尽快在手机上确认。';
      } else if (code === 0) {
        state.error = '登录未完成，请重新登录。';
      } else {
        state.error = `登录未完成（退出码 ${code}）。请点「重新登录」重试。`;
      }

      loginBus.emit('state', getLoginState());
      onError?.(state.error);
    }
  });

  return { ok: true, state: getLoginState() };
}

/** 退出登录 */
export function logout() {
  return new Promise((resolve) => {
    const dws = resolveDws();
    if (!dws) return resolve({ ok: false, error: '未找到 dws.exe' });
    const p = spawn(dws, ['auth', 'logout', '-y'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cleanEnv(),
    });
    let out = '';
    p.stdout.on('data', (d) => (out += d.toString()));
    p.stderr.on('data', (d) => (out += d.toString()));
    p.on('close', () => {
      invalidateLoginCache();
      resolve({ ok: true, raw: out.slice(0, 300) });
    });
    p.on('error', (e) => resolve({ ok: false, error: String(e.message || e) }));
  });
}
