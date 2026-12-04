/**
 * 事项归并：把「聊同一件事的多条消息」聚成一个事项。
 *
 * 为什么需要：
 *  一条任务卡 = 一条钉钉消息，导致同一件事（比如墨盒视频）被拆成
 *  六七张卡片散在看板上，看着零碎、也没法一眼看清"这件事到哪一步了"。
 *
 * 归并策略（保守优先，宁可少并也不乱并）：
 *  1) 事项词典命中 —— 明确的业务主题（墨盒视频、印彩呈底色、字幕调整…）
 *  2) 同一对接人 + 显著共同词 —— 没进词典但明显在聊同一件事
 *  3) 其余保持独立 —— 保持单条，不会被强行塞进别的事项
 */

/** 事项主题词典：命中任意 regex 即归入该事项。可按业务增补。 */
export const ITEM_TOPICS = [
  // 注意顺序：越具体的越靠前，避免被泛词抢走
  { name: 'AI 视频方案与培训', res: [/AI\s*视频/i, /AI\s*方案/i, /AI\s*咋弄/i, /培训视频/, /入职培训/, /AI\s*培训/] },
  { name: '墨盒品牌视频拍摄与剪辑', res: [/墨盒/, /162A/i, /INK4U/i, /产品展示/, /拍摄要求/, /拍摄过/, /素材画面/, /现有素材/, /哪个型号/, /素材也/, /剪辑就差不多/, /视频就我做的/] },
  { name: '印彩呈视频底色处理', res: [/印彩呈/, /底色/, /白底/, /主图背景/] },
  { name: '视频字幕与细节调整', res: [/字幕/, /文字大小/, /间距/, /细节.*调整/, /细节调整/, /细节.*改/] },
  { name: '素材查找与网盘整理', res: [/素材网/, /素材都/, /共享盘/, /电商设计文件/, /\\\\192\.168/, /文件夹/] },
  { name: 'TB 需求撰写', res: [/TB/i, /写需求/, /写个需求/] },
  { name: '会员开通与账号问题', res: [/会员/, /开会员/, /账号/] },
  { name: '需求确认与排期', res: [/新需求/, /先不改/, /奇怪的需求/, /设计需求/, /需求吗/] },
  { name: '彩盒包装视频拍摄', res: [/彩盒/, /包装/, /彩盒特写/] },
  { name: '机器借用与归还', res: [/925/, /借/, /归还/] },
  { name: '多语种翻译调整', res: [/翻译/, /语种/, /德法意西/] },
  { name: '进度催办与回复', res: [/催/, /尽量早/, /什么时候/, /进度/, /好了吗/, /是否可以了/] },
];

/** 停用词：不参与相似度判断 */
const STOP = new Set([
  '这个', '那个', '这些', '那些', '一个', '一下', '可以', '需要', '就是', '还是',
  '什么', '怎么', '我们', '你们', '他们', '自己', '现在', '之前', '然后', '但是',
  '因为', '所以', '如果', '已经', '还有', '没有', '不是', '这样', '那样', '看看',
  '回复', '确认', '查看', '处理', '事项', '内容', '对方', '情况', '及时',
]);

/** 提取用于相似度比较的显著词（2 字以上中文词 + 英文/型号 + 数字型号） */
function keyTerms(text) {
  const s = String(text || '');
  const terms = new Set();

  // 型号/编号：162A、INK4U、925XL、954354 这类
  for (const m of s.matchAll(/[A-Za-z]{2,}[-\d]*\d+[A-Za-z]*|\d{2,}[A-Za-z]{1,3}/g)) {
    terms.add(m[0].toLowerCase());
  }
  // 中文二元词（粗略切分，够用）
  const cn = s.replace(/[^\u4e00-\u9fff]/g, ' ');
  for (const seg of cn.split(/\s+/)) {
    for (let i = 0; i + 2 <= seg.length; i++) {
      const w = seg.slice(i, i + 2);
      if (!STOP.has(w)) terms.add(w);
    }
  }
  return terms;
}

/** 两段文本的显著词重合度（0~1），用较小集合为分母 */
function overlap(a, b) {
  const A = keyTerms(a);
  const B = keyTerms(b);
  if (A.size < 2 || B.size < 2) return 0;
  let hit = 0;
  for (const t of A) if (B.has(t)) hit++;
  return hit / Math.min(A.size, B.size);
}

/** 词典命中的事项名；未命中返回 '' */
export function topicByName(text) {
  for (const tp of ITEM_TOPICS) {
    if (tp.res.some((re) => re.test(String(text || '')))) return tp.name;
  }
  return '';
}

/**
 * 把任务列表归并成事项组。
 *
 * @param {Array} tasks 每条含 { id, title, sender, category, eventTime, boardStatus, ... }
 * @param {Object} opts
 *   - minOverlap: 同人相似度阈值（默认 0.34）
 *   - useDict: 是否启用事项词典（默认 true）
 * @returns {Array} 事项组：
 *   { key, title, members, count, status, senders, category, priority, latestTime, due, fromDict }
 */
export function groupByTopic(tasks, { minOverlap = 0.34, useDict = true } = {}) {
  const list = (tasks || []).filter(Boolean);
  const groups = [];
  const keyOf = new Map(); // 事项名 → 分组

  // ---- 第一轮：词典命中 ----
  const rest = [];
  for (const t of list) {
    const name = useDict ? topicByName(`${t.title || ''} ${t.content || ''} ${t.category || ''}`) : '';
    if (!name) {
      rest.push(t);
      continue;
    }
    let g = keyOf.get(name);
    if (!g) {
      g = { key: `topic:${name}`, title: name, members: [], fromDict: true };
      keyOf.set(name, g);
      groups.push(g);
    }
    g.members.push(t);
  }

  // ---- 第二轮：同人 + 显著共同词 ----
  const loose = [];
  for (const t of rest) {
    const who = String(t.sender || '').trim();
    let merged = false;
    for (const g of groups) {
      const anchor = g.members[0];
      // 只和同一对接人的事项合并（跨人不乱并）
      if (who && anchor.sender && who !== String(anchor.sender)) continue;
      if (!who && anchor.sender) continue;
      const sim = Math.max(...g.members.map((m) => overlap(t.title, m.title)));
      if (sim >= minOverlap) {
        g.members.push(t);
        merged = true;
        break;
      }
    }
    if (!merged) loose.push(t);
  }

  // ---- 第三轮：剩余的按「同人 + 同类别」轻聚合（只并 2 条以上且有共同词的） ----
  const byWhoCat = new Map();
  for (const t of loose) {
    const k = `${String(t.sender || '')}|${String(t.category || '')}`;
    if (!byWhoCat.has(k)) byWhoCat.set(k, []);
    byWhoCat.get(k).push(t);
  }
  for (const arr of byWhoCat.values()) {
    if (arr.length < 2) {
      for (const t of arr) groups.push({ key: `one:${t.id}`, title: t.title, members: [t], fromDict: false });
      continue;
    }
    // 贪心聚类：和组内任一成员词重合达阈值就并入
    const clusters = [];
    for (const t of arr) {
      let put = false;
      for (const c of clusters) {
        if (c.some((m) => overlap(t.title, m.title) >= minOverlap)) {
          c.push(t);
          put = true;
          break;
        }
      }
      if (!put) clusters.push([t]);
    }
    for (const c of clusters) {
      if (c.length === 1) {
        groups.push({ key: `one:${c[0].id}`, title: c[0].title, members: [c[0]], fromDict: false });
        continue;
      }
      // 用最长的一条作为事项标题（信息最全）
      const best = c.slice().sort((a, b) => String(b.title || '').length - String(a.title || '').length)[0];
      groups.push({ key: `sim:${best.id}`, title: best.title, members: c, fromDict: false });
    }
  }

  // ---- 汇总每组的派生字段 ----
  const STATUS_RANK = { doing: 0, todo: 1, done: 2 };
  return groups.map((g) => {
    const senders = [...new Set(g.members.map((m) => m.sender).filter(Boolean))];
    // 组状态：有在做 → 处理中；否则全完成 → 已完成；其余 → 待完成
    const statuses = g.members.map((m) => m.boardStatus || 'todo');
    let status = 'todo';
    if (statuses.includes('doing')) status = 'doing';
    else if (statuses.length && statuses.every((s) => s === 'done')) status = 'done';

    const prioRank = { high: 0, medium: 1, low: 2 };
    const priority = g.members.map((m) => m.summary?.priority || 'medium')
      .sort((a, b) => (prioRank[a] ?? 1) - (prioRank[b] ?? 1))[0] || 'medium';

    const times = g.members.map((m) => Number(m.eventTime) || 0).filter(Boolean);
    const due = g.members.map((m) => m.summary?.due).filter(Boolean)[0] || '';
    // 类别取组内最多的那个
    const catCount = {};
    for (const m of g.members) {
      const c = m.summary?.category;
      if (c) catCount[c] = (catCount[c] || 0) + 1;
    }
    const category = Object.entries(catCount).sort((a, b) => b[1] - a[1])[0]?.[0] || '';

    return {
      ...g,
      count: g.members.length,
      status,
      senders,
      category,
      priority,
      due,
      latestTime: times.length ? Math.max(...times) : 0,
      // 供前端展示的稳定 key（保证拖拽/移动时能定位整组）
      memberIds: g.members.map((m) => m.id),
    };
  }).sort((a, b) => (STATUS_RANK[a.status] ?? 1) - (STATUS_RANK[b.status] ?? 1) || b.latestTime - a.latestTime);
}
