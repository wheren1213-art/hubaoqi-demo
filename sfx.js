// sfx.js — e″ 战场音效层（纯表现层，164 单）
//
// 职责边界（违反即退回，见 .workbuddy/orders/164-audio.md §0）：
//   · 只读 SIM / SPEECH，不反写任何状态；音效不进存档、日志、判定。
//   · 顶层零副作用：常量与函数定义而已。AudioContext / DOM / localStorage 一律延到
//     SFX.attach()，且每一处先判能力——node 沙箱（load_demo.js）三样都没有，
//     161 轮 ui 线在模块初始化取 DOM 曾一次红 6 套，这里不重演。
//   · 放箭音只走 SIM.drainShotSounds()（d 线开的只读第二队列）。**绝不调 drainShots()**：
//     那一条是 ui 在取（ui.js:204），两边抢同一个队列会各自拿到空数组且不报错。
//     没有 drainShotSounds 就先不出声，不回退。
//   · 副将态势方位提示音随 165 单挂起，本轮不做；副将播报只做压低，不排新音。
//
// 三层：环境（风＋战鼓密度）／事件（命中、放箭、马蹄、接战、溃退，按距离与方位）／
//       提示（主将挨打、营地易手、己方阵亡/溃退）。语音优先级见 duckGain()。
//
// 音效全部 Web Audio 现场合成，不加载素材文件——素材目录 vendor/sfx/ 留给第二期，
// 本轮零素材意味着零 404 面、零加载时序问题。
(() => {
  'use strict';

  // ── 常量 ─────────────────────────────────────────────────────────────
  const GAP_MS = 150;           // 同一部队同类事件最小间隔
  const MAX_SAME = 6;           // 同类并发上限
  const MAX_DIST = 28;          // 到主将超过这个格距就静音
  const DUCK_AMBIENT_DB = -12;  // 副将说话时环境层压低
  const DUCK_EVENT_DB = -9;     // 副将说话时事件层压低
  const FADE_MS = 220;          // 压低/恢复淡入淡出（150~300ms 区间）
  const LS_KEY = 'hbq.sfx';
  const DEF_VOLUME = 0.28;      // 默认偏低（164 §0.4）

  // 8 向朝向向量，与 sim.js 的 directions 同序（0=北，顺时针）；只用来算左右声道。
  const FACING = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];

  // ── 纯函数（可在 node 沙箱里直接测，不碰任何能力）────────────────────
  const clamp = (v, lo, hi) => v < lo ? lo : (v > hi ? hi : v);
  const dbToGain = db => Math.pow(10, db / 20);

  // 压低：PTT 全静音 > 副将播报压低 > 原增益。提示层在副将说话时排到说完（返回 0）。
  function duckGain(kind, micOn, speaking) {
    if (micOn) return 0;
    if (!speaking) return 1;
    if (kind === 'ambient') return dbToGain(DUCK_AMBIENT_DB);
    if (kind === 'event') return dbToGain(DUCK_EVENT_DB);
    return 0; // alert：排到播报说完
  }

  // 限流：同一部队同类事件 ≥150ms；同类并发最多 6。
  // 返回是否放行；调用方负责把 now 记进 seen。pure，便于测试。
  function allowEvent(kind, uid, now, seen) {
    if (!seen[kind]) seen[kind] = Object.create(null);
    const bucket = seen[kind];
    const last = bucket[uid];
    if (last != null && now - last < GAP_MS) return false;
    const live = Object.keys(bucket).filter(k => now - bucket[k] < GAP_MS);
    if (live.length >= MAX_SAME) return false;
    return true;
  }
  function markEvent(kind, uid, now, seen) {
    if (!seen[kind]) seen[kind] = Object.create(null);
    seen[kind][uid] = now;
  }

  // 不泄密：看不见的敌军零声音。只读 SIM.reported / SIM.isStale，不另算一套。
  // 己方（blue）与中立按回报看；敌军只有被回报且非 stale 才出声。
  function audible(SIM, u) {
    if (!u || u.hp <= 0) return false;
    const team = u.team;
    if (team !== 'red') return true;
    try {
      if (!SIM.reported || !SIM.reported(u)) return false;
      if (SIM.isStale && SIM.isStale(u)) return false;
    } catch (_) { return false; }
    return true;
  }

  // 距离衰减：到主将越远越轻，超过 MAX_DIST 静音。
  function distanceGain(u, cmd) {
    if (!u || !cmd) return 0;
    const dx = (u.cx == null ? u.x : u.cx) - (cmd.cx == null ? cmd.x : cmd.cx);
    const dy = (u.cy == null ? u.y : u.cy) - (cmd.cy == null ? cmd.y : cmd.cy);
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d > MAX_DIST) return 0;
    return 1 - (d / MAX_DIST) * 0.85;
  }

  // 左右声道：把「目标相对主将的位移」投影到主将朝向的右手边，归一到 [-1,1]。
  // 不泄密前提下才调；朝向读不到就退回 0（居中，不猜）。
  function panOf(SIM, u, cmd) {
    if (!SIM || !u || !cmd) return 0;
    let f = FACING[0];
    try { if (typeof SIM.facingVec === 'function') f = SIM.facingVec(cmd.facing || 0) || f; } catch (_) {}
    const rx = f[1], ry = -f[0];                       // 朝向顺时针转 90° = 右手边
    const dx = (u.cx == null ? u.x : u.cx) - (cmd.cx == null ? cmd.x : cmd.cx);
    const dy = (u.cy == null ? u.y : u.cy) - (cmd.cy == null ? cmd.y : cmd.cy);
    const dot = dx * rx + dy * ry;
    const len = Math.sqrt(dx * dx + dy * dy) || 1;
    return clamp(dot / len, -1, 1);
  }

  // ── 运行时状态（attach 之前全部为空壳）───────────────────────────────
  let SIM = null, SPEECH = null, CMD = null;
  let AC = null, ctx = null;
  let master = null, ambBus = null, eventBus = null, alertBus = null;
  let noiseBuf = null;
  const samples = Object.create(null);   // 可选素材：加载成功才用，失败一律退回现场合成
  let enabled = true, volume = DEF_VOLUME;
  let timer = 0, attached = false, wasMicOn = false;
  let wall = 0;                      // 事件限流用的墙钟（performance.now 或 Date.now）
  const seen = Object.create(null);  // kind → uid → lastMs
  const hitEdges = Object.create(null); // 攻击者 ID → 最近已消费的真实命中时刻
  const publicFightAt = Object.create(null); // 公开命中形成的接战记录
  const publicShotsAt = Object.create(null); // 发射当步公开的声源接战记录
  let hitClock = -1;
  const edge = Object.create(null);  // 边沿检测：uid → {hit,eng,rout,spd}
  let engagedCount = 0;              // 当前全场交战部队数，驱动鼓点密度
  let alertQueue = [];               // 副将说话时排队的提示音
  let duckAmb = 1, duckEvt = 1;      // 当前压低系数（temp 读数）
  let activeEvents = 0;              // 当前在响的事件数（temp 读数）
  let lastPan = 0, lastGain = 0;     // 调试读数（主将最近一次发声的方位/音量）
  let siteHeld = Object.create(null); // 营地归属边沿
  let cmdHitAt = -1;                  // 主将挨打边沿
  let panel = null, enabledBtn = null;

  // ── 音频合成原语（全部先判 ctx）───────────────────────────────────────
  function nowMs() {
    try { return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(); }
    catch (_) { return Date.now(); }
  }

  // 素材异步加载：只从 vendor/sfx/ 取（发布集全量放行）；无 fetch 或加载失败就静默用合成。
  //   与语音的差别：素材是可选音色增强，不是功能依赖——绝不因为素材缺失就不出声。
  function loadSamples() {
    if (!ctx || typeof fetch !== 'function') return;
    const files = { horn: 'vendor/sfx/horn.wav', gong: 'vendor/sfx/gong.wav', hoof: 'vendor/sfx/hoof.wav' };
    for (const name in files) {
      try {
        fetch(files[name]).then(r => (r && r.ok) ? r.arrayBuffer() : null)
          .then(ab => (ab && ctx && ctx.decodeAudioData) ? ctx.decodeAudioData(ab) : null)
          .then(buf => { if (buf) samples[name] = buf; })
          .catch(() => {});
      } catch (_) {}
    }
  }

  // 有素材就播 buffer，否则回退到合成 tone()。返回是否真的用了素材。
  function sample(kind, name, pan, gain) {
    if (!ctx || !samples[name]) return false;
    try {
      const bus = kind === 'alert' ? alertBus : (kind === 'event' ? eventBus : ambBus);
      const s = ctx.createBufferSource();
      const g = ctx.createGain();
      const duck = kind === 'event' ? duckEvt : 1;
      g.gain.value = (gain == null ? 1 : gain) * duck;
      s.buffer = samples[name];
      s.connect(g);
      if (ctx.createStereoPanner && typeof pan === 'number') {
        const p = ctx.createStereoPanner(); p.pan.value = clamp(pan, -1, 1);
        g.connect(p); p.connect(bus);
      } else g.connect(bus);
      s.start();
      return true;
    } catch (_) { return false; }
  }

  function noise() {
    if (noiseBuf || !ctx) return noiseBuf;
    try {
      const n = Math.floor(ctx.sampleRate * 2);
      const b = ctx.createBuffer(1, n, ctx.sampleRate);
      const d = b.getChannelData(0);
      for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
      noiseBuf = b;
    } catch (_) { noiseBuf = null; }
    return noiseBuf;
  }

  // 一次性音：osc 或 noise 经滤波/包络/声像到层总线。
  function tone(kind, opt) {
    if (!ctx || !enabled) return;
    try {
      const t = ctx.currentTime + (opt.delay || 0);
      const dur = opt.dur || 0.12;
      const src = opt.noise ? ctx.createBufferSource() : ctx.createOscillator();
      if (opt.noise) { src.buffer = noise(); if (!src.buffer) return; src.loop = true; }
      else {
        src.type = opt.wave || 'sine';
        const f0 = opt.freq || 220;
        src.frequency.setValueAtTime(f0, t);
        if (opt.freqEnd) src.frequency.exponentialRampToValueAtTime(Math.max(20, opt.freqEnd), t + dur);
      }
      const filt = ctx.createBiquadFilter();
      filt.type = opt.filter || 'bandpass';
      filt.frequency.value = opt.cut || 900;
      filt.Q.value = opt.q || 0.8;
      const g = ctx.createGain();
      const peak = (opt.gain == null ? 0.2 : opt.gain) * (kind === 'event' ? duckEvt : 1);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      const p = (ctx.createStereoPanner && typeof opt.pan === 'number') ? ctx.createStereoPanner() : null;
      src.connect(filt); filt.connect(g);
      if (p) { p.pan.value = clamp(opt.pan, -1, 1); g.connect(p); p.connect(kind === 'alert' ? alertBus : (kind === 'event' ? eventBus : ambBus)); }
      else g.connect(kind === 'alert' ? alertBus : (kind === 'event' ? eventBus : ambBus));
      src.start(t);
      src.stop(t + dur + 0.02);
    } catch (_) { /* 单个音失败不影响主循环 */ }
  }

  // 环境层：风（带通噪声循环）常驻，战鼓由 engagedCount 每帧按密度触发。
  function startAmbient() {
    if (!ctx || ambBus) return;
    try {
      ambBus = ctx.createGain(); ambBus.gain.value = 1; ambBus.connect(master);
      const s = ctx.createBufferSource();
      const n = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 2), ctx.sampleRate);
      const d = n.getChannelData(0);
      let last = 0;
      for (let i = 0; i < d.length; i++) { last = (last + (Math.random() * 2 - 1) * 0.06) * 0.985; d[i] = last; }
      s.buffer = n; s.loop = true;
      const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = 380; f.Q.value = 0.5;
      const g = ctx.createGain(); g.gain.value = 0.10;
      s.connect(f); f.connect(g); g.connect(ambBus);
      s.start();
    } catch (_) {}
  }

  // ── 每条总线的增益（淡入淡出，不硬切）─────────────────────────────────
  function ramp(param, target) {
    if (!ctx) return;
    try {
      param.cancelScheduledValues(ctx.currentTime);
      param.setTargetAtTime(target, ctx.currentTime, FADE_MS / 1000 / 3);
    } catch (_) { try { param.value = target; } catch (_) {} }
  }

  // ── 事件派发 ──────────────────────────────────────────────────────────
  function sfxHit(u, pan, gain) {
    tone('event', { noise: true, filter: 'bandpass', cut: 700 + Math.random() * 900, q: 1.4,
      dur: 0.09, gain: 0.34 * gain, pan });
    activeEvents++;
  }
  function sfxArrow(shot) {
    // 齐射错开几十毫秒：按队列序号给 delay；没有队列就不出声。
    if (!shot || !shot.from) return;
    let pan = 0, gain = 0.5;
    try {
      const c = SIM.commander;
      const fake = { x: shot.from.x, y: shot.from.y, cx: shot.from.x, cy: shot.from.y, hp: 1, team: 'blue' };
      gain = distanceGain(fake, c);
      if (gain <= 0) return;
      pan = panOf(SIM, fake, c);
    } catch (_) { return; }
    tone('event', { noise: true, filter: 'highpass', cut: 2600, q: 0.6,
      dur: 0.14, gain: 0.16 * gain, pan, freqEnd: 1200 });
    activeEvents++;
  }
  const hoofPending = new Map();
  function cancelHoof(id) {
    const pending = hoofPending.get(id);
    if (!pending) return;
    for (const timer of pending.timers) clearTimeout(timer);
    hoofPending.delete(id);
  }
  function hoofAllowed(u, rush) {
    if (!enabled || !u || u.hp <= 0 || !(u.spd > 0) || !!u.rush !== rush) return false;
    const units = SIM && (SIM.allUnits || SIM.units || []);
    if (!units || !units.includes(u) || !audible(SIM, u)) return false;
    if (u.team === 'red' && typeof SIM.canSee === 'function' &&
        !units.some(a => a && a.team === 'blue' && a.hp > 0 && SIM.canSee(a, u))) return false;
    try { if (SPEECH && (typeof SPEECH.isMicOn === 'function' ? SPEECH.isMicOn() : SPEECH.__micOn && SPEECH.__micOn())) return false; }
    catch (_) { return false; }
    return true;
  }
  function sfxHoof(u, pan, gain, rush) {
    if (!hoofAllowed(u, rush)) return;
    cancelHoof(u.id);
    const pending = { unit: u, rush, time: SIM.simTime, timers: [] };
    hoofPending.set(u.id, pending);
    const sampled = sample('event', 'hoof', pan, 0.6 * gain);
    if (!sampled) {
      tone('event', { wave: 'sine', freq: 92, freqEnd: 46, dur: 0.07,
        gain: (rush ? 0.22 : 0.12) * gain, pan, filter: 'lowpass', cut: 220 });
    }
    if (rush) for (const [i, delay] of (sampled ? [[1,170]] : [[1,85],[2,170]])) {
      pending.timers.push(setTimeout(() => {
        if (hoofPending.get(u.id) !== pending || !hoofAllowed(u, rush) ||
            (Number.isFinite(pending.time) && SIM.simTime < pending.time)) { cancelHoof(u.id); return; }
        const cmd = SIM.commander, g = distanceGain(u, cmd);
        if (g <= 0) { cancelHoof(u.id); return; }
        const p = panOf(SIM, u, cmd);
        if (sampled) sample('event', 'hoof', p, 0.6 * g);
        else tone('event', { wave: 'sine', freq: 92 - i * 6, freqEnd: 46, dur: 0.07,
          gain: 0.22 * g, pan: p, filter: 'lowpass', cut: 220 });
      }, delay));
    }
    /* 已起音自然衰减，后续拍在起音前重新检查。 */
    activeEvents++;
  }
  function sfxShout(pan, gain) {
    tone('event', { noise: true, filter: 'bandpass', cut: 560, q: 0.7, dur: 0.30,
      gain: 0.18 * gain, pan });
    activeEvents++;
  }
  function sfxRout(pan, gain) {
    tone('event', { wave: 'sawtooth', freq: 196, freqEnd: 130, dur: 0.5,
      gain: 0.13 * gain, pan, filter: 'lowpass', cut: 900 });
    activeEvents++;
  }
  function sfxAlert(name, pan) {
    const fire = () => {
      if (name === 'gong') {
        if (sample('alert', 'gong', pan, 0.55)) { activeEvents++; return; }
        tone('alert', { wave: 'triangle', freq: 320, freqEnd: 180, dur: 0.85, gain: 0.22, pan, filter: 'lowpass', cut: 1400 });
        tone('alert', { wave: 'sine', freq: 480, dur: 0.6, gain: 0.09, pan, delay: 0.02 });
      } else if (name === 'campBlue' || name === 'campRed') {
        // 号角素材只给"敌方夺营"（低沉的失守感）；我方夺营用高音色现场合成，两者音色不同。
        if (name === 'campRed' && sample('alert', 'horn', pan, 0.5)) { activeEvents++; return; }
        const base = name === 'campBlue' ? 262 : 175;   // 敌我音色不同
        tone('alert', { wave: 'sawtooth', freq: base, freqEnd: base * 1.5, dur: 0.55, gain: 0.16, pan, filter: 'lowpass', cut: 1100 });
      } else if (name === 'hurt') {
        for (let i = 0; i < 3; i++) tone('alert', { wave: 'sine', freq: 120, dur: 0.11, gain: 0.26, pan, delay: i * 0.13 });
      }
      activeEvents++;
    };
    // 副将说话时提示层排到说完（优先级见 duckGain）；不另起副将播报队列。
    let speaking = false;
    try { speaking = !!(SPEECH && typeof SPEECH.speaking === 'function' && SPEECH.speaking()); } catch (_) {}
    if (speaking) alertQueue.push({ name, pan });
    else fire();
  }

  // ── 每帧扫描（由内部定时器驱动，不进 main.js 的帧循环）────────────────
  function poll() {
    if (!attached || !SIM) return;
    wall = nowMs();
    activeEvents = 0;

    // 优先级：PTT 静音 > 副将播报压低。speech.js 三个读口都是只读。
    let micOn = false, speaking = false;
    try {
      micOn = !!(SPEECH && (typeof SPEECH.isMicOn === 'function' ? SPEECH.isMicOn()
        : (typeof SPEECH.__micOn === 'function' && SPEECH.__micOn())));
      speaking = !!(SPEECH && typeof SPEECH.speaking === 'function' && SPEECH.speaking());
    } catch (_) {}
    for (const [id, pending] of hoofPending) {
      if (micOn || !hoofAllowed(pending.unit, pending.rush) ||
          (Number.isFinite(pending.time) && SIM.simTime < pending.time)) cancelHoof(id);
    }
    duckAmb = duckGain('ambient', micOn, speaking);
    duckEvt = duckGain('event', micOn, speaking);
    if (ambBus) ramp(ambBus.gain, micOn ? 0 : duckAmb);
    if (eventBus) ramp(eventBus.gain, micOn ? 0 : duckEvt);
    if (alertBus) ramp(alertBus.gain, micOn ? 0 : (speaking ? 0 : 1));
    if (master) ramp(master.gain, enabled && !micOn ? volume : 0);

    // 静音期间也消费音效队列，避免松开录音键后补播旧箭声。画面队列独立。
    let shots = [];
    try {
      if (typeof SIM.drainShotSounds === 'function') shots = SIM.drainShotSounds() || [];
    } catch (_) {}
    // 松键后的首轮丢弃边界批次，覆盖上次轮询后录音期间产生的箭声。
    const micReleased = wasMicOn && !micOn;
    if (micReleased) shots = [];
    wasMicOn = micOn;
    const units = SIM.allUnits || SIM.units || [];
    const hits = [];
    if (Number.isFinite(SIM.simTime)) {
      if (SIM.simTime < hitClock) {
        for (const id of Object.keys(hitEdges)) delete hitEdges[id];
        for (const id of Object.keys(publicFightAt)) delete publicFightAt[id];
        for (const id of Object.keys(publicShotsAt)) delete publicShotsAt[id];
      }
      hitClock = SIM.simTime;
    }
    // 每名攻击者独立记账，避免同一步多人命中同一目标时合并成一声。
    for (const attacker of units) {
      if (!attacker || !attacker.hitTarget || !Number.isFinite(attacker.hitTargetAt) || attacker.hitTargetAt < 0) continue;
      const at = attacker.hitTargetAt;
      if (hitEdges[attacker.id] === at) continue;
      hitEdges[attacker.id] = at;
      const target = units.find(u => u && u.id === attacker.hitTarget);
      const knownNow = u => !!u && u.hp > 0 && (u.team === 'blue' ||
        (u.team === 'red' && typeof SIM.canSee === 'function' &&
          units.some(ally => ally && ally.team === 'blue' && ally.hp > 0 && SIM.canSee(ally, u))));
      if (attacker.type !== '弓兵' && knownNow(attacker) && knownNow(target)) {
        publicFightAt[attacker.id] = at;
        publicFightAt[target.id] = at;
      }
      if (!Number.isFinite(SIM.simTime) || (SIM.simTime >= at && SIM.simTime - at <= 0.15)) hits.push(attacker.hitTarget);
    }

    for (const shot of Array.isArray(shots) ? shots : []) {
      const from = shot && shot.audibleAtFire === true && shot.audibleFrom;
      if (from && Number.isFinite(from.x) && Number.isFinite(from.y) && Number.isFinite(SIM.simTime))
        publicShotsAt[shot.team + ':' + from.x + ':' + from.y] = SIM.simTime;
    }
    if (!ctx || !enabled || micOn) return;

    // 副将说完了，把排队的提示音放出来（一次一条，避免叠加）。
    if (!speaking && alertQueue.length) {
      const q = alertQueue.shift();
      try { sfxAlert(q.name, q.pan); } catch (_) {}
    }

    const cmd = SIM.commander;
    let eng = 0;
    for (const id of Object.keys(publicShotsAt)) {
      let active = false;
      try { active = !!(SIM.isEngaged && SIM.isEngaged({ hp: 1, lastFightAt: publicShotsAt[id] })); } catch (_) {}
      if (active) eng++;
      else delete publicShotsAt[id];
    }

    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (!u || u.hp <= 0) continue;
      if (!audible(SIM, u)) continue;
      // 环境声也只统计玩家当前可知的交战，避免迷雾内的行动改变鼓点。
      const publicAt = publicFightAt[u.id];
      const inEng = (() => {
        try { return Number.isFinite(publicAt) && !!(SIM.isEngaged && SIM.isEngaged({ hp: u.hp, lastFightAt: publicAt })); }
        catch (_) { return false; }
      })();
      if (inEng) eng++;
      const gain = distanceGain(u, cmd);
      if (gain <= 0) continue;
      const pan = panOf(SIM, u, cmd);
      lastPan = pan; lastGain = gain;

      let e = edge[u.id];
      if (!e) e = edge[u.id] = { hit: -1, eng: false, rout: false, hoof: 0 };
      const inRout = !!u.isRouted;

      // 接战瞬间：isEngaged 由否变是
      if (inEng && !e.eng && allowEvent('engage', u.id, wall, seen)) {
        sfxShout(pan, gain); markEvent('engage', u.id, wall, seen);
      }
      e.eng = inEng;
      // 溃退：由否变是
      if (inRout && !e.rout) {
        if (allowEvent('rout', u.id, wall, seen)) { sfxRout(pan, gain); markEvent('rout', u.id, wall, seen); }
        if (u.team === 'blue') sfxAlert('gong', pan);
      }
      e.rout = inRout;
      // 骑兵移动/冲锋：马蹄，冲锋加密
      if (u.type === '骑兵' && (u.spd || 0) > 0 && wall - e.hoof > (u.rush ? 150 : 420)) {
        if (allowEvent('hoof', u.id, wall, seen)) { sfxHoof(u, pan, gain, !!u.rush); markEvent('hoof', u.id, wall, seen); }
        e.hoof = wall;
      }
    }

    // 命中声只定位到玩家可知的受击位置，隐藏射手的位置不参与混音。
    if (!micReleased) for (const id of hits) {
      const target = units.find(u => u && u.id === id);
      if (!target || (target.team !== 'blue' && !audible(SIM, target))) continue;
      const gain = distanceGain(target, cmd);
      if (gain > 0) sfxHit(target, panOf(SIM, target, cmd), gain);
    }

    // 放箭音：只读 d 线开的第二队列，绝不碰 ui 在取的 drainShots()。
    if (Array.isArray(shots)) {
      for (const shot of shots) {
        if (!shot) continue;
        // 敌方只使用发射当步固定的安全坐标，绝不读取射手实时位置。
        const from = (shot.team === 'blue' || shot.team === 'red') && shot.audibleAtFire === true
          ? shot.audibleFrom : null;
        if (!from || !Number.isFinite(from.x) || !Number.isFinite(from.y)) continue;
        sfxArrow({ ...shot, from });
      }
    }

    // 环境鼓点：交战部队越多越密；无人交战只剩风声。
    engagedCount = eng;
    if (ctx && eng > 0) {
      const period = Math.max(160, 720 - eng * 55);
      const slot = Math.floor(wall / period);
      if (slot !== lastDrumSlot) {
        lastDrumSlot = slot;
        tone('ambient', { wave: 'sine', freq: 74, freqEnd: 52, dur: 0.16, gain: Math.min(0.30, 0.08 + eng * 0.016), filter: 'lowpass', cut: 180 });
      }
    }

    // 提示层：主将挨打、营地易手
    try {
      const c = SIM.commander;
      if (c && c.lastHitAt != null && c.lastHitAt >= 0 && c.lastHitAt !== cmdHitAt) {
        if (cmdHitAt >= 0) sfxAlert('hurt', 0);
        cmdHitAt = c.lastHitAt;
      }
    } catch (_) {}
    try {
      if (typeof SIM.sites === 'function') {
        const sites = SIM.sites();
        for (let i = 0; i < sites.length; i++) {
          const s = sites[i]; if (!s) continue;
          const h = s.holder;
          if (siteHeld[s.id] !== undefined && h !== siteHeld[s.id] && h) {
            const fake = { x: (s.x1 + s.x2) / 2, y: (s.y1 + s.y2) / 2, cx: (s.x1 + s.x2) / 2, cy: (s.y1 + s.y2) / 2, hp: 1, team: 'blue' };
            sfxAlert(h === 'blue' ? 'campBlue' : 'campRed', panOf(SIM, fake, SIM.commander));
          }
          siteHeld[s.id] = h;
        }
      }
    } catch (_) {}
  }
  let lastDrumSlot = -1;

  // ── attach：唯一允许碰能力的地方，每处先判 ────────────────────────────
  function attach(deps) {
    const d = deps || {};
    SIM = d.SIM || (typeof SIM !== 'undefined' ? SIM : null);
    SPEECH = d.SPEECH || (typeof SPEECH !== 'undefined' ? SPEECH : null);
    CMD = d.CMD || (typeof CMD !== 'undefined' ? CMD : null);
    if (attached) return;

    // 读设置：localStorage 是空桩，先判能力
    try {
      if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.getItem === 'function') {
        const raw = localStorage.getItem(LS_KEY);
        if (raw) {
          const cfg = JSON.parse(raw);
          if (typeof cfg.enabled === 'boolean') enabled = cfg.enabled;
          if (typeof cfg.volume === 'number' && isFinite(cfg.volume)) volume = clamp(cfg.volume, 0, 1);
        }
      }
    } catch (_) {}

    // 建 AudioContext：沙箱里没有就静默降级为无声，不抛
    try {
      const Ctor = (typeof AudioContext !== 'undefined') ? AudioContext
        : ((typeof webkitAudioContext !== 'undefined') ? webkitAudioContext : null);
      if (Ctor) {
        AC = Ctor;
        ctx = new AC();
        master = ctx.createGain(); master.gain.value = enabled ? volume : 0; master.connect(ctx.destination);
        eventBus = ctx.createGain(); eventBus.gain.value = duckEvt; eventBus.connect(master);
        alertBus = ctx.createGain(); alertBus.gain.value = 1; alertBus.connect(master);
        startAmbient();
        loadSamples();
      }
    } catch (_) { ctx = null; AC = null; }

    // 浏览器策略：首次用户交互后再 resume（AudioContext 刚建时多是 suspended）
    try {
      if (ctx && typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
        const unlock = () => { try { if (ctx && ctx.state === 'suspended' && ctx.resume) ctx.resume(); } catch (_) {} };
        document.addEventListener('pointerdown', unlock);
        document.addEventListener('keydown', unlock);
      }
    } catch (_) {}

    // 面板自建 DOM：挂到已有容器，不动 index.html 的 markup/CSS。查不到容器就不建。
    try {
      if (typeof document !== 'undefined' && document && typeof document.createElement === 'function') {
        const host = (typeof document.getElementById === 'function' && (document.getElementById('mHud') || document.getElementById('hud'))) || null;
        if (host && typeof host.appendChild === 'function') {
          panel = document.createElement('div');
          panel.className = 'sfxPanel';
          enabledBtn = document.createElement('button');
          enabledBtn.className = 'sfxBtn';
          enabledBtn.textContent = enabled ? '🔊 音效 开' : '🔇 音效 关';
          if (typeof enabledBtn.addEventListener === 'function') {
            enabledBtn.addEventListener('click', () => { setEnabled(!enabled); });
          }
          panel.appendChild(enabledBtn);
          host.appendChild(panel);
        }
      }
    } catch (_) {}

    attached = true;
    // 定时器驱动：不进 main.js 帧循环（避免改装配层两处、避免把音效接进 step 时基）。
    //   **没有 setInterval 就完全不驱动**——绝不用 requestAnimationFrame 兜底：
    //   测试沙箱（base_test 等）只有 rAF 一个槽位且被 main.js 的 tick 占着，
    //   这里再注册一个会把主循环顶掉，战场不推进、整套卡死（第一版就踩到）。
    //   沙箱里本来也没有 AudioContext，不驱动正是静默降级。
    if (typeof setInterval === 'function') {
      timer = setInterval(poll, 50);
    }
  }

  function persist() {
    try {
      if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.setItem === 'function') {
        localStorage.setItem(LS_KEY, JSON.stringify({ enabled, volume }));
      }
    } catch (_) {}
  }
  function setEnabled(on) {
    enabled = !!on;
    if (!enabled) for (const id of hoofPending.keys()) cancelHoof(id);
    if (!enabled) alertQueue.length = 0;
    if (master) ramp(master.gain, enabled ? volume : 0);
    try { if (enabledBtn) enabledBtn.textContent = enabled ? '🔊 音效 开' : '🔇 音效 关'; } catch (_) {}
    persist();
  }
  function setVolume(v) {
    volume = clamp(Number(v) || 0, 0, 1);
    if (master && enabled) ramp(master.gain, volume);
    persist();
  }
  function isEnabled() { return !!enabled; }
  function temp() {
    return {
      attached: !!attached, enabled: !!enabled, volume: +volume.toFixed(3),
      ctx: !!ctx, ctxState: ctx ? ctx.state : null,
      ambienceGain: +duckAmb.toFixed(4), eventGain: +duckEvt.toFixed(4),
      activeEvents: activeEvents, engaged: engagedCount, alertQueued: alertQueue.length,
      lastPan: +lastPan.toFixed(3), lastGain: +lastGain.toFixed(3),
      hasShotSounds: !!(SIM && typeof SIM.drainShotSounds === 'function'),
      samples: Object.keys(samples).sort().join(','),
      seenKinds: Object.keys(seen).length,
    };
  }

  const SFX = { attach, setEnabled, setVolume, isEnabled, temp,
    // 纯函数出口，只给 sfx_test 判据用；不参与运行逻辑。
    _pure: { duckGain, allowEvent, markEvent, audible, distanceGain, panOf,
      GAP_MS, MAX_SAME, MAX_DIST, DUCK_AMBIENT_DB, DUCK_EVENT_DB } };
  if (typeof globalThis !== 'undefined') globalThis.SFX = SFX;
})();
