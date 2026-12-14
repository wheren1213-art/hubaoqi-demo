/* b 线 170 判据探针：语音转写容错（同音纠错 / 叠字归一 / 说法覆盖 / 缺动作默认 MOVE / 口水前缀）
 * 跑：node cold_age_demo/_probe170_voicefault.js
 *
 * 每句都走真实汝南图：cmd 提交 + step 5 秒，核对回执文本、受令部队、位移。
 * 每项正例、反例各 ≥3 句。老图（无 leaders）用 git show HEAD 内联读 understand.js，
 * 与当前版逐字对照若干句——老图行为必须一字不变。
 */
const path = require('path');
const fs = require('fs');
const vm = require('vm');
const cp = require('child_process');
const ROOT = path.join(__dirname, '..');
require(path.join(ROOT, 'cold_age_demo', 'map_runan.js'));
const M = globalThis.MAP_RUNAN;
const { boot } = require(path.join(ROOT, '.workbuddy', 'load_demo.js'));

let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + '  ' + (detail || '')); }
};
const pos = g => u => g.SIM.renderPos ? g.SIM.renderPos(u) : { x: u.cx, y: u.cy };
// 一句 cmd 提交 + step 5 秒：回执、受令、位移、parse 结构
function emit(g, s) {
  const before = g.SIM.units.map(u => { const p = pos(g)(u); return { id: u.id, x: p.x, y: p.y }; });
  const echo = String(g.cmd(s) || '');
  g.step(5);
  const ordered = g.SIM.units.filter(u => u.order).map(u => u.id);
  const moved = g.SIM.units.filter((u, i) => {
    const p = pos(g)(u);
    return Math.abs(p.x - before[i].x) + Math.abs(p.y - before[i].y) > 0.3;
  }).map(u => u.id);
  return { echo, ordered, moved };
}
const fresh = () => boot({ world: M.world() });
// 受令集合是否恰好是某将的 3 支
const isGroup = (ids, prefix) => ids.length === 3 && ids.every(id => id.startsWith(prefix));

// ── 1 同音纠错 ────────────────────────────────────────────────────────
console.log('\n【1 同音纠错：靠楼/车退·求退·球退/乙队·对于/七骑兵·齐步骑】');
{
  const U = fresh().sandbox.UNDERSTAND;
  // 正例：纠后是词表词，端到端受令正确
  const posCases = [
    ['全军靠楼', 'RALLY'],
    ['全军车退', 'RETREAT'],
    ['全军求退', 'RETREAT'],
    ['全军球退', 'RETREAT'],
    ['张飞车退', 'RETREAT'],
  ];
  for (const [s, act] of posCases) {
    const r = U.parse(s);
    ok(`正 ${s} → ${act}`, r.cmd.action === act, `act=${r.cmd.action}`);
    const norm = U.cmdNorm(s);
    ok(`正 ${s} 纠字`, norm !== s, `norm=${norm}`);
  }
  // 「靠楼→靠拢」端到端：光杆靠拢无地点一律追问（既有行为，与纠错无关），
  //   所以正例用带锚点的「张飞靠楼主将」——纠字后应成 FOLLOW 并受令。
  {
    const g = fresh(); const U = g.sandbox.UNDERSTAND;
    ok('正 靠楼主将 纠成靠拢', U.cmdNorm('张飞靠楼主将') === '张飞靠拢主将',
      U.cmdNorm('张飞靠楼主将'));
    const r = emit(g, '张飞向我靠楼');
    ok('正 张飞向我靠楼 端到端 FOLLOW', isGroup(r.ordered, 'ZHANGFEI_'),
      'ord=' + r.ordered.join(',') + ' echo=' + r.echo.replace(/\n/g, '|'));
  }
  // 「七骑兵/齐步骑→骑兵」：纠成兵种词后不静默开走全军（追问哪位将军）
  for (const s of ['七骑兵去北桥', '齐步骑去北桥']) {
    const r = U.parse(s);
    ok(`正 ${s} 纠成骑兵`, U.cmdNorm(s) === '骑兵去北桥' && r.clarification_required,
      `norm=${U.cmdNorm(s)} ask=${r.clarification_required}`);
  }
  // 「对于/乙队（主语位置）→一队」：新图上一队是序号主语，落到"请点将军的名字"追问
  for (const s of ['对于去北营', '乙队去北营']) {
    const r = U.parse(s);
    ok(`正 ${s} 纠成序号且不静默全军`, U.cmdNorm(s) === '一队去北营' && r.clarification_required
      && r.cmd.unitIds.length === 0, `ask=${r.clarification_required} u=${JSON.stringify(r.cmd.unitIds)}`);
  }
  // 反例：日常话里的「对于/乙」不许纠，不得编成军令
  const negCases = ['对于这件事我们去北营', '对于这个问题我说明一下', '乙方的队伍在那边', '这件事我来决定'];
  for (const s of negCases) {
    ok(`反 ${s} 不纠`, U.cmdNorm(s) === s, `norm=${U.cmdNorm(s)}`);
  }
}

// ── 2 叠字归一 ───────────────────────────────────────────────────────
console.log('\n【2 叠字归一：赵赵云云/去去/来来/撤退撤退退/二二队】');
{
  const U = fresh().sandbox.UNDERSTAND;
  const posCases = [
    ['赵赵云云去北营', '赵云去北营'],
    ['张飞飞去北营', '张飞去北营'],
    ['二二队去北营', '二队去北营'],
  ];
  for (const [s, want] of posCases) {
    ok(`正 ${s} → ${want}`, U.cmdNorm(s) === want, `norm=${U.cmdNorm(s)}`);
  }
  // 「去去/来来/撤退撤退退」：叠字压掉后动作与主语都认出
  {
    const r = U.parse('张飞飞去去北营');
    ok('正 张飞飞去去北营 → 张飞部 MOVE', r.cmd.action === 'MOVE' && r.cmd.leaderId === 'ZHANGFEI_1',
      JSON.stringify({ a: r.cmd.action, l: r.cmd.leaderId }));
    const r2 = U.parse('撤退撤退退');
    ok('正 撤退撤退退 → RETREAT', r2.cmd.action === 'RETREAT', 'act=' + r2.cmd.action);
    const r3 = U.parse('全军来来我这');
    ok('正 全军来来我这 → FOLLOW', r3.cmd.action === 'FOLLOW', 'act=' + r3.cmd.action);
  }
  // 端到端：叠字句受令到将
  {
    const g = fresh(); const r = emit(g, '张飞飞去去北营');
    ok('正 叠字端到端张飞部受令', isGroup(r.ordered, 'ZHANGFEI_'), 'ord=' + r.ordered.join(','));
  }
  // 反例：正常叠词、含叠字的词不许被压短
  for (const s of ['慢慢走', '渐渐推进', '刚刚到']) {
    ok(`反 ${s} 叠词不压`, U.cmdNorm(s) === s, `norm=${U.cmdNorm(s)}`);
  }
}

// ── 3 说法覆盖 ───────────────────────────────────────────────────────
console.log('\n【3 说法覆盖：向我靠/来我这/退后/武将名带队·部】');
{
  // 正例：四句端到端受令
  const cases = [
    ['张飞向我靠', 'ZHANGFEI_', 'FOLLOW'],
    ['赵云来我这', 'ZHAOYUN_', 'FOLLOW'],
    ['赵云队来我这', 'ZHAOYUN_', 'FOLLOW'],
    ['张飞部来我这', 'ZHANGFEI_', 'FOLLOW'],
    ['张飞退后', 'ZHANGFEI_', 'RETREAT'],
    ['赵云队去北桥', 'ZHAOYUN_', 'MOVE'],
    ['张飞部去北营', 'ZHANGFEI_', 'MOVE'],
  ];
  for (const [s, prefix, act] of cases) {
    const g = fresh();
    const U = g.sandbox.UNDERSTAND;
    const p = U.parse(s);
    ok(`正 ${s} 结构 ${act}`, p.cmd.action === act && (prefix ? p.cmd.leaderId && p.cmd.leaderId.startsWith(prefix) : true),
      JSON.stringify({ a: p.cmd.action, l: p.cmd.leaderId }));
    const r = emit(g, s);
    if (act === 'RETREAT') {
      // 撤退到位后 order 会清空，以位移判
      ok(`正 ${s} 端到端位移`, r.moved.some(id => id.startsWith(prefix)), 'moved=' + r.moved.join(','));
    } else {
      ok(`正 ${s} 端到端受令`, isGroup(r.ordered, prefix), 'ord=' + r.ordered.join(','));
    }
  }
  // 反例：这些说法不能误伤日常话/其他动作
  const U = fresh().sandbox.UNDERSTAND;
  // 反例选 HEAD 本来就域外/不执行的日常话（「向我汇报一下」HEAD 即 REPORT，不作反例）
  for (const s of ['退后一步再考虑', '这件事退后再说', '这件事以后再说']) {
    const off = U.isOffTopic(s);
    ok(`反 ${s} 不成军令`, off && !U.parse(s).cmd.action, `off=${off} act=${U.parse(s).cmd.action}`);
  }
}

// ── 4 缺动作默认 MOVE ───────────────────────────────────────────────
console.log('\n【4 缺动作默认 MOVE：将+地名】');
{
  // 只用副将：关羽是主将，既有规则"主将只能鼠标手动控制"，不能拿它判语音受令
  const cases = [
    ['张飞北营', 'ZHANGFEI_', 'CAMP_1'],
    ['赵云东北营', 'ZHAOYUN_', 'CAMP_3'],
    ['张飞西营', 'ZHANGFEI_', 'CAMP_2'],
  ];
  for (const [s, prefix, loc] of cases) {
    const g = fresh(); const U = g.sandbox.UNDERSTAND;
    const p = U.parse(s);
    ok(`正 ${s} → MOVE+注记`, p.cmd.action === 'MOVE' && p.cmd.locId === loc
      && (p.cmd.unsupported || []).some(x => /按前往执行/.test(x)),
      JSON.stringify({ a: p.cmd.action, loc: p.cmd.locId, u: p.cmd.unsupported }));
    const r = emit(g, s);
    ok(`正 ${s} 端到端受令`, isGroup(r.ordered, prefix) && /按前往执行/.test(r.echo),
      'ord=' + r.ordered.join(',') + ' echo=' + r.echo.replace(/\n/g, '|'));
  }
  // 反例：只说方位、带疑问词——照旧追问，不补 MOVE
  const U = fresh().sandbox.UNDERSTAND;
  for (const s of ['张飞东北', '赵云西北', '张飞北营吗', '赵云东北营怎么走']) {
    const p = U.parse(s);
    ok(`反 ${s} 不补 MOVE`, p.cmd.action !== 'MOVE' || p.clarification_required,
      `act=${p.cmd.action} ask=${p.clarification_required}`);
  }
}

// ── 5 口水前缀 ───────────────────────────────────────────────────────
console.log('\n【5 口水前缀：后半段完整军令只执行后半段】');
{
  const cases = [
    ['呃这个弄轻一点就好了没关系，张飞去北营', 'ZHANGFEI_', 'MOVE'],
    ['那个我先说一下啊，赵云去北桥', 'ZHAOYUN_', 'MOVE'],
    ['嗯对就是这样，全军撤退', null, 'RETREAT'],
  ];
  for (const [s, prefix, act] of cases) {
    const g = fresh(); const U = g.sandbox.UNDERSTAND;
    const p = U.parse(s);
    ok(`正 ${s.slice(0, 12)}… 不成询问`, p.cmd.action === act && !p.cmd.mapAsk,
      `act=${p.cmd.action} mapAsk=${p.cmd.mapAsk}`);
    ok(`正 ${s.slice(0, 12)}… 写前缀注记`, (p.cmd.unsupported || []).some(x => /已忽略前面的话/.test(x)),
      JSON.stringify(p.cmd.unsupported));
    const r = emit(g, s);
    if (act === 'RETREAT') ok(`正 …全军撤退 位移`, r.moved.length > 0, 'moved=' + r.moved.join(','));
    else ok(`正 …端到端受令`, isGroup(r.ordered, prefix), 'ord=' + r.ordered.join(','));
  }
  // 反例：整句是问句/闲话——不剥前缀、不编成命令
  const U = fresh().sandbox.UNDERSTAND;
  for (const s of ['今天天气怎么样', '好了没关系，去北营吗', '呃这个弄轻一点就好了没关系']) {
    const p = U.parse(s);
    const okResult = p.offTopic || p.cmd.action === 'REPORT' || p.clarification_required;
    ok(`反 ${s.slice(0, 12)}… 不编成命令`, okResult,
      JSON.stringify({ off: p.offTopic, act: p.cmd.action, ask: p.clarification_required }));
  }
}

// ── 6 老图逐字不变（git show HEAD 内联读，不落文件）──────────────────
console.log('\n【6 老图逐字不变：HEAD 与当前版对照】');
{
  const code = cp.execSync('git show HEAD:cold_age_demo/understand.js', { cwd: ROOT, encoding: 'utf8' });
  const sb = { console }; sb.globalThis = sb; vm.createContext(sb);
  for (const f of ['pinyin.js', 'soundfix.js'])
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'cold_age_demo', f), 'utf8'), sb, { filename: f });
  vm.runInContext(code, sb, { filename: 'understand_head.js' });
  const Uo = sb.UNDERSTAND;
  const Un = fresh().sandbox.UNDERSTAND;
  // 老图注册表：无 leaders、无注入 map 视图；两版都 initRegistry 同样的小注册表
  const reg = {
    units: [{ id: 'U1', name: '第一队', role: 'commander' }, { id: 'U2', name: '第二队' }],
    enemies: [{ id: 'E1', name: '敌骑兵队' }],
    landmarks: [{ id: 'B1', name: '北桥' }, { id: 'B2', name: '南桥' }],
  };
  Uo.initRegistry(JSON.parse(JSON.stringify(reg)));
  Un.initRegistry(JSON.parse(JSON.stringify(reg)));
  const sentences = [
    '去北桥', '第一队去北桥', '全军撤退', '弓兵队放箭',
    '对于这件事我们去北营', '慢慢走到北桥', '张飞去北桥',
  ];
  for (const s of sentences) {
    const ro = Uo.parse(s), rn = Un.parse(s);
    const shape = r => JSON.stringify({ a: r.cmd.action, u: r.cmd.unitIds, loc: r.cmd.locId,
      ask: !!r.clarification_required, off: !!r.offTopic, q: r.assistantQuestion || '' });
    ok(`老图逐字 ${s}`, shape(ro) === shape(rn), `HEAD=${shape(ro)} NEW=${shape(rn)}`);
  }
}

console.log(`\n总计 ${pass + fail} 项：通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);
