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

    VOICE.onText(({ text, empty }) => {
      // 识别回来 = 麦克风这一趟用完了 → 放开语音层（内部再留 250ms 回声尾巴）。
      //   放在这里而不是松手时：松手到识别返回之间，声音仍会被录进去。
      try { if (SPEECH) SPEECH.setMic(false); } catch (_) { }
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
      if (empty || !said) { UI.voiceNote('没听清，再说一次（或直接打字）。'); UI.echo('没听清，再说一次（或直接打字）。'); return; }
      // 144：兵种词同音收紧（工兵→弓兵、枪柄堆→枪兵队）。放在显示和执行**之前**，
      //   玩家看到的原话和他要说的那一队一致；b 层的 cmdNorm 里同一套还会再走一遍（幂等）。
      text = said;
      UI.voiceSaid(text);            // 129：手机上右栏是隐藏的，识别到的原文只能走语音窗
      UI.echo(`🎤 ${text}`);
      CMD.submit(text, { source: 'voice' });   // 与手动输入同一入口，但来源带下去：134 起主将队不听语音
    });
    // 134：边说边显示。这一路**只给界面看**，不进命令层——半句话拿去下令等于替玩家改口。
    VOICE.onPartial(({ text }) => {
      if (INTRO && INTRO.isOpen()) { INTRO.hearing(text); return; }
      UI.voiceHearing(text);
    });
    VOICE.onStatus(({ state, detail }) => {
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
    let pressed = false, starting = false;
    const press = async ev => {
      if (ev && ev.preventDefault) ev.preventDefault();
      pressed = true;
      // PTT 与语音播报互斥（ADJUTANT.md §7，硬约束不是优化）：
      //   不掐断的话，麦克风会把副将自己的话录进去，识别成一条新命令，再念再录 → 死循环。
      //   掐断的内容由语音层记进 cut 日志并转屏（半句话不许只活在扬声器里）。
      try { if (SPEECH) SPEECH.setMic(true); } catch (_) { }
      if (starting) return;
      starting = true;
      try {
        if (VOICE.status() !== 'listening') {
          const ok = await VOICE.start();
          // 130：按下去没反应是这一轮被投诉的第一条。start() 失败时这里是**静默 return**，
          //   只有 setVoiceState 改了右下角按钮的颜色——手机上那个按钮还被开屏盖着，
          //   等于什么都没发生。所以每一处早退都要回一句人话。
          if (!ok) {
            const why = VOICE.lastError && VOICE.lastError();
            if (INTRO && INTRO.isOpen()) INTRO.note(why && why.message ? why.message : '麦克风没打开（上一句还在识别，或权限被拒），再试一次。');
            return;
          }
        }
        if (!pressed) {
          UI.setVoiceState(VOICE.status(), { hint: '麦克风刚就绪，再按住说一次' });
          if (INTRO && INTRO.isOpen()) INTRO.note('麦克风已经打开了（第一次要等权限弹框）。再按住 🎤 说一次。');
          return;
        }
        VOICE.hold(true);
      } finally { starting = false; }
    };
    const release = () => {
      pressed = false;
      // 102：**无条件松手**。以前判 `VOICE.isRecording()`，而它在首个音频块到达前是 false
      //   （4096 样本 ≈ 256ms 一块）——任何短于 256ms 的点按都会把 held=true 留在语音层，
      //   随后一直录到 15 秒上限，松手以后说的话照样被当成军令执行（审查实测）。
      //   hold(false) 在没在收的时候只是把 held 放掉，不会误发识别。
      VOICE.hold(false);
      // 释放麦克风要等**识别返回**之后（见 onText），不是松手就解——上传那 1 秒里
      //   副将若开口，声音仍在录音尾巴里。这里只挂一个兜底：识别始终没回来也得解开，
      //   否则这一局副将永远哑掉。
      setTimeout(() => {
        try {
          if (SPEECH && SPEECH.__micOn && SPEECH.__micOn()) SPEECH.setMic(false);
        } catch (_) { }
      }, 3000);
    };

    // 123：手机端右下那个话筒接到**同一个** press/release。
    //   不能各录各的：麦克风权限、PTT 与副将播报互斥、"权限回来时手已松"的兜底、
    //   松手 3 秒放开麦克风，全在这两个函数里，抄一份出去就是两套行为。
    //   装配层负责把这一对露出去，mobile.js 只管把手指映射成 press/release。

    btn.addEventListener('pointerdown', press);
    btn.addEventListener('pointerup', release);
    btn.addEventListener('pointerleave', release);
    btn.addEventListener('pointercancel', release);
    // 键盘/读屏可达：空格按下即开始、松开即结束
    btn.addEventListener('keydown', ev => { if (ev.key === ' ' || ev.key === 'Enter') press(ev); });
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
    window.addEventListener('blur', () => { if (ctrlHeld) { ctrlHeld = false; release(); } });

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
          const msg = '识别引擎已在运行，语音词表这次不更新；改名对下令立即生效。';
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
