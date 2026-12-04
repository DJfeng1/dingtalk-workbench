/**
 * 定时任务：每天 17:30 自动生成当日工作日报
 * 以及在服务启动时补生成（如果当天已过 17:30 但还没生成）
 */
import { loadConfig, PATHS } from './config.mjs';
import { generateDailyReport, generateWeeklyReport } from './report.mjs';
import * as db from './db.mjs';
import fs from 'node:fs';
import path from 'node:path';

let timer = null;
let lastFiredDay = null;

function log(msg) {
  const ts = new Date().toISOString();
  const line = `[${ts}] [scheduler] ${msg}\n`;
  try {
    fs.mkdirSync(PATHS.logs, { recursive: true });
    fs.appendFileSync(path.join(PATHS.logs, 'scheduler.log'), line, 'utf8');
  } catch {}
  console.log(`[scheduler] ${msg}`);
}

function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 计算距离下一个触发时刻的毫秒数 */
function msUntilNext(hour, minute) {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
  if (next.getTime() <= now.getTime()) {
    next.setDate(next.getDate() + 1);
  }
  return next.getTime() - now.getTime();
}

async function fireDaily() {
  const day = todayStr();
  if (lastFiredDay === day) {
    log(`${day} 已生成过，跳过`);
    return;
  }
  log(`开始生成 ${day} 日报`);
  try {
    const r = await generateDailyReport(day);
    lastFiredDay = day;
    db.setMeta('last_report_day', day);
    log(`日报生成完成（${r.usedAI ? 'AI' : '规则模板'}），${r.content.length} 字`);
  } catch (e) {
    log(`生成失败: ${e.message}`);
  }
}

function scheduleNext() {
  const cfg = loadConfig();
  const { hour, minute } = cfg.report?.dailyTime || { hour: 17, minute: 30 };

  const ms = msUntilNext(hour, minute);
  const nextAt = new Date(Date.now() + ms);
  log(`下次自动生成时间：${nextAt.toLocaleString('zh-CN')}`);

  timer = setTimeout(async () => {
    await fireDaily();
    scheduleNext(); // 递归安排第二天
  }, ms);

  // 长定时器可能受系统休眠影响，加个兜底：每 5 分钟检查一次是否到点
  if (!globalThis.__reportWatchdog) {
    globalThis.__reportWatchdog = setInterval(() => {
      const now = new Date();
      const cfg2 = loadConfig();
      const t = cfg2.report?.dailyTime || { hour: 17, minute: 30 };
      const day = todayStr();
      // 已过触发时间、且今天还没生成 → 补生成
      const passed =
        now.getHours() > t.hour ||
        (now.getHours() === t.hour && now.getMinutes() >= t.minute);
      if (passed && lastFiredDay !== day) {
        const existing = db.getDailyReport(day);
        if (!existing) {
          log('看门狗检测到今日日报缺失，补生成');
          fireDaily();
        } else {
          lastFiredDay = day;
        }
      }
    }, 5 * 60 * 1000);
  }
}

let weeklyTimer = null;

async function fireWeekly() {
  const day = todayStr();
  const { week, days } = db.weekRangeOfDay(day);
  if (db.getWeeklyReport(week)) {
    log(`${week} 周报已存在，跳过`);
    return;
  }
  log(`开始生成 ${week} 周报`);
  try {
    const r = await generateWeeklyReport(week, days);
    log(`周报生成完成（${r.usedAI ? 'AI' : '规则模板'}），${r.content.length} 字`);
  } catch (e) {
    log(`周报生成失败: ${e.message}`);
  }
}

function scheduleWeekly() {
  const cfg = loadConfig();
  if (cfg.report?.autoWeekly === false) {
    log('自动周报已禁用');
    return;
  }
  const targetDay = cfg.report?.weeklyDay ?? 5; // 0=周日..5=周五
  const { hour, minute } = cfg.report?.weeklyTime || { hour: 18, minute: 0 };
  const now = new Date();
  const cur = now.getDay();
  let delta = (targetDay - cur + 7) % 7;
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + delta, hour, minute, 0, 0);
  // 若就是今天但已过时刻，顺延一周
  if (delta === 0 && next.getTime() <= now.getTime()) {
    next.setDate(next.getDate() + 7);
  }
  const ms = next.getTime() - now.getTime();
  log(`下次自动生成周报：${next.toLocaleString('zh-CN')}`);
  weeklyTimer = setTimeout(async () => {
    await fireWeekly();
    scheduleWeekly();
  }, ms);
}

export function startScheduler() {
  const cfg = loadConfig();
  if (cfg.report?.autoDaily === false && cfg.report?.autoWeekly === false) {
    log('自动日报和周报都已禁用');
    return;
  }

  // 启动时检查：如果今天已过触发时间但没日报，立即补一份
  const t = cfg.report?.dailyTime || { hour: 17, minute: 30 };
  const now = new Date();
  const day = todayStr();
  const passed = now.getHours() > t.hour || (now.getHours() === t.hour && now.getMinutes() >= t.minute);

  const existing = db.getDailyReport(day);
  if (existing) {
    lastFiredDay = day;
    log(`${day} 日报已存在，跳过补生成`);
  } else if (passed) {
    log('启动时发现今日日报缺失，立即生成');
    setTimeout(() => fireDaily().catch(() => {}), 3000);
  }

  if (cfg.report?.autoDaily !== false) scheduleNext();
  scheduleWeekly();
}

export function stopScheduler() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (weeklyTimer) {
    clearTimeout(weeklyTimer);
    weeklyTimer = null;
  }
}

export { fireDaily };
