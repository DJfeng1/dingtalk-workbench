/* ===================== 钉钉智能工作台 · 前端 ===================== */

const API = '';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const state = {
  view: 'inbox',
  kind: '',
  search: '',
  sort: 'time',
  limit: 40,
  offset: 0,
  items: [],
  total: 0,
  stats: null,
  config: null,
  health: null,
  collectorPaused: false,
  loading: false,
  newIds: new Set(),
  es: null,
  sseOk: false,
  tasks: [],
};

let reqSeq = 0;
let sseTimer = null;

/* ---------------- 工具 ---------------- */
const AVATAR_COLORS = [
  '#1677ff', '#722ed1', '#eb2f96', '#fa541c', '#13c2c2',
  '#52c41a', '#faad14', '#2f54eb', '#a0d911', '#f5222d',
];

function hashStr(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

function avatarColor(name) {
  return AVATAR_COLORS[hashStr(String(name || '?')) % AVATAR_COLORS.length];
}

function initials(name) {
  const n = String(name || '?').trim();
  if (!n) return '?';
  // 中文取最后两字，英文取首字母
  if (/[\u4e00-\u9fa5]/.test(n)) return n.slice(-2);
  const parts = n.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return n.slice(0, 2).toUpperCase();
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 白名单：优先级只允许这三个值，防止属性位注入 */
const PRIO_SET = new Set(['high', 'medium', 'low']);
function safePrio(v) {
  return PRIO_SET.has(v) ? v : '';
}

/** 白名单：消息来源只有 at / dm */
function safeKind(v) {
  return v === 'at' ? 'at' : 'dm';
}

function timeAgo(ts) {
  if (!ts) return '';
  const d = Date.now() - ts;
  const m = Math.floor(d / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  const day = Math.floor(h / 24);
  if (day === 1) return '昨天';
  if (day < 7) return `${day} 天前`;
  const dt = new Date(ts);
  return `${dt.getMonth() + 1}/${dt.getDate()}`;
}

function fmtFull(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  $('#toastWrap').appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .3s, transform .3s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(8px)';
    setTimeout(() => el.remove(), 320);
  }, 2600);
}

// ---------- 在线升级 ----------
let updateProgressEl = null;
let updateProgressToast = null;

function showUpdateToast(info) {
  // 顶部轻提示：发现新版本，点击升级
  const wrap = $('#toastWrap');
  if (!wrap) return;
  const el = document.createElement('div');
  el.className = 'toast update-toast';
  el.style.cssText = 'max-width:420px;padding:14px 16px;cursor:pointer';
  el.innerHTML = `<div style="font-weight:650;margin-bottom:6px">🆕 发现新版本 v${esc(info.version || '?')}</div>
    <div style="font-size:12.5px;color:var(--text-2);line-height:1.55;white-space:pre-wrap;max-height:120px;overflow:auto">${esc((info.notes || '').slice(0, 240) || '修复了一些问题，体验更流畅。')}</div>
    <div style="font-size:12px;color:var(--brand);margin-top:8px" id="upgProgressText">点击此处立即升级 →</div>`;
  el.onclick = async () => {
    if (el.dataset.started) return;
    el.dataset.started = '1';
    updateProgressEl = el.querySelector('#upgProgressText');
    updateProgressEl.textContent = '正在准备下载…';
    try {
      const r = await api('/api/update/install', { method: 'POST', body: JSON.stringify({ info }) });
      updateProgressEl.textContent = r.ok ? '正在安装，稍后自动重启…' : '升级失败';
      toast('升级包已下载，正在静默安装并重启…', 'ok');
    } catch (e) {
      updateProgressEl.textContent = '下载失败：' + e.message.slice(0, 60);
      toast('升级失败: ' + e.message, 'err');
    }
  };
  wrap.appendChild(el);
  setTimeout(() => {
    if (!el.dataset.started) {
      el.style.transition = 'opacity .3s, transform .3s';
      el.style.opacity = '0';
      setTimeout(() => el.remove(), 320);
    }
  }, 12000);
}

function updateDownloadToast(percent) {
  if (updateProgressEl) updateProgressEl.textContent = `下载中 ${percent}%…`;
}

async function api(path, opts = {}) {
  const res = await fetch(API + path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`${res.status} ${t.slice(0, 120)}`);
  }
  return res.json();
}

/* ---------------- 数据加载 ---------------- */
async function loadMessages({ append = false } = {}) {
  const seq = ++reqSeq;

  const params = new URLSearchParams();
  if (state.kind) params.set('kind', state.kind);
  if (state.search) params.set('search', state.search);
  params.set('limit', state.limit);
  params.set('offset', append ? state.offset : 0);

  if (state.view === 'starred') params.set('starred', '1');
  if (state.view === 'high') params.set('priority', 'high');
  if (state.view === 'out') params.set('kind', 'out');

  try {
    const r = await api(`/api/messages?${params}`);
    // 只采纳最新一次请求的结果，避免旧响应覆盖新查询
    if (seq !== reqSeq) return;

    if (append) {
      // 按 id 去重，防止 offset 漂移导致重复卡片
      const merged = new Map(state.items.map((x) => [x.id, x]));
      for (const it of r.items) merged.set(it.id, it);
      state.items = [...merged.values()];
    } else {
      state.items = r.items;
    }
    state.total = r.total;
    state.offset = append ? state.offset + r.items.length : r.items.length;
    render();
  } catch (e) {
    if (seq === reqSeq) toast(`加载失败: ${e.message}`, 'err');
  }
}

async function loadStats() {
  try {
    state.stats = await api('/api/stats');
    renderStats();
  } catch (e) {
    const dot = $('#statusDot');
    if (dot) dot.className = 'dot err';
  }
}

async function loadHealth() {
  try {
    state.health = await api('/api/health');
    const cv = $('#cVersion');
    if (cv && state.health.version) cv.textContent = 'v' + state.health.version;
    renderHealth();
  } catch {
    const dot = $('#statusDot');
    const txt = $('#statusText');
    if (dot) dot.className = 'dot err';
    if (txt) txt.textContent = '服务未响应';
  }
}

/* ---------------- 渲染 ---------------- */
function render() {
  const list = $('#list');
  const empty = $('#empty');
  const more = $('#loadMoreWrap');

  // 任务看板视图单独处理
  if (state.view === 'tasks') {
    renderTasks();
    return;
  }

  if (!state.items.length) {
    list.innerHTML = '';
    list.hidden = true;
    empty.hidden = false;
    more.hidden = true;
    updateViewHead();
    return;
  }

  list.hidden = false;
  empty.hidden = true;

  // 按优先级排序时只排一次，避免二次 map
  let items = state.items;
  if (state.sort === 'priority') {
    const rank = { high: 0, medium: 1, low: 2 };
    items = [...state.items].sort((a, b) => {
      const ra = rank[a.summary?.priority] ?? 3;
      const rb = rank[b.summary?.priority] ?? 3;
      if (ra !== rb) return ra - rb;
      return b.eventTime - a.eventTime;
    });
  }

  list.innerHTML = items.map((m) => cardHtml(m)).join('');
  more.hidden = state.items.length >= state.total;
  updateViewHead();
  bindCards();
}

function cardHtml(m) {
  const s = m.summary || {};
  const status = s.status || 'pending';
  const prio = s.priority || '';
  const isNew = state.newIds.has(m.id);

  const tags = [];
  if (s.priority) {
    const p = safePrio(s.priority);
    const lbl = { high: '🔥 高优先级', medium: '● 中', low: '○ 低' }[p] || p;
    if (p) tags.push(`<span class="tag priority-${p}">${esc(lbl)}</span>`);
  }
  if (s.category) tags.push(`<span class="tag cat">${esc(s.category)}</span>`);
  if (s.due) tags.push(`<span class="tag due">⏰ ${esc(s.due)}</span>`);
  if (s.sentiment === 'urgent') tags.push(`<span class="tag urgent">紧急</span>`);

  let summaryHtml = '';
  if (status === 'pending') {
    summaryHtml = `<div class="sum-status"><span class="spinner"></span> AI 正在分析…</div>`;
  } else if (status === 'skipped') {
    summaryHtml = `<div class="sum-status">已按规则跳过（${esc(s.error || '过滤')}）</div>`;
  } else if (status === 'failed') {
    summaryHtml = `<div class="sum-status error">⚠ AI 总结失败：${esc((s.error || '').slice(0, 100))}</div>`;
  } else if (status === 'done') {
    const parts = [];
    // 整段摘要：把 AI 提炼的意图/任务/对接人/截止连成一句话，避免"一段一句"的零散感
    const brief = (s.brief || '').trim();
    if (brief) {
      parts.push(`<div class="sum-brief"><span class="spark">✦</span><span>${esc(brief)}</span></div>`);
    } else {
      // 老数据没 brief 字段时，用现有字段拼一句兜底
      const fallback = [s.who && s.who !== '未知' ? s.who : '', s.intent || s.task || ''].filter(Boolean).join('：');
      if (fallback) parts.push(`<div class="sum-brief"><span class="spark">✦</span><span>${esc(fallback)}</span></div>`);
    }
    if (tags.length) parts.push(`<div class="sum-tags">${tags.join('')}</div>`);
    summaryHtml = parts.join('');
  }

  const rawText = String(m.content || '');
  // 先整体转义，再高亮 @（转义后不含 < >，替换安全）
  const highlightAt = esc(rawText).replace(/@[^\s@]+/g, (x) => `<span class="at-me">${x}</span>`);
  const longRaw = rawText.length > 150;
  const kind = safeKind(m.kind);

  return `
  <article class="card ${prio ? 'p-' + prio : ''} ${isNew ? 'is-new' : ''}" data-id="${esc(m.id)}">
    <div class="card-top">
      <div class="avatar" style="background:${avatarColor(m.sender)}">${esc(initials(m.sender))}</div>
      <div class="card-meta">
        <div class="card-who">
          <span>${esc(m.sender || '未知')}</span>
          <span class="badge-kind ${kind}">${kind === 'at' ? '群@我' : '私聊'}</span>
        </div>
        <div class="card-where">
          ${kind === 'at' ? '📣 ' + esc(m.conversationName || '群聊') : '💬 私聊'}
        </div>
      </div>
      <div class="card-actions">
        <button class="icon-btn ${m.starred ? 'on' : ''}" data-act="star" title="标星">
          <svg viewBox="0 0 24 24"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" fill="${m.starred ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>
        </button>
        <button class="icon-btn" data-act="detail" title="详情">
          <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 8h.01M11 12h1v4h1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        </button>
        <button class="icon-btn" data-act="archive" title="归档">
          <svg viewBox="0 0 24 24"><path d="M3 8h18M5 8v11a1 1 0 001 1h12a1 1 0 001-1V8M9 12h6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        </button>
      </div>
      <div class="card-time" title="${fmtFull(m.eventTime)}">${timeAgo(m.eventTime)}</div>
    </div>

    <div class="card-raw ${longRaw ? '' : 'expanded'}" data-act="raw">${highlightAt}</div>

    <div class="card-summary">${summaryHtml}</div>
  </article>`;
}

function bindCards() {
  $$('.card').forEach((card) => {
    const id = card.dataset.id;
    // 先查消息列表，再回退任务列表（任务看板里的卡片不在 state.items 中）
    const msg = state.items.find((m) => m.id === id) || state.tasks.find((m) => m.id === id);

    card.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      const act = btn?.dataset.act;
      if (!act) return;

      if (act === 'raw') {
        btn.classList.toggle('expanded');
        return;
      }
      e.stopPropagation();
      if (act === 'star') return toggleStar(id, !msg?.starred);
      if (act === 'archive') return archiveMsg(id);
      if (act === 'detail') return showDetail(msg);
    });
  });
}

/* ---------------- 任务看板 ---------------- */
/* ==================== 任务看板（三列块状 + 拖拽） ==================== */

const BOARD_COLS = [
  { key: 'todo', label: '待完成', icon: '📋', color: 'var(--text-2)', hint: '还没开始' },
  { key: 'doing', label: '处理中', icon: '⚡', color: 'var(--medium)', hint: '正在做' },
  { key: 'done', label: '已完成', icon: '✅', color: 'var(--low)', hint: '已搞定' },
];

async function renderTasks() {
  const list = $('#list');
  const empty = $('#empty');
  $('#loadMoreWrap').hidden = true;

  try {
    const r = await api('/api/tasks?limit=500');
    state.tasks = r.items;
    state.board = r.board || { todo: [], doing: [], done: [] };
    state.topicCount = r.grouped ? (r.topicCount || 0) : 0;
    // 数据到手后再更新标题，否则会先显示 0 条
    updateViewHead();

    list.hidden = false;
    empty.hidden = true;

    const cols = BOARD_COLS.map((col) => {
      const items = state.board[col.key] || [];
      return `
      <section class="board-col" data-col="${col.key}">
        <header class="board-col-head" style="--col-color:${col.color}">
          <span class="board-col-icon">${col.icon}</span>
          <span class="board-col-title">${col.label}</span>
          <span class="board-col-count">${items.length}</span>
          <span class="board-col-hint">${col.hint}</span>
        </header>
        <div class="board-col-body" data-drop="${col.key}">
          ${items.map((t) => boardCardHtml(t, col.key)).join('')}
          <div class="board-empty-hint">${items.length ? '' : '拖到这里'}</div>
        </div>
      </section>`;
    }).join('');

    list.innerHTML = `<div class="board" id="board">${cols}</div>`;
    bindBoard();
  } catch (e) {
    toast('任务加载失败: ' + e.message, 'err');
  }
}

/** 单个块状任务卡（兼容「事项组」与「单条任务」两种形态） */
function boardCardHtml(t, colKey) {
  // 事项组：由后端 groupByTopic 归并，含 members/count/senders
  if (Array.isArray(t.members) && t.members.length) return topicCardHtml(t, colKey);
  return singleCardHtml(t, colKey);
}

/** 事项卡片：一件事一张卡，展开可看该事项下的多条沟通 */
function topicCardHtml(g, colKey) {
  const isDone = colKey === 'done' || g.status === 'done';
  const prio = safePrio(g.priority) || 'medium';
  const prioLabel = { high: '高', medium: '中', low: '低' }[prio] || '';
  const prioClass = `prio-${prio}`;
  const who = (g.senders || []).filter(Boolean);
  const whoText = who.slice(0, 3).join('、') + (who.length > 3 ? ` 等${who.length}人` : '');
  const multi = g.count > 1;

  const srcBadges = (() => {
    const kinds = new Set();
    for (const m of g.members) kinds.add(safeKind(m.kind));
    const out = [];
    if (kinds.has('at')) out.push('<span class="src-badge at">群@</span>');
    if (kinds.has('dm')) out.push('<span class="src-badge dm">私聊</span>');
    if (kinds.has('out')) out.push('<span class="src-badge manual">我发的</span>');
    if (kinds.has('manual')) out.push('<span class="src-badge manual">手动</span>');
    return out.join('');
  })();

  // ---- 标题友好化：媒体占位单独展示，不要满屏「[图片]」 ----
  const isMediaOnly = (s) => /^\s*\[(图片|语音|视频|文件|表情|位置|名片)(\s*×\d+)?\]\s*$/.test(String(s || '').trim());
  const mediaTags = (() => {
    const m = String(g.title || '').match(/\[(图片|语音|视频|文件|表情|位置|名片)(\s*×\d+)?\]/g) || [];
    return m.map((x) => x.replace(/[\[\]]/g, ''));
  })();
  const plainTitle = String(g.title || '').replace(/\[(图片|语音|视频|文件|表情|位置|名片)(\s*×\d+)?\]/g, ' ').replace(/\s+/g, ' ').trim();
  // 标题只剩媒体占位时，用「对方发来图片/文件」这种有意义的说法
  let displayTitle = plainTitle;
  if (!displayTitle) {
    const who0 = (g.senders || [])[0] || '对方';
    const kindWord = mediaTags[0] || '消息';
    displayTitle = `${who0} 发来${kindWord}`;
  }

  // 展开明细：按对接人分组，每条右侧一个勾选圆圈，可单独标记完成/退回
  const detail = multi
    ? (() => {
        const byPerson = new Map();
        for (const m of g.members) {
          const person = String(m.sender || '我').trim() || '我';
          if (!byPerson.has(person)) byPerson.set(person, []);
          byPerson.get(person).push(m);
        }
        // 人少的组靠后不必要，这里按组内条数降序，条数多的对接人排前面
        const groups = [...byPerson.entries()].sort((a, b) => b[1].length - a[1].length);

        const blocks = groups.map(([person, list]) => {
          const rows = list.map((m) => {
            const st = m.boardStatus || 'todo';
            const done = st === 'done';
            const when = m.eventTime ? timeAgo(m.eventTime) : '';
            const mt = String(m.title || '')
              .replace(/\[(图片|语音|视频|文件|表情|位置|名片)(\s*×\d+)?\]/g, ' ')
              .replace(/\s+/g, ' ')
              .trim();
            const mText = mt || `发来${String(m.title || '').replace(/[\[\]]/g, '') || '消息'}`;
            // 勾选圆圈：已完成→实心勾（点击退回）；未完成→空心圈（点击完成）
            const check = done
              ? `<button class="tm-check checked" data-row-move="todo" title="已完成，点击退回">
                   <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="currentColor" stroke="none"/><path d="M8 12.5l2.5 2.5L16 9.5" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
                 </button>`
              : `<button class="tm-check" data-row-move="done" title="标记这条已完成">
                   <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>
                 </button>`;
            return `<div class="topic-member ${done ? 'is-done' : ''}" data-ref="${esc(m.id)}">
              ${check}
              <span class="tm-text">${esc(mText.slice(0, 80))}</span>
              <span class="tm-time">${when}</span>
            </div>`;
          }).join('');
          const doneN = list.filter((m) => (m.boardStatus || 'todo') === 'done').length;
          return `<div class="tm-person">
            <div class="tm-person-head">
              <span class="tm-person-name">${esc(person)}</span>
              <span class="tm-person-count">${doneN === list.length ? '✓ ' : ''}${list.length} 条</span>
            </div>
            ${rows}
          </div>`;
        }).join('');

        return `<div class="topic-members" hidden>${blocks}</div>`;
      })()
    : '';

  return `
  <article class="board-card topic-card ${prioClass} ${isDone ? 'is-done' : ''}"
           data-ref="${esc(g.members[0].id)}" data-topic="${esc(g.key || '')}" draggable="true">
    <div class="board-card-top">
      <span class="board-prio ${prioClass}" title="优先级">${prioLabel}</span>
      <span class="board-card-title">${esc(displayTitle)}</span>
    </div>

    <div class="topic-meta">
      ${multi ? `<span class="topic-count">${g.count} 条沟通</span>` : ''}
      ${whoText ? `<span class="topic-who">${esc(whoText)}</span>` : ''}
    </div>

    <div class="board-card-tags">
      ${g.due ? `<span class="tag due">${esc(g.due)}</span>` : ''}
      ${g.category ? `<span class="tag cat">${esc(g.category)}</span>` : ''}
    </div>

    ${detail}

    <div class="board-card-foot">
      <span class="board-card-src">${srcBadges}</span>
      ${multi ? `<button class="topic-toggle" data-expand="1">展开 ${g.count} 条</button>` : ''}
      <span class="board-card-time">${timeAgo(g.latestTime)}</span>
    </div>

    <div class="board-card-actions">
      ${!isDone
        ? `<button class="board-act primary" data-move="${colKey === 'todo' ? 'doing' : 'done'}">${colKey === 'todo' ? '开始' : '完成'}</button>`
        : `<button class="board-act" data-move="doing">退回</button>`}
      ${multi ? `<button class="board-act ghost" data-move-group="done" title="该事项全部标记完成">整件完成</button>` : ''}
      <button class="board-act ghost" data-detail="1" title="详情">详情</button>
    </div>
  </article>`;
}

/** 单条任务卡片（未被归并的任务） */
function singleCardHtml(t, colKey) {
  const s = t.summary || {};
  const prio = safePrio(s.priority) || 'medium';
  const kind = safeKind(t.kind);
  const isManual = t.source === 'manual';
  const isDone = colKey === 'done';

  const prioLabel = { high: '高', medium: '中', low: '低' }[prio] || '';
  const prioClass = `prio-${prio}`;

  const sourceLine = isManual
    ? '<span class="src-badge manual">手动</span>'
    : kind === 'at'
      ? `<span class="src-badge at">群@ · ${esc(t.conversationName || '群聊')}</span>`
      : `<span class="src-badge dm">私聊</span>`;

  const actions = [];
  if (!isDone) {
    const next = colKey === 'todo' ? 'doing' : 'done';
    const nextLabel = colKey === 'todo' ? '开始' : '完成';
    actions.push(`<button class="board-act primary" data-move="${next}" title="${nextLabel}">${nextLabel}</button>`);
  } else {
    actions.push(`<button class="board-act" data-move="doing" title="退回处理中">退回</button>`);
  }

  // 标题友好化：纯 [图片]/[文件] 换成「某人 发来图片」
  const rawTitle = String(t.title || s.task || s.intent || '待办');
  const mediaWords = (rawTitle.match(/\[(图片|语音|视频|文件|表情|位置|名片)(\s*×\d+)?\]/g) || [])
    .map((x) => x.replace(/[\[\]]/g, ''));
  let title = rawTitle.replace(/\[(图片|语音|视频|文件|表情|位置|名片)(\s*×\d+)?\]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!title) {
    const who0 = t.sender || String(s.who || '').trim() || '对方';
    title = `${who0} 发来${mediaWords[0] || '消息'}`;
  }

  return `
  <article class="board-card ${prioClass} ${isDone ? 'is-done' : ''}"
           data-ref="${esc(t.id)}" draggable="true">
    <div class="board-card-top">
      <span class="board-prio ${prioClass}" title="优先级">${prioLabel}</span>
      <span class="board-card-title">${esc(title)}</span>
    </div>

    ${(() => {
      // 说明行：只补充「标题里没有的信息」，避免标题与说明重复同一句话
      const title = String(t.title || s.task || '').trim();
      const brief = String(s.brief || '').trim();
      let b = brief;
      if (!b) {
        const p = [];
        if (s.who && s.who !== '未知') p.push(s.who);
        if (s.intent && s.intent !== '无实质内容') p.push(s.intent);
        if (s.task && s.task !== s.intent && s.task !== title) p.push(`需${s.task}`);
        b = p.join('，');
        if (s.due) b += `（截止${s.due}）`;
      }
      // 去掉与标题重复的部分：先剥掉「对接人：」前缀，再判断是否与标题同义
      let body = b;
      const colon = body.indexOf('：');
      if (colon > 0 && colon < 20) body = body.slice(colon + 1);
      body = body.trim();
      const norm = (x) => String(x || '').replace(/[\s，,。.！!？?~～、；;：:]/g, '');
      // 说明与标题重复（或只是标题加个后缀）就不展示，只保留「对接人」信息
      if (!body || norm(body) === norm(title) || norm(title).includes(norm(body)) || norm(body).includes(norm(title))) {
        const who = String(s.who || '').trim();
        const srcWho = String(t.sender || '').trim();
        const person = who && who !== '未知' ? who : srcWho;
        // 标题里已含对接人姓名时不再重复
        if (person && title.includes(person)) return '';
        return person ? `<div class="board-card-intent">${esc(person)}</div>` : '';
      }
      return `<div class="board-card-intent">${esc(b)}</div>`;
    })()}

    <div class="board-card-tags">
      ${s.due ? `<span class="tag due">${esc(s.due)}</span>` : ''}
      ${s.category ? `<span class="tag cat">${esc(s.category)}</span>` : ''}
    </div>

    <div class="board-card-foot">
      <span class="board-card-src">${sourceLine}</span>
      ${t.sender ? `<span class="board-card-who">${esc(t.sender)}</span>` : ''}
      <span class="board-card-time">${timeAgo(isDone && t.doneAt ? t.doneAt : t.eventTime)}</span>
    </div>

    <div class="board-card-actions">
      ${actions.join('')}
      <button class="board-act ghost" data-detail="1" title="详情">详情</button>
      ${isManual ? `<button class="board-act danger" data-del="1" title="删除">删除</button>` : ''}
    </div>
  </article>`;
}

function bindBoard() {
  const board = $('#board');
  if (!board) return;

  let dragRef = null;

  // ---- 拖拽 ----
  board.querySelectorAll('.board-card').forEach((card) => {
    card.addEventListener('dragstart', (e) => {
      dragRef = card.dataset.ref;
      card.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try {
        e.dataTransfer.setData('text/plain', dragRef);
      } catch {}
    });

    card.addEventListener('dragend', () => {
      card.classList.remove('dragging');
      board.querySelectorAll('.board-col-body').forEach((b) => b.classList.remove('drag-over'));
      dragRef = null;
    });
  });

  board.querySelectorAll('.board-col-body').forEach((body) => {
    const colKey = body.dataset.drop;

    body.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      body.classList.add('drag-over');
    });

    body.addEventListener('dragleave', (e) => {
      // 只有真正离开列容器才移除高亮
      if (!body.contains(e.relatedTarget)) body.classList.remove('drag-over');
    });

    body.addEventListener('drop', async (e) => {
      e.preventDefault();
      body.classList.remove('drag-over');
      const ref = dragRef || e.dataTransfer.getData('text/plain');
      if (!ref) return;

      // 同列拖拽不处理
      const card = board.querySelector(`.board-card[data-ref="${CSS.escape(ref)}"]`);
      const fromCol = card?.closest('.board-col')?.dataset.col;
      if (fromCol === colKey) return;

      await moveTask(ref, colKey);
    });
  });

  // ---- 点击操作 ----
  board.querySelectorAll('.board-card').forEach((card) => {
    const ref = card.dataset.ref;

    card.querySelectorAll('[data-move]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await moveTask(ref, btn.dataset.move);
      });
    });

    // 事项卡：展开/收起该事项下的多条沟通
    card.querySelector('[data-expand]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const box = card.querySelector('.topic-members');
      if (!box) return;
      box.hidden = !box.hidden;
      e.currentTarget.textContent = box.hidden
        ? `展开 ${card.querySelectorAll('.topic-member').length} 条`
        : '收起';
    });

    // 明细行：每条右侧圆圈单独勾选完成/退回
    card.querySelectorAll('.tm-check').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const row = btn.closest('.topic-member');
        const id = row?.dataset.ref;
        if (!id) return;
        const to = btn.dataset.rowMove; // done | todo
        try {
          await api('/api/tasks/status', { method: 'POST', body: JSON.stringify({ ref: id, status: to }) });
          // 局部更新这一行的外观
          row.classList.toggle('is-done', to === 'done');
          const checked = to === 'done';
          btn.classList.toggle('checked', checked);
          btn.dataset.rowMove = checked ? 'todo' : 'done';
          btn.title = checked ? '已完成，点击退回' : '标记这条已完成';
          btn.innerHTML = checked
            ? `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="currentColor" stroke="none"/><path d="M8 12.5l2.5 2.5L16 9.5" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`
            : `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>`;
          // 更新该人小节的计数
          const person = btn.closest('.tm-person');
          if (person) {
            const rowsAll = [...person.querySelectorAll('.topic-member')];
            const doneN = rowsAll.filter((x) => x.classList.contains('is-done')).length;
            const cnt = person.querySelector('.tm-person-count');
            if (cnt) cnt.textContent = `${doneN === rowsAll.length ? '✓ ' : ''}${rowsAll.length} 条`;
          }
          // 整组都完成了 → 2 秒后刷新，让事项卡自动落到「已完成」列
          const allRows = [...card.querySelectorAll('.topic-member')];
          const allDone = allRows.length > 0 && allRows.every((x) => x.classList.contains('is-done'));
          if (allDone && to === 'done') {
            toast('这件事全部完成', 'ok');
            setTimeout(() => { renderTasks(); loadStats(); }, 900);
          } else {
            loadStats();
          }
        } catch (err) {
          toast('操作失败: ' + err.message, 'err');
        }
      });
    });

    // 事项卡：整件完成（把组内所有条目一起置为完成）
    card.querySelector('[data-move-group]')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      const ids = [...card.querySelectorAll('.topic-member')].map((el) => el.dataset.ref).filter(Boolean);
      const list = ids.length ? ids : [ref];
      if (!confirm(`把这件事的 ${list.length} 条沟通全部标记为已完成？`)) return;
      for (const id of list) {
        try {
          await api('/api/tasks/status', { method: 'POST', body: JSON.stringify({ ref: id, status: 'done' }) });
        } catch {}
      }
      toast('整件已标记完成', 'ok');
      await renderTasks();
      loadStats();
    });

    card.querySelector('[data-detail]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const t = state.tasks.find((x) => x.id === ref);
      if (t) showTaskDetail(t);
    });

    card.querySelector('[data-del]')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm('删除这个任务？')) return;
      try {
        await api(`/api/tasks/manual/${encodeURIComponent(ref)}`, { method: 'DELETE' });
        toast('已删除', 'ok');
        renderTasks();
        loadStats();
      } catch (err) {
        toast('删除失败: ' + err.message, 'err');
      }
    });
  });
}

/** 移动任务状态（拖拽或按钮触发），并记录日志 */
async function moveTask(ref, status) {
  try {
    const r = await api('/api/tasks/status', {
      method: 'POST',
      body: JSON.stringify({ ref, status }),
    });
    const label = { todo: '待完成', doing: '处理中', done: '已完成' }[status] || status;
    if (r.from !== r.to) {
      toast(`已移到「${label}」并记入日志`, 'ok');
    }
    await renderTasks();
    loadStats();
    // 如果日志/日报面板开着，刷新内容
    if (!$('#panelDrawer').hidden) {
      const active = $('#panelDrawer').dataset.panel;
      if (active === 'log') loadActivityPanel();
      if (active === 'report') loadReportPanel();
    }
  } catch (e) {
    toast('移动失败: ' + e.message, 'err');
  }
}

/** 新建任务弹窗 */
function openNewTask() {
  $('#modalTitle').textContent = '新建任务';
  $('#modalBody').innerHTML = `
    <div class="field">
      <label>任务标题 <span style="color:var(--high)">*</span></label>
      <input type="text" id="ntTitle" placeholder="例如：剪辑彩盒包装视频" maxlength="200">
    </div>
    <div class="field">
      <label>补充说明</label>
      <textarea id="ntDetail" placeholder="可选，补充背景或要求"></textarea>
    </div>
    <div class="field-row">
      <div class="field">
        <label>优先级</label>
        <select id="ntPrio">
          <option value="high">高</option>
          <option value="medium" selected>中</option>
          <option value="low">低</option>
        </select>
      </div>
      <div class="field">
        <label>截止时间</label>
        <input type="text" id="ntDue" placeholder="如 11-25 下午">
      </div>
    </div>
    <div style="display:flex;gap:9px;justify-content:flex-end;margin-top:18px">
      <button class="ghost-btn" id="ntCancel">取消</button>
      <button class="primary-btn" id="ntSubmit">创建任务</button>
    </div>
  `;
  $('#modalMask').hidden = false;

  setTimeout(() => $('#ntTitle')?.focus(), 60);

  $('#ntCancel').onclick = () => ($('#modalMask').hidden = true);
  $('#ntSubmit').onclick = async () => {
    const title = $('#ntTitle').value.trim();
    if (!title) {
      toast('请填写任务标题', 'err');
      $('#ntTitle').focus();
      return;
    }
    const btn = $('#ntSubmit');
    btn.disabled = true;
    btn.textContent = '创建中…';
    try {
      await api('/api/tasks/manual', {
        method: 'POST',
        body: JSON.stringify({
          title,
          detail: $('#ntDetail').value.trim(),
          priority: $('#ntPrio').value,
          due: $('#ntDue').value.trim(),
        }),
      });
      $('#modalMask').hidden = true;
      toast('任务已创建', 'ok');
      renderTasks();
      loadStats();
    } catch (e) {
      toast('创建失败: ' + e.message, 'err');
      btn.disabled = false;
      btn.textContent = '创建任务';
    }
  };

  // 回车提交
  $('#ntTitle').onkeydown = (e) => {
    if (e.key === 'Enter') $('#ntSubmit').click();
  };
}

/** 任务详情弹窗 */
function showTaskDetail(t) {
  const s = t.summary || {};
  const statusLabel = { todo: '待完成', doing: '处理中', done: '已完成' }[t.boardStatus] || '待完成';

  const blocks = [];
  blocks.push(`<div class="detail-block"><div class="detail-label">任务</div>
    <div class="detail-content">${esc(t.title || s.task || '')}</div></div>`);

  const briefDetail = (s.brief || '').trim() || (() => {
    const p = [];
    if (s.who && s.who !== '未知') p.push(s.who);
    if (s.intent && s.intent !== '无实质内容') p.push(s.intent);
    if (s.task && s.task !== s.intent && s.task !== t.title) p.push(`需${s.task}`);
    let x = p.join('，');
    if (s.due) x += `（截止${s.due}）`;
    return x;
  })();
  if (briefDetail) {
    blocks.push(`<div class="detail-block"><div class="detail-label">摘要</div>
      <div class="detail-content">${esc(briefDetail)}</div></div>`);
  }

  blocks.push(`<div class="detail-block"><div class="detail-label">状态</div>
    <div class="detail-content">${esc(statusLabel)}
优先级：${{ high: '高', medium: '中', low: '低' }[s.priority] || '-'}
类型：${esc(s.category || '-')}
截止：${esc(s.due || '未设置')}
${t.source === 'manual' ? '来源：手动添加' : `来源：${esc(t.sender || '')} · ${t.kind === 'at' ? '群「' + esc(t.conversationName || '') + '」@我' : '私聊'}`}
${t.doneAt ? '完成时间：' + fmtFull(t.doneAt) : ''}</div></div>`);

  if (t.content && t.content !== t.title) {
    blocks.push(`<div class="detail-block"><div class="detail-label">原始消息</div>
      <div class="detail-content">${esc(t.content)}</div></div>`);
  }

  if (s.actionItems?.length) {
    blocks.push(`<div class="detail-block"><div class="detail-label">动作清单</div>
      <div class="detail-content">${s.actionItems.map((a, i) => `${i + 1}. ${esc(a)}`).join('\n')}</div></div>`);
  }

  // 非手动、非自发的任务可以回复到钉钉原会话
  if (t.source !== 'manual' && t.kind !== 'out' && t.id) {
    blocks.push(replySectionHtml(t.id));
  }

  $('#modalTitle').textContent = '任务详情';
  $('#modalBody').innerHTML = blocks.join('');
  if (t.id && t.source !== 'manual') bindReply(t.id);
  $('#modalMask').hidden = false;
}

/* ==================== 侧滑面板：操作日志 / 日报 ==================== */

// 日报面板当前选中的日期（null = 今天）。跨刷新保持，避免被 SSE 冲回今天。
let reportDay = null;
// 用户手动改过但还没保存的标记，防止自动刷新覆盖正在编辑的内容
let reportDirty = false;

async function openPanel(panel) {
  const d = $('#panelDrawer');
  d.dataset.panel = panel;
  d.hidden = false;
  $('#panelMask').hidden = false;

  if (panel === 'log') {
    $('#panelTitle').textContent = '操作日志';
    await loadActivityPanel();
  } else if (panel === 'report') {
    $('#panelTitle').textContent = '工作日报';
    await loadReportPanel();
  } else if (panel === 'weekly') {
    $('#panelTitle').textContent = '工作周报';
    await loadWeeklyPanel();
  }
}

function closePanel() {
  $('#panelDrawer').hidden = true;
  $('#panelMask').hidden = true;
}

/** 关闭面板（带未保存确认） */
function requestClosePanel() {
  if (reportDirty && !confirm('当前日报还没保存，确定关闭吗？')) return;
  reportDirty = false;
  closePanel();
}

async function loadActivityPanel() {
  const body = $('#panelBody');
  body.innerHTML = '<div class="panel-loading"><span class="spinner"></span> 加载中…</div>';

  try {
    const r = await api('/api/activity?limit=200&days=7');
    const items = r.items || [];

    if (!items.length) {
      body.innerHTML = `
        <div class="panel-empty">
          <div style="font-size:36px;opacity:.5">📝</div>
          <p>还没有操作记录</p>
          <p class="muted">在任务看板里拖动卡片，或新建任务，这里会自动记录</p>
        </div>`;
      return;
    }

    // 按天分组
    const groups = new Map();
    for (const a of items) {
      const d = new Date(a.createdAt);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(a);
    }

    const today = new Date();
    const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

    let html = `
      <div class="panel-toolbar">
        <button class="ghost-btn" id="btnCopyLog">复制日志</button>
        <button class="ghost-btn" id="btnRefreshLog">刷新</button>
      </div>
    `;

    for (const [day, list] of groups) {
      const isToday = day === todayKey;
      html += `<div class="log-day">
        <div class="log-day-head">
          <span class="log-day-date">${day}${isToday ? ' <span class="log-today">今天</span>' : ''}</span>
          <span class="log-day-count">${list.length} 条</span>
        </div>
        <div class="log-items">`;

      for (const a of list) {
        const t = new Date(a.createdAt);
        const hhmm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;

        let desc = '';
        let cls = '';
        if (a.action === 'move') {
          const fromCls = a.fromStatus === 'done' ? 'st-done' : a.fromStatus === 'doing' ? 'st-doing' : 'st-todo';
          const toCls = a.toStatus === 'done' ? 'st-done' : a.toStatus === 'doing' ? 'st-doing' : 'st-todo';
          desc = `<span class="st ${fromCls}">${esc(a.fromLabel)}</span>
                  <span class="log-arrow">→</span>
                  <span class="st ${toCls}">${esc(a.toLabel)}</span>`;
          cls = 'act-move';
        } else if (a.action === 'create') {
          desc = `<span class="st st-new">新建</span>`;
          cls = 'act-create';
        } else if (a.action === 'delete') {
          desc = `<span class="st st-del">删除</span>`;
          cls = 'act-delete';
        } else if (a.action === 'update') {
          desc = `<span class="st st-edit">修改</span>`;
          cls = 'act-update';
        } else {
          desc = `<span class="st">${esc(a.actionLabel)}</span>`;
        }

        html += `<div class="log-item ${cls}">
          <span class="log-time">${hhmm}</span>
          <span class="log-desc">${desc}</span>
          <span class="log-title">${esc(a.taskTitle || '(未知任务)')}</span>
        </div>`;
      }

      html += `</div></div>`;
    }

    body.innerHTML = html;

    $('#btnRefreshLog').onclick = () => loadActivityPanel();
    $('#btnCopyLog').onclick = async () => {
      const text = r.text || '';
      const ok = await copyText(text);
      toast(ok ? '日志已复制到剪贴板' : '复制失败', ok ? 'ok' : 'err');
    };
  } catch (e) {
    body.innerHTML = `<div class="panel-empty"><p style="color:var(--high)">加载失败：${esc(e.message)}</p></div>`;
  }
}

/** 日期加减（YYYY-MM-DD） */
function shiftDay(dayStr, delta) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d + delta);
  const p = (n) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())}`;
}

/** 星期几 */
function weekdayOf(dayStr) {
  const [y, m, d] = dayStr.split('-').map(Number);
  return '周' + '日一二三四五六'[new Date(y, m - 1, d).getDay()];
}

/** 相对今天的描述 */
function dayLabel(dayStr) {
  const today = todayStr();
  if (dayStr === today) return '今天';
  if (dayStr === shiftDay(today, -1)) return '昨天';
  if (dayStr === shiftDay(today, -2)) return '前天';
  return '';
}

async function loadReportPanel() {
  const body = $('#panelBody');
  if (!body) return;

  const today = todayStr();
  if (!reportDay) reportDay = today;

  // 编辑中且不是主动切换日期时，不重绘，避免吞掉用户输入
  if (reportDirty && $('#reportText') && $('#panelDrawer').dataset.reportDay === reportDay) {
    return;
  }

  body.innerHTML = '<div class="panel-loading"><span class="spinner"></span> 加载中…</div>';

  let r;
  try {
    r = await api(`/api/report/daily?day=${reportDay}`);
  } catch (e) {
    body.innerHTML = `<div class="panel-empty"><p style="color:var(--high)">加载失败：${esc(e.message)}</p></div>`;
    return;
  }

  const day = r.day;
  const saved = r.report;
  const stats = r.dayStats || {};
  const days = r.days || [];

  const canPrev = true;
  const canNext = day < today;
  const lbl = dayLabel(day);
  const isToday = day === today;

  const statBits = [];
  if (stats.msgTotal) statBits.push(`${stats.msgTotal} 条消息`);
  if (stats.done) statBits.push(`${stats.done} 项完成`);
  if (stats.doing) statBits.push(`${stats.doing} 项进行中`);
  if (stats.todo) statBits.push(`${stats.todo} 项待办`);
  const hasAny = statBits.length > 0;

  let html = `
    <div class="report-daybar">
      <button class="icon-btn" id="btnPrevDay" title="前一天"${canPrev ? '' : ' disabled'}>‹</button>
      <div class="report-daypick">
        <input type="date" id="reportDate" class="report-date" value="${esc(day)}" max="${esc(today)}">
        <span class="report-daylbl">${esc(lbl || weekdayOf(day))}</span>
      </div>
      <button class="icon-btn" id="btnNextDay" title="后一天"${canNext ? '' : ' disabled'}>›</button>
      ${isToday ? '' : '<button class="ghost-btn" id="btnToday">回到今天</button>'}
    </div>

    <div class="panel-toolbar">
      <button class="primary-btn" id="btnGenReport">${saved ? '重新生成' : '生成日报'}</button>
      <button class="ghost-btn" id="btnCopyReport">复制</button>
      <button class="ghost-btn" id="btnSaveReport">保存修改</button>
      <button class="ghost-btn" id="btnBackfillReport">补录事项</button>
      ${saved ? '<button class="ghost-btn danger" id="btnDelReport">删除</button>' : ''}
    </div>

    <div class="report-meta">
      <span class="report-meta-day">${esc(day)} <span class="muted">${esc(weekdayOf(day))}</span></span>
      ${hasAny ? `<span class="report-meta-stats">${statBits.map((x) => `<span class="chip-mini">${esc(x)}</span>`).join('')}</span>` : '<span class="muted">这天没有消息记录</span>'}
    </div>

    <div class="report-status" id="reportStatus">${
      saved ? `已保存 · 生成于 ${esc(timeAgo(saved.generatedAt))}${r.report?.stats ? '' : ''}` : '尚未生成'
    }</div>

    <textarea id="reportText" class="report-text" placeholder="点击「生成日报」让 AI 整理这一天的工作，也可以直接手写。">${esc(saved?.content || '')}</textarea>

    <div class="report-hint muted" id="reportHint" hidden></div>
  `;

  // 日期列表：只显示有内容或已生成的日子，点一下切换
  const recent = days.slice(0, 24);
  if (recent.length) {
    html += `<div class="report-history">
      <div class="side-title">最近这些天</div>
      <div class="report-history-list">
        ${recent
          .map(
            (x) => `<button class="day-chip${x.day === day ? ' active' : ''}" data-day="${esc(x.day)}">
              <span class="day-chip-d">${esc(x.day.slice(5))}</span>
              <span class="day-chip-m">${x.reportAt ? '已生成' : x.msgCount ? `${x.msgCount} 条` : '空白'}</span>
            </button>`
          )
          .join('')}
      </div>
    </div>`;
  }

  body.innerHTML = html;
  $('#panelDrawer').dataset.reportDay = day;

  const textarea = $('#reportText');
  textarea.addEventListener('input', () => {
    reportDirty = true;
    $('#reportStatus').textContent = '有未保存的修改';
    $('#reportStatus').classList.add('dirty');
  });

  const goDay = async (d) => {
    if (reportDirty && !confirm('当前内容还没保存，确定切换日期吗？')) return;
    reportDirty = false;
    reportDay = d;
    await loadReportPanel();
  };

  $('#btnPrevDay').onclick = () => goDay(shiftDay(day, -1));
  if (canNext) $('#btnNextDay').onclick = () => goDay(shiftDay(day, 1));
  if ($('#btnToday')) $('#btnToday').onclick = () => goDay(today);

  $('#reportDate').onchange = (e) => {
    const v = e.target.value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return;
    if (v > today) {
      toast('还不能选未来的日期', 'err');
      e.target.value = day;
      return;
    }
    goDay(v);
  };

  $('#btnGenReport').onclick = async () => {
    const btn = $('#btnGenReport');
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = '生成中…';
    try {
      const res = await api('/api/report/daily', {
        method: 'POST',
        body: JSON.stringify({ day }),
      });
      if (res.ok === false && res.empty) {
        toast(res.error || '这天没有数据', 'err');
        btn.textContent = old;
        return;
      }
      reportDirty = false;
      $('#reportText').value = res.content || '';
      $('#reportStatus').textContent = res.usedAI
        ? `已生成 · AI · 金额约 ${(res.usage?.costUsd || 0).toFixed(4)} 美元`
        : '已生成 · 规则模板';
      $('#reportStatus').classList.remove('dirty');
      if (res.hint) {
        const h = $('#reportHint');
        if (h) {
          h.hidden = false;
          h.textContent = '提示：' + res.hint;
        }
      }
      toast(`${day} 的日报已生成`, 'ok');
      btn.textContent = '重新生成';
      // 生成成功后重新拉一次，把日期列表里的「已生成」状态和删除按钮补上。
      // 此时 reportDirty 已是 false，重绘不会吞掉刚生成的内容。
      setTimeout(() => {
        if (!reportDirty) loadReportPanel();
      }, 600);
    } catch (e) {
      toast('生成失败: ' + e.message, 'err');
      btn.textContent = old;
    } finally {
      btn.disabled = false;
    }
  };

  $('#btnCopyReport').onclick = async () => {
    const text = $('#reportText').value;
    if (!text.trim()) return toast('还没有内容可复制', 'err');
    const ok = await copyText(text);
    toast(ok ? '日报已复制，可直接粘贴到钉钉日志' : '复制失败', ok ? 'ok' : 'err');
  };

  // 删除按钮：初次渲染时可能还不存在（本来没日报），保存/生成后要能补出来
  const bindDelete = () => {
    const btn = $('#btnDelReport');
    if (!btn) return;
    btn.onclick = async () => {
      if (!confirm(`删除 ${day} 的日报？内容无法恢复。`)) return;
      try {
        await api(`/api/report/daily?day=${encodeURIComponent(day)}`, { method: 'DELETE' });
        reportDirty = false;
        toast('已删除', 'ok');
        await loadReportPanel();
      } catch (e) {
        toast('删除失败: ' + e.message, 'err');
      }
    };
  };

  /** 保证工具栏里有删除按钮（保存成功后才成为有日报的日期） */
  const ensureDeleteBtn = () => {
    if ($('#btnDelReport')) return;
    const toolbar = $('.panel-toolbar');
    if (!toolbar) return;
    const b = document.createElement('button');
    b.className = 'ghost-btn danger';
    b.id = 'btnDelReport';
    b.textContent = '删除';
    toolbar.appendChild(b);
    bindDelete();
  };

  bindDelete();

  $('#btnSaveReport').onclick = async () => {
    try {
      await api('/api/report/daily/text', {
        method: 'PUT',
        body: JSON.stringify({ day, content: $('#reportText').value }),
      });
      reportDirty = false;
      $('#reportStatus').textContent = '已保存';
      $('#reportStatus').classList.remove('dirty');
      ensureDeleteBtn();
      const g = $('#btnGenReport');
      if (g && g.textContent === '生成日报') g.textContent = '重新生成';
      toast(`${day} 的日报已保存`, 'ok');
    } catch (e) {
      toast('保存失败: ' + e.message, 'err');
    }
  };

  $('#btnBackfillReport').onclick = () => openBackfill(day);

  $$('[data-day]', body).forEach((b) => {
    b.onclick = () => goDay(b.dataset.day);
  });
}

/* ==================== 工作周报面板 ==================== */
let weeklyDay = null; // 选中的某一天，用来定位所属周
let weeklyDirty = false;

async function loadWeeklyPanel() {
  const body = $('#panelBody');
  if (!body) return;
  const today = todayStr();
  if (!weeklyDay) weeklyDay = today;

  if (weeklyDirty && $('#weeklyText') && $('#panelDrawer').dataset.weeklyDay === weeklyDay) return;

  body.innerHTML = '<div class="panel-loading"><span class="spinner"></span> 加载中…</div>';
  let r;
  try {
    r = await api(`/api/report/weekly?day=${weeklyDay}`);
  } catch (e) {
    body.innerHTML = `<div class="panel-empty"><p style="color:var(--high)">加载失败：${esc(e.message)}</p></div>`;
    return;
  }

  const week = r.week;
  const saved = r.report;
  const days = r.days || [];

  body.innerHTML = `
    <div class="report-meta">
      <span class="report-meta-day">${esc(week)} <span class="muted">${esc(days[0])} ~ ${esc(days[6])}</span></span>
    </div>
    <div class="panel-toolbar">
      <button class="primary-btn" id="btnGenWeekly">${saved ? '重新生成' : '生成周报'}</button>
      <button class="ghost-btn" id="btnCopyWeekly">复制</button>
      <button class="ghost-btn" id="btnSaveWeekly">保存修改</button>
      ${saved ? '<button class="ghost-btn danger" id="btnDelWeekly">删除</button>' : ''}
    </div>
    <div class="report-status" id="weeklyStatus">${
      saved ? `已保存 · 生成于 ${esc(timeAgo(saved.generatedAt))}` : '尚未生成'
    }</div>
    <textarea id="weeklyText" class="report-text" style="min-height:420px" placeholder="点击「生成周报」让 AI 汇总这一周的工作，也可以直接手写。">${esc(saved?.content || '')}</textarea>
    <div class="report-hint muted" id="weeklyHint" hidden></div>
    <div class="report-history">
      <div class="side-title">按日期定位到周</div>
      <input type="date" id="weeklyDate" class="report-date" value="${esc(weeklyDay)}" max="${esc(today)}">
    </div>`;

  $('#panelDrawer').dataset.weeklyDay = weeklyDay;

  $('#weeklyText').addEventListener('input', () => {
    weeklyDirty = true;
    $('#weeklyStatus').textContent = '有未保存的修改';
    $('#weeklyStatus').classList.add('dirty');
  });

  $('#weeklyDate').onchange = (e) => {
    const v = e.target.value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || v > today) { e.target.value = weeklyDay; return; }
    if (weeklyDirty && !confirm('当前内容还没保存，确定切换周吗？')) { e.target.value = weeklyDay; return; }
    weeklyDay = v; weeklyDirty = false;
    loadWeeklyPanel();
  };

  $('#btnGenWeekly').onclick = async () => {
    const btn = $('#btnGenWeekly');
    const old = btn.textContent;
    btn.disabled = true; btn.textContent = '生成中…';
    try {
      const res = await api('/api/report/weekly', { method: 'POST', body: JSON.stringify({ day: weeklyDay }) });
      if (!res.ok) throw new Error(res.error || '生成失败');
      weeklyDirty = false;
      $('#weeklyText').value = res.content || '';
      $('#weeklyStatus').textContent = res.usedAI
        ? `已生成 · AI · 约 $${(res.usage?.costUsd || 0).toFixed(4)}`
        : '已生成 · 规则模板';
      $('#weeklyStatus').classList.remove('dirty');
      toast(`${res.week} 周报已生成`, 'ok');
      btn.textContent = '重新生成';
      setTimeout(() => { if (!weeklyDirty) loadWeeklyPanel(); }, 600);
    } catch (e) {
      toast('生成失败: ' + e.message, 'err');
      btn.textContent = old;
    } finally { btn.disabled = false; }
  };

  $('#btnCopyWeekly').onclick = async () => {
    const text = $('#weeklyText').value;
    if (!text.trim()) return toast('还没有内容可复制', 'err');
    const ok = await copyText(text);
    toast(ok ? '周报已复制' : '复制失败', ok ? 'ok' : 'err');
  };

  $('#btnSaveWeekly').onclick = async () => {
    try {
      await api('/api/report/weekly/text', {
        method: 'PUT',
        body: JSON.stringify({ week, content: $('#weeklyText').value }),
      });
      weeklyDirty = false;
      $('#weeklyStatus').textContent = '已保存';
      $('#weeklyStatus').classList.remove('dirty');
      if (!$('#btnDelWeekly')) {
        const b = document.createElement('button');
        b.className = 'ghost-btn danger'; b.id = 'btnDelWeekly'; b.textContent = '删除';
        $('.panel-toolbar').appendChild(b);
        bindDelWeekly();
      }
      toast('周报已保存', 'ok');
    } catch (e) { toast('保存失败: ' + e.message, 'err'); }
  };

  const bindDelWeekly = () => {
    const btn = $('#btnDelWeekly');
    if (!btn) return;
    btn.onclick = async () => {
      if (!confirm(`删除 ${week} 的周报？`)) return;
      try {
        await api(`/api/report/weekly?week=${encodeURIComponent(week)}`, { method: 'DELETE' });
        weeklyDirty = false; toast('已删除', 'ok'); await loadWeeklyPanel();
      } catch (e) { toast('删除失败: ' + e.message, 'err'); }
    };
  };
  bindDelWeekly();
}

function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 复制文本到剪贴板（带降级） */
async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  // 降级：临时 textarea + execCommand
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/* ==================== 钉钉登录 ==================== */

import { qrDataUrl } from './qr.js';

let loginPollTimer = null;

async function openLogin() {
  // 先查一次真实状态：已经登录就直接提示，不弹扫码框
  try {
    const r = await api('/api/login/status?force=1');
    if (r.ok) {
      $('#loginMask').hidden = false;
      $('#loginTitle').textContent = '已登录';
      $('#loginBody').innerHTML = `
        <div class="login-box">
          <div class="login-icon">✅</div>
          <p class="login-tip">钉钉已登录</p>
          <p class="login-desc">${esc(r.info?.corpName || '')} · ${esc(r.info?.userName || '')}</p>
          <p class="login-desc" style="font-size:12px;color:var(--text-3)">
            登录状态可维持 30 天，到期后会自动提示重新登录。
          </p>
          <button class="primary-btn" id="btnLoginDone2">知道了</button>
          <button class="ghost-btn" id="btnRelogin" style="margin-top:6px">切换账号 / 重新登录</button>
        </div>`;
      $('#btnLoginDone2').onclick = () => {
        $('#loginMask').hidden = true;
        loadHealth();
      };
      $('#btnRelogin').onclick = () => startLogin();
      return;
    }
  } catch {}

  // 未登录 → 走扫码流程
  $('#loginMask').hidden = false;
  $('#loginTitle').textContent = '登录钉钉';
  $('#loginBody').innerHTML = `
    <div class="login-box">
      <div class="login-icon">🔐</div>
      <p class="login-tip">需要用手机钉钉确认身份</p>
      <p class="login-desc">点击下方按钮，会生成一个授权码。<br>在手机钉钉里确认后即可完成登录。</p>
      <button class="primary-btn login-start-btn" id="btnStartLogin">获取授权码</button>
      <div class="login-status" id="loginStatus"></div>
    </div>`;
  $('#btnCloseLogin').hidden = false;
  $('#btnStartLogin').onclick = startLogin;
}

async function startLogin() {
  const btn = $('#btnStartLogin');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '正在获取…';
  }
  $('#loginStatus').innerHTML = '<span class="spinner"></span> 正在向钉钉请求授权码…';

  try {
    const r = await api('/api/login/start', { method: 'POST', body: '{}' });

    // 已经在进行中且有授权码 → 直接展示
    if (r.ok && r.already && r.state?.userCode) {
      renderLoginWaiting(r.state.userCode, r.state.verifyUrl);
      pollLoginState();
      return;
    }

    if (!r.ok) {
      // 卡住的情况：给「强制重置」按钮
      $('#loginStatus').innerHTML = `
        <div style="color:var(--high);line-height:1.7">${esc(r.error || '启动失败')}</div>
        <button class="ghost-btn" id="btnForceReset" style="margin-top:8px">强制重置后重试</button>`;
      const resetBtn = $('#btnForceReset');
      if (resetBtn) {
        resetBtn.onclick = async () => {
          try {
            await api('/api/login/reset', { method: 'POST', body: '{}' });
            toast('已重置', 'ok');
            startLogin();
          } catch (e) {
            toast('重置失败: ' + e.message, 'err');
          }
        };
      }
      if (btn) {
        btn.disabled = false;
        btn.textContent = '重试';
      }
      return;
    }

    renderLoginWaiting();
    pollLoginState();
  } catch (e) {
    $('#loginStatus').innerHTML = `<span style="color:var(--high)">启动失败：${esc(e.message)}</span>`;
    if (btn) {
      btn.disabled = false;
      btn.textContent = '重试';
    }
  }
}

function renderLoginWaiting(code = '', url = '') {
  $('#loginTitle').textContent = '等待手机确认';
  $('#loginBody').innerHTML = `
    <div class="login-box">
      <div class="login-icon">📱</div>
      <p class="login-tip">请在手机钉钉中确认</p>
      ${code ? `<div class="login-code-wrap">
        <div class="login-code-label">授权码</div>
        <div class="login-code" id="loginCode">${esc(code)}</div>
        <button class="ghost-btn" id="btnCopyCode">复制授权码</button>
      </div>` : '<div class="login-status"><span class="spinner"></span> 获取授权码中…</div>'}
      <div class="login-steps">
        <div class="login-step"><span class="step-num">1</span>打开手机钉钉，扫描下方二维码</div>
        <div class="login-step"><span class="step-num">2</span>或直接输入上面的授权码</div>
        <div class="login-step"><span class="step-num">3</span>点击「确认登录」</div>
      </div>
      ${url ? `<div class="login-qr" id="loginQr"></div>` : ''}
      <div class="login-status" id="loginStatus"><span class="spinner"></span> 等待确认…</div>
    </div>`;

  if (code) {
    $('#btnCopyCode').onclick = async () => {
      const ok = await copyText(code);
      toast(ok ? '授权码已复制' : '复制失败', ok ? 'ok' : 'err');
    };
  }

  // 有链接时本地生成二维码（不依赖外网）
  if (url) {
    const qrEl = $('#loginQr');
    if (qrEl) {
      const dataUrl = qrDataUrl(url, 5, 3);
      if (dataUrl) {
        qrEl.innerHTML = `<img src="${dataUrl}" alt="扫码登录" style="width:180px;height:180px;display:block">`;
      } else {
        qrEl.innerHTML = `<a href="${esc(url)}" target="_blank" class="login-link">点此打开授权页</a>`;
      }
    }
  }
}

async function pollLoginState() {
  clearTimeout(loginPollTimer);
  try {
    const s = await api('/api/login/state');
    if (s.stage === 'success') {
      $('#loginTitle').textContent = '登录成功';
      $('#loginBody').innerHTML = `
        <div class="login-box">
          <div class="login-icon">✅</div>
          <p class="login-tip">已登录</p>
          <p class="login-desc">${esc(s.profile?.corpName || '')} · ${esc(s.profile?.userName || '')}</p>
          <button class="primary-btn" id="btnLoginDone">开始使用</button>
        </div>`;
      $('#btnLoginDone').onclick = () => {
        $('#loginMask').hidden = true;
        loadHealth();
        loadMessages();
        loadStats();
      };
      return;
    }
    if (s.stage === 'failed') {
      $('#loginTitle').textContent = '登录未完成';
      const isPerm = s.permissionDenied || /CLI 数据访问权限/.test(s.error || '');
      $('#loginBody').innerHTML = `
        <div class="login-box">
          <div class="login-icon">${isPerm ? '🔒' : '⚠️'}</div>
          <p class="login-tip" style="color:var(--high)">${isPerm ? '需要管理员开权限' : '登录未完成'}</p>
          <div class="login-error-box">${esc(s.error || '请重试').replace(/\n/g, '<br>')}</div>
          ${isPerm ? `<div class="login-help">
            <b>怎么解决：</b><br>
            1. 把上面的提示发给公司钉钉管理员<br>
            2. 管理员在「开放平台 → 开发者设置」为你开启 CLI 数据权限<br>
            3. 开好后点下面的按钮重新登录
          </div>` : ''}
          <button class="primary-btn" id="btnRetryLogin">重新登录</button>
        </div>`;
      $('#btnRetryLogin').onclick = startLogin;
      return;
    }
    // 还在进行中：拿到授权码就立刻显示
    if (s.userCode) {
      if (!$('#loginCode')) {
        renderLoginWaiting(s.userCode, s.verifyUrl);
      } else {
        const el = $('#loginCode');
        if (el.textContent !== s.userCode) el.textContent = s.userCode;
        // 之前没二维码，现在有了就补上
        if (s.verifyUrl && !$('#loginQr')?.querySelector('img')) {
          renderLoginWaiting(s.userCode, s.verifyUrl);
        }
      }
    }
    loginPollTimer = setTimeout(pollLoginState, 1500);
  } catch {
    loginPollTimer = setTimeout(pollLoginState, 3000);
  }
}

/** 补录事项：手动把某天的工作加进那天的日报（带对接人） */
function openBackfill(day) {
  const target = day || reportDay || todayStr();
  $('#modalTitle').textContent = `补录事项到 ${target}`;
  $('#modalBody').innerHTML = `
    <div class="field">
      <label>补到哪一天</label>
      <input type="date" id="bfDay" value="${esc(target)}" max="${esc(todayStr())}">
    </div>
    <div class="field">
      <label>做了什么 <span style="color:var(--high)">*</span></label>
      <input type="text" id="bfTitle" placeholder="例如：完成彩盒包装视频初剪" maxlength="200">
    </div>
    <div class="field">
      <label>对接人（谁让你做的）</label>
      <input type="text" id="bfWho" placeholder="例如：同事甲，留空则写「自己」" maxlength="60">
    </div>
    <div class="field-row">
      <div class="field">
        <label>状态</label>
        <select id="bfStatus">
          <option value="done" selected>已完成</option>
          <option value="doing">进行中</option>
          <option value="todo">待开始</option>
        </select>
      </div>
      <div class="field">
        <label>补充说明</label>
        <input type="text" id="bfNote" placeholder="可选，如进度细节" maxlength="200">
      </div>
    </div>
    <div style="display:flex;gap:9px;justify-content:flex-end;margin-top:18px">
      <button class="ghost-btn" id="bfCancel">取消</button>
      <button class="primary-btn" id="bfSubmit">加入日报</button>
    </div>
  `;
  $('#modalMask').hidden = false;
  setTimeout(() => $('#bfTitle')?.focus(), 60);

  $('#bfCancel').onclick = () => ($('#modalMask').hidden = true);
  $('#bfSubmit').onclick = async () => {
    const title = $('#bfTitle').value.trim();
    const dayVal = $('#bfDay').value;
    if (!title) {
      toast('请填写做了什么', 'err');
      $('#bfTitle').focus();
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dayVal)) {
      toast('请选择正确的日期', 'err');
      return;
    }
    const btn = $('#bfSubmit');
    btn.disabled = true;
    btn.textContent = '添加中…';
    try {
      await api('/api/report/backfill', {
        method: 'POST',
        body: JSON.stringify({
          day: dayVal,
          title,
          who: $('#bfWho').value.trim() || '自己',
          status: $('#bfStatus').value,
          note: $('#bfNote').value.trim(),
        }),
      });
      $('#modalMask').hidden = true;
      toast(`已补录到 ${dayVal}`, 'ok');
      // 停留在补录的那一天，让用户立刻看到结果
      reportDirty = false;
      reportDay = dayVal;
      await openPanel('report');
    } catch (e) {
      toast('添加失败: ' + e.message, 'err');
      btn.disabled = false;
      btn.textContent = '加入日报';
    }
  };
  $('#bfTitle').onkeydown = (e) => {
    if (e.key === 'Enter') $('#bfSubmit').click();
  };
}

/* ---------------- 侧栏统计 ---------------- */
function renderStats() {
  const s = state.stats;
  if (!s) return;

  $('#cAt').textContent = s.atTotal ?? 0;
  $('#cDm').textContent = s.dmTotal ?? 0;
  $('#cAll').textContent = s.total ?? 0;
  $('#cTasks').textContent = s.tasks ?? 0;
  $('#cHigh').textContent = s.high24 ?? 0;
  $('#cStar').textContent = s.starred ?? 0;
  const cOut = $('#cOut');
  if (cOut) cOut.textContent = s.outTotal ?? 0;

  $('#sTodayAt').textContent = s.todayAt ?? 0;
  $('#sTodayDm').textContent = s.todayDm ?? 0;
  $('#sTasks').textContent = s.tasks ?? 0;

  // 发送人排行
  const ts = $('#topSenders');
  if (s.topSenders?.length) {
    ts.innerHTML = s.topSenders
      .map(
        (x) => `<div class="sender-row" data-sender="${esc(x.sender)}">
          <div class="sender-avatar" style="background:${avatarColor(x.sender)}">${esc(initials(x.sender))}</div>
          <span class="sender-name">${esc(x.sender)}</span>
          <span class="sender-num">${x.c}</span>
        </div>`
      )
      .join('');
    $$('.sender-row').forEach((row) => {
      row.onclick = () => {
        $('#searchInput').value = row.dataset.sender;
        state.search = row.dataset.sender;
        state.view = 'inbox';
        syncNav();
        loadMessages();
      };
    });
  } else {
    ts.innerHTML = '<div class="muted" style="padding:0 6px">暂无数据</div>';
  }

  // 分类
  const cs = $('#categories');
  if (s.categories?.length) {
    cs.innerHTML = s.categories
      .map((c) => `<button class="cat-chip" data-cat="${esc(c.category)}">${esc(c.category)} <b>${c.c}</b></button>`)
      .join('');
    $$('.cat-chip').forEach((b) => {
      b.onclick = () => {
        $('#searchInput').value = b.dataset.cat;
        state.search = b.dataset.cat;
        state.view = 'inbox';
        syncNav();
        loadMessages();
      };
    });
  } else {
    cs.innerHTML = '<div class="muted" style="padding:0 6px">暂无数据</div>';
  }
}

/* ---------------- 状态条 ---------------- */
function renderHealth() {
  const h = state.health;
  if (!h) return;
  const dot = $('#statusDot');
  const txt = $('#statusText');

  // 登录状态：区分「真未登录」和「检测失败」
  // 只有 not_logged_in / no_dws 才算未登录；check_failed 是检测出错，不能误报
  const reason = h.login?.reason;
  const reallyLoggedOut = reason === 'not_logged_in' || reason === 'no_dws';
  const checkFailed = reason === 'check_failed' || reason === 'spawn_error';

  const banner = $('#loginBanner');
  if (banner) banner.hidden = !reallyLoggedOut;

  // 横幅文字说明具体原因
  const bannerText = $('#loginBannerText');
  if (bannerText && reallyLoggedOut) {
    bannerText.textContent =
      reason === 'no_dws'
        ? '⚠️ 安装不完整：找不到钉钉采集组件（runtime\\dws.exe）'
        : '⚠️ 钉钉未登录，收不到消息';
  }

  const at = h.collector?.atMe?.status;
  const dm = h.collector?.direct?.status;
  const live = at === 'connected' && dm === 'connected';

  dot.className = 'dot';
  if (reallyLoggedOut) {
    dot.classList.add('err');
    txt.textContent = reason === 'no_dws' ? '缺少 dws' : '未登录钉钉';
  } else if (live) {
    dot.classList.add('ok');
    txt.textContent = '实时监听中';
  } else if (state.collectorPaused) {
    dot.classList.add('warn');
    txt.textContent = '已暂停';
  } else if (checkFailed) {
    dot.classList.add('warn');
    txt.textContent = '状态检测中';
  } else if (at === 'connecting' || dm === 'connecting') {
    dot.classList.add('warn');
    txt.textContent = '连接中…';
  } else if (at === 'error' || dm === 'error') {
    dot.classList.add('err');
    txt.textContent = '连接异常';
  } else {
    dot.classList.add('warn');
    txt.textContent = '未连接';
  }

  const btn = $('#btnToggleCollector');
  if (btn) btn.textContent = state.collectorPaused ? '恢复采集' : '暂停采集';

  // AI 额度提示
  const u = h.summarizer?.usage;
  const badge = $('#aiUsage');
  if (badge && u) {
    if (u.exhausted) {
      badge.textContent = `AI 额度已用完 ${u.used}/${u.limit}`;
      badge.className = 'usage-badge exhausted';
      badge.title = '今日免费模型额度已用完，明天自动重置。可在设置里填入自己的 API Key。';
      badge.hidden = false;
    } else if (u.remaining <= 10) {
      badge.textContent = `AI 剩余 ${u.remaining} 次`;
      badge.className = 'usage-badge low';
      badge.title = `今日已用 ${u.used}/${u.limit} 次`;
      badge.hidden = false;
    } else {
      badge.hidden = true;
    }
  }
}

/* ---------------- 视图标题 ---------------- */
const VIEWS = {
  inbox: { title: '全部消息', sub: '所有找我的人' },
  at: { title: '群里 @我', sub: '群聊中被人点名' },
  dm: { title: '私聊我', sub: '一对一找我的人' },
  tasks: { title: '任务看板', sub: 'AI 提取的待办' },
  high: { title: '高优先级', sub: '需要立刻处理' },
  starred: { title: '我标星的', sub: '重点关注' },
  out: { title: '我发出的', sub: '我答应别人的事，别忘' },
};

function updateViewHead() {
  const v = VIEWS[state.view] || VIEWS.inbox;
  $('#viewTitle').textContent = v.title;
  if (state.view === 'tasks') {
    // 看板按事项归并：显示「N 个事项」而不是原始消息条数
    const topics = state.topicCount;
    const raw = state.tasks?.length ?? 0;
    $('#viewSub').textContent = topics
      ? `${v.sub} · ${topics} 个事项（归并自 ${raw} 条消息）`
      : `${v.sub} · ${raw} 条`;
    return;
  }
  const n = state.total;
  $('#viewSub').textContent = `${v.sub} · ${n} 条`;
}

function syncNav() {
  $$('.nav-item[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === state.view));
  const seg = $('#kindSeg');
  seg.hidden = !['inbox', 'starred', 'high'].includes(state.view);
  $$('#kindSeg button').forEach((b) => b.classList.toggle('active', b.dataset.kind === state.kind));

  // 新建任务按钮只在任务看板显示
  const btnNew = $('#btnNewTask');
  if (btnNew) btnNew.hidden = state.view !== 'tasks';
  // 排序下拉在任务看板无意义
  const sortSel = $('#sortSelect');
  if (sortSel) sortSel.hidden = state.view === 'tasks';
}

/* ---------------- 操作 ---------------- */
async function toggleStar(id, starred) {
  try {
    await api(`/api/messages/${encodeURIComponent(id)}/star`, {
      method: 'POST',
      body: JSON.stringify({ starred }),
    });
    for (const list of [state.items, state.tasks]) {
      const m = list.find((x) => x.id === id);
      if (m) m.starred = starred;
    }
    if (state.view === 'tasks') renderTasks();
    else render();
    loadStats();
  } catch (e) {
    toast('操作失败: ' + e.message, 'err');
  }
}

async function archiveMsg(id) {
  try {
    await api(`/api/messages/${encodeURIComponent(id)}/archive`, {
      method: 'POST',
      body: JSON.stringify({ archived: true }),
    });
    state.items = state.items.filter((x) => x.id !== id);
    // 归档后游标同步回退，避免"加载更多"重复取同一条
    state.offset = Math.max(0, state.offset - 1);
    state.total = Math.max(0, state.total - 1);
    render();
    loadStats();
    toast('已归档', 'ok');
  } catch (e) {
    toast('归档失败: ' + e.message, 'err');
  }
}

function showDetail(m) {
  if (!m) return;
  const s = m.summary || {};
  const blocks = [];

  blocks.push(`<div class="detail-block"><div class="detail-label">发送人</div>
    <div class="detail-content">${esc(m.sender || '未知')} · ${m.kind === 'at' ? '群「' + esc(m.conversationName || '') + '」@我' : '私聊'}</div></div>`);

  blocks.push(`<div class="detail-block"><div class="detail-label">时间</div>
    <div class="detail-content">${fmtFull(m.eventTime)}</div></div>`);

  blocks.push(`<div class="detail-block"><div class="detail-label">原始消息</div>
    <div class="detail-content">${esc(m.content)}</div></div>`);

  if (s.status === 'done') {
    const brief = (s.brief || '').trim() || [s.who && s.who !== '未知' ? s.who : '', s.intent || s.task || ''].filter(Boolean).join('：');
    blocks.push(`<div class="detail-block"><div class="detail-label">AI 总结</div>
      <div class="detail-content">${esc(brief)}</div></div>`);
    blocks.push(`<div class="detail-block"><div class="detail-label">分析</div>
      <div class="detail-content">优先级：${esc(s.priority || '-')}
类型：${esc(s.category || '-')}
截止：${esc(s.due || '未提及')}
情绪：${esc(s.sentiment || '-')}
模型：${esc(s.model || '-')}</div></div>`);
  } else {
    blocks.push(`<div class="detail-block"><div class="detail-label">AI 总结</div>
      <div class="detail-content">状态：${esc(s.status || 'pending')}${s.error ? '\n' + esc(s.error) : ''}</div></div>`);
  }

  // 直接回复钉钉（自发消息无需回复）
  if (m.kind !== 'out') blocks.push(replySectionHtml(m.id));

  $('#modalTitle').textContent = `${m.sender || '消息'} · 详情`;
  $('#modalBody').innerHTML = blocks.join('');
  bindReply(m.id);
  $('#modalMask').hidden = false;
}

/** 详情弹窗里的「回复钉钉」输入区 */
function replySectionHtml(id) {
  return `<div class="detail-block reply-block" data-reply-id="${esc(id)}">
    <div class="detail-label">回复到钉钉</div>
    <div class="detail-content">
      <textarea class="reply-input" id="replyInput" rows="3" placeholder="输入回复内容，将以此刻的钉钉账号发回原会话…"></textarea>
      <div class="reply-actions"><button class="btn primary" id="btnSendReply">发送回复</button></div>
    </div>
  </div>`;
}

function bindReply(id) {
  const btn = $('#btnSendReply');
  const input = $('#replyInput');
  if (!btn || !input) return;
  btn.onclick = async () => {
    const text = input.value.trim();
    if (!text) { toast('先写点回复内容', 'warn'); return; }
    if (!confirm('确认把这条回复发送到钉钉原会话？')) return;
    btn.disabled = true;
    btn.textContent = '发送中…';
    try {
      const r = await api('/api/reply', { method: 'POST', body: JSON.stringify({ id, text }) });
      if (!r.ok) throw new Error(r.error || '发送失败');
      input.value = '';
      toast('已回复到钉钉', 'ok');
    } catch (e) {
      toast('回复失败: ' + e.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '发送回复';
    }
  };
}

/* ---------------- 设置 ---------------- */
async function openSettings() {
  try {
    state.config = await api('/api/config');
  } catch (e) {
    toast('读取配置失败: ' + e.message, 'err');
    return;
  }
  renderSettings();
  $('#drawerMask').hidden = false;
  $('#drawer').hidden = false;
}

function sw(key, label, hint, checked) {
  return `<div class="switch-row">
    <div><div class="switch-label">${label}</div>${hint ? `<div class="switch-hint">${hint}</div>` : ''}</div>
    <label class="switch"><input type="checkbox" data-key="${key}" ${checked ? 'checked' : ''}><span class="track"></span></label>
  </div>`;
}

function renderSettings() {
  const c = state.config;
  const body = $('#drawerBody');

  body.innerHTML = `
    <div class="form-section">
      <div class="form-section-title">采集</div>
      ${sw('collector.enabled', '启用采集', '总开关', c.collector.enabled)}
      ${sw('collector.watchAtMe', '监听群里 @我', '', c.collector.watchAtMe)}
      ${sw('collector.watchDirect', '监听私聊消息', '', c.collector.watchDirect)}
      ${sw('collector.autoRestart', '断线自动重连', '', c.collector.autoRestart)}
      <div class="field">
        <label>dws 路径（留空自动探测）</label>
        <input type="text" data-key="collector.dwsPath" value="${esc(c.collector.dwsPath || '')}" placeholder="自动探测">
        <div class="hint">当前: ${esc(state.health?.dwsPath || '未找到')}</div>
      </div>
      <div class="field-row">
        <div class="field">
          <label>启动时补拉（小时）</label>
          <input type="number" data-key="collector.backfillHours" value="${c.collector.backfillHours}" min="1" max="720">
        </div>
        <div class="field">
          <label>定时补拉（分钟，0=关）</label>
          <input type="number" data-key="collector.backfillIntervalMin" value="${c.collector.backfillIntervalMin}" min="0" max="1440">
        </div>
      </div>
    </div>

    <div class="form-section">
      <div class="form-section-title">AI 通道</div>
      ${sw('summarizer.enabled', '启用 AI 总结', '', c.summarizer.enabled)}

      <div class="ai-inline-note">
        <b>✓ 书生·端砚（内置）</b> —— 已自带可用，无需配置<br>
        <span class="muted">模型：${esc(c.summarizer.intern?.model || 'deepseek-v4.1-flash-1017')}，开箱即用</span>
      </div>

      <div class="field">
        <label>百川智能 API Keys（逗号分隔，可选）</label>
        <input type="password" data-key="summarizer.baichuan.apiKeys" value="${esc((c.summarizer.baichuan?.apiKeys || []).join(','))}" placeholder="sk-xxx，多把用逗号分隔">
        <div class="hint">国内直连，无需翻墙。模型 ${esc(c.summarizer.baichuan?.model || 'Baichuan4-Turbo')}。获取地址：百川智能工作台 → 密钥管理 → API 密钥管理</div>
      </div>

      <div class="field">
        <label>豆包 API Key（火山引擎方舟，可选）</label>
        <input type="password" data-key="summarizer.doubao.apiKey" value="${esc(c.summarizer.doubao?.apiKey || '')}" placeholder="留空则不用">
        <div class="hint">获取地址：console.volcengine.com/ark → API Key 管理</div>
      </div>
      <div class="field">
        <label>豆包推理接入点 ID</label>
        <input type="text" data-key="summarizer.doubao.model" value="${esc(c.summarizer.doubao?.model || '')}" placeholder="ep-2024xxxx-xxxxx，填了 Key 才需要">
      </div>

      <div class="field">
        <label>DeepSeek API Key（可选）</label>
        <input type="password" data-key="summarizer.deepseek.apiKey" value="${esc(c.summarizer.deepseek?.apiKey || '')}" placeholder="留空则不用">
        <div class="hint">
          获取地址：<a href="https://platform.deepseek.com/api_keys" target="_blank" style="color:var(--brand)">platform.deepseek.com</a>
        </div>
      </div>

      <div class="field">
        <label>阿里云百炼（千问）API Key（可选）</label>
        <input type="password" data-key="summarizer.bailian.apiKey" value="${esc(c.summarizer.bailian?.apiKey || '')}" placeholder="留空则不用">
        <div class="hint">每账号 100 万 Token 免费，获取地址：dashscope.console.aliyun.com</div>
      </div>

      <div class="field">
        <label>网络代理（公司网络受限时填写）</label>
        <input type="text" data-key="summarizer.proxy" value="${esc(c.summarizer.proxy || '')}" placeholder="如 http://192.168.11.239:808">
        <div class="hint">留空 = 直连。填好后先点下面的「测试代理」确认通不通。</div>
      </div>
      <div style="display:flex;gap:8px;margin-bottom:10px">
        <button class="ghost-btn" id="btnTestProxy" style="flex:1">测试代理</button>
        <button class="ghost-btn" id="btnTestAI" style="flex:1">测试 AI 连接</button>
      </div>
      <div id="proxyTestResult" style="font-size:12px;line-height:1.7;margin-bottom:8px"></div>
      <div id="aiTestResult" style="font-size:12px;line-height:1.7"></div>
    </div>

    <div class="form-section">
      <div class="form-section-title">过滤规则</div>
      <div class="field">
        <label>忽略的发送人（逗号分隔）</label>
        <input type="text" data-key="filters.ignoreSenders" value="${esc((c.filters.ignoreSenders || []).join(','))}">
      </div>
      <div class="field">
        <label>忽略的群/会话（逗号分隔）</label>
        <input type="text" data-key="filters.ignoreConversations" value="${esc((c.filters.ignoreConversations || []).join(','))}">
      </div>
      <div class="field">
        <label>忽略的关键词（逗号分隔）</label>
        <input type="text" data-key="filters.ignoreKeywords" value="${esc((c.filters.ignoreKeywords || []).join(','))}">
        <div class="hint">含这些词的消息不采集，例如：打卡,签到,系统通知</div>
      </div>
      <div class="field">
        <label>只采集含这些关键词的消息（逗号分隔，留空=不限）</label>
        <input type="text" data-key="filters.includeKeywords" value="${esc((c.filters.includeKeywords || []).join(','))}">
        <div class="hint">填了之后，只有包含任一关键词的消息才会被采集，例如：需求,截止,帮忙,交付</div>
      </div>
      <div class="field">
        <label>最短消息长度</label>
        <input type="number" data-key="filters.minContentLength" value="${c.filters.minContentLength}" min="0">
      </div>
    </div>

    <div class="form-section">
      <div class="form-section-title">日报归类</div>
      <div class="field">
        <label>归类方式</label>
        <select data-key="report.groupBy">
          <option value="category" ${(c.report?.groupBy || 'category') === 'category' ? 'selected' : ''}>按工作类别（视频/翻译/素材…）</option>
          <option value="person" ${c.report?.groupBy === 'person' ? 'selected' : ''}>按对接人（谁提的需求）</option>
        </select>
        <div class="hint">决定日报里 1. 2. 3. 怎么分组。私聊 💬、群@ 📣 会分别标注，不会混在一起。</div>
      </div>
      <div class="field">
        <label>自动生成日报</label>
        <select data-key="report.autoDaily">
          <option value="true" ${c.report?.autoDaily !== false ? 'selected' : ''}>开启</option>
          <option value="false" ${c.report?.autoDaily === false ? 'selected' : ''}>关闭</option>
        </select>
      </div>
    </div>

    <div class="form-section">
      <div class="form-section-title">在线升级</div>
      <div class="field">
        <label>启动时自动检查更新</label>
        <select data-key="updates.autoCheck">
          <option value="true" ${c.updates?.autoCheck !== false ? 'selected' : ''}>开启</option>
          <option value="false" ${c.updates?.autoCheck === false ? 'selected' : ''}>关闭</option>
        </select>
        <div class="hint">开启后启动 8 秒自动检查，发现新版本会弹出升级提示。</div>
      </div>
      <div class="field">
        <label>更新源</label>
        <select data-key="updates.source">
          <option value="github" ${(c.updates?.source || 'github') === 'github' ? 'selected' : ''}>GitHub Releases（推荐）</option>
          <option value="manifest" ${c.updates?.source === 'manifest' ? 'selected' : ''}>自定义清单 URL</option>
        </select>
        <div class="hint">GitHub：把安装包作为 Release 资源发布，客户端即可收到推送。自定义：自己托管一个 JSON 清单。</div>
      </div>
      <div class="field">
        <label>GitHub 仓库（owner/repo）</label>
        <input type="text" data-key="updates.repo" value="${esc(c.updates?.repo || '')}" placeholder="如 yourname/dingtalk-workbench">
        <div class="hint">例如 zhangsan/dingtalk-workbench，发布 Release 后会自动检查该仓库的最新版。</div>
      </div>
      <div class="field">
        <label>自定义清单 URL（source=manifest 时填写）</label>
        <input type="text" data-key="updates.manifestUrl" value="${esc(c.updates?.manifestUrl || '')}" placeholder="https://…/update.json">
      </div>
      <div class="field">
        <label>检查间隔（分钟）</label>
        <input type="number" data-key="updates.checkIntervalMin" value="${c.updates?.checkIntervalMin ?? 120}" min="5">
      </div>
    </div>

    <div class="form-section">
      <div class="form-section-title">界面</div>
      <div class="field">
        <label>标题</label>
        <input type="text" data-key="ui.title" value="${esc(c.ui.title)}">
      </div>
      <div class="field">
        <label>主题</label>
        <select data-key="ui.theme">
          <option value="auto" ${c.ui.theme === 'auto' ? 'selected' : ''}>跟随系统</option>
          <option value="light" ${c.ui.theme === 'light' ? 'selected' : ''}>浅色</option>
          <option value="dark" ${c.ui.theme === 'dark' ? 'selected' : ''}>深色</option>
        </select>
      </div>
      ${sw('ui.desktopNotify', '新消息桌面通知', '', c.ui.desktopNotify)}
    </div>
  `;
}

function collectSettings() {
  const patch = { collector: {}, summarizer: {}, filters: {}, ui: {}, updates: {}, report: {} };
  $$('#drawerBody [data-key]').forEach((el) => {
    const key = el.dataset.key;
    const parts = key.split('.'); // 支持 a.b.c 三级
    let v;
    if (el.type === 'checkbox') v = el.checked;
    else if (el.type === 'number') v = Number(el.value);
    else v = el.value;

    const field = parts[parts.length - 1];
    if (['ignoreSenders', 'ignoreConversations', 'ignoreKeywords', 'includeKeywords', 'fallbackModels', 'apiKeys'].includes(field)) {
      v = String(v).split(',').map((x) => x.trim()).filter(Boolean);
    }
    // 布尔型 select（"true"/"false" 字符串）转成真正的布尔值
    if (key === 'updates.autoCheck' || key === 'report.autoDaily') v = v === true || v === 'true';

    // 逐层构建嵌套对象
    let node = patch;
    for (let i = 0; i < parts.length - 1; i++) {
      const k = parts[i];
      if (!node[k] || typeof node[k] !== 'object') node[k] = {};
      node = node[k];
    }
    node[field] = v;
  });
  return patch;
}

async function saveSettings() {
  try {
    const patch = collectSettings();
    await api('/api/config', { method: 'PUT', body: JSON.stringify(patch) });
    toast('设置已保存，部分改动需重启采集生效', 'ok');
    $('#drawer').hidden = true;
    $('#drawerMask').hidden = true;

    // 立即生效：标题 / 主题 / 通知开关
    state.config = { ...state.config, ...patch };
    if (patch.ui?.title) {
      document.title = patch.ui.title;
      $('#appTitle').textContent = patch.ui.title;
    }
    applyTheme();
    notifyEnabled = patch.ui?.desktopNotify !== false;
    loadHealth();
  } catch (e) {
    toast('保存失败: ' + e.message, 'err');
  }
}

/* ---------------- SSE ---------------- */
function connectSSE() {
  if (state.es) state.es.close();
  const es = new EventSource(API + '/api/stream');
  state.es = es;

  es.addEventListener('hello', () => {
    state.sseOk = true;
  });

  es.addEventListener('message', (e) => {
    try {
      const d = JSON.parse(e.data);
      if (d.skipped) return;
      state.newIds.add(d.id);
      setTimeout(() => state.newIds.delete(d.id), 3000);
      loadMessages();
      loadStats();
      notifyNew(d);
    } catch {}
  });

  es.addEventListener('summary', () => {
    loadMessages();
    loadStats();
  });

  es.addEventListener('stats', (e) => {
    try {
      state.stats = JSON.parse(e.data);
      renderStats();
    } catch {}
  });

  es.addEventListener('reminder', (e) => {
    try {
      const d = JSON.parse(e.data);
      if (!notifyEnabled) return;
      if (!('Notification' in window) || Notification.permission !== 'granted') return;
      const icon = d.type === 'due' ? '⏰' : '🔥';
      const n = new Notification(`${icon} ${d.type === 'due' ? '任务即将截止' : '高优先级任务'}`, {
        body: String(d.message || d.title || '').slice(0, 160),
        tag: 'reminder-' + d.id + '-' + d.type,
        silent: false,
      });
      n.onclick = () => { window.focus(); if (d.type) { state.view = 'high'; loadMessages(); syncNav(); } };
      toast(d.message || '', 'warn');
    } catch {}
  });

  es.addEventListener('update-available', (e) => {
    try {
      const d = JSON.parse(e.data);
      showUpdateToast(d);
    } catch {}
  });

  es.addEventListener('update-progress', (e) => {
    try {
      const d = JSON.parse(e.data);
      if (d.phase === 'downloading') {
        updateDownloadToast(d.percent);
        updateProgressEl && (updateProgressEl.textContent = `下载中 ${d.percent}%`);
      } else if (d.phase === 'installing') {
        updateProgressEl && (updateProgressEl.textContent = '正在安装，稍后自动重启…');
      }
    } catch {}
  });

  es.onerror = () => {
    state.sseOk = false;
    try {
      es.close();
    } catch {}
    // 防止并发重连：同一时间只允许一个重连定时器
    if (sseTimer) return;
    sseTimer = setTimeout(() => {
      sseTimer = null;
      connectSSE();
    }, 4000);
  };
}

let notifyEnabled = true;
function notifyNew(d) {
  if (!notifyEnabled) return;
  if (!('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;
  try {
    const n = new Notification(`${d.sender || '有人'} 找你`, {
      body: String(d.content || '').slice(0, 120),
      tag: d.id,
      silent: false,
    });
    n.onclick = () => window.focus();
  } catch {}
}

/* ---------------- 事件绑定 ---------------- */
function bindUI() {
  // 导航
  $$('.nav-item[data-view]').forEach((btn) => {
    btn.onclick = () => {
      state.view = btn.dataset.view;
      state.kind = '';
      state.search = '';
      $('#searchInput').value = '';
      syncNav();
      // 窄屏下切换视图后自动收起侧栏
      $('#sidebar').classList.remove('open');
      $('#sideMask').hidden = true;
      if (state.view === 'tasks') renderTasks();
      else loadMessages();
    };
  });

  // 类型分段
  $$('#kindSeg button').forEach((btn) => {
    btn.onclick = () => {
      state.kind = btn.dataset.kind;
      syncNav();
      loadMessages();
    };
  });

  // 排序
  $('#sortSelect').onchange = (e) => {
    state.sort = e.target.value;
    render();
  };

  // 搜索
  let searchTimer = null;
  $('#searchInput').oninput = (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.search = e.target.value.trim();
      loadMessages();
    }, 320);
  };

  // 快捷键
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'TEXTAREA') {
      e.preventDefault();
      $('#searchInput').focus();
    }
    if (e.key === 'Escape') {
      $('#searchInput').blur();
      $('#drawer').hidden = true;
      $('#drawerMask').hidden = true;
      $('#modalMask').hidden = true;
      closePanel();
    }
    // n = 新建任务
    if (e.key === 'n' && !e.ctrlKey && !e.metaKey &&
        document.activeElement.tagName !== 'INPUT' &&
        document.activeElement.tagName !== 'TEXTAREA') {
      if (state.view === 'tasks') {
        e.preventDefault();
        openNewTask();
      }
    }
  });

  $('#btnRefresh').onclick = async () => {
    await Promise.all([loadMessages(), loadStats(), loadHealth()]);
    toast('已刷新');
  };

  // 窄屏侧栏抽屉
  const sidebar = $('#sidebar');
  const sideMask = $('#sideMask');
  const closeSide = () => {
    sidebar.classList.remove('open');
    sideMask.hidden = true;
  };
  $('#btnMenu').onclick = () => {
    const open = sidebar.classList.toggle('open');
    sideMask.hidden = !open;
  };
  sideMask.onclick = closeSide;

  $('#btnSettings').onclick = openSettings;
  $('#btnCloseDrawer').onclick = () => {
    $('#drawer').hidden = true;
    $('#drawerMask').hidden = true;
  };
  $('#drawerMask').onclick = () => {
    $('#drawer').hidden = true;
    $('#drawerMask').hidden = true;
  };
  $('#btnSaveConfig').onclick = saveSettings;

  // 测试代理
  document.addEventListener('click', async (e) => {
    if (e.target.id !== 'btnTestProxy') return;
    const btn = e.target;
    const box = $('#proxyTestResult');
    const input = $('[data-key="summarizer.proxy"]');
    const proxyVal = input ? input.value.trim() : '';

    btn.disabled = true;
    btn.textContent = '测试中…';
    box.innerHTML = '<span class="spinner"></span> 正在测试代理…';

    try {
      const r = await api('/api/ai/test-proxy', {
        method: 'POST',
        body: JSON.stringify({ proxy: proxyVal }),
      });

      const rows = (r.results || [])
        .map((x) => {
          const target = String(x.target || '').replace(/^https?:\/\//, '').split('/')[0];
          if (x.ok) {
            return `<li style="color:var(--low)">✓ ${esc(target)} — 可达 (${x.ms}ms, HTTP ${x.status})</li>`;
          }
          return `<li style="color:var(--high)">✗ ${esc(target)} — ${esc(x.error || '不可达')}</li>`;
        })
        .join('');

      const modeLabel = r.mode === 'direct' ? '直连模式' : `代理 ${esc(proxyVal || '(空)')}`;

      if (r.ok) {
        box.innerHTML = `<div style="color:var(--low);font-weight:600">✓ ${esc(r.note)}</div>
          <div style="color:var(--text-2);margin:4px 0">${modeLabel}</div>
          ${rows ? `<ul style="margin:4px 0 0 16px">${rows}</ul>` : ''}
          ${r.hint ? `<div style="color:var(--text-3);margin-top:6px">${esc(r.hint)}</div>` : ''}`;
      } else {
        box.innerHTML = `<div style="color:var(--high);font-weight:600">✗ ${esc(r.note)}</div>
          <div style="color:var(--text-2);margin:4px 0">${modeLabel}</div>
          ${r.tcp ? `<div style="color:var(--text-3)">TCP ${esc(r.tcp.host)}:${r.tcp.port} — ${r.tcp.ok ? '可连' : '连不上'}${r.tcp.ms ? ` (${r.tcp.ms}ms)` : ''}</div>` : ''}
          ${rows ? `<ul style="margin:4px 0 0 16px">${rows}</ul>` : ''}
          ${r.hint ? `<div style="color:var(--high);margin-top:6px">${esc(r.hint)}</div>` : ''}`;
      }
    } catch (err) {
      box.innerHTML = `<div style="color:var(--high)">测试失败：${esc(err.message)}</div>`;
    } finally {
      btn.disabled = false;
      btn.textContent = '测试代理';
    }
  });

  // 测试 AI 连接
  document.addEventListener('click', async (e) => {
    if (e.target.id !== 'btnTestAI') return;
    const btn = e.target;
    const box = $('#aiTestResult');
    btn.disabled = true;
    btn.textContent = '测试中…';
    box.innerHTML = '<span class="spinner"></span> 正在测试…';
    try {
      const r = await api('/api/ai/test', { method: 'POST', body: '{}' });
      const rows = (r.results || [])
        .map((x) => {
          if (x.ok) {
            return `<li style="color:var(--low)">✓ <b>${esc(x.channel)}</b> — 可用（${esc(x.model || '')}）</li>`;
          }
          if (x.skipped === 'no_key') {
            return `<li style="color:var(--text-3)">○ <b>${esc(x.channel)}</b> — 未配置 Key</li>`;
          }
          if (x.skipped === 'disabled') {
            return `<li style="color:var(--text-3)">○ <b>${esc(x.channel)}</b> — 已禁用</li>`;
          }
          return `<li style="color:var(--high)">✗ <b>${esc(x.channel)}</b> — ${esc(x.error || '')}</li>`;
        })
        .join('');

      if (r.ok) {
        box.innerHTML = `<div style="color:var(--low);font-weight:600">✓ 连接成功</div>
          <div style="color:var(--text-2);margin:6px 0">当前使用：${esc(r.channel)}（${esc(r.model || '')}）</div>
          <ul style="margin:6px 0 0 16px;line-height:1.9">${rows}</ul>`;
      } else {
        const title = r.needKey ? '还没填 API Key' : '云端通道都连不上';
        const tips = r.needKey
          ? `请在上面填入以下任意一个即可：<br>
             · <b>豆包</b>：Key + 推理接入点 ID<br>
             · <b>DeepSeek</b>：Key（推荐，最便宜）<br>
             · <b>千问</b>：Key（有免费额度）`
          : `排查顺序：<br>
             1. 先点上面的「测试代理」，确认网络通<br>
             2. 检查 Key 是否复制完整<br>
             3. 看下面各通道的具体报错`;

        box.innerHTML = `<div style="color:var(--high);font-weight:600">✗ ${esc(title)}</div>
          <div style="color:var(--text-2);margin:4px 0">${esc(r.error || '')}</div>
          <ul style="margin:6px 0 0 16px;line-height:1.9">${rows}</ul>
          <div style="color:var(--text-3);margin-top:8px;line-height:1.8">${tips}</div>`;
      }
    } catch (err) {
      box.innerHTML = `<div style="color:var(--high)">测试失败：${esc(err.message)}</div>`;
    } finally {
      btn.disabled = false;
      btn.textContent = '测试 AI 连接';
    }
  });
  $('#btnResetConfig').onclick = async () => {
    if (!confirm('恢复默认设置？当前自定义将被清除。')) return;
    if (!state.config?._defaults) {
      toast('默认配置不可用', 'err');
      return;
    }
    try {
      await api('/api/config', { method: 'PUT', body: JSON.stringify(state.config._defaults) });
      toast('已恢复默认', 'ok');
      openSettings();
    } catch (e) {
      toast('失败: ' + e.message, 'err');
    }
  };

  $('#btnCloseModal').onclick = () => ($('#modalMask').hidden = true);
  $('#modalMask').onclick = (e) => {
    if (e.target.id === 'modalMask') $('#modalMask').hidden = true;
  };

  // 新建任务
  $('#btnNewTask').onclick = openNewTask;

  // 登录
  $('#btnCloseLogin').onclick = () => {
    $('#loginMask').hidden = true;
    clearTimeout(loginPollTimer);
  };
  $('#btnLoginFromBanner').onclick = openLogin;
  $('#btnRecheckLogin').onclick = async () => {
    const btn = $('#btnRecheckLogin');
    btn.disabled = true;
    btn.textContent = '检测中…';
    try {
      // 强制刷新，绕过缓存
      const r = await api('/api/login/status?force=1');
      state.health = { ...(state.health || {}), login: r };
      renderHealth();
      if (r.ok) {
        toast(`已登录：${r.info?.userName || ''}`, 'ok');
        loadMessages();
        loadStats();
      } else {
        toast(r.reason === 'check_failed' ? '检测失败，请稍后重试' : '确实未登录', 'err');
      }
    } catch (e) {
      toast('检测失败: ' + e.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '重新检测';
    }
  };

  // 日志 / 日报面板
  $('#btnOpenLog').onclick = () => {
    $('#sidebar').classList.remove('open');
    $('#sideMask').hidden = true;
    openPanel('log');
  };
  $('#btnOpenReport').onclick = () => {
    $('#sidebar').classList.remove('open');
    $('#sideMask').hidden = true;

    const wasOpen = !$('#panelDrawer').hidden && $('#panelDrawer').dataset.panel === 'report';
    if (reportDirty && wasOpen) {
      // 面板已经开着且有未保存修改：不要静默丢弃，也不重置到今天
      return;
    }
    // 从侧栏重新进入时回到今天，避免上次停留的旧日期让人困惑
    reportDay = todayStr();
    reportDirty = false;
    openPanel('report');
  };
  $('#btnOpenWeekly').onclick = () => {
    $('#sidebar').classList.remove('open');
    $('#sideMask').hidden = true;
    const wasOpen = !$('#panelDrawer').hidden && $('#panelDrawer').dataset.panel === 'weekly';
    if (weeklyDirty && wasOpen) return;
    weeklyDay = todayStr();
    weeklyDirty = false;
    openPanel('weekly');
  };
  $('#btnExportCsv').onclick = () => {
    $('#sidebar').classList.remove('open');
    $('#sideMask').hidden = true;
    const days = prompt('导出最近多少天的数据？(1-3650)', '30');
    if (days === null) return;
    const n = Math.max(1, Math.min(3650, parseInt(days, 10) || 30));
    const kind = prompt('导出哪类消息？(all=全部 / at=群@我 / dm=私聊 / out=我发出的)', 'all');
    if (kind === null) return;
    const k = ['at', 'dm', 'out'].includes(kind.trim()) ? `&kind=${kind.trim()}` : '';
    // 用隐藏 iframe 触发浏览器下载（同源，带 Cookie）
    const a = document.createElement('a');
    a.href = `/api/export/csv?days=${n}${k}`;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast('正在导出 CSV…', 'ok');
  };
  $('#btnCheckUpdate').onclick = async () => {
    const btn = $('#btnCheckUpdate');
    if (btn.dataset.busy) return;
    btn.dataset.busy = '1';
    toast('正在检查更新…', '');
    try {
      const r = await api('/api/update/check?force=1');
      if (r.error) {
        toast('检查失败: ' + r.error, 'err');
      } else if (r.available) {
        showUpdateToast(r);
      } else {
        toast(`已是最新版本 v${r.current || r.version || '?'}`, 'ok');
      }
    } catch (e) {
      toast('检查失败: ' + e.message, 'err');
    } finally {
      delete btn.dataset.busy;
    }
  };

  $('#btnClosePanel').onclick = requestClosePanel;
  $('#panelMask').onclick = requestClosePanel;

  $('#btnLoadMore').onclick = () => loadMessages({ append: true });

  const doBackfill = async () => {
    try {
      await api('/api/backfill', { method: 'POST', body: JSON.stringify({ hours: 72 }) });
      toast('已开始补拉历史消息，稍等片刻…', 'ok');
      setTimeout(() => {
        loadMessages();
        loadStats();
      }, 6000);
    } catch (e) {
      toast('补拉失败: ' + e.message, 'err');
    }
  };
  $('#btnBackfill').onclick = doBackfill;
  $('#btnEmptyBackfill').onclick = doBackfill;

  $('#btnToggleCollector').onclick = async () => {
    try {
      if (state.collectorPaused) {
        await api('/api/collector/start', { method: 'POST' });
        state.collectorPaused = false;
        toast('已恢复采集', 'ok');
      } else {
        await api('/api/collector/stop', { method: 'POST' });
        state.collectorPaused = true;
        toast('已暂停采集');
      }
      loadHealth();
    } catch (e) {
      toast('操作失败: ' + e.message, 'err');
    }
  };
}

/* ---------------- 主题 ---------------- */
function applyTheme() {
  const t = state.config?.ui?.theme || 'auto';
  const dark =
    t === 'dark' ||
    (t === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

/* ---------------- 启动 ---------------- */
async function boot() {
  try {
    state.config = await api('/api/config');
    if (state.config?.ui?.title) {
      document.title = state.config.ui.title;
      $('#appTitle').textContent = state.config.ui.title;
    }
    applyTheme();
    notifyEnabled = state.config?.ui?.desktopNotify !== false;
    if (state.config?.ui?.desktopNotify && 'Notification' in window && Notification.permission === 'default') {
      setTimeout(() => Notification.requestPermission().catch(() => {}), 3000);
    }
  } catch {}

  bindUI();
  syncNav();
  connectSSE();

  await Promise.all([loadMessages(), loadStats(), loadHealth()]);

  // 兜底轮询
  const poll = state.config?.ui?.pollMs || 15000;
  setInterval(() => {
    if (!state.sseOk) {
      loadMessages();
      loadStats();
    }
    loadHealth();
  }, poll);

  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
}

boot();
