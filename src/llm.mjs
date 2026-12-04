/**
 * LLM 统一调用层（多通道 + 自动切换 + 额度感知）
 *
 * 通道优先级（可在 config.json 的 summarizer.channels 里自定义顺序）：
 *   1. intern   —— 书生·端砚平台（内置 Key，含 deepseek/glm/qwen）
 *   2. baichuan —— 百川智能（国内直连）
 *   3. doubao   —— 豆包 / 火山引擎方舟
 *   4. deepseek —— DeepSeek 官方
 *   5. bailian  —— 阿里云百炼千问
 *   6. openrouter —— 国外聚合
 *   7. rules    —— 本地规则引擎（永远可用的兜底）
 *
 * 任一通道失败会自动尝试下一个；全部失败才降级到规则模板。
 */
import { loadConfig, PATHS } from './config.mjs';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { analyzeByRules } from './rules.mjs';

/**
 * 带代理的 HTTPS 请求（零依赖实现）
 *
 * Node 原生 fetch 不支持 proxy 参数，而项目要求零依赖（不能装 undici）。
 * 这里用原生 https 模块 + HTTP CONNECT 隧道实现：
 *   1. 连到代理服务器
 *   2. 发 CONNECT 命令建立到目标主机的隧道
 *   3. 在隧道上做 TLS 握手
 *   4. 发送原始 HTTPS 请求
 */
async function httpsViaProxy(targetUrl, { method = 'POST', headers = {}, body = null, timeoutMs = 90000 }, proxyUrl) {
  const https = await import('node:https');
  const http = await import('node:http');
  const net = await import('node:net');
  const tls = await import('node:tls');

  const target = new URL(targetUrl);
  const proxy = new URL(proxyUrl);
  const proxyHost = proxy.hostname;
  const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('timeout: 代理请求超时'));
    }, timeoutMs);

    const done = (fn, arg) => {
      clearTimeout(timer);
      fn(arg);
    };

    // 1. 连代理
    const sock = net.connect(proxyPort, proxyHost);

    sock.on('error', (e) => done(reject, new Error(`连不上代理 ${proxyHost}:${proxyPort} — ${e.code || e.message}`)));

    sock.setTimeout(timeoutMs, () => {
      sock.destroy();
      done(reject, new Error('timeout: 连接代理超时'));
    });

    sock.on('connect', () => {
      // 2. 发 CONNECT 建隧道
      const targetPort = target.port || 443;
      const connectReq =
        `CONNECT ${target.hostname}:${targetPort} HTTP/1.1\r\n` +
        `Host: ${target.hostname}:${targetPort}\r\n` +
        (proxy.username
          ? `Proxy-Authorization: Basic ${Buffer.from(
              `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
            ).toString('base64')}\r\n`
          : '') +
        `User-Agent: DingTalkWorkbench\r\n\r\n`;

      sock.write(connectReq);
    });

    let handshakeBuf = Buffer.alloc(0);
    let tunnelReady = false;

    sock.on('data', function onHandshake(chunk) {
      if (tunnelReady) return;
      handshakeBuf = Buffer.concat([handshakeBuf, chunk]);

      const headerEnd = handshakeBuf.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;

      const headerText = handshakeBuf.slice(0, headerEnd).toString('latin1');
      const statusLine = headerText.split('\r\n')[0] || '';
      const statusCode = Number((statusLine.match(/HTTP\/\d\.\d\s+(\d+)/) || [])[1] || 0);

      if (statusCode !== 200) {
        sock.removeListener('data', onHandshake);
        sock.destroy();
        return done(
          reject,
          new Error(
            `代理拒绝转发（HTTP ${statusCode}）。` +
              `可能是代理需要账号密码，或不允许访问 ${target.hostname}`
          )
        );
      }

      tunnelReady = true;
      sock.removeListener('data', onHandshake);

      // 3. 在隧道上做 TLS
      const tlsSock = tls.connect(
        {
          socket: sock,
          servername: target.hostname,
          rejectUnauthorized: false,
        },
        () => {
          // 4. 发请求
          const reqHeaders = {
            Host: target.host,
            ...headers,
          };
          if (body) {
            reqHeaders['Content-Length'] = Buffer.byteLength(body);
          }

          let reqText = `${method} ${target.pathname}${target.search} HTTP/1.1\r\n`;
          for (const [k, v] of Object.entries(reqHeaders)) {
            reqText += `${k}: ${v}\r\n`;
          }
          reqText += 'Connection: close\r\n\r\n';
          if (body) reqText += body;

          tlsSock.write(reqText);
        }
      );

      const chunks = [];
      tlsSock.on('data', (c) => chunks.push(c));
      tlsSock.on('error', (e) => done(reject, new Error(`TLS 失败: ${e.message}`)));

      tlsSock.on('end', () => {
        const raw = Buffer.concat(chunks);
        try {
          // 解析 HTTP 响应
          const sep = raw.indexOf('\r\n\r\n');
          if (sep < 0) throw new Error('响应格式异常');

          const headerPart = raw.slice(0, sep).toString('latin1');
          let bodyPart = raw.slice(sep + 4);

          const lines = headerPart.split('\r\n');
          const status = Number((lines[0].match(/HTTP\/\d\.\d\s+(\d+)/) || [])[1] || 0);

          const respHeaders = {};
          for (const line of lines.slice(1)) {
            const i = line.indexOf(':');
            if (i > 0) {
              respHeaders[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
            }
          }

          // 处理 chunked 编码
          if ((respHeaders['transfer-encoding'] || '').includes('chunked')) {
            bodyPart = decodeChunked(bodyPart);
          } else if (respHeaders['content-length']) {
            const len = Number(respHeaders['content-length']);
            if (bodyPart.length > len) bodyPart = bodyPart.slice(0, len);
          }

          const text = bodyPart.toString('utf8');
          done(resolve, {
            ok: status >= 200 && status < 300,
            status,
            text,
          });
        } catch (e) {
          done(reject, e);
        }
      });
    });
  });
}

/** 解 chunked 编码 */
function decodeChunked(buf) {
  const parts = [];
  let pos = 0;
  while (pos < buf.length) {
    const lineEnd = buf.indexOf('\r\n', pos);
    if (lineEnd < 0) break;
    const size = parseInt(buf.slice(pos, lineEnd).toString('latin1'), 16);
    if (!size || Number.isNaN(size)) break;
    const start = lineEnd + 2;
    parts.push(buf.slice(start, start + size));
    pos = start + size + 2;
  }
  return Buffer.concat(parts);
}

/**
 * 统一的请求封装，支持代理
 * 返回格式与 fetch Response 兼容：{ ok, status, text() }
 */
async function fetchWithProxy(url, options, proxyUrl) {
  const proxy = String(proxyUrl || '').trim();

  if (!proxy) {
    return fetch(url, options);
  }

  // 走代理隧道
  const headers = {};
  if (options.headers) {
    for (const [k, v] of Object.entries(options.headers)) {
      const lk = k.toLowerCase();
      if (lk === 'content-type' || lk === 'authorization' || lk === 'http-referer' || lk === 'x-title') {
        headers[k] = v;
      }
    }
  }

  const r = await httpsViaProxy(
    url,
    {
      method: options.method || 'POST',
      headers,
      body: options.body || null,
      timeoutMs: 90000,
    },
    proxy
  );

  // 包装成 fetch Response 的接口，让调用点不用改
  return {
    ok: r.ok,
    status: r.status,
    text: async () => r.text,
    json: async () => JSON.parse(r.text),
  };
}/** 取当前配置的代理 */
function getProxy() {
  try {
    return loadConfig().summarizer.proxy || '';
  } catch {
    return '';
  }
}

/**
 * 测试代理连通性
 * 独立于 AI 通道，单独验证代理是否可用
 */
export async function testProxy(proxyUrl) {
  const url = String(proxyUrl || '').trim();

  if (!url) {
    // 没配代理 → 测直连
    const targets = ['https://api.deepseek.com/v1/models', 'https://dashscope.aliyuncs.com'];
    const results = [];
    for (const t of targets) {
      const t0 = Date.now();
      try {
        const res = await fetch(t, {
          method: 'GET',
          signal: AbortSignal.timeout(10000),
        });
        results.push({
          target: t,
          ok: true,
          status: res.status,
          ms: Date.now() - t0,
          note: res.status === 401 ? '可达（需鉴权，正常）' : '可达',
        });
      } catch (e) {
        results.push({
          target: t,
          ok: false,
          ms: Date.now() - t0,
          error: String(e.message || e).slice(0, 120),
        });
      }
    }
    return {
      mode: 'direct',
      ok: results.some((r) => r.ok),
      note: '未配置代理，使用直连',
      results,
    };
  }

  // 校验 URL 格式
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return {
      mode: 'proxy',
      ok: false,
      note: `代理地址格式不对：${url}`,
      hint: '正确格式如 http://127.0.0.1:7890 或 http://192.168.11.239:808',
      results: [],
    };
  }

  if (!/^https?:$/.test(parsed.protocol)) {
    return {
      mode: 'proxy',
      ok: false,
      note: `代理协议不支持：${parsed.protocol}`,
      hint: '只支持 http:// 或 https://',
      results: [],
    };
  }

  // 1. 测代理端口是否可连（TCP）
  const host = parsed.hostname;
  const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
  const tcpResult = await new Promise((resolve) => {
    const sock = new net.Socket();
    const t0 = Date.now();
    let done = false;

    const finish = (ok, err) => {
      if (done) return;
      done = true;
      try {
        sock.destroy();
      } catch {}
      resolve({ ok, ms: Date.now() - t0, error: err });
    };

    sock.setTimeout(8000);
    sock.on('connect', () => finish(true));
    sock.on('timeout', () => finish(false, '连接超时'));
    sock.on('error', (e) => finish(false, String(e.code || e.message)));
    try {
      sock.connect(port, host);
    } catch (e) {
      finish(false, String(e.message));
    }
  });

  if (!tcpResult.ok) {
    return {
      mode: 'proxy',
      ok: false,
      note: `连不上代理服务器 ${host}:${port}`,
      hint:
        tcpResult.error === 'ECONNREFUSED'
          ? '代理服务没在运行，或端口填错了'
          : tcpResult.error === 'ETIMEDOUT' || tcpResult.error === '连接超时'
            ? '网络不通，检查代理 IP 是否正确、防火墙是否放行'
            : `错误：${tcpResult.error}`,
      tcp: { host, port, ...tcpResult },
      results: [],
    };
  }

  // 2. 通过代理隧道访问外网（用和实际 AI 调用完全相同的实现，保证测试结果真实）
  const targets = ['https://api.deepseek.com/v1/models', 'https://dashscope.aliyuncs.com'];
  const results = [];

  for (const t of targets) {
    const t0 = Date.now();
    try {
      const r = await httpsViaProxy(
        t,
        { method: 'GET', headers: {}, body: null, timeoutMs: 15000 },
        url
      );
      results.push({
        target: t,
        ok: true,
        status: r.status,
        ms: Date.now() - t0,
        note: r.status === 401 || r.status === 404 ? '可达（需鉴权，正常）' : '可达',
      });
    } catch (e) {
      results.push({
        target: t,
        ok: false,
        ms: Date.now() - t0,
        error: String(e.message || e).slice(0, 150),
      });
    }
  }

  const anyOk = results.some((r) => r.ok);
  return {
    mode: 'proxy',
    ok: anyOk,
    note: anyOk ? '代理工作正常' : '代理端口可连，但无法访问外网',
    hint: anyOk
      ? '代理可用，接下来只需填 API Key'
      : '代理服务器拒绝了转发请求，可能是代理需要账号密码，或不允许访问这些域名',
    tcp: { host, port, ok: true, ms: tcpResult.ms },
    results,
  };
}

const USAGE_FILE = path.join(PATHS.data, 'llm-usage.json');

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function readUsage() {
  try {
    if (!fs.existsSync(USAGE_FILE)) return { day: todayKey(), counts: {} };
    const j = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
    if (j.day !== todayKey()) return { day: todayKey(), counts: {} };
    return { day: j.day, counts: j.counts || {} };
  } catch {
    return { day: todayKey(), counts: {} };
  }
}

function writeUsage(u) {
  try {
    fs.mkdirSync(path.dirname(USAGE_FILE), { recursive: true });
    fs.writeFileSync(USAGE_FILE, JSON.stringify(u, null, 2), 'utf8');
  } catch {}
}

function bumpUsage(channel) {
  const u = readUsage();
  u.counts[channel] = (u.counts[channel] || 0) + 1;
  writeUsage(u);
}

/** 各通道的每日限额（0 = 不限） */
const CHANNEL_LIMITS = {
  rules: 0,
  intern: 0,
  baichuan: 0,
  doubao: 0,
  deepseek: 0,
  bailian: 0,
  openrouter: 45,
};

export function getUsage() {
  const u = readUsage();
  const cfg = loadConfig();
  const channels = {};

  for (const name of ['rules', 'intern', 'baichuan', 'doubao', 'deepseek', 'bailian', 'openrouter']) {
    const limit = CHANNEL_LIMITS[name] ?? 45;
    const used = u.counts[name] || 0;
    channels[name] = {
      used,
      limit,
      remaining: limit === 0 ? Infinity : Math.max(0, limit - used),
      exhausted: limit !== 0 && used >= limit,
    };
  }

  // 对外兼容字段：取当前实际在用的通道
  const primary = (cfg.summarizer.channels || ['intern', 'bailian', 'openrouter'])[0];
  const cur = channels[primary] || channels.openrouter;

  return {
    day: u.day,
    used: cur.used,
    limit: cur.limit === 0 ? 999999 : cur.limit,
    remaining: cur.remaining === Infinity ? 999999 : cur.remaining,
    exhausted: cur.exhausted,
    channels,
  };
}

export function classifyError(msg) {
  const s = String(msg || '');
  if (/ECONNREFUSED|fetch failed|ENOTFOUND|connect ECONN/i.test(s)) return 'offline';
  if (/402|insufficient|需要付款|payment required/i.test(s)) return 'no_credit';
  if (/429|rate.?limit|free-models-per-day/i.test(s)) return 'quota';
  if (/401|unauthorized|invalid.?api.?key/i.test(s)) return 'auth';
  if (/timeout|aborted|ETIMEDOUT/i.test(s)) return 'timeout';
  if (/404|model.*not found|no such model/i.test(s)) return 'no_model';
  return 'unknown';
}

export const ERROR_HINTS = {
  offline: '连不上 AI 服务（网络问题），已跳过',
  no_credit: '账户余额不足',
  quota: '今日额度已用完，明天自动恢复',
  auth: 'API Key 无效',
  timeout: '请求超时',
  no_model: '模型不存在，请检查模型名',
  unknown: 'AI 调用失败',
};

/* ==================== 各通道实现 ==================== */

/** 从 DSH 凭据文件读取指定 key（内置 Key 兜底） */
function readDshCredential(name) {
  try {
    const home = process.env.USERPROFILE || process.env.HOME || '';
    const p = path.join(home, '.dsh', '.credentials.yaml');
    if (!fs.existsSync(p)) return '';
    const raw = fs.readFileSync(p, 'utf8');
    const m = raw.match(new RegExp(`${name}:\\s*(\\S+)`));
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

/** 书生·端砚平台（OpenAI 兼容，内置 Key） */
async function callIntern(cfg, { system, user, temperature, maxTokens }) {
  const i = cfg.summarizer.intern || {};
  const apiKey = i.apiKey || readDshCredential('INTERN_API_KEY');
  if (!apiKey) throw new Error('401 未配置 Intern API Key');

  const base = (i.baseUrl || 'https://discovery-api.intern-ai.org.cn/v1').replace(/\/$/, '');
  const models = [i.model, ...(i.fallbackModels || [])].filter(Boolean);
  let lastErr = '';

  for (const model of models) {
    try {
      const res = await fetchWithProxy(
        `${base}/chat/completions`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            messages: [
              ...(system ? [{ role: 'system', content: system }] : []),
              { role: 'user', content: user },
            ],
            temperature,
            max_tokens: maxTokens,
            stream: false,
          }),
          signal: AbortSignal.timeout(i.timeoutMs || 90000),
        },
        getProxy()
      );

      if (!res.ok) {
        const errText = await res.text();
        lastErr = `HTTP ${res.status}: ${errText.slice(0, 150)}`;
        continue;
      }

      const bodyText = await res.text();
      const j = JSON.parse(bodyText);
      const msg = j?.choices?.[0]?.message || {};
      let content = (msg.content || '').trim();

      // 部分模型（Sage 系列）只返回 reasoning_content，从里面提取 JSON
      if (!content && msg.reasoning_content) {
        const r = String(msg.reasoning_content);
        const s = r.indexOf('{');
        const e = r.lastIndexOf('}');
        if (s >= 0 && e > s) content = r.slice(s, e + 1);
      }

      if (!content) {
        lastErr = '模型返回空内容';
        continue;
      }
      return { content, model: `intern:${model}` };
    } catch (e) {
      lastErr = String(e.message || e);
    }
  }
  throw new Error(lastErr || 'Intern 所有模型均失败');
}


/** 百川智能（国内直连，OpenAI 兼容，新用户送 1000 万 tokens） */
async function callBaichuan(cfg, { system, user, temperature, maxTokens }) {
  const b = cfg.summarizer.baichuan || {};
  const listed = Array.isArray(b.apiKeys) ? b.apiKeys : [b.apiKey || ''].filter(Boolean);
  // 配置里填的优先，其次回退到本机 DSH 凭据文件（避免把明文 Key 写进仓库）
  const keys = [...listed, readDshCredential('BAICHUAN_API_KEY') || '']
    .map((k) => String(k).trim())
    .filter(Boolean);
  const apiKey = keys[0];
  if (!apiKey) throw new Error('401 未配置百川 API Key');

  const base = (b.baseUrl || 'https://api.baichuan-ai.com/v1').replace(/\/$/, '');
  const models = [b.model, ...(b.fallbackModels || [])].filter(Boolean);
  let lastErr = '';

  for (const model of models) {
    try {
      const res = await fetchWithProxy(
        `${base}/chat/completions`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            messages: [
              ...(system ? [{ role: 'system', content: system }] : []),
              { role: 'user', content: user },
            ],
            temperature,
            max_tokens: maxTokens,
            stream: false,
          }),
          signal: AbortSignal.timeout(b.timeoutMs || 60000),
        },
        getProxy()
      );

      const text = await res.text();
      if (!res.ok) {
        lastErr = `HTTP ${res.status}: ${text.slice(0, 150)}`;
        if (/insufficient_quota/i.test(text)) throw new Error(lastErr);
        continue;
      }

      const j = JSON.parse(text);
      const content = (j?.choices?.[0]?.message?.content || '').trim();
      if (!content) {
        lastErr = '模型返回空内容';
        continue;
      }
      return { content, model: `baichuan:${model}` };
    } catch (e) {
      lastErr = String(e.message || e);
      if (/insufficient_quota/i.test(lastErr)) throw new Error(lastErr);
    }
  }
  throw new Error(lastErr || '百川所有模型均失败');
}

/** 豆包 / 火山引擎方舟（OpenAI 兼容） */
async function callDoubao(cfg, { system, user, temperature, maxTokens }) {
  const d = cfg.summarizer.doubao || {};
  if (!d.apiKey) throw new Error('401 未配置豆包 API Key');
  if (!d.model) throw new Error('401 未配置豆包推理接入点 ID（形如 ep-2024xxxx）');

  const base = (d.baseUrl || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/$/, '');

  const res = await fetchWithProxy(
    `${base}/chat/completions`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${d.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: d.model,
        messages: [
          ...(system ? [{ role: 'system', content: system }] : []),
          { role: 'user', content: user },
        ],
        temperature,
        max_tokens: maxTokens,
        stream: false,
      }),
      signal: AbortSignal.timeout(d.timeoutMs || 90000),
    },
    getProxy()
  );

  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);

  const j = JSON.parse(text);
  const content = j?.choices?.[0]?.message?.content || '';
  if (!content.trim()) throw new Error('模型返回空内容');
  return { content, model: `doubao:${d.model}` };
}

/** DeepSeek 官方 API（OpenAI 兼容） */
async function callDeepSeek(cfg, { system, user, temperature, maxTokens }) {
  const d = cfg.summarizer.deepseek || {};
  if (!d.apiKey) throw new Error('401 未配置 DeepSeek API Key');

  const base = (d.baseUrl || 'https://api.deepseek.com/v1').replace(/\/$/, '');
  const model = d.model || 'deepseek-chat';

  const res = await fetchWithProxy(
    `${base}/chat/completions`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${d.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [
          ...(system ? [{ role: 'system', content: system }] : []),
          { role: 'user', content: user },
        ],
        temperature,
        max_tokens: maxTokens,
        stream: false,
      }),
      signal: AbortSignal.timeout(d.timeoutMs || 90000),
    },
    getProxy()
  );

  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);

  const j = JSON.parse(text);
  const content = j?.choices?.[0]?.message?.content || '';
  if (!content.trim()) throw new Error('模型返回空内容');
  return { content, model: `deepseek:${model}` };
}

/** 阿里云百炼（千问），OpenAI 兼容 */
async function callBailian(cfg, { system, user, temperature, maxTokens }) {
  const b = cfg.summarizer.bailian || {};
  if (!b.apiKey) throw new Error('401 未配置百炼 API Key');

  const base = (b.baseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/$/, '');
  const model = b.model || 'qwen-plus';

  const res = await fetchWithProxy(
    `${base}/chat/completions`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${b.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [
          ...(system ? [{ role: 'system', content: system }] : []),
          { role: 'user', content: user },
        ],
        temperature,
        max_tokens: maxTokens,
      }),
      signal: AbortSignal.timeout(b.timeoutMs || 60000),
    },
    getProxy()
  );

  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);

  const j = JSON.parse(text);
  const content = j?.choices?.[0]?.message?.content || '';
  if (!content.trim()) throw new Error('模型返回空内容');
  return { content, model: `bailian:${model}` };
}

/** OpenRouter 免费模型 */
async function callOpenRouter(cfg, { system, user, temperature, maxTokens }) {
  const s = cfg.summarizer;
  if (!s.apiKey) throw new Error('401 未配置 OpenRouter API Key');

  const base = (s.baseUrl || 'https://openrouter.ai/api/v1').replace(/\/$/, '');
  const models = [s.model, ...(s.fallbackModels || [])].filter(Boolean);
  let lastErr = '';

  for (const model of models) {
    try {
      const res = await fetchWithProxy(
        `${base}/chat/completions`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${s.apiKey}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': 'http://127.0.0.1',
            'X-Title': 'DingTalk Workbench',
          },
          body: JSON.stringify({
            model,
            messages: [
              ...(system ? [{ role: 'system', content: system }] : []),
              { role: 'user', content: user },
            ],
            temperature,
            max_tokens: maxTokens,
          }),
          signal: AbortSignal.timeout(s.timeoutMs || 60000),
        },
        getProxy()
      );

      const text = await res.text();
      if (!res.ok) {
        lastErr = `HTTP ${res.status}: ${text.slice(0, 200)}`;
        // 额度类错误直接放弃这个通道，不再试其它模型
        if (/429|402|rate.?limit/i.test(lastErr)) throw new Error(lastErr);
        continue;
      }

      const j = JSON.parse(text);
      const content = j?.choices?.[0]?.message?.content || '';
      if (!content.trim()) {
        lastErr = '模型返回空内容';
        continue;
      }
      return { content, model: `openrouter:${model}` };
    } catch (e) {
      lastErr = String(e.message || e);
      if (/429|402|rate.?limit/i.test(lastErr)) throw new Error(lastErr);
    }
  }
  throw new Error(lastErr || '所有模型均失败');
}

const CALLERS = {
  // 规则引擎：不是真正的 LLM，但作为最后兜底零成本、零延迟、离线可用
  rules: async (_cfg, { user }) => {
    // user 形如 "发送人：XXX\n场景：...\n内容：\n\"\"\"...\"\"\""
    let sender = '';
    let content = user;
    const sm = user.match(/发送人：([^\n]+)/);
    if (sm) sender = sm[1].trim();
    const cm = user.match(/内容：\s*\n?"""?([\s\S]*?)"""?\s*$/);
    if (cm) content = cm[1].trim();

    const data = analyzeByRules({ content, sender });
    return { content: JSON.stringify(data), model: 'rules:本地规则' };
  },
  intern: callIntern,
  baichuan: callBaichuan,
  doubao: callDoubao,
  deepseek: callDeepSeek,
  bailian: callBailian,
  openrouter: callOpenRouter,
};

/**
 * 调用 LLM，按通道优先级自动切换
 * 返回 { ok, content, model, channel, error, errorType, tried }
 */
export async function chat({ system, user, temperature = 0.3, maxTokens = 900, channelList = null }) {
  const cfg = loadConfig();

  if (!cfg.summarizer.enabled) {
    return { ok: false, error: 'AI 总结已关闭', errorType: 'disabled', tried: [] };
  }

  const order = channelList || cfg.summarizer.channels || ['intern', 'deepseek', 'bailian', 'openrouter', 'rules'];
  const usage = readUsage();
  const tried = [];
  let lastErr = '';
  let lastType = 'unknown';

  for (const name of order) {
    const caller = CALLERS[name];
    if (!caller) continue;

    // 跳过额度已耗尽的通道
    const limit = CHANNEL_LIMITS[name] ?? 45;
    if (limit !== 0 && (usage.counts[name] || 0) >= limit) {
      tried.push({ channel: name, skipped: 'quota' });
      continue;
    }

    // 跳过未配置的通道
    if (name === 'intern') {
      const hasKey = cfg.summarizer.intern?.apiKey || readDshCredential('INTERN_API_KEY');
      if (!hasKey) {
        tried.push({ channel: name, skipped: 'no_key' });
        continue;
      }
    }
    if (name === 'baichuan') {
      const b = cfg.summarizer.baichuan || {};
      const listed = Array.isArray(b.apiKeys) ? b.apiKeys : [b.apiKey || ''].filter(Boolean);
      const bk = [...listed, readDshCredential('BAICHUAN_API_KEY') || '']
        .map((k) => String(k).trim())
        .filter(Boolean);
      if (!bk.length) {
        tried.push({ channel: name, skipped: 'no_key' });
        continue;
      }
    }
    if (name === 'doubao' && (!cfg.summarizer.doubao?.apiKey || !cfg.summarizer.doubao?.model)) {
      tried.push({ channel: name, skipped: 'no_key' });
      continue;
    }
    if (name === 'deepseek' && !cfg.summarizer.deepseek?.apiKey) {
      tried.push({ channel: name, skipped: 'no_key' });
      continue;
    }
    if (name === 'bailian' && !cfg.summarizer.bailian?.apiKey) {
      tried.push({ channel: name, skipped: 'no_key' });
      continue;
    }
    if (name === 'openrouter' && !cfg.summarizer.apiKey) {
      tried.push({ channel: name, skipped: 'no_key' });
      continue;
    }

    try {
      const r = await caller(cfg, { system, user, temperature, maxTokens });
      bumpUsage(name);
      return { ok: true, content: r.content, model: r.model, channel: name, tried };
    } catch (e) {
      lastErr = String(e.message || e);
      lastType = classifyError(lastErr);
      tried.push({ channel: name, error: lastErr.slice(0, 120), errorType: lastType });
      // 继续尝试下一个通道
    }
  }

  return { ok: false, error: lastErr || '所有 AI 通道均不可用', errorType: lastType, tried };
}

/** 探测各通道可用性 */
export async function probeChannels() {
  const cfg = loadConfig();
  const out = {};

  // 代理状态
  out.proxy = cfg.summarizer.proxy
    ? { configured: true, url: cfg.summarizer.proxy }
    : { configured: false, note: '未配置代理（直连）' };

  // 书生·端砚（内置 Key）
  const internKey = cfg.summarizer.intern?.apiKey || readDshCredential('INTERN_API_KEY');
  if (internKey) {
    out.intern = {
      available: true,
      note: '已内置（开箱即用）',
      model: cfg.summarizer.intern?.model || 'deepseek-v4.1-flash-1017',
    };
  } else {
    out.intern = { available: false, note: '未配置 Key' };
  }

  // 百川
  const b = cfg.summarizer.baichuan || {};
  const listed = Array.isArray(b.apiKeys) ? b.apiKeys : [b.apiKey || ''].filter(Boolean);
  const bcKeys = [...listed, readDshCredential('BAICHUAN_API_KEY') || '']
    .map((k) => String(k).trim())
    .filter(Boolean);
  if (bcKeys.length) {
    out.baichuan = {
      available: true,
      note: '已配置 Key（需在百川后台激活免费额度）',
      model: cfg.summarizer.baichuan?.model || 'Baichuan4-Turbo',
    };
  } else {
    out.baichuan = { available: false, note: '未配置 API Key' };
  }

  // 豆包
  if (cfg.summarizer.doubao?.apiKey && cfg.summarizer.doubao?.model) {
    out.doubao = {
      available: true,
      note: '已配置',
      model: cfg.summarizer.doubao.model,
    };
  } else if (cfg.summarizer.doubao?.apiKey) {
    out.doubao = { available: false, note: '缺推理接入点 ID' };
  } else {
    out.doubao = { available: false, note: '未配置 API Key' };
  }

  // DeepSeek
  if (cfg.summarizer.deepseek?.apiKey) {
    out.deepseek = {
      available: true,
      note: '已配置 Key',
      model: cfg.summarizer.deepseek.model,
    };
  } else {
    out.deepseek = { available: false, note: '未配置 API Key' };
  }

  // 规则引擎（永远可用）
  out.rules = { available: true, note: '零成本离线规则，无需网络' };

  // 百炼
  if (cfg.summarizer.bailian?.apiKey) {
    out.bailian = { available: true, note: '已配置 Key', model: cfg.summarizer.bailian.model };
  } else {
    out.bailian = { available: false, note: '未配置 API Key' };
  }

  // OpenRouter
  if (cfg.summarizer.apiKey) {
    const u = getUsage();
    out.openrouter = {
      available: !u.channels.openrouter.exhausted,
      note: u.channels.openrouter.exhausted
        ? '今日额度已用完'
        : `剩余 ${u.channels.openrouter.remaining} 次`,
      model: cfg.summarizer.model,
    };
  } else {
    out.openrouter = { available: false, note: '未配置 API Key' };
  }

  return out;
}

/** 清理 markdown 代码块包裹 */
export function stripFence(text) {
  return String(text || '')
    .replace(/^\s*```[a-z]*\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
}

/** 宽松解析 JSON（本地小模型输出可能不规范） */
export function parseJsonLoose(text) {
  if (!text) return null;
  let t = stripFence(text);

  // 去掉本地模型常见的思考过程标签
  t = t.replace(/<\|?think\|?>[\s\S]*?<\/\|?think\|?>/gi, '').trim();
  t = t.replace(/^[\s\S]*?<\/think>/i, '').trim();

  try {
    return JSON.parse(t);
  } catch {}

  const s = t.indexOf('{');
  const e = t.lastIndexOf('}');
  if (s >= 0 && e > s) {
    try {
      return JSON.parse(t.slice(s, e + 1));
    } catch {}
  }
  return null;
}
