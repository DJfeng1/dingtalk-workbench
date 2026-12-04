/**
 * 规则引擎：不依赖任何 AI 的兜底分析
 * 当所有 AI 通道都不可用时，用关键词规则提取任务
 * 优点：零成本、零延迟、离线可用、隐私安全
 * 缺点：不够智能，只能识别常见模式
 */

/** 优先级关键词 */
const HIGH_PATTERNS = [
  /紧急/, /急/, /尽快/, /马上/, /立刻/, /立即/, /今天.*(必须|一定|要)/,
  /催/, /截止/, /ddl/i, /asap/i, /urgent/i, /马上要/, /来不及/,
  /老板|领导|总.*要|经理.*要/, /客户.*(投诉|催|要)/,
];

const MEDIUM_PATTERNS = [
  /麻烦/, /帮忙/, /请/, /需要/, /能不能/, /可以.*吗/, /安排/, /对接/,
  /确认/, /回复/, /看下/, /看一/, /跟进/, /准备/, /整理/, /发我/,
  /什么时候/, /进度/, /完成/,
  // 集合/出发类属于需要行动的通知
  /出发/, /集合/, /到.*来/, /碰头/, /过去/, /过来/,
  // 交付类
  /拍/, /剪/, /做/, /改/, /调/, /换/, /加上/, /去掉/, /补/,
];

/** 截止时间模式 */
const DUE_PATTERNS = [
  { re: /(今天|今日)\s*(\d{1,2})[:：](\d{2})?/, fmt: (m) => `今天 ${m[2]}:${m[3] || '00'}` },
  { re: /(明天|明日)\s*(\d{1,2})[:：](\d{2})?/, fmt: (m) => `明天 ${m[2]}:${m[3] || '00'}` },
  { re: /(后天)\s*(\d{1,2})[:：](\d{2})?/, fmt: (m) => `后天 ${m[2]}:${m[3] || '00'}` },
  { re: /(今天|今日)/, fmt: () => '今天' },
  { re: /(明天|明日)/, fmt: () => '明天' },
  { re: /(后天)/, fmt: () => '后天' },
  { re: /(本周|这周)/, fmt: () => '本周' },
  { re: /(下周)/, fmt: () => '下周' },
  { re: /(\d{1,2})月(\d{1,2})[日号]/, fmt: (m) => `${m[1]}月${m[2]}日` },
  { re: /(\d{1,2})[:：](\d{2})/, fmt: (m) => `${m[1]}:${m[2]}` },
  { re: /(\d{1,2})[点时]半?/, fmt: (m) => `${m[1]}点` },
];

/** 分类关键词 */
const CATEGORY_RULES = [
  { cat: '进度催办', res: [/催/, /进度/, /什么时候/, /还要多久/, /好了吗/, /完成了吗/] },
  { cat: '会议安排', res: [/开会/, /会议/, /几点.*(到|来|出发)/, /集合/, /碰头/, /讨论/] },
  { cat: '素材交付', res: [/视频/, /图片/, /设计/, /海报/, /素材/, /剪辑/, /拍摄/, /彩盒/, /包装/] },
  { cat: '审批确认', res: [/审批/, /签/, /同意/, /批准/, /确认一下/, /审核/] },
  { cat: '需求对接', res: [/需求/, /对接/, /客户/, /方案/, /改一下/, /调整/, /要做/] },
  { cat: '问题反馈', res: [/问题/, /bug/i, /报错/, /不对/, /错误/, /异常/, /打不开/] },
];

/**
 * 纯媒体占位（清洗后的 [图片] / [视频 ×2] / [文件] 等）。
 *
 * 语义：对方只发了一张图/一个文件，没说要我做什么。
 * 这类消息不该生成任务卡，也不该进日报——否则看板会被「[图片]」刷屏。
 * 但如果带了文字（「[图片] 这个字体对吗」），就仍按正常消息分析。
 */
const PURE_MEDIA = /^\s*\[(图片|语音|视频|文件|表情|位置|名片)(\s*×\d+)?\]\s*$/;

/** 去掉媒体占位后的剩余文字（用于判断"纯媒体"还是"图+要求"） */
export function textWithoutMedia(content) {
  return String(content || '')
    .replace(/\[(图片|语音|视频|文件|表情|位置|名片)(\s*×\d+)?\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 无意义消息（不需要任务） */
const NOISE_PATTERNS = [
  /^[好的嗯哦啊哈嘻嘿呀呢吧嘛]+$/,
  /^(收到|ok|OK|好|好的|行|可以|没问题|谢谢|感谢|辛苦了|多谢|赞|厉害|不错)[。！!~～]*$/,
  /^(在吗|在么|在不在)[？?]*$/,
];

/**
 * 纯吐槽 / 情绪表达 / 闲聊评论：不该进看板、不该进日报。
 * 这些不是「要我做一件事」，只是随口评论或发牢骚。
 * 注意：要在有明确任务动词时让位——「这也太丑了，麻烦改一下」仍应算工作。
 */
const VENT_PATTERNS = [
  /哈{2,}|呵{2,}|嘿嘿|嘻嘻/,
  /无语|服了|醉了|绝了|离谱|搞笑|好笑|笑死|牛啊|牛逼|厉害啊/,
  /吐了|哭了|累了|困了|饿死了|麻了|裂开|崩溃|emo/i,
  /气死|烦死|受不了|要命|遭罪|头疼|麻烦死了/,
  /随便|无所谓|都行|看情况|再说吧|算了|懒得|不太想/,
  /^(没必要|不必了|不用了|不需要了)[。！!~～]*$/,
  // 单字评价（允许「太丑了吧」「好难看啊」这类语气尾巴）
  /^(太|好|真|挺|蛮|有点|非常|特别)?(丑|难看|好看|漂亮|土|low|差|烂|贵|便宜|慢|快)(了|啦|吧|啊|呀|哦|的)*$/i,
  /土土的|比较土|好土|有点土|太土/,
  /就这样|就这样吧|差不多了吧|凑合|还行吧|勉强/,
  /跟想象.*不一样|和想象.*不一样|不是我想|和预期/,
  // 陈述句：只是在说「这是我做的 / 就这样」这类事实，不是要我做事
  /^(这个|那个|这|那)?(视频|图|片子|素材|文案|东西)?(就|是|是我|是我这边)我?(做|拍|剪|弄|写|画|改)的/,
];

const VENT_CATEGORY_HINT = /闲聊|信息通知|问题反馈/;
/** 判断一条消息是否只是吐槽/闲聊评论（无实际请求） */
function isVentMessage(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  // 有明确请求/交付语义时，不算纯吐槽（注意不能用裸「做/改」判断，
  // 否则「这个视频就我做的」这种自述也会被当成任务）
  const hasAction =
    /请|麻烦|帮我|帮忙|需要你|要你|能不能|可不可以|可以.*吗|发我|给我|发一下|看一下|改一下|做一下|弄一下|调整|补充|确认|回复|安排|交付|提交|截止|之前|ddl/i.test(t);
  if (hasAction) return false;
  return VENT_PATTERNS.some((re) => re.test(t));
}

/**
 * 闲聊 / 无实质内容消息识别。
 * 这类消息不该进看板、也不该进日报——否则「哈哈哈」「在路上」都变成任务。
 * 判定：剥掉 @、链接、媒体占位、纯表情后，剩下的有意义文字过短，或是一句纯应答，或纯吐槽。
 */
/** 把 dws 原始媒体占位 [图片消息](mediaId=…) 归一成 [图片]，便于后续判断 */
function normalizeMediaText(s) {
  return String(s || '')
    .replace(/注意[：:]\s*如需下载使用\s*dws\s+[\w\s-]*download[\w\s-]*命令下载[。.]?/gi, ' ')
    .replace(/fileId[：:]\s*[A-Za-z0-9+/=_-]{10,}/g, ' ')
    .replace(/\[(图片|视频|语音|音频|文件|表情|位置|名片)消息\]\(mediaId=[^)]*\)/gi, (_, k) => `[${k === '音频' ? '语音' : k}]`)
    .replace(/\[[^\]]{0,20}\]\(mediaId=[^)]*\)/gi, ' ')
    .replace(/mediaId=[^\s)\]]+/gi, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export function isTrivialMessage(content) {
  let text = normalizeMediaText(String(content || '')).replace(/@[^\s@]+\s*/g, '').trim();
  if (!text) return true;
  // 纯图片/文件消息：对方只发了素材、没说要我做什么 → 不生成任务、不进日报。
  // 带了文字的（[图片] 这个字体对吗）会走到下面按正常消息分析。
  if (PURE_MEDIA.test(text)) return true;
  // 「[文件] xxx.mp4」这类：媒体标签后面只剩文件名/大小，等同纯媒体，也不算任务
  if (/^\s*\[(图片|语音|视频|文件|表情|位置|名片)(\s*×\d+)?\]/.test(text)) {
    const rest = text.replace(/^\s*\[(图片|语音|视频|文件|表情|位置|名片)(\s*×\d+)?\]\s*/, '').trim();
    // 剩下的是文件名（带扩展名/大小）或什么都没有 → 纯媒体
    if (!rest) return true;
    if (/^[\w\s.\-_()（）+&·~～、]+$/.test(rest)) return true;
    if (/\.(mp4|mov|avi|mkv|wmv|flv|mp3|wav|m4a|png|jpe?g|gif|webp|bmp|pdf|docx?|xlsx?|pptx?|zip|rar|7z)$/i.test(rest)) return true;
    if (/^[\w\s.\-_()（）+&·~～、]*\.(mp4|mov|avi|mkv|wmv|flv|mp3|wav|png|jpe?g|gif|pdf|docx?|xlsx?|pptx?|zip|rar|7z)\b/i.test(rest)) return true;
    // 只剩"文件/大小/时长"这类元信息描述
    if (/^[\d.]+\s*(KB|MB|GB|秒|分钟|个)$/i.test(rest)) return true;
  }
  if (NOISE_PATTERNS.some((re) => re.test(text))) return true;

  const stripped = text
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/mediaId=[^\s)\]]+/gi, '')
    .replace(/\[[^\]]{0,40}\]/g, '') // [图片] [衰] [投降][狗] 等表情/占位
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200d]/gu, '') // unicode emoji
    .replace(/[\s，,。！!？?~～.…、；;："'“”‘’()（）\[\]]/g, '')
    .trim();

  if (stripped.length < 4) return true;
  if (/^(哈|呵|嘻|嘿){2,}$/.test(stripped)) return true;
  if (/^(好的?|收到|嗯|哦|啊|行|可以|没问题|谢谢|感谢|辛苦了|多谢|在吗|在么|在不在|是的?|对|ok|yes|no)$/i.test(stripped)) return true;
  // 纯吐槽/情绪评论：不当任务
  if (isVentMessage(text)) return true;
  // 只有标点/问号（如「？？」）：无实质内容
  if (!/[a-zA-Z0-9\u4e00-\u9fff]/.test(stripped)) return true;
  return false;
}

/** 任务动词提取 */
const TASK_VERBS = [
  '准备', '安排', '确认', '回复', '跟进', '整理', '对接', '完成', '处理',
  '拍摄', '剪辑', '设计', '修改', '调整', '发送', '提交', '检查', '核对',
  '参加', '出发', '联系', '沟通', '报价', '寄', '送', '拿', '取',
];

/**
 * 用规则分析一条消息
 * @returns {{ who, intent, task, priority, due, category, actionItems, sentiment }}
 */
export function analyzeByRules(msg) {
  const content = String(msg.content || '').trim();
  const sender = String(msg.sender || '未知');

  // 清理 @ 标记；同时剥掉媒体占位符——否则「[图片]」里的"图片"二字
  // 会误命中「素材交付」分类，把纯知会消息兜底成任务卡
  const clean = content.replace(/@[^\s@]+\s*/g, '').trim();
  const text = (clean || content)
    .replace(/\[(图片|语音|视频|文件|表情|位置|名片)(\s*×\d+)?\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // ---- 噪声判断：闲聊 / 无实质内容，直接不生成任务 ----
  if (isTrivialMessage(content)) {
    return {
      who: sender,
      intent: '无实质内容',
      task: '',
      priority: 'low',
      due: '',
      category: '闲聊',
      actionItems: [],
      sentiment: 'neutral',
      brief: '',
    };
  }

  // ---- 优先级 ----
  let priority = 'low';
  if (HIGH_PATTERNS.some((re) => re.test(text))) priority = 'high';
  else if (MEDIUM_PATTERNS.some((re) => re.test(text))) priority = 'medium';

  // ---- 截止时间 ----
  let due = '';
  for (const { re, fmt } of DUE_PATTERNS) {
    const m = text.match(re);
    if (m) {
      due = fmt(m);
      break;
    }
  }

  // ---- 分类 ----
  let category = '信息通知';
  for (const { cat, res } of CATEGORY_RULES) {
    if (res.some((re) => re.test(text))) {
      category = cat;
      break;
    }
  }

  // ---- 意图：取首句，压缩长度 ----
  const firstSentence = text.split(/[。！？!?\n]/)[0].trim();
  let intent = firstSentence.length > 22 ? firstSentence.slice(0, 22) + '…' : firstSentence;
  if (!intent) intent = text.slice(0, 22);

  // ---- 任务：找含动词的短语 ----
  let task = '';
  // 去掉纯感叹词开头的碎片
  const clauses = text
    .split(/[，,。；;！!？?\n]/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4 && s.length <= 40 && !/^[紧急！!啊哦嗯哎喂]+$/.test(s));

  // 优先找"时间 + 动作"或含明确动词的子句
  for (const c of clauses) {
    if (TASK_VERBS.some((v) => c.includes(v))) {
      task = c;
      break;
    }
  }

  // 没找到动作动词时，只有明确的「任务类」分类才用最长子句兜底；
  // 普通「信息通知」一律不生成任务，避免播报/闲聊混进看板。
  if (!task && clauses.length) {
    const actionable = ['素材交付', '需求对接', '进度催办', '会议安排', '审批确认', '问题反馈'];
    if (actionable.includes(category)) {
      const longest = clauses.reduce((a, b) => (b.length > a.length ? b : a), '');
      task = longest.length > 30 ? longest.slice(0, 30) : longest;
    }
  }

  // 不再用「medium/high + 首句」硬凑任务——那会把大量普通消息变成看板卡片。

  // ---- 动作项 ----
  const actionItems = [];
  if (task) {
    actionItems.push(task.length > 16 ? task.slice(0, 16) : task);
  }
  if (due && !task.includes(due)) {
    actionItems.push(`${due}前完成`);
  }

  // ---- 情绪 ----
  let sentiment = 'neutral';
  if (priority === 'high') sentiment = 'urgent';
  else if (/谢谢|感谢|辛苦|麻烦/i.test(text)) sentiment = 'friendly';

  // ---- 信息通知类且无明确动作：不进看板 ----
  if (!task && (category === '信息通知')) {
    actionItems.length = 0;
  }

  // brief：把意图/任务/对接人/截止连成一句完整的话，供前端卡片整段展示
  const briefParts = [];
  if (sender && sender !== '未知') briefParts.push(sender);
  if (intent && intent !== '无实质内容') briefParts.push(intent);
  else if (task) briefParts.push(task);
  let brief = briefParts.join('：');
  if (task && task !== intent) brief += `，需${task}`;
  if (due) brief += `，截止${due}`;

  return {
    who: sender,
    intent,
    task: task.slice(0, 120),
    priority,
    due: due.slice(0, 40),
    category,
    actionItems: actionItems.slice(0, 4),
    sentiment,
    brief: brief.slice(0, 160) || task || intent || '',
  };
}

/**
 * 生成规则版日报（不依赖 AI）
 */
export function buildRuleReport(digest) {
  const sec = (title, arr) =>
    `${title}\n` + (arr.length ? arr.map((x, i) => `${i + 1}. ${x}`).join('\n') : '无');

  const done = [
    ...digest.doneMsg.map((x) => x.task),
    ...digest.doneManual.map((x) => x.title),
  ].filter(Boolean);

  const doing = [
    ...digest.openMsg.filter((x) => x.board_status === 'doing').map((x) => x.task),
    ...digest.openManual.filter((x) => x.status === 'doing').map((x) => x.title),
  ].filter(Boolean);

  const todo = [
    ...digest.openMsg.filter((x) => x.board_status === 'todo').map((x) => x.task),
    ...digest.openManual.filter((x) => x.status === 'todo').map((x) => x.title),
  ].filter(Boolean);

  return [
    sec('【今日完成】', done),
    '',
    sec('【进行中】', doing),
    '',
    sec('【明日计划】', todo.slice(0, 3)),
  ].join('\n');
}

export { NOISE_PATTERNS, CATEGORY_RULES };
