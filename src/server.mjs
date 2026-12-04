/**
 * HTTP 服务：REST API + SSE 实时推送 + 静态资源
 * 零依赖，仅用 Node 内置模块
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig, ensureConfigFile, ensureDirs, PATHS, DEFAULT_CONFIG, resolveDwsPath } from './config.mjs';
import * as db from './db.mjs';
import { bus, startCollector, stopCollector, restartCollector, getCollectorState, runBackfill, getSelfIds } from './collector.mjs';
import { summarize } from './summarizer.mjs';
import { generateDailyReport, generateWeeklyReport, buildActivityLogText } from './report.mjs';
import { enrichMediaContent } from './media.mjs';
import { startScheduler, stopScheduler, fireDaily } from './scheduler.mjs';
import { checkReminders, snapshotTasks } from './reminder.mjs';
import { replyToTask } from './send.mjs';
import { VERSION } from './version.mjs';
import { checkUpdate, downloadUpdate, installUpdate, readUpdateState, writeUpdateState } from './update.mjs';
import { getUsage, ERROR_HINTS, probeChannels, chat, testProxy } from './llm.mjs';
import { groupByTopic } from './topics.mjs';
import { checkLogin, loginWithDevice, logout, getLoginState, loginBus, resetLoginState, cleanupStaleLocks } from './login.mjs';
import { randomBytes } from 'node:crypto';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

// ---------------- SSE ----------------
const sseClients = new Set();
const SSE_MAX_CLIENTS = 20;
const SSE_MAX_BUFFER = 1 << 20; // 1MB 背压上限

function sseSend(res, event, data) {
  try {
    // 背压保护：慢客户端缓冲过大直接断开，避免内存无限增长
    if (res.writableLength > SSE_MAX_BUFFER) {
      sseClients.delete(res);
      try {
        res.destroy();
      } catch {}
      return;
    }
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {}
}

function broadcast(event, data) {
  for (const res of sseClients) sseSend(res, event, data);
}

// ---------------- 过滤规则 ----------------
function passesFilters(msg, cfg) {
  const f = cfg.filters;
  const content = String(msg.content || '');
  const sender = String(msg.sender || '');
  const conv = String(msg.conversationName || '');

  const hit = (arr, text) =>
    (arr || []).some((k) => k && text.toLowerCase().includes(String(k).toLowerCase()));

  if (hit(f.ignoreSenders, sender)) return { ok: false, reason: 'ignoreSenders' };
  if (hit(f.ignoreConversations, conv)) return { ok: false, reason: 'ignoreConversations' };
  if (hit(f.ignoreKeywords, content)) return { ok: false, reason: 'ignoreKeywords' };

  if ((f.includeKeywords || []).length > 0) {
    if (!hit(f.includeKeywords, content)) return { ok: false, reason: 'includeKeywords' };
  }

  if (content.trim().length < (f.minContentLength || 0)) {
    return { ok: false, reason: 'minContentLength' };
  }
  return { ok: true };
}

// ---------------- 消息入库 + 排队总结 ----------------
const summarizeQueue = [];
const inflight = new Set();
let summarizeRunning = 0;

function enqueueSummarize(id) {
  // 队列里、或正在跑的都跳过，避免同一条消息并发总结（双倍计费 + 覆盖结果）
  if (inflight.has(id) || summarizeQueue.includes(id)) return;
  summarizeQueue.push(id);
  pumpQueue();
}

async function pumpQueue() {
  const cfg = loadConfig();
  const conc = Math.max(1, cfg.summarizer.concurrency || 3);
  while (summarizeRunning < conc && summarizeQueue.length > 0) {
    const id = summarizeQueue.shift();
    if (inflight.has(id)) continue;
    inflight.add(id);
    summarizeRunning++;
    processOne(id)
      .catch((e) => console.warn('[summarize] error', e.message))
      .finally(() => {
        inflight.delete(id);
        summarizeRunning--;
        setImmediate(pumpQueue);
      });
  }
}

async function processOne(id) {
  const row = db.getMessage(id);
  if (!row) return;
  if (!loadConfig().summarizer.enabled) {
    db.skipSummary(id, 'summarizer disabled');
    return;
  }
  // 媒体消息：尝试下载资源并做 OCR / 语音转写，增强总结输入
  let workRow = row;
  try {
    let raw = null;
    try { raw = row.raw ? JSON.parse(row.raw) : null; } catch {}
    const enriched = await enrichMediaContent(row, raw || {});
    if (enriched) workRow = { ...row, content: enriched };
  } catch (e) {
    console.warn('[media] enrich failed', e.message);
  }
  const res = await summarize(workRow);
  if (res.ok) {
    db.saveSummary(id, res.data, res.model);
    broadcast('summary', { id, summary: res.data, model: res.model });
  } else if (res.skipped) {
    db.skipSummary(id, res.error);
  } else {
    db.failSummary(id, res.error);
    broadcast('summary-failed', { id, error: res.error, errorType: res.errorType });
  }
  broadcast('stats', db.stats());
}

/** 采集到一条消息 */
async function handleIncoming(msg) {
  const cfg = loadConfig();

  // 自己发的消息（all-direct 会把发件箱也推上来）：单独以 kind='out' 入库，
  // 不再丢弃，供「我发出的」视图总结我承诺过的事。
  let isOut = false;
  const self = await getSelfIds();
  if (self) {
    isOut =
      (msg.senderId && (msg.senderId === self.openId || msg.senderId === self.userId)) ||
      (msg.sender && self.name && msg.sender === self.name);
  }
  const incoming = isOut ? { ...msg, kind: 'out', sender: msg.sender || self?.name || '我' } : msg;

  const verdict = passesFilters(incoming, cfg);
  const r = db.insertMessage(incoming);
  if (!r.inserted) return;

  if (!verdict.ok) {
    db.skipSummary(r.id, `filtered: ${verdict.reason}`);
    broadcast('message', { id: r.id, skipped: true, reason: verdict.reason });
    return;
  }

  broadcast('message', { id: r.id, kind: incoming.kind, sender: incoming.sender, content: incoming.content });
  broadcast('stats', db.stats());
  enqueueSummarize(r.id);
}

bus.on('message', (m) => {
  handleIncoming(m).catch((e) => console.warn('[handleIncoming]', e.message));
});

// ---------------- 工具 ----------------
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 4 * 1024 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  let decoded;
  try {
    decoded = decodeURIComponent(rel.split('?')[0]);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Bad Request');
  }

  const norm = path.normalize(path.join(PATHS.public, decoded));

  // 用 path.relative 判断越界，避免 public-secret 这类同前缀目录绕过
  const relPath = path.relative(PATHS.public, norm);
  if (relPath.startsWith('..') || path.isAbsolute(relPath)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Forbidden');
  }

  if (!fs.existsSync(norm) || !fs.statSync(norm).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not Found');
  }
  const ext = path.extname(norm).toLowerCase();
  const data = fs.readFileSync(norm);
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': data.length,
    'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
  });
  res.end(data);
}

function clampInt(v, def, min, max) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, n));
}

function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function classifyHint(err) {
  const s = String(err || '');
  if (/402|insufficient|需要付款|payment required/i.test(s)) return 'no_credit';
  if (/429|rate.?limit|free-models-per-day|额度/i.test(s)) return 'quota';
  if (/401|unauthorized|invalid.?api.?key/i.test(s)) return 'auth';
  if (/timeout|aborted/i.test(s)) return 'timeout';
  if (/ENOTFOUND|ECONNREFUSED|fetch failed/i.test(s)) return 'network';
  return 'unknown';
}

// ---------------- 路由 ----------------
async function handleApi(req, res, urlObj) {
  const p = urlObj.pathname;
  const q = urlObj.searchParams;
  const method = req.method;

  // ---- 状态 ----
  if (p === '/api/health' && method === 'GET') {
    const cfg = loadConfig();
    const login = await checkLogin();
    return json(res, 200, {
      ok: true,
      version: VERSION,
      node: process.version,
      dwsPath: resolveDwsPath(cfg),
      login,
      collector: getCollectorState(),
      summarizer: {
        enabled: cfg.summarizer.enabled,
        channels: cfg.summarizer.channels,
        usage: getUsage(),
      },
      queue: { pending: summarizeQueue.length, running: summarizeRunning },
      sseClients: sseClients.size,
      uptimeSec: Math.floor(process.uptime()),
    });
  }

  // ---- 消息列表 ----
  if (p === '/api/messages' && method === 'GET') {
    const kind = q.get('kind') || undefined;
    const limit = clampInt(q.get('limit'), 40, 1, 200);
    const offset = clampInt(q.get('offset'), 0, 0, 1e9);
    const search = q.get('search') || undefined;
    const since = q.get('since') ? clampInt(q.get('since'), 0, 0, Number.MAX_SAFE_INTEGER) : undefined;
    const starred = q.get('starred') === '1';
    const archived = q.get('archived') === '1' ? true : q.get('archived') === '0' ? false : undefined;
    const priority = q.get('priority') || undefined;

    const r = db.listMessages({ kind, limit, offset, search, since, starred, archived, priority });
    return json(res, 200, r);
  }

  // ---- 单条消息 ----
  const msgMatch = p.match(/^\/api\/messages\/([^/]+)$/);
  if (msgMatch) {
    const id = decodeURIComponent(msgMatch[1]);
    if (method === 'DELETE') {
      db.deleteMessage(id);
      broadcast('stats', db.stats());
      return json(res, 200, { ok: true });
    }
    if (method === 'GET') {
      const row = db.getMessage(id);
      if (!row) return json(res, 404, { error: 'not found' });
      return json(res, 200, row);
    }
  }

  // ---- 星标 / 归档 ----
  // ---- 直接回复钉钉（从任务卡/消息卡）----
  if (p === '/api/reply' && method === 'POST') {
    const body = await readBody(req).catch(() => ({}));
    const id = body.id;
    const text = String(body.text || '');
    if (!id) return json(res, 400, { error: '缺少 id' });
    if (!text.trim()) return json(res, 400, { error: '回复内容为空' });
    const msg = db.getMessage(id);
    if (!msg) return json(res, 404, { error: '消息不存在' });
    try {
      const r = await replyToTask(
        { conversationId: msg.conversationId, senderId: msg.senderId, kind: msg.kind },
        text
      );
      db.logActivity({ taskRef: id, taskTitle: msg.summary?.task || msg.content?.slice(0, 40), action: 'reply', note: text.slice(0, 200) });
      broadcast('activity', { ref: id });
      return json(res, 200, { ok: true, raw: r.raw });
    } catch (e) {
      return json(res, 500, { error: `发送失败: ${e.message}` });
    }
  }

  const actionMatch = p.match(/^\/api\/messages\/([^/]+)\/(star|archive|summarize)$/);
  if (actionMatch && method === 'POST') {
    const id = decodeURIComponent(actionMatch[1]);
    const act = actionMatch[2];
    const body = await readBody(req).catch(() => ({}));

    if (act === 'star') {
      db.setStar(id, !!body.starred);
    } else if (act === 'archive') {
      db.setArchived(id, !!body.archived);
    } else if (act === 'summarize') {
      db.getDb?.();
      enqueueSummarize(id);
    }
    broadcast('stats', db.stats());
    return json(res, 200, { ok: true });
  }

  // ---- 统计 ----
  if (p === '/api/stats' && method === 'GET') {
    return json(res, 200, db.stats());
  }

  // ---- 任务看板 ----
  if (p === '/api/tasks' && method === 'GET') {
    const limit = clampInt(q.get('limit'), 300, 1, 500);
    const items = db.listTasks({ limit });
    // 按状态分桶，前端直接渲染三列
    const board = { todo: [], doing: [], done: [] };
    for (const it of items) {
      const st = db.BOARD_STATUSES.includes(it.boardStatus) ? it.boardStatus : 'todo';
      board[st].push(it);
    }

    // 事项归并：把聊同一件事的多条任务合成一个事项，避免看板一张卡一条消息太零碎
    const wantGroups = q.get('grouped') !== '0';
    let topics = [];
    if (wantGroups) {
      topics = groupByTopic(items);
      // 归并后重新分桶（用事项组的状态）
      board.todo = [];
      board.doing = [];
      board.done = [];
      for (const g of topics) {
        const st = db.BOARD_STATUSES.includes(g.status) ? g.status : 'todo';
        board[st].push(g);
      }
    }

    return json(res, 200, {
      items,
      board,
      total: items.length,
      grouped: wantGroups,
      topicCount: wantGroups ? topics.length : items.length,
    });
  }

  // ---- 任务状态流转（拖拽 / 点击） ----
  if (p === '/api/tasks/status' && method === 'POST') {
    const body = await readBody(req);
    const ref = String(body.ref || '');
    const status = String(body.status || '');
    const note = body.note ? String(body.note).slice(0, 500) : null;

    if (!ref || !db.BOARD_STATUSES.includes(status)) {
      return json(res, 400, { error: 'ref 或 status 无效' });
    }

    const isManual = ref.startsWith('manual:');
    let result;
    let title = '';

    if (isManual) {
      const cur = db.listTasks({ limit: 500 }).find((x) => x.id === ref);
      title = cur?.title || '';
      result = db.setManualTaskStatus(ref, status, note);
    } else {
      // 用 AI 提炼后的 task 作为日志标题，回退到 intent，最后才是原始消息
      const task = db.getTaskTitle(ref);
      title = task || db.getMessage(ref)?.content?.slice(0, 40) || '';
      result = db.setTaskStatus(ref, status, note);
    }

    // 记录操作日志（供钉钉日志汇报）
    if (result.from !== result.to) {
      db.logActivity({
        taskRef: ref,
        taskTitle: title,
        action: 'move',
        fromStatus: result.from,
        toStatus: result.to,
        note,
      });
    }

    broadcast('task-status', { ref, status, from: result.from });
    broadcast('activity', { ref, status });
    return json(res, 200, { ok: true, ...result });
  }

  // ---- 手动创建任务 ----
  if (p === '/api/tasks/manual' && method === 'POST') {
    const body = await readBody(req);
    const title = String(body.title || '').trim();
    if (!title) return json(res, 400, { error: '标题不能为空' });

    const t = db.createManualTask({
      title: title.slice(0, 200),
      detail: body.detail ? String(body.detail).slice(0, 2000) : null,
      priority: ['high', 'medium', 'low'].includes(body.priority) ? body.priority : 'medium',
      due: body.due ? String(body.due).slice(0, 40) : null,
      category: body.category ? String(body.category).slice(0, 20) : '手动添加',
    });

    db.logActivity({
      taskRef: t.id,
      taskTitle: t.title,
      action: 'create',
      toStatus: 'todo',
      note: t.detail,
    });

    broadcast('task-created', { id: t.id });
    broadcast('activity', {});
    return json(res, 200, { ok: true, task: t });
  }

  // ---- 修改 / 删除手动任务 ----
  const manualMatch = p.match(/^\/api\/tasks\/manual\/([^/]+)$/);
  if (manualMatch) {
    const id = decodeURIComponent(manualMatch[1]);
    if (method === 'PUT' || method === 'PATCH') {
      const body = await readBody(req);
      const t = db.updateManualTask(id, {
        title: body.title ? String(body.title).slice(0, 200) : undefined,
        detail: body.detail !== undefined ? String(body.detail).slice(0, 2000) : undefined,
        priority: ['high', 'medium', 'low'].includes(body.priority) ? body.priority : undefined,
        due: body.due !== undefined ? String(body.due).slice(0, 40) : undefined,
        category: body.category ? String(body.category).slice(0, 20) : undefined,
      });
      if (!t) return json(res, 404, { error: '任务不存在' });
      db.logActivity({ taskRef: id, taskTitle: t.title, action: 'update' });
      broadcast('activity', {});
      return json(res, 200, { ok: true, task: t });
    }
    if (method === 'DELETE') {
      const title = db.deleteManualTask(id);
      db.logActivity({ taskRef: id, taskTitle: title, action: 'delete' });
      broadcast('task-deleted', { id });
      broadcast('activity', {});
      return json(res, 200, { ok: true });
    }
  }

  // ---- 操作日志 ----
  if (p === '/api/activity' && method === 'GET') {
    const limit = clampInt(q.get('limit'), 100, 1, 500);
    const days = q.get('days') ? clampInt(q.get('days'), 1, 1, 90) : null;
    const since = days ? Date.now() - days * 86400000 : null;
    const items = db.listActivity({ limit, since });
    return json(res, 200, { items, text: buildActivityLogText({ since, limit }) });
  }

  // ---- 日报 ----
  if (p === '/api/report/daily' && method === 'GET') {
    const day = q.get('day') || todayStr();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json(res, 400, { error: 'day 格式应为 YYYY-MM-DD' });

    const saved = db.getDailyReport(day);
    const available = db.listDailyReports(60);

    // 当天数据概况：让用户知道「这天有没有东西可写」
    const digest = db.dayDigest(day);
    const dayStats = {
      msgTotal: digest.msgCount.reduce((s, x) => s + x.c, 0),
      atCount: digest.msgCount.find((x) => x.kind === 'at')?.c || 0,
      dmCount: digest.msgCount.find((x) => x.kind === 'dm')?.c || 0,
      done: digest.doneMsg.length + digest.doneManual.length,
      doing: digest.openMsg.filter((x) => x.board_status === 'doing').length,
      todo: digest.openMsg.filter((x) => x.board_status === 'todo').length,
      newTasks: digest.newFromMsg.length + digest.newManual.length,
    };

    return json(res, 200, { day, report: saved, available, dayStats, days: db.listReportDays({ limit: 120 }) });
  }

  if (p === '/api/report/daily' && method === 'POST') {
    const body = await readBody(req).catch(() => ({}));
    const day = body.day || todayStr();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json(res, 400, { error: 'day 格式应为 YYYY-MM-DD' });
    // 不允许生成未来的日报
    if (day > todayStr()) return json(res, 400, { error: '还不能给未来的日期生成日报' });

    const digest = db.dayDigest(day);
    const hasData =
      digest.msgCount.length > 0 ||
      digest.doneMsg.length > 0 ||
      digest.doneManual.length > 0 ||
      digest.openMsg.length > 0 ||
      digest.openManual.length > 0 ||
      digest.activities.length > 0;

    if (!hasData && !body.force) {
      return json(res, 200, {
        ok: false,
        empty: true,
        day,
        error: `${day} 没有任何消息或任务记录，生成出来会是空的。`,
        hint: '可以在「补录事项」里手动补一条，或确认日期是否正确。',
      });
    }

    const r = await generateDailyReport(day);
    broadcast('report', { day });
    return json(res, 200, {
      ok: true,
      ...r,
      hint: r.aiError ? ERROR_HINTS[classifyHint(r.aiError)] || r.aiError : null,
    });
  }

  // ---- AI 额度状态 ----
  if (p === '/api/ai/usage' && method === 'GET') {
    const cfg = loadConfig();
    return json(res, 200, {
      ...getUsage(),
      channelsOrder: cfg.summarizer.channels,
      enabled: cfg.summarizer.enabled,
    });
  }

  // ---- AI 通道探测 ----
  if (p === '/api/ai/channels' && method === 'GET') {
    const channels = await probeChannels();
    return json(res, 200, { channels });
  }

  // ---- 测试代理 ----
  if (p === '/api/ai/test-proxy' && method === 'POST') {
    const body = await readBody(req).catch(() => ({}));
    // 优先用传入的地址（用户可能刚改还没保存），否则用配置里的
    const cfg = loadConfig();
    const proxyUrl = body.proxy !== undefined ? String(body.proxy) : cfg.summarizer.proxy || '';
    const r = await testProxy(proxyUrl);
    return json(res, 200, r);
  }

  // ---- 测试 AI 连接 ----
  if (p === '/api/ai/test' && method === 'POST') {
    // 逐个通道测试，返回每个通道的真实结果，方便定位问题
    const cfg = loadConfig();
    const order = (cfg.summarizer.channels || []).filter((c) => c !== 'rules');
    const results = [];

    for (const ch of order) {
      const r = await chat({
        system: '你是助手，只回答一个词。',
        user: '请回答：好',
        maxTokens: 2000,
        temperature: 0.1,
        channelList: [ch],
      });
      results.push({
        channel: ch,
        ok: r.ok,
        model: r.ok ? r.model : null,
        error: r.ok ? null : String(r.error || '').slice(0, 200),
        reply: r.ok ? String(r.content || '').trim().slice(0, 80) : null,
        skipped: r.tried?.[0]?.skipped || null,
      });
    }

    const working = results.find((x) => x.ok);

    // 区分「没配 Key」和「配了但连不上」，给不同提示
    const allNoKey = results.length > 0 && results.every((x) => x.skipped === 'no_key' || x.skipped === 'disabled');

    return json(res, 200, {
      ok: !!working,
      channel: working?.channel,
      model: working?.model,
      reply: working?.reply,
      results,
      needKey: !working && allNoKey,
      error: working
        ? null
        : allNoKey
          ? '还没有填写任何 AI 的 API Key。请在上面填入豆包、DeepSeek 或千问的 Key。'
          : '所有云端通道都连不上，请先点「测试代理」确认网络，再检查 API Key。',
    });
  }

  // ---- 钉钉登录 ----
  if (p === '/api/login/status' && method === 'GET') {
    // ?force=1 绕过缓存，重新检测
    const force = q.get('force') === '1';
    const r = await checkLogin({ force });
    return json(res, 200, { ...r, flow: getLoginState() });
  }

  if (p === '/api/login/start' && method === 'POST') {
    const r = loginWithDevice({
      onCode: (code) => broadcast('login-code', { userCode: code }),
      onSuccess: (info) => {
        broadcast('login-state', { stage: 'success', info });
        // 登录成功后重启采集器
        setTimeout(() => {
          try {
            restartCollector();
          } catch {}
        }, 1000);
      },
      onError: (err) => broadcast('login-state', { stage: 'failed', error: err }),
    });
    if (!r.ok) return json(res, 400, r);
    return json(res, 200, r);
  }

  if (p === '/api/login/state' && method === 'GET') {
    return json(res, 200, getLoginState());
  }

  // 强制重置登录状态（卡死时用）
  if (p === '/api/login/reset' && method === 'POST') {
    const r = resetLoginState();
    // 顺带清理锁文件，彻底解决卡死
    let locks = { cleaned: 0 };
    try {
      locks = cleanupStaleLocks();
    } catch {}
    // 重启采集器，让它用干净的锁重连
    try {
      restartCollector();
    } catch {}
    return json(res, 200, { ok: true, state: r, locksCleaned: locks.cleaned });
  }

  if (p === '/api/login/logout' && method === 'POST') {
    const r = await logout();
    broadcast('login-state', { stage: 'idle' });
    return json(res, 200, r);
  }

  if (p === '/api/report/daily/text' && method === 'PUT') {
    const body = await readBody(req);
    const day = body.day || todayStr();
    const content = String(body.content || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json(res, 400, { error: 'day 格式无效' });
    if (day > todayStr()) return json(res, 400, { error: '不能保存未来日期的日报' });
    db.saveDailyReport(day, content.slice(0, 20000), null);
    broadcast('report', { day });
    return json(res, 200, { ok: true, day });
  }

  if (p === '/api/report/daily' && method === 'DELETE') {
    const day = q.get('day') || '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json(res, 400, { error: 'day 格式无效' });
    db.deleteDailyReport(day);
    broadcast('report', { day });
    return json(res, 200, { ok: true, day });
  }

  if (p === '/api/report/daily/list' && method === 'GET') {
    return json(res, 200, { items: db.listDailyReports(60) });
  }

  // ---- 周报 ----
  if (p === '/api/report/weekly' && method === 'GET') {
    const day = q.get('day') || todayStr();
    const { week, days } = db.weekRangeOfDay(day);
    return json(res, 200, {
      week,
      days,
      report: db.getWeeklyReport(week),
      available: db.listWeeklyReports(30),
    });
  }

  if (p === '/api/report/weekly' && method === 'POST') {
    const body = await readBody(req).catch(() => ({}));
    const day = body.day || todayStr();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json(res, 400, { error: 'day 格式应为 YYYY-MM-DD' });
    const { week, days } = db.weekRangeOfDay(day);
    const r = await generateWeeklyReport(week, days);
    broadcast('report', { week });
    return json(res, 200, { ok: true, ...r });
  }

  if (p === '/api/report/weekly/text' && method === 'PUT') {
    const body = await readBody(req);
    const week = String(body.week || '').trim();
    if (!week) return json(res, 400, { error: '缺少 week' });
    db.saveWeeklyReport(week, String(body.content || ''), db.getWeeklyReport(week)?.stats || null);
    broadcast('report', { week });
    return json(res, 200, { ok: true });
  }

  if (p === '/api/report/weekly' && method === 'DELETE') {
    const week = q.get('week');
    if (!week) return json(res, 400, { error: '缺少 week' });
    db.deleteWeeklyReport(week);
    broadcast('report', { week });
    return json(res, 200, { ok: true });
  }

  // 有数据的日期列表：给日报面板做日期切换器
  if (p === '/api/report/days' && method === 'GET') {
    const limit = clampInt(q.get('limit'), 120, 1, 730);
    const days = db.listReportDays({ limit });
    return json(res, 200, {
      items: days,
      today: todayStr(),
      todayReport: !!db.getDailyReport(todayStr()),
    });
  }

  // ---- 补录事项到某天的日报 ----
  if (p === '/api/report/backfill' && method === 'POST') {
    const body = await readBody(req);
    const day = body.day || todayStr();
    const title = String(body.title || '').trim();
    const who = String(body.who || '自己').trim();
    const status = ['done', 'doing', 'todo'].includes(body.status) ? body.status : 'done';
    const note = String(body.note || '').trim();

    if (!title) return json(res, 400, { error: '请填写做了什么' });
    // 编码防护：标题出现替换符或整串问号，说明请求不是 UTF-8（脚本误用 GBK 发送），拒绝写入
    if (/[\uFFFD]/.test(title) || /^[\s?？]+$/.test(title)) {
      return json(res, 400, { error: '标题出现乱码，请用页面里的补录表单重新填写' });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json(res, 400, { error: '日期格式无效' });

    // 存成一条手动任务（归属当天）
    const t = db.createManualTask({
      title: title.slice(0, 200),
      detail: note ? `对接人：${who}｜${note}` : `对接人：${who}`,
      priority: 'medium',
      due: null,
      category: '补录',
    });

    // 设置状态
    if (status !== 'todo') {
      db.setManualTaskStatus(t.id, status);
    }

    // 把创建时间改成目标日期，这样才会算进那天的日报
    db.backdateManualTask(t.id, day);

    db.logActivity({
      taskRef: t.id,
      taskTitle: t.title,
      action: 'create',
      toStatus: status,
      note: `补录到 ${day}`,
    });

    broadcast('activity', {});
    return json(res, 200, { ok: true, task: t, day });
  }

  // ---- 配置 ----
  if (p === '/api/config') {
    if (method === 'GET') {
      const cfg = loadConfig();
      // 不回传明文 key
      const safe = JSON.parse(JSON.stringify(cfg));
      safe.summarizer.apiKey = cfg.summarizer.apiKey ? '••••••••' : '';
      safe._defaults = DEFAULT_CONFIG;
      return json(res, 200, safe);
    }
    if (method === 'PUT' || method === 'POST') {
      const body = await readBody(req);
      // 如果前端回传的是掩码，保留原 key
      if (body?.summarizer?.apiKey === '••••••••') {
        delete body.summarizer.apiKey;
      }
      const merged = saveConfig(body);
      broadcast('config', { ok: true });
      return json(res, 200, { ok: true, config: { ...merged, summarizer: { ...merged.summarizer, apiKey: merged.summarizer.apiKey ? '••••••••' : '' } } });
    }
  }

  // ---- 采集器控制 ----
  if (p === '/api/collector/start' && method === 'POST') {
    return json(res, 200, startCollector());
  }
  if (p === '/api/collector/stop' && method === 'POST') {
    return json(res, 200, stopCollector());
  }
  if (p === '/api/collector/restart' && method === 'POST') {
    return json(res, 200, restartCollector());
  }
  if (p === '/api/collector/state' && method === 'GET') {
    return json(res, 200, getCollectorState());
  }

  // ---- 手动补拉 ----
  if (p === '/api/backfill' && method === 'POST') {
    const body = await readBody(req).catch(() => ({}));
    const hours = Math.min(24 * 30, parseInt(body.hours || loadConfig().collector.backfillHours, 10) || 72);
    runBackfill(hours)
      .then((r) => broadcast('backfill', r))
      .catch(() => {});
    return json(res, 200, { ok: true, started: true, hours });
  }

  // ---- 重新总结全部失败项 ----
  if (p === '/api/summarize/retry-failed' && method === 'POST') {
    const rows = db.pendingSummaries(50, 99);
    for (const r of rows) enqueueSummarize(r.id);
    return json(res, 200, { ok: true, queued: rows.length });
  }

  // ---- SSE ----
  if (p === '/api/stream' && method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    sseClients.add(res);
    sseSend(res, 'hello', { ts: Date.now() });

    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {}
    }, 25000);

    req.on('close', () => {
      clearInterval(ping);
      sseClients.delete(res);
    });
    return;
  }

  // ---- 在线升级：检查更新 ----
  if (p === '/api/update/check' && method === 'GET') {
    const cfg = loadConfig();
    const force = q.get('force') === '1';
    // 非强制时 5 分钟内复用上次结果，避免频繁打 GitHub API
    const cached = readUpdateState();
    if (!force && cached?.checkedAt && Date.now() - cached.checkedAt < 5 * 60 * 1000 && cached.checkResult) {
      return json(res, 200, cached.checkResult);
    }
    const result = await checkUpdate(cfg);
    writeUpdateState({ checkResult: result });
    return json(res, 200, result);
  }

  // ---- 在线升级：下载并安装 ----
  if (p === '/api/update/install' && method === 'POST') {
    const cfg = loadConfig();
    let info = readUpdateState()?.checkResult;
    // 允许前端把 check 结果直接POST过来（未缓存时）
    let body = {};
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch {}
    if (body.info?.asset?.url) info = body.info;
    if (!info?.asset?.url) return json(res, 400, { error: '没有可下载的安装包，请先检查更新' });

    const progress = (percent, got, total) => {
      writeUpdateState({ phase: 'downloading', percent, downloaded: got, total });
      broadcast('update-progress', { phase: 'downloading', percent, downloaded: got, total });
    };
    try {
      writeUpdateState({ phase: 'downloading', percent: 0, error: '' });
      const downloaded = await downloadUpdate(info, cfg, progress);
      writeUpdateState({ phase: 'ready', percent: 100, downloaded: downloaded.size, filePath: downloaded.path });
      const launched = installUpdate(downloaded, cfg);
      writeUpdateState({ phase: 'installing', launched, version: info.version });
      broadcast('update-progress', { phase: 'installing', version: info.version });
      return json(res, 200, { ok: true, version: info.version, launched });
    } catch (e) {
      writeUpdateState({ phase: 'error', error: String(e.message || e) });
      return json(res, 500, { error: String(e.message || e) });
    }
  }

  // ---- 在线升级：当前状态 / 版本 ----
  if (p === '/api/update/status' && method === 'GET') {
    return json(res, 200, { version: VERSION, state: readUpdateState() || {} });
  }

  // ---- 导出 JSON ----
  if (p === '/api/export' && method === 'GET') {
    const days = clampInt(q.get('days'), 7, 1, 365);
    const since = Date.now() - days * 86400000;
    const { items } = db.listMessages({ limit: 5000, offset: 0, since });
    return json(res, 200, {
      exportedAt: new Date().toISOString(),
      days,
      count: items.length,
      items,
    });
  }

  // ---- 导出 CSV（UTF-8 BOM，Excel 直接打开不乱码）----
  if (p === '/api/export/csv' && method === 'GET') {
    const days = clampInt(q.get('days'), 30, 1, 3650);
    const kind = ['at', 'dm', 'out'].includes(q.get('kind')) ? q.get('kind') : undefined;
    const since = Date.now() - days * 86400000;
    const { items } = db.listMessages({ kind, limit: 20000, offset: 0, since });

    const esc = (v) => {
      const s = v == null ? '' : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const head = ['时间', '类型', '来源', '会话', '内容', '任务', '优先级', '截止', '分类', '状态', '标星'];
    const typeLabel = { at: '群@我', dm: '私聊', out: '我发出的' };
    const lines = [head.join(',')];
    for (const m of items) {
      const t = m.event_time ? new Date(m.event_time).toLocaleString('zh-CN', { hour12: false }) : '';
      lines.push([
        t,
        typeLabel[m.kind] || m.kind || '',
        m.sender || '',
        m.conversation_name || '',
        m.content || '',
        m.task || '',
        m.priority || '',
        m.due || '',
        m.category || '',
        m.sum_status || '',
        m.starred ? '是' : '',
      ].map(esc).join(','));
    }
    const csv = '\uFEFF' + lines.join('\r\n');
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="dingtalk-workbench-${todayStr()}.csv"`,
    });
    return res.end(csv);
  }

  return json(res, 404, { error: 'unknown api', path: p });
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);

  // ---- 同源防护：只允许本机来源访问，防止任意网页读取钉钉消息 / 篡改配置 ----
  const origin = req.headers.origin;
  const host = req.headers.host || '';
  const isLocalHost = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host);

  if (origin) {
    // 有 Origin 时，必须与 Host 同源（阻止外部站点跨域调用）
    let originHost = '';
    try {
      originHost = new URL(origin).host;
    } catch {}
    if (!isLocalHost || originHost !== host) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'cross-origin request blocked' }));
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  // 非本机 Host 一律拒绝（防 DNS rebinding）
  if (!isLocalHost) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: 'host not allowed' }));
  }

  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  try {
    if (urlObj.pathname.startsWith('/api/')) {
      return await handleApi(req, res, urlObj);
    }
    return serveStatic(req, res, urlObj.pathname);
  } catch (e) {
    console.error('[http]', e);
    if (!res.headersSent) json(res, 500, { error: String(e.message || e) });
    else res.end();
  }
});

// ---------------- 启动 ----------------
export async function start() {
  ensureDirs();
  const created = ensureConfigFile();
  if (created) console.log('[config] 已生成默认 config.json');

  // 启动时清理卡死的登录锁（卸载重装不会清 ~/.dws/events）
  try {
    const lockResult = cleanupStaleLocks();
    if (lockResult.cleaned > 0) {
      console.log(`[login] 清理了 ${lockResult.cleaned} 个残留锁文件`);
    }
  } catch {}

  const cfg = loadConfig();
  db.initDb();
  console.log('[db] SQLite 就绪:', PATHS.db);

  // 恢复未完成的总结
  const pend = db.pendingSummaries(30, 3);
  if (pend.length) {
    console.log(`[summarize] 恢复 ${pend.length} 条待总结消息`);
    for (const r of pend) enqueueSummarize(r.id);
  }

  server.listen(cfg.server.port, cfg.server.host, () => {
    console.log(`\n  钉钉智能工作台已启动`);
    console.log(`  → http://${cfg.server.host}:${cfg.server.port}\n`);
  });

  if (cfg.collector.enabled) {
    startCollector();
  } else {
    console.log('[collector] 配置中已禁用');
  }

  // 定时日报（默认 17:30）
  startScheduler();

  // 任务提醒轮询（高优先级 + 截止前）
  startReminders();

  // 在线升级：启动后自动检查 + 定时检查
  startUpdateChecker();

  return server;
}

// ---------------- 在线升级定时检查 ----------------
let updateTimer = null;
function startUpdateChecker() {
  const cfg = loadConfig();
  const u = cfg.updates || {};
  if (u.autoCheck === false) return;
  // 更新源未显式配置时走内置默认（官方仓库），保证任何版本都能收到升级推送

  const run = async () => {
    try {
      const result = await checkUpdate(cfg);
      writeUpdateState({ checkResult: result });
      if (result.available) {
        broadcast('update-available', result); // 前端弹「有新版本」提示
      }
    } catch {}
  };
  const minMs = Math.max(5, Number(u.checkIntervalMin || 120)) * 60 * 1000;
  updateTimer = setInterval(run, minMs);
  setTimeout(run, 8000); // 启动 8 秒后首查，避开启动高峰
}
function stopUpdateChecker() {
  if (updateTimer) { clearInterval(updateTimer); updateTimer = null; }
}

// ---------------- 任务提醒轮询 ----------------
let reminderTimer = null;
let seenTasks = new Set();

function startReminders() {
  const run = () => {
    try {
      const list = checkReminders(seenTasks);
      for (const r of list) broadcast('reminder', r);
      seenTasks = snapshotTasks();
    } catch (e) {
      console.warn('[reminder]', e.message);
    }
  };
  seenTasks = snapshotTasks();
  const cfg = loadConfig();
  const interval = Math.max(10000, Number(cfg.reminder?.pollMs ?? 60000));
  reminderTimer = setInterval(run, interval);
  // 启动后先跑一次
  setTimeout(run, 5000);
}

function stopReminders() {
  if (reminderTimer) {
    clearInterval(reminderTimer);
    reminderTimer = null;
  }
}

export { server, broadcast };
