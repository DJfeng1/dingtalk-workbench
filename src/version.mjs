/**
 * 版本号唯一真源。
 * 服务端 /api/health、升级检查、构建脚本都从这里读，避免多处硬编码不一致。
 * 每次发版只改这一处 + installer.iss（构建脚本会自动同步 installer.iss）。
 */
export const VERSION = '1.0.10';

/** 语义化版本比较：a > b 返回 1，相等 0，a < b 返回 -1 */
export function compareVersion(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split(/[.\-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split(/[.\-]/).map((x) => parseInt(x, 10) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d > 0) return 1;
    if (d < 0) return -1;
  }
  return 0;
}
