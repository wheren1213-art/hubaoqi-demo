// recorder.js — 试玩记录器 v2（2026-12-11，164/166 单）
//
// 定位没变：**纯旁观者**。不读 SIM、不读 UI、不读 CMD；所有内容由装配层（main.js）递进来。
// 这一版与 v1 的区别：
//   · 按局存：一局一条，game_id = 时间 + 种子；命令带 game_id，不再挤在一个 300 条列表里。
//   · 存储换 IndexedDB：每局单独一条，旧 localStorage 的 hubaoqi.rec.v1 迁成一局 legacy。
//   · 统一导出：结束只落盘，玩家点面板才把所有未导出的局合成一个 JSON 下载。
//   · 默认开关：本机默认记、线上默认不记、?rec=0 任何地址都不记（local 由 main.js 判定后传入）。
//
// 硬规矩：任何异常都吞掉。IndexedDB 打不开、写失败、配额满、DOM 桩缺方法——
//   都只让面板变色，绝不抛到游戏循环里。顶层零副作用：这里不碰 document / indexedDB / location，
//   一切等 start()（装配层在 boot 之后调）。
globalThis.REC = (function () {
  'use strict';

  const V1_KEY = 'hubaoqi.rec.v1';
  const DB_NAME = 'hubaoqi_rec_v2';
  const STORE = 'games';
  const CMD_CAP = 300;              // 单局命令上限，超出只截断该局并记 truncated
  const WARN_RATIO = 0.8;           // 用量到 80% 面板变黄
  const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]'];

  let cfg = { on: false, local: false, build: '', seed: null, map: 'runan' };
  let db = null;
  let chain = Promise.resolve();    // 所有 IndexedDB 写串行，错误在这里收口
  let games = new Map();            // game_id → 一局
  let cur = null, curCmd = null;
  let seq = 0;
  let health = 'ok';                // ok / warn / error
  let quotaRatio = 0;
  let panel = null, lastExport = null;

  const G = () => (typeof globalThis !== 'undefined' ? globalThis : {});
  const iso = () => { try { return new Date().toISOString(); } catch (_) { return ''; } };
  const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
  const two = n => String(n).padStart(2, '0');
  const clone = v => { try { return JSON.parse(JSON.stringify(v)); } catch (_) { return null; } };
  const nowMs = () => {
    try { if (G().performance && typeof performance.now === 'function') return performance.now(); } catch (_) { }
    return Date.now();
  };

  function param(name) {
    try {
      const loc = G().location;
      const s = String((loc && loc.search) || '');
      if (typeof URLSearchParams === 'function') return new URLSearchParams(s).get(name);
      const m = s.match(new RegExp('(?:^|[?&])' + name + '=([^&]*)'));
      return m ? decodeURIComponent(m[1]) : null;
    } catch (_) { return null; }
  }
  function hostIsLocal() {
    try {
      const loc = G().location;
      const h = String((loc && loc.hostname) || '').replace(/^\[|\]$/g, '');
      return LOCAL_HOSTS.some(x => x.replace(/^\[|\]$/g, '') === h);
    } catch (_) { return false; }
  }
  // 三态：rec=0 最强；rec=1 次之；没参数才看装配层传进来的 local。
  function enabled(opt) {
    let q = null;
    try { q = param('rec'); } catch (_) { }
    if (q === '0') return false;
    if (q === '1') return true;
    if (opt && typeof opt.local === 'boolean') return opt.local;
    return hostIsLocal();
  }

  function stamp() {
    const d = new Date();
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
  }
  function newGame() {
    const base = stamp() + '_' + (cfg.seed == null ? 'noseed' : String(cfg.seed));
    let id = base, n = 1;
    while (games.has(id)) id = base + '#' + (++n);
    return {
      game_id: id, status: '进行中',
      build: cfg.build, seed: cfg.seed, map: cfg.map,
      started_at: iso(), started_ms: nowMs(), t0: null,
      ended_at: null, duration_s: 0, result: null, end_reason: null,
      summary: null, commands: [], truncated: false, exported: false,
    };
  }

  // ── IndexedDB：只在 start() 之后开；失败只是 health='error'，不抛 ──────────
  function openDb() {
    const idb = G().indexedDB;
    if (!idb || typeof idb.open !== 'function') return Promise.reject(new Error('没有 IndexedDB'));
    return new Promise((resolve, reject) => {
      let r = null;
      try { r = idb.open(DB_NAME, 1); } catch (e) { reject(e); return; }
      if (!r) { reject(new Error('open 没返回请求')); return; }
      try {
        r.onupgradeneeded = ev => {
          try {
            const d = ev.target.result;
            if (d && d.objectStoreNames && !d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE, { keyPath: 'game_id' });
          } catch (_) { }
        };
        r.onsuccess = ev => resolve(ev.target.result);
        r.onerror = () => reject(r.error || new Error('IndexedDB 打开失败'));
        r.onblocked = () => reject(new Error('IndexedDB 被其他标签页占住'));
      } catch (e) { reject(e); }
    });
  }
  function done(req) {
    return new Promise((resolve, reject) => {
      if (!req) { reject(new Error('没有请求')); return; }
      try {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('IndexedDB 写失败'));
      } catch (e) { reject(e); }
    });
  }
  function store(mode) { return db.transaction(STORE, mode).objectStore(STORE); }
  function fail(err) {
    health = 'error';
    try { paint(); } catch (_) { }
    return false;
  }
  function put(g) {
    if (!db || !cfg.on || !g) return Promise.resolve(false);
    const copy = clone(g);
    if (!copy) return Promise.resolve(false);
    chain = chain.then(() => done(store('readwrite').put(copy))).then(() => true, () => fail());
    return chain;
  }
  function load() {
    return openDb().then(d => {
      db = d;
      return done(store('readonly').getAll());
    }).then(rows => {
      for (const g of (rows || [])) {
        try {
          if (!g || !g.game_id) continue;
          // 导出标记与落盘是异步的：库里还是旧值时，内存里已经标过的不能倒退回去
          const has = games.get(g.game_id);
          if (has && has.exported && !g.exported) continue;
          games.set(g.game_id, g);
        } catch (_) { }
      }
      return migrateLegacy();
    }).catch(() => fail());
  }
  function migrateLegacy() {
    try {
      const raw = localStorage.getItem(V1_KEY);
      if (!raw) return;
      const d = JSON.parse(raw);
      const items = Array.isArray(d.items) ? d.items : [];
      if (!items.length || games.has('legacy')) return;
      const g = {
        game_id: 'legacy', status: '未完成', legacy: true,
        build: d.build || '', seed: d.seed == null ? null : d.seed, map: 'runan',
        started_at: iso(), started_ms: nowMs(), t0: null,
        ended_at: null, duration_s: 0, result: null, end_reason: null,
        summary: null, commands: items.slice(0, CMD_CAP),
        truncated: items.length > CMD_CAP, exported: false,
      };
      games.set('legacy', g);
      put(g);
      // 原数据不删，留待玩家在面板清理（任务书 §3）
    } catch (_) { }
  }
  function checkQuota() {
    try {
      const st = G().navigator && navigator.storage;
      if (!st || typeof st.estimate !== 'function') return;
      Promise.resolve(st.estimate()).then(e => {
        const u = e && e.usage, q = e && e.quota;
        if (typeof u === 'number' && typeof q === 'number' && q > 0) {
          quotaRatio = u / q;
          if (quotaRatio >= WARN_RATIO && health === 'ok') health = 'warn';
          paint();
        }
      }).catch(() => { });
    } catch (_) { }
  }

  // ── 面板：只在 enable 且 DOM 能力齐时才建；任何一步抛错都退回无面板 ────────
  function child(box, id) {
    try {
      const walk = list => {
        for (const n of (list || [])) {
          if (n && n.id === id) return n;
          const hit = walk(n && n.children); if (hit) return hit;
        }
        return null;
      };
      return walk(box && box.children);
    } catch (_) { return null; }
  }
  function panelRoot() {
    if (!cfg.on) return null;
    const doc = G().document;
    if (!doc || !doc.body || typeof doc.createElement !== 'function') return null;
    let box = null;
    try { box = doc.getElementById('recBox'); } catch (_) { }
    if (!box) {
      try {
        box = doc.createElement('div');
        box.id = 'recBox';
        box.style.cssText = 'position:fixed;right:8px;bottom:8px;z-index:9999;font:11px/1.6 system-ui,sans-serif;' +
          'background:rgba(18,22,20,.88);color:#9fb2c8;border:1px solid #35403a;border-radius:6px;' +
          'padding:6px 8px;display:flex;gap:8px;align-items:center;user-select:none';
        const cnt = doc.createElement('span'); cnt.id = 'recCnt';
        const dl = doc.createElement('button'); dl.id = 'recDl'; dl.textContent = '导出';
        dl.onclick = ev => exportJsonl({ all: !!(ev && ev.shiftKey) });
        const cl = doc.createElement('button'); cl.id = 'recCl'; cl.textContent = '清理';
        cl.onclick = () => clear();
        box.appendChild(cnt); box.appendChild(dl); box.appendChild(cl);
        doc.body.appendChild(box);
      } catch (_) { return null; }
    }
    panel = { box, cnt: child(box, 'recCnt'), dl: child(box, 'recDl'), cl: child(box, 'recCl') };
    return panel;
  }
  function paint() {
    const p = panel || panelRoot();
    if (!p || !p.cnt) return;
    let total = games.size;
    let pending = 0;
    for (const g of games.values()) if (!g.exported) pending++;
    if (cur && !games.has(cur.game_id)) { total++; if (!cur.exported) pending++; }
    let text = `已存 ${total} 局（未导出 ${pending}）`;
    if (health === 'error') text += ' · 存储失败';
    else if (health === 'warn' || quotaRatio >= WARN_RATIO) text += ' · 该导出了';
    try { p.cnt.textContent = text; } catch (_) { }
    try {
      const color = health === 'error' ? '#ff6b6b' : (health === 'warn' || quotaRatio >= WARN_RATIO) ? '#e3c96a' : '#9fb2c8';
      p.cnt.style.color = color;
      p.box.style.borderColor = color;
    } catch (_) { }
  }

  // ── 命令流 ─────────────────────────────────────────────────────────────
  function flushCur() {
    if (!cur || !curCmd || !curCmd.text) return;
    try {
      if (cur.commands.length >= CMD_CAP) { cur.truncated = true; cur.commands.shift(); }
      curCmd.i = ++seq;
      cur.commands.push(curCmd);
      curCmd = null;
    } catch (_) { curCmd = null; }
  }
  function ensureCur() {
    if (cur) return true;
    try { cur = newGame(); games.set(cur.game_id, cur); put(cur); paint(); return true; } catch (_) { return false; }
  }
  // phase: 'in' | 'b' | 'out'
  function push(phase, payload, ctx) {
    if (!cfg.on) return;
    try {
      if (!ensureCur()) return;
      if (phase === 'in') {
        flushCur();
        const t = num(payload && payload.t);
        if (cur.t0 == null && t != null) cur.t0 = t;
        curCmd = {
          game_id: cur.game_id, t,
          text: String((payload && payload.text) || ''),
          source: (payload && payload.source) || null,
          ctx: clone(ctx) || null, b: null, out: null, post: null,
          at: iso(),
        };
      } else if (phase === 'b') {
        if (curCmd) curCmd.b = clone(payload);
      } else if (phase === 'out') {
        if (curCmd) { curCmd.out = clone(payload); flushCur(); put(cur); paint(); }
      }
    } catch (_) { /* 记录失败不许影响下令 */ }
  }
  // 往本局最后一条已落盘命令贴一栏（post 是 3 个模拟秒后的真值）
  function attach(key, value) {
    if (!cfg.on) return false;
    try {
      const list = (cur && cur.commands) || [];
      const it = list[list.length - 1];
      if (!it) return false;
      it[key] = clone(value);
      put(cur);
      return true;
    } catch (_) { return false; }
  }
  function flush() {
    if (!cfg.on) return;
    try { flushCur(); if (cur) put(cur); } catch (_) { }
  }

  function closeCur(status, info) {
    if (!cfg.on || !cur) return null;
    try {
      flushCur();
      cur.status = status;
      if (status === '已结束') {
        cur.result = (info && info.result) || null;
        cur.end_reason = (info && info.why) || null;
        cur.ended_at = iso();
        const t = info && num(info.t);
        cur.duration_s = (t != null && cur.t0 != null) ? +Math.max(0, t - cur.t0).toFixed(1) : 0;
      }
      cur.summary = buildSummary(cur);
      games.set(cur.game_id, cur);
      put(cur); paint(); checkQuota();
      const done = cur;
      cur = null; curCmd = null;
      return done;
    } catch (_) { return null; }
  }
  function finish(info) { return closeCur('已结束', info); }
  function unload() { return closeCur('未完成', null); }

  // ── 汇总：只用已经记下来的命令与快照，不读 SIM、不消费别人的事件队列 ────────
  function buildSummary(g) {
    const cs = Array.isArray(g && g.commands) ? g.commands : [];
    const commands = { total: cs.length, executed: 0, rejected: 0, clarify: 0, not_understood: 0 };
    const input = { text: 0, voice: 0 };
    const behaviors_first_at = { recon: null, split: null, retreat: null, ask_enemy: null };
    const tactics_used = [];
    const events = [], silences = [];
    let lastT = null;
    let hadFoe = false, routed = new Set(), owners = new Map();

    const addTactic = v => {
      const s = String(v || '').toUpperCase();
      if (/ATTACK|DEFEND|RECON|RETREAT|MOVE|CAPTURE|RALLY|FOLLOW|STANCE/.test(s) && tactics_used.indexOf(s) < 0) tactics_used.push(s);
    };
    for (const c of cs) {
      const out = c.out || {}, b = c.b || {};
      const st = String(out.status || '');
      const good = st === 'EXECUTED' || st === 'PARTIAL' || st === 'QUEUED';
      if (good) commands.executed++;
      else if (st === 'CLARIFY') commands.clarify++;
      else if (st === 'OFFTOPIC' || st === 'NOT_UNDERSTOOD') commands.not_understood++;
      else commands.rejected++;
      if (c.source === 'voice') input.voice++; else input.text++;

      const t = num(c.t), txt = String(c.text || '');
      const parsed = (b.parsed && b.parsed.cmd) || null;
      const acts = (b.chain && b.chain.cmds) || [];
      if (good && t != null) {
        const has = re => re.test(txt);
        if (behaviors_first_at.recon == null && (has(/侦察|斥候|探.*敌|敌情/) || parsed && parsed.action === 'RECON')) behaviors_first_at.recon = t;
        if (behaviors_first_at.split == null && (has(/分兵|分成|两队|一队.*二队/) || acts.some(x => x && x.cmd && /SPLIT/.test(String(x.cmd.action))))) behaviors_first_at.split = t;
        if (behaviors_first_at.retreat == null && (has(/撤退|退回|后撤/) || parsed && parsed.action === 'RETREAT')) behaviors_first_at.retreat = t;
        if (behaviors_first_at.ask_enemy == null && has(/敌情|敌人.*哪|问.*敌|侦察/)) behaviors_first_at.ask_enemy = t;
      }
      if (good) {
        addTactic(parsed && parsed.action);
        for (const x of acts) addTactic(x && x.cmd && x.cmd.action);
        if (out.intent && out.intent.tactics) for (const x of out.intent.tactics) addTactic(x);
      }
      if (lastT != null && t != null && t - lastT >= 30) silences.push({ from: +lastT.toFixed(1), to: +t.toFixed(1) });
      if (t != null) lastT = t;

      const post = c.post;
      if (!post) continue;
      const foes = (post.foes || []).length > 0;
      if (foes && !hadFoe) events.push({ t, type: 'first_contact' });
      hadFoe = foes;
      const units = post.units || [];
      const nowRouted = new Set();
      for (const u of units) {
        if (!u || !u.id) continue;
        if (u.routed && !routed.has(u.id)) events.push({ t, type: 'routed', group: u.name || u.id, unit: u.name || u.id });
        if (u.routed) nowRouted.add(u.id);
      }
      routed = nowRouted;
      const nowOwners = new Map();
      for (const p of (post.places || [])) {
        if (!p || !p.id) continue;
        nowOwners.set(p.id, p.owner || null);
        const before = owners.get(p.id);
        if (before && p.owner && before !== p.owner && /red|敌/i.test(String(p.owner))) events.push({ t, type: 'camp_lost', camp: p.name || p.id });
      }
      owners = nowOwners;
    }
    if (g.result === 'LOSE' && /主将/.test(String(g.end_reason || ''))) events.push({ t: g.duration_s || 0, type: 'commander_hit' });
    if (g.truncated) commands.truncated = true;
    events.sort((a, b) => (a.t || 0) - (b.t || 0));
    return {
      commands: { total: commands.total, executed: commands.executed, rejected: commands.rejected,
        clarify: commands.clarify, not_understood: commands.not_understood },
      input, behaviors_first_at, tactics_used, events, silences,
      truncated: !!g.truncated,
    };
  }

  // ── 导出 / 清理 ─────────────────────────────────────────────────────────
  function snapshot(g) {
    const o = clone(g) || {};
    delete o.exported;
    delete o.started_ms;
    delete o.t0;
    if ((o.status === '进行中' || o.status === '未完成') && !o.summary) o.summary = buildSummary(g);
    return o;
  }
  function download(body, name) {
    const doc = G().document;
    if (!doc || typeof doc.createElement !== 'function') return false;
    try {
      const a = doc.createElement('a');
      a.href = 'data:application/json;charset=utf-8,' + encodeURIComponent(body);
      a.download = name;
      if (typeof a.click !== 'function') return false;
      a.click();
      return true;
    } catch (_) { return false; }
  }
  // 一次导出所有未导出的局；Shift 点导出全部。局中导出当前局，但不给它盖"已导出"。
  function exportJsonl(opt) {
    opt = opt || {};
    if (!cfg.on) return null;
    try {
      flush();
      const all = !!opt.all;
      const list = [];
      for (const g of games.values()) if (all || !g.exported) list.push(g);
      if (cur && !list.some(g => g.game_id === cur.game_id)) list.push(cur);
      if (!list.length) return null;
      const payload = {
        format: 'hubaoqi.rec.v2',
        exported_at: iso(),
        games: list.map(snapshot),
      };
      lastExport = payload;
      const body = JSON.stringify(payload, null, 2);
      const day = String(iso()).slice(0, 10);
      const ok = download(body, `hubaoqi_试玩_${day}_${list.length}局.json`);
      if (!ok) { health = 'warn'; paint(); return payload; }   // 下载失败不标已导出
      for (const g of list) {
        if (cur && g.game_id === cur.game_id) continue;
        g.exported = true;
        games.set(g.game_id, g);
        put(g);
      }
      paint();
      return payload;
    } catch (_) { return null; }
  }
  // 只删已导出的局；必须确认。未导出的局任何情况下都不删。
  function clear() {
    if (!cfg.on) return 0;
    try {
      const ids = [];
      for (const [id, g] of games.entries()) if (g.exported) ids.push(id);
      if (!ids.length) return 0;
      const win = G().window || G();
      let yes = true;
      try {
        if (typeof win.confirm === 'function') yes = win.confirm(`将删除 ${ids.length} 局已导出记录`);
      } catch (_) { yes = false; }
      if (!yes) return 0;
      for (const id of ids) {
        games.delete(id);
        chain = chain.then(() => done(store('readwrite').delete(id))).catch(() => fail());
      }
      paint();
      return ids.length;
    } catch (_) { return 0; }
  }

  function start(m) {
    try {
      cfg = {
        on: false,
        local: !!(m && typeof m.local === 'boolean' ? m.local : hostIsLocal()),
        build: (m && m.build) || '', seed: (m && m.seed) == null ? null : m.seed,
        map: (m && m.map) || 'runan',
      };
      cfg.on = enabled(cfg);
      if (!cfg.on) return false;
      cur = newGame();
      const mine = cur;
      // 先读库再落当前局：刷新后同分钟同种子会撞号，旧局不能被空的新局盖掉。
      // 读库期间玩家已经下令的情况保留新局（以这一局为准）。
      load().then(() => {
        const old = games.get(mine.game_id);
        if (old && old !== mine && mine.status === '进行中' && !mine.commands.length) {
          const fresh = newGame();   // newGame 见到旧号会自己加 #2
          cur = fresh;
          games.set(fresh.game_id, fresh);
          put(fresh);
        } else {
          games.set(mine.game_id, mine);
          put(mine);
        }
        paint(); checkQuota();
      }).catch(() => { });
      paint();
      return true;
    } catch (_) { cfg.on = false; return false; }
  }

  // 兼容 v1 的读口与老探针；新代码用 games()/lastExport()。
  function items() {
    const out = [];
    try {
      for (const g of games.values()) for (const c of (g.commands || [])) out.push(Object.assign({ game_id: g.game_id }, clone(c)));
      if (cur && curCmd && curCmd.text) out.push(Object.assign({ game_id: cur.game_id }, clone(curCmd)));
    } catch (_) { }
    return out;
  }
  return {
    start, enabled, push, attach, flush, finish, unload,
    exportJsonl, exportAll: () => exportJsonl({ all: true }), clear,
    count: () => items().length, items,
    // 读口带 exported：导出文件本身不写这个内部标记，但面板与测试要能查。
    // 读库未回来之前当前局只在 cur 里，这里一并返回，免得刚开局查不到。
    games: () => {
      const out = [...games.values()].map(g => Object.assign(snapshot(g), { exported: !!g.exported }));
      if (cur && !games.has(cur.game_id)) out.push(Object.assign(snapshot(cur), { exported: !!cur.exported }));
      return out;
    },
    lastExport: () => clone(lastExport),
    health: () => health,
    settled: () => chain,
  };
})();
