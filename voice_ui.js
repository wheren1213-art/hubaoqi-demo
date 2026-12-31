// voice_ui.js — 语音的界面（语音窗 / 🎤 按钮外观 / 模型下载进度）
//
// 为什么从 ui.js 搬出来（2026-12-06 拆分，BUILD 144 之后）：
//   语音这条线每改一次，都要在 2740 行的 ui.js 里翻 186 行找那几段；而 ui.js 又是界面线的主战场。
//   两条线共写一个文件，谁先提交谁赢，另一条的 diff 必撞。搬出来之后：
//     语音线只碰 voice.js / asr/ / voice_ui.js / voice_wire.js；
//     界面线只碰 ui.js / style.css / index.html 的界面段。
//
// 边界（硬约束，改这个文件时不许破坏）：
//   · **只画**：不判断语音能不能用、不调识别服务、不认识 SIM——那是 voice.js（a 层）与装配层的事。
//   · **不认识命令**：语音窗显示的回执来自 CMD.getLog()，本文件只按 status 上色，不解释命令。
//   · 外部一律从 `UI.voiceXxx` / `UI.setVoiceState` 进来；ui.js 里保留同名转发，
//     main.js / mobile.js / 测试的调用**一行不改**。
//
// 依赖：document。CMD 只用来自查"哪些日志没显示过"（没加载就静默，不抛）。
// 加载顺序：紧跟在 ui.js 之后（index.html 里那一行）。ui.js 只在函数体内调 VOICEUI，
//   顶层不调，所以先后顺序不会造成初始化死锁。
(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const voiceBtnEl = $('voiceBtn');
  const voiceHintEl = $('voiceHint');
  const cmdEchoEl = $('cmdEcho');

  // ── 129：语音窗（手机端左上）：我说了什么 + 系统怎么答 ──────────────────
  // 为什么需要它：手机上右栏整个隐藏，`echo()` 写的 #cmdEcho 一个像素都看不见。
  //   以前玩家按住说一句话，界面上唯一的反应是话筒变个颜色——认出来的字、认没认对、
  //   要不要补一句，全靠猜。mToast 接的是战报（`show()`），也不能拿来顶命令回执。
  //
  // 数据来源刻意取**命令日志**而不是 echo 文本：日志每条带 status
  //   （✅执行／❌未执行／❓追问），一句话到底执行没执行是它说了算；
  //   echo 里只有句子，要判"执行没执行"得反过来从话里猜，那正是这套日志当初想消灭的事。
  //   唯一的例外是「没听清」这类压根没进日志的提示，由 main.js 调 voiceNote 递进来。
  //
  // 桌面另有回执和军令簿。保留语音、故障、待答提示，避免重复堆叠文字成功回执。
  const mVoiceEl = $('mVoice');
  const mVoiceStateEl = $('mVoiceState');
  let mVoiceList = null, mVoiceHideT = 0, mVoicePin = false, mVoiceSeen = 0;
  // 129：最近一次语音状态。下载进度与录音状态抢同一行，得有个先来后到——
  //   玩家按住说话时那一行必须写"录音中"，不能被"下载模型 78.4/82MB"顶掉。
  let mVoiceLiveState = '';

  const MV_LOG_KIND = {
    EXECUTED: 'ok', PARTIAL: 'ok', QUEUED: 'ok', FAILED: 'fail', UNSUPPORTED: 'fail',
    CANCELLED: 'sys', CLARIFY: 'ask', OFFTOPIC: 'sys'
  };
  const MV_LOG_LABEL = {
    EXECUTED: '✅ 已执行', PARTIAL: '◐ 部分执行', QUEUED: '⏳ 已挂起', FAILED: '❌ 未执行',
    UNSUPPORTED: '🚫 没这功能', CANCELLED: '✖ 已取消', CLARIFY: '❓ 请确认', OFFTOPIC: '⬜ 不是命令'
  };

  function voiceShow() {
    if (!mVoiceEl) return;
    mVoiceEl.classList.add('on');
    if (mVoiceHideT) { clearTimeout(mVoiceHideT); mVoiceHideT = 0; }
    // 追问挂着的时候不许自己淡出：那是"等你回一句话"，收起等于把问题藏了
    mVoiceHideT = setTimeout(() => { mVoiceHideT = 0; if (!mVoicePin) mVoiceEl.classList.remove('on'); }, 8000);
  }
  // 行容器单独建：状态行在 HTML 里（#mVoiceState），裁剪时不能把它一起删掉
  function voiceListEl() {
    if (!mVoiceEl) return null;
    if (!mVoiceList) { mVoiceList = document.createElement('div'); mVoiceList.className = 'mv-list'; mVoiceEl.appendChild(mVoiceList); }
    return mVoiceList;
  }
  function voiceRow(kind, label, text) {
    const list = voiceListEl();
    if (!list || !text) return;
    const row = document.createElement('div'); row.className = 'mv-r ' + kind;
    const k = document.createElement('span'); k.className = 'mv-k'; k.textContent = label;
    const t = document.createElement('span'); t.className = 'mv-t'; t.textContent = text;
    row.appendChild(k); row.appendChild(t);
    list.appendChild(row);
    while (list.children.length > 3) list.removeChild(list.firstChild);
    voiceShow();
  }
  // 识别到的原文
  function voiceSaid(text) { if (text) { voiceHearingEnd(); voiceRow('said', '我说', text); } }
  // 不进命令日志的提示（没听清、语音不可用…）
  function voiceNote(text) { if (text) { voiceHearingEnd(); voiceRow('sys', '系统', text); } }

  // ── 134：边说边显示 ────────────────────────────────────────────────────
  // 为什么要有这一行：识别完才出字，玩家看到"骑兵队撤到北乔"时话已经说完了，
  //   想改口得重说一遍；更糟的是他根本不知道自己被认成了什么。
  //   现在录音期间每 150ms 把"已经认出来的字"写进**同一行**（不追加，否则一句话刷十几行），
  //   松手时这行要么被最终结果顶掉、要么被清掉，由 voiceHearingEnd 收口。
  let hearingRow = null, hearingSpan = null, echoLive = null, echoLiveSpan = null;
  function voiceHearing(text) {
    const t = String(text || '').trim();
    if (!t) return;
    if (!hearingRow || !hearingRow.isConnected) {
      const list = voiceListEl();
      if (!list) return;
      hearingRow = document.createElement('div');
      hearingRow.className = 'mv-r said live';
      const k = document.createElement('span'); k.className = 'mv-k'; k.textContent = '我说';
      hearingSpan = document.createElement('span'); hearingSpan.className = 'mv-t';
      hearingRow.appendChild(k); hearingRow.appendChild(hearingSpan);
      list.appendChild(hearingRow);
      while (list.children.length > 3) list.removeChild(list.firstChild);
    }
    hearingSpan.textContent = t;
    voiceShow();
    // 桌面：同样的字写到 #cmdEcho 的末行（原地改）。桌面没有语音窗，回显区就是唯一的窗口。
    if (!echoLive || !echoLive.isConnected) {
      echoLive = document.createElement('div');
      echoLive.className = 'live';
      echoLive.appendChild(document.createTextNode('🎤 '));
      echoLiveSpan = document.createElement('span');
      echoLive.appendChild(echoLiveSpan);
      if (cmdEchoEl) {
        cmdEchoEl.appendChild(echoLive);
        while (cmdEchoEl.children.length > 4) cmdEchoEl.removeChild(cmdEchoEl.firstChild);
      }
    }
    echoLiveSpan.textContent = t;
  }
  function voiceHearingEnd() {
    if (hearingRow && hearingRow.isConnected) hearingRow.remove();
    hearingRow = null; hearingSpan = null;
    if (echoLive && echoLive.isConnected) echoLive.remove();
    echoLive = null; echoLiveSpan = null;
  }
  // 状态行：录音中／识别中／下载模型。清空时只清文字，已写下的行留着（让玩家还能回看）
  function voiceState(text) {
    if (!mVoiceStateEl) return;
    const t = text || '';
    if (mVoiceStateEl.textContent !== t) mVoiceStateEl.textContent = t;
    if (t) voiceShow();
    else if (!mVoicePin && !mVoiceList?.children?.length) mVoiceEl?.classList.remove('on');
  }
  // 命令日志 → 语音窗。只认**新条目**（n 大于上次见过的），否则开机就把上局的日志倒进来。
  function voiceFromLog(entries) {
    if (!mVoiceEl || !entries || !entries.length) return;
    // 121/129：日志被清空过（`CMD.clearLog()`）之后序号从 1 重来，那时 seen 已经很大，
    //   不重置就再也不显示新条目了——界面上表现为"语音窗卡死不更新"。
    const lastN = entries[entries.length - 1].n || 0;
    if (lastN < mVoiceSeen) mVoiceSeen = 0;
    for (const e of entries) {
      if (!e || !(e.n > mVoiceSeen)) continue;
      mVoiceSeen = e.n;
      // 任何一条**有结论**的命令都意味着"上一句追问已经被接住了"，这时才解除钉住
      const wasPinned = mVoicePin;
      if (e.status !== 'CLARIFY') mVoicePin = false;
      // 真实桌面文字成功回执已有 #cmdEcho 和日志。跟进追问、收起底栏或语音回执仍显示。
      if (!wasPinned && e.source === 'text' && e.status === 'EXECUTED' &&
          mVoiceEl.ownerDocument?.querySelector?.('body:not(.is-mobile):not(.cq-fold) #missionBook')) continue;
      const body = String(e.feedback || e.interp || '').trim();
      voiceRow(MV_LOG_KIND[e.status] || 'sys', MV_LOG_LABEL[e.status] || '系统', body);
      if (e.status === 'CLARIFY') { mVoicePin = true; voiceShow(); }
    }
  }
  // 开机对表：把已经存在的日志当成"看过"，语音窗只显示本局新说的话
  function voiceInitSeen() {
    let last = 0;
    try { const g = (typeof CMD !== 'undefined' && CMD.getLog) ? CMD.getLog() : []; if (g.length) last = g[g.length - 1].n || 0; } catch (_) { }
    mVoiceSeen = last;
  }

  // ── 语音按钮的外观（a 层的状态由装配层转过来，界面只管画） ──
  // 这里不判断语音能不能用、也不调识别服务：那是 a 层与装配的事。
  const VOICE_LABEL = {
    idle: '🎤 按住', unsupported: '🎤 不可用', arming: '🎤 连接中', listening: '🎤 按住',
    recording: '● 松开识别', transcribing: '… 识别中', error: '🎤 重试'
  };
  // 120b：页面内语音模型的下载进度。存在的理由只有一条——94MB 的首次等待必须看得见，
  //   否则界面只有"识别中"三个字，玩家会以为卡死。就绪后把 hint 交回状态机，不在这里留话。
  function setVoiceProgress(p) {
    if (!p) return;
    // 预热结束不会再发一次 idle。还原提示，避免 81.9/82 MB 留在战斗中。
    if (['arming','recording','listening','transcribing','error','unsupported'].includes(mVoiceLiveState)) return;
    if (p.state === 'ready' || p.state === 'error') {
      const hint=p.state==='ready'?'':'语音加载失败，可继续打字，按住话筒可重试。';
      voiceState(hint);
      if(voiceHintEl)voiceHintEl.textContent=hint;
      return;
    }
    // 94MB 的首次下载同样要进语音窗：手机上提示条在页头，页头在手机端是隐藏的，
    //   只写 voiceHint 等于什么都没写（玩家会把"下载模型"当成"卡死"）。
    //   但录音/识别这两件事优先：那是玩家刚做的动作，不能被后台进度顶掉。
    let panel = '';
    if (p.state === 'loading' && p.phase === 'engine') panel = '… 正在加载识别引擎（约 12MB）';
    // 分母写死 82MB 的理由：`p.total` 取自响应头 content-length，而 Pages 对 .onnx 走 br 压缩，
    //   该头报的是压缩后的 74.2MB，比实际解压出来的 81.9MB 小 —— 拿它当分母，进度会冲到 78/74 再回落。
    //   82 = paraformer.onnx 81.8MB + tokens.txt 0.1MB。**换模型必须同步这一处与 intro.js:208。**
    else if (p.state === 'downloading') panel = `… 下载语音模型 ${((p.loaded || 0) / 1e6).toFixed(1)} / 约 82MB`;
    if (panel && mVoiceLiveState !== 'recording' && mVoiceLiveState !== 'transcribing') voiceState(panel);
    if (!voiceHintEl) return;
    if (p.state === 'loading' && p.phase === 'engine') { voiceHintEl.textContent = '正在加载语音识别引擎（约 12MB）…'; return; }
    if (p.state !== 'downloading') return;
    const mb = ((p.loaded || 0) / 1e6).toFixed(1);
    voiceHintEl.textContent = `正在下载语音模型 ${mb} MB / 约 82 MB（第一次用要等一会儿，下完就不再下）`;
  }

  function setVoiceState(state, detail) {
    // 129：先把状态写进语音窗，再管按钮外观——下面第一条是 `if(!voiceBtnEl)return`，
    //   放它后面的话，"桌面端没有语音按钮"这种情形会把语音窗一起跳过去。
    try {
      mVoiceLiveState = state || '';
      let st = '';
      if (state === 'arming') st = '… 正在打开麦克风';
      else if (state === 'recording') st = '● 正在录音…（松手就识别）';
      else if (state === 'transcribing') st = (detail && detail.loading) ? '… 首次使用，正在加载语音模型' : '… 识别中';
      else if (state === 'error') st = '⚠ ' + String((detail && detail.message) || '语音出错').slice(0, 60);
      else if (state === 'unsupported') st = '⚠ 这台设备用不了语音：仍可打字下令';
      voiceState(st);
    } catch (_) { }
    if (!voiceBtnEl) return;
    // 123：手机端右下那个话筒也要跟着变——#voiceBtn 在手机上被 CSS 藏起来了，
    //   只改它的 class 等于没有任何反馈：录音中、识别中、出错全看不见。
    try {
      const mm = document.getElementById('mMic');
      if (mm) {
        mm.classList.remove('arming', 'recording', 'transcribing', 'error');
        if (state === 'arming' || state === 'recording' || state === 'transcribing') mm.classList.add(state);
        else if (state === 'error' || state === 'unsupported') mm.classList.add('error');
      }
    } catch (_) { }
    voiceBtnEl.className = 'action' + (state && state !== 'idle' && state !== 'listening' ? ' ' + state : '') + (state === 'unsupported' ? ' error' : '');
    voiceBtnEl.textContent = VOICE_LABEL[state] || VOICE_LABEL.idle;
    voiceBtnEl.disabled = (state === 'unsupported');
    // 按钮的悬停说明跟着状态走：置灰时还挂着「按住说话」会误导
    voiceBtnEl.title = (state === 'unsupported')
      ? ((detail && detail.message) || '语音不可用（需要本机识别服务）')
      : '按住说话：松开即识别并下令';
    if (voiceHintEl) {
      let h = '';
      if (state === 'unsupported') h = (detail && detail.message) || '浏览器不支持录音（需要麦克风 + 本地 http 打开）。打字下令不受影响。';
      else if (state === 'arming') h = '正在请求麦克风权限…';
      else if (state === 'transcribing') h = (detail && detail.loading)
        ? '首次使用要下载语音模型（约 94MB），下载一次以后走缓存…'
        : '识别中…';
      else if (state === 'error') h = (detail && detail.message) || '语音不可用';
      // idle/listening 的常驻操作提示不在屏幕上显示（与手机端口径一致，🎤 按钮自带说明）；
      // 录音中、识别中、下载模型、不可用这类实时状态照常写入。
      voiceHintEl.textContent = h;
    }
  }

  // ── 151：真机自诊断面板（只有 ?voicedebug=1 才出现）──────────────────────
  // 为什么必须有它：前三轮「实测通过」全是在桌面 + 假麦克风里量的，真机一出问题，
  //   现场是什么样没人知道——帧多长、采样率多少、松手后收了几块、为什么收尾、走了哪条路、
  //   流式与整段各认出什么、解码占了多久，全在 voice.js 的统计里，就是没人看得见。
  //   这个面板把它们摊在屏幕上；再加一个「导出这一句」按钮，把原始录音存成 WAV，
  //   拿到电脑上就能原样复现。默认不开，不影响正常游玩。
  function initVoiceDebug() {
    let on = false;
    try { on = new URLSearchParams(location.search).get('voicedebug') === '1'; } catch (_) { }
    if (!on) return;
    if (typeof VOICE === 'undefined' || !VOICE || typeof VOICE.configure !== 'function') return;
    try { VOICE.configure({ debug: true }); } catch (_) { return; }

    const box = document.createElement('div');
    box.id = 'voiceDebugPanel';
    box.style.cssText = 'position:fixed;left:6px;bottom:6px;z-index:99999;max-width:min(94vw,560px);'
      + 'background:rgba(10,14,12,.93);color:#dfe6d6;border:1px solid #7d8a6a;border-radius:6px;'
      + 'padding:6px 8px;font:11px/1.5 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;'
      + '-webkit-user-select:text;user-select:text;pointer-events:auto;';
    const text = document.createTextNode('语音诊断已开（?voicedebug=1）。按住说一句，这里会显示这一句的现场数据。');
    box.appendChild(text);
    const btn = document.createElement('button');
    btn.textContent = '导出这一句的录音（WAV）';
    btn.style.cssText = 'margin-top:5px;font:inherit;padding:3px 8px;background:#2f3a33;color:#eae6d1;'
      + 'border:1px solid #7d8a6a;border-radius:4px;';
    btn.addEventListener('click', () => {
      const raw = VOICE.debugAudio && VOICE.debugAudio();
      if (!raw || !raw.length) { text.nodeValue = '还没有录音：先按住说一句，再点导出。'; return; }
      const d = VOICE.debug() || {};
      const rate = d.rate || 16000, n = raw.length;
      const buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
      const str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
      str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
      v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
      str(36, 'data'); v.setUint32(40, n * 2, true);
      let off = 44;
      for (let i = 0; i < n; i++) {
        const x = Math.max(-1, Math.min(1, raw[i]));
        v.setInt16(off, x < 0 ? x * 0x8000 : x * 0x7fff, true);
        off += 2;
      }
      const a = document.createElement('a');
      const url = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
      a.href = url;
      a.download = 'voice_last_' + rate + 'Hz.wav';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    });
    box.appendChild(document.createElement('br'));
    box.appendChild(btn);
    document.body.appendChild(box);

    let lastKey = '';
    const render = () => {
      const d = VOICE.debug && VOICE.debug();
      if (!d || !d.tFinalize) return;
      const key = [d.tFinalize, d.frames, d.textFinal, d.path].join('|');
      if (key === lastKey) return;
      lastKey = key;
      const frameMs = d.frameLens && d.frameLens.length ? Math.round(d.frameLens[0] / (d.rate || 16000) * 1000) : 0;
      const lines = [
        '帧 ' + (d.frameLens && d.frameLens[0]) + ' 样本 @ ' + d.rate + 'Hz（' + frameMs + 'ms/帧）  共 ' + d.frames + ' 帧',
        '松手后收 ' + d.tailFrames + ' 帧 / ' + Math.round(d.tailMs || 0) + 'ms  收尾原因 ' + (d.reason || '?') + '  原始音频 ' + d.rawMs + 'ms',
        '路径 ' + (d.path || '?') + (d.liveBail ? '（流式因解码过慢被停：' + d.liveBail.costMs + 'ms / 帧长 ' + d.liveBail.frameMs + 'ms）' : ''),
        '流式「' + (d.textStream || '') + '」',
        '整段「' + (d.textWhole || '') + '」',
        '交付「' + (d.textFinal || '') + '」',
        '解码 ' + (d.decodeCalls || 0) + ' 次  累计 ' + Math.round(d.decodeMs || 0) + 'ms  单次最大 ' + Math.round(d.decodeMaxMs || 0) + 'ms',
        '麦克风约束 ' + (() => {
          const c = (VOICE.options && VOICE.options().micConstraints) || {};
          return '降噪' + (c.noiseSuppression ? '开' : '关') + ' 自动增益' + (c.autoGainControl ? '开' : '关') + ' 回声消除' + (c.echoCancellation ? '开' : '关');
        })(),
      ];
      text.nodeValue = lines.join('\n');
    };
    setInterval(render, 400);
  }

  globalThis.VOICEUI = {
    // 语音窗
    said: voiceSaid, note: voiceNote, state: voiceState,
    hearing: voiceHearing, hearingEnd: voiceHearingEnd,
    fromLog: voiceFromLog, initSeen: voiceInitSeen,
    // 追问钉住：ui.js 的 ask/clearAsk 写它（追问挂着时语音窗不许自己淡出）
    pin: v => { mVoicePin = !!v; },
    // 按钮与进度
    setState: setVoiceState, setProgress: setVoiceProgress,
    // 151：真机自诊断（?voicedebug=1）
    debugPanel: initVoiceDebug,
  };
  if (document.body) initVoiceDebug();
  else document.addEventListener('DOMContentLoaded', initVoiceDebug);
})();
