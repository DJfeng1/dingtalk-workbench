/**
 * 媒体消息解析
 *
 * 设计原则：
 *  1) 零第三方依赖（沿用项目 Node 内置模块风格）
 *  2) 绝不因为正文为空而丢弃图片/语音/文件/视频消息
 *  3) 从 dws 真实字段生成可读描述（文件名/时长/数量等）
 *  4) OCR / 语音转写通过可选外部命令实现，配了就增强，没配就优雅降级
 *
 * dws 消息字段（im.message-list.v1）常见形态：
 *   messageType: 'text' | 'image' | 'voice' | 'audio' | 'file' | 'video' | 'location' | ...
 *   text: 文本；媒体消息可能为空或只是一句描述
 *   resourceRefs: [{ resourceType, mediaId, fileId, fileName, ... }]
 *   quotedMessage / forward_messages: 引用/转发子消息
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PATHS, resolveDwsPath, loadConfig } from './config.mjs';

const execFileAsync = promisify(execFile);

/** 归一化消息类型 */
export function normalizeMsgType(raw = {}) {
  const t = String(
    raw.messageType || raw.type || raw.msg_type || raw.msgType || ''
  ).toLowerCase();
  if (/image|picture|photo|img/.test(t)) return 'image';
  if (/voice|audio|record/.test(t)) return 'voice';
  if (/video/.test(t)) return 'video';
  if (/file|doc|attachment/.test(t)) return 'file';
  if (/location/.test(t)) return 'location';
  if (/profile|contact/.test(t)) return 'profile';
  if (/forward/.test(t)) return 'forward';
  return 'text';
}

function pick(o, keys) {
  for (const k of keys) {
    if (o && o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k];
  }
  return '';
}

function humanSize(bytes) {
  const n = Number(bytes);
  if (!n || n <= 0) return '';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

/**
 * 从 dws 原始消息里提取资源引用列表（尽力而为，字段名做兼容）
 */
export function extractResourceRefs(raw = {}) {
  let refs = raw.resourceRefs || raw.resource_refs || raw.resources || raw.attachments || [];
  if (!Array.isArray(refs)) refs = [];
  // 单个资源字段兜底
  if (refs.length === 0) {
    const one = pick(raw, ['mediaId', 'media_id', 'fileId', 'file_id', 'image', 'voice', 'file']);
    if (one) {
      refs = [
        typeof one === 'object'
          ? one
          : { mediaId: one, fileId: one },
      ];
    }
  }
  return refs.map((r) => (typeof r === 'string' ? { mediaId: r, fileId: r } : r));
}

/**
 * 清洗 dws 原始媒体占位符文本，例如
 *   [图片消息](mediaId=$iwEKAq...)        → [图片]
 *   [图片消息](mediaId=a)[图片消息](mediaId=b) → [图片 ×2]
 *   [文件消息](mediaId=xxx)               → [文件]
 * 采集内容里本身就可能带这种原始占位，必须在入库和展示前统一洗掉。
 */
export function cleanMediaPlaceholders(text) {
  let t = String(text || '');
  if (!t) return '';

  // dws CLI 的辅助提示语不是消息内容，先整段剔除
  t = t
    .replace(/注意[：:]\s*如需下载使用\s*dws\s+[\w\s-]*download[\w\s-]*命令下载[。.]?/gi, ' ')
    .replace(/fileId[：:]\s*[A-Za-z0-9+/=_-]{10,}/g, ' ');

  // 按类型统计出现次数（图片/视频/语音/文件/表情）
  const counts = {};
  t = t.replace(/\[(图片|视频|语音|音频|文件|表情|位置|名片)消息\]\(mediaId=[^)]*\)/gi, (_, kind) => {
    const k = kind === '音频' ? '语音' : kind;
    counts[k] = (counts[k] || 0) + 1;
    return ' ';
  });
  // 残留的 mediaId=(...) 片段
  t = t.replace(/\[[^\]]{0,20}\]\(mediaId=[^)]*\)/gi, ' ').replace(/mediaId=[^\s)\]]+/gi, ' ');

  const tags = Object.entries(counts)
    .map(([k, n]) => `[${k}${n > 1 ? ` ×${n}` : ''}]`)
    .join(' ');

  t = t.replace(/[ \t]{2,}/g, ' ').replace(/\s+\n/g, '\n').trim();
  if (!tags) return t;
  return t ? `${tags} ${t}` : tags;
}

/**
 * 生成媒体消息的可读描述（不下载资源时使用）
 * 返回 { text, msgType }
 */
export function describeMedia(raw = {}) {
  const type = normalizeMsgType(raw);
  const refs = extractResourceRefs(raw);
  const existing = String(pick(raw, ['text', 'content']) || '').trim();

  // 引用 / 合并转发：把子消息正文拼出来，避免只剩一条空壳
  const quoted = raw.quotedMessage || raw.quoted_message;
  const forwarded = raw.forward_messages || raw.forwardedMessages || raw.forwarded;
  const subTexts = [];
  if (quoted && quoted.text) subTexts.push(`引用：${quoted.text}`);
  if (Array.isArray(forwarded)) {
    for (const m of forwarded) {
      if (m && m.text) subTexts.push(m.text);
    }
  }

  let desc = '';
  switch (type) {
    case 'image': {
      const n = refs.length || Number(pick(raw, ['imageCount', 'count'])) || 1;
      desc = `[图片${n > 1 ? ` ×${n}` : ''}]`;
      break;
    }
    case 'voice': {
      const dur = pick(raw, ['duration', 'voiceDuration', 'durationMs']);
      let sec = '';
      if (dur) {
        let v = Number(dur);
        if (v > 1000) v = Math.round(v / 1000); // 毫秒
        if (v > 0 && v < 10000) sec = ` ${v}秒`;
      }
      desc = `[语音${sec}]`;
      break;
    }
    case 'video': {
      desc = '[视频]';
      break;
    }
    case 'file': {
      const name =
        pick(raw, ['fileName', 'file_name', 'filename', 'name']) ||
        refs.map((r) => pick(r, ['fileName', 'file_name', 'filename'])).find(Boolean);
      const size = pick(raw, ['fileSize', 'size']) || refs.map((r) => pick(r, ['fileSize', 'size'])).find(Boolean);
      desc = `[文件${name ? `: ${name}` : ''}${size ? ` · ${humanSize(size)}` : ''}]`;
      break;
    }
    case 'location': {
      const name = pick(raw, ['locationName', 'address', 'name']);
      desc = `[位置${name ? `: ${name}` : ''}]`;
      break;
    }
    case 'profile': {
      const name = pick(raw, ['contactName', 'name']);
      desc = `[名片${name ? `: ${name}` : ''}]`;
      break;
    }
    case 'forward': {
      desc = '[合并转发]';
      break;
    }
    default:
      desc = '';
  }

  // 合成：优先原文描述，再叠加媒体标签和引用/转发正文
  const parts = [];
  if (existing && existing !== desc) parts.push(existing);
  if (desc) parts.push(desc);
  if (subTexts.length) parts.push(subTexts.join('；'));
  const text = parts.join(' ') || (type !== 'text' ? `[${type}消息]` : '');

  return { text, msgType: type, refs };
}

/**
 * 可选：下载媒体资源到本地目录
 * 用 dws chat +chat-messages --download-resources，避免手工遍历资源引用
 */
export async function downloadResources(raw = {}) {
  const cfg = loadMediaConfig();
  if (!cfg.enabled || !cfg.download) return { ok: false, files: [], dir: '' };

  const cid = pick(raw, ['conversation_id', 'conversationId', 'openConversationId']);
  const mid = pick(raw, ['message_id', 'messageId', 'openMessageId']);
  if (!cid || !mid) return { ok: false, files: [], dir: '', error: '缺少会话/消息 ID' };

  const dws = resolveDwsPath();
  if (!dws) return { ok: false, files: [], dir: '', error: '找不到 dws' };

  const dir = path.join(PATHS.data, 'media', String(mid).replace(/[^\w-]/g, '_'));
  try {
    fs.mkdirSync(dir, { recursive: true });
    // 先用 +chat-messages 按消息所在会话定向查询并下载
    const args = [
      'chat', '+chat-messages',
      '--group', cid,
      '--download-resources',
      '--output-dir', dir,
      '--format', 'json',
    ];
    const { stdout } = await execFileAsync(dws, args, {
      timeout: 60000,
      env: { ...process.env, NO_COLOR: '1' },
    });
    let ledger = {};
    try {
      ledger = JSON.parse(stdout);
    } catch {}
    const files = listFilesRecursive(dir);
    return { ok: files.length > 0, files, dir, ledger };
  } catch (e) {
    return { ok: false, files: [], dir, error: String(e.message || e).slice(0, 300) };
  }
}

function listFilesRecursive(dir) {
  const out = [];
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) out.push(...listFilesRecursive(p));
      else if (e.isFile()) out.push(p);
    }
  } catch {}
  return out;
}

/** 读取媒体相关配置（带默认值） */
export function loadMediaConfig() {
  let cfg = {};
  try {
    cfg = loadConfig() || {};
  } catch {}
  const m = cfg.media || {};
  return {
    enabled: m.enabled !== false,
    download: m.download !== false,
    ocrCommand: m.ocrCommand || '',      // 例: python ocr.py {file}
    sttCommand: m.sttCommand || '',      // 例: python stt.py {file}
    maxChars: m.maxChars || 500,
  };
}

/**
 * 对已下载的文件做 OCR / 语音转写（外部命令，可选）
 * 命令模板用 {file} 占位符，命令 stdout 作为识别文本
 */
export async function transcribeFiles(files, msgType, cfg) {
  const template =
    msgType === 'image' ? cfg.ocrCommand : msgType === 'voice' ? cfg.sttCommand : '';
  if (!template || !files.length) return '';
  const texts = [];
  for (const file of files) {
    if (!/\.(png|jpe?g|webp|gif|bmp)$/i.test(file) && msgType === 'image') continue;
    if (!/\.(mp3|wav|m4a|aac|ogg|amr|silk|webm)$/i.test(file) && msgType === 'voice') continue;
    const cmd = template.replace(/\{file\}/g, `"${file}"`);
    try {
      const { stdout } = await execFileAsync(cmd, [], {
        timeout: 120000,
        shell: true,
        env: { ...process.env, NO_COLOR: '1' },
      });
      const t = String(stdout || '').trim();
      if (t) texts.push(t.slice(0, cfg.maxChars));
    } catch (e) {
      texts.push(`[识别失败: ${String(e.message || e).slice(0, 80)}]`);
    }
  }
  return texts.join(' ');
}

/**
 * 富化一条消息：下载资源 + OCR/转写，返回增强后的 content
 * 失败一律降级，不抛异常影响主流程
 */
export async function enrichMediaContent(msg, raw = {}) {
  const cfg = loadMediaConfig();
  if (!cfg.enabled) return null;
  const type = normalizeMsgType(raw);
  if (type === 'text') return null;

  const dl = await downloadResources(raw);
  if (!dl.ok || !dl.files.length) return null;
  const recognized = await transcribeFiles(dl.files, type, cfg);
  if (!recognized) return null;

  const base = String(msg.content || '').trim();
  return `${base} [识别: ${recognized}]`.trim();
}
