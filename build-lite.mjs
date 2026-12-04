/**
 * 精简版打包脚本（不带本地模型）
 *
 * 与 build-offline.mjs 的区别：不打包 Ollama 程序和大模型（省去 2.6GB），
 * 只带 node.exe + dws.exe 运行时，AI 走云端通道或规则引擎。
 * 产物是一个自包含文件夹：钉钉智能工作台-精简版/
 *
 * 用法：node build-lite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDwsPath } from './src/config.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(path.dirname(ROOT), '钉钉智能工作台-精简版');
const NODE_EXE = process.execPath;

function mb(b) { return (b / 1024 / 1024).toFixed(1); }
function gb(b) { return (b / 1024 / 1024 / 1024).toFixed(2); }

/** 探测 dws.exe 目录（环境变量优先 → 常见路径 → config 兜底） */
function findDwsVendor() {
  for (const key of ['DWS_VENDOR_DIR', 'DWS_PATH']) {
    const v = process.env[key];
    if (!v) continue;
    let p = v;
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) p = path.join(p, 'dws.exe');
    if (fs.existsSync(p)) return path.dirname(p);
  }
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (home) {
    const c = path.join(home, '.workbuddy', 'binaries', 'node', 'cli-connector-packages', 'node_modules', 'dingtalk-workspace-cli', 'vendor');
    if (fs.existsSync(path.join(c, 'dws.exe'))) return c;
  }
  try {
    const p = resolveDwsPath();
    if (p) return path.dirname(p);
  } catch {}
  return '';
}

function copyDir(src, dst, label) {
  if (!fs.existsSync(src)) { console.log(`  ✗ ${label} 不存在: ${src}`); return 0; }
  fs.mkdirSync(dst, { recursive: true });
  let count = 0, bytes = 0;
  function walk(s, d) {
    for (const e of fs.readdirSync(s, { withFileTypes: true })) {
      const sp = path.join(s, e.name), dp = path.join(d, e.name);
      if (e.isDirectory()) { fs.mkdirSync(dp, { recursive: true }); walk(sp, dp); }
      else if (e.isFile()) {
        try {
          const st = fs.statSync(sp);
          if (st.size === 0 || e.name.includes('partial')) continue;
          fs.copyFileSync(sp, dp); count++; bytes += st.size;
        } catch (err) { console.log(`    ! 跳过 ${e.name.slice(0, 24)}: ${String(err.message).slice(0, 60)}`); }
      }
    }
  }
  walk(src, dst);
  console.log(`  ✓ ${label}: ${count} 个文件, ${mb(bytes)} MB`);
  return bytes;
}

function sizeOf(p) {
  if (!fs.existsSync(p)) return 0;
  const st = fs.statSync(p);
  if (st.isFile()) return st.size;
  let s = 0;
  for (const e of fs.readdirSync(p)) s += sizeOf(path.join(p, e));
  return s;
}

async function main() {
  console.log('\n=== 钉钉智能工作台 · 精简版打包（不含本地模型） ===\n');

  // 清理旧版本
  if (fs.existsSync(OUT)) {
    console.log('清理旧版本...');
    fs.rmSync(OUT, { recursive: true, force: true });
  }
  fs.mkdirSync(OUT, { recursive: true });

  console.log('[1/4] 复制工作台程序...');
  const KEEP_DIRS = ['src', 'public', 'assets'];
  const KEEP_FILES = [
    'launcher.mjs', 'setup.mjs', 'desktop.mjs', 'daemon.mjs',
    'package.json', 'README.md', '使用说明.txt',
    '启动工作台.bat', '登录钉钉.bat', '修复登录问题.bat',
    '创建桌面快捷方式.ps1', '设置开机自启.ps1',
  ];
  for (const d of KEEP_DIRS) copyDir(path.join(ROOT, d), path.join(OUT, d), d);
  for (const f of KEEP_FILES) {
    const sp = path.join(ROOT, f);
    if (fs.existsSync(sp)) { fs.copyFileSync(sp, path.join(OUT, f)); console.log(`  ✓ ${f}`); }
  }

  console.log('\n[2/4] 复制运行时（node + dws，无模型）...');
  fs.mkdirSync(path.join(OUT, 'runtime'), { recursive: true });
  fs.copyFileSync(NODE_EXE, path.join(OUT, 'runtime', 'node.exe'));
  console.log(`  ✓ node.exe (${mb(fs.statSync(NODE_EXE).size)} MB)`);

  const dwsDir = findDwsVendor();
  const dwsExe = path.join(dwsDir, 'dws.exe');
  if (fs.existsSync(dwsExe)) {
    fs.copyFileSync(dwsExe, path.join(OUT, 'runtime', 'dws.exe'));
    console.log(`  ✓ dws.exe (${mb(fs.statSync(dwsExe).size)} MB)`);
    for (const f of ['skt.bin', 'x7k2m9p4q1w864.dll', '.dws-runtime-manifest.json']) {
      const s = path.join(dwsDir, f);
      if (fs.existsSync(s)) { fs.copyFileSync(s, path.join(OUT, 'runtime', f)); console.log(`  ✓ ${f}`); }
    }
  } else {
    console.log('  ⚠ 未找到 dws.exe，消息采集将不可用');
  }

  console.log('\n[3/4] 写入干净配置（去密钥、不含本地模型）...');
  const tpl = path.join(ROOT, 'config.template.json');
  let config;
  if (fs.existsSync(tpl)) {
    config = JSON.parse(fs.readFileSync(tpl, 'utf8'));
  } else {
    config = {
      server: { port: 17653, host: '127.0.0.1' },
      summarizer: { enabled: true, channels: ['rules'], provider: 'deepseek', apiKey: '' },
      filters: { ignoreSenders: [], ignoreConversations: [], ignoreKeywords: [], includeKeywords: [], minContentLength: 2 },
      ui: { title: '钉钉智能工作台', ownerName: '' },
    };
  }
  // 精简版强制走规则引擎，确保零配置可用；云端 Key 由同事自行在设置里填
  config.summarizer = config.summarizer || {};
  config.summarizer.channels = ['rules'];
  config.summarizer.apiKey = '';
  if (config.summarizer.baichuan) config.summarizer.baichuan.apiKeys = [];
  config.ui = config.ui || {};
  config.ui.ownerName = '';
  fs.writeFileSync(path.join(OUT, 'config.json'), JSON.stringify(config, null, 2), 'utf8');
  console.log('  ✓ config.json（规则引擎优先，无密钥/姓名/模型）');

  console.log('\n[4/4] 写精简版使用说明...');
  const readme = `钉钉智能工作台 · 精简版（不含本地模型）

【使用方法】
1. 确保钉钉客户端已登录（每个同事登录自己的账号）
2. 双击「启动工作台.bat」（或 runtime\\node.exe launcher.mjs）
3. 浏览器打开 http://127.0.0.1:17653

【与离线版的区别】
- 精简版不带本地大模型，体积只有几十 MB
- 默认用规则引擎总结消息（零成本、零延迟）
- 想要更聪明的 AI 总结：在「设置」里填自己的云端 API Key（DeepSeek/千问等）

【特点】
- 每个人登录自己的钉钉账号，消息数据存在本机，互相独立
- 内置 Node.js 和 dws 采集器，同事电脑无需安装任何东西

【系统要求】
- Windows 10/11，64 位

【数据备份】
- 复制 data 文件夹即可
`;
  fs.writeFileSync(path.join(OUT, '使用说明-精简版.txt'), readme, 'utf8');
  console.log('  ✓ 使用说明-精简版.txt');

  const total = sizeOf(OUT);
  console.log('\n=== 精简版打包完成 ===');
  console.log(`输出目录: ${OUT}`);
  console.log(`总大小: ${mb(total)} MB (${gb(total)} GB)`);
  console.log('压缩整个文件夹发给同事，解压后双击「启动工作台.bat」即可。');
}

main().catch((e) => { console.error('打包失败:', e); process.exit(1); });
