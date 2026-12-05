// asr/asr-engine.js — 页面内的语音识别（sherpa-onnx wasm，无需任何后端）
//
// 为什么有这么一层：voice.js 原来只会 POST 到 127.0.0.1:8415，那台机器只有开发者本机有。
// 现在把识别搬进页面：官方预编译的 wasm（11.55MB）+ 中文流式小模型（25MB）随页面下发，
// 谁打开都能用，第一次点麦克风时才下载（懒加载），之后走浏览器缓存。
//
// 与 voice.js 的契约只有一条：transcribe(Float32Array, sampleRate) → Promise<string>。
// 不认识部队、地名、命令，纠正同音字是 b 层的事，这层不许插手。
//
// 三个坑（踩过了，别改回去）：
//   ① 官方产物配套 199MB 的 .data，把模型打进虚拟文件系统；这里删掉了那段加载器
//      （sherpa-onnx-main-asr-nodata.js），改用 FS 注入，才可能只带 25MB 的模型。
//   ② stream.acceptWaveform(sampleRate, samples) 是**两个位置参数**，传对象会报 undefined.length。
//   ③ emscripten 的 Module 是全局单例，只能初始化一次；重复 load 必须复用同一份。
(() => {
  'use strict';

  const DEFAULTS = {
    base: 'asr/',                 // wasm 与胶水所在目录（相对页面）
    modelDir: 'asr/model/',       // 模型目录
    wasmJs: 'sherpa-onnx-main-asr-nodata.js',
    apiJs: 'sherpa-onnx-asr.js',
    wasmFile: 'sherpa-onnx-wasm-main-asr.wasm',
    model: {
      encoder: 'encoder-epoch-99-avg-1.int8.onnx',
      decoder: 'decoder-epoch-99-avg-1.int8.onnx',
      joiner: 'joiner-epoch-99-avg-1.int8.onnx',
      tokens: 'tokens.txt',
    },
    files: null,   // 探针用：显式给数组则按数组下载，否则取 model 那四项
    sampleRate: 16000,
    // 热词（141）：每行一条，字之间用空格分开（这个模型是**按字建词表**的，tokens.txt 里
    //   枪/兵/队 各占一行，所以「枪兵队」必须写「枪 兵 队」）。空串＝不加，行为与本轮之前完全一致。
    //   为什么需要它：5539 字的流式小模型没有「枪兵队」这种专名先验，实测把「枪兵队」稳定听成
    //   「枪柄堆／枪枪柄堆」、「弓兵队」听成「光饼堆／拱测」——同音字错一半落在专名上。
    hotwords: '',
    hotwordsScore: 1.5,
  };

  function createLocalAsr(options) {
    const opt = Object.assign({}, DEFAULTS, options || {});
    const model = Object.assign({}, DEFAULTS.model, opt.model || {});
    const files = (Array.isArray(opt.files) && opt.files.length)
      ? opt.files
      : [model.encoder, model.decoder, model.joiner, model.tokens];
    let loadPromise = null;
    let recognizer = null;
    let progress = { state: 'idle', loaded: 0, total: 0 };
    const listeners = { progress: [] };

    const emit = (p) => { for (const fn of listeners.progress.slice()) { try { fn(p); } catch (_) { } } };
    const setProgress = (patch) => { progress = Object.assign({}, progress, patch); emit(progress); };

    function script(src) {
      return new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src;
        s.async = false;
        s.onload = () => resolve();
        s.onerror = () => reject(new Error('加载失败：' + src));
        document.head.appendChild(s);
      });
    }

    async function fetchToFs(path, virtualPath, onBytes) {
      const res = await fetch(opt.modelDir + path);
      if (!res.ok) throw new Error(`模型文件缺失 ${path}（${res.status}）`);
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

    // 第一次调用时才真正下载、初始化；之后的调用直接复用
    function load() {
      if (loadPromise) return loadPromise;
      loadPromise = (async () => {
        setProgress({ state: 'loading', phase: 'engine' });

        // ① emscripten 的 Module 必须先于胶水脚本存在
        const Module = window.Module = window.Module || {};
        Module.noInitialRun = true;
        Module.locateFile = (f) => (f === opt.wasmFile ? opt.base + opt.wasmFile : f);
        Module.print = (t) => { };
        Module.printErr = (t) => { };

        const ready = new Promise((resolve, reject) => {
          Module.onRuntimeInitialized = () => resolve();
          setTimeout(() => { if (!recognizer) reject(new Error('wasm 初始化超时')); }, 120000);
        });

        await script(opt.base + opt.wasmJs);
        await ready;
        await script(opt.base + opt.apiJs);   // 提供 createOnlineRecognizer
        if (typeof window.createOnlineRecognizer !== 'function') {
          throw new Error('wasm 绑定里没有 createOnlineRecognizer（产物不匹配）');
        }

        // ② 模型写进 wasm 的虚拟文件系统
        const createPath = Module.FS_createPath || Module['FS_createPath'];
        const createFile = Module.FS_createDataFile || Module['FS_createDataFile'];
        if (!createPath || !createFile) throw new Error('wasm 未导出 FS 接口');
        createPath('/', 'models', true, true);

        // 进度必须**跨文件累加**：以前这里写的是 progress.loaded + 0，永远报 0，
        // 界面上"下载中"却没有数字，看起来像卡住。loaded 是已落盘字节，跨文件累加。
        let doneBytes = 0;
        for (const f of files) {
          const bytes = await fetchToFs(f, '/models/' + f, (got) => {
            setProgress({ state: 'downloading', file: f, loaded: doneBytes + got });
          });
          doneBytes += bytes.length;
          setProgress({ state: 'downloading', file: f, loaded: doneBytes });
          createFile('/models', f, bytes, true, true, true);
        }

        // ③ 建流式识别器（全中文小模型）
        //    135（2026-12-04）：解码从 greedy_search 换成 modified_beam_search。
        //    实测依据（10 句指令、同一 wasm、同一模型、原生对照）：greedy 整句全对 6/10、字错率 9.4%、
        //    平均 85ms；beam 8/10、4.7%、110ms。greedy 会**吞末尾字**——「全军去北桥」出来是「全军去北」，
        //    「枪兵队驻守东边桥头」出来是「冰队…」，beam 两处都回来了。多 25ms 换一个字错率减半，值。
        //    别再改回 greedy：这不是"精度换速度"，是"末字丢失"，属于错。
        //    也别指望换大模型修——旧 161MB 大模型在 wasm 里能出「桥」，14M 在原生也能出，
        //    只有「14M + wasm + greedy」这个组合会丢；下 161MB 与"开屏下完才放行"直接冲突。

        // 热词文件写进虚拟 FS：sherpa 只认路径，不认字符串（hotwordsBuf 那条路的 size 字段
        //   得自己算字节数，绑定里默认 0，算错就静默不生效——所以走文件）。
        const hotwordsText = String(opt.hotwords || '').trim();
        let hotwordsFile = '';
        if (hotwordsText) {
          const enc = new TextEncoder();
          createFile('/models', 'hotwords.txt', enc.encode(hotwordsText + '\n'), true, true, true);
          hotwordsFile = '/models/hotwords.txt';
        }

        recognizer = window.createOnlineRecognizer(Module, {
          featConfig: { sampleRate: opt.sampleRate, featureDim: 80 },
          modelConfig: {
            transducer: {
              encoder: '/models/' + model.encoder,
              decoder: '/models/' + model.decoder,
              joiner: '/models/' + model.joiner,
            },
            tokens: '/models/' + model.tokens,
            numThreads: 1, debug: 0, provider: 'cpu',
          },
          decodingMethod: 'modified_beam_search',
          maxActivePaths: 4,
          enableEndpoint: 1, rule1: 2.4, rule2: 1.2, rule3: 20,
          hotwordsFile: hotwordsFile, hotwordsScore: opt.hotwordsScore || 1.5,
        });
        setProgress({ state: 'ready' });
        return true;
      })();
      loadPromise.catch((e) => { setProgress({ state: 'error', error: String(e && e.message || e) }); });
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

    // ── 流式（133 之后加，134）：边说边出字 ────────────────────────────────
    // 为什么要它：transcribe() 是"录完整段再送"，玩家要等到松手才看见认出了什么，
    //   认错了也没机会当场改口。这个 wasm 本来就是 **online** 识别器，能力一直在，
    //   只是被整段写法浪费了（实测：5.6 秒音频逐片喂，172ms 解完、partial 随喂随变）。
    //
    // 契约：openStream() → { feed(pcm, rate) → 当前全文, text() → 当前全文, close() → 最终全文 }
    //   调用方（voice.js）按帧喂即可，采样率不必是 16k（这里重采样）。
    //   **不认部队、地名、命令**，这一层只吐字——纠正在 b 层。
    async function openStream() {
      await load();
      const stream = recognizer.createStream();
      let committed = '';        // 端点触发时已经说完的那几截，拼在最终结果前面
      let closed = false;
      const read = () => {
        const r = recognizer.getResult(stream);
        return committed + String((r && r.text) || '');
      };
      const drain = () => { while (recognizer.isReady(stream)) recognizer.decode(stream); };
      return {
        feed(samples, sampleRate) {
          if (closed) return committed;
          try {
            const pcm = resample(samples, sampleRate || opt.sampleRate, opt.sampleRate);
            if (pcm && pcm.length) stream.acceptWaveform(opt.sampleRate, pcm);
            drain();
            // 端点（静音够久）在一句话中间触发时，recognizer 会把流归零；
            //   不把已识别的那截存下来，玩家说到一半停顿就会丢前半句。
            if (recognizer.isEndpoint && recognizer.isEndpoint(stream)) {
              committed = read();
              recognizer.reset(stream);
            }
            return read();
          } catch (_) { return committed; }
        },
        text() { return closed ? committed : read(); },
        close() {
          if (closed) return committed;
          closed = true;
          try {
            stream.inputFinished();
            drain();
            committed = read();
          } catch (_) { }
          try { recognizer.reset(stream); } catch (_) { }
          try { stream.free(); } catch (_) { }
          return committed.trim();
        },
      };
    }

    async function transcribe(samples, sampleRate) {
      await load();
      const pcm = resample(samples, sampleRate || opt.sampleRate, opt.sampleRate);
      const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      const stream = recognizer.createStream();
      try {
        stream.acceptWaveform(opt.sampleRate, pcm);
        stream.inputFinished();
        while (recognizer.isReady(stream)) recognizer.decode(stream);
        const r = recognizer.getResult(stream);
        const text = String((r && r.text) || '').trim();
        const ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
        return { text, ms: Math.round(ms), audioMs: Math.round(pcm.length / opt.sampleRate * 1000) };
      } finally {
        try { recognizer.reset(stream); } catch (_) { }
        try { stream.free(); } catch (_) { }
      }
    }

    return {
      load,
      transcribe,
      openStream,
      progress: () => ({ ...progress }),
      onProgress(fn) { listeners.progress.push(fn); return () => { const i = listeners.progress.indexOf(fn); if (i >= 0) listeners.progress.splice(i, 1); }; },
      isReady: () => !!recognizer,
      options: () => ({ ...opt }),
    };
  }

  globalThis.createLocalAsr = createLocalAsr;
  if (typeof window !== 'undefined') {
    window.ASR_LOCAL = createLocalAsr();
  }
})();
