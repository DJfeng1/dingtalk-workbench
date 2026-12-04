/**
 * 日报生成器：把当天的任务与操作动态，整理成可直接粘贴进钉钉日志的汇报文本
 */
import { loadConfig } from './config.mjs';
import * as db from './db.mjs';
import { chat, stripFence, getUsage } from './llm.mjs';
import { buildRuleReport } from './rules.mjs';

const SYS_PROMPT = `你是公司市场部设计组{owner}的工作日报助手。
根据提供的当天工作数据，生成一份简洁、专业、可直接粘贴到钉钉日志的工作日报。

【最重要的一条规则】
写成连贯通顺的短文，不要逐条编号、不要把每件事拆成孤立的一行。
同一段里用自然的句子把事情串起来，读起来像一段完整的话，而不是清单。

输出要求：
1. 纯文本，不要 markdown 代码块、不要 # 号标题、不要用 "1. " "2. " 编号
2. 结构固定为三段，每段标题独立成行，标题下面是一整段连贯的话：
   【今日完成】
   【进行中】
   【明日计划】
3. 【今日完成】= 用 2-4 句连贯的话，把今天做完的事串成一段；每件事都要自然带出「谁找我做的」和「结果」
4. 【进行中】= 用 2-4 句连贯的话，把还在做的事串成一段；每件事带出对接人和当前进度
5. 【明日计划】= 根据进行中的任务推断，用 1-3 句连贯的话写成一段，同样带对接人
6. 句子之间用「；」「，」「并且」「其中」「另外」等自然衔接，形成完整段落
7. 数据里没写对接人的任务（如自己添加的），对接人写「自己」
8. 如果某段没有内容，写「无」
9. 绝对不要编造数据里没有的人名或事项；语言精炼，全篇控制在 250 字以内

示例格式：
【今日完成】
今天完成了同事甲要求的视频剪辑并交付确认，同时处理了同事乙提出的翻译范围调整，已改为仅德法意西语种。

【进行中】
同事丙要求的彩盒包装视频拍摄脚本已完成、待拍摄，同事乙提的中文说明需求还在等他回复。

【明日计划】
明天优先完成同事丙的彩盒包装视频拍摄与初剪，并跟进同事乙的中文说明问题。`;

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 构造喂给模型的当日数据摘要 */
/**
 * 构造喂给模型的当日数据摘要
 * 关键：每条任务都要带「谁找我 / 在哪个群 / 当前进度」，否则总结出来分不清谁跟谁
 */
function buildDigestText(digest) {
  const lines = [];
  lines.push(`日期：${digest.day}`);

  const msgTotal = digest.msgCount.reduce((s, x) => s + x.c, 0);
  const atCount = digest.msgCount.find((x) => x.kind === 'at')?.c || 0;
  const dmCount = digest.msgCount.find((x) => x.kind === 'dm')?.c || 0;
  lines.push(`今日收到 ${msgTotal} 条工作消息（群里@我 ${atCount} 条，私聊 ${dmCount} 条）`);
  lines.push('');

  // 拼「来源」描述：谁 + 在哪找我
  const srcOf = (x) => {
    if (!x.sender) return '来源未知';
    if (x.kind === 'at') return `${x.sender}（群「${x.conversation_name || '未知群'}」@我）`;
    if (x.kind === 'dm') return `${x.sender}（私聊）`;
    return x.sender;
  };

  // 手动任务：优先用 detail 里记录的对接人（补录时会写「对接人：XXX」）
  const manualWho = (x) => {
    const m = String(x.detail || '').match(/对接人[:：]\s*([^｜|\n]+)/);
    if (m && m[1].trim()) return m[1].trim();
    return '自己';
  };

  // ---------- 当天完成 ----------
  const doneAll = [
    ...digest.doneMsg.map((x) => ({
      title: x.task,
      from: srcOf(x),
      who: x.sender,
      prio: x.priority,
      time: x.done_at,
      manual: false,
    })),
    ...digest.doneManual.map((x) => ({
      title: x.title,
      from: manualWho(x),
      who: '我',
      prio: x.priority,
      time: x.done_at,
      manual: true,
    })),
  ].sort((a, b) => (a.time || 0) - (b.time || 0));

  lines.push('【当天完成的任务】（每条都注明是谁提的需求）');
  if (doneAll.length === 0) {
    lines.push('（无）');
  } else {
    for (const x of doneAll) {
      lines.push(`- ${x.title}｜对接人：${x.from}｜${fmtTime(x.time)} 完成`);
    }
  }
  lines.push('');

  // ---------- 进行中 ----------
  const doing = [
    ...digest.openMsg
      .filter((x) => x.board_status === 'doing')
      .map((x) => ({
        title: x.task,
        from: srcOf(x),
        who: x.sender,
        due: x.due,
      })),
    ...digest.openManual
      .filter((x) => x.status === 'doing')
      .map((x) => ({
        title: x.title,
        from: manualWho(x),
        who: '我',
        due: x.due,
      })),
  ];
  lines.push('【进行中的任务】（进度：处理中，未完成）');
  if (doing.length === 0) lines.push('（无）');
  else
    for (const x of doing) {
      lines.push(`- ${x.title}｜对接人：${x.from}｜进度：处理中${x.due ? `｜截止 ${x.due}` : ''}`);
    }
  lines.push('');

  // ---------- 待完成 ----------
  const todo = [
    ...digest.openMsg
      .filter((x) => x.board_status === 'todo')
      .map((x) => ({
        title: x.task,
        from: srcOf(x),
        who: x.sender,
        due: x.due,
      })),
    ...digest.openManual
      .filter((x) => x.status === 'todo')
      .map((x) => ({
        title: x.title,
        from: manualWho(x),
        who: '我',
        due: x.due,
      })),
  ];
  lines.push('【待完成的任务】（进度：还没开始）');
  if (todo.length === 0) lines.push('（无）');
  else
    for (const x of todo.slice(0, 20)) {
      lines.push(`- ${x.title}｜对接人：${x.from}｜进度：待开始${x.due ? `｜截止 ${x.due}` : ''}`);
    }
  lines.push('');

  // ---------- 今天新接到 ----------
  const todayNew = [
    ...digest.newFromMsg.map((x) => ({
      title: x.task,
      from: srcOf(x),
    })),
    ...digest.newManual.map((x) => ({
      title: x.title,
      from: manualWho(x),
    })),
  ];
  lines.push('【今天新接到的任务】');
  if (todayNew.length === 0) lines.push('（无）');
  else for (const x of todayNew) lines.push(`- ${x.title}｜来自：${x.from}`);

  return lines.join('\n');
}

/** 用 AI 生成日报；失败时退化为规则模板 */
export async function generateDailyReport(dayStr) {
  const digest = db.dayDigest(dayStr);
  const digestText = buildDigestText(digest);
  const cfg = loadConfig();
  const owner = String(cfg.ui?.ownerName || '我').trim() || '我';

  let content = '';
  let aiError = null;
  let usedAI = false;

  if (cfg.summarizer.enabled) {
    // 日报是「写作任务」，必须用真正的 AI 通道：
    //  - 排除 rules：它只做单条消息总结，会把日报提示词当消息返回 JSON
    //  - 排除 ollama：本地 4B 小模型写不出像样的日报
    const all = (cfg.summarizer.channels || []);
    const cloudChannels = all.filter((c) => c !== 'rules' && c !== 'ollama');

    if (cloudChannels.length > 0) {
      const r = await chat({
        system: SYS_PROMPT.replaceAll('{owner}', owner),
        user: `请根据以下工作数据生成 ${dayStr} 的工作日报：\n\n${digestText}`,
        temperature: 0.3,
        maxTokens: 2000,
        channelList: cloudChannels,
      });

      if (r.ok) {
        const cleaned = stripFence(r.content);
        // 校验：日报必须是「【今日完成】」这类结构，不能是 JSON
        if (isValidReport(cleaned)) {
          content = cleaned;
          usedAI = true;
        } else {
          aiError = 'AI 返回内容不是日报格式';
          console.warn('[report]', aiError);
        }
      } else {
        aiError = r.error;
        console.warn('[report] AI 生成失败，使用规则模板:', String(r.error).slice(0, 120));
      }
    } else {
      aiError = '没有配置云端 AI 通道（请在设置里填写 DeepSeek 或千问的 API Key）';
    }
  }

  if (!content.trim()) {
    content = buildFallbackReport(digest, dayStr);
  }

  db.saveDailyReport(dayStr, content, {
    msgTotal: digest.msgCount.reduce((s, x) => s + x.c, 0),
    done: digest.doneMsg.length + digest.doneManual.length,
    doing: digest.openMsg.filter((x) => x.board_status === 'doing').length,
    todo: digest.openMsg.filter((x) => x.board_status === 'todo').length,
  });

  return {
    day: dayStr,
    content,
    digestText,
    usedAI,
    aiError,
    channel: usedAI ? 'ai' : 'rules',
    usage: getUsage(),
  };
}

/**
 * 校验 AI 返回的是不是真正的日报
 * 防止把消息总结的 JSON 误当成日报保存
 */
function isValidReport(text) {
  if (!text || text.length < 10) return false;

  const t = String(text).trim();

  // 明显是 JSON（消息总结的产物）→ 不是日报
  if (/^\s*\{/.test(t) && /"(who|intent|task|priority|actionItems)"/.test(t)) return false;
  if (/^\s*\[/.test(t) && /"(who|intent|task)"/.test(t)) return false;

  // 必须是日报结构：至少含一个段落标题
  const hasSection = /【(今日完成|进行中|明日计划|今天完成)】/.test(t);
  if (!hasSection) return false;

  return true;
}

/**
 * 规则模板兜底（不依赖 AI）：归纳聚合版。
 *
 * 支持两种归类方式（设置里「日报归类方式」切换）：
 *   - category：按工作类别编号（视频剪辑/翻译/素材核对…）
 *   - person：按对接人编号（廖金玉/邱多佳/张婷…）
 * 两者都输出带 1. 2. 3. 编号的清单，并标注私聊 💬 / 群@ 📣 来源。
 *
 * 运行时正常显示真实人名（本地私密使用）；GitHub 公开文件的脱敏层与此无关。
 */
export function buildFallbackReport(digest, dayStr) {
  const clean = (s) => String(s || '').replace(/[（(][^）)]*[）)]/g, '').trim();

  /** 是否为纯媒体占位（[图片]/[文件] 这类，不是真事项名） */
  const isMediaOnly = (s) => /^\s*\[(图片|语音|视频|文件|表情|位置|名片)(\s*×\d+)?\]\s*$/.test(String(s || '').trim());

  /** 剥掉句首/句中的媒体占位，得到真正的描述 */
  const stripMedia = (s) =>
    String(s || '')
      .replace(/\[(图片|语音|视频|文件|表情|位置|名片)(\s*×\d+)?\]/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();

  /**
   * 把一条任务的标题规范成可读事项名：
   *  - 「[图片]」这种纯占位 → 用对接人的诉求描述代替，没有就返回空（不写进日报）
   *  - 「[图片] 这个字体对么」→ 去掉占位，保留文字
   */
  const normalizeTitle = (task, who) => {
    const t = String(task || '').trim();
    if (!t) return '';
    if (isMediaOnly(t)) return '';
    const noMedia = stripMedia(t);
    if (noMedia && noMedia !== t) return noMedia;
    return t;
  };

  const manualWho2 = (x) => {
    const m = String(x.detail || '').match(/对接人[:：]\s*([^｜|\n]+)/);
    if (m && m[1].trim()) return m[1].trim();
    return '自己';
  };

  let groupBy = 'category';
  try {
    const cfg = loadConfig();
    groupBy = cfg.report?.groupBy === 'person' ? 'person' : 'category';
  } catch {}

  // 事项主题词典：把聊同一件事的多条消息归并成一件汇报事项。
  // 命中主题 = 一个事项；未命中则回退到工作类别。可在周边项目里按需增补词条。
  const ITEM_TOPICS = [
    { name: '墨盒品牌视频拍摄与剪辑', res: [/墨盒/, /162A/, /INK4U/, /产品展示/, /拍摄要求/, /拍摄过/] },
    { name: '印彩呈视频底色处理', res: [/印彩呈/, /底色/, /白底/, /logo/i] },
    { name: '视频字幕与细节调整', res: [/字幕/, /细节.*调整/, /细节调整/, /细节.*改/] },
    { name: '素材查找与确认', res: [/素材网/, /素材/, /素材都/] },
    { name: 'TB 需求撰写', res: [/TB/, /写需求/, /写个需求/] },
    { name: '需求确认与暂缓', res: [/新需求/, /先不改/, /奇怪的需求/, /需求吗/] },
    { name: '进度催办', res: [/催/, /尽量早/, /什么时候/, /进度/, /好了吗/] },
  ];

  // 把一句聊天原话客观化，用作汇报里的"进展"（去第一人称、语气词、疑问）
  const phrase = (s) => String(s || '')
    .replace(/^那(?=我|你|就)/, '')
    .replace(/^(嗯|哈喽|你好|我看|我这边|我就)/, '')
    .replace(/(吧|吗|呢|啊|哈|就行|就差不多了)[。！!~～\s]*$/g, '')
    .replace(/^(我|你)(去|把|这边)?/, '')
    .replace(/\s+/g, ' ')
    .trim();

  // 结论性打分：越像"定了/确认了"越靠前，作为该事项的汇报句
  const verdictScore = (s) => {
    let n = 0;
    if (/确认|可以|没必要|不用|不需要|已|完成|定了|发群|就行|差不多了/.test(s)) n += 3;
    if (/需要|要|做|改|调整|发|拍|剪/.test(s)) n += 1;
    if (/[吗？?]/.test(s)) n -= 2;
    return n + Math.min(6, String(s).length / 8);
  };

  const topicOf = (x) => {
    if (groupBy === 'person') return x.who && x.who !== '未知' ? x.who : '其他';
    const t = x.t || '';
    for (const tp of ITEM_TOPICS) if (tp.res.some((re) => re.test(t))) return tp.name;
    if (x.category && x.category !== '闲聊' && x.category !== '信息通知') return x.category;
    return '其他事项';
  };

  /**
   * 按事项归并成编号汇报清单：一件事一条，标题=事项名，括号=对接人，冒号后=汇报口吻的进展。
   * 返回 { lines: string[], total }
   */
  const aggregate = (items, { maxItems = 8 } = {}) => {
    const seen = new Set();
    const uniq = [];
    for (const x of items) {
      const who = x.who && x.who !== '未知' ? x.who : '';
      // 规范标题：去掉媒体占位；纯 [图片] 这类直接丢弃，不进日报
      const t = clean(normalizeTitle(x.t, who));
      if (!t || /^无实质|^无$|闲聊/.test(t)) continue;
      const key = t.replace(/\s/g, '');
      if (seen.has(key)) continue;
      seen.add(key);
      uniq.push({ t, who, category: x.category || '' });
    }
    const total = uniq.length;
    if (!total) return { lines: ['无'], total: 0 };

    const groups = new Map();
    for (const x of uniq) {
      const k = topicOf(x);
      if (!groups.has(k)) groups.set(k, { who: new Set(), phrases: [], count: 0 });
      const g = groups.get(k);
      g.count += 1;
      if (x.who) g.who.add(x.who);
      g.phrases.push({ text: phrase(x.t), score: verdictScore(x.t) });
    }

    const lines = [];
    let n = 0;
    const sorted = [...groups.entries()].sort((a, b) => b[1].count - a[1].count);
    for (const [name, g] of sorted) {
      if (n >= maxItems) break;
      const who = [...g.who].slice(0, 4).join('、');
      const best = g.phrases.slice().sort((a, b) => b.score - a.score)
        .slice(0, 2).map((p) => p.text).filter((p) => p && p !== name);
      let detail = best.join('；');
      if (g.count > best.length) detail += ` 等 ${g.count} 条相关沟通`;
      n += 1;
      lines.push(`${n}. ${name}${who ? `（${who}）` : ''}${detail ? `：${detail}。` : ''}`);
    }
    return { lines, total };
  };

  const doneAgg = aggregate([
    ...digest.doneMsg.map((x) => ({ t: x.task, who: x.sender, category: x.category })),
    ...digest.doneManual.map((x) => ({ t: x.title, who: manualWho2(x), category: x.category })),
  ]);

  const doingAgg = aggregate([
    ...digest.openMsg.filter((x) => x.board_status === 'doing').map((x) => ({ t: x.task, who: x.sender, category: x.category })),
    ...digest.openManual.filter((x) => x.status === 'doing').map((x) => ({ t: x.title, who: manualWho2(x), category: x.category })),
  ], { maxItems: 4 });

  const todoAgg = aggregate([
    ...digest.openMsg.filter((x) => x.board_status === 'todo').map((x) => ({ t: x.task, who: x.sender, category: x.category })),
    ...digest.openManual.filter((x) => x.status === 'todo').map((x) => ({ t: x.title, who: manualWho2(x), category: x.category })),
  ], { maxItems: 3 });

  /**
   * 明日计划兜底：待办为空时，用「今天还在进行中的事」续排到明天。
   * 业务上这更贴近实际——没做完的事明天本来就要接着做，
   * 而原来的逻辑只取 todo，导致全天任务都在 doing 时「明日计划」写「无」。
   */
  let todoLines = todoAgg.lines;
  if (!todoAgg.total) {
    const carry = aggregate([
      ...digest.openMsg.filter((x) => x.board_status === 'doing').map((x) => ({ t: x.task, who: x.sender, category: x.category })),
      ...digest.openManual.filter((x) => x.status === 'doing').map((x) => ({ t: x.title, who: manualWho2(x), category: x.category })),
    ], { maxItems: 3 });
    if (carry.total) todoLines = carry.lines;
  }

  return [
    `【今日完成】\n${doneAgg.lines.join('\n')}`,
    '',
    `【进行中】\n${doingAgg.lines.join('\n')}`,
    '',
    `【明日计划】\n${todoLines.join('\n')}`,
  ].join('\n');
}

/** 生成「操作日志」文本：谁在什么时候把什么任务从哪移到哪 */
export function buildActivityLogText({ since = null, limit = 100 } = {}) {
  const acts = db.listActivity({ since, limit });
  if (!acts.length) return '（暂无操作记录）';

  const groups = new Map();
  for (const a of acts) {
    const d = new Date(a.createdAt);
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (!groups.has(day)) groups.set(day, []);
    groups.get(day).push(a);
  }

  const out = [];
  for (const [day, list] of groups) {
    out.push(`■ ${day}`);
    for (const a of list) {
      const t = fmtTime(a.createdAt);
      const title = a.taskTitle || '(未知任务)';
      if (a.action === 'move') {
        out.push(`  ${t}  ${title}  ${a.fromLabel || '?'} → ${a.toLabel || '?'}`);
      } else if (a.action === 'create') {
        out.push(`  ${t}  [新建] ${title}`);
      } else if (a.action === 'delete') {
        out.push(`  ${t}  [删除] ${title}`);
      } else if (a.action === 'update') {
        out.push(`  ${t}  [修改] ${title}`);
      } else {
        out.push(`  ${t}  ${a.actionLabel}: ${title}`);
      }
    }
    out.push('');
  }
  return out.join('\n').trim();
}

/** 周报专用提示词：按周维度总结，突出对接人、进度和整体节奏 */
const WEEK_SYS_PROMPT = `你是公司市场部设计组{owner}的周报助手。
根据提供的整周工作数据（每天的任务与动态），生成一份专业、可直接粘贴的周报。

要求：
1. 纯文本，不要 markdown 代码块、不要 # 号标题、不要用 "1. " "2. " 编号
2. 结构固定为三段，每段标题独立成行，标题下面是一整段连贯的话：
   【本周完成】
   【进行中与风险】
   【下周计划】
3. 【本周完成】= 用 3-6 句连贯的话把本周完成的事串成一段，每件事自然带出对接人和结果
4. 【进行中与风险】= 用 2-5 句连贯的话把在做或可能延期的事串成一段，带出对接人、当前进度、卡点
5. 【下周计划】= 根据进行中的任务推断，用 2-4 句连贯的话写成一段，带对接人
6. 句子之间用「；」「，」「其中」「另外」自然衔接，形成完整段落
7. 同一事项合并去重，只写一次（取最新进度）
8. 不要编造数据里没有的人名或事项；全篇控制在 400 字以内
9. 若某段无内容写「无」`;

/**
 * 生成周报：汇总一周 7 天的 dayDigest，交给云端 AI；失败时规则兜底
 * @param {string} weekKey 形如 2026-W49
 * @param {string[]} days 该周 7 天日期字符串
 */
export async function generateWeeklyReport(weekKey, days) {
  const perDay = [];
  for (const day of days) {
    const dg = db.dayDigest(day);
    const hasData =
      dg.msgCount.length || dg.doneMsg.length || dg.doneManual.length ||
      dg.openMsg.length || dg.openManual.length || dg.activities.length;
    if (!hasData) continue;
    perDay.push({ day, text: buildDigestText(dg) });
  }

  const digestText = perDay.map((x) => `===== ${x.day} =====\n${x.text}`).join('\n\n') || '（本周暂无数据）';

  let content = '';
  let aiError = null;
  let usedAI = false;

  const cfg = loadConfig();
  const owner = String(cfg.ui?.ownerName || '我').trim() || '我';
  if (cfg.summarizer.enabled) {
    const cloudChannels = (cfg.summarizer.channels || []).filter((c) => c !== 'rules' && c !== 'ollama');
    if (cloudChannels.length > 0) {
      const r = await chat({
        system: WEEK_SYS_PROMPT.replaceAll('{owner}', owner),
        user: `请根据以下本周（${weekKey}）每天的摘要，生成一份周报：\n\n${digestText}`,
        temperature: 0.3,
        maxTokens: 3000,
        channelList: cloudChannels,
      });
      if (r.ok) {
        const cleaned = stripFence(r.content);
        if (/【(本周完成|进行中与风险|下周计划)】/.test(cleaned)) {
          content = cleaned;
          usedAI = true;
        } else {
          aiError = 'AI 返回内容不是周报格式';
          console.warn('[report]', aiError);
        }
      } else {
        aiError = r.error;
        console.warn('[report] 周报 AI 失败，使用规则模板:', String(r.error).slice(0, 120));
      }
    } else {
      aiError = '没有配置云端 AI 通道';
    }
  }

  // 规则兜底：把本周已保存的日报按段拼起来
  if (!content.trim()) {
    const secs = { done: [], doing: [], todo: [] };
    for (const day of days) {
      const saved = db.getDailyReport(day);
      if (!saved) continue;
      const t = saved.content || '';
      const grab = (name, nextNames) => {
        const re = new RegExp(`【${name}】([\\s\\S]*?)(?=【(?:${nextNames.join('|')})】|$)`);
        const m = t.match(re);
        return m ? m[1].split('\n').map((s) => s.trim()).filter((s) => s && !/^无$/.test(s)) : [];
      };
      secs.done.push(...grab('今日完成', ['进行中', '明日计划']));
      secs.doing.push(...grab('进行中', ['明日计划']));
      secs.todo.push(...grab('明日计划', []));
    }
    const uniq = (a) => [...new Set(a)];
    const para = (title, arr) => `${title}\n` + (arr.length ? arr.join('；').replace(/；$/, '') + '。' : '无');
    content = [
      para('【本周完成】', uniq(secs.done)),
      '',
      para('【进行中与风险】', uniq(secs.doing)),
      '',
      para('【下周计划】', uniq(secs.todo).slice(0, 6)),
    ].join('\n');
  }

  const stats = {
    daysWithData: perDay.length,
    msgTotal: perDay.reduce((s, x) => {
      const m = x.text.match(/今日收到 (\d+) 条/);
      return s + (m ? Number(m[1]) : 0);
    }, 0),
  };
  db.saveWeeklyReport(weekKey, content, stats);

  return {
    week: weekKey,
    content,
    digestText,
    usedAI,
    aiError,
    channel: usedAI ? 'ai' : 'rules',
    usage: getUsage(),
  };
}

export { buildDigestText };
