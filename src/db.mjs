/**
 * SQLite 存储层（Node 内置 node:sqlite，零依赖）
 * - messages   : 原始消息（@我 / 私聊）
 * - summaries  : AI 总结结果
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from './config.mjs';
import { isTrivialMessage } from './rules.mjs';

let db = null;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS messages (
  id                  TEXT PRIMARY KEY,
  message_id          TEXT,
  event_id            TEXT,
  kind                TEXT NOT NULL,          -- 'at' | 'dm'
  conversation_id     TEXT,
  conversation_name   TEXT,
  sender              TEXT,
  sender_id           TEXT,
  content             TEXT NOT NULL,
  msg_type            TEXT DEFAULT 'text',
  create_time         TEXT,
  event_time          INTEGER,
  raw                 TEXT,
  fetched_at          INTEGER NOT NULL,
  starred             INTEGER DEFAULT 0,
  archived            INTEGER DEFAULT 0,
  UNIQUE(message_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_time  ON messages(event_time DESC);
CREATE INDEX IF NOT EXISTS idx_messages_kind  ON messages(kind, event_time DESC);
CREATE INDEX IF NOT EXISTS idx_messages_conv  ON messages(conversation_id);

CREATE TABLE IF NOT EXISTS summaries (
  message_id     TEXT PRIMARY KEY,
  who            TEXT,
  intent         TEXT,
  task           TEXT,
  priority       TEXT,                         -- high | medium | low
  due            TEXT,
  category       TEXT,
  action_items   TEXT,                         -- JSON 数组
  sentiment      TEXT,
  brief          TEXT,                         -- 连贯的一段话摘要（前端整段展示）
  status         TEXT NOT NULL DEFAULT 'pending',  -- pending | done | failed | skipped
  error          TEXT,
  model          TEXT,
  attempts       INTEGER DEFAULT 0,
  summarized_at  INTEGER,
  FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_summaries_status ON summaries(status);

-- 任务状态：todo(待完成) / doing(处理中) / done(已完成)
CREATE TABLE IF NOT EXISTS task_status (
  message_id   TEXT PRIMARY KEY,
  status       TEXT NOT NULL DEFAULT 'todo',
  sort_order   REAL DEFAULT 0,
  updated_at   INTEGER,
  done_at      INTEGER,
  note         TEXT,
  FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_task_status ON task_status(status, sort_order);

-- 手动创建的任务（不来自钉钉消息）
CREATE TABLE IF NOT EXISTS manual_tasks (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  detail       TEXT,
  priority     TEXT DEFAULT 'medium',
  due          TEXT,
  category     TEXT DEFAULT '手动添加',
  status       TEXT NOT NULL DEFAULT 'todo',
  sort_order   REAL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER,
  done_at      INTEGER,
  note         TEXT
);

CREATE INDEX IF NOT EXISTS idx_manual_tasks_status ON manual_tasks(status, sort_order);

-- 操作日志：任务状态流转、新建、删除等，用于生成钉钉日志汇报
CREATE TABLE IF NOT EXISTS activity_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  task_ref     TEXT NOT NULL,
  task_title   TEXT,
  action       TEXT NOT NULL,
  from_status  TEXT,
  to_status    TEXT,
  note         TEXT,
  actor        TEXT DEFAULT 'me',
  created_at   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_activity_time ON activity_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_ref  ON activity_log(task_ref);

-- 每日日报
CREATE TABLE IF NOT EXISTS daily_reports (
  day          TEXT PRIMARY KEY,
  content      TEXT NOT NULL,
  generated_at INTEGER NOT NULL,
  stats_json   TEXT
);

-- 每周周报（week key 形如 2026-W49）
CREATE TABLE IF NOT EXISTS weekly_reports (
  week         TEXT PRIMARY KEY,
  content      TEXT NOT NULL,
  generated_at INTEGER NOT NULL,
  stats_json   TEXT
);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
`;

export function initDb() {
  fs.mkdirSync(path.dirname(PATHS.db), { recursive: true });
  db = new DatabaseSync(PATHS.db);
  db.exec(SCHEMA);
  // 迁移：老库没有 brief 列时补上（ALTER TABLE 幂等容错）
  try { db.exec('ALTER TABLE summaries ADD COLUMN brief TEXT'); } catch {}
  // 每个连接都要显式开启（PRAGMA 是连接级设置）
  db.exec('PRAGMA foreign_keys = ON');

  // 一次性迁移：清理历史「闲聊 / 纯信息通知」被误判成任务的摘要。
  // 老版本会把「哈哈哈」「在路上」「链接」等硬凑成 task 塞进看板和日报。
  // 用 meta 标记保证只跑一次，之后新消息由 summarizer 源头的 isTrivialMessage 拦截。
  //
  // 注意：只对「群@我的真实工作通知」保留，不能按类别一刀切——
  // 「明天上午9:30从这里出发」这类是有效工作通知，之前被误删过。
  try {
    const done = db.prepare("SELECT value FROM meta WHERE key='purge_trivial_v1'").get();
    if (!done) {
      const r = db.prepare(
        `UPDATE summaries SET status='skipped', task=NULL, brief=NULL, error='trivial:历史闲聊清理'
          WHERE status='done' AND category IN ('闲聊','信息通知')
            AND message_id NOT IN (SELECT id FROM messages WHERE kind='at')`
      ).run();
      db.prepare("INSERT INTO meta(key,value) VALUES('purge_trivial_v1',?)").run(String(r.changes || 0));
    }
  } catch {}

  // 一次性迁移：清洗历史消息里 dws 原始媒体占位符 [图片消息](mediaId=…)
  // 以及把「吐槽/闲聊评论」从看板和日报里剔除。
  try {
    const done2 = db.prepare("SELECT value FROM meta WHERE key='purge_trivial_v2'").get();
    if (!done2) {
      // 1) 媒体占位符：逐条用 JS 函数清洗（SQLite 没有正则替换）
      const rows = db.prepare("SELECT id, content FROM messages WHERE content LIKE '%mediaId=%'").all();
      const upd = db.prepare('UPDATE messages SET content=? WHERE id=?');
      for (const r of rows) {
        const c = r.content
          .replace(/\[(图片|视频|语音|音频|文件|表情|位置|名片)消息\]\(mediaId=[^)]*\)/gi, (_, k) => `[${k === '音频' ? '语音' : k}]`)
          .replace(/\[[^\]]{0,20}\]\(mediaId=[^)]*\)/gi, ' ')
          .replace(/mediaId=[^\s)\]]+/gi, ' ')
          .replace(/\s{2,}/g, ' ')
          .trim() || '[媒体消息]';
        upd.run(c, r.id);
      }
      // 2) 连锁：仍判为闲聊的摘要（标题是纯占位/吐槽）→ skipped
      //    同样不碰群@我的消息：群@基本是真实工作通知，不能按类别一刀切
      const sum = db.prepare(
        `UPDATE summaries SET status='skipped', task=NULL, brief=NULL, error='trivial:吐槽闲聊清理'
          WHERE status='done'
            AND ( task LIKE '%??%' OR task LIKE '%mediaId%'
                  OR ( category='闲聊'
                       AND message_id NOT IN (SELECT id FROM messages WHERE kind='at') )
                  OR task IN (SELECT task FROM summaries WHERE task IS NOT NULL AND
                     (task LIKE '%土土的%' OR task LIKE '%跟想象%' OR task LIKE '%就这样子吧%'
                      OR task LIKE '%就我做的%' OR task LIKE '%算了吧%' OR task LIKE '%随便%')) )`
      ).run();
      db.prepare("INSERT INTO meta(key,value) VALUES('purge_trivial_v2',?)").run(String((sum.changes || 0)));
    }
  } catch {}

  // 一次性修复：早期迁移按「类别=闲聊/信息通知」一刀切，误伤了群@我的真实工作消息
  // （例如「明天上午9:30从这里出发」「已更新，请知悉安排」）。
  // 这里把群@类里被误 skip 的消息恢复成 pending，让 summarizer 用新规则重新判定。
  // 注意：「[图片] + 文字」是带诉求的工作消息，不能因为开头是 [图片] 就排除；
  //       只排除「纯媒体」（剥掉媒体占位和 @ 后什么都不剩）。
  try {
    const fixed = db.prepare("SELECT value FROM meta WHERE key='restore_at_v1'").get();
    if (!fixed) {
      const candidates = db.prepare(
        `SELECT s.message_id AS id, m.content
           FROM summaries s JOIN messages m ON m.id = s.message_id
          WHERE s.status='skipped' AND s.error LIKE 'trivial:%'
            AND m.kind='at' AND m.archived=0`
      ).all();
      const upd = db.prepare(
        `UPDATE summaries SET status='pending', task=NULL, brief=NULL, error=NULL, attempts=0
          WHERE message_id = ?`
      );
      let n = 0;
      for (const c of candidates) {
        // 剥掉 @ 与媒体占位后仍有实质文字 → 是工作消息，恢复
        const rest = String(c.content || '')
          .replace(/@[^\s@]+\s*/g, '')
          .replace(/\[(图片|语音|视频|文件|表情|位置|名片)(\s*×\d+)?\]/g, ' ')
          .replace(/\s+/g, '')
          .trim();
        if (rest.length >= 4) { upd.run(c.id); n++; }
      }
      db.prepare("INSERT INTO meta(key,value) VALUES('restore_at_v1',?)").run(String(n));
    }
  } catch {}

  // 一次性修复：任务标题里带媒体占位（「[图片]xxx」）或纯知会兜底出来的假任务，
  // 重置为 pending 让规则引擎用新逻辑重新判定（新逻辑会剥掉占位符再分类）。
  try {
    const done3 = db.prepare("SELECT value FROM meta WHERE key='reclass_media_v1'").get();
    if (!done3) {
      const r = db.prepare(
        `UPDATE summaries SET status='pending', task=NULL, brief=NULL, error=NULL, attempts=0
          WHERE status='done'
            AND ( task LIKE '[图片]%' OR task LIKE '[视频]%' OR task LIKE '[文件]%' OR task LIKE '[语音]%'
                  OR task LIKE '%[图片]%' )`
      ).run();
      db.prepare("INSERT INTO meta(key,value) VALUES('reclass_media_v1',?)").run(String(r.changes || 0));
    }
  } catch {}

  // 一次性整理：用当前最新规则复核所有已生成任务的消息，
  // 闲聊/纯标点/纯媒体/吐槽类的一律从看板和日报移除（历史脏数据兜底清理）。
  try {
    const done4 = db.prepare("SELECT value FROM meta WHERE key='recheck_trivial_v3'").get();
    if (!done4) {
      const cand = db.prepare(
        `SELECT s.message_id AS id, m.content
           FROM summaries s JOIN messages m ON m.id = s.message_id
          WHERE s.status='done' AND s.task IS NOT NULL AND s.task != '' AND m.archived=0`
      ).all();
      const kill = db.prepare(
        `UPDATE summaries SET status='skipped', task=NULL, brief=NULL, error='trivial:规则复核清理'
          WHERE message_id = ?`
      );
      let n = 0;
      for (const c of cand) {
        if (isTrivialMessage(c.content)) { kill.run(c.id); n++; }
      }
      db.prepare("INSERT INTO meta(key,value) VALUES('recheck_trivial_v3',?)").run(String(n));
    }
  } catch {}

  return db;
}

function getDb() {
  if (!db) initDb();
  return db;
}

/** 生成稳定去重键 */
function makeId({ messageId, eventId, conversationId, eventTime, content, sender }) {
  if (messageId) return `m:${messageId}`;
  if (eventId) return `e:${eventId}`;
  const seed = `${conversationId || ''}|${sender || ''}|${eventTime || ''}|${content || ''}`;
  let h = 0;
  for (let i = 0; i < seed.length; i++) {
    h = (h * 31 + seed.charCodeAt(i)) | 0;
  }
  return `h:${(h >>> 0).toString(36)}`;
}

/**
 * 插入一条消息，返回 { inserted: boolean, id }
 * 用 INSERT OR IGNORE 保证原子性：并发/重复插入时靠唯一约束兜底，不抛异常
 */
export function insertMessage(m) {
  const d = getDb();
  const id = makeId(m);
  const now = Date.now();

  // message_id 唯一约束兜底（不同 event_id 指向同一消息）
  if (m.messageId) {
    const dup = d.prepare('SELECT id FROM messages WHERE message_id = ?').get(m.messageId);
    if (dup) return { inserted: false, id: dup.id };
  }

  const r = d
    .prepare(
      `INSERT OR IGNORE INTO messages
        (id, message_id, event_id, kind, conversation_id, conversation_name,
         sender, sender_id, content, msg_type, create_time, event_time, raw, fetched_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    .run(
      id,
      m.messageId || null,
      m.eventId || null,
      m.kind,
      m.conversationId || null,
      m.conversationName || null,
      m.sender || null,
      m.senderId || null,
      m.content || '',
      m.msgType || 'text',
      m.createTime || null,
      m.eventTime || now,
      m.raw ? JSON.stringify(m.raw) : null,
      now
    );

  // changes === 0 说明主键冲突，已存在
  if (r.changes === 0) return { inserted: false, id };

  d.prepare(
    `INSERT OR IGNORE INTO summaries (message_id, status, attempts) VALUES (?, 'pending', 0)`
  ).run(id);

  return { inserted: true, id };
}

export function getMessage(id) {
  return getDb().prepare('SELECT * FROM messages WHERE id = ?').get(id);
}

/** 取任务的展示标题：优先 AI 提炼的 task，其次 intent */
export function getTaskTitle(messageId) {
  const r = getDb()
    .prepare('SELECT task, intent FROM summaries WHERE message_id = ?')
    .get(messageId);
  if (!r) return null;
  const t = (r.task || '').trim();
  const i = (r.intent || '').trim();
  return t || i || null;
}

export function listMessages({ kind, limit = 40, offset = 0, search, since, starred, archived, priority } = {}) {
  const d = getDb();
  const where = [];
  const params = [];

  if (kind === 'out') {
    // 「我发出的」视图：只看自发消息
    where.push("m.kind = 'out'");
  } else if (kind === 'at' || kind === 'dm') {
    where.push('m.kind = ?');
    params.push(kind);
  } else {
    // 默认视图（全部/标星/高优先级）排除自发消息，避免污染"别人找我"的列表
    where.push("m.kind != 'out'");
  }
  // 隐藏废话闲聊：被判定为 skipped（闲聊/信息通知）的消息不再进入列表
  // 保留 s.status IS NULL（刚采集、尚未提炼的新消息），避免漏掉新内容
  if (kind !== 'out') {
    where.push("(s.status IS NULL OR s.status != 'skipped')");
  }
  if (search) {
    where.push('(m.content LIKE ? OR m.sender LIKE ? OR m.conversation_name LIKE ? OR s.task LIKE ? OR s.intent LIKE ?)');
    const q = `%${search}%`;
    params.push(q, q, q, q, q);
  }
  if (since) {
    where.push('m.event_time >= ?');
    params.push(since);
  }
  if (starred) where.push('m.starred = 1');
  if (archived === true) where.push('m.archived = 1');
  else if (archived === false) where.push('m.archived = 0');
  if (priority) {
    where.push('s.priority = ?');
    params.push(priority);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const rows = d
    .prepare(
      `SELECT m.*, s.who, s.intent, s.task, s.priority, s.due, s.category,
              s.action_items, s.sentiment, s.brief, s.status AS sum_status, s.model AS sum_model,
              s.summarized_at, s.error AS sum_error
         FROM messages m
         LEFT JOIN summaries s ON s.message_id = m.id
         ${whereSql}
        ORDER BY m.event_time DESC
        LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset);

  const total = d
    .prepare(
      `SELECT COUNT(*) AS c FROM messages m LEFT JOIN summaries s ON s.message_id = m.id ${whereSql}`
    )
    .get(...params).c;

  return { items: rows.map(hydrate), total };
}

/**
 * 兼容旧数据：加 brief 字段之前生成的 summary 没有 brief，
 * 这里用已有的 who / intent / task / due 动态拼一段连贯的话，
 * 让老任务在看板/详情里也能整段展示，不必重新跑 AI。
 */
function makeBrief(r) {
  const w = String(r.who || '').trim();
  const i = String(r.intent || '').trim();
  const t = String(r.task || '').trim();
  const d = String(r.due || '').trim();
  const parts = [];
  if (w && w !== '未知') parts.push(w);
  if (i && i !== '无实质内容') parts.push(i);
  if (t && t !== i && t !== r.intent) parts.push(`需要${t}`);
  let brief = parts.join('，');
  if (d) brief += `（截止${d}）`;
  return brief.slice(0, 200);
}

function hydrate(r) {
  let actionItems = [];
  if (r.action_items) {
    try {
      actionItems = JSON.parse(r.action_items);
    } catch {}
  }
  return {
    id: r.id,
    messageId: r.message_id,
    kind: r.kind,
    conversationId: r.conversation_id,
    conversationName: r.conversation_name,
    sender: r.sender,
    senderId: r.sender_id,
    content: r.content,
    msgType: r.msg_type,
    createTime: r.create_time,
    eventTime: r.event_time,
    fetchedAt: r.fetched_at,
    starred: !!r.starred,
    archived: !!r.archived,
    summary: {
      who: r.who,
      intent: r.intent,
      task: r.task,
      priority: r.priority,
      due: r.due,
      category: r.category,
      actionItems,
      sentiment: r.sentiment,
      brief: (r.brief || '').trim() || makeBrief(r),
      status: r.sum_status || 'pending',
      model: r.sum_model,
      summarizedAt: r.summarized_at,
      error: r.sum_error,
    },
  };
}

/** 取待总结的消息（含重试未超限的） */
export function pendingSummaries(limit = 10, maxAttempts = 3) {
  return getDb()
    .prepare(
      `SELECT m.* FROM messages m
         JOIN summaries s ON s.message_id = m.id
        WHERE (s.status = 'pending' OR (s.status = 'failed' AND s.attempts < ?))
          AND m.archived = 0
        ORDER BY m.event_time DESC
        LIMIT ?`
    )
    .all(maxAttempts, limit);
}

export function saveSummary(messageId, s, model) {
  getDb()
    .prepare(
      `UPDATE summaries SET who=?, intent=?, task=?, priority=?, due=?, category=?,
              action_items=?, sentiment=?, brief=?, status='done', error=NULL, model=?,
              summarized_at=?, attempts=attempts+1
        WHERE message_id=?`
    )
    .run(
      s.who || null,
      s.intent || null,
      s.task || null,
      s.priority || 'low',
      s.due || null,
      s.category || null,
      JSON.stringify(Array.isArray(s.actionItems) ? s.actionItems : s.action_items || []),
      s.sentiment || null,
      s.brief || null,
      model || null,
      Date.now(),
      messageId
    );
}

export function failSummary(messageId, err) {
  getDb()
    .prepare(
      `UPDATE summaries SET status='failed', error=?, attempts=attempts+1 WHERE message_id=?`
    )
    .run(String(err || '').slice(0, 500), messageId);
}

export function skipSummary(messageId, reason = 'filtered') {
  getDb()
    .prepare(`UPDATE summaries SET status='skipped', error=? WHERE message_id=?`)
    .run(reason, messageId);
}

export function setStar(id, starred) {
  getDb().prepare('UPDATE messages SET starred=? WHERE id=?').run(starred ? 1 : 0, id);
}

export function setArchived(id, archived) {
  getDb().prepare('UPDATE messages SET archived=? WHERE id=?').run(archived ? 1 : 0, id);
}

export function deleteMessage(id) {
  getDb().prepare('DELETE FROM messages WHERE id=?').run(id);
}

/** 统计概览 */
export function stats() {
  const d = getDb();
  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const last24h = now.getTime() - 24 * 3600 * 1000;

  const one = (sql, ...p) => d.prepare(sql).get(...p);

  const todayAt = one(
    `SELECT COUNT(*) c FROM messages WHERE kind='at' AND event_time >= ?`,
    startOfDay
  ).c;
  const todayDm = one(
    `SELECT COUNT(*) c FROM messages WHERE kind='dm' AND event_time >= ?`,
    startOfDay
  ).c;
  const d24At = one(
    `SELECT COUNT(*) c FROM messages WHERE kind='at' AND event_time >= ?`,
    last24h
  ).c;
  const d24Dm = one(
    `SELECT COUNT(*) c FROM messages WHERE kind='dm' AND event_time >= ?`,
    last24h
  ).c;

  // 计数只算有实质内容的消息（排除被判为闲聊/信息通知的 skipped 消息），与列表视图保持一致
  const total = one(
    `SELECT COUNT(*) c FROM messages m LEFT JOIN summaries s ON s.message_id=m.id
      WHERE m.archived=0 AND m.kind!='out' AND (s.status IS NULL OR s.status!='skipped')`
  ).c;

  const atTotal = one(
    `SELECT COUNT(*) c FROM messages m LEFT JOIN summaries s ON s.message_id=m.id
      WHERE m.kind='at' AND m.archived=0 AND (s.status IS NULL OR s.status!='skipped')`
  ).c;
  const dmTotal = one(
    `SELECT COUNT(*) c FROM messages m LEFT JOIN summaries s ON s.message_id=m.id
      WHERE m.kind='dm' AND m.archived=0 AND (s.status IS NULL OR s.status!='skipped')`
  ).c;

  const pending = one(
    `SELECT COUNT(*) c FROM summaries s JOIN messages m ON m.id=s.message_id
      WHERE s.status='pending' AND m.archived=0`
  ).c;
  const failed = one(`SELECT COUNT(*) c FROM summaries WHERE status='failed'`).c;

  const high = one(
    `SELECT COUNT(*) c FROM summaries s JOIN messages m ON m.id=s.message_id
      WHERE s.priority='high' AND m.archived=0 AND s.status='done'`
  ).c;
  const high24 = one(
    `SELECT COUNT(*) c FROM summaries s JOIN messages m ON m.id=s.message_id
      WHERE s.priority='high' AND m.archived=0 AND s.status='done' AND m.event_time >= ?`,
    last24h
  ).c;

  const tasks = one(
    `SELECT COUNT(*) c FROM summaries s JOIN messages m ON m.id=s.message_id
      WHERE s.status='done' AND s.task IS NOT NULL AND s.task != '' AND m.archived=0 AND m.kind != 'out'`
  ).c;

  const starred = one(`SELECT COUNT(*) c FROM messages WHERE starred=1 AND archived=0`).c;

  const outTotal = one(`SELECT COUNT(*) c FROM messages WHERE kind='out' AND archived=0`).c;

  // 发送人排行（最近 7 天）
  const weekAgo = now.getTime() - 7 * 24 * 3600 * 1000;
  const topSenders = d
    .prepare(
      `SELECT m.sender, COUNT(*) c FROM messages m LEFT JOIN summaries s ON s.message_id=m.id
        WHERE m.event_time >= ? AND m.archived=0 AND m.sender IS NOT NULL
          AND m.kind!='out' AND (s.status IS NULL OR s.status!='skipped')
        GROUP BY m.sender ORDER BY c DESC LIMIT 8`
    )
    .all(weekAgo);

  // 分类分布
  const categories = d
    .prepare(
      `SELECT category, COUNT(*) c FROM summaries
        WHERE status='done' AND category IS NOT NULL
        GROUP BY category ORDER BY c DESC LIMIT 10`
    )
    .all();

  // 按小时分布（今日）
  const hourly = d
    .prepare(
      `SELECT CAST(strftime('%H', event_time/1000, 'unixepoch', 'localtime') AS INTEGER) h,
              COUNT(*) c
         FROM messages WHERE event_time >= ? GROUP BY h ORDER BY h`
    )
    .all(startOfDay);

  return {
    todayAt,
    todayDm,
    last24hAt: d24At,
    last24hDm: d24Dm,
    atTotal,
    dmTotal,
    total,
    pending,
    failed,
    high,
    high24,
    tasks,
    starred,
    outTotal,
    topSenders,
    categories,
    hourly,
  };
}

/** 待办任务列表（有 task 的总结）+ 手动任务，带看板状态 */
export function listTasks({ limit = 300 } = {}) {
  const d = getDb();

  // 1) 来自钉钉消息的任务
  const msgRows = d
    .prepare(
      `SELECT m.*, s.who, s.intent, s.task, s.priority, s.due, s.category,
              s.action_items, s.sentiment, s.brief, s.status AS sum_status, s.model AS sum_model,
              s.summarized_at, s.error AS sum_error,
              COALESCE(t.status, 'todo') AS board_status,
              COALESCE(t.sort_order, 0) AS sort_order,
              t.done_at AS board_done_at,
              t.note AS board_note
         FROM messages m
         JOIN summaries s ON s.message_id = m.id
         LEFT JOIN task_status t ON t.message_id = m.id
        WHERE s.status='done' AND s.task IS NOT NULL AND s.task != '' AND m.archived=0
          AND m.kind != 'out'   -- 我发出的消息不进任务看板（另有「我发出的」视图跟踪承诺）
        ORDER BY
          CASE s.priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,
          m.event_time DESC
        LIMIT ?`
    )
    .all(limit);

  const fromMsg = msgRows.map((r) => ({
    ...hydrate(r),
    source: 'dingtalk',
    boardStatus: r.board_status || 'todo',
    sortOrder: r.sort_order || 0,
    doneAt: r.board_done_at,
    note: r.board_note,
    title: r.task || r.intent || '待办',
  }));

  // 2) 手动创建的任务
  const manualRows = d
    .prepare(
      `SELECT * FROM manual_tasks ORDER BY sort_order ASC, created_at DESC LIMIT ?`
    )
    .all(limit);

  const fromManual = manualRows.map((r) => ({
    id: r.id,
    source: 'manual',
    kind: 'manual',
    sender: null,
    conversationName: null,
    content: r.detail || '',
    eventTime: r.created_at,
    createTime: null,
    starred: false,
    archived: false,
    boardStatus: r.status || 'todo',
    sortOrder: r.sort_order || 0,
    doneAt: r.done_at,
    note: r.note,
    title: r.title,
    summary: {
      who: '我',
      intent: r.detail || r.title,
      task: r.title,
      priority: r.priority || 'medium',
      due: r.due || null,
      category: r.category || '手动添加',
      actionItems: [],
      sentiment: 'neutral',
      brief: r.detail ? `${r.title}：${r.detail}` : r.title,
      status: 'done',
      model: null,
      summarizedAt: r.created_at,
      error: null,
    },
  }));

  return [...fromMsg, ...fromManual];
}

export function getMeta(key) {
  const r = getDb().prepare('SELECT value FROM meta WHERE key=?').get(key);
  return r ? r.value : null;
}

export function setMeta(key, value) {
  getDb()
    .prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, String(value));
}

/* ==================== 看板状态 ==================== */

export const BOARD_STATUSES = ['todo', 'doing', 'done'];

/** 设置钉钉消息任务的状态 */
export function setTaskStatus(messageId, status, note = null) {
  const d = getDb();
  const prev = d
    .prepare('SELECT status FROM task_status WHERE message_id=?')
    .get(messageId);
  const from = prev?.status || 'todo';

  d.prepare(
    `INSERT INTO task_status (message_id, status, sort_order, updated_at, done_at, note)
     VALUES (?, ?, 0, ?, ?, ?)
     ON CONFLICT(message_id) DO UPDATE SET
       status=excluded.status,
       updated_at=excluded.updated_at,
       done_at=excluded.done_at,
       note=COALESCE(excluded.note, task_status.note)`
  ).run(
    messageId,
    status,
    Date.now(),
    status === 'done' ? Date.now() : null,
    note
  );

  return { from, to: status };
}

/** 设置手动任务状态 */
export function setManualTaskStatus(id, status, note = null) {
  const d = getDb();
  const prev = d.prepare('SELECT status FROM manual_tasks WHERE id=?').get(id);
  const from = prev?.status || 'todo';

  d.prepare(
    `UPDATE manual_tasks SET status=?, updated_at=?, done_at=?, note=COALESCE(?, note) WHERE id=?`
  ).run(status, Date.now(), status === 'done' ? Date.now() : null, note, id);

  return { from, to: status };
}

/** 更新看板排序（拖拽后） */
export function setTaskOrder(ref, status, sortOrder) {
  const d = getDb();
  const isManual = ref.startsWith('manual:');
  if (isManual) {
    d.prepare('UPDATE manual_tasks SET status=?, sort_order=?, updated_at=? WHERE id=?')
      .run(status, sortOrder, Date.now(), ref);
  } else {
    d.prepare(
      `INSERT INTO task_status (message_id, status, sort_order, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(message_id) DO UPDATE SET
         status=excluded.status, sort_order=excluded.sort_order, updated_at=excluded.updated_at`
    ).run(ref, status, sortOrder, Date.now());
  }
}

/* ==================== 手动任务 ==================== */

export function createManualTask({ title, detail, priority, due, category }) {
  const d = getDb();
  const id = `manual:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const now = Date.now();

  // 新任务排最前
  const min = d.prepare('SELECT MIN(sort_order) m FROM manual_tasks').get();
  const order = (min?.m ?? 0) - 1;

  d.prepare(
    `INSERT INTO manual_tasks
      (id, title, detail, priority, due, category, status, sort_order, created_at, updated_at)
     VALUES (?,?,?,?,?,?,'todo',?,?,?)`
  ).run(id, title, detail || null, priority || 'medium', due || null, category || '手动添加', order, now, now);

  return { id, title, detail, priority, due, category, status: 'todo', created_at: now };
}

export function updateManualTask(id, patch) {
  const d = getDb();
  const cur = d.prepare('SELECT * FROM manual_tasks WHERE id=?').get(id);
  if (!cur) return null;

  d.prepare(
    `UPDATE manual_tasks SET title=?, detail=?, priority=?, due=?, category=?, updated_at=? WHERE id=?`
  ).run(
    patch.title ?? cur.title,
    patch.detail ?? cur.detail,
    patch.priority ?? cur.priority,
    patch.due ?? cur.due,
    patch.category ?? cur.category,
    Date.now(),
    id
  );
  return d.prepare('SELECT * FROM manual_tasks WHERE id=?').get(id);
}

export function deleteManualTask(id) {
  const d = getDb();
  const cur = d.prepare('SELECT title FROM manual_tasks WHERE id=?').get(id);
  d.prepare('DELETE FROM manual_tasks WHERE id=?').run(id);
  return cur?.title || null;
}

/**
 * 把手动任务的时间改到指定日期
 * 用于「补录」：让补的事项算进那天的日报
 */
export function backdateManualTask(id, dayStr) {
  const d = getDb();
  const [y, m, dd] = dayStr.split('-').map(Number);
  const ts = new Date(y, m - 1, dd, 18, 0, 0, 0).getTime(); // 当天 18:00
  d.prepare('UPDATE manual_tasks SET created_at=?, updated_at=?, done_at=? WHERE id=?').run(
    ts,
    Date.now(),
    ts,
    id
  );
  return ts;
}

/* ==================== 操作日志 ==================== */

const STATUS_LABEL = { todo: '待完成', doing: '处理中', done: '已完成' };
const ACTION_LABEL = {
  create: '新建任务',
  move: '状态变更',
  update: '修改任务',
  delete: '删除任务',
  auto: 'AI 识别',
};

export function logActivity({ taskRef, taskTitle, action, fromStatus, toStatus, note }) {
  getDb()
    .prepare(
      `INSERT INTO activity_log (task_ref, task_title, action, from_status, to_status, note, created_at)
       VALUES (?,?,?,?,?,?,?)`
    )
    .run(taskRef, taskTitle || null, action, fromStatus || null, toStatus || null, note || null, Date.now());
}

export function listActivity({ limit = 100, since = null, taskRef = null } = {}) {
  const d = getDb();
  const where = [];
  const params = [];

  if (since) {
    where.push('created_at >= ?');
    params.push(since);
  }
  if (taskRef) {
    where.push('task_ref = ?');
    params.push(taskRef);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const rows = d
    .prepare(`SELECT * FROM activity_log ${whereSql} ORDER BY created_at DESC LIMIT ?`)
    .all(...params, limit);

  return rows.map((r) => ({
    id: r.id,
    taskRef: r.task_ref,
    taskTitle: r.task_title,
    action: r.action,
    actionLabel: ACTION_LABEL[r.action] || r.action,
    fromStatus: r.from_status,
    toStatus: r.to_status,
    fromLabel: STATUS_LABEL[r.from_status] || r.from_status,
    toLabel: STATUS_LABEL[r.to_status] || r.to_status,
    note: r.note,
    createdAt: r.created_at,
  }));
}

/* ==================== 日报 ==================== */

export function saveDailyReport(day, content, statsJson) {
  getDb()
    .prepare(
      `INSERT INTO daily_reports (day, content, generated_at, stats_json)
       VALUES (?,?,?,?)
       ON CONFLICT(day) DO UPDATE SET
         content=excluded.content, generated_at=excluded.generated_at, stats_json=excluded.stats_json`
    )
    .run(day, content, Date.now(), statsJson ? JSON.stringify(statsJson) : null);
}

export function getDailyReport(day) {
  const r = getDb().prepare('SELECT * FROM daily_reports WHERE day=?').get(day);
  if (!r) return null;
  let stats = null;
  try {
    stats = r.stats_json ? JSON.parse(r.stats_json) : null;
  } catch {}
  return { day: r.day, content: r.content, generatedAt: r.generated_at, stats };
}

export function listDailyReports(limit = 30) {
  return getDb()
    .prepare('SELECT day, generated_at FROM daily_reports ORDER BY day DESC LIMIT ?')
    .all(limit)
    .map((r) => ({ day: r.day, generatedAt: r.generated_at }));
}

export function deleteDailyReport(day) {
  getDb().prepare('DELETE FROM daily_reports WHERE day=?').run(day);
}

/* ==================== 周报 ==================== */

export function saveWeeklyReport(week, content, statsJson) {
  getDb()
    .prepare(
      `INSERT INTO weekly_reports (week, content, generated_at, stats_json)
       VALUES (?,?,?,?)
       ON CONFLICT(week) DO UPDATE SET
         content=excluded.content, generated_at=excluded.generated_at, stats_json=excluded.stats_json`
    )
    .run(week, content, Date.now(), statsJson ? JSON.stringify(statsJson) : null);
}

export function getWeeklyReport(week) {
  const r = getDb().prepare('SELECT * FROM weekly_reports WHERE week=?').get(week);
  if (!r) return null;
  let stats = null;
  try {
    stats = r.stats_json ? JSON.parse(r.stats_json) : null;
  } catch {}
  return { week: r.week, content: r.content, generatedAt: r.generated_at, stats };
}

export function listWeeklyReports(limit = 30) {
  return getDb()
    .prepare('SELECT week, generated_at FROM weekly_reports ORDER BY week DESC LIMIT ?')
    .all(limit)
    .map((r) => ({ week: r.week, generatedAt: r.generated_at }));
}

export function deleteWeeklyReport(week) {
  getDb().prepare('DELETE FROM weekly_reports WHERE week=?').run(week);
}

/**
 * 列出「有数据的日期」，供日报面板做日期选择器
 *
 * 三个来源合并：有消息的日子、有操作记录的日子、已有日报的日子。
 * 只返回有日报的日期是不够的——用户往往要给「还没生成日报的那天」补一篇。
 */
export function listReportDays({ limit = 120 } = {}) {
  const d = getDb();

  const reportMap = new Map();
  for (const r of d.prepare('SELECT day, generated_at FROM daily_reports').all()) {
    reportMap.set(r.day, r.generated_at);
  }

  const days = new Map();
  const bump = (day, patch) => {
    if (!day) return;
    const cur = days.get(day) || { day, msgCount: 0, doneCount: 0, reportAt: null };
    days.set(day, { ...cur, ...patch(cur) });
  };

  // 1) 有消息的日期
  for (const r of d
    .prepare(
      `SELECT date(event_time/1000,'unixepoch','localtime') day, COUNT(*) c
         FROM messages WHERE event_time IS NOT NULL GROUP BY day`
    )
    .all()) {
    bump(r.day, (cur) => ({ msgCount: cur.msgCount + r.c }));
  }

  // 2) 有完成动作的日期
  for (const r of d
    .prepare(
      `SELECT date(created_at/1000,'unixepoch','localtime') day, COUNT(*) c
         FROM activity_log WHERE to_status='done' GROUP BY day`
    )
    .all()) {
    bump(r.day, (cur) => ({ doneCount: cur.doneCount + r.c }));
  }

  // 3) 已有日报的日期（即使当天没消息也要能翻到，比如补录的）
  for (const [day, at] of reportMap) {
    bump(day, () => ({ reportAt: at }));
  }

  const out = [...days.values()]
    .sort((a, b) => (a.day < b.day ? 1 : -1))
    .slice(0, limit);

  // 补上 reportAt（bump 里 patch 只覆盖一次，这里统一兜一遍）
  for (const x of out) x.reportAt = reportMap.get(x.day) || null;
  return out;
}

/** 取某天的时间范围 [start, end) */
export function dayRange(dayStr) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const start = new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
  const end = new Date(y, m - 1, d + 1, 0, 0, 0, 0).getTime();
  return { start, end };
}

/** ISO 周编号（周一开始，含该周第一天的年份） */
function isoWeekInfo(d) {
  const t = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const day = (t.getDay() + 6) % 7; // 周一=0
  t.setDate(t.getDate() - day + 3); // 移到该周周四
  const firstThu = new Date(t.getFullYear(), 0, 4);
  const fday = (firstThu.getDay() + 6) % 7;
  firstThu.setDate(firstThu.getDate() - fday + 3);
  const week = 1 + Math.round((t - firstThu) / (7 * 86400000));
  return { year: t.getFullYear(), week };
}

/** 由某天推出所属周 key（形如 2026-W49）与该周 7 天的日期字符串 */
export function weekRangeOfDay(dayStr) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const base = new Date(y, m - 1, d);
  const { year, week } = isoWeekInfo(base);
  const monday = new Date(base);
  monday.setDate(monday.getDate() - ((base.getDay() + 6) % 7));
  const pad = (n) => String(n).padStart(2, '0');
  const days = [];
  for (let i = 0; i < 7; i++) {
    const x = new Date(monday);
    x.setDate(monday.getDate() + i);
    days.push(`${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`);
  }
  return { week: `${year}-W${pad(week)}`, days };
}

/** 汇总某天的任务与动态，供生成日报 */
export function dayDigest(dayStr) {
  const d = getDb();
  const { start, end } = dayRange(dayStr);

  // 当天新增的任务（消息任务）
  const newFromMsg = d
    .prepare(
      `SELECT m.id, s.task, s.priority, s.due, s.category, m.sender, m.conversation_name,
              m.kind, m.event_time,
              COALESCE(
                (SELECT a.to_status FROM activity_log a
                  WHERE a.task_ref = m.id AND a.created_at < ?
                  ORDER BY a.created_at DESC LIMIT 1),
                'todo'
              ) AS board_status
         FROM messages m JOIN summaries s ON s.message_id = m.id
        WHERE s.status='done' AND s.task IS NOT NULL AND s.task != ''
          AND m.event_time >= ? AND m.event_time < ? AND m.archived = 0
          AND m.kind != 'out'   -- 我发出的消息不算"别人找我的任务"`
    )
    .all(end, start, end);

  // 当天新建的手动任务
  const newManual = d
    .prepare(`SELECT * FROM manual_tasks WHERE created_at >= ? AND created_at < ?`)
    .all(start, end);

  // 当天完成的任务
  //
  // 用 activity_log 里「当天最后一次进入 done」来判定，而不是只看
  // task_status.done_at —— 任务被从 done 拖回 doing 时 done_at 会被清空，
  // 只看 done_at 会让那天的「今日完成」凭空消失。
  const doneMsg = d
    .prepare(
      `SELECT m.id, s.task, s.priority, s.category, m.sender, m.kind, m.conversation_name, a.created_at AS done_at
         FROM activity_log a
         JOIN messages m ON m.id = a.task_ref
         JOIN summaries s ON s.message_id = m.id
        WHERE a.to_status = 'done' AND a.action IN ('move','create')
          AND m.kind != 'out'
          AND a.created_at >= ? AND a.created_at < ?
          AND NOT EXISTS (
                SELECT 1 FROM activity_log b
                 WHERE b.task_ref = a.task_ref AND b.created_at > a.created_at
                   AND b.created_at < ? AND b.to_status IS NOT NULL AND b.to_status != 'done')
        GROUP BY m.id
        ORDER BY a.created_at`
    )
    .all(start, end, end);

  const doneManual = d
    .prepare(
      `SELECT mt.id, mt.title, mt.detail, mt.priority, a.created_at AS done_at
         FROM activity_log a
         JOIN manual_tasks mt ON mt.id = a.task_ref
        WHERE a.to_status = 'done' AND a.action IN ('move','create')
          AND a.created_at >= ? AND a.created_at < ?
          AND NOT EXISTS (
                SELECT 1 FROM activity_log b
                 WHERE b.task_ref = a.task_ref AND b.created_at > a.created_at
                   AND b.created_at < ? AND b.to_status IS NOT NULL AND b.to_status != 'done')
        GROUP BY mt.id
        ORDER BY a.created_at`
    )
    .all(start, end, end);

  // 当天结束时仍「进行中 / 待完成」的任务
  //
  // 关键：不能用「今天此刻的状态」去顶历史日报，否则回溯某天时
  // 会把那之后才接的任务也算进去、把当时还没做完的漏掉。
  // 这里按 activity_log 回放「当天 23:59:59 之前最后一次状态变更」，
  // 得到该任务在那一天结束时的真实状态。
  const openMsg = d
    .prepare(
      `SELECT * FROM (
         SELECT m.id, s.task, s.priority, s.due, s.category, m.event_time, m.kind, m.conversation_name, m.sender,
                COALESCE(
                  (SELECT a.to_status FROM activity_log a
                    WHERE a.task_ref = m.id AND a.created_at < ?
                    ORDER BY a.created_at DESC LIMIT 1),
                  'todo'
                ) AS board_status
           FROM messages m JOIN summaries s ON s.message_id = m.id
          WHERE s.status='done' AND s.task IS NOT NULL AND s.task != ''
            AND m.archived=0 AND m.event_time < ? AND m.kind != 'out'
       ) WHERE board_status != 'done'
       ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, event_time DESC`
    )
    .all(end, end);

  const openManual = d
    .prepare(
      `SELECT * FROM (
         SELECT mt.id, mt.title, mt.detail, mt.priority, mt.due, mt.created_at,
                COALESCE(
                  (SELECT a.to_status FROM activity_log a
                    WHERE a.task_ref = mt.id AND a.created_at < ?
                    ORDER BY a.created_at DESC LIMIT 1),
                  mt.status
                ) AS status
           FROM manual_tasks mt
          WHERE mt.created_at < ?
       ) WHERE status != 'done'
       ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, created_at DESC`
    )
    .all(end, end);

  // 当天动态
  const acts = listActivity({ since: start, limit: 500 }).filter((a) => a.createdAt < end);

  // 当天消息量
  const msgCount = d
    .prepare(
      `SELECT kind, COUNT(*) c FROM messages
        WHERE event_time >= ? AND event_time < ? AND archived=0 GROUP BY kind`
    )
    .all(start, end);

  return {
    day: dayStr,
    newFromMsg,
    newManual,
    doneMsg,
    doneManual,
    openMsg,
    openManual,
    activities: acts,
    msgCount,
  };
}

export { STATUS_LABEL, ACTION_LABEL };

export function closeDb() {
  if (db) {
    try {
      db.close();
    } catch {}
    db = null;
  }
}
