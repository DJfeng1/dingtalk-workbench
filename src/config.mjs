/**
 * 配置管理：读取 / 深度合并 / 写回 config.json
 * 所有可自定义项集中在这里，用户改 config.json 即可生效（无需改代码）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

export const PATHS = {
  root: ROOT,
  data: path.join(ROOT, 'data'),
  public: path.join(ROOT, 'public'),
  config: path.join(ROOT, 'config.json'),
  logs: path.join(ROOT, 'data', 'logs'),
  db: path.join(ROOT, 'data', 'workbench.db'),
};

/**
 * dws CLI 的候选路径（最后兜底用）
 *
 * 注意：不写死用户名和盘符。用当前用户的 HOME 动态拼接，
 * 这样换台机器（不同用户名、不同盘符）也能正确探测。
 */
function buildDwsCandidates() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const localApp = process.env.LOCALAPPDATA || '';
  if (!home) return [];

  const rel = [
    // WorkBuddy 内置
    ['.workbuddy', 'binaries', 'node', 'cli-connector-packages', 'node_modules', 'dingtalk-workspace-cli', 'vendor', 'dws.exe'],
    // 其他 AI 工具链自带的
    ['.mavis', 'tools', 'dws', '1.0.64', 'bin', 'dws.exe'],
    ['.minimax', 'tools', 'dws', '1.0.64', 'bin', 'dws.exe'],
    ['.qwenworkcn', 'bin', 'dws.cmd'],
    ['.trae-cn', 'plugins', 'trae-remote-official', 'dingtalk', '0.0.4', 'bin', 'dws.exe'],
  ];

  const out = rel.map((parts) => path.join(home, ...parts));

  // 版本号目录不确定时，用通配扫描补齐（不同版本装在不同目录）
  const wildcards = [
    { base: path.join(home, '.mavis', 'tools', 'dws'), exe: ['bin', 'dws.exe'] },
    { base: path.join(home, '.minimax', 'tools', 'dws'), exe: ['bin', 'dws.exe'] },
  ];
  for (const w of wildcards) {
    try {
      if (!fs.existsSync(w.base)) continue;
      for (const v of fs.readdirSync(w.base)) {
        const p = path.join(w.base, v, ...w.exe);
        if (fs.existsSync(p)) out.push(p);
      }
    } catch {}
  }

  if (localApp) {
    out.push(path.join(localApp, 'Programs', 'dws', 'dws.exe'));
  }
  return out;
}

export const DWS_CANDIDATES = buildDwsCandidates();

export const DEFAULT_CONFIG = {
  server: {
    port: 17653,
    host: '127.0.0.1',
  },

  // ---------- 采集 ----------
  collector: {
    enabled: true,
    // 监听群里 @我
    watchAtMe: true,
    // 监听别人跟我私聊
    watchDirect: true,
    // dws 可执行文件路径；留空自动探测
    dwsPath: '',
    // 子进程异常退出后自动重启
    autoRestart: true,
    restartDelayMs: 4000,
    // 启动时用历史接口补拉最近 N 小时的消息（防止关机期间漏消息）
    backfillOnStart: true,
    backfillHours: 72,
    // 定时补拉间隔（分钟），0 关闭
    backfillIntervalMin: 30,
  },

  // ---------- AI 总结 ----------
  summarizer: {
    enabled: true,
    // 通道优先级：从左到右依次尝试，前一个失败自动换下一个
    // rules = 本地规则引擎（零成本、零延迟、离线可用，消息少时够用）
    // 通道优先级（从左到右依次尝试，前一个失败自动换下一个）
    // intern    = 书生·端砚平台（内置 Key，含 deepseek/glm/kimi/qwen，★默认可用）
    // baichuan  = 百川智能（国内直连，新用户送 1000 万 tokens）
    // doubao    = 豆包（火山引擎方舟，国内直连）
    // deepseek  = DeepSeek 官方 API
    // bailian   = 阿里云百炼千问
    // openrouter= 国外聚合（需能访问境外）
    // rules     = 本地规则引擎（零成本兜底，永远可用）
    channels: ['intern', 'baichuan', 'doubao', 'deepseek', 'bailian', 'openrouter', 'rules'],

    // --- 书生·端砚平台（内置，开箱即用）---
    // Key 留空则自动从 DSH 凭据读取 INTERN_API_KEY
    intern: {
      apiKey: '',
      baseUrl: 'https://discovery-api.intern-ai.org.cn/v1',
      // 实测质量最好的模型
      model: 'deepseek-v4.1-flash-1017',
      // 备用模型（主模型失败时依次尝试）
      fallbackModels: ['glm-5.3', 'qwen3.8-27b'],
      timeoutMs: 90000,
    },

    // --- 百川智能（国内直连，新用户送 1000 万 tokens）---
    // Key 请在界面设置里填写，切勿写进源码或安装包
    baichuan: {
      apiKeys: [],
      baseUrl: 'https://api.baichuan-ai.com/v1',
      model: 'Baichuan4-Turbo',
      fallbackModels: ['Baichuan4-Air', 'Baichuan4'],
      timeoutMs: 60000,
    },

    // --- 网络代理（公司网络受限时填这里）---
    // 留空 = 直连；填了则所有 AI 请求走这个代理
    // 例：http://127.0.0.1:7890  或  http://192.168.11.239:808
    proxy: '',

    // --- 豆包 / 火山引擎方舟 ---
    doubao: {
      apiKey: '',
      // 方舟的 OpenAI 兼容端点
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      // 填你的推理接入点 ID（形如 ep-2024xxxx-xxxxx），或模型名
      model: '',
      timeoutMs: 90000,
    },

    // --- DeepSeek 官方 API ---
    deepseek: {
      apiKey: '',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      timeoutMs: 90000,
    },

    // --- 阿里云百炼（千问）---
    bailian: {
      apiKey: '',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-plus',
      timeoutMs: 60000,
    },

    // --- OpenRouter ---
    provider: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    // 留空则自动从 DSH 凭据读取 ROUTER_API_KEY
    apiKey: '',
    model: 'baidu/ernie-5.5-flash-preview:free',
    fallbackModels: [
      'nvidia/nemotron-3.5-lightning:free',
      'google/gemma-4-31b-it:free',
      'inclusionai/ling-3.2-flash:free',
    ],

    temperature: 0.2,
    maxTokens: 700,
    timeoutMs: 60000,
    // 并发总结数量（本地模型建议 1-2，避免显存爆掉）
    concurrency: 2,
    // 失败重试次数
    maxAttempts: 3,
    // AI 全部不可用时，是否用本地规则引擎兜底（推荐开）
    ruleFallback: true,
    // 追加到系统提示词的自定义要求（例如"用英文输出"）
    promptExtra: '',
    // 单条消息超过这个字数先截断再喂给模型
    maxInputChars: 3000,
  },

  // ---------- 媒体消息解析（图片/语音/文件）----------
  media: {
    // 是否启用媒体消息（关闭则只记占位文本）
    enabled: true,
    // 是否下载媒体资源到本地再解析（需要 dws 支持，默认关闭以省流量）
    download: false,
    // OCR 命令模板，用 {file} 代表本地文件路径；留空则只记占位描述
    // 例：python C:\tools\ocr.py {file}
    ocrCommand: '',
    // 语音转写命令模板，同 {file} 占位符
    sttCommand: '',
    // 识别文本最多保留多少字
    maxChars: 500,
  },

  // ---------- 任务提醒 ----------
  reminder: {
    // 是否启用桌面提醒
    enabled: true,
    // 截止前多少分钟提醒
    beforeDueMin: 30,
    // 检查间隔（毫秒）
    pollMs: 60000,
  },

  // ---------- 过滤 ----------
  filters: {
    // 忽略这些发送人（名字包含即忽略，不区分大小写）
    ignoreSenders: [],
    // 忽略这些会话（群名/私聊名包含即忽略）
    ignoreConversations: [],
    // 消息内容包含这些关键词就忽略（如 "签到"、"打卡"）
    ignoreKeywords: [],
    // 只保留这些关键词命中的消息（留空 = 不限制）
    includeKeywords: [],
    // 内容长度小于该值忽略（过滤 "ok"、"收到" 这类无信息量回复）
    minContentLength: 2,
  },

  // ---------- 日报 ----------
  report: {
    // 每天自动生成日报
    autoDaily: true,
    // 日报归类方式：category=按工作类别编号 / person=按对接人编号
    groupBy: 'category',
    // 触发时刻（24 小时制），默认下班 17:30
    dailyTime: { hour: 17, minute: 30 },
    // 每周自动生成周报（默认周五 18:00）
    autoWeekly: true,
    weeklyDay: 5, // 0=周日, 1=周一 ... 5=周五
    weeklyTime: { hour: 18, minute: 0 },
  },

  // ---------- 在线升级 ----------
  updates: {
    // 是否启用启动时自动检查更新
    autoCheck: true,
    // 检查间隔（分钟）
    checkIntervalMin: 120,
    // 更新源：github = GitHub Releases（推荐，发 Release 即推送）；manifest = 自定义 JSON
    source: 'github',
    // GitHub 仓库，形如 owner/repo（默认指向作者仓库，别人装上即可收到升级推送）
    repo: 'DJfeng1/dingtalk-workbench',
    // manifest 源地址（source=manifest 时用）
    manifestUrl: '',
    // 下载代理（留空则用 AI 通道的代理 / 系统代理）
    proxy: '',
  },

  // ---------- 界面 ----------
  ui: {
    title: '钉钉智能工作台',
    // auto | light | dark
    theme: 'auto',
    // 前端轮询兜底间隔（毫秒），SSE 断线时使用
    pollMs: 15000,
    // 新消息浏览器桌面通知
    desktopNotify: true,
    // 新消息提示音
    soundNotify: false,
    // 卡片默认展开总结详情
    expandByDefault: false,
    // 列表每页条数
    pageSize: 40,
    // 工作台主人名（用于提示词），用户可在设置里改
    ownerName: '我',
  },
};

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** 深度合并：用户配置覆盖默认值，数组整体替换 */
export function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return override === undefined ? base : override;
  }
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (isPlainObject(v) && isPlainObject(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** 从 DSH 凭据文件里兜底读取 OpenRouter key */
function readRouterKeyFromDsh() {
  try {
    const home = process.env.USERPROFILE || process.env.HOME || '';
    const p = path.join(home, '.dsh', '.credentials.yaml');
    if (!fs.existsSync(p)) return '';
    const raw = fs.readFileSync(p, 'utf8');
    const m = raw.match(/ROUTER_API_KEY:\s*(\S+)/);
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

let cached = null;

export function loadConfig({ force = false } = {}) {
  if (cached && !force) return cached;

  let userConfig = {};
  if (fs.existsSync(PATHS.config)) {
    try {
      userConfig = JSON.parse(fs.readFileSync(PATHS.config, 'utf8'));
    } catch (e) {
      console.warn(`[config] config.json 解析失败，使用默认配置: ${e.message}`);
    }
  }

  const cfg = deepMerge(DEFAULT_CONFIG, userConfig);

  // 自动补 key
  if (!cfg.summarizer.apiKey) {
    cfg.summarizer.apiKey =
      process.env.OPENROUTER_API_KEY || readRouterKeyFromDsh() || '';
  }

  cached = cfg;
  return cfg;
}

export function saveConfig(partial) {
  const current = loadConfig();
  const merged = deepMerge(current, partial);
  // 不把自动探测出来的 key 写回磁盘，避免明文扩散
  const toWrite = JSON.parse(JSON.stringify(merged));
  if (!partial?.summarizer?.apiKey) {
    toWrite.summarizer.apiKey = '';
  }
  fs.mkdirSync(path.dirname(PATHS.config), { recursive: true });
  fs.writeFileSync(PATHS.config, JSON.stringify(toWrite, null, 2), 'utf8');
  cached = merged;
  return merged;
}

/** 首次运行时把默认配置落盘，方便用户直接编辑 */
export function ensureConfigFile() {
  if (fs.existsSync(PATHS.config)) return false;
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  cfg.summarizer.apiKey = '';
  fs.mkdirSync(path.dirname(PATHS.config), { recursive: true });
  fs.writeFileSync(PATHS.config, JSON.stringify(cfg, null, 2), 'utf8');
  return true;
}

/**
 * 探测可用的 dws 可执行文件
 *
 * 注意：不假设安装盘符或固定路径。同事可能装在 C:/D:/E:，
 * 也可能是便携版、或系统里已有其他来源的 dws。按以下顺序探测：
 *   1. config.json 里显式配置的
 *   2. 环境变量 DWS_BIN
 *   3. 程序自身目录下的 runtime/dws.exe（安装包标准布局）
 *   4. 上级目录的 runtime/dws.exe（兼容 src/ 子目录调用）
 *   5. PATH 里的 dws
 *   6. 已知的其他工具链内置位置
 */
export function resolveDwsPath(cfg = loadConfig()) {
  // 1. 显式配置
  const explicit = cfg?.collector?.dwsPath?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  // 2. 环境变量
  const envBin = process.env.DWS_BIN;
  if (envBin && fs.existsSync(envBin)) return envBin;

  // 3/4. 相对程序目录的多个可能位置（覆盖安装版、便携版、开发目录）
  const bases = [PATHS.root, path.dirname(PATHS.root)];
  for (const base of bases) {
    for (const sub of [['runtime', 'dws.exe'], ['dws.exe'], ['vendor', 'dws.exe']]) {
      const p = path.join(base, ...sub);
      try {
        if (fs.existsSync(p)) return p;
      } catch {}
    }
  }

  // 5. PATH
  const pathExts = (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';');
  for (const dir of (process.env.PATH || '').split(';')) {
    if (!dir) continue;
    for (const ext of pathExts) {
      const p = path.join(dir, `dws${ext}`);
      try {
        if (fs.existsSync(p)) return p;
      } catch {}
    }
  }

  // 6. 已知的其他工具链位置（本机开发环境兜底）
  for (const c of DWS_CANDIDATES) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }

  return '';
}

export function ensureDirs() {
  for (const d of [PATHS.data, PATHS.logs, PATHS.public]) {
    fs.mkdirSync(d, { recursive: true });
  }
}
