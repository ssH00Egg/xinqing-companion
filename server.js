/**
 * 心晴陪伴 · 网站服务端
 * 零依赖：仅使用 Node 内置模块。职责有三：
 * 1) 托管静态页面
 * 2) 提供 /api/chat 薄代理，模型密钥只留在服务端
 * 3) 不落库、不写日志正文，对话内容不进磁盘
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const PROMPT_DIR = path.join(ROOT, 'prompt');

/* ---------------- 环境配置 ---------------- */
function loadEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m) continue;
    if (process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}
loadEnv();

const PORT = Number(process.env.PORT || 5173);
const API_KEY = process.env.MODEL_API_KEY || process.env.OPENAI_API_KEY || '';
const BASE_URL = (process.env.MODEL_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
const MODEL = process.env.MODEL_NAME || 'gpt-4o-mini';
const TEMPERATURE = Number(process.env.MODEL_TEMPERATURE || 0.6);

// 访问口令：为空则不启用（仅本地或纯演示时使用）
const ACCESS_CODE = (process.env.ACCESS_CODE || '').trim();
const AUTH_ON = ACCESS_CODE.length > 0;

// 每 IP 每分钟对话次数上限，防止口令外泄后额度被刷
const RATE_MAX = Number(process.env.RATE_LIMIT_PER_MIN || 20);

// 云平台会注入 PORT，此时须绑定全部网卡；本地默认只绑回环
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');

/* ---------------- 提示词 ---------------- */
function readPrompt(name) {
  try {
    return fs.readFileSync(path.join(PROMPT_DIR, name), 'utf8');
  } catch {
    return '';
  }
}
const RULES = readPrompt('system.md');
const RESOURCES = readPrompt('resources.md');
const SYSTEM_PROMPT = [
  RULES,
  '\n\n---\n\n# 附：校园资源卡（引用规则见正文 5.8 节）\n',
  RESOURCES,
].join('');

/* ---------------- 工具 ---------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/* ---------------- 访问控制 ---------------- */
const COOKIE_NAME = 'xq_pass';
const COOKIE_TTL = 7 * 24 * 3600 * 1000;

function sign(exp) {
  return crypto.createHmac('sha256', ACCESS_CODE).update(`v1:${exp}`).digest('hex').slice(0, 32);
}

function makeToken(ttl = COOKIE_TTL) {
  const exp = Date.now() + ttl;
  return `${exp}.${sign(exp)}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return false;
  const idx = token.indexOf('.');
  if (idx < 1) return false;
  const exp = Number(token.slice(0, idx));
  const sig = token.slice(idx + 1);
  if (!Number.isFinite(exp) || Date.now() > exp) return false;
  const a = Buffer.from(sig);
  const b = Buffer.from(sign(exp));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function getCookie(req, name) {
  const raw = req.headers.cookie;
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return '';
      }
    }
  }
  return '';
}

function isAuthed(req) {
  if (!AUTH_ON) return true;
  return verifyToken(getCookie(req, COOKIE_NAME));
}

// 云平台下真实来源在 X-Forwarded-For 首段
function clientIP(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

// 内存计数限流：够用且零依赖，进程重启即清零
const RATE_BUCKETS = new Map();
function allowRate(ip) {
  const now = Date.now();
  const rec = RATE_BUCKETS.get(ip);
  if (!rec || now >= rec.resetAt) {
    RATE_BUCKETS.set(ip, { count: 1, resetAt: now + 60000 });
    return true;
  }
  if (rec.count >= RATE_MAX) return false;
  rec.count += 1;
  return true;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of RATE_BUCKETS) if (now >= v.resetAt) RATE_BUCKETS.delete(k);
}, 120000).unref();

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
}

function loginPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>心晴陪伴 · 请输入访问口令</title>
<style>
  :root{--bg:#fbf8f2;--ink:#2f2a24;--soft:#7a7166;--line:#e6ded1;--accent2:#2f6f63}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);
       font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;padding:24px}
  .card{width:100%;max-width:380px;background:#fff;border:1px solid var(--line);border-radius:16px;
        padding:32px 28px;box-shadow:0 8px 28px rgba(47,42,36,.06)}
  h1{font-size:20px;margin:0 0 6px}
  p.sub{margin:0 0 22px;color:var(--soft);font-size:14px;line-height:1.6}
  input{width:100%;padding:12px 14px;border:1px solid var(--line);border-radius:10px;font-size:15px;
        outline:none;background:#fdfcfa}
  input:focus{border-color:var(--accent2)}
  button{width:100%;margin-top:14px;padding:12px;border:none;border-radius:10px;background:var(--accent2);
         color:#fff;font-size:15px;cursor:pointer}
  button:disabled{opacity:.6;cursor:default}
  .msg{margin:12px 0 0;font-size:13px;color:#b04a3a;min-height:18px}
  .foot{margin:18px 0 0;font-size:12px;color:var(--soft);line-height:1.6;border-top:1px solid var(--line);padding-top:14px}
</style>
</head>
<body>
<form class="card" id="f">
  <h1>心晴陪伴</h1>
  <p class="sub">这是内部演示站点，请输入访问口令。</p>
  <input id="code" type="password" placeholder="访问口令" autocomplete="current-password" required autofocus>
  <button type="submit" id="btn">进入</button>
  <p class="msg" id="msg"></p>
  <p class="foot">本站为课程原型，不提供诊断与治疗建议，不替代心理咨询与紧急救援。如遇危险，请联系当地紧急服务。</p>
</form>
<script>
const f=document.getElementById('f'),msg=document.getElementById('msg'),btn=document.getElementById('btn');
f.addEventListener('submit',async(e)=>{
  e.preventDefault();
  btn.disabled=true;msg.textContent='';
  try{
    const r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({code:document.getElementById('code').value})});
    if(r.ok){location.replace('/');return;}
    msg.textContent = r.status===429 ? '尝试过于频繁，请稍后再试。' : '口令不正确，请重试。';
  }catch{msg.textContent='网络异常，请重试。';}
  btn.disabled=false;
});
</script>
</body>
</html>`;
}

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const target = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!target.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=300',
    });
    fs.createReadStream(target).pipe(res);
  });
}

function readBody(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('payload_too_large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sanitizeMessages(input) {
  if (!Array.isArray(input)) return [];
  return input
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .slice(-24)
    .map((m) => ({ role: m.role, content: String(m.content || '').slice(0, 4000) }))
    .filter((m) => m.content.trim().length > 0);
}

/* ---------------- 当前时间注入 ---------------- */
// 模型自身没有时钟。不注入的话会把「今天」猜成训练集里的某一天（实测写成 2023 年）。
// 这里每次请求实时算出北京时间，附在 system 之后。
function nowInBeijing() {
  const t = new Date(Date.now() + 8 * 60 * 60 * 1000);
  const y = t.getUTCFullYear();
  const m = t.getUTCMonth() + 1;
  const d = t.getUTCDate();
  const hh = String(t.getUTCHours()).padStart(2, '0');
  const mm = String(t.getUTCMinutes()).padStart(2, '0');
  const wd = ['日', '一', '二', '三', '四', '五', '六'][t.getUTCDay()];
  return `${y}年${m}月${d}日 星期${wd} ${hh}:${mm}`;
}

function systemPromptWithTime() {
  return [
    SYSTEM_PROMPT,
    '\n\n---\n\n# 附：当前时间（每次请求实时注入，为唯一权威）\n\n',
    `现在是 ${nowInBeijing()}（北京时间 UTC+8）。`,
    '凡涉及「今天」「昨天」「这周」的判断，以及日记中填写的日期，一律以此为准，',
    '不得依据训练数据中的年份或任何先前对话里的日期推断。日期格式按正文规定书写。',
  ].join('');
}

/* ---------------- 模型调用 ---------------- */
async function callModel(messages) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 75000);
  try {
    const resp = await fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify({
        model: MODEL,
        temperature: TEMPERATURE,
        max_tokens: 700,
        messages: [{ role: 'system', content: systemPromptWithTime() }, ...messages],
      }),
      signal: controller.signal,
    });
    const raw = await resp.text();
    if (!resp.ok) {
      const err = new Error(`upstream_${resp.status}`);
      err.status = resp.status;
      err.detail = raw.slice(0, 400);
      throw err;
    }
    const data = JSON.parse(raw);
    const text = data?.choices?.[0]?.message?.content;
    if (!text) throw new Error('empty_completion');
    return text.trim();
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- 路由 ---------------- */
const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const { pathname } = parsed;
  securityHeaders(res);

  // 健康检查供云平台探活，不受口令保护
  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJSON(res, 200, { ok: true, configured: Boolean(API_KEY), guarded: AUTH_ON });
  }

  if (req.method === 'GET' && pathname === '/login') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(loginPage());
  }

  if (req.method === 'POST' && pathname === '/api/login') {
    if (!AUTH_ON) return sendJSON(res, 200, { ok: true });
    if (!allowRate(`login:${clientIP(req)}`)) return sendJSON(res, 429, { error: 'too_many_attempts' });

    let body;
    try {
      body = JSON.parse(await readBody(req, 4 * 1024));
    } catch {
      return sendJSON(res, 400, { error: 'bad_request' });
    }
    const input = Buffer.from(String(body?.code || '').trim());
    const expect = Buffer.from(ACCESS_CODE);
    const ok = input.length === expect.length && crypto.timingSafeEqual(input, expect);
    if (!ok) return sendJSON(res, 401, { error: 'wrong_code' });

    const secure = String(req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';
    const maxAge = Math.floor(COOKIE_TTL / 1000);
    res.setHeader(
      'Set-Cookie',
      `${COOKIE_NAME}=${makeToken()}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}${secure}`,
    );
    return sendJSON(res, 200, { ok: true });
  }

  // 口令闸门：接口返回 401，页面与静态资源跳登录页
  if (!isAuthed(req)) {
    if (pathname.startsWith('/api/')) return sendJSON(res, 401, { error: 'unauthorized' });
    res.writeHead(302, { Location: '/login' });
    return res.end();
  }

  if (req.method === 'GET' && pathname === '/api/config') {
    return sendJSON(res, 200, {
      configured: Boolean(API_KEY),
      model: API_KEY ? MODEL : '',
      rulesLoaded: RULES.length > 1000,
    });
  }

  if (req.method === 'POST' && pathname === '/api/chat') {
    if (!allowRate(clientIP(req))) return sendJSON(res, 429, { error: 'too_many_requests' });

    let payload;
    try {
      payload = JSON.parse(await readBody(req));
    } catch {
      return sendJSON(res, 400, { error: 'bad_request' });
    }
    const messages = sanitizeMessages(payload?.messages);
    if (!messages.length) return sendJSON(res, 400, { error: 'empty_messages' });
    if (!API_KEY) return sendJSON(res, 503, { error: 'not_configured' });

    try {
      const reply = await callModel(messages);
      return sendJSON(res, 200, { reply });
    } catch (e) {
      const status = e.name === 'AbortError' ? 504 : 502;
      const code = e.name === 'AbortError' ? 'timeout' : e.message;
      return sendJSON(res, status, { error: code });
    }
  }

  if (req.method !== 'GET') {
    return sendJSON(res, 405, { error: 'method_not_allowed' });
  }
  return serveStatic(req, res, pathname);
});

// 本地默认只绑回环（避免同网段看到本机日记）；云平台注入 PORT 时绑 0.0.0.0
server.listen(PORT, HOST, () => {
  console.log(`[心晴陪伴] 本机访问：http://localhost:${PORT}`);
  if (HOST === '0.0.0.0') {
    // 绑 0.0.0.0 时列出局域网地址，方便发给同一网络的同学
    const lan = Object.values(os.networkInterfaces())
      .flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal)
      .map((i) => i.address);
    lan.forEach((ip) => console.log(`[心晴陪伴] 他人访问：http://${ip}:${PORT}`));
    if (!lan.length) console.log('[心晴陪伴] 未检测到局域网地址');
  }
  console.log(`[心晴陪伴] 监听：${HOST}:${PORT}`);
  console.log(`[心晴陪伴] 模型：${API_KEY ? MODEL : '未配置（演示模式）'}`);
  console.log(`[心晴陪伴] 访问口令：${AUTH_ON ? '已启用' : '未启用'}`);
  console.log(`[心晴陪伴] 限流：${RATE_MAX} 次/分钟/IP`);
  console.log(`[心晴陪伴] 规则载入：${RULES.length} 字符`);
});
