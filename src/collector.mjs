/**
 * 采集器
 * 1) 实时：spawn `dws event +listen-im` 长连接，读 NDJSON
 * 2) 补拉：定时用 `dws chat +at-me` / `+chat-messages` 拉历史，防止漏消息
 */
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadConfig, resolveDwsPath, PATHS } from './config.mjs';
import { describeMedia, normalizeMsgType, cleanMediaPlaceholders } from './media.mjs';
import fs from 'node:fs';
import path from 'node:path';

const execFileAsync = promisify(execFile);

export const bus = new EventEmitter();
bus.setMaxListeners(50);

const state = {
  running: false,
  atMe: { status: 'stopped', pid: null, startedAt: null, lastEventAt: null, count: 0, error: null, restarts: 0, gen: 0 },
  direct: { status: 'stopped', pid: null, startedAt: null, lastEventAt: null, count: 0, error: null, restarts: 0, gen: 0 },
  backfill: { status: 'idle', lastRunAt: null, lastResult: null },
  restartTimers: new Set(),
};

function clearRestartTimers() {
  for (const t of state.restartTimers) clearTimeout(t);
  state.restartTimers.clear();
}

export function getCollectorState() {
  const cfg = loadConfig();
  const pick = (s) => ({
    status: s.status,
    pid: s.pid,
    startedAt: s.startedAt,
    lastEventAt: s.lastEventAt,
    count: s.count,
    error: s.error,
    restarts: s.restarts,
  });
  return {
    running: state.running,
    atMe: pick(state.atMe),
    direct: pick(state.direct),
    backfill: {
      status: state.backfill.status,
      lastRunAt: state.backfill.lastRunAt,
      lastResult: state.backfill.lastResult,
    },
    dwsPath: resolveDwsPath(cfg),
    enabled: cfg.collector.enabled,
  };
}

function logLine(tag, line) {
  const ts = new Date().toISOString();
  const s = `[${ts}] [${tag}] ${line}\n`;
  try {
    fs.mkdirSync(PATHS.logs, { recursive: true });
    fs.appendFileSync(path.join(PATHS.logs, 'collector.log'), s, 'utf8');
  } catch {}
}

/** 从事件 payload 抽取标准消息对象 */
function extractEvent(evt, kind) {
  if (!evt || typeof evt !== 'object') return null;

  const msgType = normalizeMsgType(evt);
  const rawContent = evt.content ?? evt.text ?? '';

  // 图片/语音/文件等媒体消息正文常为空：用媒体描述代替，绝不丢弃
  let content = String(rawContent || '');
  if (!content.trim()) {
    const described = describeMedia(evt);
    content = described.text;
  }
  // dws 会在正文里塞原始占位符 [图片消息](mediaId=…)，统一洗成 [图片] 这类可读标签
  content = cleanMediaPlaceholders(content);
  // 连描述都生成不出来（既无正文也无类型线索）才丢弃
  if (!content.trim()) return null;

  return {
    kind,
    messageId: evt.message_id || evt.messageId || null,
    eventId: evt.event_id || evt.eventId || null,
    conversationId: evt.conversation_id || evt.conversationId || null,
    conversationName:
      evt.conversation_name || evt.conversationName || evt.conversation_title || null,
    sender: evt.sender || evt.sender_name || evt.senderName || null,
    senderId: evt.sender_open_dingtalk_id || evt.senderId || null,
    content,
    msgType: evt.type || evt.msg_type || msgType,
    createTime: evt.create_time || evt.createTime || null,
    eventTime: Number(evt.event_time || evt.timestamp || Date.now()) || Date.now(),
    raw: evt,
  };
}

/**
 * 启动一个监听子进程
 * kind: 'at-me' | 'all-direct'
 */
function spawnListener(intent, kind, cfg) {
  const dws = resolveDwsPath(cfg);
  if (!dws) {
    const err = '找不到 dws 可执行文件，请在 config.json 里设置 collector.dwsPath';
    logLine(intent, err);
    return null;
  }

  const args = ['event', '+listen-im', '--kind', intent, '--events', 'message', '-f', 'ndjson'];

  // .cmd/.bat 在 Node 18.20+ 无法直接 spawn（EINVAL），需要走 shell
  const isScript = /\.(cmd|bat)$/i.test(dws);

  logLine(intent, `spawn: "${dws}" ${args.join(' ')}${isScript ? ' (shell)' : ''}`);

  const child = spawn(isScript ? `"${dws}"` : dws, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: isScript,
    env: { ...process.env, NO_COLOR: '1' },
  });

  const slot = intent === 'at-me' ? state.atMe : state.direct;

  // 代际号：每次 spawn 递增，旧进程的 exit 事件若晚到则被忽略，防止重复 spawn
  const myGen = ++slot.gen;

  slot.pid = child.pid;
  slot.status = 'connecting';
  slot.startedAt = Date.now();
  slot.error = null;

  const rl = readline.createInterface({ input: child.stdout });

  rl.on('line', (line) => {
    const t = line.trim();
    if (!t) return;
    if (!t.startsWith('{')) {
      // 非 JSON 行：通常是状态提示
      if (t.includes('ready') || t.includes('connected')) {
        slot.status = 'connected';
      }
      return;
    }
    let evt;
    try {
      evt = JSON.parse(t);
    } catch {
      return;
    }
    const msg = extractEvent(evt, kind);
    if (!msg) return;

    slot.status = 'connected';
    slot.lastEventAt = Date.now();
    slot.count += 1;
    logLine(intent, `event: ${msg.sender} | ${String(msg.content).slice(0, 60)}`);
    bus.emit('message', msg);
  });

  let stderrBuf = '';
  child.stderr.on('data', (d) => {
    const s = d.toString();
    stderrBuf += s;
    if (stderrBuf.length > 8000) stderrBuf = stderrBuf.slice(-4000);
    for (const line of s.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      if (t.includes('ready event_key')) {
        slot.status = 'connected';
        logLine(intent, t);
      } else if (/error|fail|denied|invalid/i.test(t) && !/0 error/i.test(t)) {
        slot.error = t.slice(0, 300);
        logLine(intent, `stderr: ${t}`);
      }
    }
  });

  child.on('error', (e) => {
    if (myGen !== slot.gen) return;
    slot.status = 'error';
    slot.error = String(e.message || e);
    logLine(intent, `spawn error: ${slot.error}`);
  });

  // 用 close 而非 exit：ENOENT 时只有 error+close，不会有 exit，否则 autoRestart 永不触发
  child.on('close', (code, signal) => {
    // 代际号不匹配说明这是被主动停止的旧进程，忽略它的退出
    if (myGen !== slot.gen) return;

    slot.status = 'stopped';
    slot.pid = null;
    logLine(intent, `close code=${code} signal=${signal}`);

    if (!state.running) return;
    if (cfg.collector.autoRestart) {
      slot.restarts += 1;
      slot.status = 'restarting';
      const delay = Math.max(1000, cfg.collector.restartDelayMs || 4000);
      logLine(intent, `将在 ${delay}ms 后重启（第 ${slot.restarts} 次）`);

      const timer = setTimeout(() => {
        state.restartTimers.delete(timer);
        if (!state.running) return;
        // 重启前再确认代际号，避免被 stop/restart 打断后仍启动
        if (myGen !== slot.gen) return;
        const c = loadConfig();
        const ch = spawnListener(intent, kind, c);
        if (ch) {
          if (intent === 'at-me') state._atChild = ch;
          else state._dmChild = ch;
        }
      }, delay);
      state.restartTimers.add(timer);
    }
  });

  return child;
}

export function startCollector() {
  const cfg = loadConfig();
  if (!cfg.collector.enabled) {
    logLine('collector', '配置中已禁用采集');
    return { ok: false, error: 'collector disabled' };
  }
  if (state.running) return { ok: true, already: true };

  state.running = true;

  if (cfg.collector.watchAtMe) {
    state._atChild = spawnListener('at-me', 'at', cfg);
  }
  if (cfg.collector.watchDirect) {
    state._dmChild = spawnListener('all-direct', 'dm', cfg);
  }

  // 启动补拉
  if (cfg.collector.backfillOnStart) {
    setTimeout(() => runBackfill(cfg.collector.backfillHours).catch(() => {}), 2500);
  }
  if (cfg.collector.backfillIntervalMin > 0) {
    const ms = cfg.collector.backfillIntervalMin * 60 * 1000;
    state._backfillTimer = setInterval(() => {
      runBackfill(loadConfig().collector.backfillHours).catch(() => {});
    }, ms);
  }

  return { ok: true };
}

export function stopCollector() {
  state.running = false;
  clearRestartTimers();
  if (state._backfillTimer) {
    clearInterval(state._backfillTimer);
    state._backfillTimer = null;
  }
  // 先递增代际号，让旧进程的 close 事件失效，避免触发重启
  state.atMe.gen++;
  state.direct.gen++;

  for (const c of [state._atChild, state._dmChild]) {
    if (c && !c.killed) {
      try {
        c.kill();
      } catch {}
    }
  }
  state._atChild = null;
  state._dmChild = null;
  state.atMe.status = 'stopped';
  state.atMe.pid = null;
  state.direct.status = 'stopped';
  state.direct.pid = null;
  return { ok: true };
}

export function restartCollector() {
  stopCollector();
  setTimeout(() => startCollector(), 500);
  return { ok: true };
}/** 运行 dws 命令并解析 JSON */
async function runDws(args, timeoutMs = 60000) {
  const cfg = loadConfig();
  const dws = resolveDwsPath(cfg);
  if (!dws) throw new Error('找不到 dws');

  const { stdout } = await execFileAsync(dws, args, {
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, NO_COLOR: '1' },
  });
  const t = stdout.trim();
  if (!t) return null;
  // 可能前后有杂行，取第一个 { 开始
  const s = t.indexOf('{');
  if (s < 0) return null;
  return JSON.parse(t.slice(s));
}

function fmtTime(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function parseDingTime(s) {
  if (!s) return Date.now();
  const t = new Date(String(s).replace(/-/g, '/')).getTime();
  return Number.isFinite(t) ? t : Date.now();
}

/** 获取「我自己」的 userId / openDingtalkId，用于过滤自己发的消息 */
let selfIds = null;
export async function getSelfIds() {
  if (selfIds) return selfIds;
  try {
    const r = await runDws(['contact', 'whoami', '--format', 'json'], 30000);
    const u = r?.result?.[0] || r?.result || {};
    const model = u.orgEmployeeModel || u;
    selfIds = {
      userId: model.userId || u.userId || null,
      openId: model.openDingtalkId || u.openDingtalkId || null,
      name: model.orgUserName || u.orgUserName || null,
    };
  } catch {
    selfIds = { userId: null, openId: null, name: null };
  }
  return selfIds;
}

/** 判断这条消息是不是我自己发的 */
function isSelf(it, self) {
  if (!self) return false;
  if (it.senderId && (it.senderId === self.openId || it.senderId === self.userId)) return true;
  if (it.sender && self.name && it.sender === self.name) return true;
  return false;
}

/**
 * 历史补拉：拉最近的 @我 消息
 */
async function backfillAtMe(hours) {
  const now = new Date();
  const start = new Date(now.getTime() - hours * 3600 * 1000);
  const cutoff = start.getTime();

  // 主路径：+at-me 支持时间窗
  let res = await runDws(
    ['chat', '+at-me', '--start', fmtTime(start), '--end', fmtTime(now), '--format', 'json'],
    120000
  ).catch(() => null);

  if (!res) {
    res = await runDws(['chat', '+at-me', '--format', 'json'], 120000).catch(() => null);
  }

  const items = res?.items || [];
  const self = await getSelfIds();
  const msgs = [];
  for (const it of items) {
    const txt = it.text || it.content;
    const described = describeMedia(it);
    const txtFinal = cleanMediaPlaceholders(txt || described.text);
    if (!txtFinal.trim()) continue;
    if (isSelf(it, self)) continue;

    const et = parseDingTime(it.time || it.createTime);
    // 兜底路径可能不带时间窗，统一按 cutoff 过滤，避免把全部历史灌进库
    if (et < cutoff) continue;

    msgs.push({
      kind: 'at',
      messageId: it.messageId || it.message_id || null,
      eventId: null,
      conversationId: it.conversationId || it.conversation?.openConversationId || null,
      conversationName: it.conversation?.name || it.conversationName || null,
      sender: it.sender || null,
      senderId: it.senderId || null,
      content: String(txtFinal),
      msgType: it.messageType || described.msgType || 'text',
      createTime: it.time || it.createTime || null,
      eventTime: et,
      raw: it,
    });
    // 单次补拉上限，防止异常情况下一次性灌入过多消息
    if (msgs.length >= 500) break;
  }
  return msgs;
}

/**
 * 历史补拉：私聊
 * 用 +chat-list --types p2p 拿到会话，再逐会话拉最近消息
 */
async function backfillDirect(hours) {
  const convRes = await runDws(
    ['chat', '+chat-list', '--types', 'p2p', '--page-size', '50', '--sort', 'active_time', '--format', 'json'],
    90000
  ).catch(() => null);

  const list = convRes?.chats || convRes?.items || convRes?.conversations || [];
  const cutoff = Date.now() - hours * 3600 * 1000;
  const self = await getSelfIds();
  const msgs = [];

  // 只拉最近活跃的会话，避免大量请求
  const active = list
    .filter((c) => {
      const t = c.lastMsgCreateAt ? new Date(c.lastMsgCreateAt).getTime() : 0;
      return !t || t >= cutoff;
    })
    .slice(0, 30);

  for (const conv of active) {
    const cid = conv.openConversationId || conv.conversationId || conv.id;
    if (!cid) continue;
    const cname = conv.name || conv.title || null;
    let r;
    try {
      r = await runDws(
        ['chat', '+chat-messages', '--open-conversation-id', cid, '--limit', '30', '--format', 'json'],
        60000
      );
    } catch {
      continue;
    }
    const items = r?.messages || r?.items || [];
    for (const it of items) {
      const txt = it.text || it.content;
      const described = describeMedia(it);
      const txtFinal = cleanMediaPlaceholders(txt || described.text);
      if (!txtFinal.trim()) continue;
      if (isSelf(it, self)) continue;
      const et = parseDingTime(it.createTime || it.time);
      if (et < cutoff) continue;
      msgs.push({
        kind: 'dm',
        messageId: it.messageId || it.message_id || null,
        eventId: null,
        conversationId: it.conversationId || cid,
        conversationName: cname,
        sender: it.sender || it.senderName || null,
        senderId: it.senderId || null,
        content: String(txtFinal),
        msgType: it.messageType || described.msgType || 'text',
        createTime: it.createTime || it.time || null,
        eventTime: et,
        raw: it,
      });
    }
    await new Promise((r2) => setTimeout(r2, 150));
  }
  return msgs;
}

/** 执行一次补拉，emit 'message' 让上层落库 */
export async function runBackfill(hours = 72) {
  if (state.backfill.status === 'running') return { skipped: true };
  state.backfill.status = 'running';
  const started = Date.now();
  const result = { at: 0, dm: 0, errors: [] };

  const cfg = loadConfig();

  try {
    if (cfg.collector.watchAtMe) {
      try {
        const msgs = await backfillAtMe(hours);
        for (const m of msgs) bus.emit('message', m);
        result.at = msgs.length;
      } catch (e) {
        result.errors.push(`at: ${e.message}`);
      }
    }
    if (cfg.collector.watchDirect) {
      try {
        const msgs = await backfillDirect(hours);
        for (const m of msgs) bus.emit('message', m);
        result.dm = msgs.length;
      } catch (e) {
        result.errors.push(`dm: ${e.message}`);
      }
    }
  } finally {
    state.backfill.status = 'idle';
    state.backfill.lastRunAt = Date.now();
    state.backfill.lastResult = { ...result, ms: Date.now() - started };
    logLine('backfill', JSON.stringify(state.backfill.lastResult));
  }
  return result;
}
