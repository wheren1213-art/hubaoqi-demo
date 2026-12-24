/* ============================================================================
   map_sishuiguan.js —— 汜水关之战：固定战棋地图（独立场景模块）
   ----------------------------------------------------------------------------
   224×168 游戏格，K=1。汜水河东西向横贯 y=80..88，把我军（南岸）与守军（北岸）
   分开；三座纵向桥跨河（西桥／关前桥／东桥）。双方各 9 支 3 组开局同时在场，
   隔河对峙——三线紧凑列阵，本部居中，组内三支相邻。

   地形由代码生成（规则地形），不是逐格量化：北山与东西两岭的森林夹出中央隘口，
   河岸两侧保留平地走廊。营地是本图地标与可选加成点（站营内回血），不是通关条件。

   胜负双轨（judge 纯函数，全军覆没先于主将阵亡判）：
     ① 一方全军覆没（9 支全灭，主将必在其中）→ 判负/判胜；
     ② 双方均有余部时，主将阵亡/被俘 → 立即终局（读 scenarioState 的
        blueCommanderAlive / redCommanderAlive）。
     同一逻辑步同时触发多条时的取舍见 .workbuddy/_probe_w1_simultaneous.js 对照表，
     当前判序保留，等产品决定。

   "不分阶段"在引擎里的落地：关卡模式下敌军开局 hp:0（sim.js 建 units 的关卡分支），
   靠 judge 在开战后的第一逻辑步返回 event:'WAVE' 触发 spawnWave 补满兵力到北岸落点。
   玩家看到的就是开战双方隔河列阵，没有阶段切换提示、没有"先空场再刷兵"。
   judge 之后只在 phase=2 判胜负。

   出口形状与 MAP_RUNAN 一致（world()/scenario()/judge()/info() 等），自登记进
   MAP_REGISTRY['sishuiguan']，不碰 index.html。
   ========================================================================== */
(function () {
  'use strict';

  const COLS = 224, ROWS = 168, K = 1;
  const GCOLS = COLS * K, GROWS = ROWS * K;
  const NAME = '汜水关之战';

  const RIVER_Y1 = 80, RIVER_Y2 = 88;
  const BRIDGE_DEF = [
    { name: '西桥', axis: 'v', x0: 44, x1: 46, y0: RIVER_Y1, y1: RIVER_Y2 },
    { name: '关前桥', axis: 'v', x0: 110, x1: 112, y0: RIVER_Y1, y1: RIVER_Y2 },
    { name: '东桥', axis: 'v', x0: 178, x1: 180, y0: RIVER_Y1, y1: RIVER_Y2 },
  ];
  const CAMP_DEF = [
    { name: '汜水关', x: 112, y: 72 },
    { name: '西哨营', x: 46, y: 54 },
    { name: '东哨营', x: 180, y: 54 },
  ];
  const BASE_DEF = {
    blue: { x1: 8, y1: 140, x2: 23, y2: 155, side: 'blue', name: '我军本营' },
    red: { x1: 200, y1: 12, x2: 215, y2: 27, side: 'red', name: '守军本营' },
  };

  // ── 武将编成：双方各 9 支 3 组，本部居中，组内枪/弓/骑各一 ─────────────
  //   顺序即列阵顺序：关羽组(左) / 刘备组(中,主将) / 张飞组(右)；
  //   守军：胡轸组(左) / 华雄组(中,主将) / 吕公组(右)。
  //   style 是「字」：intent.js 注入 b 层时读 L.style 作 courtesy。
  //   守军三将史无明载字，style 留空，不编造。
  const GENERALS = {
    blue: [
      { id: 'GUANYU',   name: '关羽', style: '云长', trait: '沉稳', main: '枪兵', commander: false },
      { id: 'LIUBEI',   name: '刘备', style: '玄德', trait: '鼓舞', main: '枪兵', commander: true },
      { id: 'ZHANGFEI', name: '张飞', style: '翼德', trait: '勇猛', main: '枪兵', commander: false },
    ],
    red: [
      { id: 'HUZHEN',   name: '胡轸', style: null, trait: '坚守', main: '枪兵', commander: false },
      { id: 'HUAXIONG', name: '华雄', style: null, trait: '勇猛', main: '骑兵', commander: true },
      { id: 'LVGONG',   name: '吕公', style: null, trait: '善射', main: '弓兵', commander: false },
    ],
  };
  const MEMBER_TYPES = { '枪兵': ['弓兵', '骑兵'], '骑兵': ['枪兵', '弓兵'], '弓兵': ['枪兵', '骑兵'] };
  // 每组的三个 x：本部在中间，两侧各一。组间留 1 格空隙（x 109→111、113→115）。
  //   刘备本部 (112,112) 到最远友军 (107,112)/(117,112) 正好 5 格，8 支全在鼓舞圈内。
  const DEPLOY_X = [[108, 107, 109], [112, 111, 113], [116, 115, 117]];
  const DEPLOY_Y = { blue: 112, red: 56 };

  function unitOf(g, i) {
    const type = [g.main].concat(MEMBER_TYPES[g.main])[i];
    const leader = i === 0;
    return {
      id: g.id + '_' + (i + 1),
      name: g.name + '部·' + type,
      type, group: g.id,
      role: leader ? 'leader' : null,
      leader: leader ? { kind: 'general', name: g.name, style: g.style || null, trait: g.trait, alive: true } : null,
      trait: leader ? g.trait : null,
      commander: !!(leader && g.commander),
      general: g.name,
    };
  }
  function rosterOf(side) {
    const out = [];
    for (const g of GENERALS[side]) for (let i = 0; i < 3; i++) out.push(unitOf(g, i));
    return out;
  }

  // ── 地形生成：全平地 → 三片森林 → 保护区清空 → 河 → 桥 ──────────────
  //   先铺森林、再清保护区、最后铺河桥，保证河桥/营地/本营/站位不被林子盖住。
  const LOGIC = (function buildLogic() {
    const g = [];
    for (let y = 0; y < ROWS; y++) g.push(new Array(COLS).fill('.'));
    const fill = (x0, y0, x1, y1, ch) => {
      for (let y = Math.max(0, y0); y <= Math.min(ROWS - 1, y1); y++)
        for (let x = Math.max(0, x0); x <= Math.min(COLS - 1, x1); x++) g[y][x] = ch;
    };
    // 北山、西岭、东岭：夹出中央隘口走廊（x 87..137）。
    fill(0, 0, COLS - 1, 30, '#');
    fill(24, 44, 86, 86, '#');
    fill(138, 44, 200, 86, '#');
    // 本营、营地（留 5×5 余量）、双方站位（各 3 行）、河岸走廊全部清回平地。
    for (const s of Object.keys(BASE_DEF)) {
      const b = BASE_DEF[s]; fill(b.x1 - 1, b.y1 - 1, b.x2 + 1, b.y2 + 1, '.');
    }
    for (const c of CAMP_DEF) fill(c.x - 2, c.y - 2, c.x + 2, c.y + 2, '.');
    fill(104, DEPLOY_Y.blue - 2, 120, DEPLOY_Y.blue + 2, '.');
    fill(104, DEPLOY_Y.red - 2, 120, DEPLOY_Y.red + 2, '.');
    fill(0, RIVER_Y1 - 2, COLS - 1, RIVER_Y2 + 2, '.');
    // 河：东西向横贯全宽，不可涉。
    fill(0, RIVER_Y1, COLS - 1, RIVER_Y2, '~');
    // 三座纵向桥：桥面跨河全宽，两端落在平地。
    for (const b of BRIDGE_DEF) fill(b.x0, b.y0, b.x1, b.y1, '=');
    return g.map(row => row.join(''));
  })();

  const at = (x, y) => (y >= 0 && y < ROWS && x >= 0 && x < COLS) ? LOGIC[y][x] : '.';
  const isRiver = (x, y) => at(x, y) === '~';
  const isDeck = (x, y) => at(x, y) === '=';
  const standable = (x, y) => x >= 0 && x < COLS && y >= 0 && y < ROWS && !isRiver(x, y);

  let _terrain = null, _cover = null;
  function terrain() {
    if (_terrain) return _terrain;
    const T = [], C = [];
    for (let y = 0; y < GROWS; y++) {
      const ly = LOGIC[(y / K) | 0];
      const ty = new Array(GCOLS), cy = new Array(GCOLS);
      for (let x = 0; x < GCOLS; x++) {
        const ch = ly[(x / K) | 0];
        ty[x] = ch === '~' ? 'river' : ch === '=' ? 'bridge' : 'plain';
        cy[x] = ch === '#' ? 'forest' : null;
      }
      T.push(ty); C.push(cy);
    }
    _terrain = T; _cover = C;
    return T;
  }
  function cover() { if (!_cover) terrain(); return _cover; }
  function riverBands() { return []; }   // 横河走 riverDraw:'cells' 按格画，不需要带子折线。

  function forestIds() {
    const C = cover();
    const id = Array.from({ length: GROWS }, () => new Array(GCOLS).fill(-1));
    let n = 0;
    for (let y = 0; y < GROWS; y++) for (let x = 0; x < GCOLS; x++) {
      if (C[y][x] !== 'forest' || id[y][x] >= 0) continue;
      const q = [[x, y]]; id[y][x] = n;
      while (q.length) {
        const [cx, cy] = q.pop();
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = cx + dx, ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= GCOLS || ny >= GROWS) continue;
          if (C[ny][nx] !== 'forest' || id[ny][nx] >= 0) continue;
          id[ny][nx] = n; q.push([nx, ny]);
        }
      }
      n++;
    }
    return { id, n };
  }

  function headsOf(b) {
    // 纵向桥：沿列走出桥面，两端是北岸/南岸。
    const cx = Math.round((b.x0 + b.x1) / 2);
    let ny = b.y0 - 1; while (ny > 0 && isDeck(cx, ny)) ny--;
    let sy = b.y1 + 1; while (sy < ROWS - 1 && isDeck(cx, sy)) sy++;
    return { a: { x: cx, y: ny }, b: { x: cx, y: sy } };
  }
  function bridges() {
    const ALIAS = {
      西桥: ['西边的桥', '西侧桥'], 关前桥: ['中桥', '中间桥', '中间的桥', '中央桥', '关桥'],
      东桥: ['东边的桥', '东侧桥'],
    };
    return BRIDGE_DEF.map((b, i) => {
      const h = headsOf(b);
      return {
        id: 'BRIDGE_' + (i + 1), kind: 'bridge',
        name: b.name, aliases: ALIAS[b.name] || [], axis: b.axis,
        x1: b.x0 * K, y1: b.y0 * K, x2: (b.x1 + 1) * K - 1, y2: (b.y1 + 1) * K - 1,
        cx: (b.x0 + b.x1 + 1) / 2 * K, cy: (b.y0 + b.y1 + 1) / 2 * K,
        headA: { x: h.a.x * K + (K >> 1), y: h.a.y * K + (K >> 1) },
        headB: { x: h.b.x * K + (K >> 1), y: h.b.y * K + (K >> 1) },
        deck: { x1: b.x0 * K, y1: b.y0 * K, x2: (b.x1 + 1) * K - 1, y2: (b.y1 + 1) * K - 1 },
        ldeck: { x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1 },
      };
    });
  }
  function camps() {
    return CAMP_DEF.map((c, i) => ({
      id: 'CAMP_' + (i + 1), kind: 'camp', name: c.name, label: c.name,
      x: c.x * K + (K >> 1), y: c.y * K + (K >> 1),
      x1: (c.x - 1) * K, y1: (c.y - 1) * K, x2: (c.x + 1) * K + K - 1, y2: (c.y + 1) * K + K - 1,
    }));
  }
  function bases() {
    const mk = b => ({
      id: b.side === 'blue' ? 'HOME' : 'HOME_E', kind: 'base', side: b.side, owner: b.side,
      name: b.name,
      x1: b.x1 * K, y1: b.y1 * K, x2: (b.x2 + 1) * K - 1, y2: (b.y2 + 1) * K - 1,
      x: Math.round((b.x1 + b.x2 + 1) / 2 * K), y: Math.round((b.y1 + b.y2 + 1) / 2 * K),
    });
    return { blue: mk(BASE_DEF.blue), red: mk(BASE_DEF.red) };
  }
  // 出生点按 roster 顺序：三组依次各三支，本部居中。红方开局就在北岸（wave 落点同此）。
  function spawns() {
    const pick = y => {
      const out = [];
      for (const xs of DEPLOY_X) for (const x of xs) out.push({ x: x * K + (K >> 1), y: y * K + (K >> 1) });
      return out;
    };
    return { blue: pick(DEPLOY_Y.blue), red: pick(DEPLOY_Y.red) };
  }
  function sides(opts) {
    const bridgeWall = !!(opts && opts.bridgeWall);
    const comp = new Int16Array(COLS * ROWS).fill(-1);
    let n = 0;
    for (let y = 0; y < ROWS; y++) for (let x = 0; x < COLS; x++) {
      const k = y * COLS + x;
      if (comp[k] >= 0) continue;
      const ch = at(x, y);
      if (ch === '~' || (bridgeWall && ch === '=')) continue;
      const q = [[x, y]]; comp[k] = n;
      while (q.length) {
        const [cx, cy] = q.pop();
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = cx + dx, ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= COLS || ny >= ROWS) continue;
          const kk = ny * COLS + nx;
          if (comp[kk] >= 0) continue;
          const c2 = at(nx, ny);
          if (c2 === '~' || (bridgeWall && c2 === '=')) continue;
          comp[kk] = n; q.push([nx, ny]);
        }
      }
      n++;
    }
    return { n, at: (x, y) => (x >= 0 && x < COLS && y >= 0 && y < ROWS) ? comp[y * COLS + x] : -1 };
  }

  // ── 关卡脚本 ────────────────────────────────────────────────────────────
  // 无阶段目标、无敌军刷新条件。wave.groups 只用来在关卡分支建出九支敌军并给落点；
  //   judge 在开战后的第一逻辑步返回 WAVE 让它们满兵力上场（见文件头说明）。
  const SCENARIO = {
    id: 'sishuiguan',
    name: NAME,
    // 两段文案只是 UI 取用：开战后的第一逻辑步 phase 1→2 在玩家看来就是"列阵→接战"，无操作门槛。
    phases: [
      { id: 1, title: '隔河列阵', goal: '双方隔汜水河列成一线', detail: '三桥跨河；本部居中，两侧是弓兵与骑兵。', camps: [], enemy: null },
      { id: 2, title: '决战汜水', goal: '击破或俘获敌主将，或全歼九支守军', detail: '据点可驻扎回血，不作通关条件；敌主将阵亡或被俘即胜，我方主将阵亡或被俘即负，全军覆没同样分胜负。', camps: [], enemy: { count: 9, commander: true } },
    ],
    army: rosterOf('blue').map((u, i) => Object.assign(u, { slot: i })),
    wave: {
      at: 2,
      type: '枪兵',
      groups: [
        { key: 'west', label: '胡轸组', camp: 'CAMP_2', general: 'HUZHEN',
          at: DEPLOY_X[0].map((x, i) => Object.assign({ x, y: DEPLOY_Y.red }, unitOf(GENERALS.red[0], i))) },
        { key: 'center', label: '华雄组', camp: 'CAMP_1', general: 'HUAXIONG',
          at: DEPLOY_X[1].map((x, i) => Object.assign({ x, y: DEPLOY_Y.red }, unitOf(GENERALS.red[1], i))) },
        { key: 'east', label: '吕公组', camp: 'CAMP_3', general: 'LVGONG',
          at: DEPLOY_X[2].map((x, i) => Object.assign({ x, y: DEPLOY_Y.red }, unitOf(GENERALS.red[2], i))) },
      ],
      hpScale: 1,
    },
    redCommand: 'autonomous',
    annihilate: 'destroyed-or-captured',
    // 开战后的第一逻辑步 judge 返回 WAVE 触发 spawnWave，用它替代默认的"援兵/三个方向"文案。
    waveText: '汜水关前两军列阵，守军 ${n} 支已据北岸。',
  };

  function deployments() {
    const sp = spawns().blue;
    return SCENARIO.army.map(a => {
      const p = sp[a.slot];
      return { id: a.id, name: a.name, type: a.type, x: p ? p.x : 0, y: p ? p.y : 0 };
    });
  }
  function enemySlots() {
    const out = [];
    for (const g of SCENARIO.wave.groups)
      for (const p of g.at) out.push(Object.assign({}, p, { front: g.key, label: g.label, camp: g.camp }));
    return out;
  }
  function marks() {
    return enemySlots().map((p, i) => ({ x: p.x, y: p.y, team: 'red', phase: 2, group: p.group, label: p.label + (i + 1) }));
  }

  // ── 裁决：双轨胜负 ──────────────────────────────────────────────────────
  // state 由 scenarioState() 给：phase / camps / blueAlive|Total / redAlive|Total /
  //   blueCommanderAlive / redCommanderAlive。返回 { phase, result, why, event }。
  // 判序固定：全军覆没优先，主将阵亡在后；同时触发的取舍交产品决定，不在此改判序。
  function judge(s) {
    if (s.phase !== 2) {
      // 开战后的第一逻辑步：让关卡分支建出的九支敌军满兵力上场，玩家看到的就是双方隔河列阵。
      return { phase: 2, result: null, why: '双方隔河列阵，战斗开始', event: 'WAVE' };
    }
    // 轨道②：一方全军覆没（9 支全灭，主将必在其中）→ 先按"全军覆没"收束。
    //   全军覆没必然让主将存活字段也为 false，若不先判它，"九支守军全歼/我军全军覆没"永远没机会命中。
    if (s.blueAlive <= 0) return { phase: 2, result: 'LOSE', why: '我军全军覆没', event: null };
    if (s.redAlive <= 0) return { phase: 2, result: 'WIN', why: '九支守军全歼', event: null };
    // 轨道①：双方均有余部时，主将阵亡/被俘立即终局。
    if (s.blueCommanderAlive === false) return { phase: 2, result: 'LOSE', why: '我方主将阵亡或被俘', event: null };
    if (s.redCommanderAlive === false) return { phase: 2, result: 'WIN', why: '守军主将阵亡或被俘', event: null };
    return { phase: 2, result: null, why: null, event: null };
  }
  function objectives() {
    return SCENARIO.phases.map(p => ({ id: p.id, title: p.title, goal: p.goal, detail: p.detail }));
  }

  function crossings() {
    return bridges().map(b => ({
      y1: b.y1, y2: b.y2, cy: Math.round(b.cy), x1: b.x1, x2: b.x2,
      // 纵向桥两端在南北；字段沿用 west/east 的名字，坐标由 headsOf 给出真实岸。
      west: { x: b.headA.x, y: b.headA.y }, east: { x: b.headB.x, y: b.headB.y },
    }));
  }
  function world() {
    const T = terrain(), C = cover(), F = forestIds();
    const cs = camps(), bs = bases();
    const landmarks = cs.concat(
      bridges().map(b => Object.assign({}, b, { kind: 'bridge', x: Math.round(b.cx), y: Math.round(b.cy) })),
      Object.keys(bs).map(k => bs[k])
    );
    return {
      cols: COLS, rows: ROWS,
      terrain: T, cover: C, forestId: F.id,
      // 横河不分东西岸：必须 bank:'one'，否则逐行判岸会把南北两岸判反、敌军动不了。
      bank: 'one',
      riverDraw: 'cells',
      crossings: crossings(),
      river: { x1: 0, x2: COLS - 1, width: COLS, cx: COLS / 2, spine: [], at: () => null, bankOf: () => 'west' },
      bridges: bridges(),
      sites: cs, obj: cs[0], bases: Object.keys(bs).map(k => bs[k]), landmarks,
      patrolZone: { x1: 0, y1: 0, x2: COLS - 1, y2: ROWS - 1 },
      patrols: {},
      spawns: { blue: deployments(), red: enemySlots() },
      roster: { blue: rosterOf('blue'), red: rosterOf('red') },
      scenario: Object.assign({}, SCENARIO, { judge, marks: marks() }),
    };
  }

  // 给 ui 线开局选图界面读的元信息；文件一载入即可读，不依赖 DOM/SIM/别的地图。
  function info() {
    return {
      id: 'sishuiguan', order: 2, name: NAME,
      difficulty: 'easy', difficultyLabel: '简单',
      summary: '刘备率关羽、张飞与华雄守军隔汜水河对峙，三桥争渡；击破或俘获敌主将，或歼灭守军，均可取胜。',
      intro: '汜水关北倚山、南临汜水河，三桥跨河连通两岸。双方各九支三组列成一线，开战即隔河对峙，须过桥方能接战；据点可驻扎回血，不作通关条件。击破或俘获敌主将，或全歼守军取胜；我方主将阵亡或被俘、全军覆没则失败。',
      tags: ['攻关', '三组', '9 对 9', '简单'],
      sides: {
        blue: { label: '刘备军', commander: '刘备', generals: ['关羽', '刘备', '张飞'] },
        red: { label: '董卓守军', commander: '华雄', generals: ['胡轸', '华雄', '吕公'] },
      },
      forces: { blue: 9, red: 9 },
      phases: SCENARIO.phases.map(p => ({ title: p.title, goal: p.goal })),
    };
  }

  // ── 自检：只验"纸上就能判死"的物理与编成事实 ──────────────────────────
  function check() {
    const errs = [];
    const eq = (cond, msg) => { if (!cond) errs.push(msg); };
    eq(GCOLS === 224 && GROWS === 168, '尺寸应为 224x168，实际 ' + GCOLS + 'x' + GROWS);

    for (const b of BRIDGE_DEF) {
      for (let y = b.y0; y <= b.y1; y++) for (let x = b.x0; x <= b.x1; x++)
        eq(isDeck(x, y), b.name + ' 桥面 ' + x + ',' + y + ' 不是桥格');
      const h = headsOf(b);
      eq(standable(h.a.x, h.a.y), b.name + ' 北桥头 ' + h.a.x + ',' + h.a.y + ' 是水或出界');
      eq(standable(h.b.x, h.b.y), b.name + ' 南桥头 ' + h.b.x + ',' + h.b.y + ' 是水或出界');
      let wet = 0;
      for (let y = Math.max(0, b.y0 - 2); y <= Math.min(ROWS - 1, b.y1 + 2); y++)
        for (let x = Math.max(0, b.x0 - 2); x <= Math.min(COLS - 1, b.x1 + 2); x++) if (isRiver(x, y)) wet++;
      eq(wet > 0, b.name + ' 附近没水，桥没跨河');
    }
    for (const c of CAMP_DEF) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++)
      eq(at(c.x + dx, c.y + dy) === '.', c.name + ' 3×3 有非平地：' + (c.x + dx) + ',' + (c.y + dy));
    for (const side of Object.keys(BASE_DEF)) {
      const b = BASE_DEF[side];
      for (let y = b.y1; y <= b.y2; y++) for (let x = b.x1; x <= b.x2; x++)
        eq(at(x, y) === '.', b.name + ' 矩形有非平地：' + x + ',' + y + '=' + at(x, y));
    }
    // 河横贯、桥连通：整块陆地应是一个连通块。
    const S = sides();
    const s0 = S.at(DEPLOY_X[0][0], DEPLOY_Y.blue);
    eq(s0 >= 0, '我方出生点不在陆地上');
    eq(S.n === 1, '三桥未把南北岸连成一块，陆地块数 = ' + S.n);
    let riv = 0; for (let y = 0; y < ROWS; y++) for (let x = 0; x < COLS; x++) if (isRiver(x, y)) riv++;
    // 河带满宽 9 行，扣掉三座桥各 3 格（桥面不是水）：(9×224) − (3 桥×3 格×9 行) = 1935。
    const rivExpect = (RIVER_Y2 - RIVER_Y1 + 1) * COLS - BRIDGE_DEF.reduce((n, b) => n + (b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1), 0);
    eq(riv === rivExpect, '河格数应为 ' + rivExpect + '，实际 ' + riv);

    const scn = SCENARIO, TYPES = ['枪兵', '弓兵', '骑兵'];
    const blue = deployments().map((p, i) => Object.assign({}, scn.army[i], { x: p.x, y: p.y }));
    const slots = enemySlots();
    const resolver = globalThis.SIM && globalThis.SIM.unitByName;
    eq(blue.length === 9 && slots.length === 9, '双方应各 9 支，实际 ' + blue.length + '/' + slots.length);

    const checkGroup = (list, side, label, centerX, centerY) => {
      const by = {};
      for (const u of list) (by[u.group] = by[u.group] || []).push(u);
      eq(Object.keys(by).length === 3, label + ' 应为 3 组，实际 ' + Object.keys(by).length);
      for (const g of GENERALS[side]) {
        const us = by[g.id] || [];
        eq(us.length === 3, label + ' ' + g.name + ' 组应 3 支，实际 ' + us.length);
        const heads = us.filter(u => u.role === 'leader');
        eq(heads.length === 1, label + ' ' + g.name + ' 组本部应恰好 1 支，实际 ' + heads.length);
        if (heads.length === 1) {
          const L = heads[0].leader;
          eq(!!L && L.kind === 'general' && L.name === g.name && L.trait === g.trait && L.alive === true,
            label + ' ' + g.name + ' 本部 leader 字段不对：' + JSON.stringify(L));
          eq(!g.style ? !L.style : L.style === g.style,
            label + ' ' + g.name + ' 本部 style 不对：' + JSON.stringify(L.style));
          eq(heads[0].commander === !!g.commander, label + ' ' + g.name + ' 主将组标记不对');
        }
        const ts = new Set(us.map(u => u.type)), ns = new Set(us.map(u => u.name));
        eq(ts.size === 3 && TYPES.every(t => ts.has(t)), label + ' ' + g.name + ' 组兵种应枪/弓/骑各一');
        eq(ns.size === 3, label + ' ' + g.name + ' 组内有重名');
        for (const u of us) {
          eq(u.name === g.name + '部·' + u.type, label + ' ' + u.name + ' 命名不合口径');
          if (typeof resolver === 'function') eq(!!resolver(u.name) || !!resolver(g.name),
            label + ' unitByName 解析不到 ' + u.name + ' / ' + g.name);
        }
        // 组内相邻：切比雪夫 ≤2（本部居中、两侧各一格）。
        for (let i = 0; i < us.length; i++) for (let j = i + 1; j < us.length; j++)
          eq(Math.max(Math.abs(us[i].x - us[j].x), Math.abs(us[i].y - us[j].y)) <= 2,
            label + ' ' + g.name + ' 组出生点不相邻');
      }
      // 组间留缝：跨组切比雪夫 ≥2（拍板后组间 1 格空隙，不再是汝南的 ≥4）。
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
        if (list[i].group === list[j].group) continue;
        eq(Math.max(Math.abs(list[i].x - list[j].x), Math.abs(list[i].y - list[j].y)) >= 2,
          label + ' 两组挨得太近：' + list[i].name + ' / ' + list[j].name);
      }
      for (const u of list) {
        eq(standable(u.x, u.y), u.name + ' 落点 ' + u.x + ',' + u.y + ' 不可站');
        eq(S.at(u.x, u.y) === s0, u.name + ' 与战场不连通');
      }
      // 隔河对峙：整支队伍都在同一岸（y 相同，且不与河重叠）。
      eq(list.every(u => u.y === DEPLOY_Y[side]), label + ' 没列成一条横线');
      eq(list.every(u => !isRiver(u.x, u.y)), label + ' 有部队落在河里');
      // 鼓舞覆盖（我方）：本部到其余 8 支欧氏距离 ≤ MORALE.RADIUS = 5。
      if (side === 'blue') {
        const lead = list.find(u => u.role === 'leader' && u.leader && u.leader.trait === '鼓舞');
        eq(!!lead, '找不到带鼓舞的刘备本部');
        if (lead) for (const u of list) if (u !== lead)
          eq(Math.hypot(u.x - lead.x, u.y - lead.y) <= 5,
            '鼓舞覆盖不到 ' + u.name + '（距离 ' + Math.hypot(u.x - lead.x, u.y - lead.y).toFixed(2) + '）');
      }
    };
    checkGroup(blue, 'blue', '我方', DEPLOY_X[1][1], DEPLOY_Y.blue);
    checkGroup(slots, 'red', '敌军', DEPLOY_X[1][1], DEPLOY_Y.red);
    for (const a of scn.army) eq(!!blue[a.slot], '我方 ' + a.name + ' 的出生槽 ' + a.slot + ' 不存在');

    // 敌我同构：同样的组数、组内同样枪/弓/骑各一。
    for (let k = 0; k < 3; k++) {
      const bt = blue.slice(k * 3, k * 3 + 3).map(u => u.type).sort().join(',');
      const rt = slots.slice(k * 3, k * 3 + 3).map(u => u.type).sort().join(',');
      eq(bt === rt, '第 ' + (k + 1) + ' 组敌我兵种不同构：' + bt + ' / ' + rt);
    }
    // 裁决边界：开战后的第一逻辑步刷敌、全军覆没、主将阵亡。
    const j1 = judge({ phase: 1, blueAlive: 9, blueTotal: 9, redAlive: 0, redTotal: 9 });
    eq(j1.event === 'WAVE' && j1.result === null && j1.phase === 2, '开战后的第一逻辑步应触发 WAVE 且不判胜负');
    const j2 = judge({ phase: 2, blueAlive: 9, blueTotal: 9, redAlive: 0, redTotal: 9 });
    eq(j2.result === 'WIN' && j2.event === null, '守军全歼应判胜');
    const j3 = judge({ phase: 2, blueAlive: 0, blueTotal: 9, redAlive: 9, redTotal: 9 });
    eq(j3.result === 'LOSE', '我军全灭应判负');
    const j4 = judge({ phase: 2, blueAlive: 5, blueTotal: 9, redAlive: 5, redTotal: 9 });
    eq(j4.result === null, '双方都在时不该有结果');
    const j5 = judge({ phase: 2, blueAlive: 9, blueTotal: 9, redAlive: 9, redTotal: 9, redCommanderAlive: false });
    eq(j5.result === 'WIN', '敌主将阵亡应立即判胜');
    const j6 = judge({ phase: 2, blueAlive: 9, blueTotal: 9, redAlive: 9, redTotal: 9, blueCommanderAlive: false });
    eq(j6.result === 'LOSE', '我主将阵亡应立即判负');
    return { ok: errs.length === 0, errs };
  }

  const MAP_API = {
    name: NAME, COLS, ROWS, K, GCOLS, GROWS,
    meta: () => ({ name: NAME, cols: GCOLS, rows: GROWS, lcols: COLS, lrows: ROWS, k: K }),
    logic: () => LOGIC,
    terrain, cover, forestIds, bridges, camps, bases, spawns, sides, check, riverBands,
    isRiver, standable,
    roster: rosterOf, generals: side => GENERALS[side].map(g => Object.assign({}, g)),
    scenario: () => SCENARIO, enemySlots, marks, judge, objectives, deployments, world, crossings,
    info,
  };
  globalThis.MAP_SISHUIGUAN = MAP_API;
  (globalThis.MAP_REGISTRY || (globalThis.MAP_REGISTRY = {}))['sishuiguan'] = MAP_API;
})();
