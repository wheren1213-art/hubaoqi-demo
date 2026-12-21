/* 172 探针：只验 b 层 —— U.parseSegments 的输出形状与判据（真实汝南图 + 老图 gen1001）。
 * 跑：node cold_age_demo/_probe172_multiseg.js
 * 不验执行：c 层消费（逐段执行/逐段回执/意图记录）在 173，这里一句都不碰。
 * HEAD 对照用 `git show HEAD:cold_age_demo/understand.js` 内联装一份完整 demo（不落文件）。
 *
 * 本单只管"主语各不相同"的分段：
 *   · 连接词排队（先…再…）与「在＝再」仍走 splitSegments 原路，parseSegments 返回 multi:false；
 *   · 同一动作两个主语（「赵云和张飞去北营」）仍归 169 追问，不拆。
 */
const path = require('path'), fs = require('fs'), cp = require('child_process'), vm = require('vm');
const ROOT = path.join(__dirname, '..');
require(path.join(__dirname, 'map_runan.js'));
const M = globalThis.MAP_RUNAN;
const { boot, scriptList, DEFAULT_TARGET } = require(path.join(ROOT, '.workbuddy', 'load_demo.js'));

let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name + (detail ? '  ' + detail : '')); }
  else { fail++; console.log('  ✗ ' + name + '  ' + (detail || '')); }
};
const eq = (name, got, want) => ok(name, JSON.stringify(got) === JSON.stringify(want), `实际 ${JSON.stringify(got)}`);

// ── 两个装配：真实汝南图（有 leaders）／老图 gen1001（无 leaders）─────────────
const runan = () => boot({ world: M.world() });
const oldmap = () => boot({ seed: 1001 });

// 基线版本：按 index.html 的脚本序重拼一份，只把 understand.js 换成 b/172 落地前那一版
//   （09edd3d＝4a1ba2e 的父提交）。不能用 HEAD：b/172 提交后 HEAD 已是新代码，自比自会让第 5 节假红。
//   写全哈希不用 ^：Windows 上 execSync 走 cmd.exe，^ 是转义符（会把 4a1ba2e^ 吃掉变成 4a1ba2e）。
const HEAD_SRC = cp.execSync('git show 09edd3d4c7567d9b5f2b680d4219fbf14938e536:cold_age_demo/understand.js', { cwd: ROOT, encoding: 'utf8' });
function headBundle() {
  return scriptList(DEFAULT_TARGET).map(s => '// ---- ' + s.name + ' ----\n' +
    (s.name === 'understand.js' ? HEAD_SRC : fs.readFileSync(s.file, 'utf8'))).join('\n;\n');
}
const headRunan = () => boot({ world: M.world(), code: headBundle() });
const headOldmap = () => boot({ seed: 1001, code: headBundle() });

// 段摘要（只取签名里的字段，便于回显与计数）
const segView = s => ({ i: s.i, text: s.text, complete: s.complete, why: s.why,
  leader: s.cmd.leaderId || null, units: s.cmd.unitIds || [], act: s.cmd.action || null,
  loc: s.cmd.locId || null, dir: s.cmd.dir || null, miss: s.missing || null });

// ── 1 主语各不相同的两段（汝南：赵云→东北营，张飞→西营）──────────────────
console.log('\n【1 多段：主语各不相同，各走各的地方】');
{
  const U = runan().sandbox.UNDERSTAND;
  for (const [s, tag] of [['赵云去东北营张飞去西营', '无标点'], ['赵云去东北营，张飞去西营', '带标点']]) {
    const r = U.parseSegments(s);
    ok(`${tag}：multi=true`, r.multi === true, JSON.stringify(r.why));
    eq(`${tag}：2 段`, r.segments && r.segments.length, 2);
    ok(`${tag}：两段都 complete`, !!r.segments && r.segments.every(x => x.complete === true),
      JSON.stringify(r.segments && r.segments.map(x => x.complete)));
    eq(`${tag}：段 1 主语=赵云`, r.segments[0].cmd.leaderId, 'ZHAOYUN_1');
    eq(`${tag}：段 2 主语=张飞`, r.segments[1].cmd.leaderId, 'ZHANGFEI_1');
    eq(`${tag}：段 1 地点=东北营`, r.segments[0].cmd.locId, 'CAMP_3');
    eq(`${tag}：段 2 地点=西营`, r.segments[1].cmd.locId, 'CAMP_2');
    ok(`${tag}：两段地点各是各的（不是同一个地点套两次）`,
      r.segments[0].cmd.locId !== r.segments[1].cmd.locId);
    ok(`${tag}：段 1 文本里没有张飞`, r.segments[0].text.indexOf('张飞') < 0, r.segments[0].text);
    ok(`${tag}：段 2 文本里没有赵云`, r.segments[1].text.indexOf('赵云') < 0, r.segments[1].text);
    if (tag === '无标点') console.log('     ' + JSON.stringify(r.segments.map(segView)));
  }
}

// ── 2 末段只有一个主语 → subject-only（前面那段照常算完整）──────────────────
console.log('\n【2 末段只有主语：complete=false，为什么=false 的那一段】');
{
  const U = runan().sandbox.UNDERSTAND;
  {
    const r = U.parseSegments('赵云去东北营张飞');
    ok('打字「赵云去东北营张飞」：multi=true 且 why=bare-tail', r.multi === true && r.why === 'bare-tail', r.why);
    eq('  2 段', r.segments.length, 2);
    ok('  段 1 complete=true', r.segments[0].complete === true);
    eq('  段 1 主语/地点', [r.segments[0].cmd.leaderId, r.segments[0].cmd.locId], ['ZHAOYUN_1', 'CAMP_3']);
    ok('  段 2 complete=false', r.segments[1].complete === false);
    eq('  段 2 why=subject-only', r.segments[1].why, 'subject-only');
    eq('  段 2 missing=action', r.segments[1].missing, 'action');
    eq('  段 2 主语仍认出来了', r.segments[1].cmd.leaderId, 'ZHANGFEI_1');
    eq('  段 2 没有动作', r.segments[1].cmd.action, null);
  }
  {
    // 语音：先过 fixHeard（同音纠错链路），再拆段。结巴由 cmdNorm 在段内归一。
    const raw = '赵赵云云去去东东影张飞飞';
    const fixed = U.fixHeard(raw);
    const r = U.parseSegments(fixed);
    ok('语音「赵赵云云…」：multi=true 且 why=bare-tail', r.multi === true && r.why === 'bare-tail', `${fixed} / ${r.why}`);
    eq('  2 段', r.segments.length, 2);
    ok('  段 1 complete=true（"东东影"归一成"东影"，按方向走）', r.segments[0].complete === true, r.segments[0].text);
    eq('  段 1 主语=赵云', r.segments[0].cmd.leaderId, 'ZHAOYUN_1');
    ok('  段 2 complete=false 且 why=subject-only', r.segments[1].complete === false && r.segments[1].why === 'subject-only');
    eq('  段 2 text=张飞', r.segments[1].text, '张飞');
    eq('  段 2 主语=张飞', r.segments[1].cmd.leaderId, 'ZHANGFEI_1');
    console.log('     ' + JSON.stringify(r.segments.map(segView)));
  }
}

// ── 3 语音里听错的将名（赵运→赵云）只影响它自己那一段 ──────────────────────
console.log('\n【3 语音陌生将名：fixHeard 归成赵云后两段都完整】');
{
  const U = runan().sandbox.UNDERSTAND;
  const raw = '赵运去东北营张飞去西营';
  const fixed = U.fixHeard(raw);
  ok('  fixHeard 把「赵运」归成「赵云」', fixed.indexOf('赵云') >= 0 && fixed.indexOf('赵运') < 0, fixed);
  const r = U.parseSegments(fixed);
  ok('  multi=true', r.multi === true, r.why);
  eq('  两段主语', r.segments.map(x => x.cmd.leaderId), ['ZHAOYUN_1', 'ZHANGFEI_1']);
  ok('  两段都 complete', r.segments.every(x => x.complete === true),
    JSON.stringify(r.segments.map(x => x.complete)));
  eq('  两段地点各是各的', r.segments.map(x => x.cmd.locId), ['CAMP_3', 'CAMP_2']);
  // 打字路径不过 fixHeard（170 定的：拼音纠错只走语音链路）——认不出的主语不能当锚点，这句不拆。
  const p = U.parseSegments(raw);
  ok('  打字「赵运…」不拆（认不出的主语不当锚点）', p.multi === false, JSON.stringify(p));
  // 钉住现状而不是钉住理想：整句里只要有别的将名命中，168 的陌生名分支（else-if）就不进，
  //   于是「赵运去东北营」会被吞掉，只回一句"你提到多处"。这是 172 没做弱锚点的已知代价，
  //   不是本轮引入——HEAD 同样如此。留在这里是为了下一轮有人改 168 时能立刻看到它变了。
  const q = U.parse(raw);
  ok('  整句现状：多地名追问、赵运那段被吞（168 的 else-if，HEAD 同款）',
    !!q.clarification_required && /你提到多处/.test(q.assistantQuestion || ''), q.assistantQuestion || '');
}

// ── 4 反例：不该拆的一句都不许拆 ──────────────────────────────────────────
console.log('\n【4 反例：169 追问 / 敌情说明 / 排队，都保持 multi=false】');
{
  const U = runan().sandbox.UNDERSTAND;
  const bad = ['赵云和张飞去北营', '赵云张飞去北桥', '赵云去东北营和张飞去西营'];
  for (const s of bad) {
    const r = U.parseSegments(s);
    ok(`「${s}」multi=false`, r.multi === false && r.segments === null);
    const p = U.parse(s);
    ok(`  仍走 169 追问（一支不动）`, !!p.clarification_required && !p.cmd.action
      && /赵云和张飞都去吗/.test(p.assistantQuestion || ''), p.assistantQuestion || '');
  }
  // 「赵云去东北营和张飞去西营」是已知代价：JOIN_CH 挡住，宁可多问一句也不猜。
  ok('「…和张飞…」被连词守卫挡住，说明理由写在这里',
    U.splitSegments('赵云去东北营和张飞去西营') === null);

  ok('「全军去北桥，敌弓兵队」不切（敌情不是第二道令）',
    U.parseSegments('全军去北桥，敌弓兵队').multi === false && U.splitSegments('全军去北桥，敌弓兵队') === null);
  ok('「张飞先去北营再去北桥」parseSegments 不接（排队归 splitSegments 原路）',
    U.parseSegments('张飞先去北营再去北桥').multi === false);
  eq('  但 splitSegments 仍切两段（连接词那条路没动）',
    U.splitSegments('张飞先去北营再去北桥'), ['张飞先去北营', '去北桥']);
  ok('「全军先去北桥，再放箭」同样不归 parseSegments', U.parseSegments('全军先去北桥，再放箭').multi === false);
  eq('  splitSegments 仍切两段', U.splitSegments('全军先去北桥，再放箭'), ['全军先去北桥', '放箭']);
  ok('单主语命令不拆（「全军去北桥」）',
    U.parseSegments('全军去北桥').multi === false && U.splitSegments('全军去北桥') === null);
  // 172 实修过的一条：敌方本部支的名字也带武将名与兵种词（汝南是"夏侯惇部·枪兵"），
  //   主语表按 subjectWords 会把"夏侯惇"和"枪兵"各认一次 → 被切成「生擒夏侯惇部·｜枪兵」，
  //   第 2 段变成"哪位将军的枪兵"。dropFoeSpans 把落在敌方实体名里的 span 整段剔掉。
  for (const s of ['生擒夏侯惇部·枪兵', '全军攻击夏侯惇部·枪兵']) {
    const r = U.parseSegments(s);
    ok(`「${s}」不拆（敌方单位名不算两个我方主语）`,
      r.multi === false && U.splitSegments(s) === null, JSON.stringify(U.splitSegments(s)));
    const p = U.parse(s);
    ok(`  仍是一条 ATTACK，目标是那支敌军`, p.cmd.action === 'ATTACK' && p.cmd.foeId === 'XIAHOUDUN_1',
      `act=${p.cmd.action} foe=${p.cmd.foeId}`);
  }
}

// ── 5 老图（无 leaders）：一句不变、一句是预期内的变化 ────────────────────
console.log('\n【5 老图 gen1001：splitSegments 与 HEAD 逐字一致；末段裸主语是预期变化】');
{
  const N = oldmap().sandbox.UNDERSTAND, O = headOldmap().sandbox.UNDERSTAND;
  const same = ['一队去东南营地二队去西南营地三队去西侧树林',
    '一队去北营二队去东北营三队去西营',
    '全军去北桥骑兵队去打敌弓兵队'];
  for (const s of same) {
    const a = N.splitSegments(s), b = O.splitSegments(s);
    ok(`splitSegments 逐字一致：${s}`, JSON.stringify(a) === JSON.stringify(b),
      `NEW=${JSON.stringify(a)} HEAD=${JSON.stringify(b)}`);
  }
  // 预期内的变化：末段只有主语，以前整句不切（落到"你提到多处"），现在切 3 段、末段 subject-only。
  const s2 = '一队去东南营地二队去西南营地三队';
  eq('HEAD 对「…三队」不切', O.splitSegments(s2), null);
  eq('当前切 3 段', N.splitSegments(s2).length, 3);
  const r = N.parseSegments(s2);
  // why 的口径：有裸主语末段时 why='bare-tail'（它盖过 units/leaders）——
  //   与工单第 2 类"赵云…张飞"那句的期望一致；"锚点是武将还是部队"此时不进 why。
  ok('当前 parseSegments：3 段、why=bare-tail、末段 subject-only',
    r.multi === true && r.segments.length === 3 && r.why === 'bare-tail'
    && r.segments[2].complete === false && r.segments[2].why === 'subject-only',
    JSON.stringify({ why: r.why, segs: r.segments.map(segView) }));
  eq('  末段主语=#3', r.segments[2].cmd.unitIds, ['#3']);
  eq('  前两段各走各的营地', r.segments.slice(0, 2).map(x => x.cmd.locId), ['CAMP_SE', 'CAMP_SW']);
  // 三段都带去处时仍是三段并行（161 那条路不变）
  const r3 = N.parseSegments('一队去东南营地二队去西南营地三队去西侧树林');
  ok('三段都带去处：3 段全 complete', r3.multi === true && r3.segments.length === 3
    && r3.segments.every(x => x.complete), JSON.stringify(r3.segments.map(x => x.complete)));
}

// ── 6 单段命令：U.parse 与 HEAD 逐字一致（抽 ctx_test 的 20 句）────────────
console.log('\n【6 单段命令逐字不变：汝南图 HEAD vs 当前（20 句，含继承句的前置）】');
{
  // prelude 先跑一遍造上下文，再取目标句。两版跑同一串，逐句比对形状。
  const cases = [
    { pre: [], s: '全军去北桥' },
    { pre: ['全军去北桥'], s: '骑兵队也过去' },
    { pre: ['全军去北桥'], s: '守在那儿' },
    { pre: [], s: '骑兵队攻击敌主将' },
    { pre: ['骑兵队攻击敌主将'], s: '追上他' },
    { pre: ['全军戒备'], s: '继续' },
    { pre: ['全军戒备'], s: '照旧' },
    { pre: ['全军往东推进'], s: '再往东' },
    { pre: [], s: '往北' },
    { pre: ['全军去北桥'], s: '撤销上一条' },
    { pre: [], s: '全军撤退' },
    { pre: [], s: '今天天气怎么样' },
    { pre: [], s: '这个方案我觉得还行' },
    { pre: [], s: '下面我来介绍一下' },
    { pre: [], s: '会议改到下午三点' },
    { pre: [], s: '所有枪兵去南桥' },
    { pre: [], s: '所有弓兵去北桥' },
    { pre: [], s: '骑兵都去南桥' },
    { pre: [], s: '最后那支去南桥' },
    { pre: ['全军去北桥'], s: '不对，是南桥' },
  ];
  const gN = runan(), gO = headRunan();
  const shape = p => JSON.stringify({ a: p.cmd.action || null, u: p.cmd.unitIds || [],
    f: p.cmd.foeId || null, loc: p.cmd.locId || null, dir: p.cmd.dir || null,
    per: p.cmd.retreatKind || null, ask: !!p.clarification_required, off: !!p.offTopic,
    miss: p.missing || null, q: p.assistantQuestion || '',
    un: p.cmd.unsupported || [], tac: (p.cmd.tactics || []).map(t => t.key) });
  for (const c of cases) {
    for (const s of c.pre) { gN.cmd(s); gO.cmd(s); }
    const sn = shape(gN.sandbox.UNDERSTAND.parse(c.s));
    const so = shape(gO.sandbox.UNDERSTAND.parse(c.s));
    ok(`逐字一致：${c.s}`, sn === so, sn === so ? '' : `\n      NEW=${sn}\n      HEAD=${so}`);
  }
}

// ── 7 签名自检：字段集合、单段形状、question 透传 ─────────────────────────
console.log('\n【7 签名自检】');
{
  const U = runan().sandbox.UNDERSTAND;
  const r = U.parseSegments('赵云去东北营张飞去西营');
  const keys = Object.keys(r.segments[0]);
  eq('段对象字段恰为 7 个（i/text/complete/why/missing/cmd/question）',
    keys.slice().sort(), ['cmd', 'complete', 'i', 'missing', 'question', 'text', 'why']);
  eq('顶层字段恰为 multi/why/segments', Object.keys(r).sort(), ['multi', 'segments', 'why']);
  ok('cmd 是完整 cmd 形状（has action/unitIds/locId/unsupported 等键）',
    'action' in r.segments[0].cmd && 'unitIds' in r.segments[0].cmd && 'locId' in r.segments[0].cmd
    && 'unsupported' in r.segments[0].cmd);
  ok('complete 段的 question 是 null', r.segments[0].question === null);
  for (const s of ['全军去北桥', '全军先去北桥，再放箭']) {
    const p = U.parseSegments(s);
    ok(`单段「${s}」→ {multi:false,segments:null}`, p.multi === false && p.segments === null, JSON.stringify(p));
  }
  const o = oldmap().sandbox.UNDERSTAND.parseSegments('一队去东南营地二队去西南营地三队');
  const q = o.segments[2].question;
  ok('不完整段带回段内追问原文（question 透传，不限文案）',
    typeof q === 'string' && q.length > 0, String(q).slice(0, 40));
}

// ── 8 c 组：c 层消费 parseSegments（真实汝南图 cmd 提交＋步进）──────────────
console.log('\n【8 c 组：逐段执行／逐段回执／逐段追问／意图与记录器】');
{
  const posOf = (g, u) => g.SIM.renderPos ? g.SIM.renderPos(u) : { x: u.cx, y: u.cy };
  const mk = () => {
    const g = boot({ world: M.world() });
    const echo = () => String(g.ids.cmdEcho.textContent || '').replace(/\n/g, ' | ');
    return { g, echo };
  };
  const say = (g, s, sec) => { g.cmd(s); g.step(sec === undefined ? 0.2 : sec); const l = g.CMD.getLog(); return l[l.length - 1] || {}; };
  const ordered = g => g.SIM.units.filter(u => u.order).map(u => u.id);
  const grp = id => id.split('_')[0];
  const pending = g => !!(g.sandbox.__textcmd && g.sandbox.__textcmd.pending());

  // 8.1 主语不同的两段：并行执行、逐段回执带主语、意图逐段收集
  for (const [s, tag] of [['赵云去东北营张飞去西营', '无标点'], ['赵云去东北营，张飞去西营', '带标点']]) {
    const { g, echo } = mk();
    const before = g.SIM.units.map(u => { const p = posOf(g, u); return { id: u.id, x: p.x, y: p.y }; });
    const r = say(g, s, 1);
    const ord = ordered(g);
    const moved = g.SIM.units.filter((u, i) => {
      const p = posOf(g, u);
      return Math.abs(p.x - before[i].x) + Math.abs(p.y - before[i].y) > 0.2;
    }).map(u => u.id);
    ok(`${tag}：两段都成功 → EXECUTED`, r.status === 'EXECUTED', r.status);
    ok(`${tag}：赵云3支+张飞3支受令、主将组一支不动`,
      ord.length === 6 && ord.filter(x => grp(x) === 'ZHAOYUN').length === 3
        && ord.filter(x => grp(x) === 'ZHANGFEI').length === 3 && ord.every(x => grp(x) !== 'GUANYU'),
      ord.join(','));
    ok(`${tag}：步进后六支都真的动了`, moved.length === 6, '位移=' + moved.length);
    ok(`${tag}：逐段回执带主语（赵云部…；张飞部…）`,
      /赵云部前往东北营/.test(echo()) && /张飞部前往西营/.test(echo())
        && /赵云部前往东北营；张飞部前往西营/.test(echo()), echo().slice(-90));
    ok(`${tag}：并行不排队`, g.CMD.queueInfo() === null, JSON.stringify(g.CMD.queueInfo()));
    ok(`${tag}：entry.intent 仍是第一段（赵云→东北营）`,
      !!r.intent && r.intent.act === 'MOVE' && !!r.intent.at && r.intent.at.id === 'CAMP_3'
        && r.intent.ids.length === 3 && r.intent.ids.every(x => grp(x) === 'ZHAOYUN'), JSON.stringify(r.intent));
    ok(`${tag}：entry.intents 两段各一条（张飞→西营）`,
      Array.isArray(r.intents) && r.intents.length === 2 && !!r.intents[1].at
        && r.intents[1].at.id === 'CAMP_2' && r.intents[1].ids.length === 3
        && r.intents[1].ids.every(x => grp(x) === 'ZHANGFEI'),
      JSON.stringify(r.intents && r.intents.map(x => x.at && x.at.id)));
    ok(`${tag}：entry.segments 两段都 complete 且 EXECUTED`,
      Array.isArray(r.segments) && r.segments.length === 2
        && r.segments.every(x => x.complete === true && x.status === 'EXECUTED'),
      JSON.stringify(r.segments && r.segments.map(x => [x.text, x.complete, x.status])));
    ok(`${tag}：interp 带主语分号`, /赵云部前往东北营；张飞部前往西营/.test(r.interp || ''), r.interp);
  }

  // 8.2 末段只有主语（complete:false）：不下发、单独追问「张飞要做什么？」、挂进 cmdClarify
  {
    const { g, echo } = mk();
    const r = say(g, '赵云去东北营张飞');
    ok('末段裸主语：有段不完整 → PARTIAL', r.status === 'PARTIAL', r.status);
    ok('  前段照常执行（赵云3支 MOVE），末段不下发（张飞组不动）',
      ordered(g).length === 3 && ordered(g).every(x => grp(x) === 'ZHAOYUN'),
      ordered(g).join(','));
    ok('  单独追问「张飞要做什么？」并挂进 cmdClarify',
      /张飞要做什么？/.test(echo()) && pending(g) === true, echo().slice(-70) + ' pending=' + pending(g));
    ok('  entry.intent=第一段、entry.intents 只收执行段',
      !!r.intent && r.intent.at && r.intent.at.id === 'CAMP_3'
        && Array.isArray(r.intents) && r.intents.length === 1, JSON.stringify(r.intents && r.intents.length));
    ok('  entry.segments 记下末段 complete=false / SKIPPED / 追问原文',
      Array.isArray(r.segments) && r.segments.length === 2 && r.segments[1].complete === false
        && r.segments[1].why === 'subject-only' && r.segments[1].status === 'SKIPPED'
        && r.segments[1].question === '张飞要做什么？', JSON.stringify(r.segments && r.segments[1]));
    const r2 = say(g, '去西营', 0.5);
    ok('  答「去西营」→ 张飞部3支 MOVE 西营、追问收口',
      r2.status === 'EXECUTED' && pending(g) === false
        && ordered(g).filter(x => grp(x) === 'ZHANGFEI').length === 3
        && /张飞部前往西营/.test(echo()),
      r2.status + ' 受令=' + ordered(g).join(','));
  }

  // 8.3 段内追问原文透传（seg.question）：缺地点段不下发、用 b 的追问、答完补齐
  {
    const { g, echo } = mk();
    const r = say(g, '赵云去东北营张飞往西过桥');
    ok('段内追问：前段执行、缺地点段不完整 → PARTIAL', r.status === 'PARTIAL', r.status);
    ok('  追问原文用 seg.question（画面里没有桥…）',
      /画面里没有桥/.test(echo()) && /要哪一处/.test(echo()) && pending(g) === true, echo().slice(-90));
    ok('  缺地点段记 missing=location / SKIPPED / question 非空',
      r.segments && r.segments[1].complete === false && r.segments[1].missing === 'location'
        && r.segments[1].status === 'SKIPPED' && typeof r.segments[1].question === 'string',
      JSON.stringify(r.segments && r.segments[1]));
    ok('  缺地点段未下发（张飞组不动）', ordered(g).every(x => grp(x) === 'ZHAOYUN'), ordered(g).join(','));
    const r2 = say(g, '西北桥', 0.5);
    ok('  答「西北桥」→ 张飞部3支 MOVE 西北桥、追问收口',
      r2.status === 'EXECUTED' && pending(g) === false
        && ordered(g).filter(x => grp(x) === 'ZHANGFEI').length === 3
        && /张飞部前往西北桥/.test(echo()), r2.status + ' 回执=' + echo().slice(-60));
  }

  // 8.4 169c 主将组剔除逐段生效
  {
    const { g, echo } = mk();
    const r = say(g, '关羽去东北营张飞去西营');
    ok('169c 逐段：主将组段 FAILED、副将段照常执行 → PARTIAL', r.status === 'PARTIAL', r.status);
    ok('  主将组 GUANYU_1/2/3 一支不动', ordered(g).length === 3
      && ordered(g).every(x => grp(x) === 'ZHANGFEI'), ordered(g).join(','));
    ok('  回执说明主将队只能手动控制 + 张飞段带主语',
      /主将队只能鼠标手动控制/.test(echo()) && /张飞部前往西营/.test(echo()), echo().slice(-120));
    ok('  segments 逐段状态：第1段 FAILED、第2段 EXECUTED',
      r.segments && r.segments[0].status === 'FAILED' && r.segments[1].status === 'EXECUTED',
      JSON.stringify(r.segments && r.segments.map(x => x.status)));
  }
  {
    const { g, echo } = mk();
    const r = say(g, '关羽去东北营关羽撤退');
    ok('0 段执行成功 → FAILED（两段都是主将组）', r.status === 'FAILED', r.status);
    ok('  一支不动、intents 空数组、segments 两段都 FAILED',
      ordered(g).length === 0 && Array.isArray(r.intents) && r.intents.length === 0
        && r.segments.length === 2 && r.segments.every(x => x.status === 'FAILED'),
      'ordered=' + ordered(g).length + ' intents=' + (r.intents && r.intents.length));
  }

  // 8.5 171 撤退追问逐段生效
  {
    const { g, echo } = mk();
    const r = say(g, '张飞撤退赵云去东北营');
    ok('171 逐段：撤退段与移动段各走各的 → EXECUTED', r.status === 'EXECUTED', r.status);
    ok('  张飞部3支 RETREAT、赵云部3支 MOVE、主将组不动',
      ordered(g).filter(x => grp(x) === 'ZHANGFEI').length === 3
        && ordered(g).filter(x => grp(x) === 'ZHAOYUN').length === 3
        && ordered(g).every(x => grp(x) !== 'GUANYU'), ordered(g).join(','));
    ok('  逐段回执带主语（张飞部撤退；赵云部前往东北营）',
      /张飞部撤退；赵云部前往东北营/.test(echo()), echo().slice(-70));
  }
  {
    // 张飞部溃散后只剩「张飞撤退」这一段：逐段下发时 171 撤退追问照样拦在段内，不落全军
    const { g, echo } = mk();
    for (const u of g.SIM.units) if (u.group === 'ZHANGFEI') u.isRouted = true;
    const r = say(g, '赵云去东北营张飞撤退');
    ok('171 逐段：无可用主语撤退段追问「哪位将军撤？」→ PARTIAL',
      r.status === 'PARTIAL' && /哪位将军撤/.test(echo()) && pending(g) === true,
      r.status + ' 回执=' + echo().slice(-80));
    ok('  只动赵云部3支、撤退段没有落到全军',
      ordered(g).length === 3 && ordered(g).every(x => grp(x) === 'ZHAOYUN'), ordered(g).join(','));
  }

  // 8.6 171 整句兜底加 !r.multi：multi:false 的「先…再…」仍走排队
  {
    const { g, echo } = mk();
    const r = say(g, '张飞先去北营再去北桥');
    ok('「张飞先去北营再去北桥」仍走 splitSegments 排队（不是 multi 并行）',
      r.status === 'EXECUTED' && g.CMD.queueInfo() !== null && g.CMD.queueInfo().steps === 2,
      JSON.stringify(g.CMD.queueInfo()));
    ok('  第一段张飞部3支受令、回执说排队',
      ordered(g).length === 3 && ordered(g).every(x => grp(x) === 'ZHANGFEI') && /排队/.test(echo()),
      echo().slice(-70));
  }

  // 8.7 记录器两条：b 条带 multi/segments；out 条带 intent/intents/segments
  {
    const g = boot({ world: M.world() });
    const recs = [];
    g.CMD.wire({ sim: g.SIM, ui: g.UI, rec: (phase, payload) => recs.push({ phase, payload }) });
    g.cmd('赵云去东北营张飞去西营'); g.step(0.2);
    const bRec = recs.filter(x => x.phase === 'b').pop();
    const outRec = recs.filter(x => x.phase === 'out').pop();
    ok('记录器 b 条：chain.multi=true 且 segments 两段（text/complete）',
      !!bRec && bRec.payload && bRec.payload.chain && bRec.payload.chain.multi === true
        && Array.isArray(bRec.payload.chain.segments) && bRec.payload.chain.segments.length === 2
        && bRec.payload.chain.segments.every(x => typeof x.text === 'string' && x.complete === true),
      JSON.stringify(bRec && bRec.payload && bRec.payload.chain && Object.keys(bRec.payload.chain)));
    ok('记录器 out 条：intent=第一段、intents 两条、segments 两段',
      !!outRec && outRec.payload && !!outRec.payload.intent
        && Array.isArray(outRec.payload.intents) && outRec.payload.intents.length === 2
        && Array.isArray(outRec.payload.segments) && outRec.payload.segments.length === 2
        && outRec.payload.intent === outRec.payload.intents[0],
      JSON.stringify(outRec && outRec.payload && { i: outRec.payload.intents && outRec.payload.intents.length,
        s: outRec.payload.segments && outRec.payload.segments.length }));
  }
}

console.log(`\n总计 ${pass + fail} 项：通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);
