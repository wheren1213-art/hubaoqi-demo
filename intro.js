// intro.js — 开屏（进局的闸门）：模型下载、话筒自检、放行条件
//
// 2026-12-06 149 从 main.js 搬出（原 194 行，逐行未改判据）。搬的理由和 voice_wire 同一条：
//   main.js 在 CORE 清单里，碰它就得按 L3 跑一遍全量；而开屏这几百行是语音线改得最勤的地方
//   （120b 加说明、130 改成闸门、134 加边说边显示），每改一次都白付一遍全量。
//   搬完 main.js 只剩装配：把 UNIT_SETUP 递进来、把句柄挂到 globalThis.INTRO。
//
// 它做什么：第一次要下 94MB 模型，不提前说玩家就以为卡死；语音入口是"按住 Ctrl 或按住 🎤"，
//   没有地方写新玩家猜不到。130 起它还是**闸门**——模型没就绪「下一步」不放行，
//   因为上司试玩时报了"手机端在这个界面按语音毫无反应、也不显示说了什么"。
//
// 它不认识战场与命令：只碰 DOM、VOICE（prewarm／isSupported）和装配层露出来的 globalThis.PTT。
// 依赖只有两个，且都是调用时才求值：`dep.unitSetup`（关屏后进部队设置）、`globalThis.PTT`。
// 谁在用：main.js 装配（INTRO 传给 voice_wire.js 做互斥）、mobile_test 的 6 组开屏断言。

globalThis.INTROWIRE = (function () {
  'use strict';
  // ── 开屏提示（120b／130／134 改；2026-12-06 149 从 main.js 搬来 ──────────
  // 要它解决的是两件事：① 语音的入口是"按住 Ctrl"或"按住 🎤"，没有任何地方写，新玩家不可能猜到；
  //   ② 第一次要下 94MB，不提前说要等，玩家只会以为卡死然后关页面。
  // 130 上司试玩报了两条：手机端在这个界面按语音"毫无反应、不显示说了什么"，且要求
  //   **就在这个界面把语音测通、模型下好，才允许进下一屏**。所以这块从"说明文字"变成
  //   真的入口：卡片里自带 🎤（#mMic 在 z-index 15 的浮层上，被 z-index 60 的开屏盖住，
  //   手指根本按不到），识别原文与系统回执都回到这一栏，模型没就绪「下一步」不放行。
  function wireIntro(dep) {
    dep = dep || {};
    // V1（173）：这里原来直接写 `unitSetup.open()`，但函数作用域从没接过 dep.unitSetup，
    //   240ms 后必定 ReferenceError 被 catch 吞掉——开屏关了，起名屏永远不出现。
    //   同时把"本次是不是首次流程"在 attach 时定死，后续 close/重开不改变。
    const unitSetup = dep.unitSetup || null;
    let seen = false;
    try { seen = sessionStorage.getItem('hbq.intro.seen') === '1'; } catch (_) {}
    const initial = !seen;
    let setupError = initial && (!unitSetup || typeof unitSetup.open !== 'function')
      ? '起名屏未装配（unitSetup.open 不可用）' : null;
    const el = document.getElementById('intro');
    if (!el || !el.classList) {
      // 没有开屏 DOM 时保留只读契约：首次仍报 requiresInitialSetup=true 并给出阻塞原因，
      //   共用线不用等一个永远不会出现的起名屏；同标签重开则照旧 false。
      const why = initial ? '开屏节点缺失（#intro）' : null;
      return {
        isOpen: () => false, close() { }, speech() { }, status() { }, download() { }, note() { }, hearing() { },
        requiresInitialSetup: () => initial,
        initialSetupError: () => why,
      };
    }
    // 130 的坑：这块**只能是文字行**。以前拿 #introVoice（整个容器）当写入目标，
    //   加了 🎤 之后一次 setLine 就把按钮从 DOM 里擦掉——点了没反应的第二种死法。
    const lineEl = document.getElementById('introVoiceLine') || document.getElementById('introVoice');
    const startBtn = document.getElementById('introStart');
    const retryBtn = typeof document.createElement === 'function'
      ? document.createElement('button') : { addEventListener() {} };
    retryBtn.type = 'button';
    retryBtn.textContent = '重试语音';
    retryBtn.hidden = true;
    if (startBtn && startBtn.parentNode) startBtn.parentNode.insertBefore(retryBtn, startBtn);
    const micBtn = document.getElementById('introMic');
    const micLabel = document.getElementById('introMicLabel');
    let open = true;
    let ready = false;          // 模型就绪（可以放开「下一步」）
    let blocked = false;        // 这台设备根本不能录音（不是慢，是没有）
    let prepDone = false;       // prep 这次跑完了（成功与否都算）
    let prepPromise = null;
    let reloadRequired = false;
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

    // 开屏只跑一趟，避免重复更新按钮。进局抢先按键也会与这里共享尚在加载的语音引擎。
    //   返回 true＝就绪；false＝失败但已把按钮改成"先不用语音，进局"，再点一次就放行。
    const prep = () => {
      if (ready) return Promise.resolve(true);
      if (prepPromise) return prepPromise;
      if (blocked) return Promise.resolve(false);
      setMic('arming', '加载中');
      retryBtn.hidden = true;
      setStart('正在加载语音模型…', true);
      setLine('正在加载语音模型（约 94MB，只需第一次）…<br><span class="bad">请先别关页面</span>，进度会显示在这行。');
      prepPromise = (async () => {
        let ok = false;
        let failure = null;
        const unsubscribe = typeof VOICE !== 'undefined' && VOICE && VOICE.onProgress
          ? VOICE.onProgress(p => { if (p && p.state === 'error') failure = p; }) : null;
        try { ok = !!(typeof VOICE !== 'undefined' && VOICE && VOICE.prewarm && await VOICE.prewarm()); } catch (_) { ok = false; }
        if (typeof unsubscribe === 'function') unsubscribe();
        prepPromise = null; prepDone = true; ready = ok;
        if (micBtn) micBtn.disabled = !ok;
        if (ok) {
          retryBtn.hidden = true;
          setMic('', '按住说');
          setStart(START_LABEL, false);
          setLine('✓ <b>语音已就绪</b>。按住下面的 🎤 说一句「报告」，松开就能看到识别结果。');
        } else {
          reloadRequired = !(failure && failure.retryable === true && !failure.requiresReload);
          retryBtn.textContent = reloadRequired ? '重新加载页面' : '重试语音';
          retryBtn.hidden = false;
          setMic('error', '不可用');
          setStart('先不用语音，进局', false);
          setLine(reloadRequired
            ? '<span class="bad">语音初始化失败</span>。需重新加载页面才能再试语音，也可先不用语音进局。'
            : '<span class="bad">语音模型下载失败</span>。可重试语音，也可先不用语音进局。');
        }
        return ok;
      })();
      return prepPromise;
    };
    retryBtn.addEventListener('click', () => {
      if (!open) return;
      if (reloadRequired) { if (typeof location !== 'undefined') location.reload(); return; }
      prep().catch(() => {});
    });

    const close = () => {
      if (!open) return;
      open = false;
      el.classList.add('gone');
      try { document.body.classList.remove('intro-open'); } catch (_) {}
      setTimeout(() => { el.style.display = 'none'; }, 260);
      // 130：关屏时模型通常已经在开屏里下完了；没下完（比如人是按 Esc 跳过的）就接着下，
      //   这样进局后第一次按 🎤 不用再等。prep() 自带去重，重复调用不会再开一趟。
      setTimeout(() => { prep().catch(() => {}); }, 300);
      // 121：开屏关掉之后进部队设置——语音自检过、人就在局里了，先把自己的部队叫顺口，再开打。
      // 173 V1：close 有 open 守卫，整趟装配只会排一次；这里再兜住 open 缺失/抛错的情况，
      //   把阻塞原因留给 initialSetupError() 上给共用线，别让异常被静默吞掉。
      setTimeout(() => {
        try {
          if (!unitSetup || typeof unitSetup.open !== 'function') {
            setupError = setupError || '起名屏未装配（unitSetup.open 不可用）';
            return;
          }
          unitSetup.open();
        } catch (e) {
          setupError = '起名屏打开异常：' + String((e && e.message) || e);
        }
      }, 240);
    };

    // 同一个标签页里只显示一次：点「再来一局」是整页重载，不该把开屏再甩一遍。
    //   但预热照旧——重载后引擎要重新实例化，不预热的话第一次按 🎤 又变回 6 秒。
    if (seen) {
      open = false;
      el.style.display = 'none';
      try { document.body.classList.remove('intro-open'); } catch (_) {}
      setTimeout(() => { prep().catch(() => {}); }, 800);
      return {
        isOpen: () => false, close() { }, speech() { }, status() { }, download() { }, note() { },
        hearing() { },
        requiresInitialSetup: () => false,
        initialSetupError: () => null,
      };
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
    //   而玩家读这几条说明要十几秒，正好够下完。省流量/2G 不自动下——94MB 不该偷跑别人的流量；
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
      // “按住说”自身支持 Enter。不要让同一次试麦按键顺带点击下一步或重试。
      if (ev.key === 'Enter' && ev.target !== micBtn && ev.target !== retryBtn && ev.target !== startBtn) {
        if (startBtn && startBtn.click) startBtn.click();
      }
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
      // 173 V1 与共用线 G1 的约定：本次装配是否必须走首次开屏+起名。
      //   首次为 true、同标签重开为 false，生命周期内固定不变（关屏、进起名都不改）。
      requiresInitialSetup: () => initial,
      // 只读的阻塞原因：正常为 null；起名屏未装配或 open() 抛错时给出可定位的文本。
      //   G1 用它决定是否走兜底，避免空等一个永远不会出现的起名屏。
      initialSetupError: () => setupError,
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
        if (p.state === 'loading') { setLine('正在准备语音识别引擎（约 12MB）…'); return; }
        if (p.state !== 'downloading') return;
        // 这里的 MB 只算模型文件（引擎 12MB 是另一段、已加载完），所以分母写 82 不是 94，
        //   否则数字停在 82 不动，看着像卡死。82 = paraformer 81.8 + 词表 0.1（换模型同步改）。
        setLine(`正在下载语音模型 <b>${((p.loaded || 0) / 1e6).toFixed(1)} MB</b> / 约 82 MB（引擎已加载）　第一次才要下`);
      },
    };
  }
  return {
    // main.js 只写一行 INTROWIRE.attach({ unitSetup })
    attach(dep) { return wireIntro(dep || {}); },
  };
})();

