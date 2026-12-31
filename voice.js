// voice.js — a 层：语音输入
//
// 职责边界（硬约束，改这个文件时不许破坏）：
//   本层只做一件事：麦克风录音 → 送本地识别服务 → 产出一段**原始文本**。
//   不引用 sim / understand / intent / enemy_commander 的任何东西，不认识部队、地标、命令动作；
//   产出的文本通过 onText 回调交给外部接线（main.js 里接 CMD.submit，与手动打字同一个入口）。
//   识别错了（同音字）也不许在本层纠正——那是 b 层的活（understand.js 的 CORRECTIONS）。
//
// 与后端的关系只有一条 HTTP 契约（见 voice_backend.py）：
//   POST {endpoint}/asr   body=WAV 16bit 单声道 → {text, audio_ms, ms}
//   换识别引擎只换后端，本文件不用改。
//
// 录音方式：getUserMedia + AudioContext + ScriptProcessorNode。
//   ScriptProcessorNode 已被标为废弃，但 AudioWorklet 需要额外一个模块文件与
//   addModule 异步加载，对这个 demo 是纯增复杂度；浏览器支持面已足够，先用它。
(() => {
  'use strict';

  const DEFAULTS = {
    endpoint: 'http://127.0.0.1:8415',   // 回退：本机识别服务（只有开发者本机有）
    preferLocal: true,        // 2026-12-02：优先页面内 wasm 识别，谁打开都能用
    localEngine: 'asr/asr-engine.js',
    mode: 'ptt',            // 'ptt' 按住说话（默认，最稳）| 'auto' 持续听、静音自动断句
    targetRate: 16000,      // 上行采样率；后端会重采样，所以拿不到 16k 也不影响
    bufferSize: 4096,
    rmsThreshold: 0.012,    // 能量阈值：低于它算静音
    silenceMs: 650,         // auto 模式：说完后静音多久算一句结束
    minSpeechMs: 280,       // 少于此长度当误触，不送识别
    maxUtteranceMs: 15000,  // 单句上限，防止一直说导致缓冲区无限增长
    trimMarginMs: 120,      // 前后各留一点余量，避免切掉字头字尾
    trim: true,             // 150：可关。默认只裁**首部**静音（见 trim() 注释）
    // 146：「北营」只认成「北」的真凶在这条。按住说话是**松手当场收尾**，
    //   而麦克风→ScriptProcessor 管线里还压着最后一块（4096 样本 ≈ 85ms @48k，
    //   手机再加上设备输入延迟，合计 100~200ms）。这段是真字的尾音，不是静音。
    //   184 条语料实测：从字尾往里裁 40ms 末字命中 89.7%→78.3%，80ms→64.7%，120ms→42.4%。
    //   所以松手后要再收一段，把管线排空；收的是真音频，补静音完全救不回来（补 700ms 净值 0）。
    // 147/150：固定 260ms 与「按块数判排空」都不够——
    //   · 真机 AudioContext 采集压 2~3 个缓冲（85ms 一块 → 170~256ms），260 只能再收 3 块，卡在边界；
    //   · 块大小由设备决定（4096@48k ≈ 85ms，1024@48k 只有 21ms），按「3 块」判排空在块小的设备上
    //     等于只等 64ms，比 146 还早——这就是「改了还是没提升」的另一半原因。
    //   所以判据一律用**毫秒**，与块大小无关。
    releaseTailMs: 600,      // 松手后最短再收这么久（低于此不判静音，防误切）
                             //   151 从 400 提到 600：手机若不照办 16k（上下文跑 48k，帧长 85ms），
                             //   400ms 只够 4~5 帧，扛不住 200~400ms 的设备输入延迟。
    releaseQuietMs: 450,     // 连续累计安静这么久，才认为管线已经排空（≈ 在途音频 + 句尾静音）
    // 151：**帧长随设备变，拖尾下限必须跟着放大。** 页面用 `new AudioContext({sampleRate:16000})`，
    //   浏览器照办时 ScriptProcessor(4096) 一块就是 4096/16000 = **256ms**，不是探针里假定的 85ms。
    //   块越大，管线里压着的在途音频越多：256ms 一块时 2~3 块在途 = 512~768ms，
    //   而 400ms 的固定下限在真实帧长下等于「只等一块半」——末字尾音还在路上就收尾了。
    //   前几轮全部用 85ms 的假帧验证，所以这个洞一直没露出来。
    releaseTailBuffers: 4,   // 松手后至少再收这么多块（与 releaseTailMs 取大）
    releaseQuietBuffers: 2,  // 至少连续这么多块安静（与 releaseQuietMs 取大）
    // 判「安静」的阈值要比录制阈值低得多：末字（河/营/桥/着）的收尾音能量常落在 0.004~0.012，
    //   再叠上手机的环境底噪，用 0.010 判仍会把**真有声音的尾音**当静音。
    releaseQuietRms: 0.004,
    releaseHardMs: 1800,     // 松手后硬上限：一直有噪声也不能无限收
    // 151：流式解码是同步的。手机上它一旦比实时慢，就会占住主线程，
    //   ScriptProcessor 的回调迟到甚至丢帧——丢的往往就是句尾。超过这个比例就停掉流式，
    //   改成录完再整段解（慢一点，但音频是全的）。
    liveDecodeBudget: 0.7,   // 单帧解码耗时 > 帧长 × 0.7 就放弃流式
                             //   （桌面 48k 上下文实测单帧最大 48ms / 帧长 85ms = 0.56，
                             //     0.4 会让桌面也白白丢掉流式显示；手机慢 2 倍以上才会真触发）
    // 151：流式收尾后再用**同一段原始音频**整段解一遍（本地引擎，不裁尾）。
    //   只在「流式结果是整段结果的严格前缀」时采用整段结果——那正是末字被吞的形状；
    //   两者只是同音错字不同时保持流式结果。代价是多一次整段解码（桌面 ~200ms）。
    verifyTail: true,
    // 151：真机取证。打开后保留最后一句的原始音频（api.debugAudio()），其余时候不留，省内存。
    debug: false,
    // 151：麦克风约束做成可配。默认三个都开（降噪/自动增益对弱尾音有好处也有坏处——
    //   降噪可能把末字的弱尾音当噪声切掉）。真机取证时可以关掉对比，见 voice_wire.js 的 ?voicemic=raw。
    micConstraints: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    requestTimeoutMs: 20000,
    // 热词（141）：由接线层（main.js）从地图与部队名拼好后 setHotwords 灌进来。
    //   **本层不认识内容**——它就是一段「每行一条、字之间空格」的文本，引擎照用。
    hotwords: '',
    hotwordsScore: 3.0,     // 实测甜点：同批 92 条语音，1.5→CER 8.7 / 3.0→8.0 / 6.0→9.8（过热会反噬）
  };

  // ── WAV 编码：Float32[-1,1] → 16bit PCM 单声道 ──────────────────────────
  function encodeWav(samples, rate) {
    const n = samples.length;
    const buf = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buf);
    const str = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE');
    str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
    v.setUint16(22, 1, true); v.setUint32(24, rate, true);
    v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    str(36, 'data'); v.setUint32(40, n * 2, true);
    let off = 44;
    for (let i = 0; i < n; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      v.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      off += 2;
    }
    return buf;
  }

  function createVoiceLayer(env, options) {
    const opt = Object.assign({}, DEFAULTS, options || {});
    const listeners = { text: [], status: [], progress: [], partial: [] };
    let state = 'idle';       // idle|unsupported|arming|listening|recording|transcribing|error
    let lastError = null;
    let lastText = null;

    let ctx = null, node = null, source = null, micStream = null;
    let chunks = [], collecting = false, speechMs = 0, quietMs = 0, held = false, rate = opt.targetRate;
    // 102：识别代次。每开一次麦克风 +1；识别回来时若代次变了，说明这一句早被后面一次覆盖，
    //   结果直接丢掉——晚到的旧结果以前会盖掉玩家刚下的新命令（"枪兵队"晚到，把"全军停止"顶掉）。
    let gen = 0;
    // 本地流式、整句和 HTTP 共用录音编号。结果跨 await 后仍对应原录音。
    let resultIndex = 0;
    // 134：流式识别（边说边显示）。live 只在引擎**已就绪**时开——首次使用那 94MB 还在下，
    //   这时没有流式可用，照老路整段识别；模型就绪之后每条新麦克风都会开流。
    let live = null, liveGen = -1, liveEmitAt = 0, liveLast = '';
    // 开流是异步的（引擎要 ensureLocal→openStream）。按下麦克风到流建好之间那 1~2 帧
    //   （85~170ms）正好是句子的**第一个字**——这里先攒着，流建好立刻补喂，
    //   否则每句话都会丢掉开头半拍（"全军"被听成"军"）。
    let pendingFrames = null;
    // 146：松手拖尾的定时器（硬上限）；147/150：拖尾期间按「累计安静毫秒」判断管线是否排空
    let releaseTimer = null, releasing = false, releaseElapsedMs = 0, quietMsInRelease = 0, speechAtRelease = -1;

    // 151：每句一份统计，真机取证与探针都读它。开销是几个数字，不影响录音。
    //   为什么要有：前几轮「实测通过」全是在假帧环境里量的，真机一出问题就无从查起——
    //   有了它，真机上能直接回答「帧多长、收尾收了几块、走了哪条路、两条路各认出什么」。
    const nowMs = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
    let dbg = null, lastDbg = null, lastRaw = null;
    const newDbg = (why) => ({
      why, rate, frames: 0, frameLens: [], frameMsMax: 0, t0: nowMs(),
      tRelease: 0, releaseFrames: 0, tailFrames: 0, tailMs: 0, quietAtRelease: 0,
      reason: '', rawMs: 0, path: '', textStream: null, textWhole: null, textFinal: '',
      tFinalize: 0, streamed: false, verifyTail: !!opt.verifyTail,
    });

    const emit = (kind, payload) => {
      for (const fn of listeners[kind].slice()) {
        try { fn(payload); } catch (e) { /* 订阅方报错不影响录音 */ }
      }
    };
    function setState(s, detail) {
      state = s;
      const event = { state: s, detail: detail || null };
      if (s === 'recording') { event.session = gen; event.resultIndex = resultIndex; }
      emit('status', event);
    }

    // 录音期间每帧回调里的样本；ptt 模式只受"按住"控制，auto 模式靠能量断句
    function onSamples(f32) {
      const frameMs = (f32.length / rate) * 1000;

      if (opt.mode === 'ptt') {
        if (!held && !releasing) { collecting = false; return; }
        if (!collecting) {
          chunks = []; collecting = true; resultIndex++; speechMs = 0; setState('recording');
          dbg = newDbg('ptt'); dbg.rate = rate; dbg.streamed = !!live;
        }
        if (dbg) {
          dbg.frames++;
          dbg.ms = (dbg.ms || 0) + frameMs;
          if (dbg.frameLens.length < 400) dbg.frameLens.push(f32.length);
          dbg.frameMsMax = Math.max(dbg.frameMsMax, frameMs);
        }
        chunks.push(f32.slice());
        speechMs += frameMs;
        feedLive(f32);
        // 147/150：松手后不是"再收固定时长"，而是收到管线排空为止——
        //   采完到回调的延迟在真机上是 2~3 个缓冲（170~256ms），固定窗口要么不够、要么白等。
        //   收到的帧变安静，说明在途的尾音已经到齐、且句尾本来就是静音，这时才收尾。
        //   **两个判据都按毫秒**：块大小随设备变（4096@48k≈85ms / 1024@48k≈21ms），
        //   按块数算在小块设备上会只等 64ms，比不拖尾还糟。
        if (releasing) {
          let sum = 0;
          for (let i = 0; i < f32.length; i++) sum += f32[i] * f32[i];
          const rms = Math.sqrt(sum / Math.max(1, f32.length));
          // 阈值用 releaseQuietRms（远低于录制阈值）：末字的弱尾音不能算静音，否则字被切
          if (rms < opt.releaseQuietRms) quietMsInRelease += frameMs; else quietMsInRelease = 0;
          releaseElapsedMs += frameMs;                 // 用帧时长累计，不依赖墙钟（测试可精确断言）
          // 151：两个下限都按**真实帧长**放大（块数 × 帧长），与 releaseTailMs/QuietMs 取大。
          const minTail = Math.max(opt.releaseTailMs, (opt.releaseTailBuffers || 0) * frameMs);
          const minQuiet = Math.max(opt.releaseQuietMs, (opt.releaseQuietBuffers || 0) * frameMs);
          if (dbg) { dbg.tailFrames++; dbg.tailMs += frameMs; dbg.quietAtRelease = quietMsInRelease; }
          if ((releaseElapsedMs >= minTail && quietMsInRelease >= minQuiet)
            || releaseElapsedMs >= opt.releaseHardMs) {
            if (dbg) dbg.reason = releaseElapsedMs >= opt.releaseHardMs ? 'hard' : 'quiet';
            finalize();
          }
          return;
        }
        if (speechMs >= opt.maxUtteranceMs) finalize();
        return;
      }

      // auto 模式：能量判定
      let sum = 0;
      for (let i = 0; i < f32.length; i++) sum += f32[i] * f32[i];
      const rms = Math.sqrt(sum / Math.max(1, f32.length));

      if (rms >= opt.rmsThreshold) {
        if (!collecting) { chunks = []; collecting = true; resultIndex++; speechMs = 0; quietMs = 0; setState('recording'); }
        speechMs += frameMs; quietMs = 0;
        chunks.push(f32.slice());
        feedLive(f32);
      } else if (collecting) {
        quietMs += frameMs;
        chunks.push(f32.slice());          // 静音也留着，容易切到字尾
        feedLive(f32);
        if (quietMs >= opt.silenceMs && speechMs >= opt.minSpeechMs) finalize();
        else if (speechMs + quietMs >= opt.maxUtteranceMs) finalize();
      }
    }

    // 134：把这一帧喂给流式识别器，并按 ~150ms 节流把"已经认出来的字"播出去。
    //   节流不是为了省 CPU（实测 32 倍速），是为了别让界面每 85ms 重排一次文字。
    function feedLive(f32) {
      if (!live || liveGen !== gen) {
        if (pendingFrames) pendingFrames.push(f32.slice());
        return;
      }
      let txt = '';
      const tFeed = nowMs();
      try { txt = live.feed(f32, rate); } catch (_) { live = null; return; }
      // 151：流式解码是**同步**的，会占住主线程。手机上它和游戏渲染抢主线程，
      //   ScriptProcessor 的回调就可能迟到甚至丢帧——所以把耗时记下来，真机上一眼能看出是不是它。
      const cost = nowMs() - tFeed;
      if (dbg) {
        dbg.decodeMs = (dbg.decodeMs || 0) + cost;
        dbg.decodeMaxMs = Math.max(dbg.decodeMaxMs || 0, cost);
        dbg.decodeCalls = (dbg.decodeCalls || 0) + 1;
      }
      // 超预算就停流式：再解下去是在跟麦克风抢主线程，丢帧的代价是整句尾音。
      //   停掉之后 finalize 拿不到流式文本，自然走整段解码——慢一点，但音频是全的。
      const frameMs = (f32.length / rate) * 1000;
      if (opt.liveDecodeBudget > 0 && cost > frameMs * opt.liveDecodeBudget) {
        if (dbg) dbg.liveBail = { costMs: Math.round(cost), frameMs: Math.round(frameMs) };
        try { live.close(); } catch (_) { }
        live = null; liveLast = ''; liveEmitAt = 0; pendingFrames = null;
        return;
      }
      const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      if (txt && txt !== liveLast && now - liveEmitAt >= 150) {
        liveLast = txt;
        liveEmitAt = now;
        emit('partial', { text: txt, session: gen, resultIndex, isFinal: false });
      }
    }

    // 按能量裁掉**首部**静音（留 trimMarginMs 余量），缩短上行体积，也少让模型偷懒。
    //
    // 150：**尾部一律不裁。** 这一条是「最后一个字被吞」的最终真凶，别再改回来：
    //   完整音频（184 条里 32 条实测）识别器本身不吞末字——末字 84.4%，缺的 2 条是同音
    //   错字（桥→瞧、敌营→底颖），不是丢字。但同一段音频经过这里按能量裁尾后，
    //   8 条对照末字只剩 **37.5%**，关掉尾部裁剪回到 **87.5%**。
    //   原因：末字的收尾音能量会衰减到 thr（rmsThreshold×0.8 ≈ 0.0096）以下，
    //   这段**有声的弱尾音**被当成静音从后往前按 20ms 退格剪掉，留下的 120ms 余量补的是静音、
    //   补不回被剪的字音（145 试过补 400~1500ms，净值 0）。
    //   146/147 两轮「松手后多收一段」收进来的拖尾，也是在这里被剪回去的——所以那两轮没效果。
    //   尾部残留的静音对识别没有影响（同一条音频补 0/300/600ms 静音，五条腿结果完全一致），
    //   代价只是多几百毫秒上行；本地 wasm 不联网，这点体积可以忽略。
    function trim(samples) {
      const win = Math.max(64, Math.floor(rate * 0.02));
      const thr = opt.rmsThreshold * 0.8;
      const loud = i => {
        let s = 0;
        for (let k = i; k < Math.min(i + win, samples.length); k++) s += samples[k] * samples[k];
        return Math.sqrt(s / Math.max(1, Math.min(win, samples.length - i)));
      };
      let a = 0;
      while (a + win < samples.length && loud(a) < thr) a += win;
      if (a <= 0) return samples;                    // 一开头就有声（或整段都安静）：不动
      const margin = Math.floor(rate * opt.trimMarginMs / 1000);
      return samples.slice(Math.max(0, a - margin));  // 只从前面切，尾部原样保留
    }

    function concat(list) {
      let n = 0;
      for (const c of list) n += c.length;
      const out = new Float32Array(n);
      let off = 0;
      for (const c of list) { out.set(c, off); off += c.length; }
      return out;
    }

    // 151：整段解一遍——只用页面内引擎、不走 HTTP、不裁尾。给「流式收尾丢末字」当对照与补救。
    async function wholeText(samples) {
      try {
        const local = await ensureLocal();
        if (!local || typeof local.transcribe !== 'function') return '';
        const r = await local.transcribe(samples, rate);
        return String((r && r.text) || '').trim();
      } catch (_) { return ''; }
    }

    async function finalize() {
      if (!collecting) return;
      const myGen = gen, turn = resultIndex; // 151：下面多了两次 await，必须锁住代次
      collecting = false;
      releasing = false;
      quietMsInRelease = 0;
      if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = null; }
      held = false;
      const voicedMs = (speechAtRelease >= 0 ? speechAtRelease : speechMs);   // 误触判据只算松手前的话
      speechAtRelease = -1;
      const raw = concat(chunks);
      chunks = [];
      const durationMs = (raw.length / rate) * 1000;
      const d = dbg; dbg = null;
      if (d) { d.tFinalize = nowMs(); d.rawMs = Math.round(durationMs); }
      if (opt.debug) lastRaw = raw;
      // 流式这一趟的最终全文：录的时候已经在解了，这里只是收尾。
      //   拿得到就用它；拿不到才回退整段——两条路都能到终点。
      const liveText = closeLive();
      if (d) { d.textStream = liveText || ''; d.path = liveText ? 'stream' : 'whole'; }
      if (voicedMs < opt.minSpeechMs) {            // 误触，不打扰（拖尾收进来的静音不算）
        if (d) lastDbg = d;
        setState(opt.mode === 'ptt' ? 'listening' : 'listening');
        return;
      }
      if (liveText) {
        let text = liveText;
        let meta = { ms: 0, audio_ms: Math.round(durationMs), streamed: true };
        // 151：流式收尾**可能丢末字**（真实帧长 256ms 时拖尾不够、端点 reset、掉帧）。
        //   同一段原始音频整段再解一遍：只有当流式结果是整段结果的**严格前缀**时才换用整段结果——
        //   那是「末字被吞」的形状；两边只是同音错字不同则保持流式结果，不去动已验证过的行为。
        if (opt.verifyTail) {
          const whole = await wholeText(raw);
          if (d) d.textWhole = whole || '';
          if (whole && whole.length > text.length && whole.indexOf(text) === 0) {
            text = whole;
            meta = { ms: 0, audio_ms: Math.round(durationMs), streamed: true, tailFixed: true };
            if (d) d.path = 'stream+whole';
          }
        }
        if (d) { d.textFinal = text; lastDbg = d; }
        deliver(text, meta, myGen, turn);
        return;
      }
      if (d) lastDbg = d;
      await transcribe(opt.trim ? trim(raw) : raw, turn);
    }

    function closeLive() {
      if (!live) return '';
      const l = live;
      live = null; liveLast = ''; liveEmitAt = 0;
      try { return String(l.close() || '').trim(); } catch (_) { return ''; }
    }

    // 开一路流式识别。只在引擎已就绪时开：首次那 94MB 还在下载，这时凭空等它等于把麦克风卡住。
    async function openLive() {
      if (live || !localEngine || typeof localEngine.openStream !== 'function') return;
      const myGen = gen;
      try {
        const s = await localEngine.openStream();
        if (myGen !== gen) { try { s.close(); } catch (_) { } return; }   // 等模型这一会儿已经换代了
        live = s; liveGen = myGen; liveLast = ''; liveEmitAt = 0;
        // 补喂"等流"这段时间的帧：第一帧就带字头，别让每句话都少半拍
        const pend = pendingFrames || [];
        pendingFrames = null;
        for (const f of pend) feedLive(f);
      } catch (_) { live = null; pendingFrames = null; }
    }

    // 页面内识别引擎（asr/asr-engine.js）只在第一次说话时才下载，约 94MB（wasm 11.7 + 模型 81.9）。
    // 拿不到就返回 null，退回本机 HTTP 服务——两条路都不通才是真的没语音。
    let localEngine = null, localInit = null, warming = null, progressHooked = false;
    let enginePhase = 'uninitialized', pendingWords = false, builtWords = null;

    // 下载进度只从引擎转出来一次：这里是 a 层，不认识界面，谁订阅谁自己画。
    //   没有这一路，玩家看到的只有"识别中"三个字，94MB 的等待会被当成卡死。
    function hookProgress(eng) {
      if (progressHooked || !eng || typeof eng.onProgress !== 'function') return;
      progressHooked = true;
      eng.onProgress(p => emit('progress', p));
    }

    function ensureLocal() {
      if (!opt.preferLocal) return Promise.resolve(null);
      if (localEngine) return Promise.resolve(localEngine);
      // 自动预热、按住说话和整段转写共用同一次注入。加载中不等于缺文件。
      if (localInit) return localInit;
      if (!env.document || typeof env.document.createElement !== 'function') return Promise.resolve(null);
      localInit = new Promise((resolve) => {
        // 141：自己建实例，而不是用 asr-engine.js 末尾那个 ASR_LOCAL 单例——
        //   那个实例的热词是空的，而热词只在**建识别器的时候**读一次，事后再给就等于没有。
        //   首次点麦克风（或开屏预热）时才走到这里，那时热词已经由 setHotwords 灌好了。
        const build = () => {
          const api = globalThis.createLocalAsr;
          builtWords = opt.hotwords;
          localEngine = (typeof api === 'function')
            ? api({ hotwords: opt.hotwords, hotwordsScore: opt.hotwordsScore })
            : (globalThis.ASR_LOCAL || null);
          hookProgress(localEngine);
          resolve(localEngine);
        };
        if (globalThis.ASR_LOCAL) return build();
        const s = env.document.createElement('script');
        s.src = opt.localEngine === DEFAULTS.localEngine && globalThis.BUILD
          ? opt.localEngine + '?v=' + encodeURIComponent(globalThis.BUILD) : opt.localEngine;
        s.async = true;
        s.onload = () => { try { build(); } catch (_) { resolve(null); } };
        s.onerror = () => resolve(null);     // 缺文件不重复注入，按既有路径降级
        env.document.head.appendChild(s);
      }).catch(() => null);
      return localInit;
    }

    function deliver(text, meta, myGen, turn) {
      if (myGen !== gen) return;           // 过期结果：这一趟的麦克风已经被新的一趟接替
      lastText = text;
      setState('listening', meta);
      const event = { session: myGen, resultIndex: turn, isFinal: true };
      if (text) emit('text', { ...event, text, raw: text, ms: meta.ms, audioMs: meta.audio_ms });
      else emit('text', { ...event, text: '', empty: true });   // 空识别也通知，便于界面提示"没听清"
    }

    async function transcribe(samples, turn) {
      const myGen = gen;                 // 102：这一句属于第几代麦克风
      setState('transcribing');

      const local = await ensureLocal();
      if (myGen !== gen) return;   // 等脚本时已关闭麦克风，不再发起旧一轮识别。
      if (local) {
        try {
          if (!local.isReady()) setState('transcribing', { loading: true });   // 首次加载，界面要说明
          const r = await local.transcribe(samples, rate);
          deliver(r.text, { ms: r.ms, audio_ms: r.audioMs }, myGen, turn);
          return;
        } catch (e) {
          // 页面内引擎坏了（产物缺失、内存不足）：记一笔，继续走 HTTP，不把玩家卡死
          lastError = { message: '页面内识别不可用，改用本地服务：' + String(e && e.message || e) };
        }
      }

      if (myGen !== gen) return;
      const wav = encodeWav(samples, rate);
      const ctl = typeof env.AbortController === 'function' ? new env.AbortController() : null;
      const timer = ctl ? setTimeout(() => ctl.abort(), opt.requestTimeoutMs) : null;
      try {
        const res = await env.fetch(opt.endpoint.replace(/\/+$/, '') + '/asr', {
          method: 'POST',
          headers: { 'Content-Type': 'audio/wav' },
          body: wav,
          signal: ctl ? ctl.signal : undefined,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `识别服务返回 ${res.status}`);
        deliver(String(data.text || '').trim(), { ms: data.ms, audio_ms: data.audio_ms }, myGen, turn);
      } catch (e) {
        if (myGen !== gen) return;
        lastError = { message: e && e.name === 'AbortError' ? '识别超时' : String(e && e.message || e) };
        setState('error', lastError);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    // ── 对外 API ──────────────────────────────────────────────────────────
    const api = {
      configure(patch) { Object.assign(opt, patch || {}); return { ...opt }; },
      options() { return { ...opt }; },
      // 141：灌热词（一段「每行一条、字之间空格」的文本）。接线层在 boot 后立刻调。
      //   **只在引擎还没建的时候能生效**：wasm 的 Module 是全局单例，建过的识别器换不了
      //   context graph，重建实例会卡在 onRuntimeInitialized 不再触发（麦克风就死了）。
      //   正常路径都赶得上——引擎是玩家第一次按住麦克风（或开屏后的空闲预热）才建的。
      //
      // 160 V1：**引擎建好之后返回 false 只有这一个原因**（空串不再算失败）。
      //   以前空串和"引擎已建"都返回 false，调用方分不清是"没什么可灌"还是"灌不进去"，
      //   结果两种情况都不出声——改名后热词静默失效就是这么来的。
      //   B 方案（重建引擎）已证不可行：.workbuddy/_probe160_v1_rebuild.js 实测第二次注入
      //   胶水脚本报 `Identifier 'SherpaExcInfo' has already been declared`，load 15 秒不完成，
      //   progress 卡在 loading。所以只剩"让调用方知道"这一条路。
      setHotwords(text) {
        const t = String(text || '').trim();
        if (localEngine && typeof localEngine.isReady === 'function' && localEngine.isReady()) {
          pendingWords = t !== builtWords;
          return !pendingWords;
        }
        if (enginePhase === 'loading' && localEngine) {
          pendingWords = t !== builtWords;
          if (t) opt.hotwords = t;
          return !pendingWords;
        }
        if (t) opt.hotwords = t;
        pendingWords = false;
        return true;
      },
      hotwordState() {
        const ready = !!(localEngine && typeof localEngine.isReady === 'function' && localEngine.isReady());
        return { phase: ready ? 'ready' : enginePhase === 'ready' ? 'failed' : enginePhase, pending: pendingWords, recording: collecting };
      },
      isSupported() {
        return typeof env.getUserMedia === 'function' && typeof env.AudioContext === 'function';
      },
      status() { return state; },
      // 162 V1：麦克风**实际生效**的参数。constraints 是我们"要"的，getSettings 是浏览器"给"的，
      //   两者经常不一致——尤其 echoCancellation，手机端会悄悄按设备能力关掉。
      //   软件层的互斥全建立在"对方的声音已经被 AEC 压下去"这个前提上，前提不成立就要换办法
      //   （按下后固定丢弃前 N 毫秒）。所以真机取证必须能读到这个值，不能只报我们请求了什么。
      micSettings() {
        try {
          if (!micStream || typeof micStream.getAudioTracks !== 'function') return null;
          const t = micStream.getAudioTracks()[0];
          if (!t || typeof t.getSettings !== 'function') return null;
          const s = t.getSettings() || {};
          const tri = v => (typeof v === 'boolean' ? v : null);   // 设备没报就记 null，别当成 false
          return {
            live: t.readyState === 'live',
            label: t.label || '',
            sampleRate: s.sampleRate || 0,
            channelCount: s.channelCount || 0,
            echoCancellation: tri(s.echoCancellation),
            noiseSuppression: tri(s.noiseSuppression),
            autoGainControl: tri(s.autoGainControl),
            requested: Object.assign({}, opt.micConstraints),
          };
        } catch (_) { return null; }
      },
      lastError() { return lastError; },
      lastText() { return lastText; },
      isRecording() { return collecting; },
      // 151：真机取证。debug() 给最后一句的统计（帧长、收尾收了几块、走了哪条路、两条路各认出什么）；
      //   debugAudio() 只在 configure({debug:true}) 之后才给原始音频，用来在真机上把录音导出来复现。
      debug() { return lastDbg ? Object.assign({}, lastDbg, { frameLens: lastDbg.frameLens.slice(0, 80) }) : null; },
      // 正在录的这一句的实时统计（探针按「已收到多少毫秒」决定何时松手，模拟真人说完就放）。
      debugLive() { return dbg; },
      debugAudio() { return opt.debug ? lastRaw : null; },

      onText(fn) { listeners.text.push(fn); return () => { const i = listeners.text.indexOf(fn); if (i >= 0) listeners.text.splice(i, 1); }; },
      // 134：边录边认出来的字（还可能是错的，随手会改）。只给界面看，不进命令层——
      //   拿半句话去下令等于让玩家把"骑兵队撤"当成"骑兵队撤退"。
      onPartial(fn) { listeners.partial.push(fn); return () => { const i = listeners.partial.indexOf(fn); if (i >= 0) listeners.partial.splice(i, 1); }; },
      onStatus(fn) { listeners.status.push(fn); return () => { const i = listeners.status.indexOf(fn); if (i >= 0) listeners.status.splice(i, 1); }; },
      // 页面内识别引擎的下载进度（{state, loaded, total, file}）。只给界面看，不参与状态机。
      onProgress(fn) { listeners.progress.push(fn); return () => { const i = listeners.progress.indexOf(fn); if (i >= 0) listeners.progress.splice(i, 1); }; },

      // 提前把引擎与模型拉下来（120b：开屏关掉后在空闲时调）。
      //   不开麦克风、不建 AudioContext，只下载与初始化——玩家第一次按 Ctrl 时就不用干等 6 秒。
      //   失败只记一笔，不改状态：预加载没成，照着按住说话的老路走一样能识别。
      prewarm() {
        if (warming) return warming;
        warming = (async () => {
          enginePhase = 'loading';
          try {
            const eng = await ensureLocal();
            if (!eng || typeof eng.load !== 'function') throw new Error('引擎脚本未就绪');
            await eng.load();
            if (typeof eng.isReady !== 'function' || !eng.isReady()) throw new Error('引擎尚未就绪');
            enginePhase = 'ready';
            if (lastError?.preload) lastError = null;
            return true;
          } catch (e) {
            enginePhase = 'failed';
            lastError = { preload: true, message: '语音模型预加载失败：' + String(e && e.message || e) };
            return false;
          }
        })().finally(() => { warming = null; });
        return warming;
      },

      // 探测后端是否可用（不阻塞界面；失败只记状态，不影响打字下令）
      async checkBackend() {
        try {
          const res = await env.fetch(opt.endpoint.replace(/\/+$/, '') + '/health');
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.ok) throw new Error(data.error || `后端未就绪（${res.status}）`);
          return { ok: true, model: data.model };
        } catch (e) {
          const msg = String(e && e.message || e);
          lastError = { message: `识别服务不可用：${msg}` };
          return { ok: false, error: msg };
        }
      },

      async start() {
        if (!api.isSupported()) { setState('unsupported'); return false; }
        if (state === 'listening' || state === 'recording') return true;
        // 102：上一句还在识别时不许重开麦克风。以前这里直接往下走，会拿到**第二条**流，
        //   第一条的 stop() 够不到它（实测泄漏），两趟识别还可能倒序回到命令层。
        //   松手 → 识别回来这段时间本来就不该再收声音。
        if (state === 'transcribing') return false;
        gen++;
        setState('arming');
        try {
          // 141：加 autoGainControl —— 手机上离嘴远、说话轻是常态，识别层吃的是**音量**，
          //   音量低一半就等于少一半上下文。回声消除留着：游戏自己在放音效，不消会把自己录进去。
          micStream = await env.getUserMedia({ audio: opt.micConstraints });
          ctx = new env.AudioContext({ sampleRate: opt.targetRate });
          rate = ctx.sampleRate || opt.targetRate;   // 浏览器有权忽略 sampleRate，以后者为准
          source = ctx.createMediaStreamSource(micStream);
          node = ctx.createScriptProcessor(opt.bufferSize, 1, 1);
          node.onaudioprocess = ev => onSamples(ev.inputBuffer.getChannelData(0));
          source.connect(node);
          node.connect(ctx.destination);             // 某些浏览器不接 destination 不触发回调
          setState('listening');
          // 134：模型已在内存就走流式（边说边显示）；还在下载就等它好了再开，
          //   这期间按老路整段识别，玩家不会因为"模型没下完"就用不了语音。
          if (localEngine && typeof localEngine.isReady === 'function' && localEngine.isReady()) { pendingFrames = []; openLive(); }
          else if (opt.preferLocal) {
            ensureLocal().then(eng => {
              if (eng && typeof eng.isReady === 'function' && eng.isReady() && (state === 'listening' || state === 'recording')) openLive();
            }).catch(() => { });
          }
          return true;
        } catch (e) {
          const denied = e && e.name === 'NotAllowedError';
          lastError = {
            message: denied
              // file:// 直开时浏览器不把页面当安全上下文，getUserMedia 会以"被拒绝"的形式失败，
              // 容易让人以为是自己点了拒绝——这里点明真实原因
              ? '麦克风权限被拒绝（若用 file:// 双击打开，浏览器不给麦克风，请改用本地 http 打开）'
              : String(e && e.message || e),
          };
          cleanup();
          setState('error', lastError);
          return false;
        }
      },

      stop() { gen++; cleanup(); setState('idle'); },

      // 按住说话：按下开始收，松开结束并送识别
      //   146：松手**不立刻**收尾。麦克风到 ScriptProcessor 之间还压着 100~200ms 真音频，
      //   当场 finalize 等于把最后一个字的尾音切在门外——「北营」就只剩「北」。
      //   这里让 held 再保持 releaseTailMs，期间的帧照常进 chunks 与流式；
      //   定时器到点才真正收尾。代价只是出字晚 260ms，识别内容不变。
      hold(on) {
        if (on) {                         // 拖尾还没到点又按下了：同一句接着录，别收尾
          held = true;
          releasing = false;
          quietMsInRelease = 0;
          if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = null; }
          return;
        }
        // 没在收（点了一下就松、或已经收尾完）：直接放掉，不排定时器
        if (!collecting || releasing) { held = false; return; }
        // 147：进入拖尾——hold 住 `held`，继续收，由 onSamples 每帧判「是否已排空」。
        releasing = true;
        releaseElapsedMs = 0;
        quietMsInRelease = 0;
        speechAtRelease = speechMs;
        if (dbg) { dbg.tRelease = nowMs(); dbg.releaseFrames = dbg.frames; dbg.streamed = !!live; }
        // 兜底定时器：松手后再也**没有帧**到达（页面切后台/音频线程停了）时兜住，
        //   不能一直挂在 recording 上等 15 秒上限。
        //   为什么是 2 倍而不是等于硬上限：主判据用的是**帧累计**的 releaseElapsedMs，
        //   帧率一旦抖动（高负载、后台节流），墙钟会跑在帧累计前面——
        //   两者取同时刻就会在音频还没收齐时切（测试里 320ms 一帧就露出来了）。
        releaseTimer = setTimeout(() => {
          releaseTimer = null;
          if (collecting) { releasing = false; held = false; finalize(); }
        }, Math.max(opt.releaseHardMs || 0, opt.releaseTailMs || 0) * 2);
      },
    };

    function cleanup() {
      if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = null; }   // 146：强停时别让拖尾再触发一次收尾
      collecting = false; held = false; chunks = []; speechMs = 0; quietMs = 0;
      releasing = false; quietMsInRelease = 0; speechAtRelease = -1;
      pendingFrames = null;
      closeLive();
      try { if (node) { node.onaudioprocess = null; node.disconnect(); } } catch (e) {}
      try { if (source) source.disconnect(); } catch (e) {}
      try { if (ctx && ctx.close) ctx.close(); } catch (e) {}
      try { if (micStream) micStream.getTracks().forEach(t => t.stop()); } catch (e) {}
      node = source = ctx = micStream = null;
    }

    return api;
  }

  globalThis.createVoiceLayer = createVoiceLayer;   // 供测试注入假环境

  // 浏览器里默认实例；node 测试不建（避免加载时就要 AudioContext）
  if (typeof window !== 'undefined' && typeof navigator !== 'undefined') {
    // file:// 下浏览器不提供 mediaDevices（非安全上下文），这里必须实探而不是传个函数了事，
    // 否则 isSupported() 会误报可用，按下去才失败。
    const md = navigator.mediaDevices;
    globalThis.VOICE = createVoiceLayer({
      getUserMedia: (md && typeof md.getUserMedia === 'function') ? (c => md.getUserMedia(c)) : undefined,
      AudioContext: window.AudioContext || window.webkitAudioContext,
      fetch: (...a) => fetch(...a),
      AbortController: typeof AbortController !== 'undefined' ? AbortController : undefined,
      document: window.document,
    });
  }
})();
