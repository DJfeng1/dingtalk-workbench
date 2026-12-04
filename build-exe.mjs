/**
 * 构建 Windows 安装程序 (EXE)
 *
 * 流程：
 *  1. 准备构建目录（程序 + 运行时 + 模型）
 *  2. 调用 Inno Setup 编译成安装包
 *  3. 输出到 dist/钉钉智能工作台-安装程序.exe
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveDwsPath } from './src/config.mjs';
import { VERSION } from './src/version.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const BUILD = path.join(ROOT, 'build');
const DIST = path.join(ROOT, 'dist');

/** 探测 Inno Setup 编译器（环境变量优先，再自动探测，不写死盘符/版本号） */
function findISCC() {
  // 1. 环境变量显式指定（换机器/便携版最可靠）
  for (const key of ['ISCC_PATH', 'INNO_SETUP_PATH']) {
    const v = process.env[key];
    if (!v) continue;
    const p = fs.existsSync(v) && fs.statSync(v).isDirectory() ? path.join(v, 'ISCC.exe') : v;
    if (fs.existsSync(p)) return p;
  }
  // 2. 标准安装目录探测
  const candidates = [];
  for (const pf of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]) {
    if (!pf) continue;
    for (const v of ['7', '6', '5']) {
      candidates.push(path.join(pf, `Inno Setup ${v}`, 'ISCC.exe'));
    }
  }
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }
  // 3. PATH 兜底
  for (const dir of (process.env.PATH || '').split(';')) {
    if (!dir) continue;
    const p = path.join(dir, 'ISCC.exe');
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return '';
}

/** 探测 dws.exe 所在目录（环境变量优先，再自动探测，不写死用户名/盘符） */
function findDwsVendor() {
  // 1. 环境变量显式指定 dws.exe 或其所在目录
  for (const key of ['DWS_VENDOR_DIR', 'DWS_PATH']) {
    const v = process.env[key];
    if (!v) continue;
    let p = v;
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) p = path.join(p, 'dws.exe');
    const dir = fs.existsSync(p) ? path.dirname(p) : '';
    if (dir) return dir;
  }
  // 2. 常见安装目录
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (home) {
    const candidates = [
      path.join(home, '.workbuddy', 'binaries', 'node', 'cli-connector-packages', 'node_modules', 'dingtalk-workspace-cli', 'vendor'),
    ];
    for (const c of candidates) {
      try {
        if (fs.existsSync(path.join(c, 'dws.exe'))) return c;
      } catch {}
    }
  }
  // 3. 兜底：复用 config.mjs 的解析逻辑
  try {
    const p = resolveDwsPath();
    if (p) return path.dirname(p);
  } catch {}
  return '';
}

const ISCC = findISCC();
const DWS_VENDOR = findDwsVendor();
const NODE_EXE = process.execPath;

const KEEP_DIRS = ['src', 'public', 'assets'];
const KEEP_FILES = [
  'launcher.mjs', 'setup.mjs', 'desktop.mjs', 'daemon.mjs',
  'package.json', 'config.json', '使用说明.txt', 'stop-workbench.cmd',
];

function mb(b) {
  return (b / 1024 / 1024).toFixed(1);
}
function gb(b) {
  return (b / 1024 / 1024 / 1024).toFixed(2);
}

function copyTree(src, dst, opts = {}) {
  if (!fs.existsSync(src)) {
    if (opts.optional) return 0;
    console.log(`  ✗ 缺少: ${src}`);
    return 0;
  }
  fs.mkdirSync(dst, { recursive: true });
  let n = 0;
  let bytes = 0;

  function walk(s, d) {
    for (const e of fs.readdirSync(s, { withFileTypes: true })) {
      const sp = path.join(s, e.name);
      const dp = path.join(d, e.name);
      if (e.isDirectory()) {
        fs.mkdirSync(dp, { recursive: true });
        walk(sp, dp);
      } else if (e.isFile()) {
        try {
          const st = fs.statSync(sp);
          if (st.size === 0 || e.name.includes('partial')) continue;
          fs.copyFileSync(sp, dp);
          n++;
          bytes += st.size;
        } catch (err) {
          console.log(`    ! 跳过 ${e.name}: ${String(err.message).slice(0, 50)}`);
        }
      }
    }
  }
  walk(src, dst);
  return { n, bytes };
}

function findModel() {
  const root = path.join(process.env.USERPROFILE || '', '.ollama', 'models', 'manifests');
  const found = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else {
        const parts = p.replace(root, '').split(path.sep).filter(Boolean);
        if (parts.length >= 3) {
          const m = `${parts[parts.length - 2]}:${parts[parts.length - 1]}`;
          if (!found.includes(m)) found.push(m);
        }
      }
    }
  }
  walk(root);
  return found[0] || null;
}

async function main() {
  console.log('\n========================================');
  console.log('  构建钉钉智能工作台安装程序');
  console.log('========================================\n');

  // 前置检查
  if (!fs.existsSync(ISCC)) {
    console.error('✗ 未找到 Inno Setup 编译器');
    console.error('  请安装: https://jrsoftware.org/isdl.php');
    process.exit(1);
  }

  console.log(`Node: ${NODE_EXE}\n`);

  // 清理（加 --reuse 参数可跳过复制，直接重编）
  const REUSE = process.argv.includes('--reuse');
  if (!REUSE && fs.existsSync(BUILD)) {
    fs.rmSync(BUILD, { recursive: true, force: true });
  }
  fs.mkdirSync(BUILD, { recursive: true });
  fs.mkdirSync(DIST, { recursive: true });

  if (REUSE) {
    console.log('复用已有 build 目录，跳过复制步骤\n');
  } else {
  // 1. 程序代码
  console.log('[1/4] 复制程序代码…');
  for (const d of KEEP_DIRS) {
    const r = copyTree(path.join(ROOT, d), path.join(BUILD, d));
    if (r) console.log(`  ✓ ${d}: ${r.n} 个文件`);
  }
  for (const f of KEEP_FILES) {
    const sp = path.join(ROOT, f);
    if (f === 'config.json') {
      // 安全：绝不打包本机的 config.json（含 API Key / ownerName），
      // 始终用干净模板替代，否则同事安装后会拿到本机密钥。
      const tpl = path.join(ROOT, 'config.template.json');
      const src = fs.existsSync(tpl) ? tpl : sp;
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(BUILD, f));
        console.log(`  ✓ ${f} ${src === tpl ? '(来自干净模板，已剔除密钥/姓名)' : '(⚠ 无模板，使用了本机配置)'}`);
      }
      continue;
    }
    if (fs.existsSync(sp)) {
      fs.copyFileSync(sp, path.join(BUILD, f));
      console.log(`  ✓ ${f}`);
    }
  }

  // 2. 运行时
  console.log('\n[2/4] 复制运行时…');
  const rt = path.join(BUILD, 'runtime');
  fs.mkdirSync(rt, { recursive: true });

  fs.copyFileSync(NODE_EXE, path.join(rt, 'node.exe'));
  console.log(`  ✓ node.exe (${mb(fs.statSync(NODE_EXE).size)} MB)`);

  // dws + 依赖
  const dwsExe = path.join(DWS_VENDOR, 'dws.exe');
  if (fs.existsSync(dwsExe)) {
    fs.copyFileSync(dwsExe, path.join(rt, 'dws.exe'));
    console.log(`  ✓ dws.exe (${mb(fs.statSync(dwsExe).size)} MB)`);
    for (const f of ['skt.bin', 'x7k2m9p4q1w864.dll', '.dws-runtime-manifest.json']) {
      const s = path.join(DWS_VENDOR, f);
      if (fs.existsSync(s)) {
        fs.copyFileSync(s, path.join(rt, f));
        console.log(`  ✓ ${f}`);
      }
    }
  } else {
    console.log('  ⚠ 未找到 dws.exe，消息采集将不可用');
  }
  }

  // 4. 编译安装包
  console.log('\n[4/4] 编译安装程序…');
  const issPath = path.join(ROOT, 'installer.iss');

  // 安装脚本以 ROOT 为基准，但源码在 BUILD，所以生成一份临时 iss 指向 BUILD
  let iss = fs.readFileSync(issPath, 'utf8');
  // 版本号唯一真源：用 src/version.mjs 覆盖 installer.iss，避免两处不一致
  iss = iss.replace(/^#define AppVersion .*$/m, `#define AppVersion "${VERSION}"`);
  console.log(`  安装包版本: ${VERSION}`);
  iss = iss.replace(/Source: "/g, 'Source: "build\\');
  // 输出目录改成绝对路径，避免相对临时 iss 位置解析错误
  iss = iss.replace(/^OutputDir=.*$/m, `OutputDir=${DIST}`);
  const tmpIss = path.join(ROOT, 'installer.build.iss');
  fs.writeFileSync(tmpIss, iss, 'utf8');

  try {
    const out = execFileSync(ISCC, [tmpIss], { encoding: 'utf8', timeout: 1800000 });
    console.log(out.split('\n').filter((l) => l.includes('Successful') || l.includes('error')).join('\n'));
  } catch (e) {
    console.error('编译失败:');
    console.error(String(e.stdout || e.message).slice(0, 2000));
    process.exit(1);
  } finally {
    fs.rmSync(tmpIss, { force: true });
  }

  // 结果
  const exe = path.join(DIST, '钉钉智能工作台-安装程序.exe');
  if (fs.existsSync(exe)) {
    console.log('\n========================================');
    console.log('  ✓ 安装程序已生成');
    console.log('========================================');
    console.log(`  文件: ${exe}`);
    console.log(`  大小: ${gb(fs.statSync(exe).size)} GB`);
    console.log('\n  发给同事，双击安装即可。');
  } else {
    console.error('✗ 未生成安装程序');
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('构建失败:', e);
  process.exit(1);
});
