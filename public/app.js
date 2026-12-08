/* 心晴陪伴 · 前端逻辑
   原则：对话不进本地存储；日记与速记只存 localStorage；删除即真删。 */

'use strict';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

const STORE = { diary: 'xq.diary.v1', notes: 'xq.notes.v1', tasks: 'xq.tasks.v1' };
const VIEW_META = {
  chat: ['对话', '说说最近的事，我会陪你理一理。'],
  note: ['速记', '三十秒记一条，不必想好怎么说。'],
  diary: ['日记', '你确认过的内容，只留在这台设备上。'],
  help: ['求助', '该找谁、怎么找，一次看清。'],
  plan: ['排期', '把一堆事排出先后，只排先后。'],
};

const state = {
  view: 'chat',
  messages: [],
  configured: false,
  noteMoods: new Set(),
  tasks: [],
  diary: [],
  notes: [],
};

/* ---------------- 通用 ---------------- */
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function todayStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

function isoDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 2200);
}

function load(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    toast('本地存储写入失败，可能是空间不足或已禁用');
    return false;
  }
}

/* 轻量渲染：转义后处理段落、引用块与加粗 */
function renderRich(text) {
  const blocks = String(text).replace(/\r/g, '').split(/\n{2,}/);
  const bold = (s) => s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  return blocks.map((block) => {
    const lines = block.split('\n');
    if (lines.every((l) => l.trim().startsWith('>'))) {
      const inner = lines.map((l) => bold(escapeHtml(l.replace(/^\s*>\s?/, '')))).join('<br>');
      return `<blockquote>${inner}</blockquote>`;
    }
    return `<p>${lines.map((l) => bold(escapeHtml(l))).join('<br>')}</p>`;
  }).join('');
}

/* ---------------- 导航 ---------------- */
function setView(view) {
  state.view = view;
  $$('.nav-item').forEach((b) => {
    const on = b.dataset.view === view;
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  $$('.panel').forEach((p) => p.classList.toggle('is-active', p.id === `view-${view}`));
  const [title, sub] = VIEW_META[view] || ['', ''];
  $('#viewTitle').textContent = title;
  $('#viewSub').textContent = sub;
  if (location.hash !== '#' + view) history.replaceState(null, '', '#' + view);
  if (view === 'chat') setTimeout(() => $('#chatInput').focus(), 60);
}

$$('.nav-item').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
$$('[data-go]').forEach((b) => b.addEventListener('click', () => setView(b.dataset.go)));

/* ---------------- 对话 ---------------- */
const chatScroll = $('#chatScroll');

const chatTipEl = $('#chatTip');

function appendMessage(role, html, opts = {}) {
  if (chatTipEl) chatTipEl.hidden = true;
  const veilEl = $('#chatVeil');
  if (veilEl) veilEl.hidden = true;
  const wrap = document.createElement('div');
  wrap.className = `msg msg--${role}`;
  const av = document.createElement('div');
  av.className = 'avatar';
  if (role === 'user') {
    av.textContent = '你';
  } else {
    av.innerHTML = '<svg viewBox="0 0 28 28" aria-hidden="true"><circle cx="14" cy="14" r="11" fill="var(--amber)"/><circle cx="10.5" cy="12.7" r="1.3" fill="#fff"/><circle cx="17.5" cy="12.7" r="1.3" fill="#fff"/><path d="M10.3 16.2Q14 19.7 17.7 16.2" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/></svg>';
  }
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.innerHTML = html;
  wrap.append(av, bubble);
  chatScroll.appendChild(wrap);
  chatScroll.scrollTop = chatScroll.scrollHeight;
  return bubble;
}

function appendTyping() {
  const bubble = appendMessage('bot', '<span class="typing"><i></i><i></i><i></i></span>');
  bubble.dataset.typing = '1';
  return bubble;
}

/* 从回复中解析日记草稿 */
const FIELD_KEYS = ['日期', '发生的事件', '感受', '尝试的行动', '下一步计划', '心情', '心情的原因', '想记住的细节'];
function parseJournal(raw) {
  const fields = {};
  String(raw).split(/\n/).forEach((line) => {
    const m = line.replace(/^\s*>\s?/, '').match(/^\s*(?:\*\*)?([^\s*：:]{2,8})(?:\*\*)?\s*[:：]\s*(.+)$/);
    if (!m) return;
    const key = m[1].trim();
    if (FIELD_KEYS.includes(key) && m[2].trim()) fields[key] = m[2].trim();
  });
  const keys = Object.keys(fields);
  if (keys.length < 2) return null;
  const positive = Boolean(fields['心情'] || fields['心情的原因'] || fields['想记住的细节']);
  return { fields, type: positive ? '正向' : '普通' };
}

async function sendMessage(text) {
  const content = text.trim();
  if (!content) return;
  $('#chatIntro')?.remove();
  state.messages.push({ role: 'user', content });
  appendMessage('user', renderRich(content));
  $('#chatInput').value = '';
  $('#chatInput').style.height = 'auto';

  const typing = appendTyping();
  let reply = '';
  try {
    if (state.configured) {
      const resp = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: state.messages.slice(-12) }),
      });
      if (resp.status === 401) {
        location.replace('/login');
        throw new Error('unauthorized');
      }
      const data = await resp.json();
      if (!resp.ok) {
        if (resp.status === 429) throw new Error('发送太频繁，请稍等一分钟');
        throw new Error(data.error || 'request_failed');
      }
      reply = data.reply;
    } else {
      reply = demoReply(content);
    }
  } catch (e) {
    reply = '连接模型时出了问题（' + (e.message || '未知错误') + '）。你可以稍后再试，或者先把想说的记在速记里，不会丢。';
  }

  typing.closest('.msg')?.remove();
  const bubble = appendMessage('bot', renderRich(reply));
  if (!state.configured) {
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = '本地演示模式 · 非真实模型回复';
    bubble.appendChild(meta);
  }
  state.messages.push({ role: 'assistant', content: reply });

  const j = parseJournal(reply);
  if (j) {
    // 草稿自动收进「日记」：同一天内改稿只更新那一篇，不重复堆积
    const saved = saveJournal(j, reply, null, { auto: true });
    const bar = document.createElement('div');
    bar.className = 'entry-actions';
    const note = document.createElement('span');
    note.className = 'auto-note';
    note.textContent = saved ? '已存入左侧「日记」' : '这次没能存进「日记」';
    bar.appendChild(note);
    if (saved) {
      const go = document.createElement('button');
      go.className = 'mini';
      go.textContent = '去看看';
      go.addEventListener('click', () => setView('diary'));
      bar.appendChild(go);
    }
    bubble.appendChild(bar);
  }
  chatScroll.scrollTop = chatScroll.scrollHeight;
}

/* 演示模式：本地规则，仅用于看流程 */
function demoReply(text) {
  const t = text.replace(/\s/g, '');
  if (/(自杀|伤害自己|不想活|活不下去|结束生命|告别)/.test(t)) {
    return '听到你这么说，我很在意你现在的安全。请现在联系身边可信任的人，让对方陪着你，也可以联系学校心理健康中心。如果你可能马上伤害自己、已经受伤或无法保证当下安全，请立即联系当地紧急服务。';
  }
  if (/(日记|记下来|整理成)/.test(t)) {
    const trimmed = text.length > 42 ? text.slice(0, 42) + '……' : text;
    return [
      '**情绪日记｜可修改的草稿**',
      '',
      `> **日期**：${todayStr()}`,
      `> **发生的事件**：${trimmed}`,
      '> **感受**：暂未补充',
      '> **尝试的行动**：暂未记录已尝试的行动',
      '> **下一步计划**：暂未确定',
      '',
      '这份草稿有什么想改的吗？如果这版可以保存到桌面，请告诉我"保存这版"。',
    ].join('\n');
  }
  if (/(开心|高兴|拿奖|录取|顺利|棒|成功)/.test(t)) {
    return '听到这件事我也替你高兴，你说到的那个细节挺打动人的。要不要多说一点，是什么让你觉得开心？';
  }
  if (/(作业|报告|考试|截止|赶不上)/.test(t)) {
    return `${text.trim().slice(0, 26)}，这种一边赶一边怕来不及的感觉挺磨人。这些事里，哪一件最赶、最让你放不下？`;
  }
  if (/(睡不好|累|撑不住|没劲|烦)/.test(t)) {
    return '听起来这阵子一直在硬撑。你现在最想说的是哪一部分，我可以先听。';
  }
  return '我听到了。你可以慢慢说，不用一次讲清楚。此刻最想说的是哪一部分？';
}

/* 输入框 */
const input = $('#chatInput');
input.addEventListener('input', () => {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 140) + 'px';
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendMessage(input.value);
  }
});
$('#sendBtn').addEventListener('click', () => sendMessage(input.value));
$$('#quickPrompts .chip').forEach((c) => c.addEventListener('click', () => sendMessage(c.dataset.text)));

/* ---------------- 速记 ---------------- */
const MOODS = [
  '提不起劲', '空落落', '委屈', '失落', '麻木',
  '悬着', '赶不上', '心慌', '怕搞砸', '脑子停不下来',
  '憋屈', '被忽视', '不公平', '想争一句',
  '被落下', '不好拒绝', '说不出口', '怕麻烦别人',
  '睡不好', '头疼', '没胃口', '绷着',
  '松了口气', '被记得', '有点自豪', '踏实',
];

function renderNoteMoods() {
  const box = $('#noteMoods');
  box.innerHTML = '';
  MOODS.forEach((m) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip' + (state.noteMoods.has(m) ? ' is-on' : '');
    b.textContent = m;
    b.addEventListener('click', () => {
      state.noteMoods.has(m) ? state.noteMoods.delete(m) : state.noteMoods.add(m);
      b.classList.toggle('is-on');
      const n = state.noteMoods.size;
      $('#notePicked').textContent = n ? `已选 ${n} 个：${[...state.noteMoods].join('、')}` : '未选';
    });
    box.appendChild(b);
  });
}

function saveNote(goChat) {
  const text = $('#noteText').value.trim();
  if (!text && !state.noteMoods.size) {
    toast('先写一句，或者选一个词');
    return;
  }
  const note = {
    id: uid(),
    ts: Date.now(),
    text: text || '（只记了心情）',
    moods: [...state.noteMoods],
  };
  state.notes.unshift(note);
  state.notes = state.notes.slice(0, 200);
  save(STORE.notes, state.notes);
  $('#noteText').value = '';
  state.noteMoods.clear();
  renderNoteMoods();
  $('#notePicked').textContent = '未选';
  renderNotes();
  toast('已存入速记 🌈');
  if (goChat) {
    setView('chat');
    input.value = text ? `我记了一条：${text}` : '我记了一条，但说不清具体是什么。';
    input.focus();
  }
}

function renderNotes() {
  const box = $('#recentNotes');
  box.innerHTML = '';
  const list = state.notes.slice(0, 3);
  if (!list.length) {
    box.innerHTML = '<div class="empty"><span class="empty-emo" aria-hidden="true">🌤️</span>还没有速记。写下第一句，哪怕只有半句。</div>';
    return;
  }
  list.forEach((n) => {
    const el = document.createElement('article');
    el.className = 'entry';
    el.innerHTML = `
      <div class="entry-top"><span>${new Date(n.ts).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span></div>
      <p class="entry-text">${escapeHtml(n.text)}</p>
      ${n.moods.length ? `<div class="entry-moods">${n.moods.map((m) => `<span class="chip">${escapeHtml(m)}</span>`).join('')}</div>` : ''}
      <div class="entry-actions">
        <button class="mini" data-act="copy">复制</button>
        <button class="mini mini--danger" data-act="del">删除</button>
      </div>`;
    el.querySelector('[data-act="copy"]').addEventListener('click', async () => {
      await navigator.clipboard.writeText(n.text + (n.moods.length ? '｜' + n.moods.join('、') : ''));
      toast('已复制');
    });
    el.querySelector('[data-act="del"]').addEventListener('click', () => {
      state.notes = state.notes.filter((x) => x.id !== n.id);
      save(STORE.notes, state.notes);
      renderNotes();
      toast('已删除');
    });
    box.appendChild(el);
  });
}

$('#saveNoteBtn').addEventListener('click', () => saveNote(false));
$('#saveNoteChatBtn').addEventListener('click', () => saveNote(true));

/* ---------------- 日记 ---------------- */
function saveJournal(parsed, raw, btn, opts = {}) {
  const entry = {
    id: uid(),
    savedAt: Date.now(),
    date: parsed.fields['日期'] || todayStr(),
    type: parsed.type,
    fields: parsed.fields,
    raw,
  };
  if (opts.auto) {
    entry.auto = true;
    // 同一天里已有自动存入的一篇时替换它，改稿不会堆成好几篇
    const idx = state.diary.findIndex((e) => e.auto && e.date === entry.date);
    if (idx >= 0) {
      entry.id = state.diary[idx].id;
      state.diary.splice(idx, 1);
    }
  }
  state.diary.unshift(entry);
  state.diary = state.diary.slice(0, 500);
  if (!save(STORE.diary, state.diary)) return false;
  renderDiary();
  if (btn) { btn.disabled = true; btn.textContent = '已存入日记'; }
  toast('已存入日记，可在左侧「日记」里查看');
  return true;
}

function diaryToMarkdown(e) {
  const order = e.type === '正向'
    ? ['日期', '发生的事件', '心情', '心情的原因', '想记住的细节']
    : ['日期', '发生的事件', '感受', '尝试的行动', '下一步计划'];
  return ['# 情绪日记', ''].concat(order.filter((k) => e.fields[k]).map((k) => `**${k}**：${e.fields[k]}`)).join('\n');
}

function renderDiary() {
  const list = $('#diaryList');
  list.innerHTML = '';
  $('#diarySummary').textContent = state.diary.length ? `共 ${state.diary.length} 份` : '还没有日记';
  const badge = $('#diaryCount');
  badge.hidden = !state.diary.length;
  badge.textContent = state.diary.length;

  if (!state.diary.length) {
    list.innerHTML = '<div class="empty"><span class="empty-emo" aria-hidden="true">🌈</span>还没有日记。对话里生成草稿后，点"存为日记"即可留在这台设备上。</div>';
    return;
  }
  state.diary.forEach((e) => {
    const el = document.createElement('article');
    el.className = 'entry';
    const order = e.type === '正向'
      ? ['发生的事件', '心情', '心情的原因', '想记住的细节']
      : ['发生的事件', '感受', '尝试的行动', '下一步计划'];
    el.innerHTML = `
      <div class="entry-top">
        <strong style="color:var(--ink);font-size:13px">${escapeHtml(e.date)}</strong>
        <span class="tag ${e.type === '正向' ? 'tag--warn' : ''}" style="${e.type === '正向' ? '' : 'background:var(--teal-soft);color:var(--teal)'}">${e.type}</span>
      </div>
      <div class="kv" style="grid-template-columns:96px 1fr;margin-top:10px">
        ${order.filter((k) => e.fields[k]).map((k) => `<dt>${k}</dt><dd style="color:var(--ink)">${escapeHtml(e.fields[k])}</dd>`).join('')}
      </div>
      <div class="entry-actions">
        <button class="mini" data-act="copy">复制</button>
        <button class="mini" data-act="md">下载 .md</button>
        <button class="mini mini--danger" data-act="del">删除</button>
      </div>`;
    el.querySelector('[data-act="copy"]').addEventListener('click', async () => {
      await navigator.clipboard.writeText(diaryToMarkdown(e));
      toast('已复制');
    });
    el.querySelector('[data-act="md"]').addEventListener('click', () => download(`${e.date}日记.md`, diaryToMarkdown(e)));
    el.querySelector('[data-act="del"]').addEventListener('click', () => {
      state.diary = state.diary.filter((x) => x.id !== e.id);
      save(STORE.diary, state.diary);
      renderDiary();
      toast('已删除');
    });
    list.appendChild(el);
  });
}

function download(filename, text) {
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

$('#exportBtn').addEventListener('click', () => {
  if (!state.diary.length) return toast('还没有可导出的日记');
  const md = state.diary.slice().reverse().map(diaryToMarkdown).join('\n\n---\n\n');
  download(`心晴日记_${isoDate()}.md`, md);
  toast('已导出');
});

$('#clearBtn').addEventListener('click', () => {
  if (!state.diary.length) return toast('已经是空的');
  if (!confirm('将删除全部日记，无法恢复。确定删除？')) return;
  state.diary = [];
  save(STORE.diary, state.diary);
  renderDiary();
  toast('已全部删除');
});

/* ---------------- 求助 ----------------
   资源卡字段值与 prompt/resources.md 保持一致，改动时两处同步。
   号码逐字照抄：不改写、不补区号、不合并分机。核验人与核验日期见该文件。 */
const RESOURCE = {
  updated: '2026年12月7日',
  rows: [
    { k: '中心全称', v: 'SZU 心理健康教育与咨询中心' },
    { k: '校区与地址', v: '粤海校区：南秋馆 2-3 楼；丽湖校区：文韬楼 129' },
    { k: '24 小时专线', html: '<a class="tel" href="tel:4000982525">400-098-2525</a>' },
    {
      k: '预约电话',
      html:
        '粤海校区 <a class="tel" href="tel:26958879">26958879</a>、<a class="tel" href="tel:26978022">26978022</a>' +
        '；丽湖校区 <a class="tel" href="tel:86930343">86930343</a>',
    },
    {
      k: '预约入口',
      v: '微信公众号菜单「心理服务 → 预约咨询」，需深大统一身份认证登录，校外访问需先经零信任平台',
      copy: '微信公众号「SZU心理健康教育与咨询中心」→ 菜单「心理服务」→「预约咨询」（需统一身份认证；校外需零信任平台）',
    },
    { k: '开放时间', v: '周一至周日 9:00-12:00、14:00-17:00、19:00-22:00（假期值班另行通知）' },
    { k: '夜间紧急通道', v: '24 小时咨询专线 400-098-2525' },
    { k: '是否收费', v: '面向深大在校学生免费' },
    {
      k: '官网与公众号',
      html:
        '<a class="res-link" href="https://xinli.szu.edu.cn/index.htm" target="_blank" rel="noopener noreferrer">xinli.szu.edu.cn</a>' +
        '　公众号「SZU心理健康教育与咨询中心」',
    },
    { k: '可接待方式', v: '线下面对面、咨询热线' },
  ],
};

function renderResources() {
  const box = $('#resList');
  if (!box) return;
  box.innerHTML = RESOURCE.rows
    .map((r) => {
      let val = r.html != null ? r.html : escapeHtml(r.v || '');
      if (r.copy) {
        val += ` <button class="res-copy" type="button" data-copy="${escapeHtml(r.copy)}">复制路径</button>`;
      }
      return `<dt>${escapeHtml(r.k)}</dt><dd>${val}</dd>`;
    })
    .join('');

  box.querySelectorAll('.res-copy').forEach((b) => {
    b.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(b.dataset.copy);
        toast('预约路径已复制');
      } catch {
        toast('复制失败，请长按选择文字');
      }
    });
  });

  const upd = $('#resUpdated');
  if (upd) upd.textContent = RESOURCE.updated;
}

const LEXICON = [
  ['低落', ['提不起劲', '空落落', '委屈', '失落', '麻木']],
  ['焦虑', ['悬着', '赶不上', '心慌', '怕搞砸', '脑子停不下来']],
  ['生气', ['憋屈', '被忽视', '不公平', '想争一句']],
  ['人际', ['被落下', '不好拒绝', '说不出口', '怕麻烦别人']],
  ['身体', ['睡不好', '头疼', '没胃口', '绷着']],
  ['正向', ['松了口气', '被记得', '有点自豪', '踏实']],
];

function renderLexicon() {
  const box = $('#lexicon');
  box.innerHTML = '';
  LEXICON.forEach(([name, words]) => {
    const g = document.createElement('div');
    g.className = 'lex-group';
    g.innerHTML = `<h4>${name}</h4>`;
    const chips = document.createElement('div');
    chips.className = 'chips chips--wrap';
    words.forEach((w) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.textContent = w;
      b.addEventListener('click', () => {
        const ta = $('#noteText');
        ta.value = ta.value ? `${ta.value} ${w}` : w;
        state.noteMoods.add(w);
        renderNoteMoods();
        $('#notePicked').textContent = `已选 ${state.noteMoods.size} 个：${[...state.noteMoods].join('、')}`;
        setView('note');
        toast(`已加入速记：${w}`);
      });
      chips.appendChild(b);
    });
    g.appendChild(chips);
    box.appendChild(g);
  });
}

$('#gotoResource').addEventListener('click', (e) => {
  e.preventDefault();
  $('#resourceCard').scrollIntoView({ behavior: 'smooth', block: 'center' });
});

/* 危机弹层 */
const modal = $('#crisisModal');
function openCrisis() { modal.hidden = false; }
function closeCrisis() { modal.hidden = true; }
$('#crisisBtn').addEventListener('click', openCrisis);
$$('[data-open-crisis]').forEach((b) => b.addEventListener('click', openCrisis));
$('#crisisClose').addEventListener('click', closeCrisis);
modal.addEventListener('click', (e) => { if (e.target === modal) closeCrisis(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.hidden) closeCrisis(); });
$('#crisisToChat').addEventListener('click', () => { closeCrisis(); setView('chat'); });
$('#crisisToHelp').addEventListener('click', () => { closeCrisis(); setView('help'); });

/* ---------------- 排期 ---------------- */
function daysLeft(due) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const d = new Date(due + 'T00:00:00');
  return Math.round((d - today) / 86400000);
}

function sortedTasks() {
  return [...state.tasks].sort((a, b) => {
    const da = daysLeft(a.due), db = daysLeft(b.due);
    if (da !== db) return da - db;
    if (a.imp !== b.imp) return b.imp - a.imp;
    return a.hours - b.hours;
  });
}

function renderPlan() {
  const list = $('#taskList');
  list.innerHTML = '';
  const sorted = sortedTasks();
  const top = $('#topOne');

  if (!sorted.length) {
    list.innerHTML = '<div class="empty"><span class="empty-emo" aria-hidden="true">🌱</span>还没有任务。加两件，就能看出哪件最赶。</div>';
    top.hidden = true;
    $('#weekStrip').innerHTML = '';
    return;
  }

  const first = sorted[0];
  const d0 = daysLeft(first.due);
  top.hidden = false;
  $('#topOneName').textContent = first.name;
  $('#topOneMeta').textContent = (d0 < 0 ? `已逾期 ${-d0} 天` : d0 === 0 ? '今天截止' : `剩 ${d0} 天`) +
    ` · 预计 ${first.hours} 小时 · 重要度 ${['', '低', '中', '高'][first.imp]}`;

  sorted.forEach((t) => {
    const d = daysLeft(t.due);
    const el = document.createElement('div');
    el.className = 'task' + (d < 0 ? ' is-overdue' : '');
    el.innerHTML = `
      <div class="task-main">
        <p class="task-name">${escapeHtml(t.name)}</p>
        <p class="task-meta">${t.due} · 预计 ${t.hours} 小时 · 重要度 ${['', '低', '中', '高'][t.imp]}</p>
      </div>
      <span class="task-days">${d < 0 ? `逾期${-d}天` : d === 0 ? '今天' : `${d}天`}</span>
      <button class="mini mini--danger" data-act="del">删</button>`;
    el.querySelector('[data-act="del"]').addEventListener('click', () => {
      state.tasks = state.tasks.filter((x) => x.id !== t.id);
      save(STORE.tasks, state.tasks);
      renderPlan();
    });
    list.appendChild(el);
  });

  // 七天视图
  const strip = $('#weekStrip');
  strip.innerHTML = '';
  const base = new Date(); base.setHours(0, 0, 0, 0);
  for (let i = 0; i < 7; i++) {
    const d = new Date(base.getTime() + i * 86400000);
    const key = isoDate(d);
    const cell = document.createElement('div');
    cell.className = 'week-day' + (i === 0 ? ' is-today' : '');
    const label = i === 0 ? '今天' : `${d.getMonth() + 1}/${d.getDate()}`;
    const items = state.tasks.filter((t) => t.due === key);
    cell.innerHTML = `<b>${label}</b>` + items.map((t) => `<div class="wd-item" title="${escapeHtml(t.name)}">${escapeHtml(t.name)}</div>`).join('');
    strip.appendChild(cell);
  }
}

$('#addTaskBtn').addEventListener('click', () => {
  const name = $('#taskName').value.trim();
  const due = $('#taskDue').value;
  const hours = Number($('#taskHours').value) || 3;
  if (!name || !due) return toast('把任务名和截止日填上');
  state.tasks.push({ id: uid(), name, due, hours, imp: Number($('#taskImp').value) });
  save(STORE.tasks, state.tasks);
  $('#taskName').value = '';
  renderPlan();
  toast('已加入');
});

$('#sendTopBtn').addEventListener('click', () => {
  const first = sortedTasks()[0];
  if (!first) return;
  const d = daysLeft(first.due);
  const when = d < 0 ? '已经逾期了' : d === 0 ? '今天截止' : `还有 ${d} 天`;
  setView('chat');
  input.value = `「${first.name}」${when}，我还没开始，有点不知道从哪下手。`;
  input.focus();
  input.dispatchEvent(new Event('input'));
});

/* ---------------- 启动 ---------------- */
async function loadConfig() {
  const chip = $('#statusChip');
  const text = $('#statusText');
  try {
    const r = await fetch('/api/config');
    if (r.status === 401) {
      location.replace('/login');
      return;
    }
    const c = await r.json();
    state.configured = Boolean(c.configured);
    if (state.configured) {
      chip.classList.add('is-ok');
      text.textContent = c.model || '已连接';
    } else {
      chip.classList.add('is-demo');
      text.textContent = '演示模式';
      $('#demoNotice').hidden = false;
    }
  } catch {
    chip.classList.add('is-demo');
    text.textContent = '离线';
  }
}

function boot() {
  state.diary = load(STORE.diary, []) || [];
  state.notes = load(STORE.notes, []) || [];
  state.tasks = load(STORE.tasks, []) || [];
  renderNoteMoods();
  renderNotes();
  renderDiary();
  renderResources();
  renderLexicon();
  renderPlan();
  loadConfig();
  $('#taskDue').value = isoDate();
  const initial = location.hash.replace('#', '');
  if (VIEW_META[initial]) setView(initial);
}
boot();
