// voice_wire.js — 语音接线（装配的一小段，2026-12-06 从 main.js 搬出）
//
// 为什么要独立（不是"代码整齐"）：
//   main.js 在测试分级里属于 CORE——碰它就得按 L3 跑全量（本机约 264 秒）。
//   而语音这条线每改一次（141/144/146 三轮都是），改的都是这里那 181 行接线，
//   于是每轮都被迫付一遍全量。搬出来之后：语音线改本文件 → 只跑 voice/ui 那几套。
//
// 职责边界（与搬出前逐字一致，不许在搬运中顺手改行为）：
//   · VOICE --文本--> CMD.submit，与手动打字**同一个入口**（source:'voice' 带下去）；
//   · VOICE --状态/进度/半句--> UI 与开屏（只画，不判）；副将播报与 PTT 互斥；
//   · 把 PTT 的按下/松开收敛成**唯一一对** press/release，手机话筒与开屏话筒共用；
//   · 把本局地名、部队名、b 层命令域词表灌成热词（只在建识别器时读一次）。
//
// 本文件不认识：战场规则、命令合法性、地图、副将台词。它只搬文本、状态与热词。
// 依赖全部由装配层注入，读不到就不接（语音坏了不影响打字下令与游戏循环）。
(() => {
  'use strict';

  function attach(deps) {
    const d = deps || {};
    const VOICE = d.VOICE, UI = d.UI, CMD = d.CMD, INTRO = d.INTRO;
    const SPEECH = d.SPEECH || null;
    const UNDERSTAND = d.UNDERSTAND, SIM = d.SIM;

    if (typeof VOICE === 'undefined' || !VOICE) return null;
    if (!VOICE.isSupported()) { UI.setVoiceState('unsupported'); return null; }

    // 120b：这里原来有一段早退——"从非回环地址打开就把 🎤 置灰"。那是 120 之前
    // 「识别只能跑在本机 Python 服务」时代写的；120 把识别搬进页面之后它变成反的了：
    // 线上是 https、hostname 不是回环地址，于是**每个访客的 🎤 都被判成「不可用」并置灰**，
    // 而页内 wasm 明明是好的（`_probe120_live_asr` 直接调引擎能识别，走的不是这条 UI 路径，
    // 所以 120 发布时没测出来）。现在页内引擎优先、本机 HTTP 只作兜底，远端页面照样能识别；
    // 两条都不通时，错误文案会自己把原因说出来。LOCAL_HOSTS 仍用于校验 `?voice=`。
    const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]'];

    // ── 162 V1：真机取证（VOICE_DEBUG.trace）──────────────────────────────
    // 为什么非要有：判据是「录音窗口 ∩ 播报窗口 = 0」，这只有真机能验——桌面没有设备 TTS，
    //   也读不到手机实际的 AEC 状态（constraints 是我们"要"的，getSettings 才是设备"给"的）。
    // 纪律：**只记事实，不参与任何判断**。记不下、抛错，一律吞掉——取证的东西坏了不许影响说话。
    const T0 = (typeof performance !== 'undefined' && performance.now) ? performance.now.bind(performance) : Date.now;
    const traceT0 = T0();
    const TRACE_CAP = 240;              // 环形缓冲：约 20 轮完整对话，内存可忽略
    const traceBuf = [];
    const trace = (type, extra) => {
      try {
        const e = { t: +(T0() - traceT0).toFixed(1), type };
        if (extra) Object.assign(e, extra);
        traceBuf.push(e);
        if (traceBuf.length > TRACE_CAP) traceBuf.splice(0, traceBuf.length - TRACE_CAP);
      } catch (_) { }
    };
    // 两条窗口：录音窗口（麦克风开→识别返回）与播报窗口（开口→念完/被掐断）。
    //   重叠毫秒在 dump 里算，不在采集时算——采集只管开始和结束两个时刻。
    const micSpans = [];               // [[start,end], ...] 时间轴是本层 T0
    const speakSpans = [];
    let micOpenAt = 0, speakOpenAt = 0;
    const speakingNow = () => { try { return !!(SPEECH && SPEECH.speaking && SPEECH.speaking()); } catch (_) { return false; } };
    const micOnNow = () => { try { return !!(SPEECH && SPEECH.__micOn && SPEECH.__micOn()); } catch (_) { return false; } };
    // 164：公开的只读口。setMic(false) 恢复播报前必须重新问一次——250ms 静默尾巴里
    //   玩家可能又按下了，那时绝不能放音。__micOn 仍是测试用的内部口，行为完全相同。
    const micOnPublic = () => {
      try { if (SPEECH && typeof SPEECH.isMicOn === 'function') return !!SPEECH.isMicOn(); } catch (_) { }
      return micOnNow();
    };
    const nowT = () => +(T0() - traceT0).toFixed(1);

    // 手机的系统 TTS：cancel() 只是"请求停"，已经送进混音器的声音还会放一小段。
    //   speech.js 的 speak-cut 是逻辑层事件，不能拿它当真实停音时刻——这是 164 改前
    //   量出 148ms 重叠的原因。这里读系统自己的 speaking/pending，把尾音算进播报窗口。
    const TTS_CONFIRM_MS = 600;         // 确认窗口上限：超时也放行，不让 PTT 永久卡住
    const sysTtsActive = () => {
      try {
        const g = globalThis;
        const s = g && (g.speechSynthesis || (g.window && g.window.speechSynthesis));
        return !!(s && (s.speaking || s.pending));
      } catch (_) { return false; }
    };
    let ttsTimer = 0;
    let ttsWaiters = [];
    const wakeTtsWaiters = () => { const ws = ttsWaiters.splice(0); for (const f of ws) { try { f(); } catch (_) { } } };
    const closeSpeakSpan = (phase, why, text, waited) => {
      if (!speakOpenAt) return;
      speakSpans.push([speakOpenAt, nowT()]);
      speakOpenAt = 0;
      trace('speak', { phase, why: why || null, text: text || '', waited: +(waited || 0).toFixed(1) });
    };
    // 被 PTT 掐断时，若系统还在响，播报窗口先不收口，20ms 一问，真停了再收。
    const watchTtsTail = ev => {
      if (!speakOpenAt) return;
      if (!sysTtsActive()) { closeSpeakSpan('cut', ev.why, ev.text, 0); return; }
      const at = nowT();
      trace('tts', { phase: 'tail-wait', text: ev.text || '' });
      const step = () => {
        const waited = nowT() - at;
        if (!sysTtsActive() || waited >= TTS_CONFIRM_MS) {
          ttsTimer = 0;
          closeSpeakSpan('cut', ev.why, ev.text, waited);
          trace('tts', { phase: 'tail-end', waitedMs: +waited.toFixed(1), timeout: waited >= TTS_CONFIRM_MS });
          wakeTtsWaiters();
        } else ttsTimer = setTimeout(step, 20);
      };
      if (!ttsTimer) ttsTimer = setTimeout(step, 20);
    };
    // 按住说话前等系统真的安静下来，再开麦克风。超时也走（真机上卡住比晚 600ms 更糟）。
    const waitTtsQuiet = () => {
      if (!sysTtsActive()) return Promise.resolve(0);
      const at = nowT();
      return new Promise(resolve => {
        let settled = false;
        const done = () => { if (settled) return; settled = true; resolve(+(nowT() - at).toFixed(1)); };
        ttsWaiters.push(done);
        setTimeout(done, TTS_CONFIRM_MS + 50);
      });
    };

    // 播报起止由 speech.js 的旁听者送来（轮询 speaking() 只能知道"某一刻在念"，算不出区间）
    try {
      if (SPEECH && SPEECH.setObserver) SPEECH.setObserver(ev => {
        if (!ev) return;
        const t = nowT();
        if (ev.type === 'speak-start') { if (!speakOpenAt) speakOpenAt = t; trace('speak', { phase: 'start', text: ev.text || '' }); return; }
        // end 与 cut 都可能是"结束"：cut 之后驱动那一路还可能迟到一次 onEnd，不重复记
        if (ev.type === 'speak-end') { closeSpeakSpan('end', null, ev.text, 0); return; }
        if (ev.type === 'speak-cut') { watchTtsTail(ev); return; }
      });
    } catch (_) { }

    const overlapMs = (a, b) => {
      let sum = 0;
      for (const [as, ae] of a) {
        for (const [bs, be] of b) {
          const lo = Math.max(as, bs), hi = Math.min(ae, be);
          if (hi > lo) sum += hi - lo;      // 两个闭区间只取交集长度，负数不算
        }
      }
      return sum;
    };

    // 取证出口。手机上没有控制台，所以调用方把 dump() 的字符串贴回即可。
    const voiceDebug = {
      clear() { traceBuf.length = 0; micSpans.length = 0; speakSpans.length = 0; micOpenAt = 0; speakOpenAt = 0; return true; },
      trace() { return traceBuf.slice(); },
      mark(name, extra) { trace('mark', Object.assign({ name: String(name || '') }, extra || {})); return true; },
      spans() {
        const now = nowT();
        return {
          mic: micSpans.concat(micOpenAt ? [[micOpenAt, now]] : []),
          speak: speakSpans.concat(speakOpenAt ? [[speakOpenAt, now]] : []),
          open: { mic: !!micOpenAt, speak: !!speakOpenAt },
        };
      },
      dump() {
        const sp = this.spans();
        const ov = overlapMs(sp.mic, sp.speak);
        let micAll = 0; for (const [a, b] of sp.mic) micAll += b - a;
        const out = [];
        out.push(`# VOICE_DEBUG  ${new Date().toISOString()}`);
        out.push(`# UA  ${(typeof navigator !== 'undefined' && navigator.userAgent) || '?'}`);
        let ms = null; try { ms = VOICE.micSettings ? VOICE.micSettings() : null; } catch (_) { }
        out.push(`# 麦克风实际参数  ${ms ? JSON.stringify(ms) : '未打开（先按住说一句再 dump）'}`);
        out.push(`# 录音窗口 ${sp.mic.length} 段共 ${micAll.toFixed(0)}ms ｜ 播报窗口 ${sp.speak.length} 段（含系统 TTS 尾音）｜ **重叠 ${ov.toFixed(0)}ms**`);
        out.push(`# 判据：重叠 = 0 才算「录音时副将一声不出」；>0 说明互斥漏了，看下面事件定位`);
        if (sp.speak.length) {
          out.push('# 播报段（开始/结束/时长）');
          for (const [a, b] of sp.speak) out.push(`#   ${a.toFixed(0)} → ${b.toFixed(0)}  (${(b - a).toFixed(0)}ms)`);
        }
        out.push('--- 事件（t = 页面语音层启动后的毫秒）---');
        for (const e of traceBuf) {
          const rest = Object.keys(e).filter(k => k !== 't' && k !== 'type')
            .map(k => {
              const v = e[k];
              if (v === null || v === undefined) return `${k}=null`;
              if (typeof v === 'object') return `${k}=${JSON.stringify(v)}`;
              return `${k}=${v}`;
            }).join(' ');
          out.push(`${String(e.t).padStart(7)}ms  ${e.type.padEnd(10)} ${rest}`);
        }
        return out.join('\n');
      },
    };
    try { globalThis.VOICE_DEBUG = voiceDebug; } catch (_) { }

    // 手机上拿不到控制台（iOS Safari 要连电脑才有），所以给一个**只在 ?voicedump=1 时**出现的按钮：
    //   点一下把 dump() 抄进剪贴板。默认玩家看不到这个按钮，线上正常路径一个字节都不变。
    try {
      if (new URLSearchParams(location.search).get('voicedump') === '1' && document.body && document.createElement) {
        const box = document.createElement('div');
        box.id = 'voiceDumpBtn';
        box.textContent = '语音取证';
        box.style.cssText = 'position:fixed;right:8px;bottom:88px;z-index:99999;padding:8px 12px;'
          + 'background:#1b1b1b;color:#eee;border-radius:6px;font:13px/1.2 sans-serif;opacity:.85';
        box.addEventListener('click', async () => {
          const text = voiceDebug.dump();
          let ok = false;
          try { await navigator.clipboard.writeText(text); ok = true; } catch (_) { }
          if (!ok) {
            // 非 https 或旧浏览器没有 clipboard，退回 execCommand
            const ta = document.createElement('textarea');
            ta.value = text;
            document.body.appendChild(ta);
            ta.select();
            try { ok = document.execCommand('copy'); } catch (_) { }
            document.body.removeChild(ta);
          }
          box.textContent = ok ? '已复制，粘给开发' : '复制失败，下面这段长按全选';
          if (!ok) {
            const pre = document.createElement('pre');
            pre.textContent = text;
            pre.style.cssText = 'position:fixed;left:0;top:0;right:0;max-height:70%;overflow:auto;'
              + 'background:#000;color:#0f0;font:11px/1.3 monospace;z-index:100000;padding:6px;white-space:pre-wrap';
            document.body.appendChild(pre);
          }
        });
        document.body.appendChild(box);
      }
    } catch (_) { }

    // 后端地址默认 127.0.0.1:8415；换端口时用 ?voice=http://127.0.0.1:8416 打开即可
    // 102：**只认回环地址**。以前把参数原样塞进 endpoint，一条构造好的链接就能让
    //   页面把麦克风录音 POST 到别人的服务器（页面来源校验只管了"从哪打开"，没管"发给谁"）。
    try {
      const ep = new URLSearchParams(location.search).get('voice');
      if (ep) {
        let epHost = '';
        try { epHost = new URL(ep, location.href).hostname.replace(/^\[|\]$/g, ''); } catch (_) { }
        if (LOCAL_HOSTS.some(h => h.replace(/^\[|\]$/g, '') === epHost)) VOICE.configure({ endpoint: ep });
        else UI.echo('已忽略 ?voice= 里的外部地址：识别服务只允许本机回环地址（127.0.0.1 / localhost）。');
      }
    } catch (_) { }

    // 151：真机取证开关。浏览器的降噪与自动增益有可能把末字的弱尾音当噪声切掉，
    //   ?voicemic=raw 关掉这两项（回声消除留着，游戏自己在放音效），用来在真机上做一次 A/B。
    //   默认不改，仍是三个都开。
    try {
      const micMode = new URLSearchParams(location.search).get('voicemic');
      if (micMode === 'raw') {
        VOICE.configure({ micConstraints: { channelCount: 1, echoCancellation: true, noiseSuppression: false, autoGainControl: false } });
      }
    } catch (_) { }

    // 按键真实状态。**声明提到 onText 之前**：识别回来时要看手还在不在按（162 V1），
    //   而 onText 是在下面 press/release 之前注册的，声明留在原处会落在 TDZ 里。
    let pressed = false, starting = false, pressGen = 0;

    // 恢复播报的唯一入口。手还按着不放音；放开后 speech.js 留 250ms 静默尾巴，
    //   尾巴过后、真正恢复播报之前再用 isMicOn() 问一次——这期间又按下就重新掐断，
    //   不让播报灌进新开的麦克风。
    const RESUME_CONFIRM_MS = 300;
    const resumeSpeech = () => {
      if (pressed) { trace('resume', { phase: 'skip', pressed: true, micOn: micOnPublic() }); return false; }
      trace('resume', { phase: 'set-mic-false', micOnBefore: micOnPublic() });
      try { if (SPEECH) SPEECH.setMic(false); } catch (_) { }
      const gen = pressGen;
      setTimeout(() => {
        if (gen !== pressGen || !micOnPublic()) return;   // 新一轮 press 自己掐断，不重复 abort
        trace('resume', { phase: 'abort-after-repress', micOn: true });
        try { if (SPEECH && SPEECH.abort) SPEECH.abort('ptt'); } catch (_) { }
      }, RESUME_CONFIRM_MS);
      return true;
    };

    // 同次录音的最终结果只提交一次，两次真正的同一句军令仍可执行两次。
    const delivered = new Set();
    // 看按下和开始录音的时刻。开屏试麦、选图和首次起名期间开始的声音，晚到也不发令。
    const beforeBattle = () => !!(d.setupPending?.() || INTRO?.isOpen());
    const previews = new Set();
    let previewPress = false, previewRecording = false;
    function trialResult(session, resultIndex) {
      return session != null && resultIndex != null
        ? previews.has(session + '/' + resultIndex) : previewRecording;
    }
    VOICE.onText(({ text, empty, session, resultIndex, isFinal }) => {
      if (isFinal === false) return;
      if (session != null && resultIndex != null) {
        const token = String(session) + '/' + resultIndex;
        if (delivered.has(token)) {
          trace('duplicate-final', { session, resultIndex, isFinal: true });
          return;
        }
        delivered.add(token);
        if (delivered.size > 128) delivered.delete(delivered.values().next().value);
      }
      // 162 V1：手还按着就**先不恢复播报**。
      //   原来这里无条件 setMic(false)：识别因 15 秒上限、或因误触提前返回时，
      //   播报会灌进还开着的麦克风，副将的话被录进去当成一条新军令（死循环的入口）。
      //   手已松开才恢复；手还按着的，交给 release 的 3 秒兜底（那里也判 pressed）。
      trace('onText', { session, resultIndex, isFinal: true, text: text || '', empty: !!empty, pressed, micOn: micOnPublic() });
      resumeSpeech();
      // 153b：纠错提到**所有分支之前**，包括下面的开屏自检。
      //   原来这一句在开屏 return 之后 —— 玩家在开屏按住 🎤 试「二队去北营」，看到的是原始串
      //   「二队区北营」，以为纠错根本没生效（2026-12-07 上司反馈的现象之一）。
      //   开屏只显示、不进命令层，纠错只改要显示的字，不会把自检变成一条军令。
      let said = text;
      try {
        if (!empty && said && typeof UNDERSTAND !== 'undefined' && UNDERSTAND.fixHeard) said = UNDERSTAND.fixHeard(said);
      } catch (_) { }
      // 开屏里的语音自检：结果只显示在开屏上，**不进命令层**——玩家还没开始玩，
      //   一句"报告"不该变成一条已执行的军令。
      if (INTRO && INTRO.isOpen()) { INTRO.speech(said, empty || !said); return; }
      if (trialResult(session, resultIndex) || beforeBattle()) {
        trace('preview-only', { session, resultIndex });
        return;
      }
      if (empty || !said) { UI.voiceNote('没听清，再说一次（或直接打字）。'); UI.echo('没听清，再说一次（或直接打字）。'); return; }
      // 144：兵种词同音收紧（工兵→弓兵、枪柄堆→枪兵队）。放在显示和执行**之前**，
      //   玩家看到的原话和他要说的那一队一致；b 层的 cmdNorm 里同一套还会再走一遍（幂等）。
      text = said;
      UI.voiceSaid(text);            // 129：手机上右栏是隐藏的，识别到的原文只能走语音窗
      UI.echo(`🎤 ${text}`);
      CMD.submit(text, { source: 'voice' });   // 与手动输入同一入口，但来源带下去：134 起主将队不听语音
    });
    // 134：边说边显示。这一路**只给界面看**，不进命令层——半句话拿去下令等于替玩家改口。
    VOICE.onPartial(({ text, session, resultIndex }) => {
      if (session != null && resultIndex != null) {
        if (delivered.has(String(session) + '/' + resultIndex)) return;
        trace('partial', { session, resultIndex, isFinal: false });
      }
      if (INTRO && INTRO.isOpen()) { INTRO.hearing(text); return; }
      if (trialResult(session, resultIndex) || beforeBattle()) return;
      UI.voiceHearing(text);
    });
    VOICE.onStatus(({ state, detail, session, resultIndex }) => {
      if (state === 'recording') {
        previewRecording = previewPress || beforeBattle();
        if (previewRecording && session != null && resultIndex != null) {
          previews.add(session + '/' + resultIndex);
          if (previews.size > 128) previews.delete(previews.values().next().value);
        }
      }
      // 162 V1：录音窗口就在这里划分——麦克风开（listening/recording）到识别返回（transcribing）。
      //   它和播报窗口的重叠毫秒是这单唯一的判据，所以起止必须记在状态变化上，不能靠猜。
      const open = state === 'listening' || state === 'recording';
      if (open && !micOpenAt) {
        micOpenAt = nowT();
        let ms = null; try { ms = VOICE.micSettings ? VOICE.micSettings() : null; } catch (_) { }
        trace('mic', { phase: 'open', state, mic: ms });
      } else if (!open && micOpenAt) {
        micSpans.push([micOpenAt, nowT()]);
        micOpenAt = 0;
        trace('mic', { phase: 'close', state });
      } else {
        trace('status', { state, detail: detail || null });
      }
      UI.setVoiceState(state, detail);
      if (INTRO && INTRO.isOpen()) INTRO.status(state, detail);
    });
    VOICE.onProgress(p => {
      // 130：开屏开着的时候进度只写开屏那一行。页头那条提示条在手机上会压在地图上方，
      //   两处同时跳数字既吵又容易看成两个不同的下载。
      if (INTRO && INTRO.isOpen()) { INTRO.download(p); return; }
      UI.setVoiceProgress(p);
    });

    const btn = document.getElementById('voiceBtn');
    if (!btn || !btn.addEventListener) return null;

    // 按住说话。注意首次按下要先申请麦克风权限，start() 可能比"松开"慢；
    // 若不等它就去置 hold，会出现"已经松手却还在录"——所以用 pressed 记录按键真实状态，
    // start() 回来后再检查一次：手已经松了就提示重按，不偷偷录下去。
    // （pressed / starting / pressGen 的声明在 onText 之前——那里要看手还在不在按。）
    const press = async ev => {
      if (ev && ev.preventDefault) ev.preventDefault();
      pressed = true;
      pressGen++;
      // 162 V1：press 这一条最有价值的是 speaking 一栏——按下那一刻副将还在念，
      //   说明 setMic(true) 的 abort 是**唯一**挡在麦前面的一道，AEC 关掉就等于没挡。
      trace('press', { gen: pressGen, speaking: speakingNow(), micOn: micOnPublic(), status: VOICE.status() });
      // PTT 与语音播报互斥（ADJUTANT.md §7，硬约束不是优化）：
      //   不掐断的话，麦克风会把副将自己的话录进去，识别成一条新命令，再念再录 → 死循环。
      //   掐断的内容由语音层记进 cut 日志并转屏（半句话不许只活在扬声器里）。
      // 164：setMic(true) 只在"此前没按着"时调 abort；重复按下时 micOn 已经是 true，
      //   录音期间 say() 攒下的队列（QUEUE_CAP=3）不会清，250ms 尾巴一过就念出来。
      //   所以 press 自己无条件 abort('ptt') 一次——没有当前句时它是幂等的。
      try {
        if (SPEECH && SPEECH.abort) {
          const queued = SPEECH.queue ? SPEECH.queue().length : -1;
          SPEECH.abort('ptt');
          trace('flush', { reason: 'ptt', queued });
        }
      } catch (_) { }
      try { if (SPEECH) SPEECH.setMic(true); } catch (_) { }
      if (starting) return;
      const preview = beforeBattle();
      if (!preview && previewRecording && VOICE.status() === 'recording') {
        // 拖尾期再按会续录同一句。不能把试麦和第一令拼在一起。
        UI.voiceNote('试麦正在收尾，请稍后重新按住说话。');
        return;
      }
      starting = true;
      try {
        // 手机：cancel() 不保证立刻停。先等系统 TTS 真安静，再开麦克风；
        //   等待上限 600ms，超时也放行（否则一次卡住就把 PTT 永久锁死）。
        const waited = await waitTtsQuiet();
        if (waited >= 1) trace('tts', { phase: 'confirm', waitedMs: waited });
        if (VOICE.status() !== 'listening') {
          const ok = await VOICE.start();
          // 130：按下去没反应是这一轮被投诉的第一条。start() 失败时这里是**静默 return**，
          //   只有 setVoiceState 改了右下角按钮的颜色——手机上那个按钮还被开屏盖着，
          //   等于什么都没发生。所以每一处早退都要回一句人话。
          if (!ok) {
            const why = VOICE.lastError && VOICE.lastError();
            trace('start-fail', { why: (why && why.message) || null, status: VOICE.status() });
            if (INTRO && INTRO.isOpen()) INTRO.note(why && why.message ? why.message : '麦克风没打开（上一句还在识别，或权限被拒），再试一次。');
            return;
          }
        }
        if (!pressed) {
          trace('press-late', { note: '麦克风就绪时手已松开' });
          UI.setVoiceState(VOICE.status(), { hint: '麦克风刚就绪，再按住说一次' });
          if (INTRO && INTRO.isOpen()) INTRO.note('麦克风已经打开了（第一次要等权限弹框）。再按住 🎤 说一次。');
          return;
        }
        previewPress = preview || beforeBattle();
        VOICE.hold(true);
      } finally { starting = false; }
    };
    const release = () => {
      pressed = false;
      const gen = pressGen;
      // 102：**无条件松手**。以前判 `VOICE.isRecording()`，而它在首个音频块到达前是 false
      //   （4096 样本 ≈ 256ms 一块）——任何短于 256ms 的点按都会把 held=true 留在语音层，
      //   随后一直录到 15 秒上限，松手以后说的话照样被当成军令执行（审查实测）。
      //   hold(false) 在没在收的时候只是把 held 放掉，不会误发识别。
      VOICE.hold(false);
      trace('release', { gen, speaking: speakingNow(), micOn: micOnNow() });
      // 释放麦克风要等**识别返回**之后（见 onText），不是松手就解——上传那 1 秒里
      //   副将若开口，声音仍在录音尾巴里。这里只挂一个兜底：识别始终没回来也得解开，
      //   否则这一局副将永远哑掉。
      // 162 V1：兜底要认"这是哪一趟"。松手后 3 秒内又按下去，这一趟已经作废——
      //   不判 gen 的话，它会在新一轮录音中途把播报放出来，正好撞进开着的麦。
      setTimeout(() => {
        if (pressed || gen !== pressGen) return;
        resumeSpeech();                       // 同样过 isMicOn()：静默尾巴里又按下就不放音
      }, 3000);
    };

    // 123：手机端右下那个话筒接到**同一个** press/release。
    //   不能各录各的：麦克风权限、PTT 与副将播报互斥、"权限回来时手已松"的兜底、
    //   松手 3 秒放开麦克风，全在这两个函数里，抄一份出去就是两套行为。
    //   装配层负责把这一对露出去，mobile.js 只管把手指映射成 press/release。

    // 开麦时模型提示收起、按钮会移动。捕获这根手指，直到真的松开。
    let activePointer = null, captured = false;
    const endPointer = ev => {
      if (activePointer === null || (ev && ev.pointerId != null && ev.pointerId !== activePointer)) return;
      const id = activePointer;
      activePointer = null;
      if (captured) { try { btn.releasePointerCapture(id); } catch (_) {} }
      captured = false;
      if (pressed) release();
    };
    btn.addEventListener('pointerdown', ev => {
      if (activePointer !== null || ev.isPrimary === false || ev.button > 0) return;
      activePointer = ev.pointerId == null ? -1 : ev.pointerId;
      try { btn.setPointerCapture(activePointer); captured = true; } catch (_) { captured = false; }
      press(ev);
    });
    btn.addEventListener('pointerup', endPointer);
    btn.addEventListener('pointerleave', ev => { if (!captured) endPointer(ev); });
    btn.addEventListener('pointercancel', endPointer);
    btn.addEventListener('lostpointercapture', endPointer);
    // 键盘/读屏可达：空格按下即开始、松开即结束
    btn.addEventListener('keydown', ev => { if (!ev.repeat && (ev.key === ' ' || ev.key === 'Enter')) press(ev); });
    btn.addEventListener('keyup', ev => { if (ev.key === ' ' || ev.key === 'Enter') release(); });

    // 120b：**Ctrl 键也是按住说话**（开屏上就是这么教玩家的，所以必须真的能按）。
    //   三个坑：
    //     ① 长按会连发 keydown（e.repeat），不挡就会反复 press；
    //     ② 在输入框里按 Ctrl 是复制粘贴，不算说话——判 activeElement，不跟命令框抢；
    //     ③ 按住 Ctrl 又按了别的键＝组合键（Ctrl+C / Ctrl+A），这次当没说，立刻收手，
    //        免得把一段静音当军令送出去。
    const typingInField = () => {
      const t = document.activeElement;
      return !!(t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ''));
    };
    let ctrlHeld = false;
    document.addEventListener('keydown', ev => {
      if (ev.key !== 'Control') {
        if (ctrlHeld) { ctrlHeld = false; release(); }    // ③ 有别的键按下，这次不算
        return;
      }
      if (ev.repeat || typingInField()) return;
      if (ctrlHeld) return;
      ctrlHeld = true;
      press(ev);
    });
    document.addEventListener('keyup', ev => {
      if (ev.key !== 'Control' || !ctrlHeld) return;
      ctrlHeld = false;
      release();
    });
    // 切走窗口时手还按着 Ctrl 的话，keyup 收不到，会一直录到 15 秒上限
    window.addEventListener('blur', () => {
      ctrlHeld = false;
      endPointer(null);
      if (pressed) release();
    });

    // 120b：启动时不再探本机 HTTP 服务。页内引擎优先，探 127.0.0.1 在线上必然失败，
    //   只会把 🎤 说成"服务未连接：另开终端跑 python voice_backend.py"——对访客是纯误导。
    //   现在只报正常状态；引擎到底能不能用，等第一次按下去（或预热）时自己说话。
    UI.setVoiceState(VOICE.status(), { hint: '按住 Ctrl 或按住 🎤 说话，松开即下令（识别在页面内跑，不联网）' });

    // 141：把热词灌给识别层。三部分拼成一段：**这张图的地名**（桥、营是本局才有的）、
    //   **本局部队名**（玩家可以在起名屏改，所以改名之后要重取一次）、
    //   b 层那份命令域词表（`UNDERSTAND.ASR_HOTWORDS`，跟纠错表放在一起，只有一份）。
    //   必须赶在引擎建之前：热词只在建识别器时读一次（见 voice.js setHotwords 的注释）。
    //   失败不影响语音，只是没热词——所以整段包在 try 里。
    let refreshHotwords = null;
    try {
      const collect = () => {
        const words = [];
        const add = w => {
          const s = String(w || '').trim();
          // 1 个字不收：单字热词会把正常话拉歪（"桥""走"这种）；超 6 字也不收，模型本来就能连读
          if (s.length >= 2 && s.length <= 6 && words.indexOf(s) < 0) words.push(s);
        };
        try { (SIM.LANDMARKS || []).forEach(l => add(l.name)); } catch (_) { }
        try { SIM.units.forEach(u => add(u.name)); } catch (_) { }
        try { if (typeof UNDERSTAND !== 'undefined' && UNDERSTAND) (UNDERSTAND.ASR_HOTWORDS || []).forEach(add); } catch (_) { }
        // 「枪兵队」拆成「枪 兵 队」：模型是按字建词表的（tokens.txt 一行一个字）
        return words.map(w => w.split('').join(' ')).join('\n');
      };
      VOICE.setHotwords(collect());
      // 160 V1：起名屏在 boot 之后确认改名，那一刻要重取部队名。
      //   **引擎已建时 setHotwords 返回 false**（wasm 单例换不了识别器，重建已证会卡死，见
      //   voice.js 的注释与 .workbuddy/_probe160_v1_rebuild.js）。以前这个返回值被丢掉，
      //   玩家改完名以为新名字进了词表，其实没有——现在说一句。
      //   措辞只讲能核实的事：词表不更新（真），改名对下令立即生效（b 层实体表当场换了名字，
      //   旧名留在 aliases 里）。不说"下次开局生效"——当前引擎根本不读热词，那是假承诺。
      refreshHotwords = () => {
        const ok = VOICE.setHotwords(collect());
        if (!ok) {
          const state = VOICE.hotwordState ? VOICE.hotwordState() : {};
          const msg = state.phase === 'ready'
            ? '语音词表无法在本局更新，改名后仍可用文字下令。'
            : state.phase === 'failed'
              ? '语音模型加载失败，可继续使用文字下令。'
              : '语音模型正在准备，词表更新待确认。';
          try { UI.echo(msg); } catch (_) { }
          try { UI.voiceNote(msg); } catch (_) { }
        }
        return ok;
      };
    } catch (_) { }

    return { press, release, refreshHotwords };
  }

  globalThis.VOICEWIRE = { attach };
})();
