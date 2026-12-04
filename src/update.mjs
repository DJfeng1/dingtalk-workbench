/**
 * 在线升级模块（零第三方依赖）
 *
 * 更新源两种：
 *  1) github —— 读 GitHub Releases API 的 latest，取 tag_name + .exe 资源
 *  2) manifest —— 读自定义 JSON（自己托管 / 局域网 / Gitee 均可）
 *
 * 流程：检查 → 下载到临时目录 → 校验 SHA256 → 写 .cmd 在进程退出后静默安装 → 自动重启
 * HTTP 用 Windows 自带的 curl.exe（自动读环境变量代理，也支持配置里显式指定）。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import https from 'node:https';
import http from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { VERSION, compareVersion } from './version.mjs';

const CURL = 'curl.exe';
const STATE_FILE = () => path.join(os.tmpdir(), 'dingtalk-workbench-update-state.json');

/** 作者官方分发仓库：配置里没填 repo 时兜底，保证老版本也能收到升级推送 */
const DEFAULT_REPO = 'DJfeng1/dingtalk-workbench';

/** curl 统一参数（代理、超时、UA）。maxTime 秒，下载大文件用长超时。 */
function curlArgs(url, proxy, extra = [], maxTime = 120) {
  const args = [
    '-sS', '-L', '--max-time', String(maxTime), '--connect-timeout', '20',
    '-H', 'User-Agent: DingTalkWorkbench-Updater/' + VERSION,
    '-H', 'Accept: application/vnd.github+json',
  ];
  if (proxy) args.push('--proxy', proxy);
  args.push(...extra, url);
  return args;
}

function runCurl(args, timeoutMs = 140000) {
  return new Promise((resolve, reject) => {
    execFile(CURL, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr?.trim() || err.message));
      resolve(stdout);
    });
  });
}

/** GET 一个 JSON（GitHub API 或自定义清单） */
export async function httpGetJson(url, proxy = '') {
  const out = await runCurl(curlArgs(url, proxy));
  return JSON.parse(out);
}

function pickExe(assets = []) {
  const exes = assets.filter((a) => String(a.name || a.browser_download_url || a.url || '').toLowerCase().endsWith('.exe'));
  // 优先名字含「安装程序 / setup / installer」的
  return exes.find((a) => /安装程序|setup|installer/i.test(a.name || '')) || exes[0] || null;
}

/**
 * 把 Release 说明清洗成干净的纯文本再展示。
 * - 去掉 markdown 标题符号（## / #）、列表符号（- / * 统一成 •）
 * - 丢弃整行几乎全是问号的乱码行（旧版 Release 正文编码坏掉的情况）
 * - 合并多余空行
 */
function cleanNotes(raw) {
  let lines = String(raw || '').trim().split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    let s = line.trim();
    if (!s) {
      if (out.length && out[out.length - 1] !== '') out.push('');
      continue;
    }
    const q = (s.match(/[?？]/g) || []).length;
    if (s.length >= 8 && q / s.length > 0.5) continue; // 乱码行
    s = s.replace(/^#{1,6}\s*/, '');        // markdown 标题
    s = s.replace(/^[-*]\s+/, '• ');        // markdown 列表
    s = s.replace(/\*\*(.+?)\*\*/g, '$1');  // 加粗
    out.push(s);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 2000);
}

function normalizeFromGithub(release) {
  const asset = pickExe(release.assets || []);
  if (!asset) throw new Error('该 Release 未附带 .exe 安装包');
  const digest = String(asset.digest || '').replace(/^sha256:/i, '');
  return {
    version: String(release.tag_name || '').replace(/^v/i, ''),
    notes: cleanNotes(release.body),
    publishedAt: release.published_at || '',
    asset: {
      name: asset.name || '安装包.exe',
      url: asset.browser_download_url,
      size: Number(asset.size) || 0,
      sha256: /^[a-f0-9]{64}$/i.test(digest) ? digest : '',
    },
    source: 'github',
  };
}

function normalizeFromManifest(m) {
  const asset = m.asset || (Array.isArray(m.assets) ? pickExe(m.assets) : null);
  if (!asset || !asset.url) throw new Error('清单里没有可用的下载地址（asset.url）');
  return {
    version: String(m.version || '').replace(/^v/i, ''),
    notes: cleanNotes(m.notes || m.body),
    publishedAt: m.publishedAt || '',
    asset: {
      name: asset.name || '安装包.exe',
      url: asset.url,
      size: Number(asset.size) || 0,
      sha256: /^[a-f0-9]{64}$/i.test(asset.sha256 || '') ? asset.sha256 : '',
    },
    source: 'manifest',
  };
}

/**
 * 检查更新。不抛异常：出错时返回 { available:false, error }。
 */
export async function checkUpdate(cfg = {}) {
  const u = cfg.updates || {};
  const proxy = u.proxy || cfg.summarizer?.proxy || '';
  try {
    let raw;
    if (u.source === 'manifest') {
      if (!u.manifestUrl) return { available: false, current: VERSION, error: '未配置清单地址 updates.manifestUrl' };
      raw = await httpGetJson(u.manifestUrl, proxy);
      return finalize(normalizeFromManifest(raw));
    }
    // 默认 github；repo 没填时用内置官方仓库兜底（老版本配置里没有 repo 也能升级）
    const repo = u.repo || DEFAULT_REPO;
    raw = await httpGetJson(`https://api.github.com/repos/${repo}/releases/latest`, proxy);
    return finalize(normalizeFromGithub(raw));
  } catch (e) {
    return { available: false, current: VERSION, error: String(e.message || e) };
  }
}

function finalize(info) {
  const cmp = compareVersion(info.version, VERSION);
  return {
    ...info,
    current: VERSION,
    available: cmp > 0,
    error: '',
    checkedAt: Date.now(),
  };
}

/** 计算文件 SHA256 */
function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (d) => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}

/**
 * 下载安装包。onProgress(percent, downloadedBytes, totalBytes) 回调进度。
 * 返回 { path, size, sha256 }。
 */
export async function downloadUpdate(info, cfg = {}, onProgress = () => {}) {
  const u = cfg.updates || {};
  const proxy = u.proxy || cfg.summarizer?.proxy || '';
  const tmpDir = path.join(os.tmpdir(), 'dingtalk-workbench-updates');
  fs.mkdirSync(tmpDir, { recursive: true });
  const safeName = String(info.asset?.name || 'update').replace(/[^\w\u4e00-\u9fa5.\-]/g, '_');
  const dest = path.join(tmpDir, `${safeName}-${info.version || 'new'}`);
  const url = info.asset?.url;
  if (!url) throw new Error('没有下载地址');

  // 优先 curl 下载（带进度探测）；curl 不可用时退回 node:https
  try {
    await downloadWithCurl(url, dest, proxy, info.asset.size || 0, onProgress);
  } catch (e) {
    // 若 curl 失败且文件为空，尝试 node 内置 https（不走代理）
    if (!fs.existsSync(dest) || fs.statSync(dest).size === 0) {
      await downloadWithNode(url, dest, onProgress);
    } else {
      throw e;
    }
  }

  const size = fs.statSync(dest).size;
  if (size < 1024) throw new Error(`下载文件过小（${size} 字节），可能不是有效安装包`);
  const sha = await sha256File(dest);
  if (info.asset.sha256 && sha.toLowerCase() !== info.asset.sha256.toLowerCase()) {
    fs.unlinkSync(dest);
    throw new Error('SHA256 校验失败，安装包可能被篡改，已删除');
  }
  return { path: dest, size, sha256: sha };
}

function downloadWithCurl(url, dest, proxy, totalHint, onProgress) {
  // 大文件（59MB）在慢网络下一次 120s 下不完：长超时 + 断点续传 + 失败自动重试。
  return new Promise((resolve, reject) => {
    const runOnce = (attempt) => {
      const extra = ['--fail', '-o', dest];
      // 有已下载的部分用 -C - 续传，避免每次从头下
      let resumeFrom = 0;
      try { resumeFrom = fs.existsSync(dest) ? fs.statSync(dest).size : 0; } catch {}
      if (resumeFrom > 0 && totalHint && resumeFrom < totalHint) extra.unshift('-C', '-');
      // 超时随重试递增：600s / 900s，避免大文件被掐断
      const maxTime = 600 + attempt * 300;
      const args = curlArgs(url, proxy, extra, maxTime);
      const child = spawn(CURL, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      child.stderr.on('data', (d) => { err += d.toString(); });
      const timer = setInterval(() => {
        try {
          const got = fs.existsSync(dest) ? fs.statSync(dest).size : 0;
          const total = totalHint || got;
          onProgress(total ? Math.min(99, Math.round((got / total) * 100)) : 0, got, total);
        } catch {}
      }, 300);
      const done = (code) => {
        clearInterval(timer);
        if (code === 0) { onProgress(100, totalHint, totalHint); return resolve(); }
        const got = fs.existsSync(dest) ? fs.statSync(dest).size : 0;
        const complete = totalHint && got >= totalHint;
        if (complete) { onProgress(100, totalHint, totalHint); return resolve(); }
        if (attempt < 2) {
          // 失败但已有部分进度 → 下一轮从断点续传
          return setTimeout(() => runOnce(attempt + 1), 1500);
        }
        reject(new Error(`curl 下载失败(exit ${code}): ${err.trim().slice(0, 300)}`));
      };
      child.on('error', (e) => { clearInterval(timer); reject(e); });
      child.on('close', done);
    };
    // 首次不删已有文件，让 -C - 能续上之前中断的进度
    runOnce(0);
  });
}

function downloadWithNode(url, dest, onProgress) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return downloadWithNode(res.headers.location, dest, onProgress).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const total = Number(res.headers['content-length']) || 0;
      const ws = fs.createWriteStream(dest);
      let got = 0;
      res.on('data', (d) => { got += d.length; ws.write(d); if (total) onProgress(Math.min(99, Math.round(got / total * 100)), got, total); });
      res.on('end', () => { ws.end(); onProgress(100, got, total); });
      ws.on('finish', resolve);
      ws.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(180000, () => req.destroy(new Error('下载超时')));
  });
}

/**
 * 触发静默安装：写临时 .cmd，等待当前进程退出后安装并重启。
 * 返回 { started:true, script, installer }。
 */
export function installUpdate(downloaded, cfg = {}) {
  const installer = downloaded.path;
  const appDir = process.cwd();                 // 打包后 WorkingDir 就是安装目录
  const nodeExe = process.execPath;
  const launcher = path.join(appDir, 'launcher.mjs');
  const pid = process.pid;
  const script = path.join(os.tmpdir(), `dingtalk-workbench-upgrade-${Date.now()}.cmd`);
  const bat = [
    '@echo off',
    `set WBPID=${pid}`,
    `set WBINS=${installer}`,
    `set WBAPP=${appDir}`,
    `set WBNODE=${nodeExe}`,
    ':WAITLOOP',
    'tasklist /FI "PID eq %WBPID%" 2>NUL | find /I "%WBPID%" >NUL',
    'if not errorlevel 1 (ping -n 2 127.0.0.1 >NUL & goto WAITLOOP)',
    'start /wait "" "%WBINS%" /VERYSILENT /NORESTART /CLOSEAPPLICATIONS',
    'if exist "%WBAPP%\\launcher.mjs" start "" "%WBNODE%" "%WBAPP%\\launcher.mjs"',
    'del "%~f0" >NUL 2>&1',
  ].join('\r\n') + '\r\n';
  fs.writeFileSync(script, bat, 'ascii');
  const child = spawn('cmd.exe', ['/c', script], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  return { started: true, script, installer, pid };
}

/** 读写升级状态（进度、结果），让前端轮询 */
export function readUpdateState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8')); } catch { return null; }
}
export function writeUpdateState(patch) {
  const cur = readUpdateState() || {};
  const next = { ...cur, ...patch, updatedAt: Date.now() };
  try { fs.writeFileSync(STATE_FILE(), JSON.stringify(next)); } catch {}
  return next;
}
