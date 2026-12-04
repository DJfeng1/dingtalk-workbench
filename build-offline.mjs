/**
 * 离线版打包脚本
 * 把 Ollama 程序 + 模型 + 工作台 打包成一个自包含的文件夹
 * 同事拿到后解压即用：不联网、不登录、不下载
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(path.dirname(ROOT), '钉钉智能工作台-离线版');
const OLLAMA_EXE = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama.exe');
const OLLAMA_MODELS = path.join(process.env.USERPROFILE || '', '.ollama', 'models');
const NODE_EXE = process.execPath; // 用当前运行的 Node，内置进离线包

function gb(bytes) {
  return (bytes / 1024 / 1024 / 1024).toFixed(2);
}

function mb(bytes) {
  return (bytes / 1024 / 1024).toFixed(1);
}

function copyDir(src, dst, label) {
  if (!fs.existsSync(src)) {
    console.log(`  ✗ ${label} 不存在: ${src}`);
    return 0;
  }
  fs.mkdirSync(dst, { recursive: true });
  let count = 0;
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
          // 跳过 0 字节和临时文件（Ollama 可能正在清理它们）
          const st = fs.statSync(sp);
          if (st.size === 0 || e.name.includes('partial')) continue;
          fs.copyFileSync(sp, dp);
          count++;
          bytes += st.size;
        } catch (err) {
          console.log(`    ! 跳过 ${e.name.slice(0, 24)}: ${String(err.message).slice(0, 60)}`);
        }
      }
    }
  }
  walk(src, dst);
  console.log(`  ✓ ${label}: ${count} 个文件, ${gb(bytes)} GB`);
  return bytes;
}

function checkModel() {
  // 直接读 manifest 文件判断，不依赖正在运行的服务
  const manifestRoot = path.join(process.env.USERPROFILE || '', '.ollama', 'models', 'manifests');
  const found = [];

  function walk(dir, prefix = '') {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(p, prefix ? `${prefix}/${e.name}` : e.name);
      } else {
        // 完整路径形如 registry.ollama.ai/library/qwen3/4b
        const parts = p.replace(manifestRoot, '').split(path.sep).filter(Boolean);
        if (parts.length >= 3) {
          // parts = [registry.ollama.ai, library, qwen3, 4b]
          const name = parts[parts.length - 2];
          const tag = parts[parts.length - 1];
          const model = `${name}:${tag}`;
          if (!found.includes(model)) found.push(model);
        }
      }
    }
  }
  walk(manifestRoot);
  return found[0] || null;
}

async function main() {
  console.log('\n=== 钉钉智能工作台 · 离线版打包 ===\n');

  // 检查 Ollama
  if (!fs.existsSync(OLLAMA_EXE)) {
    console.log('✗ 未找到 Ollama.exe，请先安装 Ollama');
    process.exit(1);
  }
  console.log(`Ollama: ${OLLAMA_EXE}`);

  // 检查模型
  const model = checkModel();
  if (!model) {
    console.log('✗ 未找到已下载的模型，请先执行: ollama pull qwen3:4b');
    process.exit(1);
  }
  console.log(`模型: ${model}\n`);

  // 清理输出目录
  if (fs.existsSync(OUT)) {
    console.log('清理旧版本...');
    fs.rmSync(OUT, { recursive: true, force: true });
  }
  fs.mkdirSync(OUT, { recursive: true });

  console.log('复制工作台程序...');
  console.log(`  ROOT=${ROOT}`);
  console.log(`  源目录条目数=${fs.readdirSync(ROOT).length}`);
  // 只复制运行必需的文件，排除临时文件/预览图/开发脚本
  const KEEP_DIRS = new Set(['src', 'public', 'assets']);
  const KEEP_FILES = new Set([
    '启动工作台.bat', 'desktop.mjs', 'daemon.mjs',
    'package.json', 'README.md', 'make-icon.py',
    '创建桌面快捷方式.ps1', '设置开机自启.ps1',
  ]);
  for (const e of fs.readdirSync(ROOT, { withFileTypes: true })) {
    const sp = path.join(ROOT, e.name);
    const dp = path.join(OUT, e.name);
    if (e.isDirectory() && KEEP_DIRS.has(e.name)) {
      copyDir(sp, dp, e.name);
    } else if (e.isFile() && KEEP_FILES.has(e.name) && fs.existsSync(sp)) {
      fs.copyFileSync(sp, dp);
      console.log(`  ✓ ${e.name}`);
    }
  }

  console.log('\n复制运行环境...');
  fs.mkdirSync(path.join(OUT, 'runtime'), { recursive: true });
  fs.copyFileSync(OLLAMA_EXE, path.join(OUT, 'runtime', 'ollama.exe'));
  console.log(`  ✓ ollama.exe (${mb(fs.statSync(OLLAMA_EXE).size)} MB)`);
  // 内置 Node.js，同事电脑无需安装任何东西
  if (fs.existsSync(NODE_EXE)) {
    fs.copyFileSync(NODE_EXE, path.join(OUT, 'runtime', 'node.exe'));
    console.log(`  ✓ node.exe (${mb(fs.statSync(NODE_EXE).size)} MB)`);
  }

  console.log('\n复制 AI 模型（这一步最慢）...');
  console.log(`  源目录: ${OLLAMA_MODELS}`);
  console.log(`  存在: ${fs.existsSync(OLLAMA_MODELS)}`);
  if (fs.existsSync(path.join(OLLAMA_MODELS, 'blobs'))) {
    const n = fs.readdirSync(path.join(OLLAMA_MODELS, 'blobs')).filter(
      (f) => fs.statSync(path.join(OLLAMA_MODELS, 'blobs', f)).size > 0
    ).length;
    console.log(`  有效 blob: ${n} 个`);
  }
  copyDir(OLLAMA_MODELS, path.join(OUT, 'runtime', 'models'), '模型文件');

  // 写入干净的离线版配置（完整结构，UTF-8）
  const configPath = path.join(OUT, 'config.json');
  const config = {
    server: { port: 17653, host: '127.0.0.1' },
    collector: {
      enabled: true,
      watchAtMe: true,
      watchDirect: true,
      dwsPath: '',
      autoRestart: true,
      restartDelayMs: 4000,
      backfillOnStart: true,
      backfillHours: 72,
      backfillIntervalMin: 30,
    },
    summarizer: {
      enabled: true,
      // 离线版：规则引擎优先（零成本零延迟），本地模型作为增强
      channels: ['rules', 'ollama'],
      ruleFallback: true,
      ollama: {
        baseUrl: 'http://127.0.0.1:11434',
        model,
        timeoutMs: 180000,
        think: false,
      },
      temperature: 0.2,
      maxTokens: 700,
      concurrency: 2,
      promptExtra: '',
      maxInputChars: 3000,
    },
    filters: {
      ignoreSenders: [],
      ignoreConversations: [],
      ignoreKeywords: [],
      includeKeywords: [],
      minContentLength: 2,
    },
    report: {
      autoDaily: true,
      dailyTime: { hour: 17, minute: 30 },
    },
    ui: {
      title: '钉钉智能工作台',
      theme: 'auto',
      pollMs: 15000,
      desktopNotify: true,
      soundNotify: false,
      expandByDefault: false,
      pageSize: 40,
      ownerName: '我',
    },
  };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

  // 写使用说明
  const readme = `钉钉智能工作台 · 离线版

【使用方法】
1. 确保钉钉客户端已登录（每个同事登录自己的账号）
2. 双击「启动离线版.bat」
3. 浏览器打开 http://127.0.0.1:17653

【特点】
- 不需要外网（除了钉钉客户端本身）
- 不需要任何账号或登录
- 不需要下载任何东西
- AI 模型已内置，完全在本机显卡运行
- 每个人的消息数据存在自己的电脑上，互相独立

【系统要求】
- Windows 10/11，64 位
- 建议 8GB 以上显存的 NVIDIA 显卡（没有显卡也能跑，只是慢）
- 需要 Node.js 22+（如果目标电脑没有，需先安装）

【注意事项】
- 首次启动会解压/加载模型，可能需要 10-30 秒
- 关闭工作台窗口后，本地 AI 进程会自动退出
- 数据备份：复制 data 文件夹即可
`;
  fs.writeFileSync(path.join(OUT, '使用说明.txt'), readme, 'utf8');

  // 统计总大小
  let total = 0;
  function sizeOf(p) {
    if (!fs.existsSync(p)) return 0;
    const st = fs.statSync(p);
    if (st.isFile()) return st.size;
    let s = 0;
    for (const e of fs.readdirSync(p)) s += sizeOf(path.join(p, e));
    return s;
  }
  total = sizeOf(OUT);

  console.log(`\n=== 打包完成 ===`);
  console.log(`输出目录: ${OUT}`);
  console.log(`总大小: ${gb(total)} GB`);
  console.log(`内置模型: ${model}`);
  console.log(`\n把整个文件夹压缩发给同事即可。`);
  console.log(`同事解压后双击「启动离线版.bat」就能用。`);
}

main().catch((e) => {
  console.error('打包失败:', e);
  process.exit(1);
});
