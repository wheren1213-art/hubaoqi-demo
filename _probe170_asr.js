/* b 线 170 判据探针：语音转写容错（12-14 重做版，同音纠错只走语音链路）
 * 跑：node cold_age_demo/_probe170_asr.js
 *
 * 口径（本轮工单）：
 *   · 听错字（同音组）一律走语音路径：先 fixHeard 再 cmd；打字路径 cmdNorm 不纠。
 *   · 说法覆盖（第 3 条）只验 parse 的 action＋leaderId——c 层域外判定拦下与否归 171。
 *   · 每条正例、反例各 ≥3 句；老图逐字不变用 git show HEAD 内联读，不落文件。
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
function emit(g, s) {
  const before = g.SIM.units.map(u => { const p = pos(g)(u); return { id: u.id, x: p.x, y: p.y }; });
  const echo = String(g.cmd(s) || '');
  g.step(40);
  const moved = g.SIM.units.filter((u, i) => {
    const p = pos(g)(u);
    return Math.abs(p.x - before[i].x) + Math.abs(p.y - before[i].y) > 0.3;
  }).map(u => u.id);
  const ordered = g.SIM.units.filter(u => u.order).map(u => u.id);
  return { echo, moved, ordered };
}
const fresh = () => boot({ world: M.world() });
const isGroup = (ids, prefix) => ids.length === 3 && ids.every(id => id.startsWith(prefix));

// ── 1 同音纠错（语音路径）────────────────────────────────────────────
console.log('\n【1 同音纠错：靠楼/车退·求退·球退/七骑兵·齐步骑——只走 fixHeard】');
{
  const U = fresh().sandbox.UNDERSTAND;
  // 正例：fixHeard 纠对 + 打字路径不纠 + 端到端（先 fixHeard 再 cmd）动作对
  const cases = [
    ['全军靠楼北营', '靠拢', 'RALLY'],
    ['张飞靠楼北桥', '靠拢', 'RALLY'],
    ['全军车退', '撤退', 'RETREAT'],
    ['张飞车退', '撤退', 'RETREAT'],
    ['全军求退', '撤退', 'RETREAT'],
    ['全军球退', '撤退', 'RETREAT'],
    ['七骑兵去北桥', '骑兵', null],
    ['齐步骑去北桥', '骑兵', null],
  ];
  for (const [s, word, act] of cases) {
    const fixed = U.fixHeard(s);
    ok(`正 ${s} 语音纠成 ${word}`, fixed.indexOf(word) >= 0 && U.fixHeardNotes(s).length > 0,
      `fixed=${fixed} notes=${JSON.stringify(U.fixHeardNotes(s))}`);
    // 打字路径不纠：cmdNorm 里错词原形还在（靠楼/车退/求退/球退/七骑兵/齐步骑），
    //   只有语音路径 fixHeard 才把它换成目标词。
    const wrong = /靠楼|车退|求退|球退|七骑兵|齐步骑/.exec(s)[0];
    ok(`正 ${s} 打字不纠`, U.cmdNorm(s).indexOf(wrong) >= 0 && U.cmdNorm(s) !== fixed,
      `cmdNorm=${U.cmdNorm(s)} fixed=${fixed}`);
  }
  // 端到端：语音路径纠字后提交，动作正确
  for (const [s, , act] of cases) {
    const g = fresh(); const Ug = g.sandbox.UNDERSTAND;
    const fixed = Ug.fixHeard(s);
    const r = emit(g, fixed);
    if (act === 'RALLY') ok(`e2e ${s} 集结`, /集结/.test(r.echo) && r.moved.length >= 1, r.echo.replace(/\n/g, '|').slice(0, 70));
    else if (act === 'RETREAT') ok(`e2e ${s} 撤退`, /撤退/.test(r.echo) && r.moved.length >= 1, r.echo.replace(/\n/g, '|').slice(0, 70));
    else ok(`e2e ${s} 纠成骑兵后追问哪位将`, /哪位将军/.test(r.echo) && r.moved.length === 0, r.echo.replace(/\n/g, '|').slice(0, 70));
  }
  // 反例：日常说法语音链路一字不改（fixHeard === 原文、notes 空）
  for (const s of ['大楼', '这栋大楼很高', '求你', '求你帮个忙', '七个人去北桥', '球场', '请求支援', '靠山吃山']) {
    const fixed = U.fixHeard(s);
    ok(`反 ${s} 语音不改写`, fixed === s && U.fixHeardNotes(s).length === 0,
      `fixed=${fixed} notes=${JSON.stringify(U.fixHeardNotes(s))}`);
  }
}

// ── 2 叠字归一 ───────────────────────────────────────────────────────
console.log('\n【2 叠字归一：赵赵云云/张张飞/去去/来来/撤退撤退退/二二队】');
{
  const U = fresh().sandbox.UNDERSTAND;
  const cases = [
    ['赵赵云云去去北营', '赵云去北营'],
    ['张张飞去北营', '张飞去北营'],
    ['撤退撤退退', '撤退'],
    ['二二队去北营', '二队去北营'],
    ['全军来来我这', '全军来到我这儿来'],   // 先叠字归一来来→来，再说法归一 来我这→到我这儿来
  ];
  for (const [s, want] of cases) ok(`正 ${s} → ${want}`, U.cmdNorm(s) === want, `norm=${U.cmdNorm(s)}`);
  // 端到端：叠字句受令
  {
    const g = fresh(); const r = emit(g, '张飞飞去去北营');
    ok('正 叠字端到端张飞部受令', isGroup(r.ordered, 'ZHANGFEI_') && /张飞部/.test(r.echo), r.echo.replace(/\n/g, '|').slice(0, 70));
  }
  // 反例：正常叠词、含叠字的词不压
  for (const s of ['慢慢走', '渐渐推进', '常常去北营', '刚刚到']) {
    ok(`反 ${s} 叠词不压`, U.cmdNorm(s) === s, `norm=${U.cmdNorm(s)}`);
  }
  // 反例：当前图里的地名/人名（按地标表与 leaders）——不因含叠字被压
  const reg = U.registry();
  const leaders = (reg.leaders || []).map(l => l.name).filter(Boolean);
  const places = (reg.landmarks || []).map(l => l.name).filter(Boolean);
  ok('反 词表词本身不被叠字归一改坏',
    [...leaders, ...places].every(w => U.cmdNorm(w) === w),
    '含叠字检查=' + JSON.stringify([...leaders, ...places].filter(w => /(.)\1/.test(w))));
}

// ── 3 说法覆盖（只验 parse 的 action＋leaderId）──────────────────────
console.log('\n【3 说法覆盖：向我靠/来我这/退后/武将名带队·部——只验 parse】');
{
  const U = fresh().sandbox.UNDERSTAND;
  const cases = [
    ['张飞向我靠', 'FOLLOW', 'ZHANGFEI_1'],
    ['赵云来我这', 'FOLLOW', 'ZHAOYUN_1'],
    ['赵云队来我这', 'FOLLOW', 'ZHAOYUN_1'],
    ['张飞部来我这', 'FOLLOW', 'ZHANGFEI_1'],
    ['张飞退后', 'RETREAT', 'ZHANGFEI_1'],
    ['张飞队退后', 'RETREAT', 'ZHANGFEI_1'],
  ];
  for (const [s, act, leader] of cases) {
    const p = U.parse(s);
    ok(`正 ${s} → ${act}/${leader}`, p.cmd.action === act && p.cmd.leaderId === leader,
      JSON.stringify({ a: p.cmd.action, l: p.cmd.leaderId, ask: p.clarification_required }));
  }
  // 武将名带"队/部"认将，不能被 168 判成陌生名（无 foreignLeaderSubject 追问）
  for (const s of ['赵云队去北桥', '张飞部去北营', '赵云队守住', '张飞部停止']) {
    const p = U.parse(s);
    ok(`正 ${s} 带队列/部认将`, !p.cmd.foreignLeaderSubject && !!p.cmd.leaderId && !p.clarification_required,
      JSON.stringify({ l: p.cmd.leaderId, f: p.cmd.foreignLeaderSubject, ask: p.clarification_required }));
  }
  // 反例：日常话不编成军令。
  //   注意「向我汇报一下」在 HEAD 即 REPORT（汇报在 REPORT 词表），不作反例——它不是本轮引入的。
  for (const s of ['退后一步再考虑', '这件事退后再说', '_QUEUE_placeholder']) {
    if (s === '_QUEUE_placeholder') continue;
    const off = U.isOffTopic(s);
    ok(`反 ${s} 不成军令`, off && !U.parse(s).cmd.action, `off=${off} act=${U.parse(s).cmd.action}`);
  }
  ok('反 日常"退后"不与军令混淆（第三条）', U.isOffTopic('退后一步再考虑') && U.parse('张飞退后').cmd.action === 'RETREAT');
}

// ── 4 缺动作默认 MOVE ───────────────────────────────────────────────
console.log('\n【4 缺动作默认 MOVE：将＋地名】');
{
  const cases = [
    ['张飞北营', 'ZHANGFEI_', 'CAMP_1'],
    ['赵云东北营', 'ZHAOYUN_', 'CAMP_3'],
    ['张飞西营', 'ZHANGFEI_', 'CAMP_2'],
  ];
  for (const [s, prefix, loc] of cases) {
    const g = fresh(); const U = g.sandbox.UNDERSTAND;
    const p = U.parse(s);
    ok(`正 ${s} → MOVE＋注记`, p.cmd.action === 'MOVE' && p.cmd.locId === loc
      && (p.cmd.unsupported || []).some(x => /按前往执行/.test(x)),
      JSON.stringify({ a: p.cmd.action, loc: p.cmd.locId, u: p.cmd.unsupported }));
    const r = emit(g, s);
    ok(`正 ${s} 端到端受令＋回执注记`, isGroup(r.ordered, prefix) && /按前往执行/.test(r.echo),
      'ord=' + r.ordered.join(',') + ' echo=' + r.echo.replace(/\n/g, '|').slice(0, 70));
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
    ['呃这个弄轻一点就好了没关系张飞去北营', 'ZHANGFEI_', 'MOVE'],   // 工单原句（无标点）
    ['那个我说一下啊，赵云去北桥', 'ZHAOYUN_', 'MOVE'],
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
console.log('\n【6 老图逐字不变：HEAD 与当前版对照（常规军令句）】');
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
  // 听错字/口水句本身是 170 针对的语音现象，不作老图对照——对照常规军令句。
  const sentences = [
    '去北桥', '第一队去北桥', '全军撤退', '弓兵队放箭',
    '对于这件事我们去北营', '慢慢走到北桥', '张飞去北桥', '全军去北营再占下来',
  ];
  const shape = r => JSON.stringify({ a: r.cmd.action, u: r.cmd.unitIds, loc: r.cmd.locId,
    ask: !!r.clarification_required, off: !!r.offTopic, q: r.assistantQuestion || '' });
  for (const s of sentences) {
    const ro = Uo.parse(s), rn = Un.parse(s);
    ok(`老图逐字 ${s}`, shape(ro) === shape(rn), `HEAD=${shape(ro)} NEW=${shape(rn)}`);
  }
}

console.log(`\n总计 ${pass + fail} 项：通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);
