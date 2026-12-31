// asr/asr-engine.js — 页面内的语音识别（sherpa-onnx wasm，离线 paraformer，无需任何后端）
//
// 2026-12-07 换引擎（153）。上司的判据是「**不丢字 ≥99%**」，实测三档（同批 184 条普通话，完整音频）：
//   14M 流式（上一版 24MB）        不丢字 86.4%  整句 51.6%  延迟 118ms
//   2025-06-30 大包流式（154MB）    不丢字 96.7%  整句 67.9%  延迟 521ms   ← 仍不到 99%
//   paraformer-small 离线（81.9MB 文件 / 74.2MB 传输）  不丢字 99.5%  整句 66.3%  延迟 109ms   ← 就这一档过线
// 为什么流式天生更容易丢字：它每 640ms 就该出字，没看见后文就得定；离线的 paraformer 一次看全句。
// 「北营」48 条定向语料：离线 100% 不丢字（营→洋 3 条，属同音错字，b 层的 soundfix 修）。
//
// 三个坑（踩过了，别改回去）：
//   ① 官方 wasm 产物默认把模型打进 .data 预加载包；这里用的是**剥掉预载**的胶水
//      （sherpa-onnx-glue.js，只把开头那句 `if(Module["ENVIRONMENT_IS_PTHREAD"]||Module["$ww"])return;`
//       换成 `return;`），模型改成 FS 注入。**.data 一共 226MB，随页面下发不现实。**
//   ② 一定要挑**非多线程**的 wasm 产物。1.13.x 的离线包编了 pthread，启动时要
//      SharedArrayBuffer 转移，浏览器要求 crossOriginIsolated（COOP/COEP 响应头），
//      GitHub Pages 给不了这些头 —— 那一路在线上直接起不来。本文件配套的是 1.12.25 的
//      非多线程产物（11.7MB，无 PThread 符号），不需要任何特殊响应头。
//   ③ emscripten 的 Module 是全局单例，只能初始化一次；重复 load 必须复用同一次。
(() => {
  'use strict';

  const DEFAULTS = {
    base: 'asr/',                 // wasm 与胶水所在目录（相对页面）
    modelDir: 'asr/model/',       // 模型目录
    wasmJs: 'sherpa-onnx-glue.js',
    apiJs: 'sherpa-onnx-asr.js',
    wasmFile: 'sherpa-onnx-wasm-main-vad-asr.wasm',   // 名字跟产物走（1.12.25 的 vad-asr 包），改之前先看胶水里写的是哪个
    model: {
      paraformer: 'paraformer.onnx',
      tokens: 'tokens.txt',
    },
    sampleRate: 16000,
    // 兼容 voice.js 的老契约：离线模型不吃热词（它没有上下文偏置接口）。
    //   专名错字交给 b 层的 fixHeard/soundfix，不在这里做——这一层只吐原始文本。
    hotwords: '',
    hotwordsScore: 0,
  };

  function createLocalAsr(options) {
    const opt = Object.assign({}, DEFAULTS, options || {});
    const model = Object.assign({}, DEFAULTS.model, opt.model || {});
    let loadPromise = null;
    let recognizer = null;
    // 进度也挂在 globalThis：引导只做一次，可能是页面预热那个实例在做下载，
    //   而真正按麦克风的是 voice.js 另建的实例——各记各的，界面就永远是 0。
    const G = globalThis.__ASR_PROGRESS__ = globalThis.__ASR_PROGRESS__ || { p: { state: 'idle', loaded: 0, total: 0 }, subs: [] };

    const setProgress = (patch) => {
      G.p = Object.assign({}, G.p, patch);
      for (const fn of G.subs.slice()) { try { fn(G.p); } catch (_) { } }
    };

    function script(src) {
      return new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src + (globalThis.BUILD ? ('?v=' + encodeURIComponent(globalThis.BUILD)) : '');
        s.async = false;
        s.onload = () => resolve();
        s.onerror = () => reject(new Error('加载失败：' + src));
        document.head.appendChild(s);
      });
    }

    // 模型是独立文件（onnx / 词表），进度要跨文件累加，界面才有真实数字
    async function fetchToFs(url, onBytes) {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`模型文件缺失 ${url}（${res.status}）`);
      const total = Number(res.headers.get('content-length') || 0);
      const reader = res.body && res.body.getReader ? res.body.getReader() : null;
      if (!reader) {
        const buf = new Uint8Array(await res.arrayBuffer());
        onBytes(buf.length, total || buf.length);
        return buf;
      }
      const parts = [];
      let got = 0;
      for (; ;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        got += value.length;
        onBytes(got, total);
      }
      const out = new Uint8Array(got);
      let off = 0;
      for (const p of parts) { out.set(p, off); off += p.length; }
      return out;
    }

    // 2026-12-07：**整页只准引导一次**。emscripten 的胶水脚本里有顶层 class 声明，
    //   同一个页面注入两次就是 `SyntaxError: Identifier '…' has already been declared`，
    //   而 voice.js 与页面预热各建一个实例是常态（ASR_LOCAL 单例 + 带配置的实例）。
    //   所以引导过程挂在 globalThis 上共享，实例只共享结果，不各注一遍。
    function load() {
      if (loadPromise) return loadPromise;
      // 共享同一个引导过程（见上面的注释）；第二个实例只等结果、拿同一个识别器
      const boot = globalThis.__ASR_BOOT__ || (globalThis.__ASR_BOOT__ = (async () => {
        setProgress({ state: 'loading', phase: 'engine' });

        // ① emscripten 的 Module 必须先于胶水脚本存在
        const Module = window.Module = window.Module || {};
        // Share the runtime across model-download retries. Never inject its glue twice.
        if (!globalThis.__ASR_RUNTIME__) globalThis.__ASR_RUNTIME__ = (async () => {
        Module.noInitialRun = true;
        Module.locateFile = (f) => (f === opt.wasmFile ? opt.base + opt.wasmFile : f);
        Module.print = () => { };
        Module.printErr = () => { };

        const ready = new Promise((resolve, reject) => {
          Module.onRuntimeInitialized = () => resolve();
          setTimeout(() => { if (!globalThis.__ASR_BOOT_REC__) reject(new Error('wasm 初始化超时')); }, 180000);
        });

        await script(opt.base + opt.wasmJs);
        await ready;
        await script(opt.base + opt.apiJs);   // 提供 OfflineRecognizer
        const OR = window.OfflineRecognizer || (typeof OfflineRecognizer !== 'undefined' ? OfflineRecognizer : null);
        if (typeof OR !== 'function') throw new Error('wasm 绑定里没有 OfflineRecognizer（产物不匹配）');
        return OR;
        })();
        const OR = await globalThis.__ASR_RUNTIME__;

        // ② 模型写进 wasm 的虚拟文件系统
        const createFile = Module.FS_createDataFile || Module['FS_createDataFile'];
        if (!createFile) throw new Error('wasm 未导出 FS 接口');
        const items = [model.paraformer, model.tokens];
        let doneBytes = 0;
        const files = [];
        for (const f of items) {
          let bytes;
          try { bytes = await fetchToFs(opt.modelDir + f, (got, total) => {
            // 分母至少要等于分子。GitHub Pages 对 .onnx 走 br 压缩，`content-length` 报的是压缩后的
            //   74.2MB，而 fetch 流出来的是解压后的 81.9MB —— 直接用该头当分母，进度会冲到 78/74 再回落。
            //   界面另有写死的 82MB 分母（voice_ui.js / intro.js），这里只保证「永远不超过分母」。
            setProgress({ state: 'downloading', file: f, loaded: doneBytes + got, total: doneBytes + Math.max(total || 0, got) });
          }); } catch (e) {
            // No files have been written yet, so this download can be retried safely.
            e.asrDownloadRetry = true;
            throw e;
          }
          doneBytes += bytes.length;
          files.push([f, bytes]);
        }
        for (const [f, bytes] of files) createFile('/', f, bytes, true, true, true);
        setProgress({ state: 'downloading', loaded: doneBytes, total: doneBytes });

        // ③ 建离线识别器。paraformer 一次吃整段音频，没有流式接口——这正是它不丢字的原因。
        globalThis.__ASR_BOOT_REC__ = new OR({
          modelConfig: {
            debug: 0,
            tokens: './' + model.tokens,
            paraformer: { model: './' + model.paraformer },
          },
        }, Module);
        setProgress({ state: 'ready', loaded: doneBytes, total: doneBytes });
        return globalThis.__ASR_BOOT_REC__;
      })());
      loadPromise = boot.then((rec) => { recognizer = rec; return true; });
      loadPromise.catch((e) => {
        setProgress({ state: 'error', error: String(e && e.message || e),
          retryable: !!(e && e.asrDownloadRetry), requiresReload: !(e && e.asrDownloadRetry) });
        if (e && e.asrDownloadRetry) {
          loadPromise = null;
          if (globalThis.__ASR_BOOT__ === boot) globalThis.__ASR_BOOT__ = null;
        }
      });
      return loadPromise;
    }

    // 浏览器给的是设备采样率（常见 44.1k/48k），模型只吃 16k
    function resample(src, from, to) {
      if (!src || from === to) return src;
      const ratio = to / from, n = Math.floor(src.length * ratio), out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const x = i / ratio, i0 = Math.floor(x), f = x - i0;
        const a = src[i0] || 0, b = src[Math.min(i0 + 1, src.length - 1)] || a;
        out[i] = a * (1 - f) + b * f;
      }
      return out;
    }

    async function transcribe(samples, sampleRate) {
      await load();
      const pcm = resample(samples, sampleRate || opt.sampleRate, opt.sampleRate);
      const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      const stream = recognizer.createStream();
      try {
        stream.acceptWaveform(opt.sampleRate, pcm);
        recognizer.decode(stream);
        const r = recognizer.getResult(stream);
        const text = String((r && r.text) || '').trim();
        const ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
        return { text, ms: Math.round(ms), audioMs: Math.round(pcm.length / opt.sampleRate * 1000) };
      } finally {
        try { if (stream.free) stream.free(); } catch (_) { }
      }
    }

    // 离线模型没有流式接口：**故意不提供 openStream**。
    //   voice.js 那边判 `typeof openStream !== 'function'` 就不开流、走整段识别。
    //   别为了"边说边出字"再塞一个模拟流式——每 1 秒重解一遍，在手机上就是拿 CPU 换动效。
    return {
      load,
      transcribe,
      progress: () => ({ ...G.p }),
      onProgress(fn) {
        G.subs.push(fn);
        try { fn(G.p); } catch (_) { }
        return () => { const i = G.subs.indexOf(fn); if (i >= 0) G.subs.splice(i, 1); };
      },
      isReady: () => !!recognizer,
      options: () => ({ ...opt }),
    };
  }

  globalThis.createLocalAsr = createLocalAsr;
  if (typeof window !== 'undefined') {
    window.ASR_LOCAL = createLocalAsr();
  }
})();
