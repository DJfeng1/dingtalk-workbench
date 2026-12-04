/**
 * 钉钉消息发送封装：从工作台直接回复到群聊/私聊
 * 走 dws chat +messages-send（以 user 身份），即用户自己的账号发出。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadConfig, resolveDwsPath } from './config.mjs';

const execFileAsync = promisify(execFile);

/** 清理环境变量：空的 NO_PROXY/no_proxy 会让 dws 报 "invalid NO_PROXY entry" */
function cleanEnv() {
  const env = { ...process.env, NO_COLOR: '1' };
  for (const k of ['NO_PROXY', 'no_proxy', 'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy']) {
    if (!env[k] || !String(env[k]).trim()) delete env[k];
  }
  return env;
}

/**
 * 回复一条任务对应的原始消息。
 * @param {{conversationId, senderId, kind, content}} target
 * @param {string} text 要发送的回复文本
 */
export async function replyToTask(target, text) {
  const cfg = loadConfig();
  const dws = resolveDwsPath(cfg);
  if (!dws) throw new Error('找不到 dws 可执行文件，请检查 collector.dwsPath 配置');
  if (!text || !String(text).trim()) throw new Error('回复内容不能为空');

  const args = ['chat', '+messages-send', '--as', 'user'];

  if (target.kind === 'at' && target.conversationId) {
    // 群聊：用会话 ID 发到原群
    args.push('--group', String(target.conversationId));
  } else if (target.senderId) {
    // 私聊：用对方 openDingTalkId
    args.push('--open-dingtalk-id', String(target.senderId));
  } else {
    throw new Error('缺少回复目标（会话 ID 或发送人 ID）');
  }

  args.push('--text', String(text), '--yes');

  const { stdout } = await execFileAsync(dws, args, {
    timeout: 60000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    env: cleanEnv(),
  });

  // dws 成功时通常输出 JSON 或含成功提示；只要没抛异常即视为已提交
  const t = (stdout || '').trim();
  return { ok: true, raw: t.slice(0, 500) };
}
