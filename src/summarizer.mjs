/**
 * AI 总结器：把一条钉钉消息变成结构化任务卡
 * 统一走 llm.mjs（多通道自动切换）
 */
import { loadConfig } from './config.mjs';
import { chat, parseJsonLoose } from './llm.mjs';
import { analyzeByRules, isTrivialMessage } from './rules.mjs';

const SYSTEM_PROMPT = `你是钉钉消息智能分析助手，服务对象是公司市场部设计组的{owner}。
你的任务：把一条"别人找我"的钉钉消息，提炼成一张工作卡片。

只输出一个 JSON 对象，不要 markdown 代码块，不要任何解释文字。字段如下：

{
  "who": "谁找的我（发送人姓名，保持原样）",
  "intent": "他找我要干什么（一句话，20字以内，动宾结构）",
  "task": "需要我做的具体任务（一句话，30字以内；纯通知无需行动时填空字符串）",
  "priority": "high | medium | low",
  "due": "截止时间（能推断才填，格式如 2026-11-25 09:30 或 明天上午；推断不出填空字符串）",
  "category": "需求对接 | 进度催办 | 信息通知 | 会议安排 | 审批确认 | 素材交付 | 问题反馈 | 闲聊",
  "actionItems": ["需要我执行的具体动作，每条15字以内，最多4条"],
  "sentiment": "neutral | urgent | friendly | complaint"
}

判断规则：
- priority=high：明确催办、有硬性截止、影响他人工作、领导指派、客户投诉
- priority=medium：需要我回应或交付，但时间宽松
- priority=low：纯知会、通知、闲聊、已完成的同步
- task 和 actionItems 是给"我"看的待办，不要复述对方原话
- 如果消息只是通知无需行动，task 填空字符串，actionItems 填 []
- 中文消息用中文输出

示例输入：同事甲 在群「视频管理群」@我：「明天上午9:30从这里出发」
示例输出：{"who":"同事甲","intent":"通知明天上午集合出发","task":"明天9:30前到集合点出发","priority":"medium","due":"明天上午 09:30","category":"会议安排","actionItems":["9:30前到集合点"],"sentiment":"neutral"}`;

// 「我发出的」消息专用提示词：提炼我答应别人的承诺/安排，防止自己忘记
const OUT_SYSTEM_PROMPT = `你是个人工作助理，服务对象是市场部设计组的{owner}。
下面这条是"我（{owner}）发给别人"的钉钉消息。请提炼出我在其中做出的承诺、答应的事、安排的动作，供我自己回顾，防止遗忘。

只输出一个 JSON 对象，不要 markdown 代码块，不要任何解释文字。字段如下：
{
  "who": "我承诺/通知的对象（对方姓名或群名，保持原样）",
  "intent": "我这条消息的目的（一句话，20字以内）",
  "task": "我答应要做/跟进的事（一句话，30字以内；纯通知无需我跟进时填空字符串）",
  "priority": "high | medium | low",
  "due": "我承诺的时间节点（能推断才填；推断不出填空字符串）",
  "category": "承诺交付 | 会议安排 | 进度同步 | 需求确认 | 信息通知 | 闲聊",
  "actionItems": ["我后续要执行的具体动作，每条15字以内，最多4条"],
  "sentiment": "neutral | urgent | friendly"
}

判断规则：
- 我说"我来做/明天给你/下午发你/收到我来跟进"这类，属于我的承诺，task 与 actionItems 必须填
- priority=high：我承诺了硬性截止、影响他人的交付
- 纯知会、转发、闲聊，task 填空字符串，actionItems 填 []
- 中文消息用中文输出`;

function buildUserPrompt(msg, cfg) {
  const content = (msg.content || '').slice(0, cfg.summarizer.maxInputChars);
  const when = msg.create_time || (msg.event_time ? new Date(msg.event_time).toLocaleString('zh-CN') : '未知');
  const where =
    msg.kind === 'out'
      ? `我发给${msg.conversation_name || msg.conversationName || '对方'}的消息`
      : msg.kind === 'at'
        ? `群聊「${msg.conversation_name || msg.conversationName || '未知群'}」中 @我`
        : `与我的私聊`;

  return `请分析这条钉钉消息：

发送人：${msg.sender || '未知'}
场景：${where}
时间：${when}
内容：
"""
${content}
"""`;
}

function normalize(parsed, msg) {
  const p = parsed || {};
  const pickPriority = (v) => {
    const s = String(v || '').toLowerCase();
    if (s.includes('high') || s.includes('高') || s.includes('urgent') || s.includes('紧急')) return 'high';
    if (s.includes('low') || s.includes('低')) return 'low';
    return 'medium';
  };

  let actions = [];
  if (Array.isArray(p.actionItems)) actions = p.actionItems;
  else if (Array.isArray(p.action_items)) actions = p.action_items;
  else if (typeof p.actionItems === 'string' && p.actionItems.trim()) actions = [p.actionItems];
  actions = actions.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 4);

  const who = String(p.who || msg.sender || '').trim() || msg.sender || '未知';
  const intent = String(p.intent || p.what || '').trim().slice(0, 80);
  const task = String(p.task || '').trim().slice(0, 120);
  const due = String(p.due || p.deadline || '').trim().slice(0, 40);
  // brief：一段连贯的话，供前端卡片整段展示，避免"一段一句"的零散感
  const briefParts = [];
  if (who && who !== '未知') briefParts.push(who);
  if (intent) briefParts.push(intent);
  else if (task) briefParts.push(task);
  let brief = briefParts.join('：');
  if (task && task !== intent) brief += `，需${task}`;
  if (due) brief += `，截止${due}`;

  return {
    who,
    intent,
    task,
    priority: pickPriority(p.priority),
    due,
    category: String(p.category || '信息通知').trim().slice(0, 20),
    actionItems: actions,
    sentiment: String(p.sentiment || 'neutral').trim().slice(0, 20),
    brief: String(p.brief || '').trim().slice(0, 160) || brief.slice(0, 160) || task || intent || '',
  };
}

/**
 * 总结一条消息。返回 { ok, data, model, channel } 或 { ok:false, error, errorType }
 * AI 全部不可用时，自动降级到规则引擎（零成本、离线可用）
 */
export async function summarize(msg) {
  const cfg = loadConfig();
  if (!cfg.summarizer.enabled) {
    return { ok: false, error: 'summarizer disabled', skipped: true };
  }

  // 闲聊 / 无实质内容（哈哈哈、表情、链接、短应答）：不总结、不进看板、不进日报
  if (isTrivialMessage(msg.content)) {
    return { ok: false, error: 'trivial:闲聊无实质内容', skipped: true };
  }

  const owner = String(cfg.ui?.ownerName || '我').trim() || '我';
  const baseSystem = (msg.kind === 'out' ? OUT_SYSTEM_PROMPT : SYSTEM_PROMPT).replaceAll('{owner}', owner);
  const system = baseSystem + (cfg.summarizer.promptExtra ? `\n\n额外要求：${cfg.summarizer.promptExtra}` : '');

  const r = await chat({
    system,
    user: buildUserPrompt(msg, cfg),
    temperature: cfg.summarizer.temperature,
    maxTokens: cfg.summarizer.maxTokens,
  });

  if (!r.ok) {
    // AI 全挂 → 用规则引擎兜底，保证卡片仍然有内容
    if (cfg.summarizer.ruleFallback !== false) {
      const data = analyzeByRules(msg);
      return {
        ok: true,
        data,
        model: 'rules:本地规则',
        channel: 'rules',
        degraded: true,
        aiError: r.error,
        tried: r.tried,
      };
    }
    return { ok: false, error: r.error, errorType: r.errorType, tried: r.tried };
  }

  const parsed = parseJsonLoose(r.content);
  if (!parsed) {
    // 模型输出解析失败，同样降级
    if (cfg.summarizer.ruleFallback !== false) {
      return {
        ok: true,
        data: analyzeByRules(msg),
        model: 'rules:本地规则',
        channel: 'rules',
        degraded: true,
        aiError: `模型返回无法解析: ${r.content.slice(0, 100)}`,
      };
    }
    return {
      ok: false,
      error: `模型返回无法解析为 JSON: ${r.content.slice(0, 160)}`,
      errorType: 'parse',
    };
  }

  return { ok: true, data: normalize(parsed, msg), model: r.model, channel: r.channel };
}

export { normalize };
