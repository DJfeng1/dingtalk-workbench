import { start } from './server.mjs';

// dws（钉钉 CLI）的网络库不认识 NO_PROXY 里带 CIDR 网段的条目（含 "/"）
// 和带方括号的 IPv6 条目（如 [::1]），遇到会报 "network: invalid NO_PROXY entry"
// 并以退出码 3 失败，导致登录/采集/发送全部假性失败（其实早就登录了）。
// 启动时剥掉这些条目和空值，只保留简单域名/IP，所有 dws 子进程都会继承干净环境。
function cleanNoProxy(env) {
  for (const key of ['NO_PROXY', 'no_proxy']) {
    const val = env[key];
    if (!val) continue;
    const kept = val.split(',').map((s) => s.trim())
      .filter((s) => s && !s.includes('/') && !s.startsWith('['));
    env[key] = kept.join(',');
  }
  return env;
}
cleanNoProxy(process.env);

start().catch((e) => {
  console.error('启动失败:', e);
  process.exit(1);
});

process.on('SIGINT', () => {
  console.log('\n正在关闭…');
  process.exit(0);
});
process.on('uncaughtException', (e) => {
  console.error('[uncaught]', e);
});
process.on('unhandledRejection', (e) => {
  console.error('[unhandledRejection]', e);
});
