/**
 * 生成更新清单 update.json（供自定义 manifest 源 / GitHub 说明使用）
 *
 * 用法：
 *   node make-manifest.mjs                      自动找 dist 里最新的安装包
 *   node make-manifest.mjs <安装包路径> <下载URL>
 *
 * 生成的 update.json 结构：
 * {
 *   "version": "1.0.3",
 *   "notes": "…",
 *   "asset": {
 *     "name": "钉钉智能工作台-安装程序.exe",
 *     "url": "https://…/安装包.exe",   ← 不填则为占位，需手工改
 *     "size": 59453792,
 *     "sha256": "…"
 *   }
 * }
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { VERSION } from './src/version.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(ROOT, 'dist');

function findInstaller() {
  const arg = process.argv[2];
  if (arg) return path.resolve(arg);
  if (!fs.existsSync(DIST)) return '';
  const exes = fs.readdirSync(DIST)
    .filter((f) => f.toLowerCase().endsWith('.exe'))
    .map((f) => ({ f, p: path.join(DIST, f), m: fs.statSync(path.join(DIST, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  return exes[0]?.p || '';
}

const installer = findInstaller();
if (!installer || !fs.existsSync(installer)) {
  console.error('✗ 找不到安装包。先运行 node build-exe.mjs，或传入安装包路径。');
  process.exit(1);
}

const buf = fs.readFileSync(installer);
const sha256 = createHash('sha256').update(buf).digest('hex');
const urlArg = process.argv[3] || '';
const notes = process.env.UPDATE_NOTES || '优化界面与体验，修复已知问题。';

const manifest = {
  version: VERSION,
  notes,
  publishedAt: new Date().toISOString(),
  asset: {
    name: path.basename(installer),
    url: urlArg || 'https://example.com/请替换为真实下载地址.exe',
    size: buf.length,
    sha256,
  },
};

const out = path.join(DIST, 'update.json');
fs.writeFileSync(out, JSON.stringify(manifest, null, 2), 'utf8');
console.log(`✓ 已生成 ${out}`);
console.log(`  版本: ${VERSION}`);
console.log(`  安装包: ${path.basename(installer)} (${(buf.length / 1024 / 1024).toFixed(1)} MB)`);
console.log(`  SHA256: ${sha256}`);
if (!urlArg) console.log('  ⚠ 下载地址是占位，发布前请把 asset.url 改成真实地址。');
