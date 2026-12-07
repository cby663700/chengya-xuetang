/* 橙芽学堂 · 云端后端（Netlify Functions + Netlify Blobs）
 *
 * 目标：家里电脑关机，网页端和 APP 照样能读写、能出题。
 * 存储全部在 Netlify Blobs（免费版自带），AI 走智谱（Key 只放环境变量）。
 *
 * 路由（netlify.toml 把 /api/* 转发到这里）：
 *   POST /api/sync            孩子端上传当天做题量（取大，防误清）
 *   GET  /api/sync            家长端读汇总视图
 *   POST /api/snap  GET /api/snap   整机快照存取（跨设备回捞）
 *   POST /api/backup GET /api/backup 文本备份
 *   POST /api/remote  GET /api/remote 家长改设置 / 布置任务 / 兑换核销
 *   GET  /api/advice          自查建议列表
 *   POST /api/advice/apply    勾选执行
 *   GET  /api/upgrade         生成一轮自查建议（AI）
 *   GET  /api/status  /api/ping /api/ver /api/bank /api/focus
 *   GET  /api/gen  /api/ai/eval  /api/ai/plan
 */
import crypto from 'node:crypto';

const API_URL = 'https://open.bigmodel.cn/api/paas/v4/chat/completions';
const STORE_NAME = 'chengya';

const STAGE = {
  k: ['幼儿园大班（5-6 岁，基本不识字，靠听题干作答）',
    '10 或 20 以内加减法、数一数、比多少、比大小长短高矮、拼音（声母韵母）、识字（给拼音选字）、量词、反义词、生活常识'],
  g1: ['小学一年级', '20 或 100 以内加减法、文字应用题、拼音、识字、组词、量词、反义词、句子排序'],
  g2: ['小学二年级', '100 以内加减法、乘法口诀、有余数除法、文字应用题、词语搭配、近反义词、成语、量词'],
  g3: ['小学三年级', '多位数乘除、四则混合运算、周长与面积、分数初步、成语、古诗、阅读理解、简单英语单词'],
  g4: ['小学四年级', '四则运算、小数、分数、几何图形、行程问题、成语、古诗、阅读理解、英语单词与句型'],
  g5: ['小学五年级', '小数分数四则、简易方程、面积体积、分数应用题、古诗文、阅读理解、英语句型'],
  g6: ['小学六年级', '分数百分数、比例、圆与圆柱圆锥、复杂应用题、古诗文、阅读理解、英语时态']
};
const SUB = {
  cn: ['语文', '识字、拼音、组词、量词、近反义词、成语、句子、阅读理解'],
  ma: ['数学', '计算、应用题、图形与几何、单位换算'],
  po: ['古诗', '给上句选下句、诗句意思、诗人与朝代、名句出处'],
  en: ['英语', '单词意思、日常用语、简单句型、颜色数字，选项可以用英文']
};
const DEFAULT_SET = {
  goal: 20, read: 1, voice: 'b', lockOn: 1, lockStart: '21:00', lockEnd: '07:00',
  pick: { st: 'k', sub: 'all', u: 'all', num: 20 },
  drill: { op: 'add', max: 10, num: 30 },
  diff: 0, hwSplit: [],
  rewards: [
    { id: 'tv', n: '看电视 30 分钟', pt: 30, min: 30, ic: 'tv' },
    { id: 'game', n: '玩游戏 20 分钟', pt: 20, min: 20, ic: 'gm' },
    { id: 'snack', n: '挑一个零食', pt: 15, min: 0, ic: 'sk' }
  ],
  v: 0
};
const ACTS = {
  goal: '每日目标', round: '每轮题量', pick_sub: '练一练学科',
  drill_op: '口算运算', drill_max: '口算范围', drill_num: '口算题量',
  lock: '锁屏时段', task: '布置任务', gen: '生成题库'
};
const SUBNAME = { all: '全部', cn: '语文', ma: '数学', po: '古诗', en: '英语' };

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
};

function js(o, code) {
  return new Response(JSON.stringify(o), {
    status: code || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, CORS)
  });
}
function bad(msg, code) { return js({ ok: false, msg }, code || 200); }
function now() { return Math.floor(Date.now() / 1000); }
function num(v, d) { const n = parseInt(v, 10); return Number.isFinite(n) ? n : (d || 0); }
function imax(a, b) { return num(a) >= num(b) ? num(a) : num(b); }
function jstr(v) { try { return typeof v === 'string' ? v : JSON.stringify(v || {}); } catch (e) { return '{}'; } }
function jparse(v) { try { return typeof v === 'string' ? (JSON.parse(v) || {}) : (v || {}); } catch (e) { return {}; } }

/* ---------- 存储层 ---------- */
let _store = null;
async function store() {
  if (globalThis.__CY_STORE__) return globalThis.__CY_STORE__;   // 本地自测注入
  if (_store) return _store;
  const m = await import('@netlify/blobs');
  _store = m.getStore({ name: STORE_NAME, consistency: 'strong' });
  return _store;
}
async function sget(key, def) {
  try {
    const s = await store();
    const v = await s.get(key, { type: 'json' });
    return v === null || v === undefined ? (def === undefined ? {} : def) : v;
  } catch (e) {
    if (String(e).indexOf('not found') >= 0 || String(e).indexOf('404') >= 0) return def === undefined ? {} : def;
    throw e;
  }
}
async function sset(key, obj) {
  const s = await store();
  await s.setJSON(key, obj);
  return obj;
}
async function slist(prefix) {
  try {
    const s = await store();
    const r = await s.list({ prefix });
    return (r && r.blobs) || [];
  } catch (e) { return []; }
}

/* ---------- 设置 ---------- */
async function remoteSet() {
  const d = await sget('set', {});
  const out = JSON.parse(JSON.stringify(DEFAULT_SET));
  if (d && typeof d === 'object') for (const k in DEFAULT_SET) if (k in d) out[k] = d[k];
  out.voice = 'b';
  return out;
}
async function saveSet(chg) {
  const cur = await remoteSet();
  if (!chg || typeof chg !== 'object') return cur;
  if ('goal' in chg) { const v = num(chg.goal); if (v) cur.goal = Math.max(5, Math.min(60, v)); }
  if ('read' in chg) cur.read = num(chg.read) ? 1 : 0;
  if ('lockOn' in chg) cur.lockOn = num(chg.lockOn) ? 1 : 0;
  if ('voice' in chg) cur.voice = 'b';
  for (const k of ['lockStart', 'lockEnd']) {
    if (k in chg) {
      const mm = String(chg[k] || '').match(/^\s*(\d{1,2}):(\d{2})\s*$/);
      if (mm && Number(mm[1]) < 24 && Number(mm[2]) < 60) cur[k] = String(Number(mm[1])).padStart(2, '0') + ':' + mm[2];
    }
  }
  if (chg.pick && typeof chg.pick === 'object') {
    const p = Object.assign({}, cur.pick);
    if (chg.pick.st && (chg.pick.st in STAGE)) p.st = chg.pick.st;
    if (chg.pick.sub !== undefined) p.sub = (chg.pick.sub === 'all' || chg.pick.sub in SUB) ? chg.pick.sub : p.sub;
    if (chg.pick.num !== undefined) p.num = Math.max(5, Math.min(60, num(chg.pick.num, 20)));
    cur.pick = p;
  }
  if (chg.drill && typeof chg.drill === 'object') {
    const d = Object.assign({}, cur.drill);
    if (chg.drill.op) d.op = String(chg.drill.op).slice(0, 8);
    if (chg.drill.max !== undefined) d.max = Math.max(1, Math.min(100, num(chg.drill.max, 10)));
    if (chg.drill.num !== undefined) d.num = Math.max(5, Math.min(60, num(chg.drill.num, 30)));
    cur.drill = d;
  }
  if (chg.diff !== undefined) cur.diff = Math.max(0, Math.min(3, num(chg.diff)));
  if (Array.isArray(chg.rewards)) cur.rewards = chg.rewards.slice(0, 12);
  if (Array.isArray(chg.hwSplit)) cur.hwSplit = chg.hwSplit.slice(0, 20);
  cur.v = num(cur.v) + 1;
  await sset('set', cur);
  return cur;
}

/* ---------- 任务 / 兑换 ---------- */
async function taskList() {
  const d = await sget('tasks', { items: [] });
  const items = Array.isArray(d.items) ? d.items : [];
  return items.filter(x => x && typeof x === 'object').slice(0, 30);
}
async function redeemList() {
  const d = await sget('redeem', { items: [] });
  const items = Array.isArray(d.items) ? d.items : [];
  return items.filter(x => x && typeof x === 'object').slice(0, 60);
}

/* ---------- 同步：孩子端上传 ---------- */
async function syncPut(body) {
  const t = now();
  let dev = String(body.device || '').slice(0, 40);
  if (!dev) dev = 'dev-' + crypto.createHash('sha1').update(String(body.ip || '')).digest('hex').slice(0, 8);
  const days = (body.days && typeof body.days === 'object') ? body.days : {};
  const key = 'dev/' + dev;
  const old = await sget(key, null);
  const dd = (old && old.days) ? old.days : {};
  let rows = 0;
  for (const date in days) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const v = days[date];
    if (!v || typeof v !== 'object') continue;
    let nn = num(v.n), nc = num(v.c), nsec = num(v.sec), ng = num(v.g);
    const o = dd[date];
    if (o && nn < num(o.n)) {   // 取大：设备本地被清过也不能把历史抹成 0
      nn = imax(nn, o.n); nc = imax(nc, o.c); nsec = imax(nsec, o.sec); ng = imax(ng, o.g);
    }
    dd[date] = { n: nn, c: nc, sec: nsec, g: ng };
    rows++;
  }
  const rec = {
    device: dev,
    child: String(body.child || '').slice(0, 20),
    total: Math.max(num(body.total), old ? num(old.total) : 0),
    totalRight: Math.max(num(body.totalRight), old ? num(old.totalRight) : 0),
    games: Math.max(num(body.games), old ? num(old.games) : 0),
    wrongCnt: Math.max(num(body.wrongCnt), old ? num(old.wrongCnt) : 0),
    sub: body.sub || (old ? old.sub : {}),
    study: body.study || (old ? old.study : {}),
    studyBy: body.studyBy || (old ? old.studyBy : {}),
    ver: num(body.ver),
    ts: t,
    days: dd
  };
  await sset(key, rec);
  await sset('meta', { last: t, lastDev: dev, ver: num(body.ver) });
  return { ok: true, updated: t, days: rows, device: dev };
}

/* ---------- 同步：家长端汇总视图 ---------- */
async function syncView() {
  const blobs = await slist('dev/');
  const days = {};
  const devs = [];
  let best = null, bestScore = -1;
  for (const b of blobs) {
    const dev = b.key.slice(4);
    const r = await sget(b.key, null);
    if (!r) continue;
    devs.push({ device: dev, ts: num(r.ts) });
    const d = r.days || {};
    for (const date in d) {
      const v = d[date] || {};
      const cur = days[date] || { n: 0, c: 0, sec: 0, g: 0 };
      days[date] = { n: cur.n + num(v.n), c: cur.c + num(v.c), sec: cur.sec + num(v.sec), g: cur.g + num(v.g) };
    }
    const score = jstr(r.sub).length + jstr(r.study).length;
    if (score > bestScore || (score === bestScore && num(r.total) > num(best && best.total))) {
      best = r; bestScore = score;
    }
  }
  if (!best && !devs.length) return { ok: true, empty: true, days: {}, devices: [] };
  const daySum = Object.keys(days).reduce((a, k) => a + num(days[k].n), 0);
  const dayRight = Object.keys(days).reduce((a, k) => a + num(days[k].c), 0);
  const upd = Math.max(num(best && best.ts), ...devs.map(x => num(x.ts)), 0);
  return {
    ok: true, src: 'cloud', child: (best && best.child) || '',
    days, devices: devs, device: (best && best.device) || '',
    total: Math.max(num(best && best.total), daySum),
    totalRight: Math.max(num(best && best.totalRight), dayRight),
    games: num(best && best.games), wrongCnt: num(best && best.wrongCnt),
    sub: jparse(best && best.sub), study: jparse(best && best.study), studyBy: jparse(best && best.studyBy),
    ver: num(best && best.ver), updated: upd, dayCount: Object.keys(days).length
  };
}

/* ---------- 整机快照（取大合并） ---------- */
function snapMerge(old, neu) {
  if (!old || !Object.keys(old).length) return neu;
  if (!neu || typeof neu !== 'object') return old;
  const out = Object.assign({}, old);
  for (const k of ['pt', 'ptAll', 'total', 'totalRight']) out[k] = imax(old[k], neu[k]);
  out.ts = imax(old.ts, neu.ts);
  const days = Object.assign({}, old.days || {});
  for (const d in (neu.days || {})) {
    const v = neu.days[d];
    if (!v || typeof v !== 'object') continue;
    const o = days[d] || {};
    days[d] = { n: imax(o.n, v.n), c: imax(o.c, v.c), sec: imax(o.sec, v.sec), r: imax(o.r, v.r), g: imax(o.g, v.g) };
  }
  out.days = days;
  const cp = Array.isArray(old.cp) ? old.cp.slice() : [];
  const seen = {};
  for (const c of cp) if (c && typeof c === 'object') seen[String(c.at) + '|' + String(c.id)] = 1;
  for (const c of (Array.isArray(neu.cp) ? neu.cp : [])) {
    if (!c || typeof c !== 'object') continue;
    const k2 = String(c.at) + '|' + String(c.id);
    if (seen[k2]) continue;
    seen[k2] = 1; cp.push(c);
  }
  out.cp = cp;
  for (const k in neu) if (!(k in out) || out[k] === undefined || out[k] === null) out[k] = neu[k];
  return out;
}

/* ---------- AI ---------- */
function envKey(env) {
  return (env && (env.ZHIPU_KEY || env.ZHIPU || env.AI_KEY)) || (globalThis.__CY_KEY__ || '');
}
async function ask(env, prompt, temp, maxtok) {
  const key = envKey(env);
  if (!key) return { ok: false, msg: '云端还没配 ZHIPU_KEY（Netlify 环境变量里加一条就好）' };
  let r;
  try {
    r = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({
        model: (env && env.MODEL) || 'glm-4-air',
        messages: [{ role: 'user', content: prompt }],
        temperature: temp, max_tokens: maxtok
      })
    });
  } catch (e) { return { ok: false, msg: '连不上智谱：' + String(e).slice(0, 60) }; }
  if (!r.ok) {
    const txt = await r.text().catch(() => '');
    return { ok: false, msg: '智谱返回 ' + r.status + ' ' + String(txt).slice(0, 80) };
  }
  try {
    const j = await r.json();
    const c = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    return { ok: true, text: c || '' };
  } catch (e) { return { ok: false, msg: '响应解析失败' }; }
}
function extract(text) {
  if (!text) return null;
  let t = String(text).trim().replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```\s*$/, '');
  t = t.replace(/[""]/g, '"').replace(/['']/g, "'");
  try { const v = JSON.parse(t); if (v && typeof v === 'object') return v; } catch (e) { }
  for (const [op, cl] of [['[', ']'], ['{', '}']]) {
    const i = t.indexOf(op);
    if (i < 0) continue;
    let depth = 0, instr = false, esc = false;
    for (let j = i; j < t.length; j++) {
      const ch = t[j];
      if (instr) {
        if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') instr = false;
      } else {
        if (ch === '"') instr = true;
        else if (ch === op) depth++;
        else if (ch === cl) {
          depth--;
          if (depth === 0) {
            const seg = t.slice(i, j + 1);
            try { return JSON.parse(seg); } catch (e) { }
            try { return JSON.parse(seg.replace(/,\s*([\]}])/g, '$1')); } catch (e) { }
            break;
          }
        }
      }
    }
  }
  return null;
}
function buildPrompt(n, weak, st, sub) {
  const s = STAGE[st] || STAGE.k;
  const hint = weak ? '孩子最近在【' + weak + '】上错得比较多，这次多出几道这个方向。' : '';
  let scope, englishOk, typesLine, diffLine;
  if (sub && sub !== 'all' && SUB[sub]) {
    scope = '本批 ' + n + ' 道全部是【' + SUB[sub][0] + '】题。';
    typesLine = '3. 只出【' + SUB[sub][0] + '】这一个科目的题，绝对不要出别的科目。题型只能是：' + SUB[sub][1] + '。';
    diffLine = '1. 难度对齐' + s[0] + '这个学段的正常水平：出这个学段孩子平时做的题，不要退回到更简单的学段，也不要超纲。';
    englishOk = sub === 'en' ? '英语题的选项可以用英文单词。' : '不要出现英文。';
  } else {
    scope = '本批 ' + n + ' 道题覆盖语文、数学、生活常识，比例大致 4:4:2。';
    typesLine = '3. 题型只能在这些里面选：' + s[1] + '。';
    diffLine = '1. 学段严格对齐：' + s[0] + '。只出这个学段能做的题，不要超纲。';
    englishOk = '不要出现英文。';
  }
  const parts = [
    '你是给' + s[0] + '孩子出题的老师。', scope, '硬性要求：', diffLine,
    '2. 每题 3 个选项，只有 1 个正确，另外 2 个是明显错的干扰项，不要出现两个正确答案。',
    typesLine,
    '4. 题干口语化，不超过 30 个字；选项不超过 6 个字；' + englishOk,
    '5. 绝对不要出填空题，孩子还不会打字。',
    '6. tip 是给孩子的解析，20 字以内，说清楚为什么。',
    '7. say 是把题干改写成适合朗读的口语（例如“3+2=?”写成“三加二，等于几？”）。',
    '8. ans 必须逐字照抄 a 里那个正确答案的原文，不能写序号；先排选项再确定 ans，ans 在什么位置都可以。',
    '9. 题干里的数字和情境必须符合常识，不要出现现实里不存在的情况。',
    '10. 出完自己过一遍：如果这道题连低一两个年级的孩子都能一眼答对，说明出浅了，换一道。'
  ];
  if (hint) parts.push(hint);
  parts.push('只输出 JSON 数组，不要解释、不要 markdown 代码块。格式：');
  parts.push('[{"q":"3加2等于几？","a":["4","5","6"],"ans":"5","tip":"3后面再数两个就是5","say":"三加二，等于几？"}]');
  return parts.join('\n');
}
function cleanItems(arr, st, sub) {
  const out = [], seen = {};
  if (!Array.isArray(arr)) return out;
  for (const it of arr) {
    if (!it || typeof it.q !== 'string' || !Array.isArray(it.a)) continue;
    const q = it.q.trim();
    if (!q || q.length > 60 || seen[q]) continue;
    const a = [];
    for (const x of it.a) { if (typeof x === 'string' && x.trim() && a.length < 4) a.push(x.trim().slice(0, 12)); }
    if (a.length < 2) continue;
    let k = -1;
    if (typeof it.k === 'number') k = it.k;
    if ((k < 0 || k >= a.length) && typeof it.ans === 'string') {
      const want = it.ans.replace(/\s/g, '');
      for (let m = 0; m < a.length; m++) if (a[m].replace(/\s/g, '') === want) { k = m; break; }
    }
    if (k < 0 || k >= a.length) continue;
    seen[q] = 1;
    const subId = (sub !== 'all' && SUB[sub]) ? sub : 'cn';
    out.push({
      q: q.slice(0, 60), a, k, tip: String(it.tip || '').slice(0, 40),
      say: String(it.say || q).slice(0, 80), subject: SUB[subId][0], lv: st, sub: subId
    });
  }
  return out;
}
function stuSummary(info) {
  if (!info || typeof info !== 'object') return '还没有学习数据';
  const parts = [];
  const t = num(info.total), r = num(info.right);
  if (t) parts.push('累计 ' + t + ' 题、正确率 ' + Math.round(r * 100 / Math.max(1, t)) + '%');
  const sb = info.sub || {};
  for (const name of ['语文', '数学', '认知']) {
    const v = sb[name];
    if (v && typeof v === 'object' && num(v.n) >= 5) {
      parts.push(name + ' ' + num(v.n) + ' 题、正确率 ' + Math.round(num(v.c) * 100 / Math.max(1, num(v.n))) + '%');
    }
  }
  const w = info.wrong || {}, wk = Object.keys(w);
  if (wk.length) {
    wk.sort((x, y) => num(w[y]) - num(w[x]));
    parts.push('错得最多的是 ' + wk.slice(0, 4).map(x => x + '(' + w[x] + '次)').join('、'));
  }
  const days = info.days || [];
  if (Array.isArray(days) && days.length) {
    parts.push('最近几天做题量 ' + days.slice(-7).map(d => num(d && d.n !== undefined ? d.n : d)).join('、'));
  }
  return parts.length ? parts.join('；') : '还没有学习数据';
}
async function doGen(env, params) {
  const n = Math.max(1, Math.min(10, num(params.get('n'), 5)));
  let st = params.get('st') || 'k'; if (!STAGE[st]) st = 'k';
  let sub = params.get('sub') || 'all'; if (sub !== 'all' && !SUB[sub]) sub = 'all';
  const weak = params.get('weak') || '';
  const prompt = buildPrompt(n, weak, st, sub);
  let last = '';
  for (let i = 0; i < 2; i++) {
    const r = await ask(env, prompt, 0.85, 1400);
    if (!r.ok) return js({ ok: false, msg: r.msg });
    last = r.text || '';
    const j = extract(last);
    const arr = Array.isArray(j) ? j : ((j && (j.items || j.data || j.questions)) || []);
    const items = cleanItems(arr, st, sub);
    if (items.length) {
      const bank = await sget('bank', { items: [] });
      const old = Array.isArray(bank.items) ? bank.items : [];
      await sset('bank', { items: items.concat(old).slice(0, 400), at: now() });
      return js({ ok: true, added: items.length, total: items.length + old.length, items, st, sub, cloud: true });
    }
  }
  return js({ ok: false, msg: '模型返回的不是合法 JSON', raw: String(last).slice(0, 200) });
}

/* ---------- 建议 ---------- */
async function adviceList() {
  const d = await sget('advice', { items: [], at: 0 });
  return d && Array.isArray(d.items) ? d : { items: [], at: 0 };
}
async function applyOne(it, env) {
  const act = String(it.act || '');
  const pm = (it.param && typeof it.param === 'object') ? it.param : {};
  if (!ACTS[act]) {
    const need = await sget('need', { items: [] });
    const ls = Array.isArray(need.items) ? need.items : [];
    ls.unshift({ title: it.title, why: it.why, when: now() });
    await sset('need', { items: ls.slice(0, 50) });
    return [true, '已记进需求清单，等下一版一起做'];
  }
  if (act === 'goal') { await saveSet({ goal: pm.v }); return [true, '每日目标改成 ' + pm.v + ' 题']; }
  if (act === 'round') {
    const cur = await remoteSet(); const pk = Object.assign({}, cur.pick, { num: pm.v });
    await saveSet({ pick: pk }); return [true, '每轮改成 ' + pm.v + ' 题'];
  }
  if (act === 'pick_sub') {
    const cur = await remoteSet(); const pk = Object.assign({}, cur.pick, { sub: pm.v });
    await saveSet({ pick: pk }); return [true, '练一练学科改成 ' + (SUBNAME[pm.v] || pm.v)];
  }
  if (act === 'drill_op' || act === 'drill_max' || act === 'drill_num') {
    const cur = await remoteSet(); const dl = Object.assign({}, cur.drill);
    dl[act.split('_')[1]] = pm.v; await saveSet({ drill: dl });
    return [true, '口算设置已更新（' + ACTS[act] + '）'];
  }
  if (act === 'lock') { await saveSet({ lockStart: pm.s, lockEnd: pm.e, lockOn: 1 }); return [true, '锁屏改成 ' + pm.s + '–' + pm.e]; }
  if (act === 'task') {
    const add = {
      st: 'k', sub: (pm.sub && SUB[pm.sub]) ? pm.sub : 'ma', num: Math.max(5, Math.min(60, num(pm.num, 10))),
      note: String(pm.note || '自主更新布置').slice(0, 40), id: 't' + Date.now(), when: now(), done: 0
    };
    const items = [add].concat(await taskList());
    await sset('tasks', { items: items.slice(0, 30) });
    return [true, '已布置 ' + add.num + ' 题的任务'];
  }
  if (act === 'gen') {
    const r = await doGen(env, new URLSearchParams('n=' + (pm.n || 5) + '&st=' + (pm.st || 'k') + '&sub=' + (pm.sub || 'all')));
    const j = await r.json();
    if (j.ok) return [true, '题库新增 ' + j.added + ' 道'];
    return [false, '生成失败：' + (j.msg || '未知原因')];
  }
  return [false, '不认识的动作'];
}

/* ---------- 版本 ---------- */
async function verInfo() {
  const d = await sget('ver', null);
  if (d && d.ver) return d;
  try {
    const r = await fetch('https://cby663700.github.io/chengya-xuetang/app_ver.json?_=' + now(), { cache: 'no-store' });
    if (r.ok) {
      const j = await r.json();
      if (j && j.ver) { await sset('ver', j); return j; }
    }
  } catch (e) { }
  return { ver: 'v39', notes: '', size: '75.2 MB', force: 0, url: 'https://cby663700.github.io/chengya-xuetang/' };
}

/* ---------- 主入口 ---------- */
function apiPath(u) {
  let p = u.pathname.replace(/\/+$/, '') || '/';
  const i = p.indexOf('/api');
  if (i >= 0) p = p.slice(i + 4) || '/';
  if (!p.startsWith('/')) p = '/' + p;
  return p;
}

export default async (req, context) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const u = new URL(req.url);
  const p = apiPath(u);
  const q = u.searchParams;
  const env = (context && context.env) || process.env || {};

  try {
    if (p === '/ping' || p === '/api/ping') return js({ ok: true, t: now(), cloud: 'netlify', ts: new Date().toISOString() });

    if (p === '/status') {
      const m = await sget('meta', {});
      const st = await remoteSet();
      return js({
        ok: true, cloud: 'netlify', hasKey: !!envKey(env), keyOk: !!envKey(env),
        model: (env && env.MODEL) || 'glm-4-air', relay: 'netlify',
        count: 0, auto: 1, weak: '', last: num(m.last), lastDev: m.lastDev || '',
        pub: '', pubOk: 1, lan: '', quiz: 'student.html', parent: 'parent.html',
        set: { goal: st.goal, lockOn: st.lockOn, lockStart: st.lockStart, lockEnd: st.lockEnd, pick: st.pick }
      });
    }

    if (p === '/ver') { const v = await verInfo(); return js(Object.assign({ ok: true, focusEnd: 0 }, v)); }
    if (p === '/bank') {
      const b = await sget('bank', { items: [] });
      return js({ ok: true, items: Array.isArray(b.items) ? b.items : [], cloud: true });
    }
    if (p === '/focus') {
      const st = await remoteSet();
      return js({ ok: true, on: st.lockOn ? 1 : 0, start: st.lockStart, end: st.lockEnd, focusEnd: 0 });
    }
    if (p === '/setkey') return bad('云端版的 Key 存在 Netlify 环境变量里，不能从页面改');
    if (p === '/pub/fix') return bad('已经是云端了，不用再开隧道');
    if (p === '/tts') return bad('云端不合成语音，用设备自带语音或本地语音包', 404);
    if (p === '/report' || p === '/auto') return js({ ok: true });

    if (p === '/gen') return await doGen(env, q);

    if (p === '/ai/eval') {
      let info = {};
      try { info = JSON.parse(q.get('d') || '{}'); } catch (e) { }
      const summary = stuSummary(info);
      const p0 = info.pick || {};
      const cur = (p0 && STAGE[p0.st]) ? p0.st : 'k';
      const prompt =
        '你是「橙芽学堂」家庭学习系统的学情分析师。系统覆盖幼小衔接到小学六年级的语文、数学、古诗、英语，孩子主要靠听题作答，每题有耗时记录。\n' +
        '这孩子现在练的是【' + STAGE[cur][0] + '】这一档，请严格站在这一档的难度上给建议，不要建议跳级，也不要拿高年级标准评价他。\n' +
        '孩子的数据：' + summary + '\n请做三件事：\n' +
        '1. text：60 字以内说清他现在最该补什么。要具体到题型，比如「20 以内进位加法」而不是「数学基础差」；不要客套。\n' +
        '2. dirs：给 2 条具体可执行的练习方向，每条 act 在 30 字以内，要能落到「练什么题型、每天几道、练几天」。\n' +
        '3. 如果当前练习范围明显不合适，在 text 里点名该往哪个方向调，但最多只在相邻一档内调整。\n' +
        '只输出 JSON：{"text":"...","dirs":[{"area":"数学","act":"..."}]}';
      const r = await ask(env, prompt, 0.4, 900);
      if (!r.ok) return bad(r.msg);
      let j = extract(r.text);
      if (Array.isArray(j)) j = j[0];
      if (!j || typeof j !== 'object') return bad('模型返回格式异常');
      const dirs = [];
      for (const d of (j.dirs || [])) {
        if (d && d.act && dirs.length < 3) dirs.push({ area: String(d.area || '').slice(0, 10), act: String(d.act).slice(0, 60) });
      }
      return js({ ok: true, text: String(j.text || '').slice(0, 200), dirs, summary });
    }

    if (p === '/ai/plan') {
      let info = {};
      try { info = JSON.parse(q.get('d') || '{}'); } catch (e) { }
      const summary = stuSummary(info);
      const keys = Object.keys(STAGE);
      const p0 = info.pick || {};
      const cur = (p0 && STAGE[p0.st]) ? p0.st : 'k';
      const ci = keys.indexOf(cur);
      const near = keys.slice(Math.max(0, ci - 1), Math.min(keys.length, ci + 2));
      const prompt =
        '你是「橙芽学堂」的练习规划师。学段：' + keys.map(k => k + '=' + STAGE[k][0]).join('、') + '。\n' +
        '学科：' + Object.keys(SUB).map(k => k + '=' + SUB[k][0]).join('、') + '。\n' +
        '这孩子现在练的是【' + STAGE[cur][0] + '】。\n' +
        '硬约束：st 只能在这些里选 —— ' + near.map(k => k + '=' + STAGE[k][0]).join('、') + '。' +
        '只有当前档正确率连续多天超过 95% 才能升一档；正确率低于 60% 才降一档；其余保持。禁止跳级。\n' +
        '孩子数据：' + summary + '\n请给出下一轮最该练的范围：sub 填学科 id 或 all，num 是 10 到 30 的整数。\n' +
        '只输出 JSON：{"st":"k","sub":"ma","num":20,"why":"30字以内说明理由"}';
      const r = await ask(env, prompt, 0.3, 500);
      if (!r.ok) return bad(r.msg);
      let j = extract(r.text);
      if (Array.isArray(j)) j = j[0];
      if (!j || typeof j !== 'object') return bad('模型返回格式异常');
      let st3 = String(j.st || cur).trim(); if (near.indexOf(st3) < 0) st3 = cur;
      let sub3 = String(j.sub || 'all').trim(); if (sub3 !== 'all' && !SUB[sub3]) sub3 = 'all';
      const num3 = Math.max(10, Math.min(30, num(j.num, 20)));
      return js({ ok: true, pick: { st: st3, sub: sub3, u: 'all', num: num3 }, why: String(j.why || '').slice(0, 80), summary });
    }

    if (p === '/ai/teach') {
      const qs = q.get('q') || '';
      if (!qs) return bad('没有题目');
      const r = await ask(env, '你是小学老师，用一句不超过 40 字的口语给孩子讲清这道题：' + qs + '。只输出这句话。', 0.5, 200);
      if (!r.ok) return bad(r.msg);
      return js({ ok: true, text: String(r.text || '').slice(0, 120) });
    }

    if (p === '/ai/ocr') return bad('云端版暂时不接拍照识别，先在家里电脑开着时录作业');

    if (p === '/sync') {
      if (req.method === 'POST') {
        let body = {};
        try { body = await req.json(); } catch (e) { return bad('不是合法 JSON'); }
        if (!body || typeof body !== 'object') return bad('格式不对');
        delete body.pin;
        return js(await syncPut(body));
      }
      return js(await syncView());
    }

    if (p === '/snap') {
      if (req.method === 'POST') {
        let body = {};
        try { body = await req.json(); } catch (e) { return bad('不是合法 JSON'); }
        const d = (body && body.data) ? body.data : body;
        if (body && body.reset) { await sset('snap', { ok: true, empty: true, reset: now() }); return js({ ok: true, reset: true }); }
        const old = await sget('snap', {});
        const merged = snapMerge(old.data || {}, d || {});
        merged.ts = imax(merged.ts, now());
        await sset('snap', { ok: true, data: merged, updated: now() });
        return js({ ok: true, updated: now(), data: merged });
      }
      const s = await sget('snap', {});
      return js({ ok: true, data: s.data || {}, updated: num(s.updated) });
    }

    if (p === '/backup') {
      if (req.method === 'POST') {
        let body = {};
        try { body = await req.json(); } catch (e) { return bad('不是合法 JSON'); }
        await sset('backup', { data: body && (body.data || body), updated: now() });
        return js({ ok: true, updated: now() });
      }
      const b = await sget('backup', {});
      return js({ ok: true, data: b.data || null, updated: num(b.updated) });
    }

    if (p === '/remote') {
      if (req.method === 'GET') {
        const set = await remoteSet();
        return js({ ok: true, cloud: true, set, tasks: await taskList(), redeem: await redeemList() });
      }
      let body = {};
      try { body = await req.json(); } catch (e) { return bad('不是合法 JSON'); }
      if (!body || typeof body !== 'object') return bad('格式不对');
      let chg = body.set;
      if (!chg || typeof chg !== 'object') chg = Array.isArray(body.rewards) ? { rewards: body.rewards } : null;
      if (chg) await saveSet(chg);
      let items = await taskList();
      if (body.task && typeof body.task === 'object') {
        const add = Object.assign({}, body.task);
        add.id = 't' + Date.now();
        add.when = now(); add.done = 0;
        add.st = (add.st && add.st in STAGE) ? add.st : 'k';
        add.sub = (add.sub === 'all' || (add.sub && add.sub in SUB)) ? add.sub : 'all';
        add.num = Math.max(5, Math.min(60, num(add.num, 10)));
        add.note = String(add.note || '').slice(0, 40);
        items = [add].concat(items);
        await sset('tasks', { items: items.slice(0, 30) });
      }
      if (body.done) {
        for (const x of items) if (String(x.id) === String(body.done)) { x.done = 1; x.doneAt = now(); }
        await sset('tasks', { items });
      }
      if (body.del) {
        items = items.filter(x => String(x.id) !== String(body.del));
        await sset('tasks', { items });
      }
      if (body.redeem && typeof body.redeem === 'object') {
        const rd = body.redeem;
        const rl = (await redeemList());
        rl.unshift({
          n: String(rd.n || '奖励').slice(0, 16), pt: num(rd.pt), min: num(rd.min),
          rid: String(rd.rid || '').slice(0, 12), dev: String(rd.dev || '').slice(0, 24),
          at: now(), when: new Date().toLocaleString('zh-CN', { hour12: false }), used: 0
        });
        await sset('redeem', { items: rl.slice(0, 60) });
      }
      if (body.useRedeem !== undefined && body.useRedeem !== null && String(body.useRedeem) !== '') {
        const rl = await redeemList();
        for (const x of rl) if (String(x.at) === String(body.useRedeem)) { x.used = 1; x.usedAt = now(); }
        await sset('redeem', { items: rl });
      }
      return js({ ok: true, set: await remoteSet(), tasks: await taskList(), redeem: await redeemList() });
    }

    if (p === '/advice') {
      const d = await adviceList();
      return js({ ok: true, items: d.items || [], at: num(d.at) });
    }

    if (p === '/advice/apply') {
      let body = {};
      try { body = await req.json(); } catch (e) { return bad('不是合法 JSON'); }
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      if (!ids.length) return bad('没有勾选任何一项');
      const d = await adviceList();
      const res = [];
      let hit = 0;
      for (const it of (d.items || [])) {
        if (!it || ids.indexOf(String(it.id)) < 0) continue;
        hit++;
        if (it.done) { res.push({ id: it.id, title: it.title, ok: true, msg: '之前已经更新过了，跳过' }); continue; }
        let ok = false, msg = '';
        try { [ok, msg] = await applyOne(it, env); } catch (e) { ok = false; msg = '出错：' + String(e).slice(0, 40); }
        it.done = ok ? 1 : 0; it.doneAt = now(); it.res = msg;
        res.push({ id: it.id, title: it.title, ok, msg });
      }
      if (!hit) return bad('勾选的项已经失效，点「重新自查」刷新一下');
      await sset('advice', d);
      return js({ ok: true, results: res, set: await remoteSet(), count: (d.items || []).length });
    }

    if (p === '/upgrade') {
      // 自查：拿现有数据让模型给可执行建议，落成 items 供勾选
      const v = await syncView();
      const st = await remoteSet();
      let info = { total: v.total, right: v.totalRight, sub: v.sub, wrong: v.wrongCnt, pick: st.pick };
      try { info = Object.assign(info, JSON.parse(q.get('d') || '{}')); } catch (e) { }
      const summary = stuSummary(info);
      const prompt =
        '你是「橙芽学堂」的系统自查助手。家长端可以执行这些动作：' +
        Object.keys(ACTS).map(k => k + '=' + ACTS[k]).join('、') + '。\n' +
        '孩子数据：' + summary + '\n当前设置：每日目标 ' + st.goal + ' 题，练一练范围 ' +
        (SUBNAME[st.pick.sub] || st.pick.sub) + '、每轮 ' + st.pick.num + ' 题，锁屏 ' +
        st.lockStart + '–' + st.lockEnd + '。\n' +
        '请给 2-4 条现在就能执行的调整，每条都必须是上面动作里的一个，param 要能直接填进去。\n' +
        '如果是必须改代码才能做的，act 留空，写进 title 里。\n' +
        '只输出 JSON 数组：[{"title":"把每日目标调到15题","why":"最近三天都没做完20题","act":"goal","param":{"v":15}}]';
      const r = await ask(env, prompt, 0.5, 900);
      if (!r.ok) return bad(r.msg);
      let j = extract(r.text);
      const arr = Array.isArray(j) ? j : ((j && (j.items || j.data)) || []);
      const items = [];
      for (const it of arr) {
        if (!it || !it.title) continue;
        items.push({
          id: 'a' + Date.now() + items.length,
          title: String(it.title).slice(0, 40),
          why: String(it.why || '').slice(0, 60),
          act: (it.act && ACTS[it.act]) ? it.act : '',
          param: (it.param && typeof it.param === 'object') ? it.param : {},
          done: 0, when: now()
        });
        if (items.length >= 6) break;
      }
      await sset('advice', { items, at: now() });
      return js({ ok: true, items, count: items.length, cloud: true });
    }

    return bad('not found: ' + p, 404);
  } catch (e) {
    return js({ ok: false, msg: '云端内部错误：' + String(e).slice(0, 120) }, 500);
  }
};
