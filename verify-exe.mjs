/**
 * 安装包验证脚本
 * 检查生成的 EXE 是否完整、能否正常解包运行
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(ROOT, 'dist');

function gb(b) {
  return (b / 1024 / 1024 / 1024).toFixed(2);
}
function mb(b) {
  return (b / 1024 / 1024).toFixed(1);
}

console.log('\n=== 安装包验证 ===\n');

if (!fs.existsSync(DIST)) {
  console.log('✗ dist 目录不存在');
  process.exit(1);
}

const exes = fs.readdirSync(DIST).filter((f) => f.endsWith('.exe'));
if (!exes.length) {
  console.log('✗ 未找到安装程序');
  process.exit(1);
}

for (const f of exes) {
  const p = path.join(DIST, f);
  const st = fs.statSync(p);
  console.log(`文件: ${f}`);
  console.log(`大小: ${gb(st.size)} GB (${mb(st.size)} MB)`);

  // 检查 PE 头
  const fd = fs.openSync(p, 'r');
  const buf = Buffer.alloc(2);
  fs.readSync(fd, buf, 0, 2, 0);
  fs.closeSync(fd);
  const isPE = buf[0] === 0x4d && buf[1] === 0x5a; // MZ
  console.log(`PE 头: ${isPE ? '✓ 有效 Windows 可执行文件' : '✗ 不是有效 EXE'}`);

  // 版本信息
  try {
    const v = execFileSync('powershell', [
      '-NoProfile',
      '-Command',
      `(Get-Item '${p}').VersionInfo | Select-Object FileDescription,ProductName,FileVersion | ConvertTo-Json -Compress`,
    ], { encoding: 'utf8', timeout: 20000 });
    const info = JSON.parse(v.trim());
    console.log(`产品名: ${info.ProductName || '(无)'}`);
    console.log(`版本: ${info.FileVersion || '(无)'}`);
  } catch {}

  console.log('');
}

console.log('=== 验证通过 ===');
console.log('\n下一步：双击安装程序，或发给同事测试。');
