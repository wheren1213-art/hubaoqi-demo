// ui.js — 界面层（画布渲染 / 部队列表 / 鼠标与按钮 / 文字输入框 / 命令日志面板）
// 约定：UI 可以读 SIM 的任何状态，但 SIM 永远不反向调用 UI。
// 执行命令后统一走 flush()（把模拟层攒的播报写到状态栏）+ refresh()（重绘列表/详情/地图）。
// 依赖加载顺序：sim.js → command.js → 本文件（输入框直接调全局 CMD）→ main.js。
(() => {
  const S=SIM;
  const canvas=document.getElementById('map');
  const ctx=canvas.getContext('2d');
  const land=globalThis.HBQ_TERRAIN?.create(S,{
    mobile:typeof matchMedia==='function'&&matchMedia('(pointer: coarse)').matches
  })||null;
  const ink=globalThis.HBQ_INK;
  let sceneryDirty=true, lastInk=false, lastWater=-1;
  ctx.imageSmoothingEnabled=false;
  const statusText=document.getElementById('statusText');
  const info=document.getElementById('selectedInfo');
  const warInfo=document.getElementById('warInfo');
  const unitList=document.getElementById('unitList');
  const cmdInput=document.getElementById('cmdInput');
  const cmdButton=document.getElementById('cmdButton');
  const cmdEchoEl=document.getElementById('cmdEcho');
  const cmdBox=document.getElementById('textCmdBox');
  const cmdLogListEl=document.getElementById('cmdLogList');
  const cmdLogStatsEl=document.getElementById('cmdLogStats');
  const cmdLogBoxEl=document.getElementById('cmdLogBox');
  const CMD_PLACEHOLDER=cmdInput.placeholder||'';

  // ── 地形底色（2026-10-28 ㊵ 起，㊹ 柔化）──────────────────────────
  // 目标：拼起来像连续地面，既不能有格线，也不能有"一格一色块"的台阶。
  // 演进：
  //   ㊵ 逐格独立扰动 → 一格一个色块，缩小后马赛克比格线更显眼；
  //   ㊶ 改成 3×3 共用一档、幅度 ±2.5 → 马赛克没了，但 60px 的块边界成了新的台阶；
  //   ㊹（本版）改成**平滑值噪声**：噪声在**格坐标**上做双线性插值（smoothstep），
  //     相邻格取到的值只差一点点，一格之内是一个颜色、格与格之间是渐变 → 台阶消失。
  //     仍然是确定性的（坐标哈希，无 Math.random），否则每帧重算颜色整张图会闪。
  //
  // 性能：不能每格都拼 RGB 字符串（可见格约 1000 个 × 60fps）。
  //   把噪声量化成 SHADE_N 档，每档颜色预计算进调色板：台阶 = 幅度/档数 ≈ 0.17 个色阶，
  //   肉眼不可见，但省掉了每帧的 parseInt + 模板字符串。
  const SHADE_AMP = 11;     // 明暗总幅度（±5.5）：再大就会看出"一格深一格浅"
  const SHADE_N = 64;       // 量化档数：64 档 × ±5.5 → 每档 0.17，绝对看不出分档
  function shiftColor(hex, d) {
    const n = parseInt(hex.slice(1), 16);
    const clamp = v => Math.max(0, Math.min(255, Math.round(v)));
    return `rgb(${clamp(((n >> 16) & 255) + d)},${clamp(((n >> 8) & 255) + d)},${clamp((n & 255) + d)})`;
  }
  const PALETTE = {};
  for (const [k, v] of Object.entries(S.colors)) {
    PALETTE[k] = [];
    for (let i = 0; i < SHADE_N; i++) PALETTE[k].push(shiftColor(v, (i / (SHADE_N - 1) - .5) * SHADE_AMP));
  }
  // 确定性格点哈希 → 0..1。
  // 65：从 Math.sin 换成整数哈希。成像一遍要算 5000 多万次格点哈希，
  //   Math.sin 那种写法在浏览器里要 1.8 秒（实测烘图 1823ms 全花在这上面），
  //   整数哈希（Math.imul 三轮）快十几倍，分布一样均匀、一样确定。
  const vhash = (i, j) => h2(i | 0, j | 0);
  // 双线性 + smoothstep 插值：**跨格连续**是柔化的全部要点。
  //   scale = 噪声的格周期（5 ≈ 100px 的大斑块，2.2 是小起伏），两层叠起来才不像塑料。
  function vnoise(x, y, scale) {
    const fx = x / scale, fy = y / scale;
    const x0 = fx | 0, y0 = fy | 0;              // 坐标恒为非负，|0 比 Math.floor 快得多
    const tx = fx - x0, ty = fy - y0;
    const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
    const a = vhash(x0, y0), b = vhash(x0 + 1, y0), c = vhash(x0, y0 + 1), d = vhash(x0 + 1, y0 + 1);
    return (a * (1 - sx) + b * sx) * (1 - sy) + (c * (1 - sx) + d * sx) * sy;
  }
  function tintAt(x, y, type) {
    const pal = PALETTE[type] || PALETTE.plain;
    const n = vnoise(x, y, 5) * .65 + vnoise(x + 13, y + 7, 2.2) * .35;
    return pal[Math.min(SHADE_N - 1, Math.max(0, Math.round(n * (SHADE_N - 1))))];
  }

  // ── 相机（2026-10-30 62 重定：**没有缩放**，主视图就是主将的视野框）────────
  // 整图 3584×2688（128×96 格）装不进 800×600 画布，必须要有个视口。
  // 画法上只动一处：draw() 开头 setTransform，之后所有绘制照旧写世界像素，
  //   不用给每个 fillRect 手动加减偏移——那是几十处、改必漏。
  // 约定：cam.x/cam.y 是「视口左上角的世界像素坐标」，zoom 是世界像素→画布像素的比例。
  //
  // 62 改的是什么：**缩放整条去掉**，视口大小固定，镜头每帧跟着主将走。
  //   理由（上司 2026-10-30 的原话）："大地图不要有缩放，只能在小地图上看到全貌。
  //   大地图它代表主将能感受到的地图范围。"
  //   于是 62 以前的"滚轮在 0.55~2.2 之间调"整套作废：
  //     · 一屏画多大不是玩家选的，是由主将视距（S.DETECT=8 格）定死的；
  //     · 镜头不是玩家的自由摄像机，是主将的眼睛——他走到哪，画面就到哪；
  //     · 全图只在**小地图**上看，那是"斥候回报的地图"，不是主将的视线。
  //   这条还牵到一条游戏规则（62 起）：**战斗短令只对画面里的部队有效**。
  //   画面能拖能缩，那条规则就随玩家的滑动松紧变化，等于没规则——所以视窗必须定死。
  // 63 改的是什么：**一屏从 16 格高放到 20 格高**（上司："把大地图看到的地图范围扩大一些"）。
  //   原来 VIEW_TILES 直接等于视距直径（2×8=16），画面边缘正好是视野圆的切线——一条"我能看多远"
  //   和"我能看到哪"完全重合的硬边。放到 20 格后，视距圆（直径 16 格）居中占 80% 高度，
  //   上下各余 2 格、左右各余 5.3 格：这一圈画的是**已探索但不在视野里**的地形（迷雾压暗），
  //   作用是给方向感——桥在哪边、本营在哪个方向，一眼能对出来。
  //   **代价要记清楚**：63 起短令范围跟着画面走（见下面 viewTiles 注释），画面放大＝能喊到的范围变大。
  //   下限是被视距卡死的：小于 2×视距，视野圆会被裁掉一块，那就不是"主将的视野"了。
  const VIEW_TILES = 20;                              // 一屏 20 格高（= 视距 8 的直径 16 + 上下各 2 格余量）
  // 123：手机端铺满屏幕后高度方向不再是 600，倍率得跟着算——所以这里从 const 改成 let，
  //   只由 layout() 改。桌面端不调用它，仍是 800×600 与 1.071，56 套测试的尺子一个字没动。
  let ZOOM_VIEW = canvas.height / (VIEW_TILES * S.TILE);   // 800÷(20×28) ≈ 1.071（每格 30 屏幕像素）
  // 123：手机上每格只有约 19 屏幕像素，兵簇名字按桌面的 9.5px 画会糊成一片。
  //   只放大标注，不动兵、不动态势——那些是规则的可视化，比例变了就看不懂了。
  let labelScale = 1;
  const cam = { x: 0, y: 0, zoom: ZOOM_VIEW };
  let camFollow = true;   // ?cam= 指定取景的截图验收模式会把它关掉（生产页面没有这个参数）
  let zoomOverride = 0;   // 同上：只有验收参数能覆盖倍率，别的路一律走 ZOOM_VIEW
  const worldW = () => S.COLS * S.TILE, worldH = () => S.ROWS * S.TILE;
  function clampCam(){
    cam.zoom = zoomOverride || ZOOM_VIEW;              // 只有一个倍率：写死比"夹紧"更难被改坏
    const vw = canvas.width / cam.zoom, vh = canvas.height / cam.zoom;
    cam.x = Math.max(0, Math.min(worldW() - vw, cam.x));
    cam.y = Math.max(0, Math.min(worldH() - vh, cam.y));
    if (worldW() <= vw) cam.x = 0;
    if (worldH() <= vh) cam.y = 0;
    // 63：**把视口对齐到整屏幕像素**。倍率 1.071 不是整数，相机停在半像素上时，
    //   整张地形会被"每帧换一个采样相位"地重采样——固定不动时看不出来，
    //   **跟着主将平移时它就是一层持续抖动的噪点**（树冠/岩粒会一跳一跳）。
    //   对齐后每帧的偏移都是整数像素，采样相位不变，画面是"整块平移"而不是"重新采样"。
    //   代价：相机最多偏 0.5 屏幕像素（≈0.47 世界像素 ≈0.017 格），肉眼无感，
    //   但它保证 viewTiles() 折出来的范围与画出来的完全一致（同一套数，不另算）。
    cam.x = Math.round(cam.x * cam.zoom) / cam.zoom;
    cam.y = Math.round(cam.y * cam.zoom) / cam.zoom;
  }
  // 123：**画布尺寸只有这一条路改**。传 CSS 像素与 dpr，内部换算成画布像素。
  //   桌面端一次都不调用：800×600 是 56 套测试的尺子，手机上铺满屏幕要另一把。
  //   高度方向仍锁 20 格（VIEW_TILES），所以手机横屏倍率约 0.7、每格约 19.5px：
  //   高度不变＝"主将视野"这条规则不变，**宽度随屏幕长出去**（约 43 格），
  //   而短令范围本来就按画面算（63 起），所以手机上能喊到的范围同步变大——上司 123 轮拍板。
  //   倍率变了必须重烘迷雾/小地图缓存吗：不。地形与小地图烘的是整张世界，与视口无关；
  //   迷雾层按 sim 视野算、按尺寸铺——下面 fogLayer() 自己按 canvas 尺寸建。
  function layout(cssW, cssH, dpr){
    const k = dpr || 1;
    const pw = Math.max(1, Math.round(cssW * k)), ph = Math.max(1, Math.round(cssH * k));
    if (canvas.width === pw && canvas.height === ph) return false;
    canvas.width = pw; canvas.height = ph;
    ZOOM_VIEW = canvas.height / (VIEW_TILES * S.TILE);
    cam.zoom = zoomOverride || ZOOM_VIEW;
    clampCam();
    followCommander();
    draw();
    return true;
  }
  const camRect = () => ({ x: cam.x, y: cam.y, w: canvas.width / cam.zoom, h: canvas.height / cam.zoom });
  // ── 122：战斗表现（纯展示，规则一概不读）─────────────────────────
  // 上司原话：「战斗时画面上没有表示，看不出在战斗，也看不出兵力值体力值在下降」。
  //   三处补：
  //   ① 交战中的部队描一圈橙色呼吸框，双方之间打一道刀光——"在打"要一眼看见；
  //   ② 每一刀飘一个红色数字（-14），0.85 秒上浮淡出——"在掉"要看得见掉多少；
  //   ③ 状态条加粗（见下面 draw 里的条子），精力竖条同宽。
  // 时间只取帧时钟：这三样不进 sim、不进存档、不参与任何判定。
  const fxNow = () => (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  const floaters = [];        // {x,y,txt,t0} 世界像素坐标，最多留存 0.85 秒
  const hitSeen = new Map();  // u.id → 已消费的 lastHitAt（同一刀只飘一次）
  // 157：命中动作（弧线／爆点／白边）。与飘字**各记各的 seen 表**——飘字以后要做
  //   "多次命中并成一个数字"，两者共用一张表会被互相卡住（157 §A-4）。
  const blows = [];           // {x,y,ang,dmg,t0,bb}；bb＝被砍那簇的包围盒（白边用）
  const blowSeen = new Map(); // u.id → 已消费的 lastHitAt
  const rushSeen = new Set();
  const contactMotions = new Map();
  const motionHits = new Map();
  const visibleEnemies = new Set();
  let withdrawalMarks = [];
  // 157：id 是字符串，抖动的正弦需要一个稳定的数字种子（只做展示，不进任何判定）
  const idSeed = new Map();
  function seedOf(u){
    let s=idSeed.get(u.id);
    if(s===undefined){
      s=0;const t=String(u.id);
      for(let i=0;i<t.length;i++)s=(s*31+t.charCodeAt(i))|0;
      idSeed.set(u.id,s);
    }
    return s;
  }
  // 163：展示层的确定性哈希（照 troop.js 的 hash01 口径），不碰 Math.random，
  //   同一支部队同一帧永远得到同一相位，?seed= 回放不会漂。
  function hash01(s){
    let h=2166136261;
    for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619);}
    return ((h>>>0)/4294967296);
  }
  const HIT_LIFE = 140;       // 毫秒：163 ② 命中动作收得更快（原来是 210）
  const RUSH_HIT_LIFE = 210;
  const foeOf = u => (u.lastHitBy ? S.targetById(u.lastHitBy) : null);
  // 163 ②：接触线＝"我这侧最靠前的兵"与"对面最靠前的兵"之间的中点，
  //   不再用两簇中心的连线中点（探针对比过，中心中点与接触点差 0.21 格，
  //   但一格 28px、兵身 8px，画在中心就是踩在一整队上，读不出哪两个兵在碰）。
  function contactPoint(u, ax, ay, foe, px, py){
    let base={x:ax,y:ay};
    if(!foe||foe.hp<=0)return base;
    const mine=TROOP.troopMen(u,ax,ay,u).filter(m=>!m.leader);
    const theirs=TROOP.troopMen(foe,px,py,foe).filter(m=>!m.leader);
    if(!mine.length||!theirs.length)return base;
    const near=(list,tx,ty)=>list.reduce((best,m)=>{
      const d=Math.hypot(m.x-tx,m.y-ty);return (!best||d<best.d)?{m,d}:best;
    },null).m;
    const a=near(mine,px,py), b=near(theirs,ax,ay);
    return {x:(a.x+b.x)/2,y:(a.y+b.y)/2};
  }
  let fxT0 = 0;               // 本帧时钟（draw 开头写）
  let drawSeq = 0;            // U1a：draw() 调用序号——认"上一帧还看得到"（连续可见）用
  let lastMarks = [];         // 上一帧的刀光位置（只给测试看：钉住"打起来真画了刀光"）

  // ── 163 ①：兵倒下留尸体。只在渲染层记账，不写回 sim ─────────────────
  //   一个兵 200 血、一刀 10 点：掉 20 次才少一个兵，飘 '-10' 比兵消失快 20 倍，
  //   所以飘字默认关，改成地上留一条灰影，读"谁在掉兵"不用看数字。
  //   U1a（评审 P0-4）：原来拿"这一帧可绘列表变短"当阵亡——兵位踩到水面/桥上会被
  //   troop.js 的 walkable 裁掉，列表也会变短，满兵过桥就凭空多 3 具尸体（33.35–33.45 秒）。
  //   现在只用**未经地形裁剪的人数档**（TROOP.troopFill，读当前视角允许看的那份 view）与
  //   **将领存活**判真实减员；可绘列表只留作"上一次可见坐标"摆放尸体。
  //   中间断过（离屏、雾、滞后）就不算连续可见：重新建立基线，不记阵亡。
  const CORPSE_TTL = 30000, CORPSE_MAX = 200;
  const corpses = [];         // {x,y,t0,unitId,menIndex,leader?} 世界像素，位置冻结
  const menPrev = new Map();  // u.id → {seq,n,led,men:[{x,y,leader}]} 上一帧可见的基线
  const routSeen = new Map(); // u.id → 第一次看到溃退的模拟时刻（散开幅度随时间涨）
  const pickPainted = new Map();
  const lastDrawn = new Map(); // u.id → 这一帧实际画出的兵位（只给验收读，不进 sim）
  // 兵尸摆放：取上一次可见兵位（不含将）的末尾 loss 个（原设计的"尾部消失"）。
  function pushBodies(u, was, loss){
    const bodies = [];
    for (let i = 0; i < was.length; i++) if (!was[i].leader) bodies.push({ p: was[i], i });
    const k = Math.min(loss, bodies.length);
    for (let j = bodies.length - k; j < bodies.length; j++)
      corpses.push({ x: bodies[j].p.x, y: bodies[j].p.y, t0: fxT0, unitId: u.id, menIndex: bodies[j].i });
  }
  function trackMen(u, men, record, view){
    if (!u) return;
    if (!record || u.hp <= 0) { menPrev.delete(u.id); return; }   // 不可见/不确定连续可见：丢掉基线
    const v = view || u;
    const list = men.map(m => ({ x: m.x, y: m.y, leader: !!m.leader }));
    const n = TROOP.troopFill ? TROOP.troopFill(v) : Math.max(0, list.filter(m => !m.leader).length);
    const led = !!(v.leader && v.leader.alive);
    const prev = menPrev.get(u.id);
    if (!prev || prev.seq !== drawSeq - 1) {                      // 首见/断过：只建立基线
      menPrev.set(u.id, { seq: drawSeq, n, led, men: list });
      return;
    }
    if (prev.led && !led) {
      // 将领倒下：1 具将尸。将位空出会由兵位补上（15→16 档），按 n 的减少额记兵损时才不被 +1 抵错；
      // 满兵将亡（15→16）差额为负取 0 → 只记将 1 具，不重复计数。
      const lm = prev.men.find(m => m.leader);
      if (lm) corpses.push({ x: lm.x, y: lm.y, t0: fxT0, unitId: u.id, menIndex: prev.men.indexOf(lm), leader: true });
      const loss = Math.max(0, prev.n - n);
      if (loss > 0) pushBodies(u, prev.men, loss);
    } else if (!prev.led && led) {
      // 将领重新出现/归队：兵数档少一档是将位换回，不是阵亡——只重建基线
    } else {
      const loss = Math.max(0, prev.n - n);
      if (loss > 0) pushBodies(u, prev.men, loss);
    }
    if (corpses.length > CORPSE_MAX) corpses.splice(0, corpses.length - CORPSE_MAX);
    menPrev.set(u.id, { seq: drawSeq, n, led, men: list });
  }
  function drawCorpses(){
    if(!corpses.length)return;
    const B=TROOP.bodyOf?TROOP.bodyOf(S.commander||{}):TROOP.BODY;
    const w=B*.9,h=Math.max(1.4,B*.24);
    for(let i=corpses.length-1;i>=0;i--){
      const c=corpses[i], age=fxT0-c.t0;
      if(age>CORPSE_TTL){corpses.splice(i,1);continue;}
      // 减少动态效果时留着倒地本身，但不再淡出（"只留倒地与静态剪影"）
      ctx.globalAlpha=reducedMotion?.55:.55*(1-age/CORPSE_TTL);
      ctx.fillStyle='#535a55';
      ctx.fillRect(c.x-w/2,c.y-h/2,w,h);
      ctx.fillStyle='#8c918a';
      ctx.fillRect(c.x-w/2-1,c.y-h/2,1.4,h);
      ctx.globalAlpha=1;
    }
  }
  // 调试口：默认没有飘字；设 window.__FLOATERS__=true 或 localStorage.hbq.floaters='1' 才恢复
  function floatersOn(){
    if(typeof window!=='undefined'&&window.__FLOATERS__)return true;
    try{return typeof localStorage!=='undefined'&&localStorage.getItem('hbq.floaters')==='1';}catch(_){return false;}
  }

  // ── 156：把"实时坐标"与"滞后快照"这两套坐标接起来（只修接缝，不动机制）──────────
  //   画面里的友军画 `S.renderPos`（20Hz 步进＋帧间插值），走出画面改画 `S.reported()`
  //   （`FOG.lag` 秒前的快照）。边界 2026-12-07 由上司定为"画面上看不看得见"（见 offScreen）。
  //   两套坐标之间原来没有任何过渡，边界那一帧整支部队跳过去——实测 176 像素（6.3 格）。
  //   这里按 id 记住"上一帧真的画在哪"，把那一跳分摊到若干帧；正常行军一步就走得到，
  //   所以不额外添延迟（判据：常态行军时画出来的位置仍贴着真实位置，不加不减）。
  //   位置只活在渲染层：sim 不认识它，存档、日志、判定一概不读。
  const drawnAt = new Map();  // u.id → {x,y} 世界像素（上一帧画出去的位置）
  const DRAW_JOIN = {
    maxSpeed: 2.5,    // 追赶速度上限＝该单位自身速度的 2.5 倍（像素/秒）——骑兵追得快，步兵追得慢
    floorSpeed: 360,  // 兜底 360 像素/秒（60 帧下每帧 6 像素）：速度为 0 的单位也得追得上
    // 160 U2：骑兵 5.4 格/秒 × FOG.lag 2 秒 = 10.8 格 > 旧的 8，进出边缘必然走"直接归位"，
    //   实测单帧跳 9.37 格。抬到 12（高于最快单位的滞后位移），换图/换局仍由 sceneKey 清缓存归位。
    snapTiles: 12,
    dtCap: 0.1        // 一帧最多按 100ms 算：切后台回来时别一步跨完
  };
  let drawDt = 1 / 60;        // 本帧帧长（秒），draw 开头写。只用来算"这一帧最多追多少像素"
  let lastDrawStep = null;
  let fxPrevT = 0;            // 上一帧的时钟（算帧长用）
  let sceneKey = '';          // 场景指纹：换图/换局就清掉缓存，免得兵从上一局的位置滑过来

  // ── 160 U3：把 d 线的射击画出来（纯展示，不参与任何判定）────────────────────
  //   数据只有 from/to/team/hit（sim.js 的 pushShot），飞行时长由界面折算：
  //   按"箭速 28 格/秒"算，再夹进 140–260 毫秒（作业单 U3 要求 0.15–0.25 秒量级）。
  //   每帧 drain 一次取走——d 那边也在攒（上限 32），两边都不会无界增长。
  //   **这里不读 anything 的判定字段**：箭飞多久、飞成什么样，都不影响命中与否，
  //   命中与否是 pushShot 那笔的 hit，原样传过来。
  const SHOT_HIT_FLASH = 120; // 命中后目标处短闪的时长（毫秒）
  const ARROWS_MAX = 64;      // 界面侧队列上限（防"一帧没画"时攒爆）
  const STUCK_TTL = 2000;     // 163 ④：没射中的箭插地 2 秒
  const arrows = [];          // 世界像素 + 帧时钟；一条 pushShot 展开成一支齐射
  let arrowDraws = [];
  const bowRelease=new Map();  // 只记已通过视野过滤的这一轮齐射
  const stuckArrows = [];     // 163 ④：没射中的箭插在地上
  const rmQuery = (typeof matchMedia === 'function') ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  let reducedMotion = false;  // 每帧重读一次：系统设置随时会改，缓存住就会一直错

  // 按坐标找回发出这一箭的部队（pushShot 只带 from/to，没带 id）。
  //   找回只为取兵位画齐射；命中与否仍只看 pushShot 传来的 hit，这里不判任何东西。
  function unitNear(pt, team, visibility){
    let best=null,bd=Infinity;
    for(const u of S.allUnits){
      if(team&&u.team!==team)continue;
      const st=u.team==='blue'?null:visibility?.get(u.id);
      if(u.team!=='blue'&&st?.mode!=='live')continue;
      const d=st?Math.hypot(st.x-pt.x,st.y-pt.y):
        Math.hypot((u.cx==null?u.x:u.cx)-pt.x,(u.cy==null?u.y:u.cy)-pt.y);
      if(d<bd){bd=d;best=u;}
    }
    return bd<=2?best:null;
  }
  function volleyEnds(target,cx,cy,n){
    const T=S.TILE;
    let bb=null;
    if(target)bb=TROOP.troopBounds(target,cx,cy,target);
    const out=[];
    for(let i=0;i<n;i++){
      const a=hash01(`shot#${cx}|${cy}|${i}|a`)*Math.PI*2;
      const r=hash01(`shot#${cx}|${cy}|${i}|r`);
      if(bb){
        out.push({x:bb.x0+(bb.x1-bb.x0)*hash01(`shot#${cx}|${cy}|${i}|x`),
                  y:bb.y0+(bb.y1-bb.y0)*hash01(`shot#${cx}|${cy}|${i}|y`)});
      }else{
        out.push({x:cx+Math.cos(a)*r*T*.75,y:cy+Math.sin(a)*r*T*.75});
      }
    }
    return out;
  }
  // 取走这一帧的射击，展开成齐射。没有 drainShots 就一帧都不取（旧版行为不变）。
  function collectShots(){
    if(!S.drainShots) return;
    const bat=S.drainShots();
    if(!bat||!bat.length) return;
    const T=S.TILE, visibility=S.enemyFogState();
    for(const s of bat){
      if(!s||!s.from||!s.to) continue;
      // 当前可见性不能证明发射当步可见。旧出口没有该快照时，
      // 敌方箭矢暂不绘制，避免隐藏弓兵在 draw 前现身而泄露发射。
      if(s.team!=='blue'&&(s.visibleAtFire!==true||!s.visibleFrom))continue;
      const origin=s.team==='blue'?s.from:s.visibleFrom;
      if(!Number.isFinite(origin.x)||!Number.isFinite(origin.y)||
         !Number.isFinite(s.to.x)||!Number.isFinite(s.to.y))continue;
      const fromX=(origin.x+.5)*T, fromY=(origin.y+.5)*T;
      const toX=(s.to.x+.5)*T, toY=(s.to.y+.5)*T;
      const dist=Math.hypot(toX-fromX,toY-fromY);
      const key=`${s.from.x},${s.from.y}>${s.to.x},${s.to.y},${s.team}`;
      const n=5+Math.floor(hash01(key+'#n')*4);   // 5~8 支，一支也不掷骰子
      const shooter=unitNear(origin,s.team,visibility), target=unitNear(s.to,s.team==='blue'?'red':'blue',visibility);
      // 旧版伤害出口也会送来近战记录。只有可见弓兵的射击展开为飞箭。
      // 双方任一位置不可见时不画连接隐藏位置的轨迹。
      if(!shooter||shooter.type!=='弓兵')continue;
      if(shooter.team!=='blue'&&visibility.get(shooter.id)?.mode!=='live')continue;
      if(target&&target.team!=='blue'&&visibility.get(target.id)?.mode!=='live')continue;
      if(shooter.team==='blue'&&S.isStale(shooter))continue;
      if(target&&target.team==='blue'&&S.isStale(target))continue;
      if(!target)continue;
      bowRelease.set(shooter.id,{t:fxT0,yaw:Math.atan2(toY-fromY,toX-fromX)});
      let starts=[];
      if(shooter){
        // 弓兵队的后排兵位：按世界 y 倒序取后一半（阵型朝哪个方向都通用）
        const men=TROOP.troopMen(shooter,fromX,fromY,shooter).filter(m=>!m.leader).sort((a,b)=>b.y-a.y);
        starts=men.slice(Math.floor(men.length/2));
      }
      const ends=volleyEnds(target,toX,toY,n);
      for(let i=0;i<n;i++){
        const st=starts.length?starts[i%starts.length]:null;
        const en=ends[i];
        const x0=st?st.x:fromX+(hash01(key+'#x'+i)-.5)*T;
        const y0=st?st.y:fromY+(hash01(key+'#y'+i)-.5)*T;
        const dur=400+hash01(key+'#d'+i)*300;      // 400~700ms
        arrows.push({x0,y0,x1:en.x,y1:en.y,team:s.team,hit:!!s.hit,t0:fxT0,dur,
                     arc:Math.min(T*2.2,dist*.16),stuck:false});
      }
    }
    if(arrows.length>ARROWS_MAX) arrows.splice(0,arrows.length-ARROWS_MAX);
  }
  function arrowPos(a,k){
    return {x:a.x0+(a.x1-a.x0)*k,
            y:a.y0+(a.y1-a.y0)*k-a.arc*4*k*(1-k)};   // 抛物线：两端贴地，中点最高
  }

  function centerOn(wx, wy){ cam.x = wx - canvas.width / cam.zoom / 2; cam.y = wy - canvas.height / cam.zoom / 2; clampCam(); }
  // 画面（= 主将视野框）内的格范围，c 层判"这句短令谁能听见"用。
  //   +1 格的余量：兵簇会跨出中心格（未列阵最远到 1 格），卡在边界上的部队不该被算成画面外。
  function viewTiles(){
    const r = camRect();
    return { x0: r.x / S.TILE - 1, y0: r.y / S.TILE - 1,
             x1: (r.x + r.w) / S.TILE + 1, y1: (r.y + r.h) / S.TILE + 1 };
  }
  // ── 156（2026-12-07 上司定）：情报延迟的边界＝「画面上还看不看得见」──────────────
  //   原来是主将视野半径（12 格，实测多数方向 5 格就判旧）：屏幕里明明看得见的兵也在画
  //   2 秒前的快照，走出亮区那一帧整支部队跳 176 像素。现在改成——画面里看得见的一律实时，
  //   走出画面才换成 FOG.lag 秒前的快照。
  //   **只改界面读哪一份情报**：`S.reported()` 的返回、`FOG.lag`、快照字段一处没动。
  //   面板、小地图、点选都走这一个判据，所以三处说的一定是同一个位置。
  //   余量 1 格：兵簇会跨出中心格，卡在边上的部队不该半秒实时、半秒旧。
  function offScreen(u){
    if(!u) return false;
    // 160 U2：边界统一问 SIM。它每帧收到 ui 写的 viewport，还带 0.5 秒滞回；
    //   ui 原来另用 camRect+1 格算一遍，两套边界在边缘交错时一个说进一个说出。
    if (S.isStale) return S.isStale(u);
    const r = camRect(), m = S.TILE;
    const px = (u.x + .5) * S.TILE, py = (u.y + .5) * S.TILE;
    return px < r.x - m || px > r.x + r.w + m || py < r.y - m || py > r.y + r.h + m;
  }
  // 画面外才拿快照；画面里返回 null，调用处照旧读实时那一套（单位自己／renderPos）
  function lagView(u){ return null; }
  // 手上这份情报是不是旧的（画面外，且信使还没带回更新的）
  function staleNow(u){ const v = lagView(u); return !!v && v.stale > 0; }
  // 镜头跟主将：每帧画之前对一次（主将阵亡后落到地图中心，那时画面已经没有指挥意义）。
  //   不做缓动：主将走 3 格/秒，视口 26.7×20 格，硬跟不会晕，缓动反而让他在急停时飘一下。
  //
  // 63 修的**卡顿根因**（上司："移动的时候地图一格一格在移动，一顿一顿的"）：
  //   原来这里读的是 `c.x`——那是**格坐标，整数**，只在跨格那一刻变。于是兵在画面上是
  //   按 progress 平滑滑过去的（见下面画兵那段），**画面却整格整格地跳**：主将每走完一格，
  //   整张地图瞬移 30 像素。3 格/秒就是每秒顿三下，越慢越明显。
  //   修法：相机与兵用**同一套插值**（path[0] × progress），两边从同一个数出发，
  //   就不会再出现"兵在走、世界在跳"。跨格瞬间 progress 归 1，位置正好等于新格的整数坐标，
  //   所以衔接处不会回跳。
  //   66 起这套插值搬进 SIM：`S.renderPos(c)` 给的就是"这一步到下一步之间的成像坐标"，
  //   相机与兵读同一个函数，逻辑跑 20Hz、画面仍按帧率走。两边同源，不会再出现"兵在走、世界在跳"。
  //   跨格瞬间 progress 归 1，位置正好等于新格的整数坐标，所以衔接处不会回跳。
  function commanderFrac(){
    const c = (S.commander && S.commander.hp > 0) ? S.commander : null;
    if (!c) return null;
    return S.renderPos(c);
  }
  function followCommander(){
    if(!camFollow)return;
    const f = commanderFrac();
    if (f) centerOn(f.x * S.TILE + S.TILE / 2, f.y * S.TILE + S.TILE / 2);
    else centerOn(worldW() / 2, worldH() / 2);
  }
  function resetCamera(){ camFollow = true; followCommander(); }
  // 截图验收用的取景参数：?cam=格x,格y（可选 ,zoom 覆盖，仅验收；生产页面没有这个参数）。
  // 为什么要它：像"视野边界上兵簇怎么画"这类问题，只有真的在某个位置截到那一帧才能判断，
  //   光读代码猜不准；而镜头锁主将之后，无头浏览器没法把主将挪到你想要的位置（2026-10-28 ㊶）。
  function camFromQuery(){
    let q='';
    try{ q=new URLSearchParams(location.search).get('cam')||''; }catch(_){ return false; }
    const m=/^(-?[\d.]+),(-?[\d.]+)(?:,([\d.]+))?$/.exec(q);
    if(!m)return false;
    camFollow=false;                       // 验收模式：镜头不再被主将拉回去
    if(m[3])zoomOverride=+m[3]||0;
    // 98 真机截图抓到的尺子缺陷：centerOn 用 `canvas/zoom` 反算中心，而 cam.zoom 平时只在
    //   clampCam()（下一帧 draw）里跟着 zoomOverride 更新。带第三参 `?cam=x,y,zoom` 时，
    //   这里仍拿旧的 ZOOM_VIEW 算中心 → 镜头落在目标格以北十来格，截出来是一片平地，
    //   "坡上林"看着像没做。**先让倍率生效再定中心**，验收参数才指向它说的那一格。
    cam.zoom = zoomOverride || ZOOM_VIEW;
    centerOn((+m[1]+.5)*S.TILE,(+m[2]+.5)*S.TILE);
    return true;
  }

  // 画布内部像素 → 世界像素 → 格。鼠标点选用这一条换算（62 起不再用于平移）。
  function screenToTile(sx, sy){
    return { x: Math.floor((sx / cam.zoom + cam.x) / S.TILE), y: Math.floor((sy / cam.zoom + cam.y) / S.TILE) };
  }
  // 格中心 → 画布内部像素（测试与「点小地图/点列表」用同一条）
  function tileToScreen(tx, ty){
    return { x: (tx * S.TILE + S.TILE / 2 - cam.x) * cam.zoom, y: (ty * S.TILE + S.TILE / 2 - cam.y) * cam.zoom };
  }
  // 62：选中不再把镜头带过去（画面锁主将）。留着这个函数名是给外部调用方兜底——
  //   "把它挪进画面"这件事在 62 的模型里做不到，也不该做：看不见就是看不见，靠情报与命令。
  function ensureVisible(u){ return !!u; }
  // 鼠标事件 → 画布内部坐标（CSS 可能把画布拉伸过，得按 rect 换算回属性尺寸）
  function canvasPoint(event){
    const rect = canvas.getBoundingClientRect();
    return {
      sx: (event.clientX - rect.left) * (canvas.width / (rect.width || canvas.width)),
      sy: (event.clientY - rect.top) * (canvas.height / (rect.height || canvas.height))
    };
  }
  let hoverTile = null;   // 鼠标当前指着的格：格线隐藏后，这是"点哪一格"的唯一视觉依据
  // 124：冲锋瞄准中的方向（{dx,dy} 已归一）。null＝没在瞄。
  //   **必须在这一层声明**：draw() 会读它，若声明放在下面的接线区，首帧 draw 就撞 TDZ。
  let aim = null;
  let keyChargeAiming = false;

  // selected＝详情面板正在看的（可以是任何友军）；selection＝真正受令的（只能是主将）。
  // 两者分开是这套指挥权模型的地基，见下方 selectUnit / syncAuthority。
  let selected=S.commander||S.units[0];
  let selection=S.commander?[S.commander]:[];
  // 鼠标下令只有一件事：点到哪就做什么。点空地＝过去，点敌军＝打它（2026-10-28 ㊶）。
  //   原来要在"移动/攻击"两个模式之间切换，等于每次看见敌人都先按一下按钮声明意图——
  //   这一步没有任何信息量，只是让人多按一次。驻守/集结偶尔用，留按钮，但做成一次性：
  //   点完地图立刻回到默认，不会出现"以为是移动，结果全军驻守在半路"。
  let pending=null;   // null＝默认（过去/打它）｜'DEFEND'＝下一个点指驻守｜'RALLY'＝集结

  // 123：手机端右栏整个隐藏，回执只剩这条浮动条（桌面端页面上没有 #mToast，写它无害）。
  //   语音下令的回执、抗命、追问全部走 show()，所以只接这一处，不另抄一套文案。
  const mToast=document.getElementById('mToast');
  let mToastT=0;
  let mToastAsk=false;   // 这条是追问（玩家一回答就收掉），不是战斗播报
  function show(message,opts){
    statusText.textContent=message;   // 桌面档、桌面窄窗、语音回读都读这条，一个字不动
    if(!mToast)return;
    mToastAsk=!!(opts&&opts.ask);
    // 157：同一句重复到达**不重开**计时。以前每次 show() 都 clearTimeout 再起 4.2 秒，
    //   连续触发时那条就永远不消失——这是"文字一直挡着画面"的成因之一（§C-3）。
    const same=mToast.classList.contains('on')&&mToast.textContent===message;
    mToast.textContent=message;
    mToast.classList.add('on');
    if(same&&mToastT)return;
    if(mToastT)clearTimeout(mToastT);
    mToastT=setTimeout(()=>{mToast.classList.remove('on');mToastT=0;mToastAsk=false;},4200);
  }
  // 取走模拟层攒的播报：立即类（toast）最后一条获胜，批量类（logEvent）拼一句、优先显示——
  // 与拆分前"show() 即时覆盖 + 帧末 flushLog"的可见效果一致
  function flush(){
    const desk=typeof document.querySelector==='function'&&!!document.querySelector('body:not(.is-mobile) #missionBook');
    const toasts=S.drainToasts({eventsOnly:desk}),events=S.drainEvents();
    if(desk&&S.result){
      const summary='战斗结束 · '+(S.resultWhy||'');
      if(statusText.textContent!==summary)show(summary);
    }else if(events.length)show([...new Set(events)].join(' '));
    else if(toasts.length)show(toasts[toasts.length-1]);
  }
  function lastToast(){return S.peekLastToast();}
  function refresh(){renderList();updateInfo();draw();refreshFollow();refreshCharge();refreshPosture();}
  // 回显留存（D）：不再只留最后一条，追加保留最近 4 条，旧的逐级淡出——
  // "报告"这类多行内容不会被下一条命令立刻冲掉。textContent 仍是全部文字拼接，测试照常可读。
  function echo(t){
    // 134：回显要落地时，先收掉"正在听"那行——否则同一句话会先以灰字出现、再以正字出现两遍
    voiceHearingEnd();
    const row=document.createElement('div');
    row.textContent=t;
    cmdEchoEl.appendChild(row);
    while(cmdEchoEl.children.length>4)cmdEchoEl.removeChild(cmdEchoEl.firstChild);
  }
  function echoText(){return cmdEchoEl.textContent;}
  function lastEchoText(){const c=cmdEchoEl.children;return c.length?c[c.length-1].textContent:cmdEchoEl.textContent;}
  function ask(question){cmdInput.placeholder=question;cmdBox.classList.add('clarify');show(question,{ask:true});vui()&&vui().pin(true);}
  function clearAsk(){cmdInput.placeholder=CMD_PLACEHOLDER;cmdBox.classList.remove('clarify');vui()&&vui().pin(false);
    // 157：追问的那条提示跟着收掉——玩家已经回答了，那句问话没有继续占着画面的理由
    if(mToast&&mToastAsk){if(mToastT){clearTimeout(mToastT);mToastT=0;}mToast.classList.remove('on');mToastAsk=false;}}

  // ── 语音界面：实现已搬到 voice_ui.js（2026-12-06 拆分），这里只留转发 ──────
  // 为什么留这一层：main.js / mobile.js / 测试都写 UI.voiceXxx，接口不能变；
  //   而"语音窗长什么样、按钮怎么画"属于语音线，不该继续长在界面文件里。
  // VOICEUI 没加载（少引一个文件）时静默降级：语音窗与按钮消失，下令与画面照常。
  const vui=()=>(typeof VOICEUI!=='undefined'&&VOICEUI)?VOICEUI:null;
  function voiceSaid(t){const v=vui();if(v)v.said(t);}
  function voiceNote(t){const v=vui();if(v)v.note(t);}
  function voiceState(t){const v=vui();if(v)v.state(t);}
  function voiceHearing(t){const v=vui();if(v)v.hearing(t);}
  function voiceHearingEnd(){const v=vui();if(v)v.hearingEnd();}
  function voiceFromLog(e){const v=vui();if(v)v.fromLog(e);}
  function voiceInitSeen(){const v=vui();if(v)v.initSeen();}
  function setVoiceState(s,d){const v=vui();if(v)v.setState(s,d);}
  function setVoiceProgress(p){const v=vui();if(v)v.setProgress(p);}

  // ── 选择与列表 ──
  // 指挥权模型：**鼠标只直接指挥主将**。其它部队只能靠文字/语音命令调动（b→c→d 那条链路）。
  // 所以 selection（受令对象）恒为 [主将]；selected（详情面板正在看的）可以是任一友军——
  // "看得见"和"指挥得了"是两件事，混在一起就会出现"点一下就把别人的部队拖走"。
  function directUnit(){ return (S.commander && S.commander.hp > 0) ? S.commander : null; }
  function canDirect(u){ return !!u && u === S.commander && u.hp > 0; }
  // selection 与主将保持一致：改立将旗后，鼠标指挥权随之转移
  function syncAuthority(){
    const c = directUnit();
    if (!c) { if (selection.length) selection = []; return; }
    if (selection.length !== 1 || selection[0] !== c) selection = [c];
    if (!selected || selected.hp <= 0) selected = c;
  }
  // 选中"新鲜度"：刚用鼠标点选过 → 文字命令未点名时优先用选中；
  // 被文字命令当作回退用过一次、或从未点选 → 让位给命令层的"沿用上一条命令的部队"
  let selectionFresh=false;
  // 返回 true＝真的指挥到了（主将）；false＝只是看了一眼
  function selectUnit(u,additive){
    if(!u||u.hp<=0)return false;
    selected=u;
    if(canDirect(u)){ selection=[u]; selectionFresh=true; }
    else { syncAuthority(); selectionFresh=false; }   // 看别人不会抢走主将的受令权
    ensureVisible(u);   // 扩图后部队可能在视野外：选中了就得看得见（在视野内则不动）
    renderList();updateInfo();
    return canDirect(u);
  }
  function liveSelection(){syncAuthority();return selection.filter(u=>u.hp>0&&!u.isRouted);}
  function renderList(){
    syncAuthority();
    // 只在数量变化时重建按钮，其余情况只刷新文字，避免每帧重建 DOM
    if(unitList.children.length!==S.units.length){
      unitList.innerHTML='';
      for(const u of S.units){
        const b=document.createElement('button');b.className='unit';
        b.onclick=e=>{
          if(u.hp<=0)return;
          const ok=selectUnit(u,!!(e&&e.shiftKey));
          // 62：画面锁在主将身上，选一支画面外的部队只能看情报——这一点必须说清楚，
          //   否则玩家会以为"点了它却没反应"是坏了。
          const vt=viewTiles(), far=u.x<vt.x0||u.x>vt.x1||u.y<vt.y0||u.y>vt.y1;
          show(ok
            ? `已选中主将${u.name}：点地图即移动。`
            : (far
                ? `${u.name}不在主将视野里，面板上是它最近一次回报的情况。要调它请点名下令。`
                : `${u.name}只能看，不能拖——它不归鼠标直接指挥。要调它请点名下令。`));
        };
        unitList.appendChild(b);
      }
    }
    for(let i=0;i<S.units.length;i++){
      const u=S.units[i],b=unitList.children[i];
      // 画面外的部队走 reported()：面板上是信使带回来的旧情报，不是此刻的真值。
      //   156：界定"画面外"的是 offScreen（不是主将视野半径），与主地图、小地图同一把尺子。
      const v=lagView(u)||u;
      const txt=u.hp>0
        ? `${u.type} · ${u.speed} 格/秒 · ${Math.round(v.hp)}/${v.maxHp} HP · 士气 ${Math.round(v.morale)}（${S.moraleWord(v.morale)}） · ${v.stance==='FORMED'?'列阵':'未列阵'}${v.forced?'·加速':''} · ${S.alertWord(v)} · ${v.state}${v.stale>0?` · 情报 ${v.stale.toFixed(1)}s 前`:''}`
        : (u.captured ? '被俘' : '阵亡');
      // 121：签名里必须带**名字和兵种**。以前只比状态文字（`txt` 里没有名字），
      //   改名之后这一行会一直显示旧名，直到 hp/士气/状态恰好变一次才刷新——
      //   真机探针就是在 300ms 内读到了旧名字。
      const sig=`${u.name}|${u.type}|${txt}`;
      if(b.dataset.txt!==sig){
        b.dataset.txt=sig;
        const flag=u===S.commander?' · 主将本部（鼠标直控）':' · 仅查阅，请点名下令'+(v.stale>0?' · 待传令':'');
        b.innerHTML=`<span>${u.name}<small>${txt}${flag}</small></span><i class="unit-mark" style="background:${u.color}"></i>`;
      }
      const cls='unit'+(selection.includes(u)?' active':'')+(v.stale>0?' stale':'');
      if(b.className!==cls)b.className=cls;
      b.disabled=u.hp<=0;
    }
    refreshStance();
  }
  function updateInfo(){
    let t='';
    if(selected){
      const u=selected;
      if(u.hp<=0)t=`${u.name}${u.captured?'已被俘（部众放下兵器，未加诛杀）':'已阵亡'}。`;
      else{
        // 画面外：只报信使带回的旧情报。
        // 这里刻意不显示戒备/精力/接触点这些"此刻"才有的内部量——否则延迟就形同虚设。
        const v=lagView(u)||u;
        if(v.stale>0){
          t=`${u.name} · 情报约 ${v.stale.toFixed(1)} 秒前\n`
           +`生命 ${Math.round(v.hp)}/${v.maxHp} · 士气 ${Math.round(v.morale)}（${S.moraleWord(v.morale)}） · ${v.stance==='FORMED'?'列阵':'未列阵'} · 状态：${v.state}\n`
           +`位置 (${Math.round(v.x)}, ${Math.round(v.y)}) · 认知：${S.alertWord(v)}\n`
           +`它已经走出画面，这是信使刚带回的旧情报；要实时，把主将带过去、或者把它挪回画面里。`;
        } else {
        const {allies,foes}=S.localBalance(u);
        const edge=foes===0?'周边无敌情':allies>foes?`局部优势 ${allies}:${foes}`:allies<foes?`局部劣势 ${allies}:${foes}`:`势均力敌 ${allies}:${foes}`;
        // 2026-11-13：面板与结算同源，只报**稳态**那四项和交战状态。
        //   已删掉的地形／命令／主将自身／认知加成一律不再显示——机制没了还留着说明，
        //   玩家会照着面板去找一个不存在的原因。
        const extras=[];
        if(S.isEngaged(u))extras.push('交战中（士气冻结，不向稳态靠近）');
        let 兵力差=0;
        {
          let mine=S.兵力权重(u),theirs=0;
          for(const o of S.allUnits){
            if(o===u||o.hp<=0||S.distance(u,o)>S.MORALE.RADIUS)continue;
            if(o.team===u.team){if(!o.isRouted)mine+=S.兵力权重(o);}
            else theirs+=S.兵力权重(o);
          }
          兵力差=theirs===0?0:(mine-theirs)*S.MORALE.SWING;
        }
        if(兵力差)extras.push(`周边兵力 ${兵力差>0?'+':''}${兵力差.toFixed(1)}`);
        const boss=S.commanderOf(u.team);
        if(boss&&boss.hp>0&&!boss.isRouted&&boss!==u&&S.distance(u,boss)<=S.MORALE.AURA_RADIUS)
          extras.push(`将旗光环 +${S.MORALE.AURA}`);
        // 101：加速行军是档位状态，与戒备并列报（两者可同时开，费用相加）
        extras.push(`${u.stance==='FORMED'?'列阵中':'未列阵'}${u.forced?' · 加速行军':''} 精力 ${Math.round(u.stamina)}`);
        const grp=selection.length>1?`｜编组 ${selection.length} 支`:'';
        const foeName=u.contact?(S.targetById(u.contact.id)||{}).name:'';
        const ago=u.contact&&u.contact.t!=null?Math.max(0,S.simTime-u.contact.t):null;
        // 遇敌状态（2026-11-23 重做）：只报**这一波遭遇的档**，定档只发生一次。
        //   戒备没有百分比可报了（只有 0/1），"此刻看不看得见"另说——那是 alert，与定档无关。
        const aware = !u.meet
          ? (u.alert==='ALERT' ? '已看见敌军，正在定档' : '未接敌——视野内没有敌军')
          : u.meet==='已发现'
            ? `已发现${foeName?`（${foeName}）`:''}——${u.alert==='ALERT'?'此刻在视野内':'已离开视野，仍按这一档算'}`
            : u.meet==='有预期'
              ? `有预期——看见时已在近处，当时开着戒备${u.contact?`；最后目击 (${Math.round(u.contact.x)}, ${Math.round(u.contact.y)})${ago!=null?` ${ago.toFixed(0)} 秒前`:''}`:''}`
              : `未预期——戒备关着被贴到近处，整场遭遇不能列阵`;
        // ㊵：阵型与将领只报状态，不提加成——机制还没接，说了就是骗玩家
        // ⑸9：阵型名跟着"这支在干什么"变（行军纵阵 / 接敌线阵 / 溃退未列阵），
        //   结阵状态另外报，两件事不混：一名是排法，一个是稳不稳。
        // 67：阵型名归 troop.js 算（它才是那份动画状态的持有者），面板只读不给。
        // 111：术语统一——「散阵」这个词作废，改叫「未列阵」（上司 11-23 拍板）。
        //   连带的坑：`SKIRMISH` 的模板名也叫「未列阵」了，若仍按「模板名（状态）」拼，
        //   会拼出「未列阵（未列阵）」。所以未列阵时只写状态本身，有缘由才补括号（溃退）。
        const formTxt = u.formation === 'FORMED'
          ? `${TROOP.formationLabel(TROOP.formKeyOf(u))}（成阵）`
          : `未列阵${u.formationWhy && u.formationWhy !== '未列阵' ? `（${u.formationWhy}）` : ''}`;
        const leadTxt=(u.leader&&u.leader.alive)?` · ${u.leader.kind==='commander'?'主将亲在':'将领随军'}`:'';
        // ㊸：地形对视野的影响要报出"为什么"，不能只给一个数。
        //   数字是结果，原因是玩家能拿来决策的东西（要不要现在上山/钻林/贴河走）。
        const eye=S.eyeHeight(u), whys=[];
        if(eye>0)whys.push(`高地 +${(S.SIGHT.HILL*eye).toFixed(1)}`);
        else if(eye<0)whys.push(`洼地 ${(S.SIGHT.HILL*eye).toFixed(1)}`);
        if(S.tileOf(u)==='forest')whys.push(`林中 ×${S.SIGHT.IN_FOREST}`);
        // 主将报"基础视距"（＝判定距离），友军报"侦察半径"（薄雾小圈）——两个数本来就不是一回事
        const isC=u===S.commander;
        const visionLine=`视野：${isC?'基础视距':'侦察半径'} ${S.fogRadius(u).toFixed(1)} 格${whys.length?`（${whys.join('，')}）`:''}`;
        // 78：挂着等条件的部队，面板必须写清"等谁、挂了多久"。
        //   这是防 SILENT_STEP 的唯一手段——界面像已下令、兵其实在等，是最难被发现的错：
        //   它不报错、不卡死，只是这一局你少了几支部队，而且要到打输了才会发现。
        const armedTxt=u.armed
          ? `\n待触发：等${u.armed.text} · 已挂 ${Math.max(0,S.simTime-u.armed.since).toFixed(0)} 秒${u.holdFire?' · 伏着不动（被打了才还手并暴露）':''}`
          : (u.holdFire?'\n伏击中：不主动接敌（被打了才还手并暴露位置）':'');
        t=`生命 ${Math.round(u.hp)}/${u.maxHp} · 士气 ${Math.round(u.morale)}（${S.moraleWord(u.morale)}） · 精力 ${Math.round(u.stamina)} · 状态：${u.state}${u.path.length?` · 剩余 ${u.path.length} 格`:''}${grp}\n${edge} · 伤害系数 ×${S.zealOf(u.morale).toFixed(2)}${extras.length?` · ${extras.join(' · ')}`:''}\n阵型：${formTxt}${leadTxt}\n${visionLine}\n认知：${aware}${armedTxt}`;
        }
      }
    }
    if(selected?.team==='blue'&&typeof S.friendlyCampSupport==='function'){
      const support=S.friendlyCampSupport(selected);
      if(support>0)t+='\n营地士气支持 +'+support+' · 同类取最高值';
    }
    if(info.textContent!==t)info.textContent=t;
  }
  function avgMorale(list){
    const alive=list.filter(u=>u.hp>0);
    if(!alive.length)return 0;
    // 优先统计还在战线上的部队；全员溃退时才退回统计溃兵，避免显示为 0
    const steady=alive.filter(u=>!u.isRouted);
    const pool=steady.length?steady:alive;
    return Math.round(pool.reduce((s,u)=>s+u.morale,0)/pool.length);
  }
  // ── 营地情报（U1c）：主地图 / M 键全图 / 小地图 / 悬停 / 战况栏共用的唯一读取口径 ──
  //   情报来源沿用现有迷雾 S.getFog()：营地中心格在 clear/bright 里＝有可靠情报；
  //   否则一律「未探明」——不报归属、不报进度、不画进度条、底色用中性色（不泄露实时敌我归属）。
  //   归属只看 SIM.sites 的 holder（control>=1 蓝、<=-1 红）；progress=|control| 只是进度。
  //   未持有时百分比与进度条最多 99%：Math.round(0.995*100)=100 不再提前报满。
  const SITE_COL={
    mine:   { line:'#8fc0e4', fill:'rgba(71,138,194,.2)',  full:'rgba(71,138,194,.35)', mini:'#8fc0e4' },
    foe:    { line:'#d99a8c', fill:'rgba(186,89,75,.2)',  full:'rgba(186,89,75,.35)', mini:'#d99a8c' },
    neutral:{ line:'#e8d99a', fill:'rgba(232,217,154,.16)',full:'rgba(232,217,154,.28)',mini:'#e8d99a' },
    unknown:{ line:'#9aa095', fill:'rgba(154,160,149,.14)',full:'rgba(154,160,149,.28)',mini:'#9aa095' },
  };
  function siteKnown(s){
    return false; // 没有营地情报接口时不推断归属。
  }
  // 一处营地此刻**可以给人看**的状态：known / holder（blue|red|null）/ progress(0..1) /
  //   pct（未持有 0..99，持有固定 100）/ state（unknown|mine|foe|progress|neutral）/ col（配色）。
  function siteView(s){
    if(typeof S.siteIntel==='function'){
      const i=S.siteIntel(s.id);
      const known=!!i&&i.mode!=='unknown',holder=known?i.owner:null;
      const progress=known&&Number.isFinite(i.progress)?Math.max(0,Math.min(1,i.progress)):0;
      const pct=known&&i.progress!==null?(progress>0?Math.min(99,Math.floor(progress*100+1e-6)):holder?100:0):null;
      const state=!known?'unknown':holder==='blue'?'mine':holder==='red'?'foe':progress>0?'progress':'neutral';
      return {known,holder,progress,pct,state,mode:i?.mode||'unknown',captureSide:i?.captureSide,
        contested:i?.contested,col:!known?SITE_COL.unknown:holder==='blue'?SITE_COL.mine:holder==='red'?SITE_COL.foe:SITE_COL.neutral};
    }
    const known=siteKnown(s);
    const holder=known&&(s.holder==='blue'||s.holder==='red')?s.holder:null;
    const progress=known?Math.max(0,Math.min(1,Number(s.progress)||0)):0;
    const pct=holder?100:Math.min(99,Math.floor(progress*100+1e-6));
    const state=!known?'unknown':holder==='blue'?'mine':holder==='red'?'foe':progress>0.02?'progress':'neutral';
    return {known,holder,progress,pct,state,
      col:!known?SITE_COL.unknown:holder==='blue'?SITE_COL.mine:holder==='red'?SITE_COL.foe:SITE_COL.neutral};
  }
  // 同一状态的文字口径（各界面按自己的长短取用）：未探明 / 我方控制 / 敌方控制 / 控制进度 N%
  function siteText(v){
    if(v.state==='unknown')return '未探明';
    if(v.mode){
      const owner=v.holder==='blue'?'我方控制':v.holder==='red'?'敌方控制':'中立';
      if(v.mode==='lastKnown')return '上次目击 · '+owner;
      const side=v.captureSide==='blue'?'我方':v.captureSide==='red'?'敌方':'';
      return owner+(v.contested?' · 争夺中':side&&v.progress>0?' · '+side+'占领 '+v.pct+'%':'');
    }
    if(v.state==='mine')return '我方控制';
    if(v.state==='foe')return '敌方控制';
    if(v.state==='progress')return `控制进度 ${v.pct}%`;
    return '';
  }

  function siteSummary(){
    return (S.sites||[]).map(s=>{const v=siteView(s);return {id:s.id,name:s.name,
      state:v.mode==='lastKnown'?'unknown':v.state,pct:v.mode==='lastKnown'?null:v.known?v.pct:null};});
  }
  function replayHint(){
    const map=new URLSearchParams(location.search).get('map');
    if(map==='runan'||map==='sishuiguan')return '系统 → 再来一局，重开本图';
    return document.body.classList.contains('is-mobile')
      ? '系统 → 再来一局，换一个随机种子'
      : '系统 → 再来一局，换种子；按住 Shift 重开可保留种子';
  }

  function updateWar(){
    const blueAlive=S.units.filter(u=>u.hp>0).length, redAlive=S.enemies.filter(e=>e.hp>0).length;
    const blueRouted=S.units.filter(u=>u.hp>0&&u.isRouted).length, redRouted=S.enemies.filter(e=>e.hp>0&&e.isRouted).length;
    // 战况面板（54/U1c）：营地逐处看太碎，只报"我几处/敌几处/中立几处/未探明几处 + 进度最高那处多少%"。
    //   统计只认有可靠情报的营地（siteView）：失视的营地不计入我/敌/中立，只计未探明，不泄露实时归属。
    //   措辞用中性的「控制进度」——数据分不清有人在推进还是撤空回落，不写"最烈/争夺"。
    const wb=S.baseOf('blue'), eb=S.baseOf('red');
    const sites=S.sites||[];
    const sv=sites.map(s=>({s,v:siteView(s)}));
    const known=sv.filter(o=>o.v.known&&o.v.mode!=='lastKnown');
    const siteMine=known.filter(o=>o.v.holder==='blue').length, siteHis=known.filter(o=>o.v.holder==='red').length;
    const siteUnknown=sites.length-known.length;
    const siteHot=known.filter(o=>!o.v.holder&&o.v.progress>0.02).sort((a,b)=>b.v.progress-a.v.progress)[0];
    const siteParts=sites.length
      ? [`我 ${siteMine}`,`敌 ${siteHis}`,`中立 ${known.length-siteMine-siteHis}`].concat(siteUnknown?[`未探明 ${siteUnknown}`]:[])
      : [];
    const siteTxt=typeof S.siteIntel==='function'&&sites.length
      ?sv.map(({s,v})=>s.name+' '+siteText(v)).join(' / '):sites.length
      ? siteParts.join(' / ')+(siteHot?`（${siteHot.s.name} 控制进度 ${siteHot.v.pct}%）`:'')
      : '—';
    const baseTxt=b=>!b?'—':(b.owner===b.side?'完好':'失守');
    // 139：有场景时第一行报"这一阶段要干什么"。文案只从 `S.scenario.phases` 取——
    //   界面上不许另写一份目标，否则改了裁决、面板还在说旧的。
    const scn=S.scenario, ph=scn&&Array.isArray(scn.phases)?scn.phases:null;
    const goalTxt=ph&&ph.length
      ? `任务 阶段${S.phase||1}·${(ph[(S.phase||1)-1]||ph[ph.length-1]).title}：${(ph[(S.phase||1)-1]||ph[ph.length-1]).goal}\n`
      : '';
    // 这张图只有我方本营（敌方没有后方），此时不要硬拼一句"敌 —"。
    const baseLine=eb?`本营 我${baseTxt(wb)} / 敌${baseTxt(eb)}`:`本营 ${baseTxt(wb)}`;
    // 52：敌军 3→5 支，"x/3" 这种写死的分母会显示成 "敌军 5/3"。分母一律问 d 层。
    const t=S.result
      ? `战斗结束：${S.resultWhy||''}。`
      : goalTxt+`我方 ${blueAlive}/${S.units.length} · 敌军 ${redAlive}/${S.enemies.length} · 主将 ${S.commanderDown('blue')?(S.commander&&S.commander.leader&&S.commander.leader.captured?'被俘':'阵亡'):'在阵'}\n营地 ${siteTxt}\n${baseLine} · 我方均气 ${avgMorale(S.units)}${blueRouted?` · 溃退 ${blueRouted}`:''} · 敌方均气 ${avgMorale(S.enemies)}${redRouted?` · 溃退 ${redRouted}`:''}`;
    if(warInfo.textContent!==t)warInfo.textContent=t;
  }

  // ── 一支部队 = 一簇单位（2026-10-28 ㊵ 立，2026-10-30 ⑸9 改成阵型）──────
  // 场上仍然只有一条单位记录，这几个点纯属表现：兵力下降 → 队形变稀，
  //   玩家不用读数字就能看出"谁被打残了"。
  // ⑸9：位次不再写死 3×3，改由 TROOP.troopMen 算——它已经把"九兵各自的过渡位次 +
  //   队形朝向旋转"算好了，这里只负责画。**锚点是格中心的世界像素**，不是格左上角：
  //   阵型会跨出本格（线阵约 1.4 格宽），按左上角锚定会让整队偏向左上。
  // 将领（含主将）占模板的第 4 号位，比兵大一圈、带金/银边——**部队没全灭它就一直在**。
  // 67：编制/队形整块归 troop.js（e1），本文件只读它，不再碰任何 `u.men / u.head`。
  function drawCluster(u, ax, ay, d, record) {
    // 158 D3：兵身随挤压同比缩（d 线提供的 bodyOf，8 → 6.8px）。d 线未合入时回退常量，
    //   两条线谁先合都不影响运行；兵心距由 troop.js 的模板管，这里只管画多大。
    const B = TROOP.bodyOf ? TROOP.bodyOf(u) : TROOP.BODY, men = TROOP.troopMen(u, ax, ay, d);
    trackMen(u, men, record, d);
    // 163 ⑤：溃退散跑与行军步伐只叠在**画出来的兵位**上，不写回 troopMen 的结果。
    //   sim 里仍是一点一条记录。相位用 id+兵位号的哈希，不用 Math.random。
    const routed=!!(d&&d.isRouted)&&!reducedMotion;
    if(!d?.isRouted)routSeen.delete(u.id);
    if(routed&&!routSeen.has(u.id))routSeen.set(u.id,S.simTime);
    const march=!reducedMotion&&!routed&&!!(u&&u.path&&u.path.length);
    const gait=(u&&u.type==='骑兵')?1.6:1;
    const hd=(TROOP.headOf&&TROOP.headOf(u))||{x:1,y:0};
    const ha=Math.atan2(hd.y,hd.x);
    const impact=contactMotions.get(u.id);
    const withdrawing=!d.isRouted&&d.motion==='WITHDRAWING'&&d.order==='RETREAT'&&d.path?.length&&d.spd>0;
    let front=null, pulse=0;
    if(impact&&!reducedMotion){
      const age=(fxNow()-impact.t0)/1000;
      if(age>=0&&age<.20){
        pulse=Math.sin(Math.PI*Math.min(1,age/.20));
        front=new Set(men.map((m,i)=>({i,p:(m.x-ax)*impact.dx+(m.y-ay)*impact.dy}))
          .sort((a,b)=>a.p-b.p||a.i-b.i).slice(0,impact.rush?4:3).map(m=>m.i));
      }
    }
    const bounds=impact?{x0:Math.min(...men.map(m=>m.x)),x1:Math.max(...men.map(m=>m.x)),
      y0:Math.min(...men.map(m=>m.y)),y1:Math.max(...men.map(m=>m.y))}:null;
    const drawn=men.map((m,i)=>{
      let x=m.x,y=m.y;
      if(routed){
        const h=hash01(u.id+'#r'+i), t=Math.max(0,S.simTime-(routSeen.get(u.id)??S.simTime));
        const amp=Math.min(1,t/3)*S.TILE*2;
        const ang=ha+Math.PI+(h-.5)*2.4;   // 背向正面，各兵方向略不同
        const rad=amp*(.5+h*.5);
        x+=Math.cos(ang)*rad; y+=Math.sin(ang)*rad;
      }else if(march){
        const step=Math.sin(S.simTime*8+hash01(u.id+'#g'+i)*Math.PI*2)*.5*gait;
        if(withdrawing){x-=hd.y*step;y+=hd.x*step;}else y+=step;
      }
      if(front?.has(i)){
        const shift=B*(impact.rush?.8:.38)*pulse;
        x=Math.max(bounds.x0,Math.min(bounds.x1,x+impact.dx*shift));
        y=Math.max(bounds.y0,Math.min(bounds.y1,y+impact.dy*shift));
      }
      // 行军微摆、后撤和受击位移可能把已经在岸上的兵推出岸线。只取消越界的这一笔。
      if((x!==m.x||y!==m.y)&&S.tileBase(Math.floor(x/S.TILE),Math.floor(y/S.TILE))==='river'){
        x=m.x;y=m.y;
      }
      return {x,y,leader:m.leader,kind:m.kind};
    });
    const positions=drawn.map(m=>({x:m.x,y:m.y}));
    pickPainted.set(u.id,{mode:record?'live':'lagged',positions});
    if(record)lastDrawn.set(u.id,positions);
    // 不画底衬：试过一层半透明暗底，结果整个簇立刻又变成一个"棋子方块"，
    //   多单位的意义就没了。现在只靠兵自己的深描边把队形和地面分开。
    // 105：兵从正方形改成**竖条 + 头**。铺开之后每个兵 8px、间距 11.8px，
    //   纯方块在一堆里读不出"人"（实机截图：像撒了一地的色块）。竖矩形 + 顶部一块亮头，
    //   第一眼就是"站着的人"；宽度收 22% 也让缝看起来比实际宽一点，不必再缩间距。
    //   宽度/头高都是 BODY 的比例，不写死像素 —— 改兵身时比例不变。
    if(ink?.group(ctx,{u,d,drawn,B,ha,march,hit:pulse,clock:S.simTime,
        combat:record&&!routed&&S.isEngaged(u),routed,still:reducedMotion,
        shot:record&&!routed&&bowRelease.get(u.id),now:fxT0,front}))return;
    const W = B * .78, H = B;
    for (const m of drawn) {
      if (m.leader) continue;
      ctx.fillStyle = '#10171a'; ctx.fillRect(m.x - W / 2 - .45, m.y - H / 2 - .45, W + .9, H + .9);
      ctx.fillStyle = routed?'#78847f':((u && u.color) || '#8a8f8a'); ctx.fillRect(m.x - W / 2, m.y - H / 2, W, H);
      ctx.fillStyle = 'rgba(255,255,255,.34)';
      ctx.fillRect(m.x - W * .22, m.y - H / 2 + H * .10, W * .44, H * .26);
      drawSilhouette(u, m, B, ha);
    }
    // 将只比兵大一圈（+0.6），靠颜色区分而不是靠尺寸：做太大就会压到相邻兵位，
    //   整簇糊成一团，多单位反而看不出来（实机截图后定的尺寸）
    for (const m of drawn) {
      if (!m.leader) continue;
      const L = B + .6, isC = m.kind === 'commander';
      ctx.fillStyle = '#141108'; ctx.fillRect(m.x - L / 2 - .9, m.y - L / 2 - .9, L + 1.8, L + 1.8);
      ctx.fillStyle = routed?'#8b9590':(isC ? '#e8c65a' : '#b9c6cd'); ctx.fillRect(m.x - L / 2, m.y - L / 2, L, L);
      ctx.fillStyle = isC ? '#4a3a12' : '#31403f'; ctx.fillRect(m.x - L / 2 + 1.2, m.y - L / 2 + 1.2, L - 2.4, L - 2.4);
      ctx.fillStyle = isC ? '#f8ea9f' : '#eef4f6';
      ctx.fillRect(m.x - .9, m.y - .9, 1.8, 1.8);
    }
  }
  // 163 ③：兵种剪影。笔画全部按 B（随挤压缩的兵身）算，不写死像素。
  function drawSilhouette(u, m, B, ha){
    const type=(u&&u.type)||'枪兵';
    ctx.strokeStyle='rgba(16,24,22,.9)';ctx.fillStyle='rgba(16,24,22,.85)';
    ctx.lineWidth=Math.max(.8,B*.16);
    if(type==='枪兵'){
      const ca=Math.cos(ha),sa=Math.sin(ha);
      ctx.beginPath();
      ctx.moveTo(m.x-ca*B*.42-sa*B*.10,m.y-sa*B*.42+ca*B*.10);
      ctx.lineTo(m.x+ca*B*.72,m.y+sa*B*.72);
      ctx.stroke();
    }else if(type==='弓兵'){
      ctx.beginPath();
      ctx.arc(m.x,m.y,B*.46,ha-.95,ha+.95);
      ctx.stroke();
      // 弓弦：一条短直线，和弧一起才读成"弓"
      ctx.beginPath();
      const ax=m.x+Math.cos(ha-.95)*B*.46, ay=m.y+Math.sin(ha-.95)*B*.46;
      const bx=m.x+Math.cos(ha+.95)*B*.46, by=m.y+Math.sin(ha+.95)*B*.46;
      ctx.moveTo(ax,ay);ctx.lineTo(bx,by);ctx.stroke();
    }else if(type==='骑兵'){
      // 马身横向画宽，朝向由 ha 的正负决定左右，不随镜头转
      const w=B*1.5,h=B*.42;
      ctx.fillRect(m.x-w/2,m.y+h*.1,w,h);
      ctx.fillRect(m.x+(Math.cos(ha)>=0?w*.32:-w*.46),m.y-h*.5,B*.22,h*.75);
    }
    ctx.lineWidth=1;
  }

  // 每格地面的填充矩形。**故意比格子大一圈**（左右各 0.5 世界像素）：
  //   滚轮缩放到非整数倍率时，两个相邻 fillRect 的边缘各自抗锯齿，中间会透出一条
  //   背景色的细缝——那就是"缩放后还能看见的格线"。让它俩重叠半像素，缝就没了。
  //   单独抽成函数并导出（UI.tileRect），是为了让测试能盯住"相邻格必须重叠"这条。
  const TILE_PAD = .5;
  function tileRect(x, y){
    return { x: x * S.TILE - TILE_PAD, y: y * S.TILE - TILE_PAD,
             w: S.TILE + TILE_PAD * 2, h: S.TILE + TILE_PAD * 2 };
  }

  // ── 视野环（2026-10-28 ㊸）────────────────────────────────────
  // 选中部队时，沿 VISION_RAYS 条射线往外走，走到"看不清为止"，端点连成一条虚线。
  // 它和 canSee / 迷雾用的是同一个 visionRadius 与 losCap，所以这条线**就是判定边界**：
  //   山脊后面、林子后面会直接塌进来一个缺口。这就是"地形影响视野"在画面上的样子——
  //   不需要玩家去读数字，也不需要另建一套"视野预览"公式（另建就必然和判定分叉）。
  // 缓存键里的 guard 现在是 0/1 派生量（2026-11-23 起戒备不加视野），留着只是便宜——
  //   真要按状态区分，用 stance 更直白。
  const VISION_RAYS = 72;
  let visionCache = { key: '', pts: [] };
  function visionPolygon(u) {
    const key = `${u.id}|${Math.round(u.x)}|${Math.round(u.y)}|${u.stance}|${u.facing}`;
    if (visionCache.key === key) return visionCache.pts;
    const R = S.fogRadius(u), pts = [];
    const ox = Math.round(u.x), oy = Math.round(u.y);
    for (let i = 0; i < VISION_RAYS; i++) {
      const a = i / VISION_RAYS * Math.PI * 2, dx = Math.cos(a), dy = Math.sin(a);
      let r = R;
      for (let t = .5; t <= R; t += .5) {
        const x = Math.round(u.x + dx * t), y = Math.round(u.y + dy * t);
        if (!S.inside(x, y) || t > S.losCap(ox, oy, x, y)) { r = t; break; }
      }
      pts.push({ x: (u.cx == null ? u.x : u.cx) + dx * r, y: (u.cy == null ? u.y : u.cy) + dy * r });
    }
    visionCache = { key, pts };
    return pts;
  }

  // ── 地形：一次烘成"一张画"，之后每帧只贴一张图 ──────────────────────
  // 65（上司："不行 还是都是方块，我希望地图更自然一些"）——把"格"从画面上拆掉。
  //   64 及以前是"逐格填底色 + 每格一个图元"：格是 28px 的硬边界，一格一个色块、一格一棵树、
  //   一格一道脊线，抖得再狠也还是一盘贴砖。这次三条一起换掉：
  //   ① 底图**逐像素**成像（世界 1/2 分辨率，再双线性放大 2 倍）：每像素先用噪声把采样坐标
  //      推歪 8~9 像素（域扭曲）再去查地形 —— 林地/山/洼地的边界成了歪的曲线，直角台阶没了；
  //      配色叠三层噪声（大斑块 / 中起伏 / 细颗粒）+ **高程梯度打光**，地面不再是一块死绿。
  //   ② 树/石/水纹按**世界坐标散点**画（9px 起，位置全由哈希给），密度取自**模糊后的掩膜**：
  //      林缘是一圈渐稀的树而不是一刀切；冠幅 6~13px 随机、两三个圆叠出来 —— 读成"林冠"。
  //   ③ 山不再画"北亮脊 + 南暗脚"的逐格描边：梯度光影已经把山形立起来了，散点只补岩粒。
  //
  // 判定层一个数没动：地形还是那些格，寻路 / 视野 / 迷雾照旧按格算，被改的只有"长什么样"。
  // 烘图仍然只做一次（换图才重建，63 起就是这么定的）；成像失败（node 桩 / 内存不够）
  //   退回逐格平涂 —— 没有有机感，但功能和判定一模一样。
  const TYPES = Object.keys(S.colors);
  const TYPE_IX = {};
  TYPES.forEach((t, i) => { TYPE_IX[t] = i; });
  const tix = n => (TYPE_IX[n] === undefined ? 0 : TYPE_IX[n]);
  const T_PLAIN = tix('plain'), T_ROAD = tix('road'), T_FOREST = tix('forest'),
        T_HILL = tix('hill'), T_MARSH = tix('marsh'), T_RIVER = tix('river'), T_BRIDGE = tix('bridge');
  const TYPE_RGB = TYPES.map(name => {
    const n = parseInt(S.colors[name].slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  });
  // 整数哈希：散点位置用它。原来那套 Math.sin 哈希在成像里要跑几百万次，慢一个数量级。
  function h2(i, j) {
    let n = (Math.imul(i, 374761393) + Math.imul(j, 668265263)) | 0;
    n = Math.imul(n ^ (n >>> 13), 1274126177) | 0;
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
  }

  // ── 场：地形编号 + 高程 + 林地/山地密度（逐格算一次，之后逐像素双线性取样）──
  // 为什么要有"场"：逐格数据是硬的（0 或 1），画面要的是连续的（0.0~1.0）。
  //   模糊两遍之后，林缘/山脚就有了"渐稀"的过渡 —— 树按密度撒才不会一刀切。
  const clampI = (v, n) => (v < 0 ? 0 : v >= n ? n - 1 : v);
  function blurBox(a, C, R, passes) {
    const tmp = new Float32Array(a.length);
    for (let p = 0; p < passes; p++) {
      for (let y = 0; y < R; y++) for (let x = 0; x < C; x++) {
        const i = y * C + x;
        tmp[i] = (a[y * C + (x > 0 ? x - 1 : 0)] + a[i] + a[y * C + (x < C - 1 ? x + 1 : C - 1)]) / 3;
      }
      for (let y = 0; y < R; y++) for (let x = 0; x < C; x++) {
        const i = y * C + x;
        a[i] = (tmp[(y > 0 ? y - 1 : 0) * C + x] + tmp[i] + tmp[(y < R - 1 ? y + 1 : R - 1) * C + x]) / 3;
      }
    }
  }
  let fieldCache = null, fieldKey = '';
  function fields() {
    const key = `${S.COLS}x${S.ROWS}#${S.SEED || ''}`;
    if (fieldCache && fieldKey === key) return fieldCache;
    const C = S.COLS, R = S.ROWS, N = C * R;
    const id = new Uint8Array(N), gid = new Uint8Array(N);
    const elev = new Float32Array(N), tree = new Float32Array(N), rock = new Float32Array(N);
    for (let y = 0; y < R; y++) for (let x = 0; x < C; x++) {
      // 98：森林住 cover 层。底图编号取"地表"，高程/岩石只按 base，树密度只按 cover，
      //   这样坡上林＝山体打光 + 岩石 + 树，而不是把高地整格涂成深绿（Q12/Q22）。
      const bt = S.tileBase ? S.tileBase(x, y) : S.terrain[y][x];
      const wood = S.isForest ? S.isForest(x, y) : (S.terrain[y][x] === 'forest');
      const bk = tix(bt), k = wood ? T_FOREST : bk, i = y * C + x;
      id[i] = k;
      // gid ＝ 只给底图用的"地面类型"：路/桥/河并进平地。
      //   它们不按格染色，而是由 paintRoads / paintBridge / paintRiver 当带子画在底图之上；
      //   底图若还按格涂一层路色，带子两侧就会漏出方形残影。
      gid[i] = (k === T_ROAD || k === T_RIVER || k === T_BRIDGE) ? T_PLAIN : k;
      // 高程只用来打光：高地抬起来、洼地和水压下去。**不参与任何判定**（判定用 S.HEIGHT）
      elev[i] = bk === T_HILL ? 1 : bk === T_MARSH ? -.5 : (bk === T_RIVER ? -.8 : 0);
      tree[i] = wood ? 1 : 0;
      rock[i] = bk === T_HILL ? 1 : 0;
    }
    blurBox(elev, C, R, 2); blurBox(tree, C, R, 2); blurBox(rock, C, R, 2);
    fieldCache = { id, gid, elev, tree, rock, C, R };
    fieldKey = key;
    return fieldCache;
  }
  // 世界像素 → 场（按格中心做双线性）。格心在 (x+.5)·TILE，所以先减半格再取整数部分。
  function fieldAt(arr, C, R, wx, wy) {
    const T = S.TILE;
    const fx = wx / T - .5, fy = wy / T - .5;
    let x0 = Math.floor(fx), y0 = Math.floor(fy);
    const sx = fx - x0, sy = fy - y0;
    const x1 = clampI(x0 + 1, C), y1 = clampI(y0 + 1, R);
    x0 = clampI(x0, C); y0 = clampI(y0, R);
    const a = arr[y0 * C + x0], b = arr[y0 * C + x1], c = arr[y1 * C + x0], d = arr[y1 * C + x1];
    return (a * (1 - sx) + b * sx) * (1 - sy) + (c * (1 - sx) + d * sx) * sy;
  }
  function typeAtWorld(F, wx, wy) {
    const T = S.TILE;
    return F.id[clampI(wy / T | 0, F.R) * F.C + clampI(wx / T | 0, F.C)];
  }

  // ── 底图：逐像素成像 ───────────────────────────────────────────────
  // BASE_DIV = 2：算 1792×1344 个像素（世界的一半），再双线性放大 2 倍。
  //   为什么不在世界分辨率上算：4 倍像素、4 倍时间，而底图本来就该是"柔和的"，放大那步
  //   正好把像素级锯齿化开；真正的锐度交给上面那层散点细节。
  const BASE_DIV = 2;
  function paintBase(g) {
    const C = S.COLS, R = S.ROWS, TT = S.TILE;
    const W = Math.ceil(C * TT / BASE_DIV), H = Math.ceil(R * TT / BASE_DIV);
    let cv = null, cg = null, img = null;
    try {
      cv = document.createElement('canvas'); cv.width = W; cv.height = H;
      cg = cv.getContext('2d');
      img = (cg && cg.createImageData) ? cg.createImageData(W, H) : null;
    } catch (_) { img = null; }
    if (!img || !img.data) return false;              // node 桩 / 内存不够 → 交给逐格平涂
    const F = fields(), d = img.data, gid = F.gid;
    for (let j = 0; j < H; j++) {
      const wy = (j + .5) * BASE_DIV;
      let o = j * W * 4;
      for (let i = 0; i < W; i++, o += 4) {
        const wx = (i + .5) * BASE_DIV;
        // ① 域扭曲：两组低频噪声各管一个方向，把采样点推歪 ±11 像素（两倍频叠加，最大 ±23）。
        //   位移量必须**跟格宽同量级**，不然 28px 的直角台阶只是被"晃"了一下，还是台阶。
        //   路和河不走这条路——它们由 paintRoads / paintRiver 当"带子"画，见下。
        const sx = wx + (vnoise(wx + 31, wy + 17, 72) - .5) * 44 + (vnoise(wx + 9, wy + 47, 27) - .5) * 20;
        const sy = wy + (vnoise(wx + 73, wy + 59, 66) - .5) * 44 + (vnoise(wx + 55, wy + 11, 25) - .5) * 20;
        const tx = clampI(sx / TT | 0, C), ty = clampI(sy / TT | 0, R);
        const k = gid[ty * C + tx];                    // gid：路/桥/河已经并进 plain
        const rgb = TYPE_RGB[k] || TYPE_RGB[0];
        let r = rgb[0], gg = rgb[1], bb = rgb[2];
        // ② 三层色阶：大斑块（150px）定调、中起伏（46px）破均、细颗粒（8px）当土质
        let lum = (vnoise(wx + 5, wy + 91, 150) - .5) * 12
                + (vnoise(wx + 41, wy + 7, 44) - .5) * 14
                + (vnoise(wx + 3, wy + 63, 9) - .5) * 8;
        // ③ 高程光影：西北受光、东南背光。山形自己浮出来，不用再去描一圈台阶边。
        lum += (fieldAt(F.elev, C, R, sx - 14, sy - 14) - fieldAt(F.elev, C, R, sx + 14, sy + 14)) * 52;
        // ④ 材质微差：洼地更闷、林地更暗（都在 lum 上做，不另调色板）
        if (k === T_MARSH) lum += (vnoise(wx + 29, wy + 43, 13) - .5) * 8 - 2;
        else if (k === T_FOREST) lum -= 3;
        else if (k === T_HILL) {
          // 山体内部必须有自己的起伏：只靠上面那层"整块山"的梯度，一大片山就是一块平灰板。
          //   拿两层噪声当假高程，再沿西北→东南求差打光 —— 坡、沟、脊就出来了。
          const a1 = vnoise(wx - 7, wy - 7, 17), a2 = vnoise(wx - 7, wy - 7, 7);
          const b1 = vnoise(wx + 7, wy + 7, 17), b2 = vnoise(wx + 7, wy + 7, 7);
          lum += ((a1 * .6 + a2 * .4) - (b1 * .6 + b2 * .4)) * 54
               + (vnoise(wx + 7, wy + 23, 9) - .5) * 12;
        }
        // ⑤ 交界过渡：离格线 9px 以内才掺邻格颜色（最多掺 55%）。
        //   没有这一步，地形交界在像素级是一条硬边，放大后看着像贴纸剪出来的。
        const fx = sx - tx * TT, fy = sy - ty * TT;
        const BW = 9;
        let w = 0, nk = k;
        if (fx < BW) { nk = gid[ty * C + clampI(tx - 1, C)]; w = (BW - fx) / BW; }
        else if (fx > TT - BW) { nk = gid[ty * C + clampI(tx + 1, C)]; w = (fx - TT + BW) / BW; }
        if (fy < BW) { const w2 = (BW - fy) / BW; if (w2 > w) { nk = gid[clampI(ty - 1, R) * C + tx]; w = w2; } }
        else if (fy > TT - BW) { const w2 = (fy - TT + BW) / BW; if (w2 > w) { nk = gid[clampI(ty + 1, R) * C + tx]; w = w2; } }
        if (nk !== k) {
          const c2 = TYPE_RGB[nk], a = w * .55;
          r = r * (1 - a) + (c2[0] + lum) * a;
          gg = gg * (1 - a) + (c2[1] + lum) * a;
          bb = bb * (1 - a) + (c2[2] + lum) * a;
        } else { r += lum; gg += lum; bb += lum; }
        // 大尺度"干/湿"色相：一大片偏黄（干草）、一大片偏青（阴湿）。
        //   只调明暗永远是同一块绿布；真实地面是**色相**在变，这是让它不像贴图的关键一层。
        const dry = vnoise(wx + 101, wy + 13, 95) - .5;
        r += dry * 17; gg += dry * 5; bb -= dry * 13;
        // 亮处偏暖、暗处偏冷：只加同一个数会显得发灰
        r += lum * .07; bb -= lum * .07;
        d[o] = r < 0 ? 0 : r > 255 ? 255 : r;
        d[o + 1] = gg < 0 ? 0 : gg > 255 ? 255 : gg;
        d[o + 2] = bb < 0 ? 0 : bb > 255 ? 255 : bb;
        d[o + 3] = 255;
      }
    }
    cg.putImageData(img, 0, 0);
    g.imageSmoothingEnabled = true;
    g.drawImage(cv, 0, 0, C * TT, R * TT);
    g.imageSmoothingEnabled = false;
    return true;
  }

  // ── 河：从格数据反推一条**中心线**，当带子画 ─────────────────────────
  // 为什么不逐像素查格：河只有 1~3 格宽，域扭曲一推就断成几截。
  //   河本身是"一条流"，世界生成时就是逐行摆动的中心线，这里把它读回来再平滑一遍，
  //   画出来是一条连续曲线——28px 的台阶自然消失。
  // 试过另一条路（把水做成模糊掩膜再掺色）：半径小了不起作用，半径大了 1 格宽的河会被抹淡，
  //   实测台阶还在、水还变虚了。窄的东西必须走矢量，宽的东西才适合走场。
  let riverCache = null, riverKey = '';
  function riverProfile() {
    const key = `${S.COLS}x${S.ROWS}#${S.SEED || ''}`;
    if (riverCache && riverKey === key) return riverCache;
    const F = fields(), C = F.C, R = F.R, TT = S.TILE;
    const rows = new Array(R).fill(null);
    for (let y = 0; y < R; y++) {
      let lo = -1, hi = -1;
      for (let x = 0; x < C; x++) {
        const k = F.id[y * C + x];
        // **桥格不算水**：桥比河宽（跨河＋两岸各一列），把它算进去，桥所在那两行就成了
        //   "河宽 = 河＋两格"，画出来是一个气球鼓包（65 实机截图里一眼就看见）。
        //   整行没有水格＝那一行交给下面的线性补，河从桥底下照常流过。
        if (k === T_RIVER) { if (lo < 0) lo = x; hi = x; }
      }
      if (lo >= 0) rows[y] = { c: (lo + hi + 1) / 2 * TT, w: (hi - lo + 1) * TT };
    }
    let first = -1, last = -1;
    for (let y = 0; y < R; y++) if (rows[y]) { if (first < 0) first = y; last = y; }
    if (first >= 0) {
      for (let y = first; y <= last; y++) if (!rows[y]) {          // 缺行 → 线性补，否则河会断
        let a = y - 1; while (a > first && !rows[a]) a--;
        let b = y + 1; while (b < last && !rows[b]) b++;
        const ra = rows[a], rb = rows[b];
        rows[y] = (ra && rb) ? { c: ra.c + (rb.c - ra.c) * ((y - a) / (b - a)), w: ra.w + (rb.w - ra.w) * ((y - a) / (b - a)) } : (ra || rb);
      }
      const raw = rows.map(r => r && r.c);
      for (let y = first; y <= last; y++) {                        // 5 点滑平均：河是流出来的
        let s = 0, n = 0;
        for (let dd = -2; dd <= 2; dd++) { const v = raw[y + dd]; if (v != null) { s += v; n++; } }
        if (n && rows[y]) rows[y].c = s / n;
      }
    }
    riverCache = { rows, first, last }; riverKey = key;
    return riverCache;
  }
  function onWater(wx, wy) {
    const TT = S.TILE;
    // 网格河（`SIM.gridRiver`）：按格查，不按带子。带子口径在网状的河上会把陆地算成水。
    if (S.gridRiver) {
      const x = Math.floor(wx / TT), y = Math.floor(wy / TT);
      if (x < 0 || y < 0 || x >= S.COLS || y >= S.ROWS) return false;
      return (S.tileBase ? S.tileBase(x, y) : S.terrain[y][x]) === 'river';
    }
    const rp = riverProfile();
    const y = Math.floor(wy / TT);
    if (y < rp.first || y > rp.last) return false;
    const r = rp.rows[y];
    return !!r && Math.abs(wx - r.c) < r.w * .46;
  }
  // 网格河：把每一格水拼成一条路径，再用**模糊**化开直角。
  //   为什么不用描边：这张图没有"一条中心线"（Y 形河网 + 逐格变宽），描边画不出来；
  //   为什么不用"低分辨率掩膜放大"：那要再开两张 1500×1100 的画布，而这一步只是烘图时跑一次，
  //   直接对路径做三次模糊（岸 / 水 / 浅光）更省内存，边也更软。
  function paintRiverCells(g) {
    const C = S.COLS, R = S.ROWS, TT = S.TILE;
    const p = new Path2D();
    let any = false;
    for (let y = 0; y < R; y++) for (let x = 0; x < C; x++) {
      if (S.tileBase(x, y) === 'river') { p.rect(x * TT, y * TT, TT, TT); any = true; }
    }
    if (!any) return;
    g.save();
    const blur = (v) => { try { g.filter = 'blur(' + v + 'px)'; } catch (_) { g.filter = 'none'; } };
    // 模糊半径必须**接近半格**（28px/2）：半径小了 28px 的直角还在，就是 90 轮那种"方块河"；
    //   半径大了窄河（本图最窄 3 格）会被糊成一条淡带。三遍半径递减＝岸宽、水实、浅光。
    blur(15); g.fillStyle = '#3f5f6a'; g.fill(p);           // 岸：垫宽一圈、压暗
    blur(10); g.fillStyle = '#4a7d8f'; g.fill(p);           // 水：本色
    blur(6); g.globalAlpha = .40; g.fillStyle = '#538894'; g.fill(p);   // 浅光
    g.globalAlpha = 1; g.filter = 'none';
    g.restore();
  }
  function paintRiver(g) {
    if (S.gridRiver) return paintRiverCells(g);
    const rp = riverProfile(), TT = S.TILE;
    if (rp.first < 0) return;
    g.lineCap = 'round';
    // 三遍：岸（暗、宽）→ 水（本色）→ 水面薄光。岸这一遍是关键——水陆之间要有一段过渡，
    //   一刀切才是"方块感"的来源。
    for (const [k, col] of [[1.20, '#3f5f6a'], [1.04, '#4a7d8f'], [0.74, '#538894']]) {
      g.strokeStyle = col;
      for (let y = rp.first; y < rp.last; y++) {
        const a = rp.rows[y], b = rp.rows[y + 1];
        if (!a || !b) continue;
        g.lineWidth = Math.min(a.w, b.w) * k;
        g.beginPath(); g.moveTo(a.c, (y + .5) * TT); g.lineTo(b.c, (y + 1.5) * TT); g.stroke();
      }
    }
    g.lineCap = 'butt';
  }

  // ── 路：把路格连成折线 → 去抖 → 圆角描边 ─────────────────────────
  // 逐格填色时，路是一条 28px 的直角折线，每个拐弯都是一个方块角；岔口是一个方形补丁。
  // 改矢量后有个坑要记：路格本身是"走一格挪一下"的，直接 Chaikin 会把每格的小折圆成
  //   **正弦波**（实测整条路像蛇）。所以顺序必须是 先去抖（三角窗滑平均）→ 再抽稀 → 最后圆角。
  let roadCache = null, roadKey = '';
  function smoothPath(pts, radius) {
    if (pts.length < 3) return pts;
    const out = [];
    for (let i = 0; i < pts.length; i++) {
      let sx = 0, sy = 0, sw = 0;
      for (let d = -radius; d <= radius; d++) {
        const j = i + d;
        if (j < 0 || j >= pts.length) continue;
        const w = radius + 1 - Math.abs(d);
        sx += pts[j][0] * w; sy += pts[j][1] * w; sw += w;
      }
      out.push([sx / sw, sy / sw]);
    }
    // 两端必须**钉回原位**：滑平均会把端点往内拽，路和桥头/岔口之间就裂开一道缝（实机见到过）
    out[0] = [pts[0][0], pts[0][1]];
    out[out.length - 1] = [pts[pts.length - 1][0], pts[pts.length - 1][1]];
    return out;
  }
  function simplify(pts, tol) {
    if (pts.length < 3) return pts;
    const keep = new Uint8Array(pts.length);
    keep[0] = keep[pts.length - 1] = 1;
    const stack = [[0, pts.length - 1]];
    while (stack.length) {
      const sg = stack.pop(), i = sg[0], j = sg[1];
      if (j - i < 2) continue;
      const ax = pts[i][0], ay = pts[i][1], bx = pts[j][0], by = pts[j][1];
      const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1;
      let best = -1, bi = -1;
      for (let k = i + 1; k < j; k++) {
        const d = Math.abs((pts[k][0] - ax) * dy - (pts[k][1] - ay) * dx) / L;
        if (d > best) { best = d; bi = k; }
      }
      if (best > tol) { keep[bi] = 1; stack.push([i, bi], [bi, j]); }
    }
    return pts.filter((_, i) => keep[i]);
  }
  function chaikin(p, iters) {
    let a = p;
    for (let k = 0; k < iters && a.length > 2; k++) {
      const q = [a[0]];
      for (let i = 0; i < a.length - 1; i++) {
        const u = a[i], v = a[i + 1];
        q.push([u[0] * .75 + v[0] * .25, u[1] * .75 + v[1] * .25]);
        q.push([u[0] * .25 + v[0] * .75, u[1] * .25 + v[1] * .75]);
      }
      q.push(a[a.length - 1]);
      a = q;
    }
    return a;
  }
  function roadPaths() {
    const key = `${S.COLS}x${S.ROWS}#${S.SEED || ''}`;
    if (roadCache && roadKey === key) return roadCache;
    const F = fields(), C = F.C, R = F.R;
    const isR = (x, y) => (x < 0 || y < 0 || x >= C || y >= R) ? false : F.id[y * C + x] === T_ROAD;
    const seen = new Uint8Array(C * R);
    const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    const deg = (x, y) => { let n = 0; for (const [dx, dy] of DIRS) if (isR(x + dx, y + dy)) n++; return n; };
    const paths = [];
    const starts = [];
    for (let y = 0; y < R; y++) for (let x = 0; x < C; x++) if (isR(x, y) && deg(x, y) !== 2) starts.push([x, y]);
    for (let y = 0; y < R; y++) for (let x = 0; x < C; x++) if (isR(x, y) && deg(x, y) === 2) starts.push([x, y]);
    for (const [sx0, sy0] of starts) {
      if (seen[sy0 * C + sx0]) continue;
      let cx = sx0, cy = sy0;
      const pts = [[cx, cy]];
      seen[cy * C + cx] = 1;
      for (;;) {
        const prev = pts.length > 1 ? pts[pts.length - 2] : null;
        let nx = -1, ny = -1;
        if (prev) {                                     // 先试直行，再试转弯：直路不被岔口截成锯齿
          const dx = cx - prev[0], dy = cy - prev[1];
          if (isR(cx + dx, cy + dy) && !seen[(cy + dy) * C + cx + dx]) { nx = cx + dx; ny = cy + dy; }
        }
        if (nx < 0) for (const [dx, dy] of DIRS) {
          if (isR(cx + dx, cy + dy) && !seen[(cy + dy) * C + cx + dx]) { nx = cx + dx; ny = cy + dy; break; }
        }
        if (nx < 0) break;
        cx = nx; cy = ny; seen[cy * C + cx] = 1; pts.push([cx, cy]);
      }
      if (pts.length > 1) paths.push(pts);
    }
    // 世界像素 + 三步处理；短于 2 段的残段（数据里的单格毛刺）直接丢
    const out = [];
    for (const seg of paths) {
      if (seg.length < 2) continue;
      const px = seg.map(([x, y]) => [(x + .5) * S.TILE, (y + .5) * S.TILE]);
      out.push(chaikin(simplify(smoothPath(px, 3), S.TILE * .3), 2));
    }
    roadCache = out; roadKey = key;
    return out;
  }
  function paintRoads(g) {
    const paths = roadPaths(), TT = S.TILE;
    // 不用 stroke 描边：描边出来是一条**充气管**，两端还是圆的，一看就是画的符号。
    // 改成沿路径每 6px 铺一个抖过位置/大小的小圆 —— 圆与圆叠起来是一条连续的土路，
    //   边缘是毛的（像被踩出来的），不是一条切线。
    const ROAD_TONES = ['#b29b73', '#ab946c', '#b7a179'];
    const stamp = (p, rMul, color, seedOff) => {
      g.fillStyle = color;
      let idx = seedOff;
      for (let i = 0; i < p.length - 1; i++) {
        const a = p[i], b = p[i + 1];
        const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const n = Math.max(1, Math.ceil(L / 6));
        for (let k = 0; k < n; k++, idx++) {
          const t = k / n;
          const x = a[0] + (b[0] - a[0]) * t + (h2(idx * 977 + 13, idx * 31 + 7) - .5) * 2.6;
          const y = a[1] + (b[1] - a[1]) * t + (h2(idx * 61 + 7, idx * 97 + 3) - .5) * 2.6;
          const r = TT * (.29 + h2(idx * 17 + 3, idx * 23 + 11) * .10) * rMul;
          g.beginPath(); g.arc(x, y, r, 0, 6.2832); g.fill();
        }
      }
    };
    for (const p of paths) stamp(p, 1.16, 'rgba(128,106,72,.55)', 0);   // 路肩（磨损带）
    let q = 0;
    for (const p of paths) { stamp(p, 1.0, ROAD_TONES[q++ % 3], 1); }    // 路面
    for (const p of paths) stamp(p, .74, 'rgba(198,178,140,.35)', 2);    // 中间被踩实的那一道
    // 车辙：两道很淡的断续线，跟法线偏 ±0.15 格。虚线密一点、透明一点，别读成车道线
    g.strokeStyle = 'rgba(110,90,60,.22)'; g.lineWidth = 1.3; g.setLineDash([5, 7]);
    for (const p of paths) {
      const nr = p.map((v, i) => {
        const a = p[Math.max(0, i - 1)], b = p[Math.min(p.length - 1, i + 1)];
        const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
        return [-dy / L, dx / L];
      });
      for (const sg of [-1, 1]) {
        g.beginPath();
        for (let i = 0; i < p.length; i++) {
          const x = p[i][0] + nr[i][0] * TT * .15 * sg, y = p[i][1] + nr[i][1] * TT * .15 * sg;
          i ? g.lineTo(x, y) : g.moveTo(x, y);
        }
        g.stroke();
      }
    }
    g.setLineDash([]);
  }

  // ── 桥：人做的桥面，就该是清楚的木板 —— 不做模糊 ─────────────────────
  // 65 重写。原来"每个桥格铺一块 28px 板色方块"，拼出来是一座 2 格粗的**褐色方盒**，
  //   横在一条 1 格宽的河上、两端各伸出去一格草地——地形换成有机底图之后，全画面最"方"的就是它。
  //   判定没动（桥格照旧可走）；改的只是画法：把桥格连通成一座，只在**水上**铺一条 ~24px 厚的
  //   木板道，上下边线每 6px 抖一点（不是直尺画的长方形），板缝锚世界坐标跨格连续，
  //   两端各垫一块石座收口。**"桥比河宽"这条数据没改**（写地图的规矩就是跨河＋两岸各一列），
  //   只是画出来不再是一整块板砖。
  function paintBridges(g) {
    const F = fields(), C = F.C, R = F.R, TT = S.TILE, rp = riverProfile();
    const seen = new Uint8Array(C * R);
    const jit = (k) => (h2(k, 7) - .5) * 3;                 // 边线抖动 ±1.5px
    for (let y0 = 0; y0 < R; y0++) for (let x0 = 0; x0 < C; x0++) {
      const i0 = y0 * C + x0;
      if (F.id[i0] !== T_BRIDGE || seen[i0]) continue;
      // 一座桥＝一个四连通块，顺手取包围盒
      const stk = [i0]; seen[i0] = 1;
      let xa = x0, xb = x0, ya = y0, yb = y0;
      while (stk.length) {
        const i = stk.pop(), cx = i % C, cy = (i - cx) / C;
        if (cx < xa) xa = cx; if (cx > xb) xb = cx;
        if (cy < ya) ya = cy; if (cy > yb) yb = cy;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = cx + dx, ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= C || ny >= R) continue;
          const j = ny * C + nx;
          if (F.id[j] === T_BRIDGE && !seen[j]) { seen[j] = 1; stk.push(j); }
        }
      }
      const horiz = (xb - xa) >= (yb - ya);      // 桥面沿东西（本项目河是纵向的，这是常态）
      const cwx = (xa + xb + 1) / 2 * TT, cwy = (ya + yb + 1) / 2 * TT;
      if (!horiz) {
        // 竖向桥（桥面沿南北，跨东西向的水）。本图四座桥里三座是这种，worldgen 从不生成，
        //   原来这里"整格铺木色"——铺出来是一块 3×6 格的方形木砖，横看竖看都是方块。
        //   改成沿南北铺一条木板道：板宽取桥格宽减边、板缝 8px 一档、两端各垫一块石座。
        const th = Math.min(34, (xb - xa + 1) * TT - 8);
        const cxw = (xa + xb + 1) / 2 * TT;
        const y0 = ya * TT - 4, y1 = (yb + 1) * TT + 4;
        for (let q = y0; q < y1; q += 8) {
          const h = Math.min(8, y1 - q);
          const t1 = jit(q * 17 + 3), t2 = jit(q * 31 + 9);
          g.fillStyle = '#8d744c';
          g.fillRect(cxw - th / 2 + t1, q, th + (t2 - t1), h);
          g.fillStyle = 'rgba(96,76,50,.5)';                  // 板缝：横着的一条暗线
          g.fillRect(cxw - th / 2 + t1, q, th + (t2 - t1), 1.5);
          g.fillStyle = 'rgba(190,168,124,.20)';              // 顶面高光
          g.fillRect(cxw - th / 2 + t1 + 4, q, 2, h);
        }
        g.fillStyle = '#7c6a52';                              // 石座：两端收口
        g.fillRect(cxw - th / 2 - 3, y0 - 6, th + 6, 7);
        g.fillRect(cxw - th / 2 - 3, y1 - 1, th + 6, 7);
        continue;
      }
      const th = Math.min(24, (yb - ya + 1) * TT - 6);        // 桥面厚度：不跟格数线性涨
      const half = th / 2;
      // 横向桥的"只铺有水那段"要读河的中心线；网格河的图没有中心线，直接按桥格自己两端收。
      const r = S.gridRiver ? null : rp.rows[Math.max(0, Math.min(R - 1, Math.round(cwy / TT - .5)))];
      const L = r ? r.c - r.w / 2 - 6 : xa * TT + 2;         // 只在有水的那一段，两端各多 6px
      const Rt = r ? r.c + r.w / 2 + 6 : (xb + 1) * TT - 2;
      // 板面：每 6px 一带，上下边各自抖一点 → 边缘是木头的，不是直尺的
      for (let q = Math.floor(L); q < Rt; q += 6) {
        const w = Math.min(6, Rt - q);
        const t1 = jit(q * 13 + 1), t2 = jit(q * 29 + 5);
        g.fillStyle = '#8d744c';
        g.fillRect(q, cwy - half + t1, w, th + (t2 - t1));
        g.fillStyle = 'rgba(96,76,50,.55)';                   // 桥沿：板道才有厚度
        g.fillRect(q, cwy - half + t1, w, 2);
        g.fillRect(q, cwy + half + t2 - 2, w, 2);
        g.fillStyle = 'rgba(190,168,124,.22)';                // 顶面高光，往上一档
        g.fillRect(q, cwy - half + t1 + 4, w, 2);
      }
      g.fillStyle = 'rgba(110,88,58,.7)';                     // 板缝 8px 一档，锚世界坐标
      for (let q = Math.ceil(L / 8) * 8; q < Rt; q += 8) g.fillRect(q, cwy - half + 3, 1, th - 6);
      g.fillStyle = '#7c6a52';                                // 石座：两端收口，桥不悬空
      g.fillRect(L - 7, cwy - half - 3, 7, th + 6);
      g.fillRect(Rt, cwy - half - 3, 7, th + 6);
    }
  }

  // ── 细节层：散点（树 / 石 / 水纹 / 草叶 / 坑洼）────────────────────
  // 全部画在**世界坐标**上，落点由哈希给：不跟格对齐，才不会又是一盘点阵。
  // 密度不是常数——取自模糊过的掩膜，所以林缘/山脚自然变稀。
  const CANOPY = [['#2c4628', '#3b5d32', '#4f7b40'], ['#274024', '#35562d', '#48713b'], ['#314b28', '#416034', '#558544']];
  function paintDetails(g) {
    const C = S.COLS, R = S.ROWS, TT = S.TILE, F = fields();
    paintRiver(g); paintRoads(g); paintBridges(g);

    // 草叶：34px 一方格，只在平地上长。没有它，大片草地是一张均匀的绿纸。
    {
      const P = 34, cc = Math.ceil(C * TT / P), rr = Math.ceil(R * TT / P);
      for (let gy = 0; gy < rr; gy++) for (let gx = 0; gx < cc; gx++) {
        const cx = (gx + h2(gx * 3 + 5, gy * 9 + 7)) * P, cy = (gy + h2(gx * 11 + 1, gy * 5 + 3)) * P;
        if (typeAtWorld(F, cx, cy) !== T_PLAIN) continue;
        const r1 = h2(gx * 17 + 3, gy * 13 + 11);
        if (r1 > .42) continue;
        const len = 3 + h2(gx * 7 + 2, gy * 19 + 4) * 4;
        g.fillStyle = r1 < .22 ? 'rgba(52,78,40,.26)' : 'rgba(104,124,68,.24)';
        if (h2(gx * 29 + 5, gy * 7 + 1) > .5) g.fillRect(cx, cy, 1.3, len);
        else g.fillRect(cx, cy, len, 1.3);
      }
    }
    // 树：10px 一方格撒一棵，位置抖到格内任意处；3 层错开的圆叠成树冠。
    // **必须批成 9 条路径一次 fill**（3 配色 × 3 层）：四万个圆逐个 arc+fill 要 1.5 秒，
    //   实测烘图 1.8s 里绝大部分是它；批完之后只剩几十毫秒。
    const PITCH = 10, cols = Math.ceil(C * TT / PITCH), rows = Math.ceil(R * TT / PITCH);
    const batched = (typeof Path2D === 'function');
    const PATH = [];
    if (batched) for (let c2 = 0; c2 < 3; c2++) PATH.push([new Path2D(), new Path2D(), new Path2D()]);
    const put = (pi, layer, x, y, r) => {
      if (!batched) { g.fillStyle = CANOPY[pi][layer === 2 ? 2 : layer === 1 ? 1 : 0]; g.beginPath(); g.arc(x, y, r, 0, 6.2832); g.fill(); return; }
      const pp = PATH[pi][layer];
      pp.moveTo(x + r, y); pp.arc(x, y, r, 0, 6.2832);
    };
    for (let gy = 0; gy < rows; gy++) for (let gx = 0; gx < cols; gx++) {
      const cx = (gx + h2(gx * 3 + 11, gy * 7 + 5)) * PITCH;
      const cy = (gy + h2(gx * 13 + 3, gy * 5 + 9)) * PITCH;
      const dns = fieldAt(F.tree, C, R, cx, cy);
      if (dns < .14) continue;
      // 密度场是**模糊过**的，林缘会漫到路/桥/水面上 —— 落到真实格上一查，不是林地就不种
      const kk = typeAtWorld(F, cx, cy);
      if (kk === T_ROAD || kk === T_BRIDGE || kk === T_RIVER) continue;
      const pick = h2(gx * 29 + 7, gy * 17 + 1);
      if (pick > dns * 1.08) continue;                 // 越靠林缘越稀：边缘是一圈散树
      // 冠幅 5~11px：必须**大于**散点间距的一半，相邻树冠才会互相压住连成林冠。
      //   前一版 4~9 且每棵带一圈淡影 —— 影把每棵描成一个绿气泡，整片林子读成"一串葡萄"。
      const rad = 5.5 + h2(gx * 5 + 2, gy * 11 + 6) * 5.5;
      const pi = pick < .34 ? 0 : pick < .67 ? 1 : 2;
      const nx = h2(gx * 23 + 13, gy * 31 + 5), ny = h2(gx * 19 + 7, gy * 23 + 9);
      put(pi, 0, cx - rad * .14, cy - rad * .10, rad);
      put(pi, 0, cx + (nx - .5) * rad * .9, cy + (ny - .5) * rad * .85, rad * .72);
      put(pi, 1, cx - rad * .30, cy - rad * .30, rad * .62);
      put(pi, 2, cx - rad * .40, cy - rad * .40, rad * .22);
    }
    if (batched) for (let pi = 0; pi < 3; pi++) for (let l = 0; l < 3; l++) {
      g.fillStyle = CANOPY[pi][l];
      g.fill(PATH[pi][l]);
    }
    // 岩粒：15px 一方格、成簇，只在山上
    const RP = 15, rcols = Math.ceil(C * TT / RP), rrows = Math.ceil(R * TT / RP);
    for (let gy = 0; gy < rrows; gy++) for (let gx = 0; gx < rcols; gx++) {
      const cx = (gx + h2(gx * 7 + 3, gy * 11 + 8)) * RP;
      const cy = (gy + h2(gx * 17 + 5, gy * 3 + 2)) * RP;
      const dns = fieldAt(F.rock, C, R, cx, cy);
      if (dns < .4) continue;
      if (h2(gx * 23 + 9, gy * 13 + 4) > dns * .72) continue;
      const w = 2.6 + h2(gx * 3 + 7, gy * 19 + 1) * 3.0;
      const n = 2 + (h2(gx * 13 + 3, gy * 5 + 9) > .55 ? 1 : 0);
      for (let i = 0; i < n; i++) {
        const ox = (h2(gx * 31 + i * 7, gy * 11 + i * 5) - .5) * 7;
        const oy = (h2(gx * 17 + i * 11, gy * 23 + i * 3) - .5) * 6;
        const s2 = w * (.7 + h2(gx * 5 + i, gy * 29 + i) * .5);
        g.fillStyle = 'rgba(30,28,24,.28)'; g.fillRect(cx + ox - s2 / 2 + 1.2, cy + oy - s2 / 2 + 1.6, s2, s2 * .72);
        g.fillStyle = '#7b7567'; g.fillRect(cx + ox - s2 / 2, cy + oy - s2 / 2, s2, s2 * .7);
        g.fillStyle = '#8d8779'; g.fillRect(cx + ox - s2 / 2, cy + oy - s2 / 2, s2 * .55, s2 * .28);
      }
    }
    // 水纹：14px 散点，掩膜够"湿"的地方才画
    {
      const P = 14, cc = Math.ceil(C * TT / P), rr = Math.ceil(R * TT / P);
      for (let gy = 0; gy < rr; gy++) for (let gx = 0; gx < cc; gx++) {
        const wx = (gx + h2(gx * 5 + 1, gy * 9 + 3)) * P;
        const wy = (gy + h2(gx * 11 + 7, gy * 7 + 5)) * P;
        if (!onWater(wx, wy)) continue;
        const len = 5 + h2(gx * 13 + 2, gy * 3 + 9) * 9;
        g.fillStyle = 'rgba(168,208,216,.20)';
        g.fillRect(wx, wy, len, 1.3);
        if (h2(gx * 7 + 4, gy * 17 + 2) > .5) {
          g.fillStyle = 'rgba(24,48,56,.16)';
          g.fillRect(wx + 2, wy + 3.4, len * .66, 1.2);
        }
      }
    }
    // 洼地积水：暗斑 + 一点反光，跟着洼地掩膜
    {
      const P = 17, cc = Math.ceil(C * TT / P), rr = Math.ceil(R * TT / P);
      for (let gy = 0; gy < rr; gy++) for (let gx = 0; gx < cc; gx++) {
        const cx = (gx + h2(gx * 3 + 9, gy * 7 + 2)) * P;
        const cy = (gy + h2(gx * 13 + 5, gy * 11 + 6)) * P;
        if (typeAtWorld(F, cx, cy) !== T_MARSH) continue;
        const w = 6 + h2(gx * 5 + 3, gy * 15 + 7) * 10, hh = 3 + h2(gx * 11 + 1, gy * 9 + 5) * 4;
        g.fillStyle = 'rgba(46,66,58,.55)';
        g.beginPath(); g.ellipse(cx, cy, w / 2, hh / 2, 0, 0, 6.2832); g.fill();
        g.fillStyle = 'rgba(140,168,152,.24)';
        g.fillRect(cx - w * .22, cy - hh * .18, w * .34, 1.2);
      }
    }
  }

  // 兜底：逐格平涂。没有有机感，但渲染路径与判定路径都不缺（node 桩 / 成像失败时走这里）
  function paintTerrainFlat(g, tx0, ty0, tx1, ty1) {
    for (let y = ty0; y <= ty1; y++) for (let x = tx0; x <= tx1; x++) {
      const t = S.tileOf ? S.tileOf({x,y}) : S.terrain[y][x], r = tileRect(x, y);
      g.fillStyle = tintAt(x, y, t); g.fillRect(r.x, r.y, r.w, r.h);
      if (t === 'forest') {
        g.fillStyle = 'rgba(30,48,30,.55)';
        g.fillRect(x * S.TILE + 8, y * S.TILE + 8, 12, 12);
      }
    }
  }

  let terrainCache = null, terrainCacheKey = '', terrainCacheTried = false, terrainBuilds = 0, terrainStatsMs = 0;
  function terrainCanvas() {
    const W = worldW(), H = worldH();
    const key = `${S.COLS}x${S.ROWS}@${S.TILE}#${S.SEED || ''}`;
    if (terrainCache && terrainCacheKey === key) return terrainCache;
    if (terrainCacheTried && terrainCacheKey === key) return null;   // 试过且失败，别每帧重试
    terrainCacheTried = true; terrainCacheKey = key;
    // 单张画布上限：Chrome 约 268M 像素，这里留足余量，超了就不烘（退回逐格画）
    if (W * H > 80000000) return null;
    let c = null, g = null;
    try { c = document.createElement('canvas'); c.width = W; c.height = H; g = c.getContext('2d'); } catch (_) { return null; }
    if (!g) return null;
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : 0;
    try {
      g.imageSmoothingEnabled = false;
      const tm0 = performance.now();
      const ok = paintBase(g);
      const tm1 = performance.now();
      if (ok) paintDetails(g); else paintTerrainFlat(g, 0, 0, S.COLS - 1, S.ROWS - 1);
      if (typeof window !== 'undefined') window.__tm = { base: Math.round(tm1 - tm0), detail: Math.round(performance.now() - tm1) };
    } catch (_) { terrainCache = null; return null; }
    terrainCache = c; terrainBuilds++;
    terrainStatsMs = Math.round((typeof performance !== 'undefined' && performance.now) ? (performance.now() - t0) : 0);
    return c;
  }
  // 把烘好的地形按"相机看到的那一块"贴到画布上：源矩形与目标矩形都按屏幕像素对齐，
  //   采样相位恒定（配合 clampCam 的整像素对齐），平移时不会有噪点抖动。
  function blitTerrain(tc){
    const vr = camRect(), z = cam.zoom;
    const sx = Math.max(0, Math.floor(vr.x)), sy = Math.max(0, Math.floor(vr.y));
    const sw = Math.min(tc.width - sx, Math.ceil(vr.x + vr.w) - sx + 1);
    const sh = Math.min(tc.height - sy, Math.ceil(vr.y + vr.h) - sy + 1);
    if (sw <= 0 || sh <= 0) return;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(tc, sx, sy, sw, sh, (sx - vr.x) * z, (sy - vr.y) * z, sw * z, sh * z);
    ctx.imageSmoothingEnabled = true;
    ctx.restore();
  }

  // ── 迷雾软边（64）────────────────────────────────────────────────
  // 迷雾的**判定**是逐格的（视野半径、山影、树影全按格算），所以"亮/薄暗/重暗"的边界天生是方格台阶。
  //   台阶在画面上比格线更扎眼：一整片 30 屏幕像素的方块明暗，读起来就是马赛克。
  // 做法：把迷雾画成"每格 FOG_SS 个纹素"的小图（384×288），再**开着双线性**放大到世界尺寸——
  //   一格之内是渐变、格与格之间没有硬边。判定一个数都没动，被抹开的只有画面。
  //   贴图对齐：整张小图铺满 0..COLS×T，第 i 格占据的纹素正好覆盖 i·T..(i+1)·T，
  //   渐变落在格边界上，不会"迷雾比地形偏半格"。
  //   **65 修的 bug**：64 的源矩形写成了 S.COLS×S.ROWS（而小图是 COLS·SS 宽），
  //   等于只取了左上 1/4 张图铺满全图 —— 迷雾整片放大 2 倍、位置全错（实测亮度与
  //   迷雾状态错开 4~5 格）。这里改成按画布真实尺寸取源。
  // 代价：一张 128×96 的 ImageData，只在 S.fogVersion 变了的时候重建（迷雾本身 6~7 次/秒才重算）。
  // node 桩里没有 createImageData → 返回 null，draw() 退回原来逐格 fillRect 的路径。
  // 98（Q10）：四档 → 两档，**没有黑雾**。清晰档 alpha=0；薄雾档只压一层极淡的冷色，
  //   地形轮廓必须始终可读（LoL 能看见草丛、看不见里面的人）。
  //   敌情不靠这层遮罩——敌军画不画由 canSee/enemyFogState 决定，营地归属在薄雾下改中性色。
  // ── 头顶标识（121）：兵种图标 + 部队名 ─────────────────────────
  // 为什么要它：八支部队都是一簇兵，光看形状分不出"哪支是骑兵"；名字只在右侧列表里有，
  //   而玩家盯的是战场。头顶挂一块小牌，扫一眼就知道谁是谁。
  // 尺寸一律除以 cam.zoom：牌子属于界面读数，不该跟着相机缩放变大变小
  //   （主视图倍率目前只有一个，但验收模式会改 zoom，跟随缩放会让牌子忽大忽小）。
  const UNIT_GLYPH={枪兵:'枪',弓兵:'弓',骑兵:'骑'};
  function unitGlyph(type){return UNIT_GLYPH[type]||'兵';}
  // 量字宽：node 的 canvas 桩没有 measureText（返回 undefined），直接 `.width` 会抛，
  //   而"画不出来"不该让整帧断掉。退化成"一个汉字按 8px 估"。
  function textWidth(g,txt){
    try{
      const m=g&&g.measureText?g.measureText(String(txt)):null;
      if(m&&typeof m.width==='number')return m.width;
    }catch(_){}
    return String(txt).length*8;
  }
  function roundRectPath(g,x,y,w,h,r){
    const k=Math.max(0,Math.min(r,Math.min(w,h)/2));
    g.beginPath();
    g.moveTo(x+k,y);g.lineTo(x+w-k,y);g.quadraticCurveTo(x+w,y,x+w,y+k);
    g.lineTo(x+w,y+h-k);g.quadraticCurveTo(x+w,y+h,x+w-k,y+h);
    g.lineTo(x+k,y+h);g.quadraticCurveTo(x,y+h,x,y+h-k);
    g.lineTo(x,y+k);g.quadraticCurveTo(x,y,x+k,y);
    g.closePath();
  }
  // 牌子挂在生命/士气条**上面**（条在簇顶内 6.6 像素处），所以 y 从条顶再往上让一格。
  const tagQueue=[],tagSites=[],tagPositions=new Map();
  // 只在桌面立绘模式把已获知的据点文字留到最后画。用现有 siteView 和本营口径，不另查归属。
  function objectiveLabel(label,x,y,line){
    const z=cam.zoom;
    if(!ink?.ready||labelScale!==1||document.body?.classList?.contains('is-mobile')){
      ctx.fillText(label,x,y);return;
    }
    if(y<cam.y-5/z||y>cam.y+(canvas.height+16)/z||x>cam.x+canvas.width/z)return;
    ctx.font=`600 ${11/z}px "Microsoft YaHei UI",sans-serif`;
    const w=textWidth(ctx,label)+12/z;
    if(x+w<cam.x)return;
    tagSites.push({x:x-2/z,y:y-13/z,w,h:17/z,label,line,color:ctx.fillStyle});
  }
  function paintObjectives(z){
    if(!tagSites.length)return;
    ctx.save();ctx.textAlign='left';ctx.textBaseline='alphabetic';
    ctx.font=`600 ${11/z}px "Microsoft YaHei UI",sans-serif`;
    for(const {x,y,w,h,label,line,color} of tagSites){
      ctx.fillStyle='rgba(16,30,26,.88)';ctx.fillRect(x,y,w,h);
      ctx.fillStyle=line;ctx.fillRect(x,y,2/z,h);
      ctx.fillStyle=color;ctx.fillText(label,x+6/z,y+12.5/z);
    }
    ctx.restore();
  }
  function queueUnitTag(u,bb,ax,by,eng,report){
    if(u.name)tagQueue.push({u,bb,ax,by,eng,report});
  }
  function drawUnitTag(u,bb,ax,by,eng,compact=false){
    const nm=compact?'':String(u.name||'');
    if(!nm&&!compact)return;
    // 123：labelScale 只在手机上 >1（每格约 19.5px，9.5px 的牌会糊）。桌面端它恒为 1，
    //   所以这里的表达式与 123 之前逐字等价。
    const s=labelScale;
    const fs=9.5*s/cam.zoom, h=12.5*s/cam.zoom, pad=2.2*s/cam.zoom, gap=1.8*s/cam.zoom;
    ctx.font=`600 ${fs}px "Microsoft YaHei UI",sans-serif`;
    const nameW=textWidth(ctx,nm);
    const chip=h-2.6*s/cam.zoom;
    const w=compact?pad+chip+pad:pad+chip+gap+nameW+pad;
    const x=ax-w/2, y=by-h-1.6/cam.zoom;
    // 122：交战中名牌换成暗红底 + 橙边。混战里"哪几支在打"最先读到的是这块牌，
    //   比在兵堆里找火花快得多（真机截图：两队同格叠在一起，火花被后画的队列盖掉）。
    // 163 ②：原来这里跟着正弦闪，整场交战一直在动。改成固定配色——
    //   交战时名牌暗红底＋橙边，一眼读出"在打"，但不再有呼吸动画。
    ctx.fillStyle=eng?'rgba(112,32,22,.92)':'rgba(14,19,17,.8)';
    roundRectPath(ctx,x,y,w,h,2.6/cam.zoom);ctx.fill();
    if(eng){
      ctx.strokeStyle='rgba(255,142,80,.85)';
      ctx.lineWidth=1.1/cam.zoom;ctx.stroke();ctx.lineWidth=1;
    }
    // 图标底色用部队自己的颜色（和列表里的色块、小地图上的点同源）
    ctx.fillStyle=u.team==='blue'?(u.color||'#478ac2'):'#a8564a';
    roundRectPath(ctx,x+pad,y+1.3/cam.zoom,chip,chip,1.6/cam.zoom);ctx.fill();
    ctx.fillStyle='#121714';ctx.textAlign='center';ctx.textBaseline='middle';
    ctx.font=`700 ${chip*0.9}px "Microsoft YaHei UI",sans-serif`;
    ctx.fillText(unitGlyph(u.type),x+pad+chip/2,y+1.3/cam.zoom+chip/2+0.2/cam.zoom);
    ctx.fillStyle='#efe9d7';ctx.font=`600 ${fs}px "Microsoft YaHei UI",sans-serif`;
    ctx.textAlign='left';if(!compact)ctx.fillText(nm,x+pad+chip+gap,y+h/2+0.3/cam.zoom);
    ctx.textBaseline='alphabetic';
  }

  function layoutUnitTags(){
    const z=cam.zoom, scale=labelScale, h=12.5*scale/z, pad=2.2*scale/z;
    const chip=h-2.6*scale/z, gap=1.8*scale/z;
    const chosen=new Set(selection.map(u=>u.id));if(selected)chosen.add(selected.id);
    const targets=new Set(selection.map(u=>u.targetId).filter(Boolean));
    const priority=u=>chosen.has(u.id)?0:u===S.commander?1:targets.has(u.id)&&S.isEngaged(u)?2:3;
    tagQueue.sort((a,b)=>priority(a.u)-priority(b.u)||String(a.u.id).localeCompare(String(b.u.id)));
    if(ink?.ready){
      const body=document.body,desktop=scale===1&&!body?.classList?.contains('is-mobile');
      // fit 写入的 CSS 值与底栏使用同一缩放。每帧不做测量或强制页面布局。
      const court=desktop&&body?.classList?.contains('has-court');
      const top=court?77*parseFloat(body.style.getPropertyValue('--cq-s'))||0:0;
      const bottom=court&&!body.classList.contains('cq-fold')?parseFloat(body.style.getPropertyValue('--cq-h'))||0:0;
      ink.tags(ctx,tagQueue,tagPositions,{scale,cam,chosen,flag:S.commander,stamina:S.STAMINA,unitGlyph,
        desktop,reserve:tagSites,ceiling:cam.y+top/z,floor:cam.y+(canvas.height-bottom)/z});
      paintObjectives(z);return;
    }
    const boxes=[], next=new Map();
    ctx.font=`600 ${9.5*scale/z}px "Microsoft YaHei UI",sans-serif`;
    const offsets=[[0,0],[0,-1],[1,-1],[-1,-1],[0,-2],[1,-2],[-1,-2],[0,-3]];
    const overlaps=(a,b)=>a.x<b.x+b.w+1/z&&a.x+a.w+1/z>b.x&&a.y<b.y+b.h+1/z&&a.y+a.h+1/z>b.y;
    for(const t of tagQueue){
      const {u,bb,ax,by,eng}=t, full=pad+chip+gap+textWidth(ctx,String(u.name))+pad;
      const old=tagPositions.get(u.id);let found=null;
      for(const compact of [false,true]){
        const w=compact?pad*2+chip:full;
        const choices=offsets.map(([dx,dy])=>({dx:dx*(full*.55),dy:dy*(h+2/z)}));
        if(old&&old.compact===compact)choices.unshift({dx:old.dx,dy:old.dy});
        for(const o of choices){
          const b={x:ax+o.dx-w/2,y:by-h-1.6/z+o.dy,w,h};
          if(b.x<cam.x||b.y<cam.y||b.x+w>cam.x+canvas.width/z||b.y+h>cam.y+canvas.height/z||boxes.some(q=>overlaps(b,q)))continue;
          found={...o,compact,b};break;
        }
        if(found)break;
      }
      if(!found)continue;
      boxes.push(found.b);next.set(u.id,found);
      if(found.dx||found.dy){
        ctx.strokeStyle='rgba(210,200,165,.65)';ctx.lineWidth=1/z;ctx.beginPath();
        ctx.moveTo(ax,by-1/z);ctx.lineTo(ax+found.dx,found.b.y+h);ctx.stroke();
      }
      drawUnitTag(u,bb,ax+found.dx,by+found.dy,eng,found.compact);
    }
    tagPositions.clear();for(const [id,p] of next)tagPositions.set(id,p);
  }

  // 124：冲锋瞄准箭头。画在世界坐标里（与兵同一个 transform），所以随镜头/缩放一起动。
  //   长度用 S.CHARGE.MAX_TILES——**上限由规则给，箭头只负责把它画出来**，
  //   界面不自己定"能冲多远"。
  function drawChargeAim(){
    const c=S.commander, T=S.TILE;
    const maxTiles=(S.CHARGE&&S.CHARGE.MAX_TILES)||12;
    const ox=c.x*T+T/2, oy=c.y*T+T/2, len=maxTiles*T;
    const ex=ox+aim.dx*len, ey=oy+aim.dy*len;
    const a=Math.atan2(aim.dy,aim.dx);
    ctx.save();ctx.lineCap='round';
    ctx.strokeStyle='rgba(240,200,110,.20)';ctx.lineWidth=9;
    ctx.beginPath();ctx.moveTo(ox,oy);ctx.lineTo(ex,ey);ctx.stroke();
    ctx.strokeStyle='rgba(244,214,132,.88)';ctx.lineWidth=2.2;
    ctx.beginPath();ctx.moveTo(ox,oy);ctx.lineTo(ex,ey);ctx.stroke();
    ctx.fillStyle='rgba(244,214,132,.95)';
    ctx.beginPath();
    ctx.moveTo(ex,ey);
    ctx.lineTo(ex-Math.cos(a-0.42)*13, ey-Math.sin(a-0.42)*13);
    ctx.lineTo(ex-Math.cos(a+0.42)*13, ey-Math.sin(a+0.42)*13);
    ctx.closePath();ctx.fill();
    // 每 3 格一个点，玩家读得出"这一冲有多远"
    ctx.fillStyle='rgba(244,214,132,.45)';
    for(let i=3;i<maxTiles;i+=3){
      ctx.beginPath();ctx.arc(ox+aim.dx*i*T, oy+aim.dy*i*T, 1.8, 0, Math.PI*2);ctx.fill();
    }
    ctx.restore();
  }
  function draw(){
    if(mapOpen&&!document.hidden&&S.simTime-mapBaseAt>=0.25)paintMap();
    pickPainted.clear();
    tagQueue.length=0;tagSites.length=0;
    withdrawalMarks = [];
    arrowDraws = [];
    const fxT = fxNow();   // 122：特效时钟（呼吸框与飘字用），逻辑一律不看它
    fxT0 = fxT;
    drawSeq++;             // U1a：帧序号（连续可见基线用）
    // 156：本帧帧长＋场景指纹。帧长只用来算"这一帧最多追多少像素"，不参与任何逻辑；
    //   指纹与地形烘图同一个口径（尺寸＋种子），换了图/开了新局就把坐标缓存清掉。
    drawDt = Math.min(DRAW_JOIN.dtCap, Math.max(0.001, (fxT - fxPrevT) / 1000));
    // 加速推演时两次绘制之间可能已经走完一段过桥路线。不能再用墙钟帧长把兵从旧位置直线拖过河。
    // 普通帧和后台恢复仍受 100ms 的追赶上限保护，只有确实推进的战场时间才能扩大这一次的距离。
    const advanced = lastDrawStep == null ? 0 : S.simTime - lastDrawStep;
    lastDrawStep = S.simTime;
    if(advanced > DRAW_JOIN.dtCap + 1e-6) drawDt = advanced;
    fxPrevT = fxT;
    {
      const k = `${S.COLS}x${S.ROWS}@${S.TILE}#${S.SEED || ''}`;
      if (k !== sceneKey) { sceneKey = k; tagPositions.clear(); drawnAt.clear(); menPrev.clear(); routSeen.clear(); blowSeen.clear(); hitSeen.clear(); rushSeen.clear(); contactMotions.clear(); motionHits.clear(); visibleEnemies.clear(); bowRelease.clear(); blows.length = 0; corpses.length = 0; arrows.length = 0; }
    }
    // 157：先清掉过期的命中（210ms），再把还活着的交给后面统一画。
    //   统一画的原因没变：两队同格叠在一起时，后画的那簇会把火花盖掉。
    for(let i=blows.length-1;i>=0;i--) if(fxT-blows[i].t0>(blows[i].rush?RUSH_HIT_LIFE:HIT_LIFE)) blows.splice(i,1);
    const sparks = blows;  // 本帧还活着的命中动作（0–210ms）
    for(const s of sparks)if(s.rush)s.painted=false;
    // 160 U3：射击照旧每帧取走（不取的话 d 那边攒到 32 条就只留最新的一批），
    //   再按帧时钟淘汰飞完的箭。收不收得到与"这一帧画了什么"无关，所以放在相机之前。
    reducedMotion = !!(rmQuery && rmQuery.matches);
    collectShots();
    for(let i=arrows.length-1;i>=0;i--) if(fxT-arrows[i].t0>arrows[i].dur+SHOT_HIT_FLASH) arrows.splice(i,1);
    for(let i=stuckArrows.length-1;i>=0;i--) if(fxT-stuckArrows[i].t0>STUCK_TTL) stuckArrows.splice(i,1);
    followCommander();     // 62：画面就是主将的视野，每帧先把他摆在中间（验收模式除外）
    clampCam();
    // 156b：把这一帧的画面格范围交给 sim——`reported()` 拿它当「实时／滞后」的边界。
    //   传的就是下面 c 层判短令范围用的 `viewTiles()`（含 1 格余量），所以画面、面板、
    //   副将汇报、c 层听见的范围是同一处，不另算一份。
    //   没有这个口时（d 线未合入）跳过：界面自己仍按 offScreen 判，行为一字不变。
    if (S.setViewport) { const vt = viewTiles(); S.setViewport(vt.x0, vt.y0, vt.x1, vt.y1); }
    ctx.setTransform(1,0,0,1,0,0);
    ctx.clearRect(0,0,canvas.width,canvas.height);
    // 世界坐标 → 画布坐标：画布 = (世界 - cam) × zoom。之后所有绘制照旧用世界像素。
    ctx.setTransform(cam.zoom,0,0,cam.zoom,-cam.x*cam.zoom,-cam.y*cam.zoom);
    // 视野内的格范围：迷雾、悬停、视口换算都用它（地形不再按格画，见下）
    const vr=camRect();
    const tx0=Math.max(0,Math.floor(vr.x/S.TILE)), tx1=Math.min(S.COLS-1,Math.ceil((vr.x+vr.w)/S.TILE));
    const ty0=Math.max(0,Math.floor(vr.y/S.TILE)), ty1=Math.min(S.ROWS-1,Math.ceil((vr.y+vr.h)/S.TILE));
    // 63：地形只在换图时变，烘一次就能一直贴（见 paintBase / paintDetails / terrainCanvas）。
    //   tx0..ty1 只在"烘不出来、退回逐格平涂"时用得到——所以这条兜底路径必须一直留着。
    const layer=land?.paint(ctx,vr,cam.zoom,reducedMotion?0:S.simTime);
    if(!layer){
      const tc = terrainCanvas();
      if (tc) blitTerrain(tc); else paintTerrainFlat(ctx, tx0, ty0, tx1, ty1);
    }
    sceneryDirty=!land?.stats.ready&&!layer;lastInk=!!ink?.ready;lastWater=S.simTime;
    // "别过河"约束的可见反馈：受限制的部队存在时，禁区（东岸）盖一层淡红
    if(S.units.some(u=>u.hp>0&&u.avoid)){
      const Z=S.AVOID_RIVER_EAST;
      ctx.fillStyle='rgba(217,83,79,.12)';
      ctx.fillRect(Z.x1*S.TILE,Z.y1*S.TILE,(Z.x2-Z.x1+1)*S.TILE,(Z.y2-Z.y1+1)*S.TILE);
      ctx.strokeStyle='#d9534f';ctx.setLineDash([6,4]);
      ctx.beginPath();ctx.moveTo(Z.x1*S.TILE,0);ctx.lineTo(Z.x1*S.TILE,worldH());ctx.stroke();ctx.setLineDash([]);
    }
    drawCorpses();   // 163 ①：倒地兵画在地面之上、部队之下，世界坐标冻结
    const fogState=S.enemyFogState();   // 提前算：悬停高亮要判断"这一格上是不是敌军"
    // 重新目视时建立命中基线，避免补播失视期间的命中。
    const nowVisible=new Set();
    for(const [id,st] of fogState){
      if(st.mode!=='live')continue;
      nowVisible.add(id);
      if(!visibleEnemies.has(id)){
        const u=S.targetById(id);
        if(u){blowSeen.set(id,u.lastHitAt);hitSeen.set(id,u.lastHitAt);motionHits.set(id,u.lastHitAt);}
      }
    }
    visibleEnemies.clear();
    for(const id of nowVisible)visibleEnemies.add(id);
    const visibleUnit=u=>u&&u.hp>0&&(u.team==='blue'?!S.isStale(u):fogState.get(u.id)?.mode==='live');
    for(const [id,m] of contactMotions){
      if(!visibleUnit(S.targetById(id))||!visibleUnit(S.targetById(m.source))||fxT-m.t0>=200)contactMotions.delete(id);
    }
    // 先读取一次，兵位动作与接触压痕共用同一批真实冲锋事件。
    const rushBatch=typeof S.drainRushImpacts==='function'?S.drainRushImpacts():[];
    function motionFor(target,source,time,rush){
      if(!visibleUnit(target)||!visibleUnit(source))return;
      const age=S.simTime-time;
      if(!Number.isFinite(age)||age< -1e-6||age>.15)return;
      const a=S.renderPos(source),b=S.renderPos(target),dx=b.x-a.x,dy=b.y-a.y,len=Math.hypot(dx,dy);
      if(len<.01)return;
      const old=contactMotions.get(target.id);
      if(old&&old.hitAt===time&&old.rush&&!rush)return;
      contactMotions.set(target.id,{source:source.id,dx:dx/len,dy:dy/len,rush,hitAt:time,t0:fxT-Math.max(0,age)*1000});
    }
    for(const u of S.allUnits){
      if(!visibleUnit(u))continue;
      if(motionHits.get(u.id)===u.lastHitAt)continue;
      motionHits.set(u.id,u.lastHitAt);
      if(u.lastHitAt>=0&&u.lastHitKind==='melee')motionFor(u,S.targetById(u.lastHitBy),u.lastHitAt,false);
    }
    for(const e of rushBatch)if(!rushSeen.has(e.eventId))motionFor(S.targetById(e.targetId),S.targetById(e.attackerId),e.time,true);
    for(let i=sparks.length-1;i>=0;i--){
      const s=sparks[i];
      if(s.foeId&&(!visibleUnit(S.targetById(s.foeId))||!visibleUnit(S.targetById(s.id))))sparks.splice(i,1);
    }
    // 悬停格高亮：格线拿掉之后，玩家得靠这个知道自己指在哪一格（否则点哪打哪全靠猜）。
    // 颜色就是"点下去会发生什么"：金框＝过去，红框＝打它。不需要先切模式才敢点。
    if(hoverTile&&!S.result&&S.inside(hoverTile.x,hoverTile.y)){
      const hx=hoverTile.x*S.TILE,hy=hoverTile.y*S.TILE;
      const overFoe=[...fogState].some(([,st])=>st.mode!=='ghost'&&Math.floor(st.x)===hoverTile.x&&Math.floor(st.y)===hoverTile.y);
      ctx.strokeStyle=overFoe?'rgba(226,114,106,.85)':'rgba(240,220,131,.5)';ctx.lineWidth=1.5;
      ctx.strokeRect(hx+.75,hy+.75,S.TILE-1.5,S.TILE-1.5);ctx.lineWidth=1;
    }
    // ── 三处目标点（㊺／54／U1c）：营地＝宿营地，本营＝士气命门，主将以金/红框在单位里 ──
    // 营地：底色/标签/进度条全部走 siteView（五处界面同一口径）。
    //   未探明→灰色+「未探明」，不报归属也不画进度条；已持有写明我方/敌方；
    //   未持有最多 99%，措辞用中性的「控制进度」（分不清推进还是回落）。
    for(const site of (S.sites||[])){
      const sx=site.x1*S.TILE,sy=site.y1*S.TILE;
      const sw=(site.x2-site.x1+1)*S.TILE,sh=(site.y2-site.y1+1)*S.TILE;
      const v=siteView(site), col=v.col;
      const intel=typeof S.siteIntel==='function'?S.siteIntel(site.id):null;
      if(intel&&Number.isFinite(intel.supportRadius)){
        const r=intel.supportRadius,near=selected?.team==='blue'&&
          Math.hypot(Math.max(site.x1-selected.x,0,selected.x-site.x2),Math.max(site.y1-selected.y,0,selected.y-site.y2))<=r;
        const over=hoverTile&&hoverTile.x>=site.x1&&hoverTile.x<=site.x2&&hoverTile.y>=site.y1&&hoverTile.y<=site.y2;
        if(near||over){
          const T=S.TILE, pad=r*T, x=(site.x1+.5)*T-pad,y=(site.y1+.5)*T-pad;
          ctx.save();ctx.strokeStyle=col.line;ctx.globalAlpha=.7;ctx.lineWidth=1.5/cam.zoom;ctx.setLineDash([5,5]);
          roundRectPath(ctx,x,y,(site.x2-site.x1)*T+pad*2,(site.y2-site.y1)*T+pad*2,pad);ctx.stroke();ctx.restore();
        }
      }
      ctx.fillStyle=col.fill;
      ctx.fillRect(sx,sy,sw,sh);
      ctx.strokeStyle=col.line;
      ctx.lineWidth=2;ctx.setLineDash([5,4]);ctx.strokeRect(sx+1,sy+1,sw-2,sh-2);ctx.setLineDash([]);ctx.lineWidth=1;
      const label=site.name+' · '+siteText(v);
      if(label){
        ctx.fillStyle='#f0e5bd';ctx.font=`${10/cam.zoom}px sans-serif`;
        // 显式左对齐：画布上别处（问号/终局大字）会把 textAlign 改成 center，
        //   靠"后面那行会改回来"是运气，不是约定。营地靠边时标签会被裁掉前半截（实测只剩 "91%"）。
        ctx.textAlign='left';
        objectiveLabel(label,Math.max(2,sx-1),Math.max(11,sy-3),col.line);
      }
      // 进度条：已知才画；未持有最多 99%（不提前画满），满了（=1，已持有）才整条。
      if(v.known&&v.progress>0.02&&!S.result){
        const k=Math.min(0.99,v.progress);
        ctx.fillStyle='#2a3128';ctx.fillRect(sx+3,sy+sh-7,sw-6,4);
        ctx.fillStyle=col.line;
        ctx.fillRect(sx+3,sy+sh-7,(sw-6)*k,4);
      }
    }
    // 本营：3×3，颜色跟着**此刻的归属**走（丢了就换色，不用读文字）。
    for(const base of S.bases){
      const bx=base.x1*S.TILE,by=base.y1*S.TILE;
      const bw=(base.x2-base.x1+1)*S.TILE,bh=(base.y2-base.y1+1)*S.TILE;
      const mine=base.owner==='blue', lost=base.owner!==base.side;
      const col=mine?'#7fb2dc':'#d68d7c';
      ctx.fillStyle=mine?'rgba(71,138,194,.13)':'rgba(186,89,75,.13)';
      ctx.fillRect(bx,by,bw,bh);
      ctx.strokeStyle=col;ctx.lineWidth=1.6;ctx.setLineDash([7,5]);
      ctx.strokeRect(bx+1,by+1,bw-2,bh-2);ctx.setLineDash([]);ctx.lineWidth=1;
      // 营旗：杆 + 三角旗，位置在营中心。比起"再画一个彩色框"，一面旗才叫"这是谁的家"。
      const fx=bx+bw/2,fy=by+bh/2;
      ctx.fillStyle=col;
      ctx.fillRect(fx-0.7,fy-9,1.4,13);
      ctx.beginPath();ctx.moveTo(fx+0.7,fy-9);ctx.lineTo(fx+9,fy-6);ctx.lineTo(fx+0.7,fy-3);ctx.closePath();ctx.fill();
      ctx.font=`${10/cam.zoom}px sans-serif`;
      ctx.fillStyle=lost?'#ffd0c2':col;
      objectiveLabel(lost?`${base.name}（失守）`:base.name,Math.max(2,bx-1),Math.max(11,by-4),col);
      if(base.progress>0&&!S.result){
        ctx.fillStyle='#2a3128';ctx.fillRect(bx+3,by+bh-6,bw-6,3.5);
        ctx.fillStyle=col;ctx.fillRect(bx+3,by+bh-6,(bw-6)*Math.min(1,base.progress),3.5);
      }
    }
    // 视野环：画在迷雾之上、单位之下。它不是射程，是"看清到哪"——
    //   缺口就是山影/树影，和"点上去能不能打"用的是同一条判定。
    if(selected&&selected.hp>0&&!S.result&&!staleNow(selected)){
      const pts=visionPolygon(selected),T=S.TILE;
      ctx.beginPath();
      for(let i=0;i<pts.length;i++){const p=pts[i];i?ctx.lineTo(p.x*T,p.y*T):ctx.moveTo(p.x*T,p.y*T);}
      ctx.closePath();
      ctx.strokeStyle='rgba(246,228,150,.72)';ctx.lineWidth=Math.max(.9,1.4/cam.zoom);
      ctx.setLineDash([4,4]);ctx.stroke();ctx.setLineDash([]);ctx.lineWidth=1;
    }
    // 路径线只在"真知道它往哪走"时画；薄雾区的旧情报不画路线，免得把 2 秒前的计划当成现在
    // 起点用**连续坐标**（104）：判定格每半格翻一次，拿它当起点会让虚线头一跳一跳（14px）。
    if(selected&&selected.path.length&&!staleNow(selected)){
      const q=S.renderPos(selected);
      ctx.beginPath();ctx.strokeStyle='#f3e88a';ctx.lineWidth=2;ctx.setLineDash([4,3]);ctx.moveTo((q.x+.5)*S.TILE,(q.y+.5)*S.TILE);for(const p of selected.path)ctx.lineTo((p.x+.5)*S.TILE,(p.y+.5)*S.TILE);ctx.stroke();ctx.setLineDash([]);ctx.lineWidth=1;
    }
    for(const u of S.allUnits){if(u.hp<=0){drawnAt.delete(u.id);continue;}
      if(u.team!=='blue'){
        const st=fogState.get(u.id);
        if(!st||st.mode!=='live'){continue;}   // 非实时的敌军在下面单独画（滞后/残影）
      }
      // 友军走出画面才取 reported()，也就是 FOG.lag 秒前那一份；画面里看得见的一律实时。
      // 156（2026-12-07 上司定）：边界从"主将视野半径"改成"画面"——屏幕里看得见的兵
      //   再画 2 秒前的位置，就是这次 176 像素瞬移的来源。
      const v=lagView(u);
      const stale=!!v&&v.stale>0;
      // 161（⑧）：旧情报的位置万一落在画面里，这一帧就不画。
      //   那是一条"已经不在那儿"的影子：它会在画面里凭空出现、再以 2 秒的延迟往外滑。
      //   `reported()` 现在把实时/旧的翻转点推到画面外 LAG_TRAVEL 格，正常情况下这里
      //   一次都不会命中；留着是为了镜头被瞬间搬动（换图、复活、剧本）时也不出影子。
      if(stale){
        const r0=camRect();
        const px=(v.x+.5)*S.TILE, py=(v.y+.5)*S.TILE;
        if(px>r0.x&&px<r0.x+r0.w&&py>r0.y&&py<r0.y+r0.h) continue;
      }
      const d=stale?v:u;
      // 位置取 SIM 的成像坐标（66）：20Hz 逻辑步 + 帧间插值，画面不会一格一格跳。
      //   滞后情报（stale）不插值——那份是 FOG.lag 秒前的快照，插值等于替它编造中间位置。
      let drawX=d.x,drawY=d.y;
      if(!stale){const p=S.renderPos(u);drawX=p.x;drawY=p.y;}
      // 锚点＝格**中心**的世界像素（⑸9 起）：阵型会跨出本格，按格左上角锚定会整体偏向左上
      let ax=(drawX+.5)*S.TILE,ay=(drawY+.5)*S.TILE;
      // 156：两套坐标的接缝。目标锚点还是上面那套判断算出来的（一行没动），
      //   这里只决定"这一帧画在哪"：从上一帧的位置往目标追，单帧位移有上限。
      //   判据只用"目标离上一帧多远"——超 8 格是换图/传送/复活/剧本搬兵，直接归位；
      //   其余按速度追（步兵 360 px/s，约 0.5 秒吃掉那次 176 像素的跳）。
      //   **不碰 sim 的任何一个字段**，也不给快照做第二层插值：补的是接缝，不是快照内部。
      {
        const was=drawnAt.get(u.id);
        if(was){
          const dx=ax-was.x, dy=ay-was.y, gap=Math.hypot(dx,dy);
          // 0.01 像素以内当作"已经在位上"，省掉一次除零与无意义的小数抖动
          if(gap>0.01&&gap<=DRAW_JOIN.snapTiles*S.TILE){
            const spd=((u.spd>0?u.spd:u.speed)||3)*S.TILE;   // 格/秒 → 像素/秒
            const step=Math.max(DRAW_JOIN.floorSpeed,spd*DRAW_JOIN.maxSpeed)*drawDt;
            if(gap>step){ax=was.x+dx/gap*step;ay=was.y+dy/gap*step;}
          }
        }
        drawnAt.set(u.id,{x:ax,y:ay});
      }
      // 溃退单位整体减淡，一眼就能看出哪支已经不受控；滞后单位也减淡
      ctx.globalAlpha=(d.isRouted?.62:1)*(stale?.75:1);
      // 主动撤退只在逻辑步进入 WITHDRAWING 且仍有路线时画地面步迹。
      // 命令刚下达、溃退和旧情报均不画，步迹放在兵簇下方。
      if(!stale&&!d.isRouted&&d.motion==='WITHDRAWING'&&d.order==='RETREAT'&&d.spd>0&&d.path&&d.path.length){
        const next=d.path[0], dx=next.x-drawX, dy=next.y-drawY, len=Math.hypot(dx,dy);
        if(len>.01){
          withdrawalMarks.push(u.id);
          const ux=dx/len, uy=dy/len, x=ax-ux*S.TILE*.55, y=ay-uy*S.TILE*.55;
          ctx.save();ctx.globalAlpha=.8;ctx.strokeStyle='#8fc8bd';ctx.lineWidth=1.7/cam.zoom;
          for(let j=0;j<2;j++){
            const cx=x-ux*j*6/cam.zoom, cy=y-uy*j*6/cam.zoom, r=3.4/cam.zoom;
            ctx.beginPath();ctx.moveTo(cx-ux*r-uy*r,cy-uy*r+ux*r);
            ctx.lineTo(cx,cy);ctx.lineTo(cx-ux*r+uy*r,cy-uy*r-ux*r);ctx.stroke();
          }
          ctx.restore();
        }
      }
      drawCluster(u,ax,ay,d,!stale);
      // 状态三条全部让到簇**外面**（实机截图后改的）：原来生命/士气条压在兵身上，
      //   主将框又占满中央，整簇糊成一团色块，多单位白做。
      // ⑸9 起一律按**编队包围盒**定位：方阵 0.65 格宽、线阵 1.4 格宽，写死 20px 就会条子飘在兵外面。
      const bb=TROOP.troopBounds(u,ax,ay,d);
      const bw=Math.max(15,bb.x1-bb.x0), bx=(bb.x0+bb.x1)/2-bw/2, by=bb.y0-8.6;
      const bh=Math.max(16,bb.y1-bb.y0);
      // 122：条子加粗（2.6→3.2 高，填充 1.6→2.2）。原来那一版在 1440 宽画面里只有一两像素，
      //   掉血掉到 90% 都看不出来——上司原话「看不出兵力值体力值在下降」。
      if(!ink?.ready){
      ctx.fillStyle='#211d1b';ctx.fillRect(bx-.6,by,bw+1.1,3.2);
      ctx.fillStyle=u.team==='blue'?'#9ac77e':'#d77861';ctx.fillRect(bx,by+.5,bw*Math.max(0,d.hp/d.maxHp),2.2);
      ctx.fillStyle='#191d19';ctx.fillRect(bx-.6,by+3.6,bw+1.1,3.2);
      ctx.fillStyle=d.morale>=70?'#e3c96a':d.morale>=40?'#d59a55':'#cf6152';ctx.fillRect(bx,by+4.1,bw*Math.max(0,d.morale/100),2.2);
      // 右侧竖条：精力。戒备中转金色——一眼看出谁在烧精力、谁已经累了
      //   ⑸9：队形高的时候（线阵两排、纵阵五排）竖条不能跟着涨到 60px——那会读成一条杂线，
      //   所以钉死 18 像素高、贴包围盒顶端，长度只表示精力比例。
      const sh=Math.min(18,bh);
      // 122：精力竖条也加宽到 2.4——原来 1.5 宽，看不出在掉（"体力值在下降"看不见）
      ctx.fillStyle='#191d19';ctx.fillRect(bb.x1+2.2,bb.y0+.6,2.4,sh);
      ctx.fillStyle=d.stance==='FORMED'?'#e3c96a':d.stamina<S.STAMINA.TIRED?'#cf6152':'#7fae7a';
      const staminaH=sh*(d.stamina/S.STAMINA.MAX);ctx.fillRect(bb.x1+2.2,bb.y0+.6+sh-staminaH,2.4,staminaH);
      }
      ctx.globalAlpha=1;
      // 122：交战表现。判据用 S.isEngaged（与伤害结算同源：最近 3 秒内真的挨过打），
      //   **不用 targetId**——刚下令"去追"那一刻就赋 targetId，拿它判会把行军画成交战。
      const engNow=!stale&&S.isEngaged(u);
      // 163 ②：整场常驻的橙色呼吸框删掉。"在打"改由名牌配色与接触线的小火星表达。
      // 157：命中动作——**只由真实命中触发**（lastHitAt 变了才补一下）。
      //   157 之前这里是一条常驻交叉线、120ms 换一次相，等于"不管有没有打都在动"，
      //   而且只有 6 像素，压在 59×52 的兵簇上根本看不见。
      //   现在：交点＝两簇中心的中点，方向＝从挨打这侧指过去，半径跟这一刀的伤害走。
      //   画法在后面统一画（见 "命中动作最后画"），这里只登记。
      if(!stale&&u.lastHitAt>=0&&blowSeen.get(u.id)!==u.lastHitAt){
        blowSeen.set(u.id,u.lastHitAt);
        // 首次看到旧受击记录时不补画。远程命中由已有齐射表现。
        const recent=S.simTime-u.lastHitAt>=-1e-6&&S.simTime-u.lastHitAt<=.15;
        if(!recent||u.lastHitKind==='ranged') {
          // 保留命中时间去重，伤害数字仍按原逻辑处理。
        } else {
        const foe=foeOf(u);
        let hx=ax, hy=ay, ang=u.team==='blue'?0:Math.PI;
        const foeVisible=foe&&foe.hp>0&&(foe.team==='blue'?!S.isStale(foe):fogState.get(foe.id)?.mode==='live');
        if(foeVisible){
          const fp=S.renderPos(foe);
          const px=(fp.x+.5)*S.TILE, py=(fp.y+.5)*S.TILE;
          const ct=contactPoint(u,ax,ay,foe,px,py);
          hx=ct.x; hy=ct.y; ang=Math.atan2(py-ay,px-ax);
        } else {
          // 对手已经不在（阵亡/撤退/信息太旧）：画在自己簇朝敌的那一侧，别画在簇心
          const ct=contactPoint(u,ax,ay,null,ax+Math.cos(ang)*S.TILE,ay+Math.sin(ang)*S.TILE);
          hx=ct.x; hy=ct.y;
        }
        // 沿接触线抖一下：只由 (id, 这一刀的时刻) 决定，同一刀每帧都在同一处。
        //   id 是字符串（E_INF 这种），先折成数字，否则 Math.sin('E_INF'…) = NaN。
        const jit=Math.sin(seedOf(u)*0.0173+u.lastHitAt*0.3117)*S.TILE*0.4;
        hx+=Math.cos(ang+Math.PI/2)*jit; hy+=Math.sin(ang+Math.PI/2)*jit;
        // 一刀 1~2 处小火星，第二处的位置也由同一把哈希决定，不掷骰子
        // 冲击方向只从当前可见双方位置取得，缺字段或失视时保留普通局部命中。
        const rush=typeof S.drainRushImpacts!=='function'&&u.lastHitKind==='melee'&&u.lastHitRushImpact===true&&!!foeVisible;
        const two=rush?1:(hash01(u.id+'@'+u.lastHitAt)>0.5?2:1);
        if(rush) ang+=Math.PI;
        for(let k=0;k<two;k++){
          const off=k?jit*.55:0;
          sparks.push({x:hx+Math.cos(ang)*off,y:hy+Math.sin(ang)*off,ang,dmg:(u.lastHitDmg||0),t0:fxT,
                       rush:rush&&k===0,foeId:foeVisible?foe.id:null,id:u.id,hitAt:u.lastHitAt,
                       bb:{x0:bb.x0,y0:bb.y0,x1:bb.x1,y1:bb.y1}});
        }
        if(sparks.length>24) sparks.splice(0,sparks.length-24);
        }
      }
      // 122：这一刀掉了多少——红色数字上浮淡出。同一刀只飘一次（按 lastHitAt 去重）。
      if(!stale&&u.lastHitAt>=0&&hitSeen.get(u.id)!==u.lastHitAt){
        hitSeen.set(u.id,u.lastHitAt);
        // 163 ①：一个兵要挨 20 刀才倒，每刀飘 -10 反而盖住"兵没了"这件事。
        //   默认只在玩家正看着这支时飘；调试开关可恢复全量。
        if(u.lastHitDmg>0&&(selected===u||selection.includes(u)||floatersOn()))
          floaters.push({x:bb.x1+4.5,y:bb.y0-3,txt:'-'+u.lastHitDmg,t0:fxT});
      }
      // 121：头顶标识。画在状态条之上、且**不吃减淡 alpha**——溃退/滞后的部队可以画淡，
      //   但"这是哪一支"必须一直读得清。
      // 立绘版把三条读数一同移入避让后的番号牌，不能让兵条随整个阵宽穿过别队。
      queueUnitTag(u,bb,ax,ink?.ready?bb.y0-6/cam.zoom:by,engNow,d);
      // 认知角标（2026-11-23 改读遇敌档）：红杠＝已发现，黄点＝有预期，灰点＝未预期/未接敌。
      //   白框闪烁的"措手不及"随反应延迟一起删了——那个状态已经不存在。
      if(!ink?.ready){
      if(d.meet==='已发现'){
        ctx.fillStyle='#e2726a';ctx.fillRect(bx+bw+1.6,by+.2,2,4.8);
      } else {
        ctx.fillStyle=d.meet==='有预期'?'#e0c25f':'#7d8a80';
        ctx.fillRect(bx+bw+1.6,by+1.4,2.4,2.4);
      }
      }
      if(d.isRouted){ctx.strokeStyle='#e7d98f';ctx.setLineDash([3,2]);ctx.strokeRect(bb.x0-.5,bb.y0-.5,bb.x1-bb.x0+1,bb.y1-bb.y0+1);ctx.setLineDash([]);}
      else if(d.morale<=35){ctx.strokeStyle='#d9534f';ctx.strokeRect(bb.x0-1.5,bb.y0-1.5,bb.x1-bb.x0+3,bb.y1-bb.y0+3);}
      // 情报滞后：虚框 + 上方小沙漏，和"实时"一眼能分开
      if(stale){
        ctx.strokeStyle='#9fb2c8';ctx.setLineDash([2,2]);ctx.strokeRect(bb.x0-1.2,bb.y0-1.2,bb.x1-bb.x0+2.4,bb.y1-bb.y0+2.4);ctx.setLineDash([]);
        ctx.fillStyle='#9fb2c8';ctx.font=`${7/cam.zoom}px sans-serif`;ctx.fillText('⧗',bb.x1-8,bb.y0-9);
      }
      if(!ink?.ready&&u===S.commander&&u.hp>0){
        // 将旗：小旗杆 + 旗面，画在簇右上（认知角标在左上，两者不撞）
        // 163 ⑤：溃退时旗歪倒、颜色发灰——整队不受控这件事在旗上也能读出来
        const fx=bb.x1+2.1,fy=by-2;
        ctx.save();ctx.translate(fx,fy);
        if(d.isRouted&&!reducedMotion)ctx.rotate(.62);
        ctx.fillStyle=d.isRouted?'#9a9a8f':'#f2d97a';ctx.fillRect(-.7,-4.5,1.4,4.5);
        ctx.fillStyle=d.isRouted?'#858b80':'#e8b93f';ctx.fillRect(.3,-4.5,4,3.2);
        ctx.restore();
      }
      // 选中框画四个角标而不是整框：整框会把一簇兵重新框成"一个方块"，
      //   和"多单位"的设定打架。角标只标范围，不封口。
      if(selection.includes(u)){
        // 角标压在编队外一点点，不压兵：压在兵上会让人以为那几个兵才是入选的
        const x0=bb.x0-2.5,y0=bb.y0-2.5,x1=bb.x1+2.5,y1=bb.y1+2.5,k=5;
        ctx.strokeStyle='#f0dc83';ctx.lineWidth=ink?.ready?2.3/cam.zoom:2;ctx.beginPath();
        ctx.moveTo(x0,y0+k);ctx.lineTo(x0,y0);ctx.lineTo(x0+k,y0);
        ctx.moveTo(x1-k,y0);ctx.lineTo(x1,y0);ctx.lineTo(x1,y0+k);
        ctx.moveTo(x0,y1-k);ctx.lineTo(x0,y1);ctx.lineTo(x0+k,y1);
        ctx.moveTo(x1-k,y1);ctx.lineTo(x1,y1);ctx.lineTo(x1,y1-k);
        ctx.stroke();ctx.lineWidth=1;
        // 正面小三角：阵型一摊开，"哪边是正面"就得靠它，否则线阵看不出朝谁。
        //   ⑸9：贴着包围盒边缘画、尖端只出 2.2 像素——做大了会盖过士兵，还会戳到选中角标外面。
        //   67：队形朝向也归 troop.js 的动画状态（`u.head` 已退役）。
        const hd=TROOP.headOf(u);
        const fx=ax+hd.x*((bb.x1-bb.x0)/2+1), fy=ay+hd.y*((bb.y1-bb.y0)/2+1);
        ctx.fillStyle='#f0dc83';ctx.beginPath();
        ctx.moveTo(fx+hd.x*2.2,fy+hd.y*2.2);
        ctx.lineTo(fx-hd.y*1.4-hd.x*.6,fy+hd.x*1.4-hd.y*.6);
        ctx.lineTo(fx+hd.y*1.4-hd.x*.6,fy-hd.x*1.4-hd.y*.6);
        ctx.closePath();ctx.fill();
        // 122：选中时把兵力/精力写成数字贴在脚下。条子看趋势、数字看"掉了多少"——
        //   上司原话「看不出兵力值体力值在下降」，光加粗条子还是只能看出"短了一点"。
        //   只给选中的画：八支全画就把战场糊成一片字。
        if(!stale&&!(ink?.ready&&document.body.classList.contains('has-court')&&!document.body.classList.contains('cq-fold'))){
          const ls=labelScale;
          ctx.font=`600 ${9.5*ls/cam.zoom}px "Microsoft YaHei UI",sans-serif`;
          ctx.textAlign='center';ctx.textBaseline='middle';
          const l1=`兵力 ${Math.round(d.hp)} / ${d.maxHp}`;
          const l2=`精力 ${Math.round(d.stamina)} / ${Math.round(S.STAMINA.MAX)}`;
          const ly=bb.y1+9*ls/cam.zoom, gap=11*ls/cam.zoom;
          ctx.lineWidth=2.4/cam.zoom;ctx.strokeStyle='rgba(16,12,10,.8)';
          ctx.strokeText(l1,ax,ly);ctx.strokeText(l2,ax,ly+gap);
          ctx.fillStyle='#efe9d7';ctx.fillText(l1,ax,ly);ctx.fillText(l2,ax,ly+gap);
          ctx.lineWidth=1;ctx.textAlign='left';ctx.textBaseline='alphabetic';
        }
      }
      if(!stale&&u.order==='DEFEND'&&u.hold){ctx.strokeStyle='#8fbf6a';ctx.strokeRect(u.hold.x*S.TILE+3,u.hold.y*S.TILE+3,14,14);}
    }
    // 敌军残影（薄雾区）：灰色半透明方块 + ?，位置=最后目击点
    {
      const fogState=S.enemyFogState();
      for(const [id,st] of fogState){
        if(st.mode!=='ghost')continue;
        const px=(st.x+.5)*S.TILE-10,py=(st.y+.5)*S.TILE-10;
        ctx.globalAlpha=Math.max(.25,1-st.age/S.FOG.ghostTTL);
        ctx.fillStyle='#8a8f8a';ctx.fillRect(px+4,py+4,12,12);
        ctx.fillStyle='#f1edcf';ctx.fillRect(px+7,py+7,6,6);
        ctx.globalAlpha=1;
        ctx.fillStyle='#c7caba';ctx.font=`${9/cam.zoom}px sans-serif`;ctx.fillText('? '+id+' · '+Math.floor(st.age)+'s',px+15,py+8);
      }
    }
    // 独立事件保留同一步的多次冲锋，普通受击字段可能已被后续命中覆盖。
    for(const e of rushBatch){
      if(rushSeen.has(e.eventId))continue;
      rushSeen.add(e.eventId);
      const age=S.simTime-e.time;
      if(!Number.isFinite(age)||age< -1e-6||age>.5)continue;
      const a=S.targetById(e.attackerId), b=S.targetById(e.targetId);
      const live=u=>u&&u.hp>0&&(u.team==='blue'?!S.isStale(u):fogState.get(u.id)?.mode==='live');
      if(!live(a)||!live(b))continue;
      const ap=drawnAt.get(a.id),bp=drawnAt.get(b.id);
      if(!ap||!bp)continue;
      const ct=contactPoint(b,bp.x,bp.y,a,ap.x,ap.y);
      sparks.push({x:ct.x,y:ct.y,ang:Math.atan2(bp.y-ap.y,bp.x-ap.x),dmg:e.damage,
        t0:fxT,rush:true,foeId:a.id,id:b.id,hitAt:e.time,eventId:e.eventId});
    }
    // 160 U3：箭。一行细线＋头部小三角，深色垫底一遍再画亮色（压在林地/迷雾上也看得见）。
    //   箭在飞的时候不阻塞任何东西：它只是"这一刻发生过一箭"的回放，飞完就没了。
    //   prefers-reduced-motion 下不飞——只在目标处闪一圈，把位移整个去掉。
    if(arrows.length){
      const vr=camRect(), pad=2*S.TILE;
      for(const a of arrows){
        const age=fxT-a.t0, k=Math.min(1,age/a.dur);
        // 视口外的不画：攒在队列里不影响任何判定，这里只省像素
        if(Math.min(a.x0,a.x1)>vr.x+vr.w+pad || Math.max(a.x0,a.x1)<vr.x-pad ||
           Math.min(a.y0,a.y1)>vr.y+vr.h+pad || Math.max(a.y0,a.y1)<vr.y-pad) continue;
        // 己方用暖白（与冲锋箭头的琥珀同一族），敌方偏红——两队对射时不用数也能分出方向
        const col=a.team==='blue'?'#fff2cf':'#ffb9a0';
        if(reducedMotion){
          if(age<=SHOT_HIT_FLASH){
            ctx.globalAlpha=.85*(1-age/SHOT_HIT_FLASH);
            ctx.strokeStyle=col;ctx.lineWidth=1.6/cam.zoom;
            ctx.beginPath();ctx.arc(a.x1,a.y1,5/cam.zoom,0,Math.PI*2);ctx.stroke();
          }
          continue;
        }
        // 163 ④：抛物线飞，位置从弧线上取；切线角取 k 与 k+.02 两点，箭头才顺着弧走
        const p=arrowPos(a,k), pn=arrowPos(a,Math.min(1,k+.02));
        const hx=p.x, hy=p.y;
        // 尾迹只留最后 35% 一段：整条线拉满会读成激光，不像箭
        const kt=Math.max(0,k-.35);
        const tail=arrowPos(a,kt);
        const tx=tail.x, ty=tail.y;
        const ang=Math.atan2(pn.y-p.y,pn.x-p.x);
        // 命中后多留 120ms 收尾；未命中飞完就插地，插地记录只画不动
        const fade=a.hit?Math.max(0,1-(age-a.dur)/SHOT_HIT_FLASH):1;
        if(age>=a.dur&&!a.hit&&!a.stuck){
          a.stuck=true;
          stuckArrows.push({x:a.x1,y:a.y1,t0:fxT,team:a.team});
          if(stuckArrows.length>ARROWS_MAX)stuckArrows.splice(0,stuckArrows.length-ARROWS_MAX);
        }
        if(age<a.dur){
          arrowDraws.push({team:a.team,x0:a.x0,y0:a.y0,x1:a.x1,y1:a.y1});
          for(const pass of [0,1]){
            ctx.strokeStyle=pass?col:'rgba(24,18,12,.55)';
            ctx.lineWidth=(pass?1.8:3.6)/cam.zoom;
            ctx.globalAlpha=pass?1:.8;
            ctx.beginPath();ctx.moveTo(tx,ty);ctx.lineTo(hx,hy);ctx.stroke();
          }
          const hl=6/cam.zoom;   // 屏幕 6 像素：再小就只是条线，看不出"这是箭"
          ctx.fillStyle=col;ctx.globalAlpha=1;
          ctx.beginPath();
          ctx.moveTo(hx+Math.cos(ang)*hl,hy+Math.sin(ang)*hl);
          ctx.lineTo(hx-Math.cos(ang-.5)*hl*.7,hy-Math.sin(ang-.5)*hl*.7);
          ctx.lineTo(hx-Math.cos(ang+.5)*hl*.7,hy-Math.sin(ang+.5)*hl*.7);
          ctx.closePath();ctx.fill();
        }
        // 命中：落地那一下在目标处留个短闪，看得出"射中了"；未命中什么都不留
        if(a.hit&&age>=a.dur&&fade>0){
          ctx.globalAlpha=.8*fade;
          ctx.strokeStyle=col;ctx.lineWidth=1.4/cam.zoom;
          ctx.beginPath();ctx.arc(a.x1,a.y1,3.5/cam.zoom,0,Math.PI*2);ctx.stroke();
        }
      }
      ctx.globalAlpha=1;ctx.lineWidth=1;
    }
    // 163 ④：落空的箭插在地上 2 秒——它是"这一箭没中"的唯一可见证据。
    //   命中与否只认 pushShot 的 hit，这里不重算，也不改任何 sim 字段。
    if(stuckArrows.length){
      for(let i=stuckArrows.length-1;i>=0;i--){
        const a=stuckArrows[i], age=fxT-a.t0;
        if(age>STUCK_TTL){stuckArrows.splice(i,1);continue;}
        ctx.globalAlpha=.75*(1-age/STUCK_TTL);
        ctx.strokeStyle='rgba(24,20,14,.85)';ctx.lineWidth=2.2/cam.zoom;
        ctx.beginPath();ctx.moveTo(a.x-2/cam.zoom,a.y-5/cam.zoom);ctx.lineTo(a.x+1/cam.zoom,a.y+2/cam.zoom);ctx.stroke();
        ctx.strokeStyle=a.team==='blue'?'#fff2cf':'#ffb9a0';ctx.lineWidth=1/cam.zoom;
        ctx.beginPath();ctx.moveTo(a.x-2/cam.zoom,a.y-5/cam.zoom);ctx.lineTo(a.x,a.y-1/cam.zoom);ctx.stroke();
      }
      ctx.globalAlpha=1;ctx.lineWidth=1;
    }
    // 157：命中动作最后画（所有单位都画完了）。三样东西按时间铺开：
    //   ① 0–70ms　被砍那簇描一圈 1px 白边——"这一下打在身上"，过了就收；
    //   ② 0–120ms 一道弧线从我这侧扫过去，扫完淡出（不是常驻一条线）；
    //   ③ 0–210ms 同期的十字爆点，半径跟这一刀的伤害走（10–16px），深色描边压在兵簇上也看得见。
    //   没有新命中就没有东西在动；连续交战靠 lastHitAt 一次次补。
    if(sparks.length){
      for(const s of sparks){
        const age=fxT-s.t0;
        if(s.rush){
          if(age>RUSH_HIT_LIFE)continue;
          const source=S.targetById(s.foeId),target=S.targetById(s.id);
          if(!source||!target||[source,target].some(u=>u.hp<=0||(u.team==='blue'?S.isStale(u):fogState.get(u.id)?.mode!=='live')))continue;
          // 短促的接触压痕沿撞击方向展开，范围限制在前排附近。
          const p=reducedMotion?.55:Math.min(1,age/RUSH_HIT_LIFE), ux=Math.cos(s.ang), uy=Math.sin(s.ang);
          const r=(4+7*p)/cam.zoom, x=s.x+ux*r*.35, y=s.y+uy*r*.35;
          s.painted=true;
          ctx.globalAlpha=1-p;
          for(const pass of [0,1]){
            ctx.strokeStyle=pass?'#ffe1a0':'#39251a';ctx.lineWidth=(pass?2.1:4)/cam.zoom;
            ctx.beginPath();
            for(const side of [-1,1]){
              ctx.moveTo(x-ux*r-uy*r*.55*side,y-uy*r+ux*r*.55*side);
              ctx.lineTo(x-uy*r*.8*side,y+ux*r*.8*side);
            }
            ctx.stroke();
          }
          ctx.globalAlpha=1;ctx.lineWidth=1;continue;
        }
        if(age>HIT_LIFE) continue;
        // 163 ②：半径跟兵身走（1~1.5 倍），不再按伤害放大到 16px 的簇级符号
        const body=TROOP.bodyOf?TROOP.bodyOf(S.commander||{}):TROOP.BODY;
        const r=body*1.2/cam.zoom;
        const fade=age<=90?1:Math.max(0,1-(age-90)/(HIT_LIFE-90));
        if(age<90&&s.bb){          // ① 白边：约 5 帧
          ctx.globalAlpha=.95*(1-age/90);
          ctx.strokeStyle='#fff8e6';ctx.lineWidth=1.4/cam.zoom;
          ctx.strokeRect(s.bb.x0-.8,s.bb.y0-.8,s.bb.x1-s.bb.x0+1.6,s.bb.y1-s.bb.y0+1.6);
          ctx.globalAlpha=1;
        }
        const k=Math.min(1,age/120);
        // ② 弧线：从 ang-1.0 扫到 ang+1.0，120ms 走完，每笔画两遍（深色垫底＋亮黄）
        const mid=s.ang-1.0+2.0*k;
        for(const pass of [0,1]){
          ctx.strokeStyle=pass?`rgba(255,232,168,${(.95*fade).toFixed(3)})`:`rgba(40,18,8,${(.7*fade).toFixed(3)})`;
          ctx.lineWidth=(pass?2.7:4.6)/cam.zoom;
          ctx.beginPath();
          ctx.arc(s.x,s.y,r*1.15,mid-.55,mid+.55);
          ctx.stroke();
        }
        // ③ 十字爆点：0.45r → r，90ms 涨满，之后随 fade 收掉
        const b=r*(.45+.55*Math.min(1,age/90));
        for(const pass of [0,1]){
          ctx.strokeStyle=pass?`rgba(255,224,150,${(.9*fade).toFixed(3)})`:`rgba(34,14,6,${(.78*fade).toFixed(3)})`;
          ctx.lineWidth=(pass?2.4:4.2)/cam.zoom;
          ctx.beginPath();
          ctx.moveTo(s.x-b,s.y-b*.55);ctx.lineTo(s.x+b,s.y+b*.55);
          ctx.moveTo(s.x-b*.55,s.y+b);ctx.lineTo(s.x+b*.55,s.y-b);
          ctx.stroke();
        }
      }
      ctx.lineWidth=1;ctx.globalAlpha=1;
    }
    lastMarks=sparks;   // 122/157：只给测试读，钉住"打起来真的画了刀光，不是只改了状态"
    // 122：掉血数字最后画（压在所有单位之上）。0.85 秒上浮 13 像素、末段淡出。
    if(floaters.length){
      ctx.font=`700 ${11/cam.zoom}px "Microsoft YaHei UI",sans-serif`;
      ctx.textAlign='left';ctx.textBaseline='middle';
      for(let i=floaters.length-1;i>=0;i--){
        const f=floaters[i], age=fxT-f.t0;
        if(age>850){floaters.splice(i,1);continue;}
        const k=age/850, y=f.y-k*13/cam.zoom;
        // 深色描边：飘过林地/草地时红字不糊
        ctx.globalAlpha=(1-k*k)*.95;
        ctx.lineWidth=2.6/cam.zoom;ctx.strokeStyle='rgba(18,12,10,.82)';ctx.strokeText(f.txt,f.x,y);
        ctx.fillStyle='#ff6f55';ctx.fillText(f.txt,f.x,y);
      }
      ctx.globalAlpha=1;ctx.lineWidth=1;ctx.textBaseline='alphabetic';
    }
    // 选中部队的最后目击点：有预期时画个问号，玩家能看出情报指向哪里，也知道那是旧位置
    if(selected&&selected.hp>0&&selected.meet&&selected.alert!=='ALERT'&&selected.contact){
      const cx=selected.contact.x*S.TILE+S.TILE/2,cy=selected.contact.y*S.TILE+S.TILE/2;
      ctx.strokeStyle='#e0c25f';ctx.setLineDash([2,3]);
      ctx.beginPath();ctx.arc(cx,cy,S.TILE*.85,0,Math.PI*2);ctx.stroke();ctx.setLineDash([]);
      ctx.fillStyle='#e0c25f';ctx.font=`600 ${10/cam.zoom}px "Microsoft YaHei UI",sans-serif`;ctx.textAlign='center';
      ctx.fillText('?',cx,cy+3.5);ctx.textAlign='left';
    }
    // 124：冲锋瞄准指示（从主将脚下拉出的箭头）。画在世界坐标里，
    //   所以放在 setTransform 归屏幕之前——它必须跟着主将/镜头走，不能是屏幕上的一个固定贴图。
    if(aim&&S.commander&&S.commander.hp>0)drawChargeAim();
    layoutUnitTags();
    // 覆盖层回到屏幕坐标画：胜负横幅、小地图都跟相机无关，缩放里画会跑偏
    ctx.setTransform(1,0,0,1,0,0);
    if(S.result){
      ctx.fillStyle='rgba(15,20,18,.78)';ctx.fillRect(0,canvas.height/2-46,canvas.width,92);
      ctx.fillStyle=S.result==='WIN'?'#b6dd8c':'#e19a86';ctx.font='600 22px "Microsoft YaHei UI",sans-serif';ctx.textAlign='center';
      // 结算时军令簿可以保持只读展开。窄桌面给文字留出不被遮挡的安全区。
      let mid=canvas.width/2,span=canvas.width-16;
      const book=document.querySelector?.('body:not(.is-mobile) #missionBook:not([hidden])');
      if(book&&canvas.getBoundingClientRect){
        const area=canvas.getBoundingClientRect(),free=(book.getBoundingClientRect().left-area.left)*canvas.width/area.width;
        const width=ctx.measureText?.(String(S.resultWhy||'')+' · 我方胜利')?.width||380;
        if(free>220&&free<mid+width/2+12){span=free-24;mid=free/2;}
      }
      ctx.fillText(`${S.resultWhy||''} · ${S.result==='WIN'?'我方胜利':'战斗失败'}`,mid,canvas.height/2-2,span);
      // 119：结算后要能继续玩。提示与右侧按钮同步，别让玩家只能去刷地址栏。
      ctx.fillStyle='rgba(230,236,228,.82)';ctx.font='13px "Microsoft YaHei UI",sans-serif';
      ctx.fillText(replayHint(),mid,canvas.height/2+23,span);
      const damaged=S.units.filter(u=>u.name&&u.maxHp>0&&u.hp<u.maxHp)
        .sort((a,b)=>(b.maxHp-b.hp)-(a.maxHp-a.hp)||String(a.id).localeCompare(String(b.id)))[0];
      if(damaged)ctx.fillText(`本方受损：${damaged.name}`,mid,canvas.height/2+40,span);
      ctx.textAlign='left';
    }
    drawMinimap();
  }

  // ── 小地图：整图缩略 + 视口框 + 点蓝点看部队 ──────────────────────
  const mini=document.getElementById('minimap');
  const mctx=mini&&mini.getContext?mini.getContext('2d'):null;
  // 63：小地图的**地形也只烘一次**。原来每帧 64×48=3072 个块、每块一到两次 fillRect，
  //   是这一帧里开销最大的一块（实测比主地图还多），而地形在换图前根本不变。
  //   烘完每帧只剩：贴图 1 次 + 迷雾 3 次路径填充 + 十来个点位。
  let miniCache=null, miniCacheKey='';
  function miniTerrain(){
    const W=mini.width||240,H=mini.height||180;
    const key=`${S.COLS}x${S.ROWS}#${S.SEED||''}@${W}x${H}`;
    if(miniCache&&miniCacheKey===key)return miniCache;
    let c=null,g=null;
    try{c=document.createElement('canvas');c.width=W;c.height=H;g=c.getContext('2d');}catch(_){}
    if(!g)return null;
    // 65：直接缩贴主地图那张烘好的地形。原来按 2 格一块平涂，一格 1.9 像素——
    //   小地图本来就是判断"哪边是林子、河往哪弯"的地方，画成一盘马赛克等于白画。
    //   顺手还快：一次 drawImage 换掉 3072 次 fillRect。
    const tc=terrainCanvas();
    if(tc){
      g.imageSmoothingEnabled=true;
      g.drawImage(tc,0,0,W,H);
      miniCache=c;miniCacheKey=key;
      return c;
    }
    // 兜底（node 桩 / 烘图失败）：逐块平涂
    const cw=W/S.COLS,ch=H/S.ROWS,STEP=2;
    for(let y=0;y<S.ROWS;y+=STEP)for(let x=0;x<S.COLS;x+=STEP){
      const bx=Math.floor(x*cw),by=Math.floor(y*ch),bw=Math.ceil(cw*STEP),bh=Math.ceil(ch*STEP);
      g.fillStyle=S.colors[S.tileOf({x,y})];
      g.fillRect(bx,by,bw,bh);
    }
    miniCache=c;miniCacheKey=key;
    return c;
  }
  function drawMinimap(){
    if(!mctx)return;
    const W=mini.width||160,H=mini.height||120;
    const cw=W/S.COLS, ch=H/S.ROWS;
    mctx.setTransform(1,0,0,1,0,0);
    mctx.clearRect(0,0,W,H);
    // 98（Q10/Q11）：小地图也守两档，**不要全黑的迷雾**（上司特别补的那条）。
    //   它画的是全图军图，地形轮廓始终可见；只有敌情信息受视野约束。

    const mc=miniTerrain();
    if(mc)mctx.drawImage(mc,0,0);
    // 三处目标点在小地图上也要能看见：营地（按可展示状态染色）+ 双方本营（按归属染色）
    // U1c：统一走 siteView——未探明用中性灰（#9aa095），已知未持中性的黄，我方蓝、敌方红；
    //   失视的营地不再按真值染色（旧写法只在这里门控过，其余四处会泄露敌占）。
    for(const sys of (S.sites||[])){
      const v=siteView(sys);
      // 158：营地只铺 35%（与全图同一档）。原来是实心块，蓝营 #8fc0e4 与己方部队的
      //   #478ac2 同一色系 → 站在营里的部队点整片糊掉（上司原话「小地图上看不见己方部队」）。
      mctx.globalAlpha=.35;
      mctx.fillStyle=v.col.mini;
      mctx.fillRect(sys.x1*cw,sys.y1*ch,(sys.x2-sys.x1+1)*cw,(sys.y2-sys.y1+1)*ch);
      mctx.globalAlpha=1;
    }
    // 161（① 上司："下属部队经常不在小地图上显示，永远都应该在小地图上有显示"）：
    //   本营原来**实心**填 #7fb2dc——那是和己方部队（#478ac2）同一色系的浅蓝，
    //   四支部队站在营里时整片糊成一块，看着就是"营里没人"。营地早在 158 就改成 35% 了，
    //   本营漏了这一步。现在本营也只铺 35% + 一圈描边，"营"和"营里的兵"分开。
    for(const b of S.bases){
      const bx=b.x1*cw,by=b.y1*ch,bw=(b.x2-b.x1+1)*cw,bh=(b.y2-b.y1+1)*ch;
      mctx.globalAlpha=.35;
      mctx.fillStyle=b.owner==='blue'?'#7fb2dc':'#d68d7c';
      mctx.fillRect(bx,by,bw,bh);
      mctx.globalAlpha=1;
      mctx.strokeStyle=b.owner==='blue'?'rgba(127,178,220,.85)':'rgba(214,141,124,.85)';
      mctx.lineWidth=1;mctx.strokeRect(bx+.5,by+.5,Math.max(1,bw-1),Math.max(1,bh-1));
      mctx.lineWidth=1;
    }
    // 关卡：敌军**刷出瞬间**的位置（地图给的一次性快照，不跟人走）。
    //   这里刻意不过迷雾：援军从哪个方向来，是这一关要告诉玩家的信息；
    //   用空心方框区分"已知会出现的位置"与"此刻看见的部队"（后者是实心小点，见下）。
    if(S.scenarioMarks){
      for(const m of S.scenarioMarks()){
        mctx.strokeStyle='#e08a7a';mctx.lineWidth=1.5;
        mctx.strokeRect(m.x*cw-3,m.y*ch-3,6,6);
        mctx.fillStyle='rgba(224,138,122,.85)';
        mctx.fillRect(m.x*cw-1,m.y*ch-1,2,2);
      }
      mctx.lineWidth=1;
    }
    const fs=S.enemyFogState();
    // 162 U1：己军点径按**格宽封顶**（≤2 格），不再是地图宽度的百分比。
    //   这张图 224 格铺 240px，一格只有 1.071px；161 取的 10px 点＝9.3 格宽，
    //   三支相隔 1 格的部队整块叠在一起，只有最后画的那支有像素。
    //   下限按实际显示尺寸保底（屏上至少 3 CSS px）：桌面 240px 后援按 1:1 显示 → 3px，
    //   手机 CSS 96px → 8px 后援（屏上仍是 3px）。手机上一个点仍会盖约 7 格，
    //   那是物理分辨率所限，靠下面的"簇 + 数量"读，不靠逐支颜色。
    const enemyDot=Math.max(4,Math.round(W*.042));
    const showW=mini.clientWidth||W, scale=showW/W;
    const dot=Math.max(Math.min(2,Math.floor(2*Math.min(cw,ch))),Math.ceil(3/Math.max(scale,.01)));
    const mine=S.allUnits.filter(u=>u.hp>0&&u.team==='blue');
    // 162 U1：按"同格或相邻 1 格"把己军聚成簇，簇内多于一支就在旁边标数量。
    //   绘制分两层：先画所有描边、再画所有实心。否则邻支的描边会盖掉前一支的颜色像素。
    const clusters=[];
    for(const u of mine){
      let hit=null;
      for(const c of clusters){
        if(c.some(v=>Math.max(Math.abs(v.x-u.x),Math.abs(v.y-u.y))<=1)){hit=c;break;}
      }
      if(!hit){hit=[];clusters.push(hit);}
      hit.push(u);
    }
    for(const [id,st] of fs){
      if(st.mode!=='ghost')continue;
      mctx.strokeStyle='#c7caba';mctx.lineWidth=1;
      mctx.strokeRect(st.x*cw-2,st.y*ch-2,4,4);
    }
    for(const u of S.allUnits){
      if(u.hp<=0||u.team==='blue')continue;
      const st=fs.get(u.id);if(!st)continue;
      if(st.mode!=='live')continue;
      mctx.globalAlpha=1;mctx.fillStyle=u.color;
      mctx.fillRect(st.x*cw-enemyDot/2,st.y*ch-enemyDot/2,enemyDot,enemyDot);
      mctx.globalAlpha=1;
    }
    // 旧情报空心点画在实心之前：实心落笔会盖住它，它不冒充当前位置（160 U1 口径不变）
    for(const u of mine){
      const v=lagView(u);
      if(v&&v.stale>0&&(Math.round(v.x)!==Math.round(u.x)||Math.round(v.y)!==Math.round(u.y))){
        mctx.globalAlpha=.55;mctx.strokeStyle=u.color;mctx.lineWidth=1;
        mctx.strokeRect(Math.round(v.x*cw-dot/2)-.5,Math.round(v.y*ch-dot/2)-.5,dot+1,dot+1);
        mctx.globalAlpha=1;
      }
    }
    // 161 的两道描边（米白 + 深灰）照留，但整块画在填充之前、落在点外沿，
    //   两条路径合成一处实现；主将的黄框也在这一层。
    for(const u of mine){
      const bx=Math.round(u.x*cw-dot/2), by=Math.round(u.y*ch-dot/2);
      mctx.fillStyle='rgba(240,236,214,.85)';mctx.fillRect(bx-2,by-2,dot+4,dot+4);
      mctx.fillStyle='rgba(12,16,14,.9)';mctx.fillRect(bx-1,by-1,dot+2,dot+2);
      if(u===S.commander){mctx.strokeStyle='#f2d97a';mctx.lineWidth=1;mctx.strokeRect(bx-2.5,by-2.5,dot+5,dot+5);}
    }
    // 实心：己军按**真位置**画自己的颜色、整像素落笔。相邻 1 格的点会互相盖掉一部分，
    //   但每支至少留一列，按颜色取点仍读得到是哪几支。
    for(const u of mine){
      const bx=Math.round(u.x*cw-dot/2), by=Math.round(u.y*ch-dot/2);
      mctx.fillStyle=u.color;mctx.fillRect(bx,by,dot,dot);
    }
    // 簇数量：画在簇的右上方、点外侧。数字色 #f2d97a 与各队颜色相差很远，不干扰按色取点。
    // 162 U1 补：字号必须按**屏上尺寸**反算。小地图后援是 240×180，手机 CSS 只有 94×70
    //   （scale 0.39），写死 9px 落到屏上只有 3.5px——数字糊成一个黄点，手机上等于没有。
    //   按 1/scale 反算成 10 CSS px，桌面仍是 9~10px。
    const fpx=Math.max(9,Math.min(26,Math.round(10/Math.max(scale,.01))));
    for(const c of clusters){
      if(c.length<2)continue;
      const cx=c.reduce((s,u)=>s+u.x*cw,0)/c.length, cy=c.reduce((s,u)=>s+u.y*ch,0)/c.length;
      const lx=Math.round(cx+dot/2+3), ly=Math.round(cy-dot/2-fpx*0.25);
      mctx.fillStyle='rgba(10,14,12,.9)';
      mctx.fillRect(lx-2,ly-fpx,Math.round(fpx*0.72)+4,fpx+3);
      mctx.font=`bold ${fpx}px "Microsoft YaHei UI",sans-serif`;mctx.textAlign='left';
      mctx.fillStyle='#f2d97a';mctx.fillText(String(c.length),lx,ly);
    }
    mctx.lineWidth=1;
    const r=camRect();
    mctx.strokeStyle='#f0dc83';mctx.lineWidth=1.5;
    mctx.strokeRect(r.x/worldW()*W,r.y/worldH()*H,r.w/worldW()*W,r.h/worldH()*H);
    mctx.lineWidth=1;
  }
   // ── 全图（121）────────────────────────────────────────────────
  // 小地图 240×180：地形轮廓能看，地名看不清。这里摊开一张全图：
  //   **点小地图（没点到蓝点）或按 M** 打开，鼠标移到哪片地就报哪片的名字，**✕ 或 Esc** 关。
  // 画法与主视图、小地图同源——地形还是那张烘好的 terrainCanvas，营/本营/单位都读 SIM 的事实。
  //   另算一套坐标的代价是"小地图说的和大图说的不是一回事"，那种 bug 查起来极贵。
  const mapOv=document.getElementById('mapOverlay');
  const mapCv=document.getElementById('mapCanvas');
  const mapTipEl=document.getElementById('mapTip');
  const mapCloseBtn=document.getElementById('mapClose');
  const mapG=mapCv&&mapCv.getContext?mapCv.getContext('2d'):null;
  let mapOpen=false, mapBase=null, mapBaseAt=-1e9, mapCellIdx=null;
  let mapS=1, mapOX=0, mapOY=0, mapHover=null;
  const escHtml=s=>String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

  const KIND_NOTE={
    forest:'森林 · 可藏兵，林内视距 ×0.55', hill:'高地 · 每级视点 +1.5 格',
    marsh:'洼地 · 视点 −1.5 格，看不清对岸', bridge:'桥 · 过河通道',
    camp:'营地 · 营内回血回气', base:'本营 · 营内回血；被占则全军士气重挫',
  };
  const TERRAIN_NOTE={
    plain:'平地 · 行军无阻碍', forest:'森林 · 可藏兵，视距 ×0.55',
    hill:'高地 · 看得远', marsh:'洼地 · 视线受阻',
    river:'河道 · 只能从桥上过', bridge:'桥 · 过河通道', road:'道路 · 行军快',
  };

  // 格 → 地标。地貌片用它自己的格表（worldgen 带出来的只读 `cells`），
  //   桥/营/本营是矩形，按包围盒铺一格容差——桥是窄条，不铺容差鼠标永远差半格。
  function mapIndex(){
    if(mapCellIdx)return mapCellIdx;
    const idx=new Map();
    for(const l of (S.LANDMARKS||[])){
      if(l.hidden)continue;
      if(Array.isArray(l.cells)&&l.cells.length){
        for(const c of l.cells){const k=c[0]+','+c[1];if(!idx.has(k))idx.set(k,l);}
        continue;
      }
      const x1=Math.round((l.x1!=null?l.x1:l.x)-0.5), x2=Math.round((l.x2!=null?l.x2:l.x)+0.5);
      const y1=Math.round((l.y1!=null?l.y1:l.y)-0.5), y2=Math.round((l.y2!=null?l.y2:l.y)+0.5);
      for(let y=Math.max(0,y1);y<=Math.min(S.ROWS-1,y2);y++)
        for(let x=Math.max(0,x1);x<=Math.min(S.COLS-1,x2);x++){
          const k=x+','+y;if(!idx.has(k))idx.set(k,l);
        }
    }
    mapCellIdx=idx;
    return idx;
  }
  const inBox=(b,x,y)=>x>=b.x1&&x<=b.x2&&y>=b.y1&&y<=b.y2;
  // 悬停查询：返回 {name,note} 或 null。**判定只此一处**，提示框与高亮都读它。
  //   优先级：本营 > 营地 > 有名字的地貌 > 地形类别。营地压在地形之上，
  //   因为玩家问"这是哪儿"时，"西北营地"比"平地"有用。
  function mapInfoAt(x,y){
    if(!(x>=0&&y>=0&&x<S.COLS&&y<S.ROWS))return null;
    // 单位优先：看全图时"这支部队是谁"比"这块地叫什么"更常问。
    //   友军按 reported（同一条迷雾规矩）；敌军只认非残影的情报档。
    for(const u of (S.units||[])){
      if(u.hp<=0)continue;
      const v=lagView(u)||u;
      if(Math.hypot(v.x-x,v.y-y)<=0.9)
        return {name:u.name,note:`${u.type} · ${Math.round(v.hp)}/${Math.round(v.maxHp)} 兵 · ${u.state||''}${v.stale>0?' · 情报滞后':''}`};
    }
    try{
      const fs=S.enemyFogState?S.enemyFogState():null;
      if(fs)for(const [id,st] of fs){
        if(st.mode==='ghost'&&Math.hypot(st.x-x,st.y-y)<=0.9)
          return {name:id,note:`敌军旧情报 · ${Math.floor(st.age)} 秒前目击`};
      }
      for(const e of (S.enemies||[])){
        if(!fs||e.hp<=0)continue;
        const st=fs.get(e.id);
        if(!st||st.mode==='ghost')continue;
        if(Math.hypot(st.x-x,st.y-y)<=0.9)
          return {name:e.name,note:`敌军 · 约 ${Math.round(st.hp||0)} 兵${st.mode==='lagged'?' · 情报滞后':''}`};
      }
    }catch(_){}
    for(const b of (S.bases||[]))if(inBox(b,x,y))
      return {name:b.name,note:b.owner==='blue'?'本营 · 我方':'本营 · 已被敌军占着'};
    for(const s of (S.sites||[]))if(inBox(s,x,y)){
      // U1c：与主地图/全图/小地图/战况栏同一口径；未探明不报归属与进度。
      const v=siteView(s);
      const note='营地 · '+(siteText(v)||'中立');
      return {name:s.name,note};
    }
    const lm=mapIndex().get(x+','+y);
    if(lm)return {name:lm.name,note:KIND_NOTE[lm.kind]||''};
    const t=S.tileOf({x,y});
    return {name:(S.names&&S.names[t])||'地形',note:TERRAIN_NOTE[t]||''};
  }

  // 地名标签**先登记、最后统一画**：部队的圆点如果后画，会盖在"我军本营"四个字上
  //   （真机截图里主将就站在营里，蓝点正好压住营名）。登记时就把框算出来，
  //   部队名字靠它避让；画放在最后，保证地名永远在最上层。
  function labelBox(g,txt,x,y){
    g.font='600 11px "Microsoft YaHei UI",sans-serif';
    const w=textWidth(g,txt)+8;
    // 贴边的地方（敌军本营在最东头）会被裁掉半个名字：把标签框拉回画布内
    const W=mapCv&&mapCv.width?mapCv.width:960;
    const cx=Math.min(Math.max(x,w/2+2),Math.max(w/2+2,W-w/2-2));
    return {txt:String(txt),x:cx-w/2,y:y-10,w,h:13,tx:cx,ty:y};
  }

  // 底图：地形 + 薄雾 + 营/本营/桥名 + 单位点 + 视野框。画一次给若干帧复用，
  //   悬停时只重贴底图 + 画一格高亮——否则鼠标一动就要重画 12000 个迷雾块。
  function buildMapBase(){
    if(!mapG)return;
    const W=mapCv.width||960,H=mapCv.height||720;
    mapS=Math.min(W/S.COLS,H/S.ROWS);
    mapOX=(W-S.COLS*mapS)/2; mapOY=(H-S.ROWS*mapS)/2;
    let c=mapBase;
    if(!c){c=document.createElement('canvas');c.width=W;c.height=H;mapBase=c;}
    const g=c.getContext('2d');
    g.setTransform(1,0,0,1,0,0);
    g.fillStyle='#161c1a';g.fillRect(0,0,W,H);
    const tc=terrainCanvas();
    if(tc){
      g.imageSmoothingEnabled=true;
      g.drawImage(tc,0,0,S.COLS*S.TILE,S.ROWS*S.TILE,mapOX,mapOY,S.COLS*mapS,S.ROWS*mapS);
    }else{
      for(let y=0;y<S.ROWS;y++)for(let x=0;x<S.COLS;x++){
        g.fillStyle=S.colors[S.tileOf({x,y})];
        g.fillRect(mapOX+x*mapS,mapOY+y*mapS,Math.ceil(mapS),Math.ceil(mapS));
      }
    }
    // 地名标签占位表：营地/本营/桥先占，部队名字后画时要避开它们，
    //   否则开局那八支的名字会盖在"我军本营"上（真机截图里发生过）。
    const nameBoxes=[];
    const pendingLabels=[];
    const deferLabel=(g,txt,x,y,col)=>{ const b=labelBox(g,txt,x,y); b.col=col; nameBoxes.push(b); pendingLabels.push(b); };
    // 营地：矩形 + 可展示状态色 + 名字/状态（U1c 与主地图/小地图/悬停/战况栏同一口径）
    for(const sys of (S.sites||[])){
      const x=mapOX+sys.x1*mapS,y=mapOY+sys.y1*mapS;
      const w=(sys.x2-sys.x1+1)*mapS,h=(sys.y2-sys.y1+1)*mapS;
      const v=siteView(sys), col=v.col;
      g.fillStyle=col.full;
      g.fillRect(x,y,w,h);
      g.strokeStyle=col.line;
      g.lineWidth=1.4;g.setLineDash([4,3]);g.strokeRect(x+1,y+1,w-2,h-2);g.setLineDash([]);g.lineWidth=1;
      const st=siteText(v);
      deferLabel(g,st?`${sys.name} · ${st}`:sys.name,x+w/2,y-2,'#f0e5bd');
    }
    for(const b of (S.bases||[])){
      const x=mapOX+b.x1*mapS,y=mapOY+b.y1*mapS;
      const w=(b.x2-b.x1+1)*mapS,h=(b.y2-b.y1+1)*mapS;
      const mine=b.owner==='blue',lost=b.owner!==b.side;
      g.fillStyle=mine?'rgba(71,138,194,.32)':'rgba(186,89,75,.32)';
      g.fillRect(x,y,w,h);
      g.strokeStyle=mine?'#7fb2dc':'#d68d7c';g.lineWidth=1.6;
      g.strokeRect(x+1,y+1,w-2,h-2);g.lineWidth=1;
      deferLabel(g,lost?b.name+'（失守）':b.name,x+w/2,y-2,mine?'#bfe0f5':'#ffd0c2');
    }
    // 桥名：桥是"名字比形状更要紧"的地标——「去北桥」全靠它
    for(const l of (S.LANDMARKS||[])){
      if(l.kind!=='bridge'||l.hidden)continue;
      deferLabel(g,l.name,mapOX+(l.cx!=null?l.cx:l.x)*mapS,mapOY+(l.cy!=null?l.cy:l.y+1)*mapS,'#f3e2b4');
    }
    // 单位：友军按 reported（小地图同一条规矩，看到的不是上帝视角），敌军按迷雾档
    const fs=S.enemyFogState();
    for(const [,st] of fs){
      if(st.mode!=='ghost')continue;
      g.strokeStyle='#c7caba';g.lineWidth=1;
      g.strokeRect(mapOX+st.x*mapS-3,mapOY+st.y*mapS-3,6,6);
    }
    // 名字只给友军。但开局八支挤在一处，全画会叠成一团墨——先到先得，
    //   与已画标签相交就跳过（圆点照画，鼠标移上去仍能看全）。
    for(const u of S.allUnits){
      if(u.hp<=0)continue;
      if(u.team!=='blue'){
        const st=fs.get(u.id);
        if(!st||st.mode!=='live')continue;      // 残影是旧位置，不往全图上画
        g.globalAlpha=st.mode==='live'?1:.55;
        g.fillStyle='#d77861';g.beginPath();g.arc(mapOX+st.x*mapS,mapOY+st.y*mapS,3,0,Math.PI*2);g.fill();
        g.globalAlpha=1;
        continue;
      }
      // 162 U2：全图己军一律用**真坐标**画实心点，自己的兵我知道在哪（160 U1 那条
      //   只落到小地图，全图漏了）。原来读 lagView 的快照、画面外再降到 .6 透明，
      //   压在营地底色上按严格色差（±6px、色差≤12）取点就是 0 像素——玩家看到的是
      //   "全图上看不见营里的兵"。旧情报另画**空心虚线圈**，靠形状说"这是旧的"，
      //   不靠把它压暗到读不出来。
      const v=lagView(u);
      const px=mapOX+u.x*mapS, py=mapOY+u.y*mapS;
      g.globalAlpha=1;
      g.fillStyle=u.color||'#478ac2';
      g.beginPath();g.arc(px,py,3,0,Math.PI*2);g.fill();
      if(u===S.commander){g.strokeStyle='#f2d97a';g.lineWidth=1.4;g.beginPath();g.arc(px,py,5.2,0,Math.PI*2);g.stroke();g.lineWidth=1;}
      if(v&&v.stale>0&&(Math.round(v.x)!==Math.round(u.x)||Math.round(v.y)!==Math.round(u.y))){
        g.globalAlpha=.85;g.strokeStyle=u.color;g.lineWidth=1;g.setLineDash([2,2]);
        g.beginPath();g.arc(mapOX+v.x*mapS,mapOY+v.y*mapS,4.2,0,Math.PI*2);g.stroke();
        g.setLineDash([]);g.globalAlpha=1;
      }
      // 名字挂在点的**右侧**（读起来是"这个点叫某某"）。开局八支挤在一处，
      //   与已画标签留 3px 余量，挨太近就跳过——否则八个名字会叠成一列黑条，
      //   反而看不清哪个名字对应哪个点（真机截图抓到的）。
      const tx=px, ty=py;
      g.font='600 10px "Microsoft YaHei UI",sans-serif';g.textAlign='left';
      const tw=textWidth(g,u.name)+6;
      const box={x:tx+5,y:ty-6,w:tw,h:12};
      const clash=nameBoxes.some(b=>
        box.x-3<b.x+b.w&&b.x<box.x+box.w+3&&box.y-3<b.y+b.h&&b.y<box.y+box.h+3);
      if(!clash){
        nameBoxes.push(box);
        g.fillStyle='rgba(10,14,12,.72)';g.fillRect(box.x,box.y,box.w,box.h);
        g.fillStyle='#efe9d7';g.fillText(u.name,box.x+3,ty+4);
      }
      g.textAlign='left';
    }
    // 地名标签最后画，压在圆点之上（部队名字不会盖住地名，地名也不会被圆点咬掉一口）
    for(const l of pendingLabels){
      g.fillStyle='rgba(10,14,12,.74)';g.fillRect(l.x,l.y,l.w,l.h);
      g.font='600 11px "Microsoft YaHei UI",sans-serif';g.textAlign='center';
      g.fillStyle=l.col;g.fillText(l.txt,l.tx,l.ty);
      g.textAlign='left';
    }
    // 视野框：让玩家知道"主将现在看的是哪一块"
    const r=camRect();
    g.strokeStyle='#f0dc83';g.lineWidth=1.6;
    g.strokeRect(mapOX+r.x/S.TILE*mapS,mapOY+r.y/S.TILE*mapS,r.w/S.TILE*mapS,r.h/S.TILE*mapS);
    g.lineWidth=1;
    // 指北
    g.font='600 12px "Microsoft YaHei UI",sans-serif';g.fillStyle='#c7d3b8';g.textAlign='left';
    g.fillText('北 ↑',mapOX+8,mapOY+16);
  }

  function paintMap(){
    if(!mapG)return;
    if(!mapBase||S.simTime<mapBaseAt||S.simTime-mapBaseAt>=0.25){buildMapBase();mapBaseAt=S.simTime;}
    mapG.setTransform(1,0,0,1,0,0);
    mapG.clearRect(0,0,mapCv.width||960,mapCv.height||720);
    mapG.drawImage(mapBase,0,0);
    if(mapHover){
      const info=mapInfoAt(mapHover.x,mapHover.y);
      if(mapTipEl&&info){
        mapTipEl.innerHTML=`<b>${escHtml(info.name)}</b>`+(info.note? ` <small>${escHtml(info.note)}</small>`:'');
      }
      const x=mapOX+mapHover.x*mapS,y=mapOY+mapHover.y*mapS;
      mapG.strokeStyle='rgba(240,220,131,.95)';mapG.lineWidth=2;
      mapG.strokeRect(x+0.5,y+0.5,Math.max(3,mapS-1),Math.max(3,mapS-1));
      mapG.lineWidth=1;
    }
  }

  function openMap(){
    if(!mapOv||mapOpen)return;
    mapOpen=true;mapHover=null;mapBase=null;mapCellIdx=null;
    // 画布按地图比例定尺寸：格子是正的，字才不会被拉歪
    try{
      const w=960,h=Math.round(w*S.ROWS/S.COLS);
      if(mapCv.width!==w||mapCv.height!==h){mapCv.width=w;mapCv.height=h;}
    }catch(_){}
    mapOv.style.display='grid';
    if(mapOv.hidden!==undefined)mapOv.hidden=false;
    buildMapBase();mapBaseAt=S.simTime;paintMap();
  }
  function closeMap(){
    if(!mapOpen)return;
    mapOpen=false;mapHover=null;
    mapOv.style.display='none';
    if(mapOv.hidden!==undefined)mapOv.hidden=true;
    if(mapTipEl&&mapTipEl.hidden!==undefined)mapTipEl.hidden=true;
    draw();
  }
  function toggleMap(){ mapOpen?closeMap():openMap(); }

  if(mapCloseBtn&&mapCloseBtn.addEventListener)mapCloseBtn.addEventListener('click',closeMap);
  if(mapOv&&mapOv.addEventListener)mapOv.addEventListener('click',e=>{ if(e.target===mapOv)closeMap(); });
  if(mapCv&&mapCv.addEventListener){
    mapCv.addEventListener('mousemove',e=>{
      if(!mapOpen)return;
      const r=mapCv.getBoundingClientRect();
      const kx=(mapCv.width||960)/(r.width||mapCv.width||960);
      const ky=(mapCv.height||720)/(r.height||mapCv.height||720);
      const px=(e.clientX-r.left)*kx, py=(e.clientY-r.top)*ky;
      const tx=Math.floor((px-mapOX)/mapS), ty=Math.floor((py-mapOY)/mapS);
      const info=mapInfoAt(tx,ty);
      mapHover=info?{x:tx,y:ty}:null;
      if(mapTipEl){
        if(!info){mapTipEl.hidden=true;}
        else{
          mapTipEl.hidden=false;
          mapTipEl.innerHTML=`<b>${escHtml(info.name)}</b>`+(info.note?` <small>${escHtml(info.note)}</small>`:'');
          // 位置相对**地图画布**：提示框挂在 .map-body 里，拿整个遮罩的 left 去减会多减掉
          //   卡片内边距，实测提示框会偏到右边一大截（真机截图抓到的）。
          const lx=e.clientX-r.left, ly=e.clientY-r.top;
          const tipW=textWidth(null,mapTipEl.textContent||'')+30;
          const tipH=mapTipEl.offsetHeight||22;
          const flip=lx+tipW+16>(r.width||960);
          // 放**光标下方**：地名标签就画在光标上方 10px 处，提示框贴着光标会把桥名压掉半个
          //   （真机截图里"北桥"被自己的提示框吃掉右边一截）。下方放不下才翻到上方。
          let top=ly+16;
          if(top+tipH>(r.height||720)-6)top=Math.max(2,ly-tipH-14);
          mapTipEl.style.left=(flip?Math.max(2,lx-tipW-14):lx+16)+'px';
          mapTipEl.style.top=top+'px';
        }
      }
      paintMap();
    });
    mapCv.addEventListener('mouseleave',()=>{ mapHover=null;if(mapTipEl)mapTipEl.hidden=true;paintMap(); });
  }

  if(mini&&mini.addEventListener){
    // 点击跳转 + **按住拖动**（㊼）：主视图缩不到全图之后，小地图成了唯一的全局入口，
    //   只许"点一下跳一次"太笨——按住它，视野框就该像滑块一样跟着走。
    //   位置换算与小地图绘制同一条：格 → 世界像素 → centerOn，不另算一套比例。
    // 62：镜头锁在主将身上，小地图不再是"跳转"入口——它变成**唯一的全貌**。
    //   点它上面的蓝点＝把详情面板切到那支部队（画面不动：主将看不到的地方，画面也不该去）。
    //   这就是"看得见"与"看全貌"分家的地方：全貌归小地图，细节归主视图。
    const pickAt=e=>{
      const rect=mini.getBoundingClientRect();
      const fx=(e.clientX-rect.left)/(rect.width||mini.width||1);
      const fy=(e.clientY-rect.top)/(rect.height||mini.height||1);
      const tx=fx*S.COLS, ty=fy*S.ROWS;
      let best=null,bd=Infinity;
      for(const u of S.units){
        if(u.hp<=0)continue;
        const v=lagView(u)||u;
        const d=Math.hypot(v.x-tx,v.y-ty);
        if(d<bd){bd=d;best=u;}
      }
      // 121：点到蓝点＝看那支部队；点到别处＝摊开全图。
      //   阈值从 5 收到 3（≈6 屏幕像素）：蓝点本身只有 4px，收窄之后"想开图"几乎总能开成，
      //   "想点某一队"仍然点得中（判的是离最近一支部队几个格，不是像素级命中）。
      if(!best||bd>3){ openMap(); return; }
      const ok=selectUnit(best,false);
      const vt=viewTiles();
      const far=best.x<vt.x0||best.x>vt.x1||best.y<vt.y0||best.y>vt.y1;
      show(ok
        ? `已选中主将${best.name}：点地图上的空地就过去，点敌军就打它。`
        : (far?`${best.name}不在主将视野里，面板上只有它最近一次回报的情况。要调它请点名下令。`
              : `${best.name}只能看，不能拖——它不归鼠标直接指挥。要调它请点名下令。`));
      draw();
    };
    mini.addEventListener('click',pickAt);
  }

  // ── 鼠标：只有"点"，没有"拖/滚"（62 起相机不可平移、不可缩放）──────────
  // 为什么不给平移：画面＝主将视野。能拖能缩，"短令只对画面内部队有效"就会随玩家
  //   把画面拖到哪而变化——那等于没有规则。要看别处，靠小地图看全貌＋点名下令。
  if(canvas.addEventListener){
    canvas.addEventListener('mousemove',e=>{
      // 123：手机上不画悬停框。有的安卓 WebView 会把手指划动合成为 mousemove，
      //   留下一个黄虚线框钉在屏幕上；触摸设备没有"指着哪一格"这回事。
      if(document.body&&document.body.classList.contains('is-mobile'))return;
      const p=canvasPoint(e);
      // 悬停格：格线隐藏后这是"指在哪一格"的唯一依据。只在换格时重绘，别每个像素都全画一遍
      const t=screenToTile(p.sx,p.sy);
      const changed=!hoverTile||hoverTile.x!==t.x||hoverTile.y!==t.y;
      hoverTile=t;
      if(changed)draw();
    });
    canvas.addEventListener('mouseleave',()=>{ if(hoverTile){ hoverTile=null; draw(); } });
    // 滚轮什么都不做，但必须**拦住**默认行为：不拦就会把整页滚走，玩家以为地图动了
    canvas.addEventListener('wheel',e=>{ if(e.preventDefault)e.preventDefault(); },{passive:false});
  }

  // ── 162 U3：游戏表面不弹原生菜单、不产生文本选区 ────────────────────
  // 现象（_probe162_ctrlmenu.js 实测）：画布右键／Ctrl+右键都弹原生菜单（defaultPrevented=false）；
  //   Ctrl+拖选能选中页面文字（"冷兵器战术指"）——菜单里于是多了"复制"，手感就是
  //   "按住 Ctrl 一动鼠标就弹菜单"。根因：全仓没有 contextmenu 拦截，页面文字可选。
  // 判据：四种手势「未拦住的 contextmenu 0 处、产生文本选区 0 处」。
  // 162 修：node 测试沙箱的 document 是**最小桩**（只有 addEventListener 等），没有
  //   `querySelector`——U3 第一版直接调，六套（base/command/smoke/morale/tactic/aware）
  //   在模块初始化时就抛 `document.querySelector is not a function`，一套都跑不起来。
  //   界面接线一律先判能力再挂，这与下面 `if(document.addEventListener)` 是同一条规矩。
  if(document&&document.querySelector){
  const editableTarget=t=>{
    for(let e=t;e&&e!==document;e=e.parentNode)
      if(/^(INPUT|TEXTAREA|SELECT)$/.test((e&&e.tagName)||'')||e.isContentEditable)return true;
    return false;
  };
  // 只拦游戏表面（.app 含 #map/#minimap，另有浮层 #mapOverlay），
  // 说明弹窗、开屏这些不在作业单范围内，右键照旧能用。
  const surfaces=[document.querySelector('.app'),document.getElementById('mapOverlay')].filter(Boolean);
  for(const el of surfaces){
    // 输入框放行（右键粘贴还要能用），其余一律拦。将来"右键下令"接在这一处。
    el.addEventListener('contextmenu',e=>{
      if(!editableTarget(e.target)&&e.preventDefault)e.preventDefault();
    });
    // 全时段禁选：判据要求 Ctrl+拖选也不产生选区，不只是 PTT 期间。
    el.addEventListener('selectstart',e=>{
      if(!editableTarget(e.target)&&e.preventDefault)e.preventDefault();
    });
  }
  for(const el of [document.querySelector('.app'),document.getElementById('mapOverlay')]){
    if(el&&el.style){el.style.webkitUserSelect='none';el.style.userSelect='none';}
  }
  if(cmdInput&&cmdInput.style){cmdInput.style.webkitUserSelect='text';cmdInput.style.userSelect='text';}
  // PTT 期间给 body 挂 is-talking，按下那刻清一次选区。这里只管界面状态，
  // 麦克风与播报互斥归 voice 线的 press/release，不碰。
  const pttBtns=[document.getElementById('voiceBtn'),document.getElementById('mMic')].filter(Boolean);
  const pttOn=()=>{
    document.body.classList.add('is-talking');
    try{const s=window.getSelection();if(s&&s.removeAllRanges)s.removeAllRanges();}catch(_){}
  };
  const pttOff=()=>document.body.classList.remove('is-talking');
  for(const b of pttBtns){
    b.addEventListener('pointerdown',pttOn);
    ['pointerup','pointerleave','pointercancel','blur'].forEach(ev=>b.addEventListener(ev,pttOff));
    b.addEventListener('keydown',e=>{if(e.key===' '||e.key==='Enter')pttOn();});
    b.addEventListener('keyup',e=>{if(e.key===' '||e.key==='Enter')pttOff();});
  }
  }   // ← if(document&&document.querySelector) 的收尾（162 U3）

  if(document.addEventListener){
    document.addEventListener('keydown',e=>{
      const tag=(e.target&&e.target.tagName)||'';
      if(/^(INPUT|TEXTAREA|SELECT)$/.test(tag))return;   // 正在打字就别抢按键
      const key=String(e.key||'');
      // 121：开屏 / 改名弹窗开着时不抢键——那时玩家在填表，M 不该从底下弹出一张图。
      try{
        const cl=document.body&&document.body.classList;
        if(cl&&(cl.contains('intro-open')||cl.contains('sheet-open')))return;
      }catch(_){}
      // 121：M ＝ 全图开关；Esc ＝ 关掉它。小地图点击是另一个入口，两条都走 openMap/closeMap。
      if(key==='m'||key==='M'){ toggleMap(); return; }
      if(key==='Escape'&&mapOpen){ closeMap(); return; }
      // 124：桌面端的冲锋微调。手机有摇杆，桌面没有——但"能转弯不能掉头"这条规则两边都得能用到，
      //   所以方向键/WASD 在这里映射成同一个 chargeSteer（判据仍在 sim 里，界面不重复那 90°）。
      //   只在冲锋中接管：平时方向键什么都不做（62 起方向键平移已经删掉，这里不会跟它打架）。
      if(S.chargeState&&S.chargeState()&&S.chargeSteer){
        const kd={ArrowUp:[0,-1],ArrowDown:[0,1],ArrowLeft:[-1,0],ArrowRight:[1,0],
                  w:[0,-1],s:[0,1],a:[-1,0],d:[1,0]}[key.length===1?key.toLowerCase():key];
        if(kd){
          e.preventDefault&&e.preventDefault();
          if(S.chargeSteer(kd[0],kd[1]))refreshCharge();
          return;
        }
      }
      // 62 起只剩一个相机键：R ＝ 把画面拽回主将（验收模式下 R 也一样回到主将）。
      //   方向键平移整条去掉了——画面就是主将的视野，没有"把眼睛移开"这回事。
      if(key==='r'||key==='R'){ camFollow=true; zoomOverride=0; resetCamera(); draw(); return; }
      // 81：G ＝ 整队（主将收编周围友军兵力）。跟 R 一样是**即时操作**，不进命令日志、不播报。
      if(key==='g'||key==='G'){ doAbsorb(); return; }
      // 技能键快捷键：Q 戒备 / W 出击 / E 领军 / F 冲锋（与键上标的字母一致）。
      // 复用按钮自己的 click 处理，不另写一套逻辑；方向键与 WASD 已在上面冲锋微调处优先消费。
      if(key.toLowerCase()==='f'){
        const button=document.getElementById('chargeButton');
        if(!button||button.disabled||e.repeat||keyChargeAiming)return;
        if(S.chargeState?.()){
          S.chargeStop?.(S.commander,'收住冲锋');flush();refresh();return;
        }
        if(!S.commander||S.commander.hp<=0||S.commander.isRouted){
          S.chargeStart?.(0,0);flush();refresh();return;
        }
        keyChargeAiming=true;aimBegin();
        window.addEventListener('pointermove',keyChargeMove);
        return;
      }
      const skillMap={q:'stanceButton',w:'postureButton',e:'followButton'};
      const skillBtn=skillMap[key.length===1?key.toLowerCase():key];
      if(skillBtn){ const b=document.getElementById(skillBtn); if(b&&!b.disabled){b.click();} return; }
    });
    document.addEventListener('keyup',ev=>{
      if(String(ev.key||'').toLowerCase()!=='f'||!keyChargeAiming)return;
      keyChargeAiming=false;window.removeEventListener('pointermove',keyChargeMove);
      // 捕获松键，军令簿的冒泡隔离不能留下旧手势；面板内松键只取消。
      if(/^(INPUT|TEXTAREA|SELECT)$/.test(ev.target?.tagName||'')||
         ev.target?.isContentEditable||ev.target?.closest?.('#missionBook')){
        aimCancel();return;
      }
      aimRelease();
    },true);
    // 原生 select 弹出层也可能吞掉松键；焦点进入编辑区或军令簿时先结束手势。
    document.addEventListener('focusin',ev=>{
      if(!keyChargeAiming)return;
      if(/^(INPUT|TEXTAREA|SELECT)$/.test(ev.target?.tagName||'')||
         ev.target?.isContentEditable||ev.target?.closest?.('#missionBook')){
        keyChargeAiming=false;window.removeEventListener('pointermove',keyChargeMove);aimCancel();
      }
    },true);
    if(typeof window!=='undefined'&&window.addEventListener)window.addEventListener('blur',()=>{
      if(!keyChargeAiming)return;
      keyChargeAiming=false;window.removeEventListener('pointermove',keyChargeMove);aimCancel();
    });
  }

  // 屏内像素 → 世界像素（点选用；格坐标已经不够用了，见 pickBlueAt）
  function screenToWorld(sx, sy){ return { x: sx / cam.zoom + cam.x, y: sy / cam.zoom + cam.y }; }
  // 点选（⑸9 → 106）：**按兵位判，不按锚点判**。
  //   106 之前是"包围盒内命中、按锚点距离取最近"。方阵下没问题（兵贴着锚点），
  //   但线阵横跨 4 格、边兵离锚点 1.9 格；两队锚点相距 3 格时，一队的边兵离**邻队锚点**
  //   反而更近 —— 点在 A 的兵身上却选中 B（106 探针实测 1.7%）。这与"看到什么点什么"是反的。
  //   现在量的是"到这个兵的距离"，阈值 PICK_R 格：兵身半径 .14 格 ＋ 半格容差。
  //   为什么不能再放宽：相邻两队兵位最近处约 0.9 格（锚点 3 格 − 各自 1.05 格），
  //   阈值越过 0.9 就会把交界处判给错的那支。
  //   薄雾区的兵画的是滞后位置，所以照旧读 v（reported）——看到什么点什么。
  const PICK_R = .6;
  // 点到某支部队**最近一个兵**的距离（世界像素）。兵位是动画坐标，也就是玩家眼里的位置。
  //   兵全被 walkable 裁掉（整队卡在水里）时返回 Infinity —— 没人可点，不命中。
  function nearestMan(u, mode, wx, wy){
    const frame=pickPainted.get(u.id);
    if(!frame||frame.mode!==mode)return Infinity;
    let d=Infinity;
    for(const m of frame.positions)d=Math.min(d,Math.hypot(wx-m.x,wy-m.y));
    return d;
  }
  function pickBlueAt(wx,wy){
    let best=null,bestD=Infinity;
    for(const u of S.units){
      if(u.hp<=0||u.team!=='blue')continue;
      const v=lagView(u)||u, d=nearestMan(u,v===u?'live':'lagged',wx,wy);
      if(d<=S.TILE*PICK_R&&d<bestD){best=u;bestD=d;}
    }
    return best;
  }
  function pickEnemyAt(wx,wy,fogNow){
    let best=null,bestD=Infinity;
    for(const [id,st] of fogNow){
      if(st.mode!=='live')continue;
      const e=S.enemies.find(x=>x.id===id&&x.hp>0);
      if(!e)continue;
      const d=nearestMan(e,st.mode,wx,wy);
      if(d<=S.TILE*PICK_R&&d<bestD){best=e;bestD=d;}
    }
    return best;
  }
  // ── 鼠标与按钮：与文字命令共用 SIM 的同一批执行器 ──
  function clickMap(event){
    // 123：手机端主将队走摇杆，**点地图下令这条路整个关掉**（上司当轮定）。
    //   不关的话手指一碰屏幕就是"主将过去/打它"——摇杆推着走的时候手指总会碰到地图。
    //   桌面端 body 上没有 is-mobile，这一条恒为假。
    if(document.body&&document.body.classList.contains('is-mobile'))return;
    const p=canvasPoint(event),t=screenToTile(p.sx,p.sy),x=t.x,y=t.y;
    const wp=screenToWorld(p.sx,p.sy);
    if(S.result){show('战斗已结束，'+replayHint()+'。');return;}
    // 点选按"你看到的位置"判定，不按真位置：薄雾区的单位画的是 FOG.lag 秒前的位置，
    // 若按真位置判定，就会出现"明明看得见却点不着"。看到什么点什么。
    const clicked=pickBlueAt(wp.x,wp.y);
    if(clicked){
      const ok=selectUnit(clicked,event.shiftKey);
      show(ok
        ? `已选中主将${clicked.name}：点地图上的空地就过去，点敌军就打它。`
        : `${clicked.name}只能看，不能拖——它不归鼠标直接指挥。要调它请点名下令。`);
      draw();return;
    }
    // 敌军同理：能点的是"这一份情报里的位置"（live / lagged）；残影是旧位置，点它不算锁定
    const fogNow=S.enemyFogState();
    const enemy=pickEnemyAt(wp.x,wp.y,fogNow);
    if(enemy){
      // 点敌军就是打它——不再要求先切到"攻击"模式。看见谁想打，点下去就该开打。
      if(liveSelection().length){
        S.orderAttackGroup(selection,enemy);
        flush();refresh();
      }
      else show(`发现${enemy.name}，但手上没有能受令的部队（主将已阵亡或正在溃退）。其它部队仍可用文字命令调动。`);
      return;
    }
    for(const [id,st] of fogNow){
      if(st.mode==='ghost'&&Math.hypot(wp.x-(st.x+.5)*S.TILE,wp.y-(st.y+.5)*S.TILE)<=S.TILE*.6){
        show(`${id} · 敌军旧情报，${Math.floor(st.age)} 秒前目击`);
        return;
      }
    }
    const live=liveSelection();
    if(!live.length){show(selection.length?'主将已阵亡或正在溃退，鼠标暂时没有可指挥的部队。':'主将已阵亡：鼠标没有直属部队了，其它部队仍可用文字命令调动。');return;}
    // 一次性指令（驻守/集结）：执行完立刻回到默认，不用记得按回去
    const kind=pending||'MOVE';
    S.groupAssign(selection,x,y,kind,{strictSingle:true});
    if(pending)setPending(null);
    flush();refresh();
  }
  canvas.addEventListener('click',clickMap);
  function setPending(m){
    pending=m;
    document.querySelectorAll('button[data-mode]').forEach(b=>b.classList.toggle('selected',b.dataset.mode===m));
  }
  document.querySelectorAll('button[data-mode]').forEach(button=>button.addEventListener('click',()=>{
    const m=button.dataset.mode;
    if(m==='RETREAT'){
      const live=liveSelection();
      if(!live.length){show('请先选择可用的部队。');return;}
      if(live.length===1)S.orderRetreat(live[0]);
      else S.retreatUnits(live);
      setPending(null);flush();refresh();return;
    }
    // 驻守/集结是一次性的：按下去备好，点完一个位置就自动失效。
    // 再按一次同一个按钮＝取消（不用去别的按钮上找"取消"）。
    if(pending===m){ setPending(null); show('已取消，回到默认：点空地过去，点敌军打它。'); return; }
    setPending(m);
    if(m==='DEFEND')show('驻守：点一个位置就执行一次，之后自动回到默认（点哪去哪、点敌军就打）。');
    else if(m==='RALLY')show('集结：点一个集结点就执行一次，之后自动回到默认。要让全军集结，直接说「全军集合」。');
  }));
  document.getElementById('stopButton').addEventListener('click',()=>{
    const live=liveSelection();
    if(!live.length){show('请先选择一支部队。');return;}
    S.stopUnits(live);
    flush();refresh();
  });
  // 109：这个按钮是**唯一的阵型命令**——"列阵"和"戒备"是同一件事。
  //   开＝保持战斗队形（走起来自动转行军、停下自动转战斗队形），关＝未列阵。
  //   系统还有一条自动入口：已目视敌军时会自己开；脱敌时自己关（`sim.js` updateStanceAuto）。
  //   **已目视期间按钮置灰**：不是禁用能力，是那条命令此刻不会生效（下一步会被开回去），
  //   让它可点就是个"点了没反应"的假按钮。
  const stanceButton=document.getElementById('stanceButton');
  function refreshStance(){
    const live=liveSelection();
    const on=live.length>0&&live.every(u=>u.stance==='FORMED');
    // 两个方向都会锁（2026-11-23）：已发现 → 自动开着、不许关；未预期 → 锁死关、不许开。
    //   有预期是唯一自由的档。判据与 `stanceUnitsOn/Off` 是同一句话，两处必须一起改。
    const sealedOff=live.length>0&&on&&live.every(u=>u.meet==='已发现');
    const sealedOn=live.length>0&&!on&&live.every(u=>u.meet==='未预期');
    const label=on?'转为常行':'转入戒备';
    if(stanceButton.textContent!==label)stanceButton.textContent=label;
    stanceButton.classList.toggle('selected',on);
    stanceButton.disabled=sealedOff||sealedOn;
    // U1b：不被锁的时候也要把键位写回来（以前写空串，把 index.html 的静态 Q 提示擦掉了）
    const key=(stanceButton.dataset&&stanceButton.dataset.key)||'Q';
    stanceButton.title=sealedOff?'已发现敌军，这一波不能收队——要收队先脱离接触'
      :sealedOn?'未预期遇敌，来不及列阵——这一波只能以未列阵打'
      :(on?`戒备中（快捷键 ${key}）：再按一次转为常行（未列阵，遇敌算未预期）`
           :`戒备（快捷键 ${key}）：列阵，遇敌算有预期；代价是精力`);
  }
  stanceButton.addEventListener('click',()=>{
    const live=liveSelection();
    if(!live.length){show('请先选择可用的部队。');return;}
    if(live.every(u=>u.stance==='FORMED'))S.stanceUnitsOff(live);
    else S.stanceUnitsOn(live);
    flush();refresh();
  });
  // ── 124：跟随（开关）与冲锋（按住拖方向、松手释放）─────────────────
  // 跟随不进 refreshStance：它与戒备不互斥，是两个独立开关。
  const followButton=document.getElementById('followButton');
  function refreshFollow(){
    const followButton=document.getElementById('followButton');
    if(!followButton||!S.followState)return;
    const st=S.followState();
    followButton.classList.toggle('selected',!!st.on);
    followButton.textContent=st.on?(st.count?`领军中 ${st.count}`:'领军中'):'领军';
    // U1b：键位与范围都从同一处读——字母取按钮自己的 data-key（E＝领军、F＝冲锋），
    //   范围取 sim 的 scope 口径（163 起是"主地图一屏"，radius 只是 16 哨兵）。
    const key=(followButton.dataset&&followButton.dataset.key)||'E';
    const scope = st.scope==='主地图一屏' ? '主将一屏内（视野里）的部队'
      : (st.radius>=1e5 ? '所有部队' : `主将 ${st.radius} 格内的部队`);
    followButton.title=st.on
      ? `领军开着：${scope}自动跟上，主将冲锋时一起冲；语音/打字点名叫到谁，谁就脱离。身边都跟着时再按一次＝关掉。`
      : `领军（快捷键 ${key}）：开启后${scope}自动跟随主将行动，主将冲锋时一起冲；语音/打字点名叫到谁，谁就脱离`;
  }
  if(followButton)followButton.addEventListener('click',()=>{
    // 161：按下＝"从现在起跟我走"，不是"把开关取反"。取反的写法在"已经开着、
    //   而玩家想把营地里的几支叫上"时会当场全员撒手——那是反直觉的（见 followPress）。
    if(S.followPress)S.followPress();
    else if(S.followToggle)S.followToggle(!(S.followState&&S.followState().on));
    flush();refresh();
  });
  // ── 133：坚守 / 出击（只管领军部队）──────────────────────────────
  // 与戒备、领军都是独立开关：戒备管队形与精力，领军管"跟不跟"，姿态管"看见敌人主不主动上去"。
  // 按钮上显示**当前姿态**（出击/坚守），点一下切到另一档——与"冲锋"那种按住拖不同，它是一次点击。
  // 取元素放在函数里（与 refreshFollow 同一写法）：refresh() 在模块顶层更早就被调用过，
  //   依赖外层 const 会踩 TDZ。
  function refreshPosture(){
    const btn=document.getElementById('postureButton');
    if(!btn||!S.postureState)return;
    const p=S.postureState();
    const label=p==='sortie'?'出击':'坚守';
    if(btn.textContent!==label)btn.textContent=label;
    btn.classList.toggle('selected',p==='sortie');
    // U1b：键位取按钮自己的 data-key（W），不再靠静态 title 或另抄一份
    const key=(btn.dataset&&btn.dataset.key)||'W';
    btn.title=p==='sortie'
      ? `领军部队现在是出击（快捷键 ${key}）：看见视野内敌人就压上去，追到看不见为止。点一下转坚守。`
      : `领军部队现在是坚守（快捷键 ${key}）：不主动向视野内敌人移动，只在射程内还击。点一下转出击。`;
  }
  const postureButton=document.getElementById('postureButton');
  if(postureButton)postureButton.addEventListener('click',()=>{
    if(!S.setPosture||!S.postureState)return;
    S.setPosture(S.postureState()==='sortie'?'hold':'sortie');
    flush();refresh();
  });
  // 冲锋：按下开始瞄，拖动改方向（方向＝主将→指针），松手释放；拖不到 1.5 格算取消。
  //   为什么不做成"点一下进入选方向模式"：那样要多一次点击，而且手机上没有 Esc 可取消。
  // 瞄准：方向＝**从主将指向指针在世界里的位置**。桌面与手机同一条规则——
  //   按住冲锋键不放、拖到想冲的方向、松手。拖得离主将不足 1.5 格算取消，
  //   免得"手抖点了一下按钮"就把主将冲出去。
  function aimBegin(){ aim=null; }
  function keyChargeMove(e){if(keyChargeAiming)aimMove(e.clientX,e.clientY);}
  function aimMove(clientX,clientY){
    if(!S.commander||S.commander.hp<=0){aim=null;return;}
    const rect=canvas.getBoundingClientRect();
    const sx=(clientX-rect.left)*(canvas.width/(rect.width||canvas.width));
    const sy=(clientY-rect.top)*(canvas.height/(rect.height||canvas.height));
    const w=screenToWorld(sx,sy);
    const dx=w.x-(S.commander.x+0.5)*S.TILE, dy=w.y-(S.commander.y+0.5)*S.TILE;
    if(Math.hypot(dx,dy)<S.TILE*1.5){if(aim){aim=null;draw();}return;}
    const l=Math.hypot(dx,dy);
    aim={dx:dx/l,dy:dy/l};
    draw();   // 箭头要跟着指针动，不等下一帧（主循环是 dirty 驱动，这里必须自己催）
  }
  function aimRelease(){
    const a=aim; aim=null;
    if(a&&S.chargeStart){S.chargeStart(a.dx,a.dy);}
    else if(!a)show('按住冲锋键往外拖出方向，再松手。');
    flush();refresh();
  }
  function aimCancel(){ if(aim){aim=null;draw();} }
  const chargeButton=document.getElementById('chargeButton');
  function refreshCharge(){
    const chargeButton=document.getElementById('chargeButton');
    if(!chargeButton||!S.chargeState)return;
    const st=S.chargeState();
    chargeButton.classList.toggle('selected',!!st);
    chargeButton.textContent=st?`冲锋中 ${st.run}/${st.max}`:'冲锋';
  }
  if(chargeButton){
    let dragging=false;
    const move=e=>{ if(!dragging)return; aimMove(e.clientX,e.clientY); };
    const up=()=>{
      if(!dragging)return;
      dragging=false;
      window.removeEventListener('pointermove',move);
      window.removeEventListener('pointerup',up);
      window.removeEventListener('pointercancel',up);
      if(aim)aimRelease(); else { aimCancel(); refresh(); }
    };
    chargeButton.addEventListener('pointerdown',ev=>{
      ev.preventDefault();
      if(!S.chargeStart)return;
      // 冲锋中再按一次＝收住（不做单向门）
      if(S.chargeState&&S.chargeState()){S.chargeStop&&S.chargeStop(S.commander,'收住冲锋');flush();refresh();return;}
      dragging=true;aimBegin();
      window.addEventListener('pointermove',move);
      window.addEventListener('pointerup',up);
      window.addEventListener('pointercancel',up);
    });
  }
  document.getElementById('commanderButton').addEventListener('click',()=>{
    if(!selected||selected.hp<=0){show('请先选择一支存活部队。');return;}
    if(S.commander===selected){show(`${selected.name}已经是将旗。`);return;}
    S.commander=selected;
    show(`${selected.name}受命为将旗：${S.MORALE.AURA_RADIUS} 格内友军士气 +${S.MORALE.AURA}，将领阵亡则全军 ${S.MORALE.LEADER_LOST}。`);
    refresh();
  });
  // ── 整队（主将收编周围兵力，81）────────────────────────────────
  // 为什么是"键 + 按钮"而不是一条文字命令：这是**对单一单位的即时操作**（像"停止"），
  //   不是"下一个意图"。走 b 层要为它加动词、词表、训练语料与判分口径，
  //   而它能做的事只有一件——把身边友军的兵补进主将部队。为一件操作开一条语言通道不划算。
  // 反馈口径按 79 定的规矩：**上屏、不播报**（鼠标/按键直接操作进不了副将的对话）。
  function doAbsorb(){
    if(!S.absorbNear){show('这一版没有整队功能。');return;}
    const r=S.absorbNear('blue');
    if(!r.ok)show(`整队：${r.why}。`);
    // 成功时 d 层已经 toast（谁补进来多少），这里不重复一遍
    flush();refresh();
  }
  const absorbButton=document.getElementById('absorbButton');
  if(absorbButton)absorbButton.addEventListener('click',doAbsorb);

  // ── 文字命令输入框与命令日志面板 ──
  function cmdSubmitFromInput(){
    CMD.submit(cmdInput.value);
    cmdInput.value='';
    refresh();
    // 提交后焦点留在输入框，玩家可以连续输入下一条命令
    if(cmdInput.focus)cmdInput.focus();
  }
  cmdButton.addEventListener('click',cmdSubmitFromInput);
  // 102：输入法组词时的回车是"选字"，不是"下令"。全文件以前没有 isComposing 判断，
  //   中文输入法按回车选词就把半句话发出去了（审查实测：命令直接执行、输入框清空）。
  //   keyCode 229 是部分浏览器/输入法在组词期间给的旧码，两样一起判。
  cmdInput.addEventListener('keydown',e=>{
    if(e.key==='Enter'&&!e.isComposing&&e.keyCode!==229)cmdSubmitFromInput();
  });
  // 开机引导句已移除：回执卡只显示玩家真正下过的命令和系统的真实反馈，
  // 静态操作说明统一收进「说明」弹窗（与手机端口径一致，屏幕上不留说明文字）。

  const CMD_LOG_ROW_CLASS={EXECUTED:'ok',PARTIAL:'partial',FAILED:'fail',CLARIFY:'clarify',CANCELLED:'cancel',UNSUPPORTED:'unsupported',OFFTOPIC:'offtopic',QUEUED:'clarify'};
  function renderLog(){
    const entries=CMD.getLog(),label=CMD.CMD_LOG_STATUS_LABEL;
    cmdLogListEl.innerHTML='';
    for(const e of entries.slice(-50).reverse()){
      const row=document.createElement('div');
      row.className='cmdlog-row '+(CMD_LOG_ROW_CLASS[e.status]||'');
      row.textContent=`#${e.n} · ${Math.round(e.at)}s · ${e.text} → ${label[e.status]||e.status}`
        +(e.interp?`（${e.interp}）`:'')
        +(e.feedback&&e.feedback!==e.interp?` · ${e.feedback}`:'')
        +(e.followUp?' · 追问补全':'');
      cmdLogListEl.appendChild(row);
    }
    const c=CMD.counts();
    if(!c.total){if(cmdLogStatsEl.textContent!=='暂无输入')cmdLogStatsEl.textContent='暂无输入';return;}
    const done=c.EXECUTED+c.PARTIAL,valid=done+c.FAILED+c.UNSUPPORTED;
    // 「无关内容」单独一列，且只在真的出现时才显示——它不该挤进"成功率"，
    //   也不该让没遇到过的玩家以为界面上有个槽位是空的。
    const off=c.OFFTOPIC?` ⬜${c.OFFTOPIC}`:'';
    // 已挂起（78）单列：兵还没动，现在算成算败都是猜，所以既不进分子也不进分母。
    const queued=c.QUEUED?` ⏳${c.QUEUED}`:'';
    const t=`共 ${c.total} 条：✅${c.EXECUTED} ◐${c.PARTIAL} ❌${c.FAILED} ❓${c.CLARIFY} 🚫${c.UNSUPPORTED} ✖${c.CANCELLED}${off}${queued}`+(valid?` · 成功率 ${Math.round(done/valid*100)}%`:'');
    if(cmdLogStatsEl.textContent!==t)cmdLogStatsEl.textContent=t;
  }
  // 129：日志一变，手机端语音窗跟着写一条。挂在渲染里而不是另开订阅：
  //   CMD.onLogChange 只有一个槽位，再挂一个就把 renderLog 顶掉（桌面右栏会变空）。
  function renderLogAndVoice(){
    renderLog();
    try{voiceFromLog(CMD.getLog());}catch(_){}
  }
  document.getElementById('cmdLogExport').addEventListener('click',()=>CMD.exportLog());
  document.getElementById('cmdLogClear').addEventListener('click',()=>CMD.clearLog());
  document.getElementById('cmdLogToggle').addEventListener('click',()=>{
    const collapsed=cmdLogBoxEl.classList.toggle('collapsed');
    const label=collapsed?'展开':'收起';
    const btn=document.getElementById('cmdLogToggle');
    if(btn.textContent!==label)btn.textContent=label;
  });

  // ── U1b：开屏示范 / 帮助文案按当前地图、关卡与按键数据现填 ─────────────
  //   index.html 里的静态字只作兜底；目标、援军数、固定图名、营地说明、示例与快捷键
  //   都在这里从 SIM.scenario / MAP_REGISTRY / S.sites / S.BRIDGES / 按钮 data-key 取，
  //   不另抄一份硬编码表（改图或改键时这里跟着变）。
  function escCopy(s){return String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
  function mapInfoNow(){
    const scn=S.scenario;
    if(!scn||!scn.id)return null;
    try{const reg=globalThis.MAP_REGISTRY,m=reg&&reg[scn.id];
      if(m&&typeof m.info==='function')return m.info();}catch(_){}
    return {id:scn.id,name:scn.name||'',phases:scn.phases||[]};
  }
  function introExample(){
    // 以当前局实际编成为准：有将名（u.person）才点将，没有就退回通用兵种示例。
    const byGroup=new Map();
    for(const u of (S.units||[])){
      const k=u.group||u.id; let g=byGroup.get(k);
      if(!g){g={role:'',person:null,x:0,y:0,n:0};byGroup.set(k,g);}
      if(u.role==='commander'||u.role==='leader'){g.role=u.role;g.person=u.person||null;}
      g.x+=u.x;g.y+=u.y;g.n++;
    }
    const groups=[...byGroup.values()];
    const named=groups.filter(g=>g.person);
    const cmdGroup=groups.find(g=>g.role==='commander')||null;
    const commander=(cmdGroup&&cmdGroup.person)||null;
    const deputies=groups.filter(g=>g!==cmdGroup&&g.person&&g.person!==commander);
    const scn=S.scenario, ph=scn&&Array.isArray(scn.phases)?scn.phases:[];
    const capture=ph.some(p=>Array.isArray(p.camps)&&p.camps.length>0);
    const sites=(S.sites||[]).map(s=>({id:s.id,name:s.name,cx:(Number(s.x1)+Number(s.x2))/2,cy:(Number(s.y1)+Number(s.y2))/2}))
      .filter(s=>s.name&&isFinite(s.cx)&&isFinite(s.cy));
    const nearest=(list,g)=>{const gx=g.x/g.n,gy=g.y/g.n;return list.slice().sort((a,b)=>((a.cx-gx)**2+(a.cy-gy)**2)-((b.cx-gx)**2+(b.cy-gy)**2))[0];};
    const br=(S.BRIDGES||[]).filter(b=>b&&b.name&&isFinite(b.cx));
    let gen=null, dest=null, ex=null;
    if(named.length&&deputies.length){
      const dg=deputies.find(g=>g.person==='张飞')||deputies[0];
      gen=dg.person;
      let camps=null;
      if(capture){
        const ids=new Set(); for(const p of ph) for(const id of (p.camps||[])) ids.add(id);
        camps=sites.filter(s=>!ids.size||ids.has(s.id));
        if(!camps.length)camps=sites;
      }
      if(capture&&camps.length){const s=nearest(camps,dg);dest=s&&s.name;}
      else if(br.length){dest=br.slice().sort((a,b)=>b.cx-a.cx)[0].name;}
      else if(sites.length){const s=nearest(sites,dg);dest=s&&s.name;}
      if(gen&&dest)ex=`${gen}去${dest}`;
    }
    if(!ex){ex='枪兵队和骑兵队去北桥';gen=null;dest='北桥';}
    const cmd2=gen&&dest?`${gen}先去${dest}再驻守`:(ex==='枪兵队和骑兵队去北桥'?'枪兵队先去北桥再驻守':'全军戒备');
    const alt=gen&&dest?`不用全军，${gen}去${dest}就行`:'只要枪兵队乙去北桥';
    const boundary=named.length&&commander
      ? (deputies.length
          ? `你是${commander}：点地移动本部，领军带上一屏内的部队；${deputies.map(g=>g.person).join('、')}部不归鼠标直接指挥，要点名下令（如「${ex}」）。`
          : `你是${commander}：鼠标直接指挥主将本部，其它部队要点名下令。`)
      : `鼠标只直接指挥主将本部（点地移动、点敌攻击）；其它部队点了只能看，请用文字或语音点名下令。`;
    const mapName=(()=>{const info=mapInfoNow();return (info&&info.name)||(scn&&scn.name)||'程序生成的随机图';})();
    const target=gen&&sites.length?nearest(sites,deputies.find(g=>g.person===gen)):null;
    const secure=target?gen+'夺守'+target.name:null;
    return {ex,cmd2,alt,boundary,mapName,named:named.length>0,hasScenario:!!(scn&&scn.id),dest,secure};
  }
  function wireCopy(){
    const ex=introExample();
    // 开屏列表示例（桌面/手机同一句，按当前地图填）
    const setT=(id,t)=>{const el=document.getElementById(id);if(el)el.textContent=t;};
    setT('introExDesk',ex.ex);
    setT('introPlanVerb',ex.secure?'夺守':'戒备');
    setT('introPlanEx',ex.secure||'全军戒备');
    setT('introPlanHint',ex.secure?'委派将领夺取营地，得手后留守':'受令各队就地戒备');
    if(S.commander){
      const others=S.units.filter(u=>u!==S.commander&&u.hp>0).length;
      setT('introOwner',S.commander.name);
      setT('introAuthority','其余 '+others+' 支分队');
    }
    setT('introExMob',ex.ex);
    // 开屏同屏简报（U1b）：地图身份（生成图没有本局任务块，这里补上）+ 示例 + 手控边界。
    //   单独一块 #introBrief，不去改 main.js 写的 #introGoal（main 在 UI.boot 之后才填它）。
    const brief=document.getElementById('introBrief');
    if(brief){
      const scn=S.scenario, ph=scn&&Array.isArray(scn.phases)?scn.phases:null;
      const idLine=(scn&&scn.id&&ph&&ph.length)?''
        :`<b>本图 · ${escCopy(ex.mapName)}${ex.named?'':'（无将名）'}</b>｜`;
      brief.innerHTML=idLine+`示例：「${escCopy(ex.ex)}」（只下令前往，不保证占下；到位后要不要驻守由你决定）`
        +'<br>'+escCopy(ex.boundary);
      brief.hidden=false;
    }
    // 帮助：目标、固定图、营地、文字命令示例、快捷键
    const setH=(id,h)=>{const el=document.getElementById(id);if(el)el.innerHTML=h;};
    const scn=S.scenario, ph=scn&&Array.isArray(scn.phases)?scn.phases:null;
    if(ph&&ph.length){
      setH('helpGoal',`本图「${escCopy(scn.name||ex.mapName)}」分步目标：`+ph.map((p,i)=>
        `第 ${i+1} 步 ${escCopy(p.title)}——${escCopy(p.goal)}`).join('；'));
    }else{
      setH('helpGoal','本图没有关卡任务，按一般条件判定');
    }
    if(scn&&scn.id){
      setH('helpMapLine',`本图固定为「${escCopy(ex.mapName)}」（${S.COLS}×${S.ROWS} 格，不随种子变）：点页头「系统」→「再来一局」就是这一张重开；要看程序生成的随机图用 <code>?map=gen</code> ＋ <code>&amp;seed=数字</code> 固定。`);
    }else{
      setH('helpMapLine',`当前是程序生成的随机图（<code>?map=gen</code>）：点页头「系统」→「再来一局」重开；加 <code>&amp;seed=数字</code> 可固定同一张图。`);
    }
    const sites=(S.sites||[]).map(s=>s.name).filter(Boolean);
    const siteBase=sites.length?`营地（${escCopy(sites.join('／'))}）：控住后营内缓慢回血回气；`:'营地：控住后营内缓慢回血回气；';
    const capPhase=ph&&ph.find(p=>Array.isArray(p.camps)&&p.camps.length);
    if(capPhase){
      const campNames=capPhase.camps.map(id=>{const s=(S.sites||[]).find(x=>x.id===id);return s?s.name:id;}).join('、');
      setH('helpSitesLegend',siteBase+`<b>本局第 ${ph.indexOf(capPhase)+1} 步要求 ${escCopy(campNames)} 同时占满</b>（未占满撤离会损失进度，占满后保留归属，直到敌军夺回）`);
    }else if(scn&&scn.id){
      setH('helpSitesLegend',siteBase+'本局只作驻扎回血，不作通关条件');
    }else{
      setH('helpSitesLegend',siteBase+'是否算胜利目标看本局任务');
    }
    setT('helpCmdEx1',ex.ex);
    setT('helpCmdEx2',ex.cmd2);
    setT('helpCmdEx3',ex.alt);
    const keys=[];
    try{
      const btns=document.querySelectorAll?document.querySelectorAll('button[data-key]'):[];
      for(let i=0;i<(btns?btns.length:0);i++){
        const b=btns[i],k=b&&b.dataset&&b.dataset.key; if(!k)continue;
        const label=String(b.textContent||'').trim();
        if(label)keys.push(`${k} ${label}`);
      }
    }catch(_){}
    setH('helpKeys',keys.length?`快捷键：${escCopy(keys.join(' / '))}`:'快捷键：Q 戒备 / W 出击 / E 领军 / F 冲锋');
  }

  function boot(){
    wireCopy();
    resetCamera();         // 开局：画面落在主将身上（62 起这是唯一的取景方式）
    camFromQuery();        // 截图验收可指定取景，生产页面没有这个参数
    // 129：先把已有日志当成"看过"，再把带语音窗的渲染挂上去——
    //   顺序反了的话，开机那一刻会把上一局存下来的日志整批倒进语音窗。
    voiceInitSeen();
    CMD.onLogChange=renderLogAndVoice;
    renderLog();           // 恢复上次会话的日志（localStorage，file:// 下通常可用）
    renderList();updateInfo();updateWar();draw();
  }

  globalThis.UI={
    siteSummary,
    tagLayout:()=>Array.from(tagPositions,([id,p])=>({id,compact:p.compact,...p.b})),
    // 渲染
    draw,renderList,updateInfo,updateWar,refresh,
    // 播报与回显（供命令层回调）
    show,flush,lastToast,echo,echoText,lastEchoText,ask,clearAsk,
    // 129：手机端语音窗（识别原文／系统回执／状态行）
    voiceSaid,voiceNote,voiceState,voiceHearing,voiceHearingEnd,
    // 语音按钮外观（a 层状态由装配层转进来；界面不含语音逻辑）
    setVoiceState,
    setVoiceProgress,
    // 选择（命令层的"未点名回退"要用）
    liveSelection,get selection(){return selection},get selected(){return selected},
    canDirect,get commander(){return directUnit()},
    isSelectionFresh:()=>selectionFresh,consumeSelectionFresh:()=>{selectionFresh=false},
    // 相机（供测试换算点击坐标、也供外部调用）
    // 62：没有 setZoom / openingZoom 了——倍率只有一个（ZOOM_VIEW），由主将视距决定。
    cam:()=>({x:cam.x,y:cam.y,zoom:cam.zoom}),
    zoomView:()=>ZOOM_VIEW, viewTiles, followCommander,
    // 123：手机端入口（只有 mobile.js 调）。桌面端一次都不调，画布仍是 800×600。
    layout,setLabelScale:s=>{labelScale=Number(s)>0?Number(s):1;},
    // 124：冲锋瞄准（桌面按钮与手机按钮共用同一套，方向规则只在这里定义一次）
    aimBegin,aimMove,aimRelease,aimCancel,
    aimDir:()=>aim,
    // 63：地形烘图的体检口（测试用）——建了几次、烘出来多大。烘图是"每帧省 7000 次 fillRect"的
    //   全部依据，所以它必须能被独立验证，而不是只能靠肉眼看帧率。
    terrainStats:()=>({built:terrainBuilds,w:terrainCache?terrainCache.width:0,h:terrainCache?terrainCache.height:0,
      view:VIEW_TILES,ms:terrainStatsMs}),
    // 65：拿到烘好的地形图本身（**只给验收/截图用**）。判"格子还在不在"必须看没有迷雾、
    //   没有部队、没有覆盖层的纯地形；从主画布截会被迷雾盖掉一半，量出来的是迷雾的格子。
    terrainImage:()=>terrainCache,
    // 相机插值（测试用）：主将"此刻真正在哪"，与画面中心必须是同一个数
    commanderFrac,
    camRect,resetCamera,centerOn,ensureVisible,tileToScreen,screenToTile,
    // 121：全图（点小地图 / 按 M 打开，✕ / Esc 关）。mapInfoAt 是悬停取名的唯一判据，
    //   导出它是为了让闸门能直接问"这一格叫什么"，不必去模拟一次鼠标。
    openMap,closeMap,toggleMap,isMapOpen:()=>mapOpen,mapInfoAt,
    // 121：头顶标识的兵种字形（测试用它钉住"三种兵各有字，不许退化成占位符"）
    unitGlyph,
    // 122：还有没有在飘的数字 / 交战中该呼吸的框。主循环只在这几样或 sim 变了时才重画，
    //   不返回它，飘字会卡在半空、呼吸框会冻住（重绘是按 dirty 标志来的）。
    // 160 U3：箭在飞也算"还有东西在动"，否则两帧之间箭会冻在半空（同一个坑，见 README ⑤）。
    terrain3D:()=>land?{...land.stats,ink:!!ink?.ready}:null,
    fxBusy:()=>!!(mapOpen&&!document.hidden&&S.simTime-mapBaseAt>=0.25)||!!(land?.stats.ready&&(sceneryDirty||(!reducedMotion&&land.stats.water&&S.simTime-lastWater>.074)))||
      (!!ink?.ready!==lastInk)||blows.length>0||floaters.length>0||arrows.length>0||stuckArrows.length>0||S.allUnits.some(u=>u.hp>0&&S.isEngaged(u)),
    withdrawalMarks:()=>withdrawalMarks.slice(),
    arrowDraws:()=>arrowDraws.map(a=>({...a})),
    // 163 ①：只给验收读的展示账（世界坐标、生成时刻），不参与任何判定
    corpses:()=>corpses.map(c=>({x:Math.round(c.x),y:Math.round(c.y),t:Math.round(c.t0),unitId:c.unitId,menIndex:c.menIndex,leader:!!c.leader})),
    floaterCount:()=>floaters.length,
    stuckArrows:()=>stuckArrows.map(a=>({x:Math.round(a.x),y:Math.round(a.y),t:Math.round(a.t0)})),
    // 163 ⑤：这一帧实际画出的兵位，与 TROOP.troopMen 原值对照量散开/步伐
    drawnMen:u=>{const a=u&&lastDrawn.get(u.id);return a?a.map(p=>({x:Math.round(p.x*100)/100,y:Math.round(p.y*100)/100})):null;},
    // 122：这一刀掉了多少（测试用）。只读展示字段，不进任何判定。
    lastHit:u=>u?{dmg:u.lastHitDmg|0,at:u.lastHitAt}:null,
    breakoutOf:u=>!!(u&&u.breakout),
    // 122：上一帧画了哪几处刀光（世界像素）。测试用它钉住"交战中真的画了"，而不是只看状态位。
    // 157：命中的时刻与伤害一起给出来——判据要数"1 秒内几次各自独立的命中"，
    //   只看位置会把同一处连打的几刀并成一刀。字段名不变，只加两个只读字段。
    combatMarks:()=>lastMarks.filter(m=>!m.rush||m.painted).map(m=>({x:Math.round(m.x),y:Math.round(m.y),
                                       t:Math.round(m.t0),dmg:m.dmg|0,rush:!!m.rush,id:m.id,hitAt:m.hitAt,eventId:m.eventId})),
    // 160 U3：这一刻还在飞的箭（世界像素 + 进度 k）。只给验收与探针读——
    //   "画没画出来"必须问渲染层自己，问 sim 只能知道"有没有射击"，问不出"看不看得见"。
    liveShots:()=>arrows.map(a=>({x0:Math.round(a.x0),y0:Math.round(a.y0),
                                  x1:Math.round(a.x1),y1:Math.round(a.y1),
                                  team:a.team,hit:a.hit,
                                  k:Math.min(1,(fxNow()-a.t0)/a.dur)})),
    // 156：这支单位**此刻画在哪**（世界像素）。只给验收与探针读，判定、存档、日志一概不用——
    //   量"切换坐标源那一帧跳了多少像素"必须问渲染层自己，拿 u.x 或 reported() 都量不到。
    drawPos:u=>{const p=u&&drawnAt.get(u.id);return p?{x:p.x,y:p.y}:null;},
    // 156：这一支此刻用的是不是"旧情报"（画面外才可能为真）。验收要问"是不是还在滞后"，
    //   必须问界面自己——判据是画面边界，写在外面就等着漂移。
    infoStale:u=>staleNow(u),
    tileRect,   // 每格地面填充矩形（外扩 0.5）：测试用，盯住"相邻格必须重叠、缩放不留缝"
    tintAt,     // 地面明暗扰动：测试用，盯住"噪声必须是块级低频，不许回到逐格马赛克"
    // 供测试核对"视野裁剪不缺口"：返回本帧实际会画的格子范围与视口范围
    cullRange:()=>{
      const vr=camRect();
      return {vr,
        tx0:Math.max(0,Math.floor(vr.x/S.TILE)), tx1:Math.min(S.COLS-1,Math.ceil((vr.x+vr.w)/S.TILE)),
        ty0:Math.max(0,Math.floor(vr.y/S.TILE)), ty1:Math.min(S.ROWS-1,Math.ceil((vr.y+vr.h)/S.TILE))};
    },
    boot
  };
})();
