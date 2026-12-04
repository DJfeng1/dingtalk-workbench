/**
 * 任务桌面提醒
 * - 高优先级未完成任务：进入看板时提醒一次
 * - 有明确截止时间的任务：截止前 N 分钟提醒一次
 * 通过 server 的 broadcast('reminder', ...) 推给前端弹Notification。
 */
import * as db from './db.mjs';
import { loadConfig } from './config.mjs';

const fired = new Set(); // 去重：id + 类型，进程内有效

/** 尽力把中文/数字截止时间解析成时间戳；解析不出返回 null */
export function parseDue(due) {
  if (!due || typeof due !== 'string') return null;
  const s = due.trim();
  const now = new Date();
  const p2 = (n) => String(n).padStart(2, '0');

  // 绝对时间：2026-11-25 09:30 / 2026/11/25 9:30 / 2026-11-25
  let m = s.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\s+(\d{1,2})[:：](\d{1,2}))?/);
  if (m) {
    const [, y, mo, d, hh, mm] = m;
    return new Date(+y, +mo - 1, +d, hh ? +hh : 23, mm ? +mm : 59, 0, 0).getTime();
  }

  // 相对天：今天/明天/后天 + 可选 上午/下午 + 时刻
  const dayMap = { 今天: 0, 今日: 0, 明天: 1, 明日: 1, 后天: 2 };
  let dayOffset = null;
  for (const [k, v] of Object.entries(dayMap)) {
    if (s.includes(k)) { dayOffset = v; break; }
  }
  if (dayOffset !== null) {
    const base = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset);
    let hh = 18, mm = 0; // 只有日期没时刻时，默认当天 18:00
    const t = s.match(/(\d{1,2})\s*[:：]\s*(\d{1,2})/);
    if (t) {
      hh = +t[1]; mm = +t[2];
    } else {
      const c = s.match(/(\d{1,2})\s*点(半)?/);
      if (c) { hh = +c[1]; mm = c[2] ? 30 : 0; }
    }
    if (/下午|晚上/.test(s) && hh < 12) hh += 12;
    if (/上午/.test(s) && hh === 12) hh = 0;
    if (hh > 23) hh = 23;
    return new Date(base.getFullYear(), base.getMonth(), base.getDate(), hh, mm, 0, 0).getTime();
  }

  // 纯时刻 HH:mm（视为今天）
  m = s.match(/^(\d{1,2})[:：](\d{1,2})$/);
  if (m) {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), +m[1], +m[2], 0, 0).getTime();
  }
  return null;
}

/**
 * 检查任务并产出待发提醒列表。
 * @param {Set<string>} activeTasks 当前看板任务 id 集合（用于新任务检测）
 * @returns {Array<{id,title,priority,due,type,message}>}
 */
export function checkReminders(seenTasks) {
  const cfg = loadConfig();
  const rcfg = cfg.reminder || {};
  if (rcfg.enabled === false) return [];
  const beforeDueMin = Number(rcfg.beforeDueMin ?? 30);
  const now = Date.now();
  const out = [];

  let tasks = [];
  try {
    tasks = db.listTasks({ limit: 300 });
  } catch {
    return [];
  }

  for (const t of tasks) {
    if (t.boardStatus === 'done') continue;
    const title = t.title || t.task || t.intent || '待办';

    // 新出现的高优先级任务 → 提醒一次
    if (t.priority === 'high' && !seenTasks.has(t.id)) {
      const key = `${t.id}:high`;
      if (!fired.has(key)) {
        fired.add(key);
        out.push({
          id: t.id, title, priority: 'high', due: t.due || '', type: 'high',
          message: `高优先级任务：${title}${t.due ? `（截止 ${t.due}）` : ''}`,
        });
      }
    }

    // 截止前提醒
    const ts = parseDue(t.due);
    if (ts !== null) {
      const diff = ts - now;
      if (diff > 0 && diff <= beforeDueMin * 60 * 1000) {
        const key = `${t.id}:due`;
        if (!fired.has(key)) {
          fired.add(key);
          out.push({
            id: t.id, title, priority: t.priority || 'medium', due: t.due, type: 'due',
            message: `即将截止：${title}（${t.due}）`,
          });
        }
      }
    }
  }
  return out;
}

/** 记录当前看板任务 id（用于下一轮检测新任务） */
export function snapshotTasks() {
  try {
    return new Set(db.listTasks({ limit: 300 }).filter((t) => t.boardStatus !== 'done').map((t) => t.id));
  } catch {
    return new Set();
  }
}
