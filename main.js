// main.js — 装配与主循环
// 职责只有四件：把命令层接到模拟层和界面上、把语音层接到命令层上、驱动固定顺序的帧循环、首次渲染。
// 帧内顺序与拆分前一致：模拟推进 →（有变化才）重绘画布 → 每帧刷新列表/详情/战况 → 取走播报。
//
// 语音接线在这里，不在 voice.js 里——这是分层的关键：
//   a 层（voice.js）只吐文本，b/c/d 三层不知道有语音这回事；
//   谁把文本送进命令层，由装配层决定（此处与手动打字走同一个入口 CMD.submit）。
(() => {
  // ── 版本指纹：判断「这是哪一版 / 线上跑的是哪一版」只认 build.js ──────────────
  // 143：**值已搬到 build.js**，本文件不再持有版本字面量——升版不再碰装配层。
  //   页头右上角显示的就是它，浏览器控制台敲 `BUILD` 也能读到。
  //   回落值是 'dev' 而不是一个真实版本号：build.js 漏引时页头会明说 dev，
  //   不会静默显示一个过期版本把人骗过去（_bump 的正则也匹配不到 'dev'）。
  const BUILD = (typeof globalThis.BUILD === 'string' && globalThis.BUILD) ? globalThis.BUILD : 'dev';
  try { if (typeof window !== 'undefined') window.BUILD = BUILD; } catch (_) {}
  try {
    const el = document.getElementById('buildTag');
    // 56 起地图按种子生成，**种子必须显示出来**：玩家看到一个奇怪的图，
    //   报给我们时只要说这个号，就能用 ?seed=号 逐格复现同一张图。
    if (el) el.textContent = '版本 ' + BUILD + (SIM.SEED ? ' · 图 ' + SIM.SEED : '');
  } catch (_) {}

  // 装配顺序即依赖顺序：副将先就位，命令层的对外出口才会走它；没它就回落原文案。
  // ── B 层训练记录器（只在 ?rec=1 时启用）────────────────────────────────
  // 记的是四件事：玩家说了什么 / 当时的战场上下文 / b 层怎么理解 / 最后怎么执行。
  // **上下文必须记全**：没有它，「往前」「北桥」「他们」这类说法事后无法判定对错，
  //   盲标就退化成瞎标。快照在这里取（装配层是唯一同时看得见 SIM 与 UI 的地方）。
  // recorder.js 本身不碰 SIM/UI，只收这里递过去的数据——分层照旧。
  let recHook = null;
  let recSettle = null;   // 68：到点把 post 快照贴回最后一条记录（由 tick 每帧问一次）
  try {
    if (globalThis.REC && REC.enabled()) {
      REC.start({ build: BUILD, seed: SIM.SEED });
      const snap = () => {
        try {
          return {
            sel: (UI.selection || []).map(u => u.id),
            // 62 起"画面"是一条游戏规则（战斗短令只喊画面内的部队），所以画面范围必须进快照——
            //   少了它，「放箭」被拒这件事事后无法判定对错（到底是他没点名，还是敌人在画面外）。
            view: (() => { const v = UI.viewTiles(); return { x0: +v.x0.toFixed(1), y0: +v.y0.toFixed(1), x1: +v.x1.toFixed(1), y1: +v.y1.toFixed(1) }; })(),
            units: SIM.units.map(u => ({ id: u.id, name: u.name, type: u.type,
              x: +u.x.toFixed(2), y: +u.y.toFixed(2), hp: Math.round(u.hp), maxHp: u.maxHp,
              state: u.state, form: TROOP.formKeyOf(u) || null, path: u.path.length,
              // 68：判"命令执行对不对"要的四个状态量。少了它们，判分器只能看位置，
              //   于是「戒备」「停止」「撤退」「攻击某支敌军」这四类命令全都判不了。
              stance: u.stance, order: u.order || null, tgt: u.targetId || null,
              routed: !!u.isRouted })),
            foes: [...SIM.enemyFogState()].map(([id, st]) => ({ id, mode: st.mode,
              x: +st.x.toFixed(2), y: +st.y.toFixed(2) })),
            places: SIM.LANDMARKS.map(p => ({ id: p.id, name: p.name, kind: p.kind,
              x: p.x, y: p.y, owner: p.owner || null })),
          };
        } catch (_) { return null; }
      };
      // 68：`out` 之后挂一个"3 个模拟秒后回看战场"的待结算，到点把 post 快照贴回那条记录。
      //   为什么是 3 秒：长距离行军 3 秒走不到，所以判分只看**过程方向**（有没有朝那边动起来），
      //   不看终点。口径与判分规则都在 `.workbuddy/exec_accuracy.js` 顶部。
      //   为什么用模拟时间不是墙钟：掉帧、切标签页不该让"3 秒后"变成 7 秒后。
      const POST_AFTER = 3;
      let postDue = null, postAt = 0;
      recSettle = force => {
        if (postDue == null) return;
        if (!force && SIM.simTime < postDue) return;
        const dt = +(SIM.simTime - postAt).toFixed(2);
        postDue = null;
        if (typeof REC.attach !== 'function') return;      // 老 recorder：静默跳过
        const s = snap() || {};
        s.dt = dt;
        // 提前结算（下一条命令抢先到）标出来：判分器会把它们排除，否则"没跑够时间"会被算成"没执行"
        s.early = dt < POST_AFTER - 0.6;
        REC.attach('post', s);
      };
      recHook = (phase, payload) => {
        if (phase === 'in') recSettle(true);   // 新命令来之前先把上一条结掉（晚到的 post 会被新命令污染，比没有更糟）
        REC.push(phase, payload, phase === 'in' ? snap() : null);
        if (phase === 'out' && payload && (payload.status === 'EXECUTED' || payload.status === 'PARTIAL')) {
          postAt = SIM.simTime; postDue = SIM.simTime + POST_AFTER;
        }
      };
    }
  } catch (_) { recHook = null; }   // 记录器出任何问题都不许影响下令

  // e′ 语音层：先于副将接线。它不认识 SIM / CMD，只认 Utterance；驱动自己挑
  //   （浏览器 speechSynthesis）。接不上就是"没有声音"，屏幕反馈照常。
  //   onCut 是唯一的反向通道：玩家按下 PTT 时正在念的半句话被掐断，
  //   必须回到屏幕并标「被打断，未念完」——半句话不许只活在扬声器里。
  try {
    if (typeof SPEECH !== 'undefined' && SPEECH) {
      SPEECH.wire({ onCut: cut => { try { UI.echo('副将（被打断）：' + cut.screen); } catch (_) {} } });
    }
  } catch (_) {}
  // ── 部队改名（121）──────────────────────────────────────────────
  // 玩家可以给自己的部队起名（「骑兵队」改叫「一队」）。两件事必须一起做到：
  //   ① **旧名留成别名**——改完「骑兵队」还得认，否则玩家改个名把嘴改废了；
  //   ② **在注入实体表之前灌进去**——b 层的别名表是 CMD.wire 那一刻建的，晚一步就得刷新才认。
  // 名字存 localStorage：换一局不该重新起一遍名（起名是玩家对自己部队的设定，不是这一局的战术）。
  const NAME_KEY = 'hbq.unitNames';
  // 原名单独记一份：改过名之后 `u.name` 已经不是它了，"恢复原名"没有别的来源。
  //   记在第一次读档**之前**——之后 u.name 会被存档覆盖。
  function captureBaseNames(){ for (const u of SIM.units) if (!u.baseName) u.baseName = u.name; }
  // 改名本身只有这一条路径：界面确认、测试注入、将来别处调用都走它。
  function applyUnitNames(map){
    if (!map || typeof map !== 'object') return 0;
    let changed = 0;
    for (const u of SIM.units) {
      const nm = typeof map[u.id] === 'string' ? map[u.id].trim() : '';
      if (!nm || nm === u.name) continue;
      // 旧名进别名表并去重：反复改（骑兵队→一队→左翼）时三个名字都能叫
      u.aliases = Array.from(new Set([...(u.aliases || []), u.name]));
      u.name = nm;
      changed++;
    }
    try { localStorage.setItem(NAME_KEY, JSON.stringify(map)); } catch (_) {}
    // 重注实体表：只重注，不动队列/日志（改名不该把正在执行的命令清掉）
    try { if (typeof CMD !== 'undefined' && CMD && CMD.rebind) CMD.rebind(); } catch (_) {}
    if (changed) { try { UI.refresh(); } catch (_) {} }
    return changed;
  }
  function loadSavedNames(){
    try {
      const raw = localStorage.getItem(NAME_KEY);
      if (!raw) return;
      applyUnitNames(JSON.parse(raw) || {});
    } catch (_) {}
  }
  try { captureBaseNames(); loadSavedNames(); } catch (_) {}
  // 给真机探针与调试留的口：改名不经过 DOM 也能验（不必去模拟填表）
  try {
    globalThis.UNIT_NAMES = {
      apply: applyUnitNames,
      current: () => Object.fromEntries(SIM.units.map(u => [u.id, u.name])),
      base: () => Object.fromEntries(SIM.units.map(u => [u.id, u.baseName])),
      check: (id, n) => (typeof UNDERSTAND !== 'undefined' ? UNDERSTAND.checkUnitRename(id, n) : { ok: true }),
    };
  } catch (_) {}

  ADJUTANT.wire({sim:SIM,ui:UI});
  CMD.wire({sim:SIM,ui:UI,rec:recHook});
  COMMANDER.wire(SIM);
  UI.boot();

  // ── b 层兜底的提示通道：semantic.js 不碰 UI，由装配层把它的说明接到界面 ──
  // 这个钩子必须在这里（同步）设好：semantic.js 是 ES module，一定在本文件之后执行；
  // 它加载失败时也要走这条路把原因说出来，所以不能等它先来注册。
  try { globalThis.SEMANTIC_NOTE = (msg) => UI.echo(msg); } catch (_) {}

  // ── a 层接线：实现已搬到 voice_wire.js（2026-12-06，BUILD 144 之后）──────────
  // 装配层在这一段只做两件事：把依赖递进去、把 PTT 与热词刷新露出来。
  // 接线本身（按下去录音、松手识别、热词、Ctrl、开屏话筒互斥）在 voice_wire.js 里。
  // 它不认识战场与命令——文本从 CMD.submit 进去，与手动打字同一个入口。
  // 为什么搬：main.js 属于 CORE，碰它就得按 L3 跑全量；语音线每轮改的都是这 181 行，
  //   等于每轮白付一遍全量。搬出去之后语音轮只跑 voice/ui 那几套。
  // ── 部队设置弹窗（121）────────────────────────────────────────────
  // 开局先给部队起名。它不是"设置菜单"：名字是玩家接下来要**开口说**的词，
  //   所以放在开局、语音自检之后——玩家刚试过说话，知道名字是要喊出来的。
  // 校验不在界面里写：`UNDERSTAND.checkUnitRename` 手里有全部词表（兵种别名、主将身份词、
  //   敌军叫法），界面只负责把 reason 显示出来。两套规则必然漂移，这是 90/118 的老教训。
  function wireUnitSetup(){
    const el=document.getElementById('unitSetup');
    if(!el||!el.classList) return {open(){},close(){},isOpen:()=>false};
    const rowsEl=document.getElementById('unitRows');
    const errEl=document.getElementById('unitSetupErr');
    const saveBtn=document.getElementById('unitSetupSave');
    const resetBtn=document.getElementById('unitSetupReset');
    const openBtn=document.getElementById('unitNamesBtn');
    const GLYPH={枪兵:'枪',弓兵:'弓',骑兵:'骑'};
    let open=false;
    const inputs=[];                       // [{u,input}]：行与部队一一对应

    function fill(){
      inputs.length=0;
      if(rowsEl)rowsEl.innerHTML='';
      for(const u of SIM.units){
        const row=document.createElement('div');row.className='unit-row';
        const icon=document.createElement('i');icon.className='unit-icon';
        icon.style.background=u.color||'#478ac2';icon.textContent=GLYPH[u.type]||'兵';
        const kind=document.createElement('span');kind.className='unit-kind';
        kind.textContent=u.type+(u.role==='commander'?' · 主将':'');
        const input=document.createElement('input');
        input.type='text';input.maxLength=6;input.value=u.name;
        if(input.dataset)input.dataset.id=u.id;
        input.setAttribute('aria-label',`${u.type}${u.role==='commander'?'（主将）':''}的名字`);
        if(input.addEventListener){
          input.addEventListener('input',validate);
          input.addEventListener('keydown',ev=>{ if(ev.key==='Enter')commit(); });
        }
        const alias=document.createElement('span');alias.className='unit-alias';
        alias.textContent=(u.aliases&&u.aliases.length)?`旧名 ${u.aliases.join('、')} 仍可用`:'';
        row.appendChild(icon);row.appendChild(kind);row.appendChild(input);row.appendChild(alias);
        if(rowsEl)rowsEl.appendChild(row);
        inputs.push({u,input});
      }
    }
    const valOf=r=>String((r.input&&r.input.value)||'').trim();
    function validate(){
      let err='';
      const seen=new Map();
      for(const r of inputs){
        const v=valOf(r);
        const res=(typeof UNDERSTAND!=='undefined'&&UNDERSTAND&&UNDERSTAND.checkUnitRename)
          ? UNDERSTAND.checkUnitRename(r.u.id,v) : {ok:true,value:v};
        if(r.input&&r.input.classList)r.input.classList.toggle('bad',!res.ok);
        if(!res.ok){ if(!err)err=`${r.u.name}：${res.reason}`; continue; }
        if(seen.has(res.value)){
          if(!err)err=`「${res.value}」重了：${seen.get(res.value)}和${r.u.name}不能同名`;
          if(r.input&&r.input.classList)r.input.classList.add('bad');
          continue;
        }
        seen.set(res.value,r.u.name);
      }
      if(errEl)errEl.textContent=err;
      if(saveBtn)saveBtn.disabled=!!err;
      return !err;
    }
    function show(){
      fill();validate();
      open=true;
      el.style.display='grid';
      if(el.hidden!==undefined)el.hidden=false;
      try{document.body.classList.add('sheet-open');}catch(_){}
      const first=inputs[0];
      if(first&&first.input&&first.input.focus)first.input.focus();
    }
    function hide(){
      open=false;
      el.style.display='none';
      if(el.hidden!==undefined)el.hidden=true;
      try{document.body.classList.remove('sheet-open');}catch(_){}
    }
    function commit(){
      if(!validate())return;
      const map={};
      for(const r of inputs)map[r.u.id]=valOf(r)||r.u.baseName||r.u.name;
      const n=applyUnitNames(map);
      // 141：改名之后把新名字补进语音热词（引擎多半还没建——玩家还没开过麦）
      try { if (typeof globalThis.refreshVoiceHotwords === 'function') globalThis.refreshVoiceHotwords(); } catch (_) { }
      hide();
      if(n)UI.echo(`部队名已改：${SIM.units.map(u=>u.name).join('、')}。旧名字照样认得。`);
    }
    function reset(){
      for(const r of inputs)if(r.input&&r.u.baseName)r.input.value=r.u.baseName;
      validate();
    }
    if(saveBtn&&saveBtn.addEventListener)saveBtn.addEventListener('click',commit);
    if(resetBtn&&resetBtn.addEventListener)resetBtn.addEventListener('click',reset);
    if(openBtn&&openBtn.addEventListener)openBtn.addEventListener('click',show);
    if(el.addEventListener)el.addEventListener('keydown',ev=>{ if(ev.key==='Escape')hide(); });
    return {open:show,close:hide,isOpen:()=>open,validate,commit};
  }
  const UNIT_SETUP = wireUnitSetup();

  // ── 开屏提示（120b／130 改）────────────────────────────────────────
  // 要它解决的是两件事：① 语音的入口是"按住 Ctrl"或"按住 🎤"，没有任何地方写，新玩家不可能猜到；
  //   ② 第一次要下 37MB，不提前说要等，玩家只会以为卡死然后关页面。
  // 130 上司试玩报了两条：手机端在这个界面按语音"毫无反应、不显示说了什么"，且要求
  //   **就在这个界面把语音测通、模型下好，才允许进下一屏**。所以这块从"说明文字"变成
  //   真的入口：卡片里自带 🎤（#mMic 在 z-index 15 的浮层上，被 z-index 60 的开屏盖住，
  //   手指根本按不到），识别原文与系统回执都回到这一栏，模型没就绪「下一步」不放行。
  function wireIntro() {
    const el = document.getElementById('intro');
    if (!el || !el.classList) return null;
    // 130 的坑：这块**只能是文字行**。以前拿 #introVoice（整个容器）当写入目标，
    //   加了 🎤 之后一次 setLine 就把按钮从 DOM 里擦掉——点了没反应的第二种死法。
    const lineEl = document.getElementById('introVoiceLine') || document.getElementById('introVoice');
    const startBtn = document.getElementById('introStart');
    const micBtn = document.getElementById('introMic');
    const micLabel = document.getElementById('introMicLabel');
    let open = true;
    let ready = false;          // 模型就绪（可以放开「下一步」）
    let blocked = false;        // 这台设备根本不能录音（不是慢，是没有）
    let prepDone = false;       // prep 这次跑完了（成功与否都算）
    let prepPromise = null;
    const START_LABEL = '下一步：给部队起名';
    const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const setLine = html => { if (lineEl) lineEl.innerHTML = html; };
    const setStart = (txt, off) => {
      if (!startBtn) return;
      if (txt && startBtn.textContent !== txt) startBtn.textContent = txt;
      if ('disabled' in startBtn) startBtn.disabled = !!off;
    };
    const setMic = (state, label) => {
      if (micBtn && micBtn.classList) {
        micBtn.classList.remove('on', 'arming', 'transcribing', 'error');
        if (state) micBtn.classList.add(state);
      }
      if (micLabel && label) micLabel.textContent = label;
    };

    // 下载/初始化模型。**只跑一趟**：两次并发会让 ensureLocal 的 localTried 提前置位，
    //   第二趟拿到 null 直接掉到本机 HTTP 兜底上（线上必然失败），看起来像"语音坏了"。
    //   返回 true＝就绪；false＝失败但已把按钮改成"先不用语音，进局"，再点一次就放行。
    const prep = () => {
      if (ready) return Promise.resolve(true);
      if (prepPromise) return prepPromise;
      if (blocked) return Promise.resolve(false);
      setMic('arming', '加载中');
      setStart('正在加载语音模型…', true);
      setLine('正在加载语音模型（约 37MB，只需第一次）…<br><span class="bad">请先别关页面</span>，进度会显示在这行。');
      prepPromise = (async () => {
        let ok = false;
        try { ok = !!(typeof VOICE !== 'undefined' && VOICE && VOICE.prewarm && await VOICE.prewarm()); } catch (_) { ok = false; }
        prepPromise = null; prepDone = true; ready = ok;
        if (micBtn) micBtn.disabled = !ok;
        if (ok) {
          setMic('', '按住说');
          setStart(START_LABEL, false);
          setLine('✓ <b>语音已就绪</b>。按住下面的 🎤 说一句「报告」，松开就能看到识别结果。');
        } else {
          setMic('error', '不可用');
          setStart('先不用语音，进局', false);
          setLine('<span class="bad">语音模型没加载成功</span>（网络或浏览器存储受限）。<br>' +
                  '再点「下一步」可以重试；不想等就直接进局，打字下令一样能玩。');
        }
        return ok;
      })();
      return prepPromise;
    };

    const close = () => {
      if (!open) return;
      open = false;
      el.classList.add('gone');
      try { document.body.classList.remove('intro-open'); } catch (_) {}
      setTimeout(() => { el.style.display = 'none'; }, 260);
      try { sessionStorage.setItem('hbq.intro.seen', '1'); } catch (_) {}
      // 130：关屏时模型通常已经在开屏里下完了；没下完（比如人是按 Esc 跳过的）就接着下，
      //   这样进局后第一次按 🎤 不用再等。prep() 自带去重，重复调用不会再开一趟。
      setTimeout(() => { prep().catch(() => {}); }, 300);
      // 121：开屏关掉之后进部队设置——语音自检过、人就在局里了，先把自己的部队叫顺口，再开打。
      setTimeout(() => { try { UNIT_SETUP.open(); } catch (_) {} }, 240);
    };

    // 同一个标签页里只显示一次：点「再来一局」是整页重载，不该把开屏再甩一遍。
    //   但预热照旧——重载后引擎要重新实例化，不预热的话第一次按 🎤 又变回 6 秒。
    let seen = false;
    try { seen = sessionStorage.getItem('hbq.intro.seen') === '1'; } catch (_) {}
    if (seen) {
      open = false;
      el.style.display = 'none';
      try { document.body.classList.remove('intro-open'); } catch (_) {}
      setTimeout(() => { prep().catch(() => {}); }, 800);
      return { isOpen: () => false, close() { }, speech() { }, status() { }, download() { }, note() { } };
    }

    // 130：设备根本不支持录音（非 https / 无 getUserMedia）时，先说清楚，别让人对着 🎤 按半天。
    try {
      if (typeof VOICE !== 'undefined' && VOICE && VOICE.isSupported && !VOICE.isSupported()) {
        blocked = true;
        if (micBtn) micBtn.disabled = true;
        setMic('error', '不可用');
        setStart(START_LABEL, false);
        setLine('<span class="bad">这个浏览器录不了音</span>（要用 https 打开并允许麦克风）。<br>仍可打字下令，一样能玩。');
      }
    } catch (_) {}

    // 130：**一进开屏就下模型**，不等关屏、不等按下去。上司的要求是"就在这个界面把语音准备好"，
    //   而玩家读这几条说明要十几秒，正好够下完。省流量/2G 不自动下——37MB 不该偷跑别人的流量；
    //   那种情况下等他自己按「下一步」时再下（prep 里下），进度照样显示。
    if (!blocked) {
      let saveData = false;
      try {
        const c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
        saveData = !!(c && (c.saveData || /(^|-)2g$/.test(String(c.effectiveType || ''))));
      } catch (_) {}
      if (!saveData) setTimeout(() => { if (open && !prepDone) prep().catch(() => {}); }, 700);
    }

    // 「下一步」＝这里唯一的前进门。模型没就绪就先下（按钮显示"正在加载…"），
    //   下完自动进下一屏；下失败才把按钮改成"先不用语音，进局"，第二次点放行——不把人困在开屏。
    if (startBtn && startBtn.addEventListener) startBtn.addEventListener('click', () => {
      if (ready || (prepDone && !ready) || blocked) { close(); return; }
      prep().then(ok => { if (ok) close(); });
    });
    document.addEventListener('keydown', ev => {
      if (!open) return;
      if (ev.key === 'Escape') close();            // 救急出口：键盘用户想跳过就跳，不拦
      if (ev.key === 'Enter') { if (startBtn && startBtn.click) startBtn.click(); }
    });

    // 130：开屏里的 🎤 接到**同一个** PTT（wireVoice 里的 press/release）。
    //   开屏是 z-index 60 的整屏遮罩，#mMic 在它下面按不到；而且 PTT 里那套
    //   "权限回来时手已松""松手 3 秒放开麦克风""与副将播报互斥"抄一份出来就是两套行为。
    if (micBtn && micBtn.addEventListener) {
      // 按住的状态用变量记，不用 classList 反查：class 是画出来的结果，
      //   拿它当状态机的话，样式改一次就可能让"松开"判不出来（永不松手＝录到 15 秒上限）。
      let micHeld = false;
      const down = ev => {
        if (micBtn.disabled || prepPromise) { setLine('语音模型还在加载，好了会自动说一声，稍等一下…'); return; }
        if (ev && ev.preventDefault) ev.preventDefault();
        const p = globalThis.PTT;
        if (!p || !p.press) { setLine('<span class="bad">语音层还没装配好</span>，刷新页面再试。'); return; }
        micHeld = true;
        setMic('on', '松开识别');
        try { p.press(ev); } catch (_) {}
      };
      const up = ev => {
        if (!micHeld) return;
        micHeld = false;
        setMic('', '按住说');
        const p = globalThis.PTT;
        if (p && p.release) { try { p.release(ev); } catch (_) {} }
      };
      micBtn.addEventListener('pointerdown', down);
      micBtn.addEventListener('pointerup', up);
      micBtn.addEventListener('pointerleave', up);
      micBtn.addEventListener('pointercancel', up);
      micBtn.addEventListener('keydown', ev => { if (ev.key === ' ' || ev.key === 'Enter') down(ev); });
      micBtn.addEventListener('keyup', ev => { if (ev.key === ' ' || ev.key === 'Enter') up(ev); });
    }

    return {
      isOpen: () => open,
      close,
      // 给 wireVoice 用的"非识别结果"提示：麦克风刚就绪要重按、上一句还在识别之类。
      note(text) { if (open && text) setLine(esc(text)); },
      // 134：边说边显示。开屏是这个 demo 里玩家第一次说话的地方，识别文本必须在这里就看得见——
      //   以前要等松手才出字，玩家在开屏就已经不知道自己在说什么了。
      hearing(text) {
        if (!open) return;
        const t = String(text || '').trim();
        if (t) setLine(`正在听：<span class="heard">「${esc(t)}」</span>`);
      },
      speech(text, empty) {
        if (empty || !text) { setLine('<span class="bad">没听清</span>　再说一次；不想试就点「下一步」直接进局。'); return; }
        setLine(`<span class="ok">听清了</span>　你说：<span class="heard">「${esc(text)}」</span><br>语音这条路通了，点「下一步」继续。`);
      },
      status(state, detail) {
        if (!open) return;
        if (state === 'arming') { setMic('arming', '等授权'); setLine('正在申请麦克风权限，浏览器会弹一个允许框，点允许…'); }
        else if (state === 'recording') { setMic('on', '松开识别'); setLine('正在录音…松开 🎤 就识别。'); }
        else if (state === 'transcribing') { setMic('transcribing', '识别中'); setLine((detail && detail.loading) ? '识别中…首次要加载模型，比平时多几秒。' : '识别中…'); }
        else if (state === 'error') { setMic('error', '按住说'); setLine(`<span class="bad">${esc((detail && detail.message) || '语音不可用')}</span>`); }
        else if (state === 'unsupported') { setMic('error', '不可用'); setLine('<span class="bad">这台设备用不了语音</span>，打字下令一样能玩。'); }
        else if (state === 'listening') { setMic('', '按住说'); setLine('麦克风已开：按住 🎤 说一句，松开就识别<span class="only-desk">（也可以按住 <span class="intro-key">Ctrl</span>）</span>。'); }
      },
      download(p) {
        if (!open || !p) return;
        if (p.state === 'loading') { setLine('正在准备语音识别引擎…'); return; }
        if (p.state !== 'downloading') return;
        // 这里的 MB 只算模型文件（引擎 12MB 是另一段、已加载完），所以分母写 25 不是 37，
        //   否则数字停在 25 不动，看着像卡死。
        setLine(`正在下载语音模型 <b>${((p.loaded || 0) / 1e6).toFixed(1)} MB</b> / 约 25 MB（引擎已加载）　第一次才要下`);
      },
    };
  }
  // ── 本局任务（139）───────────────────────────────────────────────
  // 默认图带关卡数据，开场第一屏就要把"这一局要干什么"写出来：目标只从
  //   `SIM.scenario.phases` 取，界面里不另抄一份文案（抄一份就会和裁决分叉）。
  // 没有关卡数据（`?map=gen` 的程序生成图）时这块保持 hidden，页面上的说明文字
  //   本来也只在有场景时才提"三营→援军"。
  function wireIntroGoal() {
    const el = document.getElementById('introGoal');
    if (!el) return;
    let scn = null;
    try { scn = SIM.scenario || null; } catch (_) { return; }
    const phases = scn && Array.isArray(scn.phases) ? scn.phases : null;
    if (!phases || !phases.length) return;
    const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    el.innerHTML = `<b>本局任务 · ${esc(scn.name || '')}</b><br>` + phases.map((p, i) =>
      `<span class="ph">第 ${i + 1} 步</span> ${esc(p.title)}：${esc(p.goal)}`).join('<br>');
    el.hidden = false;
  }

  const INTRO = wireIntro();
  try { wireIntroGoal(); } catch (_) {}
  // 130：开屏从"一段说明"变成"进局的闸门"（模型没就绪不放行），它是不是还开着、
  //   现在卡在哪一步，外面必须看得到——否则测试只能靠 style.display 猜。
  //   和 PTT 一样是装配层故意露出来的一个口子，不给业务代码用。
  try { globalThis.INTRO = INTRO; } catch (_) {}

  // a 层接线（实现在 voice_wire.js）：递依赖，露 PTT 与热词刷新。
  //   PTT 给手机话筒与开屏话筒共用一套 press/release；refreshVoiceHotwords 给起名屏在改名后重取。
  try {
    const vw = (typeof VOICEWIRE !== 'undefined' && VOICEWIRE)
      ? VOICEWIRE.attach({
        VOICE: globalThis.VOICE, UI: globalThis.UI, SPEECH: globalThis.SPEECH,
        CMD: globalThis.CMD, UNDERSTAND: globalThis.UNDERSTAND, SIM: globalThis.SIM, INTRO
      }) : null;
    if (vw) {
      try { globalThis.PTT = { press: vw.press, release: vw.release }; } catch (_) {}
      if (vw.refreshHotwords) { try { globalThis.refreshVoiceHotwords = vw.refreshHotwords; } catch (_) {} }
    }
  } catch (e) { try { UI.setVoiceState('error', { message: String(e && e.message || e) }); } catch (_) {} }

  // ── 再来一局（119）────────────────────────────────────────────────
  // 以前打完一局只有一句"刷新页面可再来一局"，试玩的人得自己去刷地址栏，而且刷新后
  // 浏览器往往带回同一个 URL——想换图还得自己删 seed 参数。这里给一个按钮：
  //   普通点击＝去掉 ?seed= 重载（无参时 sim 每局随机，见 worldgen 的种子优先级）；
  //   按住 Shift＝把当前种子写回 ?seed= 重载（同一张图，用来复现或重打）。
  // 用 location.replace 而不是 reload：不在历史里堆一堆战局，后退键仍能回上一页。
  // 刻意不做"原地重建整局"：sim/worldgen 的初始化把地基常量按引用捕获，运行时重建
  // 要改十几处闭包（56 的注释里写着"灌 terrain 用的是已建好的数组，不换引用"）。
  // 重载是唯一零风险的重开路径，代价只是重新加载一次脚本。
  function wireRestart(){
    const b = document.getElementById('restartBtn');
    if (!b || !b.addEventListener) return;
    b.addEventListener('click', ev => {
      const u = new URL(location.href);
      const keep = !!(ev && ev.shiftKey);
      if (keep) u.searchParams.set('seed', SIM.SEED);
      else u.searchParams.delete('seed');
      location.replace(u.toString());
    });
  }
  try { wireRestart(); } catch (_) {}

  let lastTime=performance.now();
  function tick(now){
    // 真实时间不再直接当模拟步长（66）：它只回答"这一帧该推进几步、插值多少"。
    //   0.25 秒上限＝MAX_CATCHUP 步，切标签页回来最多补 5 步，不会一帧跑上千步卡死。
    const dt=Math.min((now-lastTime)/1000,.25);lastTime=now;
    // c / c′ 与 d 层走**同一个逻辑步**（102）：以前它们拿"这一帧共补了几步"的合计，
    //   一帧里补 2 步时只跑一次，补步越多越慢半拍——10fps 与 20fps 同种子轨迹不同，
    //   而 `?seed=` 复现是硬约束。现在交给 sim 在每一步之后回调一次，合计一秒仍是 1 秒。
    const f=SIM.tick(dt,stepSec=>{
      CMD.tick(stepSec);        // c 层：组合句排队
      COMMANDER.tick(stepSec);  // c′ 层：敌军指挥决策
    });
    // e1（编制/队形）走**真实帧 dt**，不走 20Hz 逻辑步：逻辑步决定事实，帧决定画面。
    //   67 之前它在 sim.step() 里按 1/20 推进，而重绘只在下面那几个 dirty 标志为真时才发生——
    //   全场静止时 tick 连续返回全 false，兵位却还在逼近模板，于是队形冻在"过渡到一半"。
    //   现在由它自己回答"这一帧还用不用再画"（换阵了 / 还有兵没站到位 / 队形还在转）。
    const troopDirty=TROOP.update(SIM.allUnits, dt);
    // 68：执行正确率的取证——到了"命令后 3 个模拟秒"就把战场真值贴回那条记录。
    //   放在这里是因为只有装配层知道"SIM 的钟走到哪了"，recorder 本身不认时间。
    if(recSettle)recSettle(false);
    // 营地可以是 0 处（55：营地数是地图数据，不是常量）。这里原来直接读 `SIM.site.progress`，
    //   空营地地图上第一帧就 null.progress 抛异常，requestAnimationFrame 断掉 → 整局卡在开局。
    // 122：交战中要一直重画——呼吸框与掉血数字是帧动画，只靠 changed 会卡在半空。
    if(f.changed||f.moving||f.moraleDirty||f.awareDirty||f.staminaDirty||troopDirty||UI.fxBusy()||(SIM.site&&SIM.site.progress>0))UI.draw();
    UI.renderList();UI.updateInfo();UI.updateWar();
    ADJUTANT.observe(dt);   // c8 副将：只报变化，节流 1.6 秒一句，自己决定说不说（跟墙上的钟走）
    // e′ 语音层：自己排队、自己念完一句再取下一句（不抢占）。吃真实帧 dt 的毫秒数——
    //   它管的是"人说话的节奏"，与 20Hz 逻辑步无关。
    try { if (typeof SPEECH !== 'undefined' && SPEECH) SPEECH.tick(dt * 1000); } catch (_) {}
    UI.flush();
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
})();
