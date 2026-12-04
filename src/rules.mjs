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

/** 无意义消息（不需要任务） */
const NOISE_PATTERNS = [
  /^[好的嗯哦啊哈嘻嘿呀呢吧嘛]+$/,
  /^(收到|ok|OK|好|好的|行|可以|没问题|谢谢|感谢|辛苦了|多谢|赞|厉害|不错)[。！!~～]*$/,
  /^\[?(图片|语音|视频|文件|表情)/,
  /^(在吗|在么|在不在)[？?]*$/,
];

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

  // 清理 @ 标记
  const clean = content.replace(/@[^\s@]+\s*/g, '').trim();
  const text = clean || content;

  // ---- 噪声判断 ----
  const isNoise = NOISE_PATTERNS.some((re) => re.test(text));
  if (isNoise || text.length < 3) {
    return {
      who: sender,
      intent: '无实质内容',
      task: '',
      priority: 'low',
      due: '',
      category: '闲聊',
      actionItems: [],
      sentiment: 'neutral',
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

  // 没找到动词，用最长的子句（信息量最大）
  if (!task && clauses.length) {
    if (category === '信息通知' || category === '闲聊') {
      task = '';
    } else {
      const longest = clauses.reduce((a, b) => (b.length > a.length ? b : a), '');
      task = longest.length > 30 ? longest.slice(0, 30) : longest;
    }
  }

  // 兜底：medium/high 但没有任务时，用首句
  if (!task && (priority === 'high' || priority === 'medium')) {
    task = firstSentence.length > 30 ? firstSentence.slice(0, 30) : firstSentence;
  }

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

  // ---- 兜底：medium/high 但没提取到任务时，用意图填充 ----
  if (!task && (priority === 'high' || priority === 'medium') && intent && intent !== '无实质内容') {
    task = intent.length > 30 ? intent.slice(0, 30) : intent;
    if (!actionItems.length) actionItems.push(task);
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
