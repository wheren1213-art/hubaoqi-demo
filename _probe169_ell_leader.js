/* b 线 169 判据探针：省略还原的"点名"判据认武将名（修「张飞」落到赵云部）
 * 跑：node cold_age_demo/_probe169_ell_leader.js
 *
 * 判据：
 *  a 原样重放 B 序列（真实汝南图，cmd 提交 + step 5）：首句多将追问且一支不动；
 *    后三句 leaderId=ZHANGFEI_1、展开张飞部 3 支；任何一句的 raw 都不被拼上部队前缀。
 *  b 先「赵云去东北营」让 focus=赵云部，再发 8 类省略分支句，点武将都不补主语、落张飞部。
 *  c 武将图上不点名的省略句照旧补主语：赵云去北桥→守住；停止→继续打。
 *  d 一句点两将→追问、一支不动；「张飞跟着赵云」不算双主语。
 *  e 老图（无 leaders）：ctx_test 的省略句与 HEAD 逐字一致（git show HEAD 内联读取，不落文件）。
 *  f 169b 剩余分支：⑥占下来 / ⑤零形式 / ②b 序数点武将都不落赵云部；
 *    ④地点继承 / ⑦承接换主语是 spans.length 正向闸，空则跳过、不会误补，HEAD 与 NEW 逐字同。
 */
const path = require('path');
const fs = require('fs');
const vm = require('vm');
const cp = require('child_process');
const ROOT = path.join(__dirname, '..');
require(path.join(ROOT, 'cold_age_demo', 'map_runan.js'));
const M = globalThis.MAP_RUNAN;
const { boot } = require(path.join(ROOT, '.workbuddy', 'load_demo.js'));
// 基线固定为 169（979ac68）：本探针 A/B 对照的是 169 → 169b 的修正。
// 合入 main 后 HEAD 已是 169b，若用 HEAD 当旧基线会拿新代码比新代码，f 组三条断言必红。
const BASE169 = '979ac68';

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + '\n       got  ' + g + '\n       want ' + w); }
};
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + '  ' + (detail || '')); }
};
const pos = g => u => g.SIM.renderPos ? g.SIM.renderPos(u) : { x: u.cx, y: u.cy };
// 一句 cmd 提交 + step 5 秒：回执、受令、位移
function emit(g, s) {
  const before = g.SIM.units.map(u => { const p = pos(g)(u); return { id: u.id, x: p.x, y: p.y }; });
  const echo = g.cmd(s);
  const err = g.step(5);
  const ordered = g.SIM.units.filter(u => u.order).map(u => u.id);
  const moved = g.SIM.units.filter((u, i) => {
    const p = pos(g)(u);
    return Math.abs(p.x - before[i].x) + Math.abs(p.y - before[i].y) > 0.3;
  }).map(u => u.id);
  return { echo: String(echo || ''), ordered, moved, err: err ? String(err) : null };
}

// ── a 原样重放 B 序列 ───────────────────────────────────────────────────
console.log('\n【a 原样重放 B 序列 · 真实汝南图 cmd 提交 + step 5】');
{
  const g = boot({ world: M.world() });
  const U = g.sandbox.UNDERSTAND;
  // 172 起：这句被 b 的 parseSegments 拆成「赵云去东影」+「张飞」——前段照常执行、末段裸主语
  //   单独追问「张飞要做什么？」，不再整句落 169 双将追问。U.parse 的形状断言见下一行（未变）。
  const r0 = emit(g, '赵赵云云去去东东影张飞飞');
  ok('首句逐段：赵云段执行、张飞段追问', /赵云部向东推进/.test(r0.echo) && /张飞要做什么/.test(r0.echo),
    r0.echo.replace(/\n/g, '|'));
  ok('首句只动赵云部3支、张飞部不动',
    r0.ordered.length === 3 && r0.ordered.every(id => id.startsWith('ZHAOYUN_')) && r0.moved.length === 3,
    '受令=' + r0.ordered.join(',') + ' 位移=' + r0.moved.length);
  // b 层的 leaderId / unitIds 形状（不受 CTX 影响，直接验）
  const p0 = U.parse('赵赵云云去去东东影张飞飞');
  eq('首句 leaderId 空 + unitIds 空 + 追问', [p0.cmd.leaderId || null, p0.cmd.unitIds, !!p0.clarification_required], [null, [], true]);
  // 中间句「双川翡翠去去北营」是全军令（双川翡翠=地名错字纠正），不是判据；照原样发。
  emit(g, '双川翡翠去去北营');
  // 后三句：每句 leaderId=ZHANGFEI_1；回执里的命令主语是张飞部（raw 没被拼上部队前缀）。
  //   受令支数用**独立 boot + 注入 focus**测：原序列里前一句全军令的 order 会累积，
  //   拿它判"只动 3 支"是探针错，不是功能错。
  const seq = [['张飞去北营', '张飞部前往北营'], ['张飞跟我走', '张飞部向主将靠拢'], ['张飞去北桥', '张飞部前往西北桥']];
  const focusView = {
    focus: { id: 'f1', units: ['ZHAOYUN_1', 'ZHAOYUN_2', 'ZHAOYUN_3'],
      dest: { type: 'place', id: 'CAMP_3' }, kind: 'MOVE', phase: 'active' },
    taskings: [{ id: 'f1', units: ['ZHAOYUN_1', 'ZHAOYUN_2', 'ZHAOYUN_3'],
      dest: { type: 'place', id: 'CAMP_3' }, kind: 'MOVE', phase: 'active' }],
  };
  for (const [s, wantText] of seq) {
    const p = U.parse(s);
    eq(s + ' leaderId=ZHANGFEI_1 且 unitIds 空', [p.cmd.leaderId || null, p.cmd.unitIds], ['ZHANGFEI_1', []]);
    const r = emit(g, s);
    // raw 不被拼上"赵云部·"前缀：本句回执的命令文本从"张飞部"起。
    ok(s + ' raw 无赵云部前缀', r.echo.indexOf(wantText) >= 0 && !/得令。赵云部/.test(r.echo.slice(r.echo.lastIndexOf(wantText) - 80)),
      r.echo.split('\n').slice(-2).join('|'));
    // 独立 boot：不发全军令，直接注入 focus，验证本句只让张飞部 3 支受令。
    const g2 = boot({ world: M.world() });
    g2.sandbox.UNDERSTAND.wireCtx(() => focusView);
    const e2 = g2.cmd(s); g2.step(5);
    const ord2 = g2.SIM.units.filter(u => u.order).map(u => u.id);
    ok(s + ' 展开张飞部3支受令', ord2.length === 3 && ord2.every(id => id.startsWith('ZHANGFEI_')),
      '受令=' + ord2.join(','));
  }
}

// ── b 8 类省略分支：点武将都不补主语、落张飞部 ──────────────────────────
console.log('\n【b 8 类省略分支 · focus=赵云部，点张飞都不补主语落张飞部】');
{
  const g = boot({ world: M.world() });
  const U = g.sandbox.UNDERSTAND;
  emit(g, '赵云去东北营');   // 建立 CTX.focus=赵云部（cmd 提交驱动，非直接 parse）
  // 8 类分支：②那儿 / ⑧缺主语 / ③代词宾语 / ③b代词主语 / ⑦承接 / ④地点继承 / ①续令 / ⑤零形式
  const cases = [
    '张飞去那儿',   // ② 指示代词
    '张飞守住',     // ⑧ 缺主语
    '张飞打他们',   // ③ 代词宾语
    '张飞射',       // ③b 代词主语（自带主语=弓兵口径）
    '张飞照样去',   // ⑦ 承接换主语
    '张飞也跟着去', // ④ 地点继承（followish）
    '张飞停止',     // ① 续令族
    '张飞往前',     // ⑤ 零形式族（带方位动作）
  ];
  for (const s of cases) {
    const p = U.parse(s);
    eq('不补主语落张飞部：' + s,
      [p.cmd.leaderId || null, p.cmd.unitIds, !!p.clarification_required, p.cmd.action || null],
      ['ZHANGFEI_1', [], false, p.cmd.action]);
  }
}

// ── c 不点名的省略句照旧补主语 ──────────────────────────────────────────
console.log('\n【c 武将图不点名省略句照旧补主语】');
{
  const g = boot({ world: M.world() });
  const r1 = emit(g, '赵云去北桥');
  ok('c 赵云去北桥 赵云部3支出发', r1.moved.length === 3 && r1.moved.every(id => id.startsWith('ZHAOYUN_')), r1.moved.join(','));
  // 「守住」落到赵云部（回执含赵云部 + 无新命令被别的部队抢走）
  const r2 = emit(g, '守住');
  ok('c 守住 赵云部受令（补主语照旧）', /赵云部/.test(r2.echo), r2.echo.replace(/\n/g, '|'));
  // 停止 → 继续打 照旧
  const r3 = emit(g, '停止');
  const r4 = emit(g, '继续打');
  ok('c 停止→继续打 仍是赵云部口径', /赵云部停止/.test(r3.echo) && /赵云部/.test(r4.echo),
    (r3.echo + ' || ' + r4.echo).replace(/\n/g, '|'));
}

// ── d 多将追问 / 宾语里的将不算 ─────────────────────────────────────────
console.log('\n【d 多将追问 + 宾语排除】');
{
  const g = boot({ world: M.world() });
  const U = g.sandbox.UNDERSTAND;
  for (const s of ['赵云和张飞去北营', '张飞赵云去北桥']) {
    const r = emit(g, s);
    const p = U.parse(s);
    ok(s + ' 追问且一支不动', /都去吗/.test(r.echo) && /只派其中一位/.test(r.echo)
      && r.ordered.length === 0 && r.moved.length === 0,
      'echo=' + r.echo.replace(/\n/g, '|') + ' 受令=' + r.ordered.length);
    eq(s + ' 形状', [p.cmd.multiLeaders, p.cmd.leaderId || null, p.cmd.unitIds, !!p.clarification_required],
      [s.startsWith('赵云') ? ['赵云', '张飞'] : ['张飞', '赵云'], null, [], true]);
  }
  for (const s of ['张飞跟着赵云', '全军跟着张飞']) {
    const p = U.parse(s);
    ok(s + ' 不算双主语', !p.cmd.multiLeaders && !!p.cmd.leaderId && !p.clarification_required,
      JSON.stringify({ multi: p.cmd.multiLeaders, leader: p.cmd.leaderId, ask: p.clarification_required }));
  }
}

// ── f 169b 剩余分支认武将名（⑥/⑤/②b 修；④⑦ 正向闸照旧）─────────────────
console.log('\n【f 169b 剩余分支 · focus=赵云部，点张飞不落 ZHAOYUN_*】');
{
  const g = boot({ world: M.world() });
  const U = g.sandbox.UNDERSTAND;
  const reg = JSON.parse(JSON.stringify(U.registry()));
  const view = {
    focus: { id: 'f1', units: ['ZHAOYUN_1', 'ZHAOYUN_2', 'ZHAOYUN_3'],
      dest: { type: 'place', id: 'CAMP_3' }, kind: 'MOVE', phase: 'active' },
    taskings: [{ id: 'f1', units: ['ZHAOYUN_1', 'ZHAOYUN_2', 'ZHAOYUN_3'],
      dest: { type: 'place', id: 'CAMP_3' }, kind: 'MOVE', phase: 'active' }],
  };
  U.wireCtx(() => view);
  // 对照基准统一用 BASE169（=979ac68，含 169 不含 169b）：与 NEW 同 registry、同 ctx，逐字对照。
  function loadHead() {
    const sb = { console }; sb.globalThis = sb; vm.createContext(sb);
    for (const f of ['pinyin.js', 'soundfix.js'])
      vm.runInContext(fs.readFileSync(path.join(ROOT, 'cold_age_demo', f), 'utf8'), sb, { filename: f });
    const code = cp.execSync(`git show ${BASE169}:cold_age_demo/understand.js`, { cwd: ROOT, encoding: 'utf8' });
    vm.runInContext(code, sb, { filename: 'understand.js' });
    return sb.UNDERSTAND;
  }
  const Uo = loadHead(); Uo.initRegistry(JSON.parse(JSON.stringify(reg))); Uo.wireCtx(() => view);
  const shape = r => [r.cmd.leaderId || null, r.cmd.action || null, r.cmd.locId || null, !!r.clarification_required];
  // ⑥ 占下来
  eq('⑥ 张飞占下来 落张飞部+继承地点', shape(U.parse('张飞占下来')), ['ZHANGFEI_1', 'CAPTURE', 'CAMP_3', false]);
  eq('⑥ 张飞占下来 HEAD 落赵云部', shape(Uo.parse('张飞占下来')), ['ZHAOYUN_1', 'CAPTURE', 'CAMP_3', false]);
  eq('⑥ 不点名 占下来 照旧补赵云部', shape(U.parse('占下来')), shape(Uo.parse('占下来')));
  // ⑤ 零形式
  eq('⑤ 张飞再往东 落张飞部+MOVE', shape(U.parse('张飞再往东')), ['ZHANGFEI_1', 'MOVE', null, false]);
  eq('⑤ 张飞再往东 HEAD 静默无动作', shape(Uo.parse('张飞再往东')), [null, null, null, false]);
  eq('⑤ 不点名 再往东 照旧补赵云部', shape(U.parse('再往东')), ['ZHAOYUN_1', 'MOVE', null, false]);
  eq('⑤ 多将纯方位句追问', shape(U.parse('张飞赵云再往东')), [null, null, null, true]);
  // ②b 序数（会走错的一处：判据换 subjectWords）
  eq('②b 张飞最后那支去北桥 落张飞部', shape(U.parse('张飞最后那支去北桥')), ['ZHANGFEI_1', 'MOVE', 'BRIDGE_1', false]);
  ok('②b HEAD 误抢序数（追问或落赵云部）',
    !!Uo.parse('张飞最后那支去北桥').clarification_required || Uo.parse('张飞最后那支去北桥').cmd.leaderId === 'ZHAOYUN_1',
    JSON.stringify(shape(Uo.parse('张飞最后那支去北桥'))));
  eq('②b 张飞第一支去北桥 落张飞部', shape(U.parse('张飞第一支去北桥')), ['ZHANGFEI_1', 'MOVE', 'BRIDGE_1', false]);
  // ④⑦ 正向闸：spans 空只跳过本分支、不误补；HEAD 与 NEW 逐字相同（不改的理由）
  for (const s of ['张飞也过去', '张飞照样去', '张飞继续']) {
    eq('④⑦ 正向闸不误补 ' + s, U.parse(s).cmd.leaderId || null, Uo.parse(s).cmd.leaderId || null);
    eq('④⑦ HEAD 与 NEW 形状同 ' + s,
      [U.parse(s).cmd.action || null, !!U.clarification_required],
      [Uo.parse(s).cmd.action || null, !!Uo.clarification_required]);
  }
  // 端到端：cmd 提交 + step 5，受令的没有一支是赵云部。
  //   注：纯方位句「再往东」在 cmd 入口被 isOffTopic 拦下（老图同一 behavior），
  //   工单判据是"不落 ZHAOYUN_*"，不是"必须受令"，所以只验不落赵云部。
  for (const s of ['张飞占下来', '张飞再往东', '张飞最后那支去北桥']) {
    const g2 = boot({ world: M.world() });
    g2.sandbox.UNDERSTAND.wireCtx(() => view);
    g2.cmd(s); g2.step(5);
    const ord = g2.SIM.units.filter(u => u.order).map(u => u.id);
    ok('e2e ' + s + ' 不落赵云部', ord.every(id => !id.startsWith('ZHAOYUN_')),
      '受令=' + ord.join(','));
  }
}

// ── e 老图无 leaders：ctx_test 省略句与 HEAD 逐字一致 ────────────────────
console.log('\n【e 老图无 leaders · 省略句与 HEAD 逐字一致】');
{
  function loadU(code) {
    const sb = { console }; sb.globalThis = sb; vm.createContext(sb);
    for (const f of ['pinyin.js', 'soundfix.js'])
      vm.runInContext(fs.readFileSync(path.join(ROOT, 'cold_age_demo', f), 'utf8'), sb, { filename: f });
    vm.runInContext(code, sb, { filename: 'understand.js' });
    return sb.UNDERSTAND;
  }
  const oldCode = cp.execSync(`git show ${BASE169}:cold_age_demo/understand.js`, { cwd: ROOT, encoding: 'utf8' });
  const Uo = loadU(oldCode);
  const Un = loadU(fs.readFileSync(path.join(ROOT, 'cold_age_demo', 'understand.js'), 'utf8'));
  // 老图注册表：无 leaders，沿用 168 的老图形状
  const oldUnits = { units: [
    { id: 'INF', name: '主将队', role: 'commander' },
    { id: 'ARC', name: '弓兵队', type: '弓兵' },
    { id: 'CAV', name: '骑兵队', type: '骑兵' },
    { id: 'INF2', name: '枪兵队乙', type: '枪兵' },
  ], enemies: [], landmarks: [], leaders: [] };
  Uo.initRegistry(JSON.parse(JSON.stringify(oldUnits)));
  Un.initRegistry(JSON.parse(JSON.stringify(oldUnits)));
  // 省略句的 ctx view：focus=骑兵队，最近去过北桥（与 ctx_test 同型）
  const view = {
    focus: { id: 'f1', units: ['CAV'], dest: { type: 'place', id: 'BR_N' }, kind: 'MOVE', phase: 'active' },
    taskings: [{ id: 'f1', units: ['CAV'], dest: { type: 'place', id: 'BR_N' }, kind: 'MOVE', phase: 'active' }],
  };
  for (const UU of [Uo, Un]) UU.wireCtx(() => view);
  const ellCases = ['继续', '守在那儿', '骑兵队也过去', '再往东', '他们去北桥', '追上他', '守住', '弓兵队继续', '最后那支去南桥'];
  const shape = r => ({ action: r.cmd.action || null, u: (r.cmd.unitIds || []).join(','),
    ask: !!r.clarification_required, q: r.assistantQuestion || '', missing: r.missing || null });
  for (const s of ellCases) {
    eq('老图逐字一致：' + s, shape(Un.parse(s)), shape(Uo.parse(s)));
  }
}

console.log('\n== 通过 ' + pass + ' / 失败 ' + fail + ' ==');
process.exit(fail ? 1 : 0);
