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
    // 146：「北营」只认成「北」的真凶在这条。按住说话是**松手当场收尾**，
    //   而麦克风→ScriptProcessor 管线里还压着最后一块（4096 样本 ≈ 85ms @48k，
    //   手机再加上设备输入延迟，合计 100~200ms）。这段是真字的尾音，不是静音。
    //   184 条语料实测：从字尾往里裁 40ms 末字命中 89.7%→78.3%，80ms→64.7%，120ms→42.4%。
    //   所以松手后要再收一段，把管线排空；收的是真音频，补静音完全救不回来（补 700ms 净值 0）。
    // 147：固定 260ms 不够。真机 AudioContext 采集压 2~3 个缓冲（85ms 一块 → 170~256ms），
    //   260 只能再收 3 块，正好卡在边界——桌面有时有效、手机上多数无效，这就是「试玩版没提升」。
    //   改成**按静音判断排空**：松手后一直收，直到连续 releaseQuietBlocks 块低于阈值（管线已空，实测 3 块）
    //   或到 releaseHardMs 硬上限。理想情况 255ms 就收尾，不比原来慢；延迟大的设备自己等到位。
    releaseTailMs: 260,      // 松手后至少再收这么久（低于此不判静音，防误切）；146 的固定窗口语义见上
    releaseQuietBlocks: 3,   // 连续安静块数达标即认为管线排空（3 块 ≈ 255ms）
    releaseHardMs: 1200,     // 松手后硬上限：一直有噪声也不能无限收（实测 900 在输入延迟 260ms 时仍会截断）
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
    // 134：流式识别（边说边显示）。live 只在引擎**已就绪**时开——首次使用那 37MB 还在下，
    //   这时没有流式可用，照老路整段识别；模型就绪之后每条新麦克风都会开流。
    let live = null, liveGen = -1, liveEmitAt = 0, liveLast = '';
    // 开流是异步的（引擎要 ensureLocal→openStream）。按下麦克风到流建好之间那 1~2 帧
    //   （85~170ms）正好是句子的**第一个字**——这里先攒着，流建好立刻补喂，
    //   否则每句话都会丢掉开头半拍（"全军"被听成"军"）。
    let pendingFrames = null;
    // 146：松手拖尾的定时器（硬上限）；147：拖尾期间按静音判断管线是否排空
    let releaseTimer = null, releasing = false, releaseElapsedMs = 0, quietBlocks = 0, speechAtRelease = -1;

    const emit = (kind, payload) => {
      for (const fn of listeners[kind].slice()) {
        try { fn(payload); } catch (e) { /* 订阅方报错不影响录音 */ }
      }
    };
    function setState(s, detail) {
      state = s;
      emit('status', { state: s, detail: detail || null });
    }

    // 录音期间每帧回调里的样本；ptt 模式只受"按住"控制，auto 模式靠能量断句
    function onSamples(f32) {
      const frameMs = (f32.length / rate) * 1000;

      if (opt.mode === 'ptt') {
        if (!held && !releasing) { collecting = false; return; }
        if (!collecting) { chunks = []; collecting = true; speechMs = 0; setState('recording'); }
        chunks.push(f32.slice());
        speechMs += frameMs;
        feedLive(f32);
        // 147：松手后不是"再收固定 260ms"，而是收到管线排空为止——
        //   采完到回调的延迟在真机上是 2~3 个缓冲（170~256ms），固定窗口要么不够、要么白等。
        //   收到的帧变安静，说明在途的尾音已经到齐、且句尾本来就是静音，这时才收尾。
        if (releasing) {
          let sum = 0;
          for (let i = 0; i < f32.length; i++) sum += f32[i] * f32[i];
          const rms = Math.sqrt(sum / Math.max(1, f32.length));
          if (rms < opt.rmsThreshold) quietBlocks++; else quietBlocks = 0;
          releaseElapsedMs += frameMs;                 // 用帧时长累计，不依赖墙钟（测试可精确断言）
          if ((releaseElapsedMs >= opt.releaseTailMs && quietBlocks >= opt.releaseQuietBlocks)
            || releaseElapsedMs >= opt.releaseHardMs) finalize();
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
        if (!collecting) { chunks = []; collecting = true; speechMs = 0; quietMs = 0; setState('recording'); }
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
      try { txt = live.feed(f32, rate); } catch (_) { live = null; return; }
      const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      if (txt && txt !== liveLast && now - liveEmitAt >= 150) {
        liveLast = txt;
        liveEmitAt = now;
        emit('partial', { text: txt });
      }
    }

    // 按能量裁掉首尾静音（前后各留 trimMarginMs），缩短上行体积也少让模型偷懒
    function trim(samples) {
      const win = Math.max(64, Math.floor(rate * 0.02));
      const thr = opt.rmsThreshold * 0.8;
      const loud = i => {
        let s = 0;
        for (let k = i; k < Math.min(i + win, samples.length); k++) s += samples[k] * samples[k];
        return Math.sqrt(s / Math.max(1, Math.min(win, samples.length - i)));
      };
      let a = 0, b = samples.length;
      while (a < b && loud(a) < thr) a += win;
      while (b > a && loud(b - win) < thr) b -= win;
      if (b <= a) return samples;
      const margin = Math.floor(rate * opt.trimMarginMs / 1000);
      return samples.slice(Math.max(0, a - margin), Math.min(samples.length, b + margin));
    }

    function concat(list) {
      let n = 0;
      for (const c of list) n += c.length;
      const out = new Float32Array(n);
      let off = 0;
      for (const c of list) { out.set(c, off); off += c.length; }
      return out;
    }

    async function finalize() {
      if (!collecting) return;
      collecting = false;
      releasing = false;
      quietBlocks = 0;
      if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = null; }
      held = false;
      const voicedMs = (speechAtRelease >= 0 ? speechAtRelease : speechMs);   // 误触判据只算松手前的话
      speechAtRelease = -1;
      const raw = concat(chunks);
      chunks = [];
      const durationMs = (raw.length / rate) * 1000;
      // 流式这一趟的最终全文：录的时候已经在解了，这里只是收尾。
      //   拿得到就用它（省掉再整段解一遍的 200ms）；拿不到才回退整段——两条路都能到终点。
      const liveText = closeLive();
      if (voicedMs < opt.minSpeechMs) {            // 误触，不打扰（拖尾收进来的静音不算）
        setState(opt.mode === 'ptt' ? 'listening' : 'listening');
        return;
      }
      if (liveText) {
        deliver(liveText, { ms: 0, audio_ms: Math.round(durationMs), streamed: true }, gen);
        return;
      }
      await transcribe(trim(raw));
    }

    function closeLive() {
      if (!live) return '';
      const l = live;
      live = null; liveLast = ''; liveEmitAt = 0;
      try { return String(l.close() || '').trim(); } catch (_) { return ''; }
    }

    // 开一路流式识别。只在引擎已就绪时开：首次那 37MB 还在下载，这时凭空等它等于把麦克风卡住。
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

    // 页面内识别引擎（asr/asr-engine.js）只在第一次说话时才下载，约 37MB（wasm 11.5 + 模型 25）。
    // 拿不到就返回 null，退回本机 HTTP 服务——两条路都不通才是真的没语音。
    let localEngine = null, localTried = false, progressHooked = false;

    // 下载进度只从引擎转出来一次：这里是 a 层，不认识界面，谁订阅谁自己画。
    //   没有这一路，玩家看到的只有"识别中"三个字，37MB 的等待会被当成卡死。
    function hookProgress(eng) {
      if (progressHooked || !eng || typeof eng.onProgress !== 'function') return;
      progressHooked = true;
      eng.onProgress(p => emit('progress', p));
    }

    function ensureLocal() {
      if (!opt.preferLocal) return Promise.resolve(null);
      if (localEngine) return Promise.resolve(localEngine);
      if (localTried) return Promise.resolve(null);
      localTried = true;
      if (!env.document || typeof env.document.createElement !== 'function') return Promise.resolve(null);
      return new Promise((resolve) => {
        // 141：自己建实例，而不是用 asr-engine.js 末尾那个 ASR_LOCAL 单例——
        //   那个实例的热词是空的，而热词只在**建识别器的时候**读一次，事后再给就等于没有。
        //   首次点麦克风（或开屏预热）时才走到这里，那时热词已经由 setHotwords 灌好了。
        const build = () => {
          const api = globalThis.createLocalAsr;
          localEngine = (typeof api === 'function')
            ? api({ hotwords: opt.hotwords, hotwordsScore: opt.hotwordsScore })
            : (globalThis.ASR_LOCAL || null);
          hookProgress(localEngine);
          resolve(localEngine);
        };
        if (globalThis.ASR_LOCAL) return build();
        const s = env.document.createElement('script');
        s.src = opt.localEngine;
        s.async = true;
        s.onload = build;
        s.onerror = () => resolve(null);     // 缺文件不算错误，回退即可
        env.document.head.appendChild(s);
      });
    }

    function deliver(text, meta, myGen) {
      if (myGen !== gen) return;           // 过期结果：这一趟的麦克风已经被新的一趟接替
      lastText = text;
      setState('listening', meta);
      if (text) emit('text', { text, raw: text, ms: meta.ms, audioMs: meta.audio_ms });
      else emit('text', { text: '', empty: true });   // 空识别也通知，便于界面提示"没听清"
    }

    async function transcribe(samples) {
      const myGen = gen;                 // 102：这一句属于第几代麦克风
      setState('transcribing');

      const local = await ensureLocal();
      if (local) {
        try {
          if (!local.isReady()) setState('transcribing', { loading: true });   // 首次加载，界面要说明
          const r = await local.transcribe(samples, rate);
          deliver(r.text, { ms: r.ms, audio_ms: r.audioMs }, myGen);
          return;
        } catch (e) {
          // 页面内引擎坏了（产物缺失、内存不足）：记一笔，继续走 HTTP，不把玩家卡死
          lastError = { message: '页面内识别不可用，改用本地服务：' + String(e && e.message || e) };
        }
      }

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
        deliver(String(data.text || '').trim(), { ms: data.ms, audio_ms: data.audio_ms }, myGen);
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
      setHotwords(text) {
        const t = String(text || '').trim();
        if (!t) return false;
        if (localEngine) return false;
        opt.hotwords = t;
        return true;
      },
      isSupported() {
        return typeof env.getUserMedia === 'function' && typeof env.AudioContext === 'function';
      },
      status() { return state; },
      lastError() { return lastError; },
      lastText() { return lastText; },
      isRecording() { return collecting; },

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
      async prewarm() {
        try {
          const eng = await ensureLocal();
          if (!eng || typeof eng.load !== 'function') return false;
          await eng.load();
          return true;
        } catch (e) {
          lastError = { message: '语音模型预加载失败：' + String(e && e.message || e) };
          return false;
        }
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
          micStream = await env.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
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
          quietBlocks = 0;
          if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = null; }
          return;
        }
        // 没在收（点了一下就松、或已经收尾完）：直接放掉，不排定时器
        if (!collecting || releasing) { held = false; return; }
        // 147：进入拖尾——hold 住 `held`，继续收，由 onSamples 每帧判「是否已排空」。
        releasing = true;
        releaseElapsedMs = 0;
        quietBlocks = 0;
        speechAtRelease = speechMs;
        // 硬上限兜底：一直有噪声（风、车、旁边人说话）也不能无限收下去
        releaseTimer = setTimeout(() => {
          releaseTimer = null;
          if (collecting) { releasing = false; held = false; finalize(); }
        }, Math.max(opt.releaseHardMs || 0, opt.releaseTailMs || 0));
      },
    };

    function cleanup() {
      if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = null; }   // 146：强停时别让拖尾再触发一次收尾
      collecting = false; held = false; chunks = []; speechMs = 0; quietMs = 0;
      releasing = false; quietBlocks = 0; speechAtRelease = -1;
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
