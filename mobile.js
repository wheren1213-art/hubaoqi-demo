// mobile.js — 手机端适配（2026-12-02 123）
//
// 只做四件事：认出这是不是手机、把画面铺满并按手机重排、把触摸换成摇杆、把话筒接到同一条语音入口。
// 一条规则都不在这里判：
//   · 摇杆走 SIM.driveStep（速度/地形/转身/突围全在 sim 里，这里只给方向）
//   · 按住说话走 main.js 导出的 PTT（与桌面 🎤、Ctrl 同一个 press/release）
//   · 短令范围读的是 UI.viewTiles()，画面变大它自己变大——123 轮上司拍板"跟着画面走"
//
// 识别规则（自动，可按 ?ui=mobile / ?ui=desktop 覆盖）：
//   粗指针（手机/平板）＋（移动 UA 或短边 ≤900）＝ 手机版。
//   只判 UA 会把"改了 UA 的桌面浏览器"和"平板"判错；只判粗指针会把带触屏的笔记本判错。
//   两个条件同时成立才走手机版，判错的代价是布局不对而不是玩不了（右上还有「电脑版」可切）。
(() => {
  const $ = id => document.getElementById(id);
  // 不用 URLSearchParams：`load_demo.js` 的 vm 沙箱里没有这个构造器，而本文件会被一起打包
  //   进测试（57 套里有二十几套要加载 ui/main）。顶层的任何一次"浏览器有、node 没有"的调用
  //   都会让整套测试在 boot 阶段就崩——123 第一版就是这么红了 7 套（`window is not defined`）。
  function param(name) {
    const s = String((typeof location !== 'undefined' && location.search) || '').replace(/^\?/, '');
    for (const kv of s.split('&')) {
      const i = kv.indexOf('=');
      if (i > 0 && decodeURIComponent(kv.slice(0, i)) === name) return decodeURIComponent(kv.slice(i + 1));
    }
    return null;
  }
  const force = param('ui');

  // 没有 window 就不是浏览器（`load_demo.js` 的 vm 沙箱只造 document）。这条必须放在最前面：
  //   下面任何一处 `window.xxx` 在 node 里都是 ReferenceError，而 packages 里二十几套会加载本文件。
  if (typeof window === 'undefined') return;
  const nav = (typeof navigator !== 'undefined' && navigator) || {};
  const win = window;
  const coarse = !!(win.matchMedia && win.matchMedia('(pointer:coarse)').matches);
  const multiTouch = (nav.maxTouchPoints || 0) > 1;
  const uaMobile = /Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(nav.userAgent || '');
  const scr = win.screen || {};
  const sw = scr.width || 1280;
  const sh = scr.height || 800;
  const shortSide = Math.min(sw, sh);
  const auto = (coarse || multiTouch) && (uaMobile || shortSide <= 900);
  const isMobile = force === 'mobile' ? true : force === 'desktop' ? false : auto;

  if (!isMobile) return;

  const body = document.body;
  const canvas = $('map');
  if (!canvas || !window.UI || !window.SIM) return;   // 资产没加载完就什么都不做

  body.classList.add('is-mobile');
  // 每格只有约 19.5 屏幕像素：兵簇名字与选中数字按桌面的 9.5px 画会糊成一片。
  //   只放大标注，兵身与态势条不动——那些是规则的可视化，比例变了就读不懂了。
  try { UI.setLabelScale(1.35); } catch (_) {}

  // ── 横屏门 ─────────────────────────────────────────────────────────
  // 竖屏不排版，直接挡一块"请横转"。理由：竖屏横向只剩十几格，连视距圆都装不下，
  //   而"一屏 20 格高"是主将视野这条规则的下限，竖屏做不出来，只能要求转屏。
  let portrait = window.innerHeight > window.innerWidth;
  function checkOrient() {
    portrait = window.innerHeight > window.innerWidth;
    body.classList.toggle('portrait', portrait);
    if (!portrait) requestAnimationFrame(fit);
  }

  // ── 画布铺满 ───────────────────────────────────────────────────────
  // 高度方向仍锁 20 格（UI 里的 VIEW_TILES），所以倍率随屏幕高度变、宽度随屏幕长出去。
  //   dpr 封顶 2：手机 3x 屏按 3 倍建画布（844×390 → 2532×1170，近 300 万像素），
  //   像素风每帧重画 300 万像素在中端机上会掉到 20fps 以下，2 倍肉眼几乎无差。
  function fit() {
    if (portrait) return;
    const w = document.documentElement.clientWidth || window.innerWidth;
    const h = document.documentElement.clientHeight || window.innerHeight;
    if (w < 2 || h < 2) return;
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    try { UI.layout(w, h, Math.min(window.devicePixelRatio || 1, 2)); } catch (_) {}
  }

  // ── 摇杆（左下）：推住走，松手停 ──────────────────────────────────
  // 手感的关键不在"给了方向"，而在"多久重设一次目标"：
  //   太勤（每帧）＝每帧一次 A*，手机扛不住；
  //   太懒（>0.4 秒）＝松手滑一段、拐弯有滞后。
  //   170ms 与 0.18 秒的 UI 节流同量级，主将 3 格/秒时一次重设走约 0.5 格，衔接看不出断点。
  const zone = $('joyZone'), base = $('joyBase'), knob = $('joyKnob');
  const R = 40;              // 摇杆最大位移（CSS 像素）：126 盘面缩到 112，位移跟着收，否则摇杆头会甩出盘外
  const DEAD = 0.22;         // 死区：手指轻微抖动不该让全队起步
  let act = false, vx = 0, vy = 0, ox = 0, oy = 0, lastPush = 0;

  function setKnob(px, py) {
    if (knob) knob.style.transform = `translate(${px.toFixed(1)}px,${py.toFixed(1)}px)`;
  }
  function readDir(ev) {
    const t = (ev.touches && ev.touches[0]) || ev;
    let dx = (t.clientX || 0) - ox, dy = (t.clientY || 0) - oy;
    const len = Math.hypot(dx, dy) || 1;
    const cl = Math.min(len, R);
    setKnob(dx / len * cl, dy / len * cl);
    let nx = dx / R, ny = dy / R;
    const n = Math.hypot(nx, ny);
    if (n < DEAD) { vx = 0; vy = 0; return; }
    // 归一化：斜推不该比正推快（否则玩家一律斜着走）
    vx = nx / n; vy = ny / n;
  }
  function pump(force) {
    if (!act) return;
    // 124：冲锋中摇杆只**微调航向**，不再重新下令——
    //   否则推一下摇杆就等于把冲锋令换成普通移动，冲锋会被自己踩掉。
    if (SIM.chargeState && SIM.chargeState()) { SIM.chargeSteer(vx, vy); return; }
    const u = SIM.commander;
    if (!u || u.hp <= 0 || u.isRouted) return;
    const now = performance.now();
    if (!force && now - lastPush < 170) return;
    lastPush = now;
    if (!vx && !vy) return;
    // 走不动（河岸、墙、人堆）时不报错也不重算：把下一次重设推迟 260ms，
    //   手指还按着但前面真过不去，每 170ms 跑一次 A* 是纯浪费。
    if (!SIM.driveStep(u, vx, vy)) lastPush = now + 260;
  }
  function stopDrive() {
    act = false; vx = 0; vy = 0;
    if (zone) zone.classList.remove('pressing');
    setKnob(0, 0);
    // 124：冲锋不因松手而停（它是技能，不是摇杆），松手只是不再改方向。
    if (SIM.chargeState && SIM.chargeState()) return;
    const u = SIM.commander;
    if (u) { try { SIM.driveStop(u); } catch (_) {} }
  }
  if (zone) {
    zone.addEventListener('pointerdown', ev => {
      const b = base ? base.getBoundingClientRect() : zone.getBoundingClientRect();
      // 手指不一定按在正中心：以摇杆盘中心为原点，按下去那一刻就开始指方向，
      //   不必先"把手指放到中心再推"（那在手机上很别扭）。
      ox = b.left + b.width / 2; oy = b.top + b.height / 2;
      act = true;
      zone.classList.add('pressing');   // 126：只有推着的时候才亮，闲置时是一圈淡边
      try { zone.setPointerCapture(ev.pointerId); } catch (_) {}
      readDir(ev); pump(true);
      ev.preventDefault();
    }, { passive: false });
    zone.addEventListener('pointermove', ev => {
      if (!act) return;
      readDir(ev); pump(true);
      ev.preventDefault();
    }, { passive: false });
    const end = ev => { if (act) { stopDrive(); if (ev && ev.preventDefault) ev.preventDefault(); } };
    zone.addEventListener('pointerup', end);
    zone.addEventListener('pointercancel', end);
    zone.addEventListener('pointerleave', ev => {
      // 手指滑出摇杆区不该停：王者荣耀里手滑出去角色还在走（只要玻璃还认这个触点）。
      //   这里用 pointer capture 已经把事件锁在本元素上，leave 只发生在"真的抬起"之后。
      if (ev && ev.pointerType === 'mouse' && ev.buttons === 0) end(ev);
    });
  }
  // 一直推着也要持续走：rAF 里节流调用，不另起 setInterval（省一个定时器）
  (function driveLoop() {
    if (act) pump(false);
    requestAnimationFrame(driveLoop);
  })();

  // ── 按住说话（右下）──────────────────────────────────────────────
  // 不自己实现录音：main.js 的 press/release 已经处理了"权限回来时手已松"、
  //   PTT 与副将播报互斥、松手后 3 秒兜底放开麦克风。这里只做按钮到手指的映射。
  const mic = $('mMic');
  if (mic) {
    const press = ev => {
      if (ev && ev.preventDefault) ev.preventDefault();
      mic.classList.add('on');
      if (window.PTT) { try { window.PTT.press(ev); } catch (_) {} }
    };
    const release = ev => {
      mic.classList.remove('on');
      if (window.PTT) { try { window.PTT.release(ev); } catch (_) {} }
    };
    mic.addEventListener('pointerdown', press, { passive: false });
    mic.addEventListener('pointerup', release);
    mic.addEventListener('pointercancel', release);
    mic.addEventListener('pointerleave', release);
  }

  // ── 主将状态技能键（124）：冲锋 / 领军 / 坚守–出击 / 戒备 ─────────────
  // 手机上**没有选中概念**，所以这几个键的作用对象与桌面不同，各自说清楚：
  //   冲锋＝主将队自己（124 拍板：按键控制主将队，语音命令下属部队）；
  //   领军＝一个开关，管 25 格内的部队；坚守–出击＝只管领军部队的姿态；
  //   戒备＝全军（没有选中，就按"全军"下，与"全军戒备"同口径）。
  const btnCharge = $('mCharge'), btnFollow = $('mFollow'), btnStance = $('mStance'),
        btnPosture = $('mPosture');
  function paintSkills() {
    if (btnFollow && SIM.followState) {
      const st = SIM.followState();
      btnFollow.classList.toggle('selected', !!st.on);
      btnFollow.textContent = st.on ? (st.count ? `领军 ${st.count}` : '领军中') : '领军';
    }
    if (btnCharge && SIM.chargeState) {
      const st = SIM.chargeState();
      btnCharge.classList.toggle('selected', !!st);
      btnCharge.textContent = st ? `冲 ${st.run}/${st.max}` : '冲锋';
    }
    if (btnPosture && SIM.postureState) {
      const p = SIM.postureState();
      btnPosture.classList.toggle('selected', p === 'sortie');
      btnPosture.textContent = p === 'sortie' ? '出击' : '坚守';
    }
    if (btnStance) {
      const live = SIM.units.filter(u => u.hp > 0 && !u.isRouted);
      const on = live.length > 0 && live.every(u => u.stance === 'FORMED');
      btnStance.classList.toggle('selected', on);
      btnStance.textContent = on ? '收队' : '戒备';
      // 已发现敌军那一波收不了队：置灰，不做"点了没反应"的假按钮（与桌面同一条判据）
      const sealed = on && live.every(u => u.meet === '已发现');
      btnStance.disabled = !!sealed;
    }
  }
  function allLive(){ return SIM.units.filter(u => u.hp > 0 && !u.isRouted); }
  if (btnFollow) btnFollow.addEventListener('click', ev => {
    ev.preventDefault();
    // 161：与桌面同一个入口——按下是"跟我走"，不是把开关取反（理由见 sim.followPress）
    if (SIM.followPress) SIM.followPress();
    else if (SIM.followToggle) SIM.followToggle(!(SIM.followState && SIM.followState().on));
    paintSkills();
  });
  if (btnPosture) btnPosture.addEventListener('click', ev => {
    ev.preventDefault();
    if (SIM.setPosture && SIM.postureState) SIM.setPosture(SIM.postureState() === 'sortie' ? 'hold' : 'sortie');
    paintSkills();
  });
  if (btnStance) btnStance.addEventListener('click', ev => {
    ev.preventDefault();
    const live = allLive();
    if (!live.length) return;
    if (live.every(u => u.stance === 'FORMED')) SIM.stanceUnitsOff(live);
    else SIM.stanceUnitsOn(live);
    paintSkills();
  });
  if (btnCharge) {
    let aiming = false;
    // 方向＝主将→手指。与桌面同一条规则（UI.aimMove 一处定义），这里只把手指映射过去。
    const move = ev => {
      if (!aiming) return;
      ev.preventDefault();
      UI.aimMove(ev.clientX, ev.clientY);
    };
    const up = ev => {
      if (!aiming) return;
      aiming = false;
      btnCharge.classList.remove('aiming');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      UI.aimRelease();
      paintSkills();
    };
    btnCharge.addEventListener('pointerdown', ev => {
      ev.preventDefault();
      if (!UI.aimBegin) return;
      // 冲锋中再按一次＝收住
      if (SIM.chargeState && SIM.chargeState()) {
        if (SIM.chargeStop) SIM.chargeStop(SIM.commander, '收住冲锋');
        paintSkills();
        return;
      }
      aiming = true;
      btnCharge.classList.add('aiming');
      try { btnCharge.setPointerCapture(ev.pointerId); } catch (_) {}
      UI.aimBegin();
      window.addEventListener('pointermove', move, { passive: false });
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    }, { passive: false });
  }

  // ── 右上角：全屏（126）──────────────────────────────────────────────
  // 手机横屏仍然顶着浏览器的地址栏和工具栏（约占 60~90px，等于少看三四格）。安卓与桌面浏览器
  //   有 Fullscreen API，点一下就是真满屏；进全屏之后才可能锁得住横屏。iPhone 的 Safari 不给
  //   元素全屏（只有 iPad 给）——这种机器上按钮根本不出现，不做"点了没反应"的死键；
  //   iPhone 的满屏走另一条路：分享 → 添加到主屏幕（index.html 里那两行 apple meta）。
  const fullBtn = $('mFull'), tools = $('mTools');
  // 160 U4：手机的 .topline 被 CSS 隐藏，桌面那个「系统」按钮没有入口；
  //   这里转发到同一个按钮，系统面板/改名窗口沿用桌面那套，不另做一份。
  const sysBtnM = $('mSys');
  if (sysBtnM && tools) {
    tools.classList.add('on');            // 没有 Fullscreen API 的机器也要看得见系统入口
    sysBtnM.addEventListener('click', ev => {
      ev.preventDefault();
      const real = document.getElementById('sysBtn');
      if (real) real.click();
    });
  }
  const fullEl = () => document.fullscreenElement || document.webkitFullscreenElement || null;
  const canFull = !!(document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen);
  function paintFull() {
    if (!fullBtn) return;
    const on = !!fullEl();
    fullBtn.classList.toggle('on', on);
    fullBtn.textContent = on ? '⤡' : '⛶';
    fullBtn.title = on ? '退出全屏' : '全屏（横屏下没有地址栏）';
  }
  if (fullBtn && tools && canFull) {
    tools.classList.add('on');
    fullBtn.addEventListener('click', ev => {
      ev.preventDefault();
      const el = document.documentElement;
      try {
        if (fullEl()) {
          (document.exitFullscreen || document.webkitExitFullscreen || function () {}).call(document);
        } else {
          const p = (el.requestFullscreen || el.webkitRequestFullscreen).call(el, { navigationUI: 'hide' });
          if (p && p.then) p.then(() => {
            try {
              if (screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(() => {});
            } catch (_) {}
          }).catch(() => {});
        }
      } catch (_) {}
      // 尺寸变化有延迟：全屏动画结束后再量一次，否则画布仍是旧视口大小
      setTimeout(() => { paintFull(); fit(); }, 260);
    });
    document.addEventListener('fullscreenchange', () => { paintFull(); fit(); });
    document.addEventListener('webkitfullscreenchange', () => { paintFull(); fit(); });
    paintFull();
  }

  // 「电脑版」入口（126 从右上角挪到开屏卡片底部）：平板上接了键鼠、或设备判错时用
  const introDesk = $('introDesk');
  if (introDesk) introDesk.addEventListener('click', ev => {
    ev.preventDefault();
    const u = new URL(location.href);
    u.searchParams.set('ui', 'desktop');
    location.href = u.toString();
  });

  // ── 主将状态（左上）：兵力 / 士气 ────────────────────────────────
  // 右栏在手机上是隐藏的，玩家必须还能知道"主将还剩多少、士气还够不够"。
  //   只做两条条子 + 一行字，不做部队列表：列表在手机横屏里会把地图压到一半。
  const hpFill = $('mHpFill'), moFill = $('mMoFill'), hpTxt = $('mHpTxt'), nameEl = $('mName');
  const MORALE_MAX = (SIM.MORALE && SIM.MORALE.MAX) || 100;
  function hud() {
    const u = SIM.commander;
    if (!u) return;
    const hp = Math.max(0, Math.min(1, u.hp / (u.maxHp || 1)));
    const mo = Math.max(0, Math.min(1, u.morale / MORALE_MAX));
    if (hpFill) hpFill.style.width = (hp * 100).toFixed(1) + '%';
    if (moFill) moFill.style.width = (mo * 100).toFixed(1) + '%';
    if (hpTxt) hpTxt.textContent = Math.round(u.hp) + ' / ' + Math.round(u.maxHp || 0);
    if (nameEl) nameEl.textContent = (u.hp>0?'直控 · ':'本部 · ')+(u.name || '主将');
    if (body) body.classList.toggle('m-routed', u.hp <= 0 || !!u.isRouted);
  }
  setInterval(hud, 250);
  // 124：技能键的外观（跟随中/冲锋中/戒备中）跟着规则层走，250ms 一次够用
  setInterval(paintSkills, 250);

  // ── 输入框把页面放大之后怎么退回去（141）─────────────────────────
  // iOS Safari 对 font-size <16px 的输入框，一聚焦就把整页放大（约 1.3 倍），失焦**不退回**；
  //   而 body 原来是 touch-action:none，双指也缩不回来——就是"显示范围回不来、也不能缩放"。
  //   字号已在 index.html 的 @media(pointer:coarse) 抬到 16px，正常不再触发；这条是兜底：
  //   万一已经被放大，失焦时把 viewport 重设一次，浏览器才会按 initial-scale 重新排版。
  //   只改 CSS 值不够（缩放状态不跟着变），必须让 meta 先变成 maximum-scale=1 再改回来。
  function resetZoom() {
    const vp = document.querySelector('meta[name="viewport"]');
    const base = 'width=device-width,initial-scale=1,viewport-fit=cover';
    const sc = (window.visualViewport && window.visualViewport.scale) || 1;
    if (vp && sc > 1.01) {
      vp.setAttribute('content', base + ',maximum-scale=1');
      // 隔两帧再改回：同一帧改两次，Safari 定位不到布局变化，会当成没改。
      requestAnimationFrame(() => requestAnimationFrame(() => vp.setAttribute('content', base)));
    }
    // 放大后浏览器常把输入框顶到屏幕上方，收键盘就停在半截——回原点。
    try { window.scrollTo(0, 0); } catch (_) {}
    checkOrient();
    fit();
  }
  document.addEventListener('focusout', ev => {
    const t = ev.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) setTimeout(resetZoom, 90);
  }, true);

  // ── 尺寸与方向 ───────────────────────────────────────────────────
  let resizeT = 0;
  function onResize() {
    if (resizeT) clearTimeout(resizeT);
    resizeT = setTimeout(() => { checkOrient(); fit(); }, 120);
  }
  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', onResize);
  if (window.visualViewport) window.visualViewport.addEventListener('resize', onResize);

  checkOrient();
  fit();
  hud();

  // 调试口：验收与排查读它，别去扒全局变量
  window.MOBILE = {
    isMobile: true,
    portrait: () => portrait,
    fit,
    get dir() { return { x: vx, y: vy }; },
    get pressing() { return act; },
    resetZoom,
  };
})();
