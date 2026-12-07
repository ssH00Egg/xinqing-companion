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
        messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...messages],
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

  if (req.method === 'GET' && pathname === '/api/config') {
    return sendJSON(res, 200, {
      configured: Boolean(API_KEY),
      model: API_KEY ? MODEL : '',
      rulesLoaded: RULES.length > 1000,
    });
  }

  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJSON(res, 200, { ok: true, configured: Boolean(API_KEY) });
  }

  if (req.method === 'POST' && pathname === '/api/chat') {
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

// 只绑定本机回环地址，避免同网段他人访问到本机日记与对话
server.listen(PORT, '127.0.0.1', () => {
  console.log(`[心晴陪伴] http://localhost:${PORT}`);
  console.log(`[心晴陪伴] 模型：${API_KEY ? MODEL : '未配置（演示模式）'}`);
  console.log(`[心晴陪伴] 规则载入：${RULES.length} 字符`);
});
