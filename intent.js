// intent.js — 意图转化层（c 层）：意图要素 → 行动命令，经执行器契约递给 d 层
// 职责：追问对话状态机、把 b 层的解析结果分发到 sim 执行器、组合句排队、部队上下文、命令日志。
// "命令=目标"的交接点：本层只调 sim.js 底部的执行器契约（order*/groupAssign/stanceUnits*/setRiverBan/
// rallyPoint/statusReport…），不直接读写战斗单位内部状态——d 层内部怎么改都不影响这里。
// 语言逻辑（词表/分词/纠错）全部在 understand.js（b 层），本文件不出现词表。
// 语音接入时（sherpa-onnx 只负责声音转文字）把识别文本提交给 CMD.submit() 即可。
(() => {
  const U=UNDERSTAND;
  let api=null;   // wire({sim,ui}) 注入：模拟层执行器 + 界面回调

  // ── ACTION_CAPS（69 立表，71 按四类收拢）：c 层「我能执行什么」的唯一声明 ────
  // 这张表是 b→c 契约的唯一定义处。b 层在加载时调 U.bindCaps() 校验自己的词表，
  //   表里没有的动作 b 层就产不出来——不是"产出来再拒收"，是启动就炸。
  //
  // ── 71 收拢：一切部队操作只有四类（照 RTS 的四种输入动作）─────────────
  //   1️⃣ MOVE   走到某处                    （右键点地）
  //   2️⃣ ATTACK 打某个目标                  （右键点敌）
  //   3️⃣ ATTACK 走过去、路上遇到就打        （A + 点地）
  //   4️⃣ STATE  打开/关闭某种状态            （技能/姿态）
  //   对话（报告/叫援军/侦察）不是部队操作 → 单列 TALK，不进这四类，也不实现。
  //
  // **op 只有三个值而类别有四个**：2️⃣3️⃣ 在手上是两个键，在意图上是同一件事——「打」，
  //   区别只是打**点名的那个人**还是打**路上遇到的人**。拆成两个 op 等于承认
  //   "右键"和"A键"是两种不同的战争行为，而它们在战场上是同一件事的两种参数。
  //
  // **arrive / engage 是参数，不是新动作**：
  //   arrive = 走到了以后干什么   NONE(什么都不干) / RALLY(汇合) / CAPTURE(占住) /
  //                               FOLLOW(跟着) / HOME(回本方后方) / SELF(就地停)
  //   engage = 路上遇敌怎么办     FIGHT(停下打) / PASS(穿过去)
  //   RALLY / CAPTURE / FOLLOW / RETREAT / STOP 以前是五个动作，其实是 arrive 的五个取值。
  //   它们被做成独立动作，是执行细节泄漏到了语义层——玩家心里只有"去哪儿"一件事。
  //
  // **slots 不是 need**（71 修正）：原来写 `need:['unitIds','locId|dir']`，字面意思是
  //   "必须有这些槽"，等于把"缺不缺"写成了动作的固有属性。但缺主语只是想不起叫谁、
  //   缺宾语只是想不起说哪儿，是**这句话没说全**，不是**这个动作不成立**。
  //   所以改成 `slots`：这个动作**能接受**哪些槽。缺了走补全/追问，不算违约。
  //   （实测：need/ch 两个字段全项目零处读取，纯注释——所以上一版连"必须"都没真校验过。）
  const ACTION_CAPS={
    // ── 1️⃣ MOVE：兵会走，位置会变。差别只在 arrive ──
    MOVE:     {op:'MOVE',   arrive:'NONE',    slots:['unitIds','locId','dir'],             exec:'groupAssign / orderAdvance'},
    RALLY:    {op:'MOVE',   arrive:'RALLY',   slots:['unitIds','locId','dir'],             exec:'groupAssign(GROUP)'},
    CAPTURE:  {op:'MOVE',   arrive:'CAPTURE', slots:['unitIds','locId'],                   exec:'groupAssign（缺地点→默认中央据点）'},
    FOLLOW:   {op:'MOVE',   arrive:'FOLLOW',  slots:['unitIds','followId','followAnchor'], exec:'followUnit'},
    GUARD_ME: {op:'MOVE',   arrive:'FOLLOW',  slots:['unitIds'],                           exec:'followUnit(将旗)'},
    RETREAT:  {op:'MOVE',   arrive:'HOME',    slots:['unitIds'],                           exec:'retreatUnits（目标＝本方后方）'},
    STOP:     {op:'MOVE',   arrive:'SELF',    slots:['unitIds'],                           exec:'stopUnits（目标＝当前位置）'},
    // ── 2️⃣3️⃣ ATTACK：一个 op，两条路，靠宾语决定 ──
    //   宾语是敌军        → 2️⃣ 打他（engage 无关）
    //   宾语是地点/方向   → 3️⃣ 走过去，engage 决定路上打不打
    ATTACK:   {op:'ATTACK', engage:'FIGHT',   slots:['unitIds','foeId','locId','dir','arrow'], exec:'orderAttackGroup / attackMove / groupAssign'},
    // ── 4️⃣ STATE：兵不动，只有开关变。state+on 两个字段说清"哪个状态、开还是关" ──
    STANCE_ON:  {op:'STATE', state:'GUARD',  on:true,  slots:['unitIds'],           exec:'stanceUnitsOn'},
    STANCE_OFF: {op:'STATE', state:'GUARD',  on:false, slots:['unitIds'],           exec:'stanceUnitsOff'},
    DEFEND:     {op:'STATE', state:'DEFEND', on:true,  slots:['unitIds','locId','dir'], exec:'groupAssign(HOLD)（缺地点→原地守）'},
    RIVER_ON:   {op:'STATE', state:'RIVER',  on:true,  slots:['unitIds'],           exec:'setRiverBan(true)＝开启过河禁令'},
    RIVER_OFF:  {op:'STATE', state:'RIVER',  on:false, slots:['unitIds'],           exec:'setRiverBan(false)＝解除禁令'},
    // 97：活捉（不击杀）。**不是一个"更客气的攻击"**，是打起来之后"最后一下换个收场"：
    //   兵照打、照挨打、照掉血，只在"这一下本来会把人打死"时掷一次骰——抓到就是俘获，没抓到照常击杀。
    //   所以它是 STATE 类（兵不动、只改接敌时的结算），宾语是开关本身（obj.kind==='state'）。
    //   它跟着**这一道攻击令**走：普通攻击令会把它复位（见 ATTACK 分支），因为活捉没有反向开关，
    //   不复位就成了单向门（说一次活捉，此后再也收不回来）。
    //   为什么要单独一条动作：规格的 struct 是 `['ATTACK','CAPTURE_ON']` 两件事，
    //   而 94 定的规矩是"能力表里没有的动作不许造"——要做，就得真做出来。
    CAPTURE_ON: {op:'STATE', state:'CAPTURE', on:true, slots:['unitIds'],           exec:'setCapture(true)＝致命一击按概率改判俘获'},
    // 98（Q36/Q38/Q40）：全力冲锋＝**这一道攻击令的形态**，不是新能力、更不是加速。
    //   兵照常打、照常挨打，只多两件看得见的事：切第七阵型 RUSH、破阵原因写成「全力冲锋」。
    //   没有反向开关，所以下一道普通命令必须复位（97 单向门教训 / A7）。
    RUSH_ON: {op:'STATE', state:'RUSH', on:true, slots:['unitIds'], exec:'setRush(true)＝切冲锋乱锋阵，接战/新令/目标消失即收'},
    // 101：加速行军＝**行军档位**，不是一次动作。三条与冲锋相反的规矩写在这里：
    //   ① 跨命令保留（说一次一直有效，不会因为下一道移动令就没了）；
    //   ② 兵不动的时候不扣费（扣费在移动链上，见 FORCED.DRAIN）；
    //   ③ 必须有反向命令（FORCED_OFF），否则就是单向门（97 的教训）。
    //   接战／体力见底由 d 层的 updateForced 收场，c 层不重复判——判据只留一处。
    FORCED_ON:  {op:'STATE', state:'FORCED', on:true,  slots:['unitIds'], exec:'setForced(true)＝行军档位切常行的 1.2 倍，真走时扣体力 2.0/秒'},
    FORCED_OFF: {op:'STATE', state:'FORCED', on:false, slots:['unitIds'], exec:'setForced(false)＝回到常速行军'},
    // ── TALK：不是部队操作。不进四类；本轮不投入开发（上司：先不做，不在游戏机制里）──
    //   注意"不开发"不等于"已拆掉"：这三条现在的行为一字未动，只是明确它们不占四类的位置。
    REPORT:    {op:'TALK', slots:[], exec:'statusReport（照旧）'},
    CALL_ARMS: {op:'TALK', slots:[], exec:'追问式对话，无执行器（照旧）'},
    // ── 167：侦察**是可执行能力**，归 MOVE 类 ───────────────────────────
    // 「去侦察某处」＝**走到那儿、在那儿看**，所以它属于 MOVE，不新建第五类。
    //   arrive:'RECON' 是 arrive 的第一个非移动取值：到点停留观察、见敌不接战、被打即脱离。
    //   **姿态真值在 d 层**（侦察姿态挂在那一支部队上）；c 层只声明能力、定命令形状、写回执，
    //   不自己判"看到没看到"、也不碰视距——§1 硬边界第一条就是不给额外视野。
    // 主语是**一位将军**（复用 166 的 leaderId→unitIds 归一）：从他那组里挑移动最快的一支去，
    //   其余原地待命；**未点将不默认全军**，追问「派哪位将军去？」——这是它与 MOVE 的唯一差别。
    RECON:     {op:'MOVE', arrive:'RECON', slots:['unitIds','locId','dir'], exec:'orderRecon（d 层侦察姿态）'},
  };
  // 四类的取值集合：用来断言"没有第五类"。TALK 不是操作类别，所以不在其中。
  const OP_KINDS=['MOVE','ATTACK','STATE'];
  const OP_ALL=OP_KINDS.concat('TALK');

  // ── 71 结构自检：四类之外不许有第五类 ──────────────────────────────────
  // 这查的不是风格。加了新动作却忘了说它属于哪一类，c 层就没法把它归到四条路里的任何一条，
  //   以前的表现是"悄悄多一个 switch 分支"——没人发现，直到某天它返回 undefined。
  //   现在在加载时停住，并指名是哪个动作没说清楚。
  function assertOps(tbl){
    tbl=tbl||ACTION_CAPS;   // 传参是为了可测：测试要能塞一张"缺 op"的表进来，证明它真会抛
    const bad=[],cnt={};
    for(const [act,c] of Object.entries(tbl)){
      if(!c.op){bad.push(`${act} 没写 op（没说它属于哪一类）`);continue;}
      if(OP_ALL.indexOf(c.op)<0){bad.push(`${act} 的 op='${c.op}' 不在四类里（只许 ${OP_ALL.join(' / ')}）`);continue;}
      cnt[c.op]=(cnt[c.op]||0)+1;
    }
    if(bad.length)throw new Error(`[四类收拢] ${bad.join('；')}。四类操作＝MOVE/ATTACK/STATE，对话＝TALK。`);
    return cnt;
  }
  const OP_COUNT=assertOps();

  // ── 战术词能力表：玩家说了 b 层认得出的战术词，c 层判"接不接得住"（70）────
  // 判两件事，不能混：
  //   have     —— 这个战术现在有没有实现
  //   blocking —— 没实现时，「按字面降级执行」的结果会不会和玩家说的**相反**
  // blocking 的判据不是"重要不重要"，是 **不可逆 + 与明示意图相反**：
  //   capture    打死不可逆，玩家要的是活的，落地就是把活人打死  → 拒
  //   stratagem  玩家以为敌会上钩，实际不会，据此做的判断全错      → 拒
  //   conditional 玩家以为有触发器，实际没有，兵会无条件冲上去      → 拒
  //   formation  有和没有一个样（FORMATION.BONUS 恒 1.0），说一句就够 → 不拒
  //   flank      走直线，但到的还是那个地方，结果对得上              → 不拒
  //   encircle   72 起 have:true——它不再是一句注记，而是一张并行主谓宾的 plan
  //              （每支部队一个环位）。判据留在表里，是为了"能做到"也要有个地方写明怎么做。
  // 拒的时候不调任何执行器，回执必须写"未执行"并给出能用的说法——
  //   只说"不支持"等于把命令吃掉，玩家会再换十种说法试。
  const TACTIC_CAPS={
    // 97：**不再拒了**——活捉已经真做出来了（ATTACK + CAPTURE_ON 两段，见 ACTION_CAPS）。
    //   blocking 由"打起来就是打到死"变成 false，是因为那句话已经不成立：
    //   现在打垮目标那一刻，随军的将会被俘而不是被杀，玩家说的和做的方向一致。
    //   判据留在表里仍然有用：它写清"能做到"具体指什么，别处不必再猜。
    capture:     {have:true,  blocking:false, why:'活捉＝照常攻击，打垮对方那一刻把随军的将改判俘获；随军无将的敌人抓不到人，仍按击破结算',
                  fix:'说「击败」「击溃」或「打那支」'},
    stratagem:   {have:false, blocking:true,  why:'诱敌、诈降、疑兵要敌方按计策反应，当前敌军不会上钩',
                  fix:'直接说你想让对方怎么样，或者直接下攻击令'},
    conditional: {have:false, blocking:true,  why:'这句话里的条件换不成触发器（现在只认"看到某支敌军/敌主将进视野"和"过几秒"两种）',
                  fix:'把条件说成「直到看到敌主将才…」或「等 10 秒再…」；要等"渡河到一半"这类时机，现在还说不了'},
    // 78 埋伏：能做了——它就是"停在设伏点 + 压制（不主动接敌）"，两样都是现有机制。
    //   判据留在表里仍然有用：它说清"能做到"具体是哪两件事，别处不必再猜。
    ambush:      {have:true,  blocking:false, why:'伏击＝停在设伏点不主动接敌，条件成立才动手；被打了会还手并暴露位置'},
    encircle:    {have:true,  blocking:false, why:'合围＝各队分头占住目标周围的一个方位，到点即战'},
    formation:   {have:false, blocking:false, why:'阵型由部队自动选择，且不影响战力'},
    flank:       {have:false, blocking:false, why:'会走直线，不会绕行'},
  };
  // 拒的命令里只能出现玩家自己的说法，不能出现代码里的 key。
  const TACTIC_CN={capture:'生擒/活捉',stratagem:'诱敌/诈降这类计策',conditional:'条件指令',
    ambush:'埋伏/伏击',encircle:'合围/包围',formation:'阵型/翼侧',flank:'包抄/绕行'};
  // 被拒的战术词：返回 {block:[{key,why,fix}], say:[被删掉的注记]}
  //   say 要删掉的原因：注记写的是"按攻击执行"，可命令实际没执行，
  //   同一条日志里两句话互相打脸，玩家会以为兵已经动了。
  function tacticBlock(cmd){
    const list=(cmd&&cmd.tactics)||[];
    if(!list.length)return null;
    const block=[],say=[];
    for(const t of list){
      const c=TACTIC_CAPS[t.key];
      // 表外 key 不在这里报——那是 bindCaps 该在启动时挡掉的事，
      //   到运行期说明有人绕过断言往 cmd.tactics 塞了东西，按"没判据"处理最安全。
      if(!c)  {block.push({key:t.key,why:'这条战术没有对应判据',fix:'换个说法'});say.push(t.say);continue;}
      if(c.blocking){block.push({key:t.key,why:c.why,fix:c.fix});say.push(t.say);}
    }
    return block.length?{block,say}:null;
  }
  // 拒绝一条"说了但做不到"的命令。两处共用：issueCommand 执行前，dispatchOrClarify 追问前。
  //   追问前那一处是必须的——「遇到敌人就打」在 b 层会先追问"往哪儿"，
  //   玩家答了地点也换不来条件触发器，等于用一个能回答的问题掩盖了一个不成立的要求。
  function rejectTactic(cmd,src,tb){
    if(tb.say.length&&Array.isArray(cmd.unsupported))
      cmd.unsupported=cmd.unsupported.filter(x=>tb.say.indexOf(x)<0);
    const why=tb.block.map(b=>`「${TACTIC_CN[b.key]||b.key}」${b.why}`).join('；');
    const fix=[...new Set(tb.block.map(b=>b.fix).filter(Boolean))].join('；也可以');
    const msg=`这条命令没有执行：${why}。`+(fix?`\n要这么做的话，${fix}。`:'');
    emit(src,msg);
    return {status:'UNSUPPORTED',interp:'',feedback:`未执行：${tb.block.map(b=>b.key).join('、')}`,tactics:tb.block};
  }

  // ── PLAN（72）：一条命令的规范形状 ＝ 主谓宾 × 阶段 × 并行 ────────────────
  // 上司 2026-11-01 定的三条，是**接口的形状**，不是实现口味：
  //   ① 一切指令收拢到主谓宾——原子＝{act 谓, subj 主, obj 宾}；
  //      谓语**不因缺主或缺宾而改变**（缺了是"这句话没说全"，走补全/追问，不是换一个动词）。
  //   ② 一条指令可以有多阶段——steps[] 之间顺序，前一步做完才做下一步
  //      （"先占桥再北上"；组合句队列跑的就是这个）。
  //   ③ 一条指令可以有多个同步主谓宾——step.assigns[] 之间并行，同一时刻下达。
  //      「兵分两路守两座桥」＝每队一个宾语；「合围」＝同一目标周围的不同点，
  //      分别指定给不同部队（主语不同、宾语也不同）。
  //
  // 为什么值得单独立个形状：b 层说得出"一句话里几件事、谁跟谁同时"，
  //   而 c 层以前只有一条扁平 cmd 接得住"一件事"。于是分兵被做成 multiLocs 特例、
  //   合围被做成一句注记——不是不想做，是没有地方放"第二件事"。
  //   形状定下来之后这类话才有落点，断言也才查得出"同一支部队被同时派了两遍"。
  //
  // 宾语（obj）按"执行器最后要什么"分，不按中文语法分：
  //   foe 点名敌军 · loc 图上地点或坐标点 · dir 方向+距离 · unit 某支部队 ·
  //   self 就地 · home 本方后方 · state 状态开关
  // 这七种正好把四类操作分开：MOVE 认 loc/dir/self/home/unit，ATTACK 认 foe/loc/dir，
  //   STATE 认 state/loc，TALK 没有宾语（它不是部队操作）。表在 OP_OBJ，登记一次。
  //
  // **STATE 为什么认两种宾**（72 断言逼出来的）：4️⃣ 里其实是两种东西——
  //   开关型（戒备、过河禁令）：宾是**开关本身**（state:GUARD on/off），兵不动；
  //   任务型（驻守、到点即战）：宾是**地点**（守哪儿），兵要走到那儿去守。
  //   两者都属于"打开某种状态"，但一个的参数是开关、一个的参数是位置。
  //   把它们塞进同一个宾语种类，等于承认"守北桥"和"守"是一回事——那不是玩家的话。
  const OP_OBJ={
    MOVE:  ['loc','dir','self','home','unit'],
    ATTACK:['foe','loc','dir'],
    STATE: ['state','loc'],
    TALK:  [],
  };
  function hasTactic(cmd,key){return ((cmd&&cmd.tactics)||[]).some(t=>t&&t.key===key);}
  // 平坦 cmd 的"宾"：按执行器实际会读到的东西取，不按句子成分猜。
  //   顺序有讲究：STATE 先判（它的宾是状态开关，不是地点），FOE 先于 LOC（"攻击北桥的敌人"
  //   两个都有时，宾语是那个人）。
  function objOf(cmd){
    const caps=ACTION_CAPS[cmd.action]||{};
    if(caps.op==='TALK')return null;
    // 状态类要分两种：任务型（守哪儿，宾是地点）先取地点；开关型（戒备/过河）宾才是开关。
    //   顺序反了会得到"DEFEND 的宾语是 GUARD"——守桥这条命令的地点凭空消失。
    if(caps.op==='STATE'&&!cmd.locId)return {kind:'state',state:caps.state,on:!!caps.on};
    if(cmd.foeId)return {kind:'foe',id:cmd.foeId};
    if(cmd.locId)return {kind:'loc',id:cmd.locId};
    if(cmd.dir)return {kind:'dir',dir:cmd.dir,dist:cmd.dist||null};
    if(cmd.followId)return {kind:'unit',id:cmd.followId};
    if(cmd.action==='STOP')return {kind:'self'};
    if(cmd.action==='RETREAT'||cmd.action==='GUARD_ME')return {kind:'home'};
    return null;
  }
  function assignOf(cmd){return {act:cmd.action,subj:(cmd.unitIds||[]).slice(),obj:objOf(cmd)};}
  // ── 阶段（78）：一组并行主谓宾 ＋ 一个触发 ＋ 一个压制开关 ─────────────
  // when 的语义只有一句：**进这一段之前要等什么**。默认 {kind:'arrived'}＝等上一段到位。
  //   四档：arrived（现状）/ elapsed{sec} / sight{who,dist} / foeDown{foeId}。
  //   为什么挂在阶段上而不是挂在命令上：一条命令只能有一个 when，而"先去、再等、才打"
  //   需要三个不同的等待点——它们本来就属于不同的阶段。
  //   arrived 不写进 step：它是默认值，写进去等于每个阶段都带一个"等上一段"，
  //   而第一段前面没有上一段（写了就得特判 idx===0，那是自找的分支）。
  // suppress：这一段下达时，主语进入"不主动接敌"（伏着）。它跟着阶段走，
  //   所以"伏着等"和"条件成立后冲锋"能写在同一条命令里——前者带 suppress，后者不带。
  // cmd 是扁平命令的保留副本：d 层执行器（一支部队一条令）现在仍收 cmd；
  //   assigns 是人能读、断言能查的规范形状。两者同源，不各写一份、也不会漂。
  function stepOf(cmd){
    const st={assigns:[assignOf(cmd)],cmd:cmd};
    if(cmd.when&&cmd.when.kind!=='arrived')st.when=cmd.when;
    if(cmd.suppress)st.suppress=cmd.suppress;
    return st;
  }
  // 一条扁平命令＝只有一个阶段、一个主谓宾的计划（**所有**命令都过这一关，没有例外）
  // 94 例外由 b 层显式声明：cmd.ops 说"这条命令真实是两件事"，c 层只照着展成两个阶段。
  //   **c 层不猜中文、也不按 action+locId 反推**——「务必守住北桥」与「驻守北桥」交出的 cmd
  //   一模一样，反推会把本该单步的 36 条展开错（94 训练台实测）。来源归 b 层是唯一不误伤的办法。
  //   第一步 MOVE 保留原 locId（槽位不丢，训练台 slotLost 才量得出来），第二步仍是原动作；
  //   两步都必须是 ACTION_CAPS 里已有的动作 —— 绝不凭空造 `CAPTURE_ON`（d 层没有它）。
  //   planOfSteps（组合句排队）从 102 起对**含同刻开关**的段也二次展开——不展开就会把
  //   「再活捉/再冲锋/再加速」整段丢掉；其余段仍是"玩家明说的几件事"，保持一段一阶段。
  function planOf(cmd){
    const ops=cmd&&cmd.ops;
    // ── 97 活捉：一句话的两个阶段（2️⃣ 打他 ＋ 4️⃣ 开活捉）────────────────────
    // 形状与「驻守北桥」（MOVE→DEFEND）**完全一样**，所以它不需要新的执行路径，
    //   只是又多了一种"一句话两段"的来源。规格（`eval/spec.js` capture.foe）要的就是这个结构。
    // 第一步保留 foeId（要打的还是那个人）；第二步**只带开关**：
    //   locId/dir 一律清空，否则 objOf 会把"地点"当宾语，STATE 的宾语种类对不上，assertPlan 会红。
    //   这一步改的是"接敌时的结算"，不是"再打谁一次"——所以它没有敌我宾语。
    if(ops&&ops.length===2&&ops[0]==='ATTACK'&&ops[1]==='CAPTURE_ON'&&
       cmd.action==='ATTACK'&&cmd.foeId){
      // 注记只说一次：b 层在 `unsupported` 里留了一句"活捉：照常攻击…"，那是**给这条命令**的；
      //   摊成两段后两段各带一份，回执上就出现两条几乎一样的话（实测第一版就是这样）。
      //   由真正做这件事的那一段（第二段）说，第一段（攻击）把它摘掉。
      //   摘法是按 `cmd.tactics` 里那条 say 精确比对，不是靠"以活捉开头"这类字面猜。
      const capSay=((cmd.tactics||[]).find(t=>t&&t.key==='capture')||{}).say;
      const rest=(cmd.unsupported||[]).filter(n=>n!==capSay);
      const first=Object.assign({},cmd,{ops:null,unsupported:rest.slice()});
      const second=Object.assign({},cmd,{action:'CAPTURE_ON',ops:null,
        locId:null,dir:null,dist:null,multiLocs:null,
        unsupported:rest.slice()});
      return {steps:[stepOf(first),stepOf(second)]};
    }
    // ── 98 全力冲锋：与活捉同形（2️⃣ 打 ＋ 4️⃣ 开冲锋）────────────────
    // 第二段只带开关：locId/dir 清空，否则 objOf 会把地点当宾语、STATE 对不上（97 同款坑）。
    //   foeId **保留**：STATE 且无 locId 时 objOf 先返回 state， foeId 不干扰形状，
    //   但 d 层要靠它记「目标没了就收场」。
    if(ops&&ops.length===2&&ops[0]==='ATTACK'&&ops[1]==='RUSH_ON'&&cmd.action==='ATTACK'){
      const first=Object.assign({},cmd,{ops:null,unsupported:(cmd.unsupported||[]).slice()});
      const second=Object.assign({},cmd,{action:'RUSH_ON',ops:null,
        locId:null,dir:null,dist:null,multiLocs:null,
        unsupported:(cmd.unsupported||[]).slice()});
      return {steps:[stepOf(first),stepOf(second)]};
    }
    // ── 101 加速行军：「去北桥 ＋ 加速行军」这一句话的两段 ────────────────
    // 与冲锋同形，但**只在本条命令上成立**：档位本身跨命令保留（说一次一直有效），
    //   所以第二段不是"这一次走快些"，而是"把档位打开"——两段同刻下达，
    //   第一段（MOVE/ATTACK）走的时候就已经按 1.2 倍算了。
    // 第二段只带开关：locId/dir/foeId 一律清空，否则 objOf 会把地点/敌人当宾语，
    //   STATE 的宾语种类对不上，assertPlan 当场红（97/98 同款坑）。
    if(ops&&ops.length===2&&ops[0]===cmd.action&&ops[1]==='FORCED_ON'){
      const first=Object.assign({},cmd,{ops:null,unsupported:(cmd.unsupported||[]).slice()});
      const second=Object.assign({},cmd,{action:'FORCED_ON',ops:null,
        locId:null,dir:null,dist:null,multiLocs:null,foeId:null,
        unsupported:(cmd.unsupported||[]).slice()});
      return {steps:[stepOf(first),stepOf(second)]};
    }
    if(ops&&ops.length===2&&ops[0]==='MOVE'&&ops[1]===cmd.action&&
       cmd.locId&&cmd.locId!==U.HERE&&!cmd.foeId&&
       ['DEFEND','ATTACK','CAPTURE'].indexOf(cmd.action)>=0){
      // 96：两段各自一份副本、各自一份 `unsupported`。
      //   摊成两段之后，每一段都会往注记里写自己的话（"未点名部队""已纠正错字"…）。
      //   共用同一个数组的话，第一段的注记会粘到第二段上——回执里出现一句它没做过的事。
      //   `ops` 在副本上清掉：副本是**已经展开过**的段，再展开一次就会长出第三段。
      const first=Object.assign({},cmd,{action:'MOVE',ops:null,
        unsupported:(cmd.unsupported||[]).slice()});
      const second=Object.assign({},cmd,{ops:null,
        unsupported:(cmd.unsupported||[]).slice()});
      const plan={steps:[stepOf(first),stepOf(second)]};
      // C1R：只有**单条命令内部展开**的同主体、同站点 MOVE→CAPTURE 才带这个标记。
      //   显式两段（"张飞去北营，再占领西营"）走 planOfSteps，不会带上它——
      //   快照层仍摊成两段给表示/断言语义，执行层凭这个标记决定能不能折叠成一次调度。
      if(cmd.action==='CAPTURE')plan.opsSingle='CAPTURE';
      return plan;
    }
    return {steps:[stepOf(cmd)]};
  }
  // 多阶段：组合句的每一段是一个阶段，各自一个主谓宾（现在每段都只有一个执行者集合）
  // 102：**每一段也要展开它自己的 ops**。
  //   以前这里只 `stepOf(cmd)`，而 `issueCommand` 根本不认 `cmd.ops`——「枪兵队先去北桥再活捉敌弓兵队」
  //   的第二段只下发了一次普通 ATTACK，`captureMode` 全程 false，回执却写着"打垮那一刻留活口"。
  //   冲锋（RUSH_ON）、加速行军（FORCED_ON）同一条路径，一起中招。
  // 只展开"含同刻开关"的那一类：`MOVE→DEFEND` 这种 d 层原生承接的两段照旧一次下发，
  //   否则一条命令的回执会被拆成两句（96 探针的结论，本轮不改）。
  //   `now` 标在开关段上：它必须和前一段**同一刻**下发，排队等"到位"就变成"打死了再想抓活的"。
  function planOfSteps(cmds){
    const steps=[];
    for(const cmd of cmds){
      const sub=planOf(cmd).steps;
      if(sub.length>1&&sub.some((st,i)=>i>0&&isSwitchStep(st))){
        for(let i=0;i<sub.length;i++){
          if(i>0&&isSwitchStep(sub[i]))sub[i].now=true;
          if(sub[i].now){
            // 开关依附已获准的主动作，不能再等一次相同的时间或目击。
            delete sub[i].when;
            delete sub[i].cmd.when;
            delete sub[i].cmd.autoTarget;
          }
          steps.push(sub[i]);
        }
      } else steps.push(stepOf(cmd));
    }
    return {steps};
  }
  // 一个阶段里的 N 个并行主谓宾：调用方给"谁 + 去哪儿"，这里只保证形状
  function planOfParallel(act,parts){
    return {steps:[{assigns:parts.map(p=>({act:act,subj:(p.ids||[]).slice(),obj:p.obj||null}))}]};
  }
  // 方位词：环位要说话（"合围敌弓兵队：枪兵队守东北侧"）。y 轴向下，所以 sin>0 是南。
  function bearing(dx,dy){
    const i=Math.round(Math.atan2(dy,dx)/(Math.PI/4));
    return ['东','东南','南','西南','西','西北','北','东北'][(i+8)%8];
  }
  // 合围：一个目标、N 支部队、各自一个方位。
  //   宾语不是"那个目标"，是"目标周围的第 i 个点"——这就是它写不成一条 cmd、
  //   只能写成并行主谓宾的原因。谓是 ATTACK（走过去、遇到就打），不是 MOVE：
  //   围上去就是去打仗的，不是去站岗的。
  function planOfRing(ring,center){
    return {steps:[{assigns:ring.map(p=>({act:'ATTACK',subj:[p.unit.id],
      obj:{kind:'loc',x:p.x,y:p.y,name:`${bearing(p.x-center.x,p.y-center.y)}侧`}}))}]};
  }
  // 分兵：按地标数均分（每处至少一支；n<m 时余下的地标不派人）。
  //   5 支 4 座桥不能切成 2/2/1/0——最后一座桥没人守，"分兵守桥"就落空了。
  function splitUnits(list,m){
    const n=list.length,base=Math.floor(n/m),extra=n%m,out=[];
    let at=0;
    for(let i=0;i<m;i++){const size=base+(i<extra?1:0);out.push(list.slice(at,at+size));at+=size;}
    return out;
  }
  // ── 形状断言：加载即跑（跟 assertOps 一个规矩）─────────────────────────
  // 查四件事，都是"结构上就不可能对"的：
  //   ① 没有阶段 / 阶段里没有主谓宾      —— 空计划等于把命令吃掉
  //   ② 谓语不在能力表里                —— c 层没有这条执行路径
  //   ③ 宾语的种类和谓语不配            —— MOVE 带个敌军、"戒备"带个坐标
  //   ④ 同一个阶段里同一支部队被派了两次 —— 后一条会**静默盖掉**前一条，
  //      玩家看到"分兵"两个字，实际只有一半部队动了（分兵最容易踩这个）
  function assertPlan(plan,tbl){
    tbl=tbl||ACTION_CAPS;
    const bad=[],S=(plan&&plan.steps)||[];
    if(!S.length)bad.push('没有阶段（steps 为空）');
    S.forEach((st,i)=>{
      const as=(st&&st.assigns)||[];
      if(!as.length){bad.push(`第 ${i+1} 阶段没有主谓宾`);return;}
      const seen=new Set();
      as.forEach(a=>{
        const caps=a&&tbl[a.act];
        if(!caps){bad.push(`第 ${i+1} 阶段有说不清谓语的项（${a&&a.act}）`);return;}
        if(!Array.isArray(a.subj)){bad.push(`第 ${i+1} 阶段「${a.act}」的主语不是列表`);return;}
        const okk=OP_OBJ[caps.op]||[];
        if(a.obj&&okk.indexOf(a.obj.kind)<0)
          bad.push(`第 ${i+1} 阶段「${a.act}」的宾语是 ${a.obj.kind}，${caps.op} 类只认 ${okk.join('/')||'（无宾语）'}`);
        for(const id of a.subj){
          if(seen.has(id))bad.push(`第 ${i+1} 阶段同一支部队（${id}）被同时指派了两次：后一条会静默盖掉前一条`);
          seen.add(id);
        }
      });
    });
    if(bad.length)throw new Error(`[主谓宾/阶段/并行] ${bad.join('；')}`);
    return {steps:S.length,assigns:S.reduce((n,s)=>n+((s.assigns||[]).length),0)};
  }
  // 启动自检：一条最普通的命令必须能过断言。过不了说明表本身写坏了，
  //   不能等到玩家真说那句话才发现（那时 c 层已经半只脚进了执行器）。
  const PLAN_SELFTEST=assertPlan(planOf({action:'MOVE',unitIds:[]}));
  // 人话：阶段之间用 →，同一阶段的并行项用 ＋。回执和测试都用它，避免各写一套措辞。
  function unitName(id){
    if(api&&api.sim){const u=api.sim.units.find(x=>x.id===id);if(u)return u.name;}
    return id;
  }
  function objText(o){
    if(!o)return '';
    if(o.kind==='foe')return (U.foeName&&U.foeName(o.id))||o.id;
    if(o.kind==='loc'){
      if(o.name)return o.name;
      if(o.id)return (U.landmarkById(o.id)||{}).name||o.id;
      return `第 ${o.x+1} 列、第 ${o.y+1} 行`;
    }
    if(o.kind==='dir')return `向${o.dir}${o.dist?` ${o.dist} 格`:''}`;
    if(o.kind==='unit')return unitName(o.id);
    if(o.kind==='self')return '原地';
    if(o.kind==='home')return '本方后方';
    return '';
  }
  function planText(plan){
    return ((plan&&plan.steps)||[]).map(st=>st.assigns.map(a=>{
      const who=a.subj.length?a.subj.map(unitName).join('、'):'（未点名）';
      const verb=(U.CMD_VERBS&&U.CMD_VERBS[a.act])||a.act;
      const obj=objText(a.obj);
      return `${who}${verb}${obj?' '+obj:''}`;
    }).join(' ＋ ')).join(' → ');
  }

  // ── 入口校验（69）────────────────────────────────────────────────
  //   缺件是正常业务（追问一句就补上了），和接口故障混在一起报，
  //   真正的契约违约会淹在一堆追问日志里，等于没报。
  //   查三类：action 不认识 / 类型不对 / 引用了不存在的实体。
  function cmdValidate(cmd){
    const bad=[];
    if(!cmd||typeof cmd!=='object')return [{code:'NO_CMD',detail:typeof cmd}];
    if(!ACTION_CAPS[cmd.action])bad.push({code:'UNKNOWN_ACTION',detail:String(cmd.action),ch:'—'});
    if(cmd.unitIds!=null&&!Array.isArray(cmd.unitIds))
      bad.push({code:'BAD_UNIT_IDS',detail:typeof cmd.unitIds,ch:ACTION_CAPS[cmd.action]?ACTION_CAPS[cmd.action].ch:'—'});
    const R=(typeof U.registry==='function')?U.registry():{units:[],enemies:[],landmarks:[]};
    const known=(arr,id)=>arr.some(x=>x.id===id);
    // 地标：locId / multiLocs。HERE 是哨兵值，不是地标 id。
    if(cmd.locId&&cmd.locId!==U.HERE&&R.landmarks.length&&!known(R.landmarks,cmd.locId))
      bad.push({code:'DANGLING_LOC',detail:cmd.locId});
    for(const id of (cmd.multiLocs||[]))
      if(R.landmarks.length&&!known(R.landmarks,id))bad.push({code:'DANGLING_LOC',detail:id});
    // 敌军 / 跟随对象：只看注册表里有没有这个 id，不看死活——
    //   阵亡是战场事实（c 层 filter 掉并追问），不是 b 层说错了话。
    if(cmd.foeId&&R.enemies.length&&!known(R.enemies,cmd.foeId))
      bad.push({code:'DANGLING_FOE',detail:cmd.foeId});
    if(cmd.followId&&R.units.length&&!known(R.units,cmd.followId))
      bad.push({code:'DANGLING_FOLLOW',detail:cmd.followId});
    // 158：'#N' 是 b 层产出的**序号主语记号**，不是实体 id——它在 c 层按存活名单解析，
    //   所以这里必须放行，否则「一队去北桥」会先被判成"提到了不存在的部队"而根本到不了解析。
    for(const id of (cmd.unitIds||[]))
      if(id!=='ALL'&&!/^#\d+$/.test(String(id))&&R.units.length&&!known(R.units,id))
        bad.push({code:'DANGLING_UNIT',detail:id});
    return bad;
  }
  // 契约违约的统一回执：说清是哪一类、哪个 id，不静默吞。
  const VIOLATION_CN={
    UNKNOWN_ACTION:'这个动作没有执行方式',BAD_UNIT_IDS:'部队字段不是列表',
    DANGLING_LOC:'提到了图上没有的地点',DANGLING_FOE:'提到了不存在的敌军',
    DANGLING_FOLLOW:'提到了不存在的部队',DANGLING_UNIT:'提到了不存在的部队',NO_CMD:'没有拿到命令'
  };
  function violationText(bad){
    return bad.map(b=>`${VIOLATION_CN[b.code]||b.code}${b.detail?`（${b.detail}）`:''}`).join('；');
  }

  // ── 对外说话的唯二出口（c8 副将的接线点）─────────────────────────
  // c 层只负责"说什么"（结论与事实），"怎么说、什么时候说"交给 c8 副将。
  // 副将缺席时（纯逻辑环境、极小构建）回落到原文案，c 层不依赖 c8 也能跑。
  function adj(){ return (typeof ADJUTANT!=='undefined'&&ADJUTANT&&ADJUTANT.ready())?ADJUTANT:null; }
  // 79：受令部队（供副将把"名字串"压成"全军/三支枪兵"）。只在 issueCommand 里写、
  //   emit 里取用一次就清空——早退路径（追问/校验失败）时它必须是 null，不能带上一条的部队。
  // status 是执行器回来的结论（EXECUTED/PARTIAL/FAILED），fb 是执行器当时的播报。
  // 有副将时按这个结论说话——说"得令"就得真下得去，抗命要说抗命。
  // 地名找不到时，把"为什么找不到"说清楚（2026-10-30 57）。
  //   57 起地名是从地形长出来的：图上没有树林，就没有"树林"这个地标。
  //   这时若只回一句"要去哪里"，玩家会以为是自己没说清，于是换十种说法都不对。
  const PLACE_KIND_CN={forest:'树林',hill:'高地',marsh:'洼地',camp:'营地',base:'本营',bridge:'桥',river:'河'};
  // 87：限定词没命中时要说清是**哪个条件**没命中（"林子里那处营地"而营地都不在林子里）。
  const PLACE_ADJ_CN={forest:'树林里',bridge:'桥边',marsh:'河滩上'};
  function placeHint(cmd){
    if(!cmd)return '';
    // 91：指代没解出来——这与"地名没命中"是两件事，说清楚区别：
    //   前者是"你说的那个，我认不出指哪儿"，后者是"你点的这类地方图上没有"。
    //   混成一句"要驻守哪里"，玩家会以为自己没说清，于是换十种说法都不对。
    if(cmd.pronounMissing)return `你说的「${cmd.pronounMissing}」我认不出指哪儿——请直接说地名。`;
    // 95① 筛空要直说"看不到桥头"，不能笼统说"图上没有高地"（图上有，是条件没命中）。
    if(cmd.placeSight)return '这几处高地都看不到桥头，没有视野更好的一处。';
    if(!cmd.placeMissing)return '';    const k=PLACE_KIND_CN[cmd.placeMissing]||'那类地方';
    // ── 137：河是**地形带**，不是一处地标 ────────────────────────────────
    // 原来这里落到兜底，回"这张图上没有河"——图上明明有河（`WORLD.river`），
    //   这句话是假的，玩家会以为地图坏了（上司 2026-12-04 当场指出）。
    // 河确实没有"中心格"可当落点，能落脚的是**桥头**：说清这一点，并给出能照说的话。
    // **138 起只要图上有桥就走不到这里**：b 层把「到河边」解成了本岸桥头（不过河），
    //   这里只剩"连桥都没有"这一种，说清图上有什么、给一句能照说的话。
    if(cmd.placeMissing==='river'){
      const sim0=api&&api.sim;
      const bs=(sim0&&sim0.read&&typeof sim0.read.places==='function')
        ?sim0.read.places().filter(p=>p.kind==='bridge'):[];
      if(bs.length){
        const names=bs.map(p=>p.name).join('、');
        // 桥名本身带"桥"字，不再拼"桥头"（"北桥桥头"念着别扭）——直接给一句能照说的话。
        return `河是图上的一条地形带，没有中心格可当落点——能落脚的是桥头（${names}）。`
          +`要守河边就说「守${bs[0].name}」，要过到对岸就说「过河」。`;
      }
      return '这张图上没有河，也没有桥头。';
    }
    if(cmd.placeOwner==='red')return `这张图上目前没有敌人占领的${k}。`;
    if(cmd.placeOwner==='blue')return `这张图上目前没有我方占领的${k}。`;
    if(cmd.placeOwner==='neutral')return `这张图上目前没有中立的${k}。`;
    if(cmd.placeAdj)return `这张图上没有${PLACE_ADJ_CN[cmd.placeAdj]||'那附近'}的${k}。`;
    return `这张图上没有${k}。`;
  }
  // 可选地名列表：地名一多（图上二十多处）一口气列全会撑爆一行，取前 8 个再加省略
  function placeChoices(){
    const all=U.landmarkNames();
    if(!all.length)return '';
    const head=all.slice(0,8).join('、');
    return `可选：${head}${all.length>8?` 等 ${all.length} 处`:''}。`;
  }
  // ── 命令回执的字段契约（79 定，2026-11-02）─────────────────────────────
  // 屏幕和语音都不再从命令层拿整句。以前命令层拼「命令解读：枪兵队、弓兵队 → 禁止过河」，
  //   副将拿正则把箭头换成逗号——那只改得了措辞、改不了语序；更糟的是括号里的技术说明
  //   （「主将实体未实装，暂以将旗部队代理」）会原样落到玩家眼前的屏幕上。
  // 现在命令层只给字段，怎么说归副将。六个字段够表达全部命令：
  //   head  整句抬头（分兵 / 合围），有它就不看 who/act/tgt
  //   who   受令的部队（已编组，如「全军」「三支枪兵」）；自由文案时为空
  //   act   动作短语，不含 who、不含地点（「转入戒备」「向东北推进 3 格」）
  //   tgt   目标或目的地名
  //   parts 明细（分兵、合围用）：['枪兵队去北桥','弓兵队去南桥']
  //   notes 补一句说明，屏幕上用括号显示，语音不念
  function orderOf(o){
    const x=o||{};
    return {
      head : x.head||null,
      who  : x.who||null,
      act  : x.act||'',
      tgt  : x.tgt||null,
      parts: x.parts&&x.parts.length?x.parts.slice():null,
      notes: x.notes&&x.notes.length?x.notes.slice():null,
    };
  }
  // 字符串化：**只给命令日志与排队播报用**，不参与屏幕渲染。
  //   口径与 79 之前的 interp 保持一致，这样日志里的历史数据照样可比。
  function whoStr(w){
    if(!w)return '';
    if(typeof w==='string')return w;
    return w.map(u=>u&&u.name?u.name:String(u)).join('、');
  }
  function orderText(o){
    if(o==null)return '';
    if(typeof o==='string')return o;
    let t;
    if(o.head&&o.parts)t=`${o.head}：${o.parts.join('，')}`;
    else t=whoStr(o.who)+o.act+(o.tgt||'');
    if(o.notes&&o.notes.length)t+=`（注：${o.notes.join('；')}）`;
    return t;
  }
  // 172：多段命令逐段下发时，先把每段的回执对象截下来，最后合成一条带主语的逐段回执；
  //   字符串文案（报错/追问）不截，照常上屏。
  let muteOrderEmit=false;
  let capturedOrders=[];
  function emit(src,body,status,fb){
    if(muteOrderEmit&&body&&typeof body==='object'){
      capturedOrders.push({body:body,status:status,fb:fb});
      return;
    }
    const a=adj();
    // 79：副将交回的不再是一个字符串，而是一条 Utterance——`screen` 上屏、`text` 交语音。
    //   两者分岔是这一轮的核心（ADJUTANT.md §3.2）：语音要短、屏幕要全，
    //   旧实现只有一个字符串，句子长短由内容决定而不由通道决定，迟早打架。
    // `body` 两种形态：**对象＝命令回执（字段）**，**字符串＝自由文案**（域外、报错、汇报）。
    //   分岔点只在这里，副将靠类型判断，不靠「命令解读：」这种前缀去猜。
    if(a){
      a.deliverOrder(a.receipt(src,body,status,fb));
      return;
    }
    api.ui.echo(`» ${src}\n${typeof body==='string'?body:orderText(body)}`);
  }
  // 172：把一段的回执对象读成带主语的一截话（「赵云部前往东北营」）。
  //   与 adjutant.js 的 grp() 同口径的简化版：只用于多段合成回执/解读，不参与屏幕渲染。
  function orderWhoText(w){
    if(!w)return '';
    if(typeof w==='string')return w;
    const us=(Array.isArray(w)?w:[]).filter(Boolean);
    if(!us.length)return '';
    if(us.length===1&&w.__ordLabel)return w.__ordLabel;
    if(us.some(u=>u.group)){
      const names=us.map(u=>generalName(u));
      if(names[0]&&names.every(x=>x===names[0])){
        if(us.length===1)return `${names[0]}部的${us[0].type||'部队'}`;
        if(us.length<api.sim.units.filter(a=>a.group===us[0].group).length)return `${names[0]}部${us.length}支`;
        return `${names[0]}部`;
      }
    }
    if(us.length===1)return us[0].name||'部队';
    if(us.length>=4)return `${cnOrdinal(us.length)}支`+(w.__excludedCommander?'（不含主将队）':'');
    return us.map(u=>u.name||'').join('、');
  }
  function orderPhrase(o){
    if(!o)return '';
    if(o.head&&o.parts)return `${o.head}：${o.parts.join('，')}`;
    return orderWhoText(o.who)+(o.act||'')+(o.tgt||'');
  }
  // ── 域外内容的回执（2026-10-30 58 加的，**话术是暂用的，等上司定稿**）──────
  // 只说三件事：这不是命令 / 我听得懂什么 / 没有任何部队被调动。
  //   第三句是必须的：玩家分不清"没执行"和"没听懂"时，会以为兵已经动了而实际上没动。
  // 换文案只改这一处（OFF_TOPIC_TIP 与 offTopicBody），别散到调用点。
  const OFF_TOPIC_TIP='我听两类话：下令（枪兵队去北桥 / 全军向东推进三格 / 兵分两路守两座桥 / 全军戒备），'
    +'问情况（为什么没动 / 各队状态 / 敌人在哪）。';
  function offTopicBody(src){
    return `这句我没接住——「${src}」里没有部队、地点或战场动作，我当它不是在给部队下令。\n`
      +OFF_TOPIC_TIP+`\n没有部队被调动。`;
  }
  function tell(text){               // 不属于某条命令的说明（战局已终、排队播报…）
    const a=adj();
    if(a){ a.deliverOrder(a.remarkU(text)); return; }
    api.ui.echo(text);
  }
  function askTurn(question,src){    // 追问：输入框放短问句，回显放整句
    const a=adj();
    api.ui.ask(a?a.askShort(question):question);
    if(a){ a.deliverOrder(a.askU(question,src)); return; }   // 79：screen 由副将写，这里不再重复 echo
    api.ui.echo(`» ${src}\n${question}`);
  }
  // 部队上下文（真实日志教训：玩家说"到东边森林集合"不点名，预期沿用上一条命令的"所有部队"）。
  // 规则：鼠标刚点选过 → 用选中；否则 → 沿用上一条命令的部队；再不行才用选中/追问。
  let lastSubjects=null;

  // ── CTX：当前任务上下文（84，契约 BC_CONTEXT_TASKBOOK §3.1–3.3）────────────
  // 挂的东西从"上一句话"改成"那件事"：`lastSubjects` 只记得哪几支部队，记不住"去干什么"，
  //   所以「守在那儿」「继续」「追上他」全都接不住。
  // 三条边界：**只有 c 写**、d 不感知、b 只读且拿浅拷贝视图（`ctxView()` 每次现拼）。
  let taskSeq=0;
  const coverLinks=new Map(),coverArchive=[];
  let battleClosed=false;
  const sameCrew=(a,b)=>a.length===b.length&&a.every(k=>b.includes(k));
  function coverNames(ids){
    const groups=[...new Set(ids.map(simUnit).filter(Boolean).map(u=>u.group||u.id))];
    return groups.map(g=>{
      const lead=api.sim.units.find(u=>u.group===g&&u.leader);
      return lead?.leader?.name||simUnit(g)?.name||g;
    }).join('、');
  }
  function activeCover(id){
    const state=api.sim.getTaskCover(id);
    return state.state==='ended'?null:state;
  }
  function coverStage(state){
    if(state.state==='ended')return 'ended';
    const actions=new Set(state.members.map(m=>m.action));
    return actions.size===1?state.members[0].action:'coordinating';
  }
  function noteCover(link,state,detail){
    const stage=coverStage(state),at=api.sim.simTime;
    const last=link.events.at(-1);
    if(!detail&&last?.stage===stage&&last.count===state.acceptedIds.length)return;
    // 小队进出射界频繁，只记稳定变化和明确的交接。界面读取不推进时钟。
    if(!detail&&last&&last.count===state.acceptedIds.length&&at-last.at<1)return;
    link.events.push({at,stage,count:state.acceptedIds.length,detail:detail||''});
    if(link.events.length>12)link.events.shift();
    link.updatedAt=at;
  }
  function coverView(id,link,state,status='running',reasonCode='in-progress',reason=''){
    const active=status==='running',crew=active?state.acceptedIds:link.assigned.map(m=>m.unitId);
    const stage=coverStage(state);
    const execution={schemaVersion:1,instanceId:id,kind:'escort',taskId:link.pinnedId||null,
      taskPhase:active?'active':'ended',originDecision:null,stage,updatedAt:link.updatedAt,active,reason,
      runtime:{status:stage==='blocked'?'blocked':status,terminal:!active,
        reasonCode:stage==='blocked'?'escort-blocked':reasonCode,reason:stage==='blocked'?'掩护路线受阻':reason,
        updatedAt:link.updatedAt,finishedAt:active?null:link.updatedAt},
      // 掩护走 d 的行动版本，不伪造占营岗位号，也不能把被掩护者列为本令受令者。
      assignments:link.assigned.map(p=>({...p,role:'escort',orderId:null,active:active&&state.members.some(
        m=>m.unitId===p.unitId&&m.orderRevision===p.orderRevision)}))};
    return {id,taskId:link.pinnedId,who:coverNames(crew),target:link.targetName,count:crew.length,
      site:link.site,state:state.state,stage,status:execution.runtime.status,reasonCode:execution.runtime.reasonCode,
      reason:execution.runtime.reason,startedAt:link.startedAt,execution,
      protectedIds:link.protectedIds.slice(),routeIds:(state.routeIds||[]).slice(),
      members:state.members.map(m=>({...m})),events:link.events.map(e=>({...e}))};
  }
  function finishCover(id,link,reason,code){
    if(!coverLinks.delete(id))return;
    api.sim.cancelTaskCover(id,reason,code);
    const end={state:'ended',members:[],acceptedIds:[]};
    noteCover(link,end,reason);
    const status=({'player-cancelled':'cancelled','capture-confirmed':'completed','orders-reassigned':'superseded',
      'battle-ended':'ended','parent-ended':'ended'})[code]||'failed';
    coverArchive.unshift(coverView(id,link,end,status,code,reason));
    if(coverArchive.length>8)coverArchive.pop();
  }
  function coverTask(ids,afterSeq=0,pinnedId=null){
    // 护人时按被护将领本部优先，再按覆盖人数和时间。点名单队改道不能带跑全体护军。
    const head=ids.find(id=>simUnit(id)?.isLeader);
    const weight=t=>Number(!!head&&t.units.includes(head))*(ids.length+1)+t.units.filter(id=>ids.includes(id)).length;
    const t=CTX.taskings.filter(t=>t.phase!=='superseded'&&t.phase!=='lost'&&!['STANCE_ON','STANCE_OFF'].includes(t.kind)
      &&(!pinnedId||t.id===pinnedId)&&t.seq>afterSeq&&t.units.some(id=>ids.includes(id)))
      .sort((a,b)=>Number(!!head&&b.units.includes(head))-Number(!!head&&a.units.includes(head))
        ||Number(a.phase==='done')-Number(b.phase==='done')||weight(b)-weight(a)||b.seq-a.seq)[0];
    if(!t||!['MOVE','CAPTURE'].includes(t.kind)||!t.dest)return null;
    if(t.phase==='issued'||(t.phase==='paused'&&t.kind!=='CAPTURE'))return null;
    if(t.kind==='CAPTURE'){
      if(!t.dest.siteId)return null;
      return {taskId:t.id,kind:t.kind,destination:{siteId:t.dest.siteId},phase:t.secured||t.phase==='done'?'done':'active'};
    }
    if(!Number.isFinite(t.dest.x)||!Number.isFinite(t.dest.y))return null;
    return {taskId:t.id,kind:t.kind,destination:{x:Math.round(t.dest.x),y:Math.round(t.dest.y)},phase:t.phase==='done'?'done':'active'};
  }
  function routeForCover(ids,task){
    const active=task&&CTX.taskings.find(t=>t.id===task.taskId);
    return active?ids.filter(id=>active.units.includes(id)):ids;
  }
  function syncCovers(){
    if(!coverLinks.size||!api?.sim?.getTaskCover)return;
    for(const [id,link] of coverLinks){
      const state=api.sim.getTaskCover(id);
      if(state.state==='ended'){finishCover(id,link,state.reason,state.reasonCode);continue;}
      link.coverIds=state.acceptedIds.slice();
      noteCover(link,state);
      const task=coverTask(link.protectedIds,link.afterSeq,link.pinnedId), signature=JSON.stringify(task);
      if(link.pinnedId&&(!task||task.phase==='done')){
        // 掩护这一次夺营，到占领确证或原任务中止为止。就地交接，不打断已被改派者。
        continueOrder(state.acceptedIds,()=>{
          for(const u of state.acceptedIds.map(simUnit).filter(unitAlive))api.sim.orderDefend(u);
        });
        finishCover(id,link,task?'夺营完成，转入警戒':'原夺营令已结束',task?'capture-confirmed':'parent-ended');
        continue;
      }
      const route=routeForCover(link.protectedIds,task);
      if(signature!==link.signature||route.join('/')!==link.route){
        const previous=JSON.parse(link.signature);
        if(task?.phase==='done'&&previous?.taskId!==task.taskId){
          const bind=api.sim.updateTaskCover(id,{...task,phase:'active'});
          if(bind.reason)continue;
        }
        const result=api.sim.updateTaskCover(id,task,route);
        if(!result.reason){
          link.signature=signature;link.route=route.join('/');
          noteCover(link,state,task?.phase==='active'?'按被护者的新任务前出':'回到被护者附近警戒');
        }
      }
    }
  }
  function stopCoversFor(ids,reason,code='orders-reassigned'){
    for(const [id,link] of coverLinks){
      link.coverIds=link.coverIds.filter(uid=>!ids.includes(uid));
      // 单队脱离由 d 的 acceptUnitAction 执行，整组无人时才解除关系。
      if(!link.coverIds.length)finishCover(id,link,reason,code);
    }
  }
  function coverUnits(word){
    const who=typeof word==='string'?U.coverParty(word):word;
    if(!who)return [];
    const lead=simUnit(who.leaderId);
    const team=who.scope==='others'&&lead?groupMembers(groupOf(lead)).filter(u=>u!==lead):
      who.scope==='unit'||who.scope==='all'?cmdResolveUnits(who):
      lead?expandGroups([lead],{unsupported:[]}):[];
    return team.filter(u=>unitAlive(u)&&u!==api.sim.commander);
  }
  function manageCover(req,src){
    const {sim,ui}=api;
    const done=(status,feedback)=>{
      emit(src,feedback,status);
      cmdLogCommit({at:sim.simTime,text:src,status,interp:feedback,feedback,missionAction:req.kind});
      ui.flush();
    };
    if(req.kind==='coverStatus'){
      const live=escorts();
      return done('EXECUTED',live.length?live.map(e=>e.who+'部'+e.count+'队正在掩护'+e.target+
        (e.site?'夺取'+e.site:'')+'。').join(''):'当前没有执行中的掩护。');
    }
    if(req.kind==='reject')return done('FAILED',req.message);
    const selected=req.who&&coverUnits(req.who).map(u=>u.id);
    const protectedSet=req.protectedParty&&new Set(coverUnits(req.protectedParty).map(u=>u.id));
    const ids=[];
    // 取消只动仍在掩护的交集，保留独立候令。新令已接走的队伍不再属于本次掩护。
    for(const [id,link] of coverLinks){
      const state=sim.getTaskCover(id);
      if(req.coverId&&req.coverId!==id)continue;
      if(protectedSet){
        // 以真实关系核对，不能凭界面简称撤掉另一个张飞分队，或用单队要求撤掉全组。
        const active=link.protectedIds.filter(k=>unitAlive(simUnit(k)));
        if(!active.length||!active.every(k=>protectedSet.has(k)))continue;
      }
      const members=state.acceptedIds.filter(k=>!selected||selected.includes(k));
      if(!members.length)continue;
      continueOrder(members,()=>sim.stopUnits(members.map(simUnit),true));
      ids.push(...members);
      stopCoversFor(members,'玩家取消掩护','player-cancelled');
    }
    if(!ids.length)return done('FAILED','没有符合条件的掩护，其他军令不变。');
    CTX.link={kind:'closed'};
    lastIntents.push({act:'STOP',ids});
    done('CANCELLED','已解除'+ids.map(unitName).join('、')+'的掩护，其余军令不变。');
  }
  function submitCover(src,subject,target,prior,binding=null){
    const sim=api.sim, ui=api.ui;
    const covers=coverUnits(subject);
    if(!covers.length)return manageCover({kind:'reject',message:'指定掩护部队无法受令，未调动其他部队。'},src);
    let protectedUnits=[];
    if(binding)protectedUnits=binding.protectedIds.map(simUnit).filter(unitAlive);
    else if(/^(他|他们|他们俩|该部)$/.test(target)){
      syncPhase();
      const focus=ctxView().focus;
      if(focus&&focus.phase!=='superseded'&&focus.phase!=='lost'){
        const units=focus.units.map(simUnit).filter(unitAlive);
        if(new Set(units.map(u=>u.group||u.id)).size===1)protectedUnits=units;
      }
    }else if(target)protectedUnits=coverUnits(target);
    if(!protectedUnits.length){
      const c={action:'FOLLOW',unitIds:covers.map(u=>u.id),__missing:'cover',unsupported:[]};
      cmdClarify(c,'掩护谁？',src);
      cmdPending.coverSubject=subject;
      cmdLogCommit({at:sim.simTime,text:src,status:'CLARIFY',interp:'',feedback:'掩护谁？'});
      ui.flush();return;
    }
    const ids=protectedUnits.map(u=>u.id);
    const eligible=covers.filter(u=>!ids.includes(u.id)&&!inCommanderCoverGroup(u));
    if(!eligible.length){
      const feedback='无法掩护自己，或没有可受令的掩护部队。';
      emit(src,feedback);cmdLogCommit({at:sim.simTime,text:src,status:'FAILED',interp:'',feedback});ui.flush();return;
    }
    syncPhase();
    const failedPrior=prior&&!['EXECUTED','PARTIAL'].includes(prior.status);
    const afterSeq=failedPrior?taskSeq:0;
    const task=failedPrior?null:coverTask(ids,0,binding?.id);
    const requested=eligible.map(u=>u.id);
    // 同一句重复送达时沿用这一次掩护，尤其不能清掉随后追加的候令。
    for(const [id,link] of coverLinks){
      if(failedPrior||link.pinnedId!==binding?.id||!sameCrew(link.protectedIds,ids))continue;
      const live=activeCover(id);
      if(!live||!sameCrew(live.acceptedIds,requested))continue;
      CTX.link={kind:'cover',id};
      const feedback=coverNames(requested)+'部正在执行这项掩护，保留原路线和候令。';
      emit(src,feedback,'EXECUTED');
      cmdLogCommit({at:sim.simTime,text:src,status:'EXECUTED',interp:feedback,feedback,coverId:id,unchanged:true});
      ui.flush();return;
    }
    const r=sim.orderTaskCover(requested,ids,task);
    if(r.coverId&&r.acceptedIds.length){
      dropTasks(r.acceptedIds);
      const route=routeForCover(ids,task);
      if(route.length!==ids.length)sim.updateTaskCover(r.coverId,task,route);
      const state=sim.getTaskCover(r.coverId);
      const link={coverIds:r.acceptedIds.slice(),protectedIds:ids,afterSeq,pinnedId:binding?.id,
        targetName:coverNames(ids),site:binding?.site,startedAt:sim.simTime,events:[],
        assigned:state.members.map(({unitId,orderRevision})=>({unitId,orderRevision})),
        route:route.join('/'),signature:JSON.stringify(task)};
      noteCover(link,state,'接受掩护令');
      coverLinks.set(r.coverId,link);
      CTX.link={kind:'cover',id:r.coverId};
    }
    const who=r.acceptedIds.map(simUnit).filter(Boolean);
    const targetName=protectedUnits.length===1?protectedUnits[0].name:adj()?.grp(protectedUnits)||protectedUnits.map(u=>u.name).join('、');
    const whoName=who.length===1?who[0].name:adj()?.grp(who)||who.map(u=>u.name).join('、');
    const stateText={guarding:'正在就近警戒',advancing:'正在前出掩护',engaging:'正在迎敌',perimeter:'正在营外警戒'};
    const coverFeedback=who.length
      ?`${whoName}已受令掩护${targetName}${binding?'夺取'+binding.site+'，本次占领后就地警戒':''}。${stateText[r.state]||''}`
      :(r.reason||'没有部队接受掩护命令。');
    const feedback=failedPrior?`前令未下达：${prior.feedback||'任务未执行'}；${coverFeedback}`:coverFeedback;
    lastIntents.push({act:'TASK_COVER',ids:r.acceptedIds.slice(),protectedIds:ids,task,coverId:r.coverId});
    emit(src,feedback);
    cmdLogCommit({at:sim.simTime,text:src,status:who.length?(who.length<eligible.length?'PARTIAL':'EXECUTED'):'FAILED',interp:feedback,feedback});
    ui.flush();
  }
  function inCommanderCoverGroup(u){
    return u===api.sim.commander;
  }
  const CTX={taskings:[],focus:null,link:null};
  let missions=null;
  // 会变成"一件事"的动作。REPORT/STOP 不算：前者是问话，后者是收摊（它要清掉任务，不是新建）。
  const TASK_KINDS=['MOVE','DEFEND','ATTACK','CAPTURE','RALLY','STANCE_ON','STANCE_OFF','RETREAT','FOLLOW','GUARD_ME'];
  const TASK_FINAL=['done','lost','superseded'];
  // 状态类与跟随类是**持续**的：没有"办完"，只有被覆盖或部队没了。
  const TASK_STICKY=['STANCE_ON','STANCE_OFF','FOLLOW','GUARD_ME'];
  function simUnit(id){return api.sim.units.find(u=>u.id===id)||null;}
  function unitAlive(u){return !!u&&u.hp>0&&!u.isRouted;}
  // C1：占领据点只认 sim.sites 里的真实站点（ID / holder / control）。
  //   地标别名与默认据点（OBJ）在这里映射到真实站点；查不到就返回 null，由调用方追问，
  //   不给任意 MOVE 猜占领意图，也不许拿坐标矩形代替站点的实际控制。
  function siteById(sim,id){
    const sites=(sim&&sim.sites)||[];
    return id?sites.find(s=>s.id===id)||null:null;
  }
  function captureSiteOf(sim,lm,locId){
    if(!sim||!sim.sites||!sim.sites.length)return null;
    const id=(lm&&lm.id)||locId;
    const byId=siteById(sim,id);
    if(byId)return byId;
    if(lm){
      const byName=sim.sites.find(s=>s.name===lm.name);
      if(byName)return byName;
      const cx=Math.round(lm.x),cy=Math.round(lm.y);
      if(Number.isFinite(cx)&&Number.isFinite(cy)){
        const byRect=sim.sites.find(s=>cx>=s.x1&&cx<=s.x2&&cy>=s.y1&&cy<=s.y2);
        if(byRect)return byRect;
      }
    }
    return null;
  }
  function siteCapturedByBlue(sim,site){
    const intel=site&&sim.siteIntel(site.id);
    return intel?.mode==='live'&&intel.owner==='blue';
  }
  function activeMember(t,id){
    return t.units.includes(id)&&(t.missionId?missions?.activeMember(t.missionId,id):
      !t.revisions||t.revisions.get(id)===api.sim.read.orderRevision(id));
  }
  // 只按实际受令版本续接。领军等绕过文本入口的改派也必须即时生效。
  // 停令的副本只供续令，不在活动任务、职责或撤销栈里占位。
  function stillAssigned(t){
    if(!t.revisions)return t;
    const units=t.units.filter(id=>activeMember(t,id));
    if(units.length===t.units.length)return t;
    return {...t,units,phase:units.length?t.phase:t.units.some(id=>unitAlive(simUnit(id)))?'superseded':'lost'};
  }
  function taskVersions(ids){
    return new Map(ids.map(id=>[id,api.sim.read.orderRevision(id)]));
  }
  // phase 的**唯一**推导点（契约 §3.2）。判据全部读 d 层事实，不用时钟——
  //   66 定的时间纪律是"只有一条时间路径"，再引入一套倒计时就是第二套真相。
  //   也不许有 expired：只有"办完了"和"没了"。
  function syncPhase(tasks=CTX.taskings){
    const LM=api.sim.LANDMARKS||[];
    let fog;
    const seen=id=>id&&(fog??=api.sim.enemyFogState()).get(id)?.mode==='live';
    for(const t of tasks){
      if(TASK_FINAL.includes(t.phase)||t.missionId)continue;
      const current=stillAssigned(t);
      if(current!==t){
        t.phase=current.phase;t.units=current.units;
        if(!t.units.length)continue;
      }
      const us=t.units.map(simUnit).filter(Boolean);
      const live=us.filter(unitAlive);
      if(!us.length||!live.length){t.phase='lost';continue;}
      const engaged=live.some(u=>seen(u.targetId));
      const moving=live.some(u=>u.path&&u.path.length);
      if(TASK_STICKY.indexOf(t.kind)>=0){t.phase=engaged?'engaged':'holding';continue;}
      if(t.kind==='ATTACK'){
        t.phase=api.sim.read.defeatConfirmed(t.foe)?'done':engaged?'engaged':
          (moving||seen(t.foe))?'moving':'paused';
        continue;
      }
      // C1：占领任务的完成只认指定营地我方实际控制（SIM.sites 的 ID/holder/control）。
      //   不看 progress 绝对值，也不看"全员距中心 1.5 格"——那是到达，不是占领完成。
      //   敌方已占满、部队受阻或阵亡都不能算完成，也不积压为稍后误执行的计划。
      if(t.kind==='CAPTURE'){
        const sid=t.dest&&(t.dest.siteId||t.dest.id);
        const site=siteById(api.sim,sid);
        if(site){
          if(siteCapturedByBlue(api.sim,site)){t.started=true;t.phase='done';continue;}
          if(moving){t.started=true;t.phase=engaged?'engaged':'moving';continue;}
          const intel=api.sim.siteIntel(sid);
          if(engaged||(intel?.mode==='live'&&intel.contested)){t.phase='engaged';continue;}
          t.phase=t.started?'paused':'issued';continue;
        }
      }
      if(moving){t.started=true;t.phase=engaged?'engaged':'moving';continue;}
      if(engaged){t.phase='engaged';continue;}
      if(t.kind==='DEFEND'&&live.some(u=>u.hold)){t.phase='holding';continue;}
      if(t.dest&&t.dest.type==='place'){
        // 137：目的地存了坐标就用存的那个（过河的目标是对岸桥头，不是地标的中心）。
        //   用中心判"到位"会让一队真过了河的兵永远停在 paused——它会站在对岸
        //   却报告"还没到北桥"，然后「继续」被反复触发。
        const l=(typeof t.dest.x==='number')?t.dest:LM.find(x=>x.id===t.dest.id);
        if(l&&live.every(u=>Math.abs(u.x-l.x)<=1.5&&Math.abs(u.y-l.y)<=1.5)){t.phase='done';continue;}
        // 113+：**有目的地、没到位、也不动了**——这不是"办完"，是"被停住/被挡住"。
        //   原来走到下面的兜底一律记 done，于是「全军去北桥」「全军停止」「继续」这一串里
        //   最后那句永远接不上：focus 已经 done，b 层只能回"刚才那条已经办完"（卷子 B04/A20）。
        //   新相位 paused 不在 TASK_FINAL 里，所以"继续"能接着发；到位那条分支在上面，照旧 done。
        if(l){t.phase=t.started?'paused':'issued';continue;}
      }
      // 走到这里说明没有任何 d 层事实支持"还在动"——发过令就是办完了，没发出去还算刚下单。
      t.phase=t.started?'done':'issued';
    }
  }
  // 历史可限长，仍在执行的任务及其关联不能被无关新令挤掉。
  function trimTasks(){
    let left=20;
    if(CTX.taskings.length>left)CTX.taskings=CTX.taskings.slice().reverse()
      .filter(t=>!TASK_FINAL.includes(t.phase)||(left--)>0).reverse();
  }
  function releaseTasks(ids,reason){
    if(!ids.length)return;
    stopCoversFor(ids,reason);
    releaseQueues(ids);
    missions?.release(ids,reason);
    for(const t of CTX.taskings){
      if(TASK_FINAL.includes(t.phase))continue;
      const rest=t.units.filter(id=>!ids.includes(id));
      if(!rest.length)t.phase='superseded';
      else if(rest.length!==t.units.length)t.units=rest;
    }
  }
  function noteTasking(cmd,list,lm,src){
    const i=TASK_KINDS.indexOf(cmd.action);
    if(i<0){
      // 这些动作在执行层确实接走了部队。许可、语气、加速等开关不接管路线。
      if(['STOP','RIVER_ON','ADVANCE','RECON','CHARGE'].includes(cmd.action)){
        const ids=list.map(u=>u.id),f=CTX.focus;
        const stopped=cmd.action==='STOP'&&f&&!f.missionId&&!TASK_FINAL.includes(f.phase)
          &&!['STANCE_ON','STANCE_OFF'].includes(f.kind)?f.units.filter(id=>ids.includes(id)):[];
        dropTasks(ids);
        if(executingQueue)return;
        CTX.link=null;
        CTX.focus=stopped.length?{...f,units:stopped,stopped:true,phase:'superseded',revisions:taskVersions(stopped)}:null;
      }
      return;
    }
    const ids=list.filter(unitAlive).map(u=>u.id);
    if(!ids.length)return;
    if(cmd.action==='STANCE_ON'||cmd.action==='STANCE_OFF'){
      // 列阵只改变姿态，不能收回已经授予的目标、护送关系或后续排队。
      for(const prior of CTX.taskings)if(['STANCE_ON','STANCE_OFF'].includes(prior.kind)&&!TASK_FINAL.includes(prior.phase)){
        const keep=prior.units.filter(id=>!ids.includes(id));
        if(keep.length)prior.units=keep;else prior.phase='superseded';
      }
    }else releaseTasks(ids,'分队接到新令');
    const site=cmd.action==='CAPTURE'?captureSiteOf(api.sim,lm,cmd.locId):null;
    const dest=lm?{type:'place',id:site?site.id:lm.id,x:lm.x,y:lm.y,siteId:site?site.id:null}
      :(cmd.locId?{type:'place',id:cmd.locId,siteId:site?site.id:null}:null);
    const t={id:'T'+(++taskSeq),seq:taskSeq,kind:cmd.action,units:ids,
      dest:dest,foe:cmd.foeId||null,phase:'issued',
      pinned:!['STANCE_ON','STANCE_OFF'].includes(cmd.action)&&
        ((!!cmd.scopedSubject&&cmd.scopedSubject.pinned!==false)||cmd.explicitNamed?.kind==='ordinal'),
      revisions:cmd.missionId?null:taskVersions(ids),missionId:cmd.missionId||null,
      src:{text:src||'',logN:CMD_LOG.length},
      derivedFrom:cmd.derivedFrom||null,
      createdAt:api.sim.simTime,updatedAt:api.sim.simTime,started:false};
    CTX.taskings.push(t);
    if(!executingQueue){CTX.focus=t;CTX.link=null;}
    trimTasks();
    return t;
  }
  // 撤销/取消时把受影响的任务标掉：不清掉的话，下一句「继续」会把它复活（契约 §3.6）。
  function dropTasks(ids){
    releaseTasks(ids,'分队任务已取消');
  }
  function lastLiveTask(){
    syncPhase();
    const t=!CTX.link&&CTX.focus;
    return t&&!TASK_FINAL.includes(t.phase)&&!t.missionId?t:null;
  }
  // b 层只看这个：浅拷贝，改不动 c 的状态。
  function ctxView(){
    // 查询只在快照上推导，界面刷新频率不参与任务推进。
    const tasks=CTX.taskings.map(t=>({...t}));
    syncPhase(tasks);
    const f=!CTX.link||CTX.link.id===CTX.focus?.missionId?CTX.focus:null;
    const focus=f?.stopped?stillAssigned(f):tasks.find(t=>t.id===f?.id);
    if(focus?.missionId&&!TASK_FINAL.includes(focus.phase))
      focus.units=focus.units.filter(id=>activeMember(focus,id));
    const exactCrew=newGroups();
    const cp=t=>t?{id:t.id,kind:t.kind,units:t.units.slice(),pinned:!!t.pinned,exactCrew,
      dest:t.dest?Object.assign({},t.dest):null,foe:t.foe,phase:t.phase}:null;
    return {taskings:tasks.map(cp),focus:cp(focus?.units.length&&(focus.phase!=='superseded'||focus.stopped)?focus:null)};
  }
  function taskLabel(t){
    if(!t)return '';
    const names=t.units.map(id=>{const u=simUnit(id);return u?u.name:id;}).join('、');
    const place=t.dest&&t.dest.type==='place'?U.landmarkById(t.dest.id):null;
    const foe=t.foe?U.foeName(t.foe):null;
    return `${names}${U.CMD_VERBS[t.kind]||''}${place?place.name:(foe||'')}`;
  }
  // 「撤销上一条」—— 必须在 b 层之前截住：`撤` 字命中 RETREAT 词表，
  //   以前玩家说要撤销，部队真的就撤退了（契约 §3.6 点名的高危误读）。
  //   只认"撤销 + 上一条"这种**整句**说法，不碰普通的「取消」（那是 STOP，另行清账）。
  const REVOKE_RE=/^(撤销|撤回|作废|取消)(掉)?(上一条|上一道|上一条命令|刚才那条|刚才那条命令|刚才的命令|上条)(命令)?$/;
  const REVOKE_RE2=/^(刚才那条|刚才|上一条|上条)(不算|作废|不要了|撤回)(吧|了)?$/;

  // ── 修正上一条（85，契约 §3.6）────────────────────────────────────
  // 「不对，是南桥」＝**撤回上一条、改执行新的**，回执点名撤了什么、改成什么。
  // 只认句首的修正语：句中随便一个"不是"（"不是那座桥，是这座"也算改，但"他们不是敌人"不是命令）
  //   都会把闲聊接成改令，所以收成整句式，且后面必须真的能落到地点/目标上才动手。
  const REVISE_RE=/^(不对|不是|错了|说错|我说错|我是说|我是想|改成|改为|换成|应该是|应当是|而是|换个|换一个)/;
  // 修正只改一处：地点（去/守/占）或目标（打）。动作沿用上一条——
  //   玩家说"不对，是南桥"时，他改的是**去哪儿**，不是"改成什么都不做"。
  // 恢复实际分队名单，不把生成的文本再递交为新的玩家输入。

  // ── 改令的**唯一判定**（118，契约 §3.6）───────────────────────────────
  // 三类改令，只看玩家原话与 CTX，**不执行**：
  //   ① 撤销     「撤销上一条」「刚才不算」              → 撤掉，没有新令
  //   ② 否定前令 「别守了，上桥」「不用全军，骑兵队去就行」→ 撤掉，执行后半句
  //   ③ 修正     「不对，是南桥」「换成敌主将队」        → 撤掉，动作沿用上一条
  //
  // **为什么必须抽出来**：改令的活儿全在 c 层，而 A/B 卷子量的是 `U.parse` + `planOf`。
  //   于是「换成敌主将队」真实执行是**对的**（8 支围攻敌主将队），卷子却判 0——
  //   b 层只吐出一个 foeId，没有动作。尺子量错了地方，比被测对象出错更麻烦：
  //   它会把一条不存在的缺陷写进台账（90 的假挂账就是这么来的）。
  //   现在这一处判断，submitText 拿去执行、spoken_judge 拿去量分。
  //
  // 铁律：**没有后半句就不是改令**。「别追」「别守南桥了」是停下，交给 b 层；
  //   否则玩家一句"别追"会被改写成一条凭空的新命令。
  const NEG_REPLACE=/^(别|不用|不要|甭|不必|停止)(再)?(守|驻守|守着|防守|攻击|打|进攻|占领|追|追着|前进|后撤|撤退|撤)(着|了|啦|吧)*(.*)$/;
  const NEG_NARROW=/^(不用|不要|别|不是)(全军|全体|所有人|大家|各队|全部)(.*)$/;
  const stripLead=s=>(s||'').replace(/^[，,、。；;：:\s]+/,'').replace(/[。！!，,]+$/,'');
  // 后半句缺件沿用上一条：改令的本义就是"只说要变的那部分"。
  //   「骑兵队去就行」没说去哪 → 还是上一条的北桥；「上桥」没说谁去 → 还是上一条那几支。
  function exactTaskSubject(cmd,task){
    cmd.unitIds=task.units.slice();cmd.leaderId=null;
    cmd.explicitNamed=null;cmd.explicitCollective=null;
    cmd.completedSubject={source:'ctx',kind:'revise',from:task.id,unitIds:cmd.unitIds.slice()};
    if(newGroups())cmd.scopedSubject={source:'ctx',pinned:!!task.pinned,unitIds:cmd.unitIds.slice()};
    return cmd;
  }
  function fillFromTask(cmd,task){
    if(!task||!cmd)return cmd;
    if(!cmd.leaderId&&!cmd.unitIds?.length)exactTaskSubject(cmd,task);
    if(!cmd.locId&&!cmd.foeId){
      if(task.dest&&task.dest.type==='place')cmd.locId=task.dest.id;
      else if(task.foe)cmd.foeId=task.foe;
    }
    return cmd;
  }
  // ③ 修正：算出一条"撤掉旧的、改成什么"的新命令文本（不执行）。
  //   动作沿用上一条，只换地点或目标——玩家说"不对，是南桥"，改的是去哪儿。
  function reviseText(src){
    const rv=U.cmdNorm(src||'');
    const hit=REVISE_RE.exec(rv);
    if(!hit)return null;
    const focus=lastLiveTask();
    if(!focus)return null;
    // 剥掉修正语，剩下的是新宾语；"是/去/到/往"这类连接字也一并剥
    const rest=rv.slice(hit[0].length).replace(/^[，,。、\s]+/,'')
      .replace(/^(是|成|为|去|到|往|在|就|要)/,'');
    // 反问句不算改令：「不是让你守北桥吗」剥完剩下"让你守北桥吗"，
    //   它照样能认出地点，照着改就成了一条凭空的多余命令。
    if(!rest||/[吗呢么？?]/.test(rest))return null;
    const p=U.parse(rest);            // 只借它认地点/目标，动作以上一条为准
    const newLoc=p&&p.cmd?p.cmd.locId:null;
    const newFoe=p&&p.cmd?p.cmd.foeId:null;
    const kind=focus.kind;
    const sim=api.sim;
    // 158：判"这条任务是不是全军"要按**可受令名单**（不含主将队）——
    //   任务里本来就没有主将队，拿"全部活着的"去比永远凑不满，
    //   「换成敌主将队」于是把主语写成七个名字，而不是「全军」。
    const coverAll=(()=>{
      const live=sim.units.filter(u=>u.hp>0&&!u.isRouted&&u!==sim.commander);
      return live.length&&live.every(u=>focus.units.indexOf(u.id)>=0);
    })();
    const who=coverAll?'全军':focus.units.map(id=>{const u=simUnit(id);return u?u.name:id;}).join('、');
    let newText=null,newName=null;
    if(newFoe&&(kind==='ATTACK'||kind==='FOLLOW')){
      newName=U.foeName(newFoe);newText=`${who}攻击${newName}`;
    }else if(newLoc){
      const lm=U.landmarkById(newLoc);
      const verb=U.CMD_VERBS[kind]||U.CMD_VERBS.MOVE;
      if(lm){newName=lm.name;newText=`${who}${verb}${lm.name}`;}
    }
    return newText?{focus,newText,newName}:null;
  }
  function correctionOf(src){
    const n=U.cmdNorm(src||'');
    if(!n)return null;
    if(REVOKE_RE.test(n)||REVOKE_RE2.test(n))return {kind:'revoke',cmds:[]};
    const focus=lastLiveTask();
    if(!focus)return null;      // 没有上一条 → 不是改令，交回普通解析
    // ② 否定前令
    const m=NEG_REPLACE.exec(n)||NEG_NARROW.exec(n);
    if(m){
      const rest=stripLead(m[m.length-1]);
      // 后半句必须**真能解析出动作**：否则「别守南桥了」会被当成"新令＝南桥了"。
      if(rest){
        const p=U.parse(rest);
        if(p&&p.cmd&&p.cmd.action&&!p.clarification_required)
          return {kind:'replace',focus,rest,cmds:[fillFromTask(p.cmd,focus)]};
      }
      return null;              // 没有后半句 → 普通否定（停下），交给 b 层
    }
    // ③ 修正
    const rv=reviseText(src);
    if(!rv)return null;
    const c=U.parse(rv.newText)?.cmd;
    const cmds=c?.action?[newGroups()?exactTaskSubject(c,rv.focus):c]:[];
    return {kind:'revise',focus:rv.focus,newName:rv.newName,newText:rv.newText,cmds};
  }

  // ── 追问对话状态机 ──
  // 只挂一条待补全命令。玩家回答缺的那一件即可：
  //   · 回答本身带动作词 → 当成一条新命令重新解析；说"取消"放弃；
  //   · 回答编号（"2"/"第二个"）→ 从本轮追问的编号选项里取；
  //   · 容错：问目标时答裸兵种（"弓兵"）指向敌方那一支；问地点时答类别（"桥"）
  //     命中多座就带编号重问"1.北桥 2.南桥"，而不是报"没听懂"。
  let cmdPending=null;   // {cmd, question, src, source, options:[{id,label}] | null, chain:[cmd] | null}
  // ── 134：语音命令的作用范围 ─────────────────────────────────────────────
  // 上司原话：「语音命令控制的是其他部队，不对主将队生效，主将队只通过手动控制。」
  // 为什么放在这里而不是解析层：玩家最常说的一句是「全军去北桥」，而"全军"在 b 层
  //   是一个 `ALL` 记号，展开发生在 `cmdResolveUnits`（执行侧）。在解析层剔主将名字
  //   剔不掉 ALL，只有到了"这把命令到底点了哪几支部队"这一步才剔得干净。
  // `curIsVoice` 是模块级的：追问补全、组合句分段、plan 拆步都在同一串同步调用里，
  //   逐层传参会漏（`planOf` 会把 cmd 复制成 plan 里的对象，挂在 cmd 上的标记会丢）。
  let curIsVoice=false;
  function cmdClarify(cmd,question,src,options){
    cmdPending={cmd,question,src,source:curIsVoice?'voice':'text',options:options||null,chain:cmdPending&&cmdPending.chain||null};
    askTurn(question,src);   // 79：上屏由副将的 screen 负责，这里不再二次 echo
  }
  function cmdReAsk(question,options){   // 同一个对话里换一批候选（如"桥"→两座桥），不另记日志
    cmdPending.question=question;cmdPending.options=options;
    askTurn(question,cmdPending.src);
  }
  function cmdClearPending(){cmdPending=null;api.ui.clearAsk();}

  // 171c/172：原话里有没有点名（b 注册表认得的**完整**将名/字）。只查 cmdNorm 后的原话，
  //   不经过 parse——parse 会先做 resolveEllipsis，把上一批主语补进「守住」这类短令，
  //   拿那个 leaderId 判"这是新命令"就会冲掉追问。单字"张"拼不成"张飞"，不算点名。
  function namedLeaderInRaw(raw){
    const reg=U.registry&&U.registry();
    const leaders=(reg&&reg.leaders)||[];
    const names=leaders.map(l=>l.name).filter(Boolean)
      .concat(leaders.map(l=>l.courtesy).filter(Boolean));
    if(!names.length)return false;
    const hits=U.cmdFindSpans(U.cmdNorm(raw),names);
    const byId={};
    for(const h of hits)(byId[h.id]=byId[h.id]||[]).push(h);
    for(const id in byId){
      const word=names[+id];
      if(!word)continue;
      const got=byId[id].sort((a,b)=>a.start-b.start).map(h=>h.w).join('');
      if(got===word)return true;
    }
    return false;
  }
  // 171：入口域外判定以 b 的结果为准，c 不另建词表。
  // 原来在省略还原之前就拿**原话**问 U.isOffTopic(src)：「张飞再往东」接上 ctx 后
  //   b 明明解析出 MOVE + 张飞，原话却因为"再往东"没进 b 的域内证据表，被整句没收。
  // 现在先问 b 两件事：parse 有没有给出动作或主语；原话里有没有 b 注册表认得的**完整**将名
  //   （单字"张"拼不成"张飞"，仍算闲话）。b 也认不出时才用原话词表兜底。
  function bKnowsBattle(raw){
    let p=null;
    try{ p=U.parse(raw); }catch(_){}
    const c=p&&p.cmd;
    if(c&&(c.action||c.leaderId||c.foreignLeaderSubject||(c.unitIds&&c.unitIds.length)))return true;
    return namedLeaderInRaw(raw);
  }
  function duties(){
    const out={};
    if(api?.sim?.result)return out;
    for(const t of CTX.taskings){
      if(!t.pinned||TASK_FINAL.includes(t.phase)||t.missionId)continue;
      for(const id of t.units)if(activeMember(t,id))out[id]='点名';
    }
    for(const [coverId,link] of coverLinks)for(const id of activeCover(coverId)?.acceptedIds||[])
      out[id]=link.pinnedId?'护营':'护卫';
    for(const q of queues)if(q.idx<q.plan.steps.length)for(const [id,rev] of q.versions)
      if(rev!=null&&api.sim.read.orderRevision(id)===rev)out[id]=q.idx?'续令':'候令';
    // 在两次任务核对之间，领军、溃退和改派也可能刚刚收回旧岗位。
    const roles=m=>{for(const p of m.posts)if(api.sim.read.postActive(p.id,p.orderId))out[p.id]=p.label;};
    for(const m of missions?.read()||[])roles(m);
    for(const a of missions?.reinforcements()||[])roles(a);
    return out;
  }
  function escorts(){
    const rows=[];
    if(api?.sim?.result)return rows;
    for(const [id,link] of coverLinks){
      const state=activeCover(id);
      if(state)rows.push(coverView(id,link,state));
    }
    return rows;
  }
  // 同步完成已获准的交接或撤回原任务，只续接操作前仍匹配的队列版本。
  // 不要把领军等外部改派追记成当前队列自己的动作。
  function continueOrder(ids,action){
    const sim=api.sim;
    if(!queues.size)return action();
    const prior=[];
    for(const q of queues)for(const id of ids){
      const version=q.versions.get(id);
      if(version!=null&&version===sim.read.orderRevision(id))prior.push({q,id,version});
    }
    const result=action();
    for(const {q,id,version} of prior){
      const now=sim.read.orderRevision(id);
      if(now!=null&&queues.has(q)&&q.versions.get(id)===version)q.versions.set(id,now);
    }
    return result;
  }
  function wireMissions(sim){
    const enabled=!/(?:^|[?&])delegation=0(?:&|$)/.test(globalThis.location?.search||'');
    const queued=id=>queues.size>0&&[...queues].some(q=>q.versions.has(id));
    return MISSION.create({
      sim,enabled,queued,continueOrder,splitUnits,notify:text=>sim.toast(text),
      record:(id,ids,site,src,action='CAPTURE')=>action==='ATTACK'?
        noteTasking({action,foeId:site.id,missionId:id},ids.map(simUnit),null,src):
        noteTasking({action,locId:site.id,missionId:id},ids.map(simUnit),sim.read.places().find(p=>p.id===site.id),src),
      claim:ids=>releaseTasks(ids,'分队已归建'),
      assigned:(id,arriving)=>CTX.taskings.some(t=>!TASK_FINAL.includes(t.phase)&&!['STANCE_ON','STANCE_OFF'].includes(t.kind)&&
        activeMember(t,id)&&!(Array.isArray(arriving)&&t.kind==='MOVE'&&!t.pinned&&!t.missionId&&
          t.units.length===arriving.length&&arriving.every(k=>t.units.includes(k)))),
      locked:id=>CTX.taskings.some(t=>t.pinned&&!TASK_FINAL.includes(t.phase)&&activeMember(t,id))
        ||queued(id)
        ||[...coverLinks.keys()].some(k=>activeCover(k)?.acceptedIds.includes(id))
    });
  }
  function submitMission(req,src){
    const {sim,ui}=api;
    const finish=out=>{
      const acceptedIds=out.acceptedIds||[];
      if(out.parts){
        if(acceptedIds.length)lastSubjects=acceptedIds.map(simUnit);
        lastIntents.push(...out.parts);
        lastRefusals.push(...(out.rejected||[]));
      }else if(acceptedIds.length){
        if(['rotate','takeOver','resume','resumeSplit'].includes(req.kind))releaseQueues(acceptedIds,'已按玩家新令改派');
        lastSubjects=acceptedIds.map(simUnit);
        const defend=out.bridge||['cancelRotation','rotate','aid','resumeAid'].includes(req.kind)||
          (req.kind==='takeOver'&&out.posts?.some(p=>p.role==='relief'));
        const act=['cancel','cancelAid','cancelPin','cancelRing'].includes(req.kind)?'STOP':
          out.foeId?'ATTACK':out.returning?'RETREAT':defend?'DEFEND':'CAPTURE';
        lastIntents.push({act,missionId:out.id,
          ids:acceptedIds,plannedIds:out.plannedIds||acceptedIds,acceptedIds,
          ...(out.foeId?{foe:out.foeId}:{}),
          at:out.siteId?{id:out.siteId}:null,posts:out.posts||[],rejected:out.rejected||[]});
      }else if(out.rejected)lastRefusals.push(...out.rejected);
      if(out.status==='CANCELLED')CTX.link={kind:'closed'};
      else if(out.id&&['EXECUTED','PARTIAL'].includes(out.status)){
        const kind=['secure','via','split','ring','pin','aid','rotate'].includes(req.kind)?req.kind:'adjust';
        CTX.link={kind,id:out.id};
        if(kind==='rotate')CTX.link.reliefId=missions.read().find(m=>m.id===out.id)?.rotation?.orderId;
      }
      emit(src,out.feedback,out.status);
      cmdLogCommit({at:sim.simTime,text:src,status:out.status,interp:out.feedback,
        missionId:out.id,feedback:out.feedback,missionAction:req.kind});
      ui.flush();
    };
    const fail=feedback=>finish({status:'FAILED',feedback});
    if(req.kind==='coverStatus')return manageCover(req,src);
    if(req.kind==='reject')return fail(req.message);
    syncPhase();
    if(req.kind==='escort')return escortMission(req,src,fail);
    if(req.kind!=='secure')return finish(missions.operate(req,src));
    const choices=sim.sites.map(s=>s.name);
    const leaders=(U.registry().leaders||[]).filter(l=>l.side!=='red'&&l.id!==sim.commander?.id);
    if(!choices.length||!leaders.length)return fail('本局没有可委派夺守的将领或营地。');
    const site=sim.sites.find(s=>s.name===req.place);
    if(!req.who||!site){
      const field=req.who?'place':'who';
      const names=field==='place'?choices:leaders.map(l=>l.name);
      const question=(field==='who'?'由哪位将领夺守？':req.place?'本图找不到该营地，请选一个。':'夺取并守住哪座营地？')+U.numbered(names);
      cmdClarify({action:'CAPTURE',unitIds:[],unsupported:[],__missing:'mission'},question,src);
      cmdPending.mission={req,field,names};
      cmdLogCommit({at:sim.simTime,text:src,status:'CLARIFY',interp:'',feedback:question});
      ui.flush();return;
    }
    const out=missions.start(req.who,sim.siteIntel(site.id),src);
    finish({...out,siteId:site.id});
  }
  function tryMission(src,opts){
    const ring=U.ringIntent(src),pin=!ring&&U.pinIntent(src),via=!ring&&!pin&&U.viaIntent(src);
    const pair=ring||pin||via?null:U.missionPair(src);
    if(pair){
      if(pair.error){
        submitSeq++;
        if(cmdPending)cmdClearPending();
        submitMission({kind:'reject',message:pair.error},src);
        return true;
      }
      submitText(pair.first,opts);
      const prior=CMD_LOG.at(-1);
      if(!['EXECUTED','PARTIAL'].includes(prior?.status))return true;
      if(pair.escort)submitMission(pair.escort,src);
      else submitCover(src,pair.actor,pair.target,prior);
      return true;
    }
    // 复合句先按原有掩护语法拆开，避免把两条独立命令吞成一个地点。
    if(!pin&&!via&&/[，,；;].+掩护/.test(src)&&!/[别不禁]|接防|接替|换防|增援|驰援|分守|分兵|兵分/.test(src))return false;
    let req=ring||pin||via||U.missionIntent(src);
    const pending=cmdPending?.mission;
    if(!req&&pending){
      const text=U.cmdNorm(src);
      const n=Number(text)||'一二三四五六七八九'.indexOf(text)+1;
      const answer=pending.names[n-1]||text;
      const who=U.missionSubject(answer);
      if(/^(?:取消|算了|撤销|不要了)$/.test(text)){
        cmdClearPending();
        const feedback='已放弃本次追问，原令不变。';
        emit(src,feedback);cmdLogCommit({at:api.sim.simTime,text:src,status:'CANCELLED',interp:feedback,feedback});
        api.ui.flush();return true;
      }
      if(!who&&!pending.names.includes(answer)&&U.parse(src).cmd.action){
        cmdClearPending();return false;
      }
      req={...pending.req,[pending.field]:pending.field==='who'?who:answer};
    }
    if(!req)return false;
    if(cmdPending)cmdClearPending();
    submitSeq++;  // 旧的异步语义补全不能盖掉这次委派
    submitMission(req,src);
    return true;
  }
  function escortMission(req,src,fail){
    if(!req.who||!req.protected||req.who.leaderId===req.protected.leaderId)
      return fail('请分别指明掩护方和受保护的将领。');
    const site=api.sim.sites.find(s=>s.name===req.place);
    if(!site)return fail('未找到这次夺营的目标，请核对营地。');
    const group=simUnit(req.protected.leaderId)?.group;
    // 只保护点名范围与本次实际受令者的交集，不能由同组其他分队扩大带路名单。
    const guarded=id=>simUnit(id)?.group===group&&unitAlive(simUnit(id))&&
      (req.protected.scope!=='unit'||req.protected.unitIds.includes(id))&&
      (req.protected.scope!=='others'||id!==req.protected.leaderId);
    const match=CTX.taskings.filter(t=>t.kind==='CAPTURE'&&t.dest?.siteId===site.id
      &&!t.secured&&!TASK_FINAL.includes(t.phase)&&t.units.some(guarded));
    if(match.length!==1)return fail(match.length?'存在多项夺营任务，请点明分队。':'该将领当前没有这项夺营任务，请先下达占营令。');
    const task=match[0];
    const protectedIds=task.units.filter(guarded);
    if(!protectedIds.length)return fail('没有仍在执行这项任务的分队。');
    submitCover(src,req.who.raw,req.protected.raw,null,{id:task.id,protectedIds,site:site.name});
  }
  // 上一句指向实际受理的命令。查询、失败和异步放行不改它，结束后不能向前捞其他军令。
  function recallSpecial(src,revoke){
    const link=CTX.link;
    const done=(feedback,status='FAILED')=>{
      emit(src,feedback,status);
      cmdLogCommit({at:api.sim.simTime,text:src,status,interp:feedback,feedback});
      api.ui.flush();
    };
    const gone=()=>done('上一令已结束或已交接，其他军令不变。请点名下达新令。');
    if(link.kind==='closed')return gone();
    if(link.kind==='queue'){
      const current=[...queues].find(q=>q.number===link.number);
      if(!current)return gone();
      if(revoke)return submitQueueRequest({kind:'cancel',number:link.number},src);
      const row=queueView(current);
      return done('仍按原队列执行。'+queueSummary(row),'EXECUTED');
    }
    if(link.kind==='cover'){
      const state=activeCover(link.id);
      if(!state?.acceptedIds.length)return gone();
      if(revoke)return manageCover({kind:'cancelCover',coverId:link.id},src);
      return done('原掩护仍在执行，受护部队的行动不变。','EXECUTED');
    }
    if(link.kind==='adjust')return done('上一令是任务调整。请明确要调整的将领、分队与任务，保留现有分工。');
    const {kind,id}=link;
    const rows=kind==='aid'?missions.reinforcements():missions.read();
    const row=rows.find(m=>kind==='split'?m.split?.id===id:m.id===id);
    if(!row)return gone();
    if(!row.posts.some(p=>api.sim.read.postActive(p.id,p.orderId))&&!row.waiting&&kind!=='split')return gone();
    const who={leaderId:row.leaderId,scope:'group'};
    const bound={who,instanceId:row.id,place:row.site};
    if(revoke){
      if(kind==='split')return submitMission({who,kind:'cancelSplit',splitId:id},src);
      if(kind==='rotate'){
        if(!row.rotation||row.rotation.orderId!==link.reliefId)return gone();
        return submitMission({...bound,kind:'cancelRotation'},src);
      }
      const cancel={aid:'cancelAid',ring:'cancelRing',pin:'cancelPin'}[kind]||'cancel';
      return submitMission({...bound,kind:cancel},src);
    }
    if(kind==='split')return done('分守各路独立，请点明将领和要继续的营地或桥头。');
    if(kind==='aid'){
      const stalled=row.posts.find(p=>p.stalled);
      if(stalled)return done('增援受阻，请点明原援军。如“继续'+unitName(stalled.id).replace('·','')+'的'+row.site+'增援”。');
      return done('对'+row.site+'的增援仍在执行，原定岗位和时限不变。','EXECUTED');
    }
    if(kind==='rotate')return done('换防需按实际交接阶段处理，请指明将领和营地。');
    if(row.waiting&&kind!=='ring')return submitMission({...bound,kind:kind==='pin'?'resumePin':'resume'},src);
    return done(row.leader+'部'+row.intent+row.site+'仍在执行，原分工不变。','EXECUTED');
  }
  // 转写追问本身不预占部队。玩家认可的是整句和当时的受令人员，不能趁回答时改派别人。
  const HEARD_TTL=15;
  let confirmedOrder=null;
  // 只记上一轮追问已失效。丢弃候选、人员、授权与时钟，不为迟到的回答再开计时窗口。
  // 否则“取消”会落到 STOP，“撤销”会撤掉另一道有效军令。下一句新令仍按原权限执行。
  let heardClosed=false;
  function heardState(choice){
    if(!choice?.unitIds?.length||choice.unitIds.includes(api.sim.commander?.id))return null;
    const ids=[...new Set([choice.leaderId,...choice.unitIds])],roles=duties();
    const members=ids.map(simUnit);
    if(members.some(u=>!unitAlive(u)||u.leader?.alive===false))return null;
    const rev=taskVersions(ids);
    if(ids.some(id=>rev.get(id)==null))return null;
    return JSON.stringify([api.sim.commander?.id,choice,members.map(u=>
      [u.id,u.name,u.person,u.group,u.type,u.leader?.name,rev.get(u.id),roles[u.id]])]);
  }
  function closeHeard(src,feedback,status='FAILED'){
    emit(src,feedback,status);
    cmdLogCommit({at:api.sim.simTime,text:src,status,interp:'',feedback});
    api.ui.flush();
  }
  function offerHeard(src,choice){
    if(cmdPending)cmdClearPending();
    if(choice.error)return closeHeard(src,choice.error);
    const stamp=heardState(choice);
    if(!stamp)return closeHeard(src,choice.unitIds.includes(api.sim.commander?.id)
      ?'主将本部须手动控制，请明确点名其他分队。':'该部当前不能完整受令，请确认将领和兵力后再下令。');
    const question='下令“'+choice.text+'”？说“确认”或“取消”，也可直接改令。';
    cmdClarify({__missing:'heard'},question,src,null);
    cmdPending.heard={stamp,expires:api.sim.simTime+HEARD_TTL};
    cmdLogCommit({at:api.sim.simTime,text:src,status:'CLARIFY',interp:'',feedback:question});
    api.ui.flush();
  }
  function submitText(raw, opts){
    const src=(raw||'').trim();
    if(!src)return;
    const {sim,ui}=api;
    lastIntents=[];lastSegments=null;lastRefusals=[];
    curIsVoice=!!(opts?.source==='voice'||cmdPending?.source==='voice');
    if(api.rec)api.rec('in',{text:src,t:sim.simTime});
    if(sim.result){tell('战斗已结束，刷新页面可再来一局。');cmdLogCommit({at:sim.simTime,text:src,status:'FAILED',interp:'',feedback:'战斗已结束'});ui.flush();return;}
    reconcileQueues();
    syncPhase();
    // 每一笔新输入都使前一笔迟到的语义补全失效，包括查询和撤销。
    submitSeq++;
    const reply=U.heardReply(src);
    if(heardClosed&&!cmdPending&&reply)
      return closeHeard(src,'追问已结束，各队原令不变。要停步请说“停下”或明确点名。');
    heardClosed=false;
    if(cmdPending&&!cmdPending.heard&&reply==='no'){
      // 普通追问也不能把第二个“取消”解释成停掉上一支队。标准回答沿用各任务自己的回执。
      heardClosed=true;
      if(/^(?:取消|算了|不用了|放弃)$/.test(src))return submitOrder(src,opts);
      cmdClearPending();
      return closeHeard(src,'已放弃待补全军令，各队原令不变。','CANCELLED');
    }
    if(cmdPending?.heard){
      const {src:original,heard}=cmdPending;
      cmdClearPending();
      heardClosed=!!reply;
      if(reply==='no')return closeHeard(src,'已放弃候选军令，各队原令不变。','CANCELLED');
      if(reply==='unclear')return closeHeard(src,'未确认，原令不变。请重说完整军令。');
      if(reply==='yes'){
        const current=U.heardChoice(original);
        if(sim.simTime>=heard.expires||heardState(current)!==heard.stamp)
          return closeHeard(src,'受令条件已变或确认超时，未调兵。请重说完整军令。');
        // 只收一笔输入。候选重走正式入口，权限、原有任务、队列和拒绝规则均不绕过。
        heardClosed=false;
        confirmedOrder={src,original,text:current.text};
        try{return submitOrder(current.text,{source:'voice'});}
        finally{confirmedOrder=null;}
      }
      curIsVoice=opts?.source==='voice';
    }
    if(opts?.source==='voice'){
      const choice=U.heardChoice(src);
      if(choice)return offerHeard(src,choice);
    }
    if(reply==='yes')return closeHeard(src,'当前没有待确认的军令，未调兵。');
    return submitOrder(src,opts);
  }
  function submitOrder(src,opts){
    const {sim,ui}=api;
    const words=U.cmdNorm(src),undo=REVOKE_RE.test(words)||REVOKE_RE2.test(words);
    // 必须先于续令、特殊任务、追问和分句。未认清的否定对象不能降成肯定命令。
    const warning=U.orderWarning(src,words);
    if(warning){
      emit(src,warning,'FAILED');
      cmdLogCommit({at:sim.simTime,text:src,status:'FAILED',interp:'',feedback:warning});
      ui.flush();return;
    }
    if((undo||U.wholeContinuation(words))&&/[?？]/.test(src)){
      const feedback='这是一句询问，军令不变。要执行请用明确口令。';
      emit(src,feedback,'FAILED');
      cmdLogCommit({at:sim.simTime,text:src,status:'FAILED',interp:'',feedback});
      ui.flush();return;
    }
    if(undo&&cmdPending)cmdClearPending();
    if(CTX.link&&(undo||U.wholeContinuation(words))){
      if(cmdPending)cmdClearPending();
      return recallSpecial(src,undo);
    }
    const request=U.queueIntent(src);
    if(request)return submitQueueRequest(request,src);
    if(tryMission(src,opts))return;
    if(api.sim.orderTaskCover){
      const request=U.coverIntent(src);
      if(request){
        if(cmdPending)cmdClearPending();
        submitSeq++;
        if(request.kind!=='cover')return manageCover(request,src);
        let prior=null;
        if(request.prior){
          submitText(request.prior,opts);
          prior=CMD_LOG.at(-1);
          if(!['EXECUTED','PARTIAL'].includes(prior?.status))return;
        }
        return submitCover(src,request.actor,request.target,prior);
      }
      if(cmdPending?.cmd.__missing==='cover'){
        const answer=U.cmdNorm(src);
        if(/^(?:取消|算了|撤销|放弃|不要了|不用了)$/.test(answer)){
          cmdClearPending();
          const feedback='已放弃本次掩护追问，原令不变。';
          emit(src,feedback);
          cmdLogCommit({at:sim.simTime,text:src,status:'CANCELLED',interp:'',feedback});
          ui.flush();return;
        }
        const next=U.parse(src).cmd;
        if(next.action&&(next.explicitNamed||next.explicitCollective))cmdClearPending();
        else {
          const subject=cmdPending.coverSubject,original=cmdPending.src;
          cmdClearPending();
          return submitCover(original+'（补充：'+src+'）',subject,src);
        }
      }
    }
    // ── 域外内容（2026-10-30 58，**暂用话术，等定稿**）────────────────────
    // 判据在 b 层 U.isOffTopic：这句话里一个战场成分都没有（部队/地点/军令动作/方位/距离…）。
    // 这里只管怎么说话。它和"没听懂"必须分开：
    //   没听懂 = 你在下令，但我缺件 → 进追问态，等你补；
    //   域外   = 这不是命令       → **不进追问态**，否则下一句会被当成答案吞掉。
    // 两处**必须让路**给追问的应答语法（否则"2"和"算了"会被当成无关内容）：
    //   正在等追问时，编号（"2"/"第二个"）和取消（"算了"）不是新命令，是回答。
    const answering=!!cmdPending&&(/^(取消|算了|不用了|放弃)/.test(src)||/^\d+$/.test(U.cmdNorm(src))||!!U.numberAnswer(U.cmdNorm(src)));
    // 171：b 已经认出主语/动作，或原话里有 b 注册表的完整将名，就不再按原话判域外。
    //   "in""一二三四五""张"这类 b 也认不出的，照旧走下面的域外话术。
    if(!answering&&!bKnowsBattle(src)&&U.isOffTopic(src)){
      // 域外也要进记录：这是训练集里最坏的一类（把命令当闲话＝没收玩家一句话），
      //   不能被"没走解析"这个实现细节漏掉。
      if(api.rec)api.rec('b',{text:src,parsed:{offTopic:true,cmd:{action:null,unitIds:[],foeId:null,locId:null,unsupported:[]},clarification_required:false}});
      // 已经在等追问时说了句无关的话：**不取消**那条命令，追问原样挂着，只在回执里提一句。
      const waiting=cmdPending?`\n（刚才那句还在等你补：${cmdPending.question}）`:'';
      emit(src,offTopicBody(src)+waiting,'OFFTOPIC');
      cmdLogCommit({at:sim.simTime,text:src,status:'OFFTOPIC',interp:'',feedback:'与战场无关，未作为命令'});
      ui.flush();return;
    }
    // 问答通道：玩家在问"为什么没动"这类问题，不是在下令。逐队报告状态与上次停下的原因。
    if(U.isQuestion(src)){
      // 83：问的是**敌方**（「敌人在哪」「敌情如何」）就走敌情汇报。
      //   为什么必须在这条分支里也判一次：问句在 c 层是**早退**的，根本不进 switch 的 REPORT 分支——
      //   只在 switch 里加，玩家看到的还是"我军都待命"（第一版就这么漏的）。
      const qc=U.parse(src).cmd;
      if(qc&&qc.reportFoe){
        const n=deliverFoeReport(src,qc.foeId);
        cmdLogCommit({at:sim.simTime,text:src,status:'EXECUTED',interp:'询问敌情',feedback:`回答了 ${n} 条目击`,followUp:false});
        ui.flush();return;
      }
      // 87：**战地问答也必须在早退分支里接**——问句根本不进 switch 的 REPORT 分支。
      //   83 的敌情问答就是在这里漏过一次（只在 switch 里加，玩家看到的仍是"我军都待命"）。
      if(qc&&qc.mapAnswer){
        emit(src,qc.mapAnswer);
        cmdLogCommit({at:sim.simTime,text:src,status:'EXECUTED',interp:'战地问答',feedback:qc.mapAnswer,followUp:false});
        ui.flush();return;
      }
      // 主动问到某部，只答该部。仍从 statusReport 读快照，不透出失视后的现况。
      let rows=sim.statusReport();
      const norm=U.cmdNorm(src);
      const asked=(U.registry?.().leaders||[]).filter(l=>l.side!=='red'&&
        ((l.name&&norm.includes(l.name))||(l.courtesy&&norm.includes(l.courtesy))));
      const scopedIds=qc?.scopedSubject?.unitIds;
      if(scopedIds?.length)rows=rows.filter(r=>scopedIds.includes(r.id));
      else if(/^(我(的|自己)?|主将(本部)?的?)(兵力|士气|精力|体力|血量|伤亡|情况)/.test(norm))
        rows=rows.filter(r=>r.id===sim.commander?.id);
      else if(asked.length){
        const ids=new Set(asked.map(l=>l.id));
        for(const group of sim.groupsOf?.('blue')||[])if(ids.has(group.leaderUnit))
          for(const id of group.members)ids.add(id);
        rows=rows.filter(r=>ids.has(r.id));
      }
      const lines=rows.map(r=>`${r.name}：${r.state}${r.advancing?`（正在向${r.advancing}推进）`:''}${r.lastStopReason?`（上次停下：${r.lastStopReason}）`:''} · 生命 ${Math.round(r.hp)}/${r.maxHp} · 士气 ${r.morale}`);
      // 副将在线就由他用自己的话汇报态势；没有副将时回落到原来的字段式输出
      const a=adj();
      if(a){
        // 79：REPORT 自成一类（`REPORT`），不是命令回执——绝不能说"得令"。
        //   text 是一句摘要（"3 支都在按令行事"），screen 是逐队明细。
        const u=a.reportU(rows);
        if(asked.length===1&&rows.length)u.text=(scopedIds?.length?rows[0].name:asked[0].name+'部')+'，'+u.text;
        u.screen+='\n（这是回话，不是命令；要下令请直接说动作。）';
        a.deliverOrder(u);
      }else{
        emit(src, `${lines.length?lines.join('\n'):'（已无存活部队）'}\n（我在回答问题，这不是命令；要下令请直接说动作。）`);
      }
      cmdLogCommit({at:sim.simTime,text:src,status:'EXECUTED',interp:'询问',feedback:`回答了 ${lines.length} 支部队的状态`});
      ui.flush();return;
    }
    // ── 撤销上一条（84）──────────────────────────────────────────────
    // 必须在这里截住，不能等到 b 层：`撤` 字会命中 RETREAT 词表，
    //   以前「撤销上一条」的结果是**部队真的撤退**（契约 §3.6 点名的高危误读）。
    // 只认整句式的"撤销 + 上一条"；裸「取消」仍走 STOP（那是让部队停下，不是撤令）。
    {
      const rv=U.cmdNorm(src);
      if(REVOKE_RE.test(rv)||REVOKE_RE2.test(rv)){
        const t=lastLiveTask();
        if(!t){
          const msg='没有可撤销的命令——上一条已经办完，或者还没下过令。';
          tell(msg);
          cmdLogCommit({at:sim.simTime,text:src,status:'FAILED',interp:'',feedback:msg});
          ui.flush();return;
        }
        const us=t.units.map(simUnit).filter(unitAlive);
        // 姿态与移动并行，撤姿态不能停军、拆掉掩护或清空候令。已自动改变的也不干预。
        if(t.priorStance){
          const on=t.kind==='STANCE_ON';
          const changed=us.filter(u=>t.priorStance.get(u.id)!==u.stance&&(u.stance==='FORMED')===on);
          const ids=changed.length?(on?sim.stanceUnitsOff(changed):sim.stanceUnitsOn(changed)).acceptedIds:[];
          const refused=changed.filter(u=>!ids.includes(u.id));
          if(ids.length)lastIntents.push({act:on?'STANCE_OFF':'STANCE_ON',ids});
          if(refused.length)t.units=refused.map(u=>u.id);
          else {t.phase='superseded';CTX.focus=null;}
          const feedback=refused.length?'有'+refused.length+'队受当前战况限制，无法恢复原姿态。其他军令保留。':
            '已撤回姿态命令，原行动与候令不变。';
          tell(feedback);cmdLogCommit({at:sim.simTime,text:src,status:refused.length?ids.length?'PARTIAL':'FAILED':'CANCELLED',
            interp:feedback,feedback});
          ui.flush();return;
        }
        // 顺序要紧：**先标任务、再停部队**。
        //   反过来的话，`stopUnits` 会清掉 path，`syncPhase()` 立刻把这条任务推成 `done`
        //   （"发过令、现在没在动"＝办完了），于是 dropTasks 因为它是终态而跳过——
        //   结果这条任务永远留着 done，下一句「继续」看不出它其实是被撤掉的。
        dropTasks(t.units);
        sim.stopUnits(us);
        lastIntents.push({act:'STOP',ids:us.map(u=>u.id)});
        CTX.focus=null;
        const said=`已取消：${taskLabel(t)}`;
        tell(said);
        cmdLogCommit({at:sim.simTime,text:src,status:'CANCELLED',interp:said,feedback:said});
        ui.flush();return;
      }
    }
    // ── 否定前令（118）：「别守了，上桥」「不用全军，骑兵队去就行」────────────
    // 与"否定某个地点"不同（「别管桥了，全力打营地」归 b 层的 dismissClause）：
    //   这里否定的是**上一条的动作本身**，后半句才是玩家真要的那条令。
    //   以前「别守了，上桥」被读成 STOP —— 8 支部队停在原地，玩家要的明明是走。
    //   判定在 correctionOf 里（与判分器同源），这里只负责执行。
    {
      const cor=correctionOf(src);
      if(cor&&cor.kind==='replace'){
        const focus=cor.focus;
        const us=focus.units.map(simUnit).filter(Boolean);
        // 顺序同撤销：先标任务作废、再停部队（停了会被 syncPhase 判成 done）
        dropTasks(focus.units);
        sim.stopUnits(us);
        const said=`已撤掉${taskLabel(focus)}`;
        tell(said);
        const out=execPlan(planOfSteps(cor.cmds),src,{explicit:true});
        cmdLogCommit({at:sim.simTime,text:src,status:out.status,
          interp:out.interp,feedback:`${said}。${out.feedback||''}`,mergedFrom:taskLabel(focus)});
        ui.flush();return;
      }
      if(cor?.kind==='revise'){
        // 沿用判分器所见的同一条结构化计划。失败时不能先抽走原来的部队。
        const old=taskLabel(cor.focus);
        const out=cor.cmds.length?execPlan(planOfSteps(cor.cmds),src,{explicit:true}):
          {status:'FAILED',feedback:'未能确认要改到哪里，请重新点名下令。'};
        const said=okStatus(out.status)?'已将'+old+'改到'+cor.newName:'改令未完成';
        tell(said);
        cmdLogCommit({at:sim.simTime,text:src,status:out.status,interp:out.interp||'',
          feedback:said+'。'+(out.feedback||''),mergedFrom:old});
        ui.flush();return;
      }
    }
    if(cmdPending){
      if(/^(取消|算了|不用了|放弃)/.test(src)){
        const s=cmdPending.src;cmdClearPending();tell(`已放弃命令「${s}」。`);
        cmdLogCommit({at:sim.simTime,text:src,status:'CANCELLED',interp:s,feedback:'放弃待补全命令'});
        ui.flush();return;
      }
      const t=U.cmdNorm(src);
      // 看着像在下令就当成一条新命令（任何长度都要算——"所有部队到东面森林"曾被当补充吞掉过）。
      //   58 起从 hasActionWord 放宽到 looksLikeCommand：短口令（"冲""跟我来""向左"）
      //   没有正规动作词，但玩家显然在下令；判成"补充没听懂"等于把他的命令吃掉。
      //   "原地/待命"在 looksLikeCommand 里被排除——它们是追问地点时最该被当答案接住的词。
      // c/B1b：打断旧追问只看 b 给的**原话显式来源字段**（省略还原之前），不看补全后的
      //   leaderId/unitIds——后者会把上一批主语补进「守住」这类短令，于是被误判成新命令。
      //   explicitNamed（原话点名）／explicitCollective（显式集体主语）／explicitFoe（原话敌方目标）
      //   任一非空，且这句话本身是个命令 → 退出旧追问、按新命令解释，不再走"补充"路径。
      //   对照：「1」「西北桥」「取消」与普通补充回答原话都没带这些显式字段，保持旧用途。
      let np=null;try{np=U.parse(src).cmd;}catch(_){}
      const spokenSubj=!!(np&&(np.explicitNamed||np.explicitCollective||np.foreignLeaderSubject));
      const spokenFoe=!!(np&&(np.explicitFoe||np.foeNeedsBranch));
      if(np?.foreignLeaderSubject||((spokenSubj||spokenFoe)&&(np?.action||U.looksLikeCommand(t)))){
        cmdClearPending();dispatchOrClarify(src,false);return;
      }
      const missing=cmdPending.cmd.__missing;
      // 172：多段里 complete:false 的裸主语段（缺的是动作）——把挂起段的主语和回答拼回去
      //   当一条新命令走完整链路（「张飞」+「去西营」→「张飞去西营」）。
      if(missing==='action'){
        const subj=cmdPending.subjectText||'';
        const orig=cmdPending.src;
        const rest=cmdPending.restSegs||[];
        cmdClearPending();
        const merged=(subj||'')+src;
        const before=CMD_LOG.length;
        dispatchOrClarify(merged,true);
        const row=CMD_LOG[CMD_LOG.length-1];
        if(row&&CMD_LOG.length>before){row.text=src;row.followUp=true;row.mergedFrom=orig;}
        if(rest.length)askNextIncomplete(rest,orig);
        ui.flush();return;
      }
      // FOLLOW 追问的是"被跟随者"：按选项或点名填 followId，原主语照旧重走，
      //   不走 extractAnswer 的敌军槽（那会把回答塞进 foeId）。
      if(missing==='follow'){
        const c=cmdPending.cmd,orig=cmdPending.src,q=cmdPending.question;
        const num=U.numberAnswer(t);
        let fid=(num&&cmdPending.options&&cmdPending.options[num-1])?cmdPending.options[num-1].id:null;
        if(!fid){
          const p=U.parse(src).cmd;
          if(p?.scopedSubject?.unitIds.length===1)fid=p.scopedSubject.unitIds[0];
          else if(p&&p.explicitNamed&&p.explicitNamed.leaderId)fid=p.explicitNamed.leaderId;
        }
        cmdClearPending();
        if(!fid){
          tell(`没听懂跟随谁。${q}`);
          cmdLogCommit({at:sim.simTime,text:src,status:'FAILED',interp:'',feedback:`补充没听懂：${q}`});
          ui.flush();return;
        }
        c.followId=fid;
        const out=execPlan(planOf(c),`${orig}（补充：${src}）`,{followUp:true});
        cmdLogCommit({at:sim.simTime,text:src,status:out.status,interp:out.interp,
          feedback:out.feedback,followUp:true,mergedFrom:orig});
        ui.flush();return;
      }
      // 62：矛盾类追问**没有缺的槽**（missing=null，见 b 层 selfConflict）。
      //   玩家怎么答都是在把这句话说成一条成立的新命令（"那就撤到北桥"/"不撤了"），
      //   所以直接当新命令重解析；绝不能落到 fillAndRun 的 else 分支——
      //   那里会把他的回答当成 foeId（"撤到北桥"被塞进敌人 id，命令连执行的机会都没有）。
      if(!missing){cmdClearPending();dispatchOrClarify(src,false);return;}

      // 编号应答："2"/"第二个" → 直接取本轮追问的选项
      const num=U.numberAnswer(t)||(/^\d+$/.test(t)?Number(t):null);
      if(num&&cmdPending.options&&cmdPending.options[num-1]){
        const id=cmdPending.options[num-1].id;
        fillAndRun(missing,missing==='unit'?[id]:id,src,`选择 ${num}. ${cmdPending.options[num-1].label}`);
        return;
      }
      if(num&&cmdPending.options){
        const q=cmdPending.question;
        tell(`没有这个编号。 ${q}`);
        cmdLogCommit({at:sim.simTime,text:src,status:'CLARIFY',interp:'',feedback:q});
        ui.flush();return;
      }
      const got=U.extractAnswer(src,missing,knownFoes().map(f=>f.id));
      // 追问应答也要记：这是最容易错的一段（它不经过 U.parse，走的是 extractAnswer）。
      if(api.rec)api.rec('b',{text:src,answer:{missing,got:got?(got.reAsk?{reAsk:got.reAsk.hits.map(l=>l.id)}:got.value):null}});
      if(!got){
        const q=cmdPending.question;
        tell(`没听懂这句补充。${q}`);
        cmdLogCommit({at:sim.simTime,text:src,status:'FAILED',interp:'',feedback:`补充没听懂：${q}`});
        ui.flush();return;
      }
      if(got.reAsk){
        // 答了统称（如"森林"）但命中多处：带着编号重问，同一个对话继续
        cmdReAsk(`要哪一处：${U.numbered(got.reAsk.hits.map(l=>l.name))}？`,
          got.reAsk.hits.map(l=>({id:l.id,label:l.name})));
        ui.flush();return;
      }
      fillAndRun(missing,got.value,src,null,got.scope);
      return;
    }
    dispatchOrClarify(src,false);
  }
  function fillAndRun(missing,value,src,how,scope){
    const ui=api.ui;
    const c=cmdPending.cmd,orig=cmdPending.src,tail=cmdPending.chain||null;
    const rest=cmdPending.restSegs||[];
    if(missing==='unit'){
      c.unitIds=Array.isArray(value)?value:[value];
      if(scope){
        c.leaderId=null;c.subjectAuto=false;c.explicitCollective=null;c.completedSubject=null;
        c.explicitNamed={source:'spoken',kind:'unit',raw:scope.raw,leaderId:scope.leaderId,
          unitIds:c.unitIds.slice(),spans:[]};
        c.scopedSubject={source:'spoken',type:scope.type,leaderId:scope.leaderId,
          listed:scope.listed,unitIds:c.unitIds.slice()};
      }
    }else if(missing==='location')c.locId=value;
    else {
      c.foeId=value;
      // 补答或编号选择也必须按下令时的可见名单校验。
      if(missing==='target'&&newGroups())c.exactAnswer=true;
    }
    cmdClearPending();
    // 96：补全后的执行也走唯一入口。「补出来的地点/部队 + 原本排在后面的段」＝
    //   一张由玩家明说几件事组成的计划，所以 explicit（每段都要真发生一次）。
    const out=execPlan(planOfSteps([c].concat(tail||[])),`${orig}（补充：${src}）`,
      {explicit:true,followUp:true});
    let next='';
    if(rest.length)next=askSegQuestion(rest[0],orig,rest.slice(1));
    cmdLogCommit({at:api.sim.simTime,text:src,status:next?(okStatus(out.status)?'PARTIAL':'CLARIFY'):out.status,interp:out.interp,feedback:(out.feedback||'')+next,
      followUp:true,mergedFrom:orig,queued:out.staged||0,how});
    ui.flush();
  }

  // ── 组合句（"先X再Y" 拆段排队）──
  // 切分在 b 层（splitSegments）；继承（后段沿用前段的部队/地点/目标）与"哪些动作可排队"
  // 是 c 层的可执行性知识：中间段必须是能判"到位"的动作，其余只能当最后一段；
  // 任何一段无法理解 → 整条不执行并说明是第几段、为什么（不静默跳段）。
  const CHAINABLE=['MOVE','DEFEND','CAPTURE','RALLY'];
  // 172：主语短语（回执/解读带主语用）。只认已经归一过的武将/部队，不另造词表。
  function cmdSubjectLabel(c){
    if(!c)return '';
    if(c.leaderId){
      const u=api.sim.units.find(x=>x.id===c.leaderId);
      if(u){const g=generalName(u)||u.person||String(u.name||'').replace(/部.*$/,'');if(g)return g+'部';}
    }
    if(c.unitIds&&c.unitIds.length){
      if(c.unitIds.indexOf('ALL')>=0)return '全军';
      const us=cmdResolveUnits(c);
      if(us.length){
        const names=us.map(u=>generalName(u)).filter(Boolean);
        if(names.length&&names.every(x=>x===names[0]))return names[0]+'部';
        if(us.length===1)return us[0].name||'';
      }
    }
    return '';
  }
  // 172：不完整段的追问。b 给了 seg.question 就原样用；没有（裸主语段）按 c 口径问
  //   「张飞要做什么？」——主语从 leaderId/unitIds 取，不从原话里猜。
  function segSubjectName(seg){
    const c=(seg&&seg.cmd)||{};
    if(c.leaderId){
      const u=api.sim.units.find(x=>x.id===c.leaderId);
      if(u){const g=generalName(u)||u.person||String(u.name||'').replace(/部.*$/,'');if(g)return g;}
    }
    if(c.unitIds&&c.unitIds.length){
      const us=cmdResolveUnits(c);
      if(us.length===1)return us[0].name||'';
      if(us.length>1)return us.map(u=>u.name||'').filter(Boolean).join('、');
    }
    return '';
  }
  function fallbackSegQuestion(seg){
    const nm=segSubjectName(seg);
    return nm?`${nm}要做什么？`:'要做什么？';
  }
  function segSubjectWord(seg){
    const c=(seg&&seg.cmd)||{};
    if(c.leaderId){
      const u=api.sim.units.find(x=>x.id===c.leaderId);
      if(u){const g=generalName(u)||u.person||String(u.name||'').replace(/部.*$/,'');if(g)return g;}
    }
    return String((seg&&seg.text)||'').trim();
  }
  function parseChain(raw){
    // 78：有条件的句子先按"条件结构"拆（语言归 b 层，c 层不认中文）。
    //   认得出条件却换不成触发的（ok:false），整条不执行，并指名是哪一句说不成——
    //   这比笼统回一句"条件指令没实现"有用：玩家知道该换个说法。
    const pc=U.parseCondition?U.parseCondition(raw):null;
    if(pc&&!pc.ok)return {ok:false,seg:pc.seg||1,reason:pc.reason};
    let items;
    // 172：先问 b 的多段拆句。multi 的段直接用 seg.cmd，不再逐段 U.parse；
    //   multi:false 的维持现有 splitSegments（连接词排队／在＝再／条件句）路径。
    const ps=(!pc||!pc.ok)&&typeof U.parseSegments==='function'?U.parseSegments(raw):{multi:false,segments:null};
    if(pc&&pc.ok){
      items=pc.pre.map(t=>({text:t}));
      items.push({text:pc.mainText,when:pc.cond,condText:pc.condText});
      for(const text of pc.then||[])items.push({text});
    }else if(ps&&ps.multi){
      items=ps.segments.map(s=>({text:s.text,seg:s}));
    }else{
      const segs=U.splitSegments(raw);
      if(!segs)return null;
      // 171：b 有时把主语和它的动作切开（「张飞再往东」→「张飞」「往东」），
      //   切开后主语段 offTopic，整条被判"和战场无关"——玩家明明报了将名。
      //   若 offTopic 的那段本身是 b 认得的主语/实体，且全句只有一个动作，就按整句走，
      //   不再拆；真组合句（两段各有动作）和真闲话段（"今天天气怎么样"）照旧拆、照旧拒。
      // 172：parseSegments 已经判成多段的句子不走这条整句兜底（!r.multi）。
      const probe=segs.map(t=>({text:t,p:U.parse(t,{chain:true})}));
      const offNamed=probe.some(x=>x.p.offTopic&&bKnowsBattle(x.text));
      const withAction=probe.filter(x=>x.p.cmd&&x.p.cmd.action).length;
      // 整句 b 认得（将名/实体）就按整句走，不再逐段判。真组合句两段各有动作，
      //   真闲话段（"今天天气怎么样"）b 认不出，两条都不走这里。
      if(!(ps&&ps.multi)&&offNamed&&withAction<=1&&bKnowsBattle(raw))items=[{text:raw,whole:true}];
      else items=segs.map(t=>({text:t}));
    }
    const cmds=[];let inherit=null;
    // 161（③）：记下"每一段是不是自己点了名"——它决定这张计划是**并行的几道令**
    //   还是"先做 A 再做 B"。见文件末尾 return 处的 `parallel`。
    // 172：武将主语（leaderId）也算自己点了名——b 的 166 口径把主语放在 leaderId 里。
    const ownSubject=[];
    const segments=[];     // 逐段记录（entry.segments / 记录器用）
    const incomplete=[];   // complete:false 的段：不下发，逐段追问
    for(let i=0;i<items.length;i++){
      const it=items[i];
      if(it.seg){
        // ── 172：b 的多段结果，cmd 直接用，不重解析 ──────────────────────
        const s=it.seg, c=s.cmd||{};
        if(!s.complete||!c.action){
          const miss=s.missing||(!c.action?'action':null);
          const entry={i:s.i,text:s.text,complete:false,why:s.why||null,missing:miss,cmd:c,question:s.question||null};
          incomplete.push(entry);segments.push(entry);
          continue;
        }
        if(it.when)c.when=it.when;
        ownSubject.push(!!((c.unitIds&&c.unitIds.length)||c.leaderId));
        cmds.push(c);
        segments.push({i:s.i,text:s.text,complete:true,why:null,missing:null,cmd:c,question:null});
        continue;
      }
      // 115：带 chain 标志——组合句的成句性由下面的 inherit 补，b 层不单独判
      // 整句兜底这一路用非 chain 模式：chain 模式只认独立成句的组合段，
      //   把「张飞再往东」这类带回退主语的整句也标成 offTopic。
      const parsed=it.whole?U.parse(it.text):U.parse(it.text,{chain:true});
      // 组合句里夹了一段无关内容（"先报告再今天天气怎么样"）：整条不执行，但要指名是第几段，
      //   不能报"第 2 段无效"却让玩家以为是战术没听懂。
      // 171：b 认得这段（完整将名/主语/动作）就不按 offTopic 拒——整句走单一命令时
      //   chain 模式会把带将名的整句也标 offTopic；真正的闲话段 b 仍认不出，照旧拒。
      // 172：不再整条不办——只让这一段 complete:false（不下发），其余段照常走。
      if(parsed.offTopic&&!bKnowsBattle(it.text)){
        const bad=parsed.cmd||{action:null,unitIds:[],unsupported:[]};
        const entry={i:i+1,text:it.text,complete:false,why:'offtopic',missing:parsed.missing||null,cmd:bad,question:parsed.assistantQuestion||null};
        incomplete.push(entry);segments.push(entry);
        continue;
      }
      // 83：带槽位的歧义**不再把整条扔掉**。以前这里直接 return，后面那句
      //   「等我喊冲再冲」跟着一起没了——玩家答完"南桥"，命令已经蒸发，只能从头重说。
      //   现在歧义在**第一段**且后面还有能解析的段时，改成挂着等答，答完前后段一起下发
      //   （复用 fillAndRun 已有的 chain：它本来就是"答完把剩下几段接着发"的机制）。
      //   歧义不在第一段、或后面那段自己也要追问/不是动作时，仍然整条不办——
      //   前段已经拆好却没执行，硬接回去等于让"先X再Y"的顺序在补答那一刻重排。
      if(parsed.clarification_required){
        if(parsed.missing&&i===0&&items.length>1){
          const tailCmds=[];
          for(const t of items.slice(1)){
            const p2=U.parse(t.text);
            if(p2.clarification_required||p2.offTopic||!p2.cmd||!p2.cmd.action){tailCmds.length=0;break;}
            if(t.when)p2.cmd.when=t.when;
            tailCmds.push(p2.cmd);
          }
          if(tailCmds.length)
            return {ok:false,seg:i+1,reason:parsed.assistantQuestion,
              clarify:{cmd:parsed.cmd,missing:parsed.missing,question:parsed.assistantQuestion,
                options:parsed.options||null,tailCmds}};
        }
        return {ok:false,seg:i+1,reason:parsed.assistantQuestion};
      }
      const c=parsed.cmd;
      if(it.when)c.when=it.when;
      // 「赵云先占北营再去西营」的后一段不能沿用上一句的张飞。
      // 只清理对话补全值，保留本句点名和明示的多主体。后段按首段实际受令名单封存。
      if(inherit&&c.completedSubject?.source==='ctx'&&!c.explicitNamed&&!c.explicitCollective){
        c.leaderId=null;c.unitIds=[];c.completedSubject=null;c.subjectAuto=false;
      }
      ownSubject.push(!!((c.unitIds&&c.unitIds.length)||c.leaderId));   // 必须在继承之前读
      if(!c.unitIds.length&&!c.leaderId&&inherit){
        if(inherit.unitIds.length)c.unitIds=inherit.unitIds.slice();
        else if(pc&&inherit.leaderId)c.leaderId=inherit.leaderId;
        if(pc&&inherit.scopedSubject)c.scopedSubject={...inherit.scopedSubject,unitIds:c.unitIds.slice()};
      }
      // 90：**打了谁就不继承地点**。「主将队去北桥，骑兵队去打敌弓兵队」的第二段
      //   若把前一段的 BR_N 继承过来，plan 里就成了"移动到敌人身上"那种自相矛盾的宾语组合：
      //   ATTACK 的宾语由 foeId 定，locId 是多出来的、会和"去打"打架。
      //   继承的本意是补"下一段没说清的去哪"，而说了要打谁的时候，去哪已经由猎物决定了。
      const contact=c.action==='ATTACK'&&(c.when?.kind==='sight'||c.when?.afterArrival);
      if(!c.locId&&inherit&&inherit.locId&&!(c.action==='ATTACK'&&(c.foeId||contact)))c.locId=inherit.locId;
      if(!c.foeId&&!contact&&inherit&&inherit.foeId)c.foeId=inherit.foeId;
      cmds.push(c);inherit=c;
      segments.push({i:i+1,text:it.text,complete:true,why:null,missing:null,cmd:c,question:null});
    }
    // 带条件的段：受令部队必须**现在**定下来（谁在等），不能等到条件成立那一刻再按画面挑人——
    //   到那时玩家看的是另一个角落，等的人和动手的人会变成两拨。
    for(const c of cmds)
      if(c.when&&c.when.kind!=='arrived'&&!(c.unitIds&&c.unitIds.length)){
        c.unitIds=subjectsFor(c).map(u=>u.id);
        c.queueLocal=!c.leaderId&&!c.explicitNamed&&!c.explicitCollective;
      }
    // 「看到敌主将才发动进攻」这句话**没有宾语**——宾语就是"眼前那支"。
    //   不带 nearScope 的话，条件成立那一刻会回一句"打哪一支"，前面等的全白等。
    //   只在带条件的段上这么做：无条件句里"攻击"仍照旧追问，那才是有信息量的一问。
    for(const c of cmds)
      if(c.when&&c.when.kind!=='arrived'&&c.action==='ATTACK'
        &&!c.foeId&&!c.locId&&!c.dir&&!c.arrow){
        c.nearScope=true;
        // 条件说的是"看到谁"，动手时打的就是那个谁——不是眼前随便一支。
        //   "看到敌主将才发动进攻"打的是主将（斩首），"看到敌人就打"打的是看得见的那支。
        //   判据留在 b 层给的条件里，c 层只负责照它去认人。
        if(c.when.kind==='sight'||c.when.kind==='elapsed')
          c.autoTarget=c.when.who==='commander'?'commander':'foe';
      }
    // 压制：句子里明说了"遇到普通敌人不攻击"。它和"埋伏"是同一件事的两种说法，
    //   一起落到第一个阶段——伏着不动，等条件。不落到条件那个阶段：那一段本身就是要动手的。
    if(pc?.cond?.afterArrival){
      const first=cmds[0];
      if(incomplete.length||cmds.length!==items.length||!first||!CHAINABLE.includes(first.action)||
         !first.locId||first.placeMissing||first.multiLocs?.length||pc.requireCapture&&first.action!=='CAPTURE')
        return {ok:false,seg:1,reason:'到位条件需要先指定一个能确认到达或占领的地点。'};
      if(!first.leaderId&&!first.explicitNamed&&!first.explicitCollective&&!first.scopedSubject)
        return {ok:false,seg:1,reason:'请点明去往该处的将领或分队。'};
      const roster=c=>queueIds(stepOf(c)).sort().join('|'),start=roster(first);
      if(!start)return {ok:false,seg:1,reason:'没有能执行这项条件军令的分队。'};
      for(let i=1;i<cmds.length;i++){
        if(ownSubject[i]&&roster(cmds[i])!==start)
          return {ok:false,seg:i+1,reason:'到位后的军令由原队执行。请给其他部队另行下令。'};
        if(!cmds[i].action||cmds[i].placeMissing||cmds[i].action==='REPORT')
          return {ok:false,seg:i+1,reason:'请明确说明到位后要执行的动作和目标。'};
      }
    }
    if(pc&&pc.ok&&pc.suppress&&cmds.length&&!cmds[0].suppress)
      cmds[0].suppress={engage:'none',why:'按你说的，不主动接敌'};
    // ── 161（③ 上司："一队去北营二队去西营三队去东北营，最后只有三队行动了"）──
    // 三段各自带主语、各自带去处，这是**三支部队各干各的**，不是"一队先到北营，
    //   再让二队去西营"。原来一律按"先X再Y"排队：只下发第一段，剩下两段等第一段
    //   到位才发——于是玩家看到的就是"只有一支部队动了"，而"一队"到了北营之后，
    //   队列里那两段又被继承逻辑补上主语（继承的是"一队"），越走越乱。
    // 判据三条，缺一不可：
    //   ① 每一段都自己点了名（没有一段靠继承拿主语）；
    //   ② 没有一段带条件（带条件的必须等，那是真先后）；
    //   ③ 至少两段。
    // 满足就标成并行：三张令同一刻下发，谁都不等谁。任意一条不满足，保持排队。
    // 172：b 的多段（主语各不相同）逐段都有自己的主语，自然并行。
    const parallel = cmds.length>1 && ownSubject.every(Boolean) && cmds.every(c=>!c.when);
    // 中间段能不能当中间段：并行计划没有"中间段"，不套排队限制。
    if(!parallel){
      for(let i=0;i<cmds.length-1;i++){
        const nxt=cmds[i+1].when;
        if(nxt&&nxt.kind!=='arrived')continue;
        if(!CHAINABLE.includes(cmds[i].action))
          return {ok:false,seg:i+1,reason:`「${U.CMD_VERBS[cmds[i].action]||cmds[i].action}」不能用在组合句中间，只有移动/驻守/占领/集结可以排队`};
      }
    }
    return {ok:true,cmds,single:cmds.length===1,parallel,
      multi:!!(ps&&ps.multi),segments,incomplete};
  }
  function chainInterp(cmds,parallel){
    const arr=Array.isArray(cmds)?cmds:((cmds&&cmds.cmds)||[]);
    return arr.map(c=>{
      // 攻击段显示目标，不显示继承来的地点。
      //   没点名目标时（78 的 nearScope / autoTarget：目标由条件或射程决定），
      //   U.foeName(空) 会返回 null —— 直接拼就是「攻击 null」，不能出层。
      let phrase;
      if(c.action==='ATTACK'){
        const nm=c.foeId?U.foeName(c.foeId):'';
        // 90：中文和中文之间不留空格。"攻击 敌弓兵队"是英文排版习惯，
        //   在排队播报里连读会断一下（"再攻击  敌弓兵队"）。
        if(nm)phrase=`攻击${nm}`;
          else phrase=c.autoTarget&&c.when?.label?'攻击'+c.when.label:c.autoTarget==='commander'?'打敌主将':'攻击近处敌军';
      }else{
        const verb=U.CMD_VERBS[c.action]||c.action;
        // __HERE__ 是"脚下这块地"的哨兵值，不是地名。漏出来玩家会看见一串下划线
        //   （「驻守 __HERE__」）——排队播报是给玩家看的，内部常量一个都不许出层。
        if(c.locId===U.HERE)phrase=`${verb}脚下`;
        else{
          const nm=c.locId?((U.landmarkById(c.locId)||{}).name||c.locId):'';
          phrase=verb+nm;
        }
      }
      // 172：并行段逐段回执带主语（「赵云部前往东北营；张飞部前往西营」）。
      if(parallel){const sub=cmdSubjectLabel(c);if(sub)phrase=sub+phrase;}
      return phrase;
      // 161（③）：并行计划不是"先…再…"，拿"再"去连会把它说成排队。
      //   各段互不相干，用分号断开，玩家一眼看出这是几件同时发生的事。
    }).join(parallel?'；':'，再');
  }
  // ── 队列（78）：一个计划，逐段放行 ──────────────────────────────────────
  // 以前队列是"扁平 cmds[] + idx"，能不能进下一段只看**上一段到位没有**。
  // 现在队列就是一张 plan：进下一段的条件由 step.when 决定，arrived 只是它的默认值。
  // 为什么非要搬进 plan：不搬的话，每加一种触发都要在"队列"和"plan"两套系统里各写一遍；
  //   而 plan 迟早要成为唯一执行入口（ops[] 那轮），搬一次总比写两遍便宜。
  // 等待不设超时。执行、改派、失能、玩家撤销或战斗结束时才释放。
  // 本局编号递增且不复用。旧入口跟踪最近一条，军令簿读取全部快照。
  const queues=new Set();
  const queueArchive=[];
  let activeQueue=null,executingQueue=null,queueSeq=0;
  function pinStep(st,ids){
    for(const a of st.assigns||[])a.subj=ids.slice();
    if(st.cmd)st.cmd={...st.cmd,unitIds:ids.slice(),leaderId:null,subjectAuto:false,
      explicitNamed:null,scopedSubject:{...st.cmd.scopedSubject,unitIds:ids.slice()}};
  }
  function queueIds(st){
    const cmd=st.cmd||{};
    const ids=stepSubjects(st);
    if(!ids.length&&cmd.leaderId)ids.push(cmd.leaderId);
    const named=cmdResolveUnits({unitIds:ids});
    return (cmd.queueLocal?named:expandGroups(named,{...cmd,unsupported:[]}))
      .filter(u=>unitAlive(u)&&u!==api.sim.commander).map(u=>u.id);
  }
  function installQueue(q,accepted){
    const first=q.plan.steps[0],group=queueIds(first);
    let prior=[];
    for(const st of q.plan.steps){
      let ids=queueIds(st);
      if(st!==first&&!ids.length){
        if(st.cmd?.explicitNamed||st.cmd?.leaderId||st.cmd?.scopedSubject)return false;
        ids=prior.slice();
      }
      if(accepted&&(st===first||!ids.length||ids.every(id=>group.includes(id)))){
        ids=st===first||!ids.length?accepted:accepted.filter(id=>ids.includes(id));
      }
      if(!ids.length)return false;
      pinStep(st,ids);
      prior=ids;
    }
    q.number=++queueSeq;
    q.started=api.sim.simTime;
    q.released=[];
    q.receipts=[];
    q.arrivals=[];
    rememberQueue(q);
    // 初次登记只表示队列有权等待这些分队，实际放行名单另见 receipts 和每段发令记录。
    q.initial=Array.from(q.versions,([unitId,orderRevision])=>({unitId,orderRevision,orderId:null,role:'queue'}));
    releaseQueues([...q.versions.keys()],'已改排其他队列');
    queues.add(q);activeQueue=q;syncArmed(q);
    CTX.link={kind:'queue',number:q.number};
    return true;
  }
  function disarm(q){
    if(q.armedUnits?.length)api.sim.setArmed(q.armedUnits,null);
    q.armedUnits=[];q.armedIdx=-1;
  }
  function currentIndex(q){
    let i=q.idx-1;
    while(i>0&&q.plan.steps[i].now)i--;
    return i;
  }
  function remainingSteps(q){return q.plan.steps.slice(Math.max(0,currentIndex(q)));}
  function rememberQueue(q){
    const ids=new Set(remainingSteps(q).flatMap(stepSubjects));
    q.versions=new Map(Array.from(ids,id=>[id,api.sim.read.orderRevision(id)]));
  }
  function releaseQueueMembers(q,ids,reason,code='orders-reassigned'){
    const gone=ids.filter(id=>q.versions.has(id));
    if(!gone.length)return;
    disarm(q);
    for(const id of gone){
      q.versions.delete(id);
      q.released.push({id,who:unitName(id),at:api.sim.simTime,reason,reasonCode:code});
    }
    for(const st of remainingSteps(q)){
      const keep=stepSubjects(st).filter(id=>!gone.includes(id));
      if(!keep.length){dropQueue(null,q,reason,'released',code);return;}
      pinStep(st,keep);
    }
    syncArmed(q);
  }
  function releaseQueues(ids,reason='已接到其他军令'){
    for(const q of queues)if(q!==executingQueue)releaseQueueMembers(q,ids,reason);
  }
  // 领军键或战场直接受令也能改变归属。单看动作名无法区分两次同类军令。
  function reconcileQueues(){
    for(const q of queues){
      if(q===executingQueue)continue;
      const missing=[],taken=[];
      for(const [id,was] of q.versions){
        const now=api.sim.read.orderRevision(id);
        if(now==null)missing.push(id);
        else if(now!==was)taken.push(id);
      }
      if(taken.length)releaseQueueMembers(q,taken,'已由其他军令接管');
      if(missing.length&&queues.has(q))releaseQueueMembers(q,missing,'分队阵亡或溃退','units-unavailable');
    }
  }
  function stepSubjects(st){
    const out=[];
    for(const a of (st&&st.assigns)||[])for(const id of a.subj||[]){
      // 'ALL' 是哨兵值不是 id：不展开的话，"全军在等"会被判成"没人在等"，
      //   队列当场被 deadEnd 收掉——兵还在走，界面说排队停了。
      if(id==='ALL'){for(const u of api.sim.units)if(out.indexOf(u.id)<0)out.push(u.id);continue;}
      if(out.indexOf(id)<0)out.push(id);
    }
    return out;
  }
  function stepUnits(st){
    return stepSubjects(st).map(id=>api.sim.units.find(u=>u.id===id)).filter(Boolean);
  }
  // 谁在"看"：上一段的部队（设伏的那几支）。第一段前面没有人，就是这一段自己的部队。
  function watchIds(q){
    const prev=q.plan.steps[currentIndex(q)];
    return stepSubjects(prev||q.plan.steps[q.idx]);
  }
  // 行军停滞仅提示。目击条件可以长期守候，不能用超时自动跳段或取消。
  function queueProgress(q){
    const next=q.plan.steps[q.idx],step=q.plan.steps[currentIndex(q)];
    const tracking=q.idx&&step&&(!next||!next.when||next.when.kind==='arrived'||waitingArrival(q));
    if(!tracking){q.motion=null;q.obstacle=null;return;}
    const now=api.sim.simTime;
    const progress=q.motion?.index===q.idx?q.motion:(q.motion={index:q.idx,members:new Map()});
    const obstacle=(status,code,reason)=>{
      if(q.obstacle?.code!==code||q.obstacle?.reason!==reason)q.obstacle={status,code,reason,at:now};
    };
    const cap=step.cmd?.action==='CAPTURE';
    if(cap){
      const site=captureSiteOf(api.sim,null,step.cmd.locId),intel=site&&api.sim.siteIntel(site.id);
      if(intel?.mode==='live'){
        progress.seen=true;
        if(intel.contested)return obstacle('running','camp-contested','营内争夺中，等待确认占领');
        if(intel.captureSide==='blue'&&intel.progress!=null){
          progress.members.clear();q.obstacle=null;return;
        }
      }else if(progress.seen)return obstacle('unknown','intel-unconfirmed','营地失去目视，等待核实');
    }
    const stuck=[];
    for(const id of stepSubjects(step)){
      const v=api.sim.read.marchReport(id);
      if(!v||v.arrived||v.engaged){progress.members.delete(id);continue;}
      const old=progress.members.get(id);
      if(!old||old.cell!==v.cell){progress.members.set(id,{cell:v.cell,at:now});continue;}
      if(now-old.at+1e-9>=12)stuck.push(unitName(id));
    }
    if(stuck.length)return obstacle('blocked','stalled',stuck.join('、')+'长时间未推进，保留原令');
    q.obstacle=null;
  }
  function waitingArrival(q){
    return !!q.plan.steps[q.idx]?.when?.afterArrival&&q.arrivedStep!==q.idx;
  }
  function confirmArrival(q){
    if(!waitingArrival(q))return true;
    const prior=q.plan.steps[currentIndex(q)];
    if(!q.idx||!stepArrived(prior))return false;
    disarm(q);
    q.arrivedStep=q.idx;q.obstacle=null;q.motion=null;
    q.since=api.sim.simTime;q.noticed=false;
    q.arrivals.push({step:q.idx+1,at:q.since,kind:prior.cmd?.action==='CAPTURE'?'capture':'arrived'});
    return true;
  }
  function stepArrived(st){
    // C1：CAPTURE 段的"完成"是指定营地归我方（holder=blue 且 control>=1），
    //   不是全员驻守到位；否则「占领后再…」会在营地还没占满时提前解锁。
    const cmd=st&&st.cmd;
    if(cmd&&cmd.action==='CAPTURE'){
      const site=captureSiteOf(api.sim,null,cmd.locId);
      const intel=site&&api.sim.siteIntel(site.id);
      // 直接续令、到位后等候和末段收尾共用同一确认。旧旗还在但正在争夺时不能撤走。
      return intel?.mode==='live'&&intel.owner==='blue'&&!intel.contested;
    }
    const list=stepUnits(st).filter(u=>u.hp>0);
    if(!list.length)return true;
    return list.every(u=>api.sim.read.marchReport(u.id)?.arrived);
  }
  function condText(w){
    if(!w||w.kind==='arrived')return '上一段到位';
    if(w.kind==='elapsed')return `再过 ${w.sec} 秒`;
    if(w.kind==='foeDown')return `${(U.foeName&&U.foeName(w.foeId))||w.foeId} 被歼灭`;
    if(w.kind==='sight')return (w.dist?w.dist+' 格内':'视野内')+'出现'+(w.label||(w.who==='commander'?'敌主将':'敌军'));
    return '条件';
  }
  function gateOpen(q){
    const st=q.plan.steps[q.idx];
    if(!st)return true;
    if(waitingArrival(q))return false;
    const w=st.when||{kind:'arrived'};
    if(w.kind==='arrived')return q.idx===0?true:stepArrived(q.plan.steps[currentIndex(q)]);
    if(w.kind==='elapsed')return api.sim.simTime-q.since+1e-9>=(w.sec||0);
    // 真假只在 d 层算：它有位置、视野和敌人。c 层算不出来，也不该算。
    if(w.kind==='foeDown')return api.sim.read.defeatConfirmed(w.foeId);
    return api.sim.condMet(w,watchIds(q),q.since);
  }
  // 等不到的情形（这不是超时）：人等没了、敌人等没了。必须立刻说，
  //   否则队列永远挂着、面板还写着"在等"——那是另一种 SILENT_STEP。
  function deadEnd(q,w){
    if(w.kind!=='sight')return null;
    const watch=watchIds(q).map(id=>api.sim.units.find(u=>u.id===id)).filter(Boolean);
    if(!watch.some(unitAlive))return {code:'units-unavailable',reason:'等的部队已经阵亡或溃散了'};
    if(api.sim.read.sightExhausted(w))return {code:'target-confirmed',reason:'已确认击倒指定目标，解除目击等待，保留当前行动。'};
    return null;
  }
  function armQueue(plan,src){
    const q={plan:plan,idx:0,src:src,since:api.sim.simTime,noticed:false,armedIdx:-1};
    return installQueue(q);
  }
  // 受令部队的"预解析"：只在**挂起**时用（等的那个人要在挂起那一刻定下来）。
  //   与 issueCommand 的主语优先级同序（点名 → 选中 → 上一条 → 画面内），但**不产生副作用**：
  //   它不改选中、不写注记、不追问。受令集合最终仍由 issueCommand 在真正发出那一刻定。
  //   为什么必须预解析：条件成立之前要回答"谁在等"——面板、视野归属、阵亡检测都靠这个人名单。
  // null 表示没有上一令，[] 表示上一令已失效或不唯一，不能放大到画面里所有人。
  function previousSubjects(){
    const link=CTX.link;
    if(link?.kind==='cover')return (activeCover(link.id)?.acceptedIds||[]).map(simUnit).filter(unitAlive);
    if(link?.kind==='queue'){
      const q=Array.from(queues).find(q=>q.number===link.number);
      return q?[...q.versions.keys()].filter(id=>q.versions.get(id)===api.sim.read.orderRevision(id)).map(simUnit).filter(unitAlive):[];
    }
    if(link&&['closed','split','adjust'].includes(link.kind))return [];
    const t=CTX.focus;
    if(t&&(!link||t.missionId===link.id)){
      if(t.phase==='superseded'&&!t.stopped)return [];
      return t.units.filter(id=>activeMember(t,id)).map(simUnit).filter(unitAlive);
    }
    return link?[]:lastSubjects?.filter(unitAlive)||null;
  }
  function subjectsFor(cmd){
    if(cmd.unitIds&&cmd.unitIds.length)return cmdResolveUnits(cmd);
    if(cmd.leaderId)return cmdResolveUnits({unitIds:[cmd.leaderId]});
    // 默认选中的主将本部不能替其他部曲挂令。无点名时只锁定此刻看得到的合法队伍。
    const visible=unitsInView().filter(u=>u!==api.sim.commander);
    const selected=(api.ui?.liveSelection?.()||[]).filter(u=>visible.includes(u));
    if(selected.length)return selected;
    const prior=previousSubjects();
    return prior?prior.filter(u=>visible.includes(u)):visible;
  }
  // 把"在等什么"写到部队身上（面板读它）。换段/结束时必须**清掉**，
  //   否则面板会一直写着上一段的条件——那正是 SILENT_STEP 的另一面：看着像在等，其实早不等了。
  function syncArmed(q){
    if(!q)return;
    if(q.armedIdx===q.idx)return;
    const st=q.plan.steps[q.idx];
    const w=st&&!waitingArrival(q)&&st.when;
    const list=watchIds(q).map(id=>api.sim.units.find(u=>u.id===id)).filter(Boolean);
    if(w&&w.kind!=='arrived')api.sim.setArmed(list,{text:condText(w),since:q.since,cond:w});
    else api.sim.setArmed(list,null);
    q.armedUnits=w&&w.kind!=='arrived'?list:[];
    q.armedIdx=q.idx;
  }
  // 队列只承诺按条件发令。战报需把攻击令发出、最终到位、主动撤销与执行失败分开。
  function queueExecution(q,stage,reason,finishedAt=null,code=null){
    const terminal=finishedAt!=null;
    const stalled=!terminal&&q.obstacle;
    const reasonCode=code||({failed:'step-rejected',released:'orders-reassigned',cancelled:'player-cancelled',
      ended:'battle-ended',finished:'arrival-confirmed'})[stage]||stalled?.code||
      (stage==='waiting'?'waiting-condition':'waiting-arrival');
    const status=terminal?(reasonCode==='orders-issued'?'ended':reasonCode==='units-unavailable'?'failed':
      ({finished:'completed',cancelled:'cancelled',released:'superseded',failed:'failed'})[stage]||'ended'):
      stalled?.status||'running';
    const updatedAt=finishedAt??q.obstacle?.at??q.since;
    return {schemaVersion:1,instanceId:'Q'+q.number,taskId:null,kind:'queue',taskPhase:stage,
      stage,updatedAt,active:!terminal,reason,originDecision:null,
      runtime:{status,terminal,reasonCode,reason,updatedAt,finishedAt},
      initialAssignments:q.initial.map(p=>({...p})),
      assignments:Array.from(q.versions,([unitId,orderRevision])=>({unitId,orderRevision,orderId:null,role:'queue',
        active:!terminal&&orderRevision!=null&&api.sim.read.orderRevision(unitId)===orderRevision}))};
  }
  function dropQueue(msg,q=executingQueue||activeQueue,reason=msg,phase='finished',code=null){
    if(!q||!queues.has(q))return;
    const row=queueView(q),ended=api.sim.simTime;
    reason=reason||'队列结束';
    const closed={...row,phase,reason,ended,cancellable:false,lastWaiting:row.waiting,
      execution:queueExecution(q,phase,reason,ended,code),remaining:null,waiting:'',barrierReason:'',pendingArrival:false,watch:[]};
    queueArchive.unshift(closed);
    if(queueArchive.length>24)queueArchive.pop();
    disarm(q);queues.delete(q);
    if(msg)api.sim.toast(msg);
    activeQueue=[...queues].at(-1)||null;
  }
  function tickQueue(){
    if(!api||!api.sim)return;
    if(api.sim.result){
      if(battleClosed)return;
      battleClosed=true;heardClosed=false;submitSeq++;
      if(cmdPending)cmdClearPending();
      for(const [id,link] of coverLinks)finishCover(id,link,'战斗结束','battle-ended');
      for(const q of queues)dropQueue(null,q,'战斗结束','ended');
      for(const t of CTX.taskings)if(!TASK_FINAL.includes(t.phase))t.phase='superseded';
      CTX.focus=null;CTX.link=null;
      missions?.endBattle();
      return;
    }
    if(cmdPending?.heard&&api.sim.simTime>=cmdPending.heard.expires){
      heardClosed=true;
      cmdClearPending();
      tell('候选军令已过期，各队原令不变。');
    }
    reconcileQueues();
    syncPhase();
    missions?.tick();
    syncCovers();
    if(queues.size)reconcileQueues();
    for(const q of queues){
      executingQueue=q;
      try{advanceQueue(q);}finally{executingQueue=null;}
    }
  }
  function advanceQueue(q){
    queueProgress(q);
    if(q.idx>=q.plan.steps.length){
      // 最后一段是可判到位的动作，就等它到位再收队（与旧口径一致）；
      //   是攻击这类"发完即完"的，发令那一刻就收。
      const prev=q.plan.steps[currentIndex(q)];
      const pa=prev&&prev.cmd?prev.cmd.action:null;
      if(pa&&CHAINABLE.includes(pa)&&!stepArrived(prev))return;
      const why=pa==='CAPTURE'?'末段已确认占领。':'排队的命令已全部执行完毕。';
      dropQueue(why,q,why,'finished',pa==='CAPTURE'?'capture-confirmed':'arrival-confirmed');return;
    }
    const st=q.plan.steps[q.idx];
    const w=st.when||{kind:'arrived'};
    const why=deadEnd(q,w);
    if(why){dropQueue(`排队停止：${why.reason}`,q,why.reason,'failed',why.code);return;}
    if(!confirmArrival(q))return;
    syncArmed(q);
    if(!gateOpen(q)){
      // 等太久**不取消**，但要提醒一次：不然十分钟后没人记得兵还在等。
      if(w.kind!=='arrived'&&!q.noticed&&api.sim.simTime-q.since>=30){
        q.noticed=true;
        api.sim.toast(`仍在等待：${condText(w)}（已挂 ${Math.round(api.sim.simTime-q.since)} 秒）。`);
      }
      return;
    }
    if(!issueQueuedStep(q,st,false))return;
    // 102：紧跟着的"同刻开关段"（活捉/冲锋/加速）不进排队，发完这一段立刻跟上。
    //   它等的是"打起来的那一刻"，排队等"到位"就变成打死了再想起来抓活的。
    while(q.idx<q.plan.steps.length&&q.plan.steps[q.idx].now&&!q.plan.steps[q.idx].when){
      const sw=q.plan.steps[q.idx];
      if(!issueQueuedStep(q,sw,true))return;
    }
    if(q.idx>=q.plan.steps.length){
      const a=st.cmd?st.cmd.action:null;
      if(!a||!CHAINABLE.includes(a))dropQueue('排队命令已全部下达。',q,'排队命令已全部下达。','finished','orders-issued');
    }else syncArmed(q);
  }
  function issueQueuedStep(q,st,now){
    // 与放行使用完全相同的观察队、视距和兵种。明确点名地点或目标时沿用原指令。
    let targetId=null;
    let refusal=null;
    if(st.cmd?.autoTarget){
      const watching=st.when?.kind==='sight';
      const condition=watching?st.when:{kind:'sight',who:st.cmd.autoTarget};
      targetId=api.sim.read.sightedTarget(condition,watching?watchIds(q):stepSubjects(st));
      if(!targetId&&watching)return false;
      if(!targetId)refusal={status:'FAILED',feedback:'已到约定时间，受令部队没有看见可攻击的敌军。'};
      else st={...st,cmd:{...st.cmd,foeId:targetId,autoTarget:null,nearScope:false}};
    }else if(now&&st.cmd?.action==='RUSH_ON'&&!st.cmd.foeId){
      targetId=q.receipts.at(-1)?.targetId||null;
      if(targetId)st={...st,cmd:{...st.cmd,foeId:targetId}};
    }
    disarm(q);
    const n=q.idx+1;
    const src=q.src+(now?`（第 ${n} 段，同刻）`:`（排队第 ${n} 段自动执行）`);
    const out=refusal||issueStep(st,src);
    q.receipts.push({step:n,at:api.sim.simTime,status:out.status,ids:out.acceptedIds||[],targetId,reason:out.feedback||''});
    // 先验本段，再发同刻附属动作。失败段不计入已下达数。
    if(!okStatus(out.status)){
      const reason=`第 ${n} 段停下：${out.feedback||'这一段没能执行'}`;
      if(out.status==='CLARIFY')tell('排队命令缺少信息，'+reason);
      dropQueue(out.status==='CLARIFY'?null:'排队在'+reason,q,reason,'failed');
      return false;
    }
    q.idx=n;q.obstacle=null;q.motion=null;
    q.since=api.sim.simTime;
    q.noticed=false;
    // 战场部分受理后，后续段不能把未接令的一队重新拉回。
    if(out.status==='PARTIAL'&&out.acceptedIds){
      const refused=stepSubjects(st).filter(id=>!out.acceptedIds.includes(id));
      if(refused.length)releaseQueueMembers(q,refused,'本段未能受令');
      if(!queues.has(q))return false;
    }
    rememberQueue(q);
    return true;
  }
  // 发一个阶段。现在每一段都带扁平 cmd（b 层产出），所以走的就是那条唯一执行入口；
  //   没有 cmd 的段（将来 ops[] 直接产出的计划）按主谓宾合成最小命令，不另开一条执行路径。
  function issueStep(st,src){
    if(st.cmd)return issueCommand(st.cmd,src);
    let out={status:'FAILED',interp:'',feedback:'空计划'};
    for(const a of st.assigns||[]){
      const c={action:a.act,unitIds:(a.subj||[]).slice()};
      const o=a.obj;
      if(o){
        if(o.kind==='foe')c.foeId=o.id;
        else if(o.kind==='loc')c.locId=o.id||U.HERE;
        else if(o.kind==='dir'){c.dir=o.dir;c.dist=o.dist;}
        else if(o.kind==='unit')c.followId=o.id;
      }
      out=issueCommand(c,src);
    }
    return out;
  }

  // ── 96：执行入口收敛到 plan ────────────────────────────────────────────
  // 以前"这条命令包含几件事"只活在 `planOf` 里（表示／评估视图），执行仍由
  //   `issueCommand(cmd)` 一次下发——计划说两段、产品做一段，两套东西各说各的。
  // 现在一条命令先摊成 plan，再照 plan 执行：**plan 是唯一执行入口**。
  //
  // 但"照 plan 执行"不等于"每段都单独下发一次"。96 开工探针（`_probe96_split.js`）
  //   量出两件事，它们一起决定了拆分规则：
  //   ① **最终位置 0 差异**：同一张图、同一条 seed，「全军驻守北桥」一次下发
  //      与"先移动、到位后再驻守"两段下发，45 秒后 8 支部队的位置逐支相同。
  //      因为 d 层的 `groupAssign(DEFEND,x,y)` 本来就含"走过去"——94 说的"功能等价"。
  //   ② **回执会掉一句**：拆成两段，第一段的回执只说得清第一段。
  //      「全军攻击南桥」原本回执里写着"到点即战：沿途接敌，到点打 4 格内敌军"，
  //      拆完只剩"前往南桥"——玩家在按下这句话的那一刻，就不知道到了桥头要打。
  //      这是 91 那条「不许用另一种丢弃换一种丢弃」的直接反例。
  //
  // 所以拆不拆，由**这一段有没有"必须单独发生时点"**决定，不由段数决定：
  //   · 段带显式 `when`（要在中间等一个条件）→ **必须拆**，否则条件无处可挂；
  //   · 段是**开关型状态**（宾语是开关、兵不动：戒备、过河禁令、不击杀）→ **必须单独下发**，
  //     因为它改的是"接敌时怎么办"，等到位就晚了（「活捉」会变成"打死了再想起来抓活的"）；
  //   · 其余多段（走过去再守／再攻／再占）→ **一次下发，下发最后一段的 cmd**。
  //     前面几段是它的前置，d 层原生承接。这不是"退回旧实现"，是照探针的结论执行：
  //     拆了没有收益，还丢一句回执。
  //
  // 于是"条件插不进阶段中间"这件事的落点就有了：b 层哪天给第二段挂上 `when`，
  //   同一张 plan 立刻从"一次下发"变成"两段放行"，c 层不必再改。
  function isSwitchStep(st){
    const a=((st&&st.assigns)||[])[0]||{};
    // 宾语是"开关本身"（obj.kind==='state'）才是兵不动的那种；DEFEND 也是 STATE 类，
    //   但它的宾语是地点，那一段必须等兵走到，不能同刻下发。
    return !!(a.obj&&a.obj.kind==='state');
  }
  // 受令集合钉进整张计划。为什么必须钉：拆出来的第二段是**过一会儿**才发的一句话，
  //   那时玩家可能已经改了选中、部队也可能走出了画面——不钉的话
  //   「全军驻守北桥」的第二段会按"当前选中"重新解析主语，八支兵的令变成一支兵的令。
  //   权威来源是第 1 段实际受令的那批部队（`lastSubjects`），不再算一遍：两套算法必漂。
  function pinPlan(plan,ids){
    if(!ids||!ids.length)return;
    for(const st of (plan&&plan.steps)||[]){
      for(const a of st.assigns||[]){
        if(!a.subj||!a.subj.length||(a.subj.length===1&&a.subj[0]==='ALL'))a.subj=ids.slice();
      }
      if(st.cmd){
        // 玩家点了名就照他点的——钉住只负责"没说清的那部分"，不替玩家改主语
        const cur=st.cmd.unitIds||[];
        if(!cur.length||(cur.length===1&&cur[0]==='ALL')){
          st.cmd.unitIds=ids.slice();
          st.cmd.subjectAuto=false;
        }
      }
    }
  }
  function okStatus(s){return s!=='FAILED'&&s!=='UNSUPPORTED'&&s!=='CLARIFY';}
  function execPlan(plan,src,opt){
    opt=opt||{};
    const steps=(plan&&plan.steps)||[];
    if(!steps.length)return {status:'FAILED',interp:'',feedback:'空计划',staged:0};
    const first=steps[0];
    if(first.when&&first.when.kind!=='arrived'){
      if(!armQueue(plan,src)){
        emit(src,'这条命令没有挂起：现在没有可受令的部队（画面里没有，也没点名）。');
        return {status:'FAILED',interp:'',feedback:'没有可受令的部队',staged:0};
      }
      const row=queueView(activeQueue);
      const fb=row.number+'号队列，'+row.waiting+'，随后'+row.next.what+'。';
      tell(fb);
      return {status:'QUEUED',interp:'',feedback:fb,armed:true,staged:0};
    }
    // ── 161（③）：并行计划＝几道**互不相干**的令，同一刻全发出去 ──────────
    // 只在 parseChain 判定"每段自带主语且无条件"时才会走到这里（见那边的三条判据）。
    // 与下面的"拆"是两件事：拆是时间上的先后（先到位再守），并行是空间上的各干各的。
    if (opt.parallel && steps.length > 1) {
      let okN = 0, last = null;
      const said = [];
      for (const st of steps) {
        // 每段都走 issueStep（它就是"带 cmd 的一段"的唯一发令口），
        //   不在这里另开一条 issueCommand 直呼——执行入口只有一处，源码级判据盯着这条。
        const o = issueStep(st, src);
        if (okStatus(o.status)) okN++;
        if (o && o.feedback) said.push(o.feedback);
        last = o;
      }
      const stt = okN === steps.length ? 'EXECUTED' : (okN ? 'PARTIAL' : 'FAILED');
      // 中文句子之间不留空格（每段 feedback 自己以句号收尾）；空格只在英文排版里有意义。
      return { status: stt, interp: (last && last.interp) || '', feedback: said.join(''),
        staged: 0, parallel: steps.length };
    }
    // 不需要拆：一次下发，下发**最后一段**——它才是完整动作（前面几段是它的前置）
    //   `opt.explicit` ＝ 这张计划的每一段都是**玩家自己明说的几件事**（组合句），
    //   它们各自都要真发生一次，不能压成"最后那件事"。与 ops 那种"一句话隐含的阶段"
    //   是两种东西：前者是玩家的两句话，后者是一句话的两个阶段。
    // C1/C1R：只折叠**单条命令内部展开**的同主体、同站点 MOVE→CAPTURE（plan.opsSingle 标记）。
    //   「张飞占领西营」这一句的两段由同一 cmd 复制而来（同主语、同 locId），d 层一次
    //   groupAssign 带真实 captureSiteId 走过去并进圈，前段没有独立时序可丢。
    //   显式多段（「张飞去北营，再占领西营」「张飞去西营，到了就占下来」）是玩家的两件事：
    //   压成最后一段会把前段目的地与主语一起丢掉，退回按"当前画面"兜底→误派六支。必须按段放行，
    //   第二段由 pinPlan 用第一段实际受令者继承主语。
    const sameSubj=(a,b)=>JSON.stringify(a.unitIds||[])===JSON.stringify(b.unitIds||[])
      &&(a.leaderId||null)===(b.leaderId||null)&&!!a.allDeputies===!!b.allDeputies;
    const captureCollapse=plan.opsSingle==='CAPTURE'&&steps.length===2
      &&steps[0].cmd&&steps[0].cmd.action==='MOVE'&&steps[1].cmd&&steps[1].cmd.action==='CAPTURE'
      &&!steps[1].when&&!steps[1].now
      &&!!steps[0].cmd.locId&&steps[0].cmd.locId===steps[1].cmd.locId
      &&sameSubj(steps[0].cmd,steps[1].cmd);
    const split=!captureCollapse&&(opt.explicit?(steps.length>1):steps.some((st,k)=>k>0&&(st.when||isSwitchStep(st))));
    if(!split){
      const last=steps[steps.length-1];
      const out=last.cmd?issueCommand(last.cmd,src):issueStep(last,src);
      return Object.assign({},out,{staged:0});
    }
    const out=first.cmd?issueCommand(first.cmd,src):issueStep(first,src);
    if(!okStatus(out.status))return Object.assign({},out,{staged:0});
    pinPlan(plan,(lastSubjects||[]).map(u=>u.id));
    // 紧跟着的"开关型状态段"同刻下发：它不改位置，等到位只会让它来得太晚。
    //   **只对"一句话隐含的阶段"成立**（ops）：玩家说「活捉敌枪兵队」，俘虏状态必须和
    //   攻击同刻打开。但玩家明说「去桥上然后戒备」时，那个"然后"是他说的时间点——
    //   提前开到路上就把"然后"丢了，所以 explicit 的计划一律按段放行（78 口径不变）。
    //   102：组合句里含 ops 的那一段（`st.now`）是例外——它同样是"一句话的两个阶段"，
    //   只是这句话长在组合句里；不在这里放行，活捉/冲锋/加速就会被排到"到位之后"。
    let i=1;
    while(i<steps.length&&isSwitchStep(steps[i])&&!steps[i].when&&(!opt.explicit||steps[i].now)){
      issueStep(steps[i],`${src}（第 ${i+1} 段）`);
      i++;
    }
    let staged=0;
    if(i<steps.length){
      // 与组合句那条路同一个对象形状（78），tickQueue 不必知道这是哪种来源的计划
      if(!installQueue({plan,idx:i,src,since:api.sim.simTime,noticed:false,armedIdx:-1},
          (lastSubjects||[]).map(u=>u.id))){
        return {...out,status:'PARTIAL',feedback:'前令已下，后续步骤没有可受令的部队。',staged:0};
      }
      staged=steps.length-i;
      const row=queueView(activeQueue);
      const notice=queueNotice(row);
      // 第一段已经播过受理结果。链路只写屏幕和日志，避免紧接着又说一次“知道了”。
      const a=adj();
      api.ui.echo(a?a.remark(notice):notice);
      return {...out,feedback:(out.feedback||'')+notice,staged,queued:staged};
    }
    return Object.assign({},out,{staged:staged,queued:staged});
  }
  // 扁平命令一律走这里：先摊成 plan，再照 plan 执行
  function execPlanOf(cmd,src){return execPlan(planOf(cmd),src);}

  // 敌情汇报（83）：**问答通道与 REPORT 动作共用这一处**。
  //   分两处写必然漂（"问句里报的和下令报的不一样"），而且两处都得记得走迷雾。
  //   数据源只有 `enemyFogState()`——它已经按迷雾过滤过（live / lagged / ghost），
  //   绝不遍历 `sim.enemies` 数总数：那是开图。
  function deliverFoeReport(src,onlyId){
    const sim=api.sim;
    const st=sim.enemyFogState();
    const rows=[];
    for(const [id,s] of st){
      if(onlyId&&id!==onlyId)continue;
      const e=sim.enemies.find(x=>x.id===id);
      rows.push({id,name:e?e.name:'敌军',mode:s.mode,x:s.x,y:s.y,age:s.age||0,hp:s.hp,maxHp:s.maxHp});
    }
    const a=adj();
    if(a&&a.reportFoeU)a.deliverOrder(a.reportFoeU(rows));
    else emit(src,rows.length
      ?rows.map(r=>`${r.name}：${r.mode==='live'?'看得见':'最后在 ('+Math.round(r.x)+','+Math.round(r.y)+')'}`).join('\n')
      :'还没见到敌军。');
    return rows.length;
  }
  // ── 102：「我知道哪些敌人」只有这一个来源 ──────────────────────────────
  // 凡是**要对玩家说出来**的敌军（点名、报距离、列候选、接受补充）一律走这里，
  //   绝不遍历 `sim.enemies`：那是整张战斗序列，念出来就是开图。
  //   条目形态与 deliverFoeReport 一致：live 看得见 / lagged 友军报告（位置滞后）/ ghost 残影。
  function knownFoes(){
    const out=[];
    for(const [id,s] of api.sim.enemyFogState()){
      const e=api.sim.enemies.find(x=>x.id===id);
      out.push({id,name:(e&&e.name)||'敌军',mode:s.mode,x:s.x,y:s.y,age:s.age||0});
    }
    return out;
  }
  function nearestKnown(point,list){
    if(!point)return null;
    let best=null;
    for(const f of list){
      const d=Math.hypot(point.x-f.x,point.y-f.y);
      if(!best||d<best.dist)best={foe:f,dist:d};
    }
    return best;
  }

  // 102：提交代次。语义兜底是**异步**的（本地句向量模型就绪时），一句"枪兵队"挂起后
  //   玩家改下"全军停止"，旧结果晚到会把停止顶掉、又发一条机动令（审查实测 88 格）。
  //   每次进 dispatchOrClarify +1，回来时对不上就作废——晚到的旧理解不许覆盖新命令。
  let submitSeq=0;

  // ── 172：多段命令的逐段执行/逐段追问/逐段回执 ──────────────────────────
  // 把一条不完整段的追问挂进 cmdClarify：缺什么写在 cmd.__missing，答话按缺件走
  //   （缺动作由 submitText 把主语和回答拼回去；缺地点/目标走 fillAndRun）。
  function askSegQuestion(seg,src,rest){
    const c=seg.cmd||{action:null,unitIds:[],unsupported:[]};
    if(!c.unsupported)c.unsupported=[];
    c.__missing=seg.missing||(!c.action?'action':null);
    const subject=segSubjectWord(seg);
    const q=(subject?subject+'：':'')+(seg.question||fallbackSegQuestion(seg));
    cmdClarify(c,q,src,seg.options||U.parse(seg.text).options||null);
    cmdPending.subjectText=segSubjectWord(seg);
    cmdPending.multiSeg=seg;
    cmdPending.restSegs=rest||[];
    return q;
  }
  function askNextIncomplete(rest,origSrc){
    if(!rest||!rest.length)return;
    askSegQuestion(rest[0],origSrc,rest.slice(1));
  }
  function segSummary(segs,resBySeg){
    return (segs||[]).map(s=>{
      const r=resBySeg&&resBySeg[s.i]?resBySeg[s.i]:null;
      return {i:s.i,text:s.text,complete:!!s.complete,why:s.why||null,missing:s.missing||null,
        status:r?r.status:(s.complete?null:'SKIPPED'),
        action:(s.cmd&&s.cmd.action)||null,leaderId:(s.cmd&&s.cmd.leaderId)||null,
        locId:(s.cmd&&s.cmd.locId)||null,
        question:s.complete?null:(s.question||fallbackSegQuestion(s)),
        intent:r?r.intent:null};
    });
  }
  // 172：b 的 parseSegments 判成 multi 时走这里：每段 complete 的单独下发（主语各不同＝并行），
  //   complete:false 的段不下发、逐段追问；回执合成一句、每段带主语。
  function execMultiChain(chain,src,followUp){
    const sim=api.sim;
    const segs=chain.segments||[];
    for(const s of segs)if(!s.complete)s.options=U.parse(s.text).options||null;
    const resBySeg={};
    const executedCmds=[];
    const allIntents=[];
    let executed=0;
    for(const s of segs){
      if(!s.complete||!s.cmd||!s.cmd.action)continue;
      const before=lastIntents.length;
      capturedOrders=[];muteOrderEmit=true;
      let o;
      try{o=execPlan(planOf(s.cmd),src,{followUp:followUp,explicit:true});}
      catch(e){o={status:'FAILED',interp:'',feedback:(e&&e.message)||'执行出错'};}
      finally{muteOrderEmit=false;}
      const orders=capturedOrders.slice();capturedOrders=[];
      const ints=lastIntents.slice(before);
      resBySeg[s.i]={status:o.status,intent:ints[0]||null,intents:ints,feedback:o.feedback||'',orders:orders};
      for(const it of ints)allIntents.push(it);
      if(okStatus(o.status)){executed++;executedCmds.push(s.cmd);}
    }
    const incomplete=segs.filter(s=>!s.complete||!s.cmd||!s.cmd.action);
    let status;
    if(executed===0)status=incomplete.length?'CLARIFY':'FAILED';
    else if(incomplete.length===0&&segs.length&&segs.every(s=>resBySeg[s.i]&&resBySeg[s.i].status==='EXECUTED'))status='EXECUTED';
    else status='PARTIAL';
    // 逐段短语（成功段带主语）：优先用执行器实际产出的回执字段，缺了再用 cmd 兜底。
    const phrases=[];
    for(const s of segs){
      const r=resBySeg[s.i];
      if(!r||!okStatus(r.status))continue;
      const ord=r.orders.find(x=>x&&x.body&&typeof x.body==='object'&&x.status!=='FAILED'&&x.status!=='UNSUPPORTED');
      let ph=ord?orderPhrase(ord.body):'';
      if(!ph){const sub=cmdSubjectLabel(s.cmd);ph=sub+chainInterp([s.cmd],false);}
      if(ph)phrases.push(ph);
    }
    if(phrases.length){
      const body=orderOf({act:phrases.join('；')});
      const fb=segs.map(s=>resBySeg[s.i]&&resBySeg[s.i].feedback).filter(Boolean).join('');
      emit(src,body,status==='EXECUTED'?'EXECUTED':'PARTIAL',fb);
    }
    let incQ='';
    if(incomplete.length)incQ=askSegQuestion(incomplete[0],src,incomplete.slice(1));
    const interp=executedCmds.length?chainInterp(executedCmds,true):'';
    const fbParts=[];
    for(const s of segs){const r=resBySeg[s.i];if(r&&r.feedback)fbParts.push(r.feedback);}
    if(incQ)fbParts.push(incQ);
    const feedback=fbParts.join('');
    const segsOut=segSummary(segs,resBySeg);
    lastSegments=segsOut;
    cmdLogCommit({at:sim.simTime,text:src,status:status,interp:interp,feedback:feedback,queued:0,followUp:followUp});
    api.ui.flush();
    return {status:status,interp:interp,feedback:feedback,staged:0,intents:allIntents,segments:segsOut};
  }

  function dispatchOrClarify(src,followUp){
    const seq=++submitSeq;
    const sim=api.sim;
    lastIntents=[];lastSegments=null;lastRefusals=[];
    const corr=U.cmdCorrected(src);
    // 战术词判定排在最前，且必须按**整句**判（70）：
    //   「遇到敌人就打」会被 parseChain 切成「前往 + 攻击」两段，条件指令的模式跨段，
    //   分段后哪一段都匹配不到——按段判等于漏判。
    // 为什么必须先于追问：若先问"往哪儿"，玩家答了地点，兵就会无条件冲向那个地点；
    //   他以为设好了条件，实际下的是一条无条件令。"要求不成立"必须排在"命令成立但缺件"前面。
    const wholeCmd=U.parse(src).cmd;
    const tbWhole=tacticBlock(wholeCmd);
    if(tbWhole){
      const out=rejectTactic(wholeCmd,src,tbWhole);
      cmdLogCommit({at:sim.simTime,text:src,status:out.status,interp:'',feedback:out.feedback,followUp});
      api.ui.flush();return;
    }
    const chain=parseChain(src);
    if(chain){
      if(api.rec)api.rec('b',{text:src,chain:{ok:chain.ok,seg:chain.seg,cmds:chain.cmds,
        multi:!!chain.multi,segments:chain.segments?chain.segments.map(s=>({i:s.i,text:s.text,
          complete:!!s.complete,why:s.why||null,missing:s.missing||null,
          action:(s.cmd&&s.cmd.action)||null,leaderId:(s.cmd&&s.cmd.leaderId)||null,
          locId:(s.cmd&&s.cmd.locId)||null,question:s.question||null})):undefined}});
      if(!chain.ok){
        // 83：能被"答一句"补上的歧义（缺地点/缺部队/缺目标）先挂着，不把整条打掉。
        const cq=chain.clarify;
        if(cq&&cq.missing&&cq.tailCmds&&cq.tailCmds.length){
          // `__missing` 必须写在 cmd 上：应答路径读的是它（submitText 里 `cmdPending.cmd.__missing`），
          //   不写的话玩家答"北桥"会被当成一条新的、不完整的命令，追问上下文当场丢光——
          //   第一版就是这么写的，现象和"整条作废"一模一样。
          cq.cmd.__missing=cq.missing;
          cmdPending={cmd:cq.cmd,question:cq.question,src,options:cq.options||null,chain:cq.tailCmds};
          askTurn(cq.question,src);
          cmdLogCommit({at:sim.simTime,text:src,status:'CLARIFY',interp:'',feedback:cq.question,followUp});
          api.ui.flush();return;
        }
        emit(src, `组合命令没有执行：第 ${chain.seg} 段无法理解——${chain.reason}`);
        cmdLogCommit({at:sim.simTime,text:src,status:'FAILED',interp:'',feedback:`组合第 ${chain.seg} 段无效：${chain.reason}`});
        api.ui.flush();return;
      }
      if(corr.length&&chain.cmds.length)chain.cmds[0].unsupported.push('已自动纠正错字：'+corr.join('、'));
      // 172：b 的多段（主语各不相同）走逐段执行/逐段回执/逐段追问。
      if(chain.multi){
        return execMultiChain(chain,src,followUp);
      }
      // 96：整条链交 execPlan —— 与单段命令、与 b 层 ops 走的是**同一个执行入口**。
      //   78 那条"第一段自己带条件就不发令、整条挂起"搬进 execPlan，判据与文案一字未改；
      //   区别只在于：以前这里手写"发第一条 + 挂剩下的"，现在是把整张计划交出去。
      const out=execPlan(planOfSteps(chain.cmds),src,
        {followUp:followUp,explicit:true,parallel:!!chain.parallel});
      if(out.status==='CLARIFY'){
        cmdPending.chain=chain.cmds;   // 补全后连后面的段一起排队
        cmdLogCommit({at:sim.simTime,text:src,status:'CLARIFY',interp:chainInterp(chain.cmds,!!chain.parallel),feedback:out.feedback,followUp});
        api.ui.flush();return;
      }
      if(out.armed){
        cmdLogCommit({at:sim.simTime,text:src,status:'QUEUED',interp:chainInterp(chain.cmds,!!chain.parallel),feedback:out.feedback,followUp});
        api.ui.flush();return;
      }
      // 172：非 multi 路径里的不完整段（line 1107 起改判的 offTopic 段）也不整条不办：
      //   完整段已按原链路执行完，这里逐段追问并改记 PARTIAL/FAILED。
      let incQ='';
      const inc=chain.incomplete||[];
      if(inc.length){
        incQ=askSegQuestion(inc[0],src,inc.slice(1));
        if(okStatus(out.status))out.status='PARTIAL';
      }
      out.intents=lastIntents.slice();
      if(chain.segments)lastSegments=segSummary(chain.segments,null);
      cmdLogCommit({at:sim.simTime,text:src,status:out.status,interp:chainInterp(chain.cmds,!!chain.parallel),
        feedback:(out.feedback||'')+(incQ||''),queued:out.staged||0,followUp});
      api.ui.flush();return;
    }
    const parsed=U.parse(src);
    // 记录 b 层的原始返回（不是"最终怎么执行"）——对拍要比的正是这一层。
    if(api.rec)api.rec('b',{text:src,parsed});
    if(corr.length)parsed.cmd.unsupported.push('已自动纠正错字：'+corr.join('、'));
    // 规则层说"听不懂要做什么"或"什么地点都没认出来"时，先问语义兜底层（b 层的本地句向量）；
    // 规则已检测到多处歧义、正要带编号追问的，不交给语义猜。匹配到就用候选补缺（规则字段优先）。
    const needsFallback=parsed.clarification_required
      // 62：**矛盾句不许交给语义兜底**。兜底是"猜出一个最像的整句"，而矛盾句的整句
      //   恰恰是玩家说错的那一句——实测"全军撤退并按兵不动"被兜底成"全军撤退"（0.87）
      //   直接执行了，追问白问、兵还真被拉走了。矛盾是"要人回答"，不是"要人猜"。
      &&!parsed.conflict
      &&(parsed.missing===null
        ||(parsed.missing==='location'&&!parsed.cmd.locId&&!(parsed.options&&parsed.options.length)));
    if(needsFallback&&U.semanticReady()){
      U.semanticMatch(src).then(cand=>{
        if(seq!==submitSeq)return;     // 这一句早被后面一句覆盖了：旧理解直接作废
        if(cand){U.applySemantic(parsed,cand);runIssued();}
        else runClarify();
      }).catch(()=>{if(seq===submitSeq)runClarify();});
      return;
    }
    if(parsed.clarification_required){runClarify();return;}
    runIssued();
    return;
    function runClarify(){
      parsed.cmd.__missing=parsed.missing;
      cmdClarify(parsed.cmd,parsed.assistantQuestion,src,parsed.options);
      cmdLogCommit({at:sim.simTime,text:src,status:'CLARIFY',interp:'',feedback:parsed.assistantQuestion,followUp});
      api.ui.flush();
    }
    function runIssued(){
      // 空动作（b 只解出主语/目标，没解出动作，如「赵云队」「张飞」「1」单说）：
      //   不落到 cmdValidate 报"这个动作没有执行方式（null）"——那是内部空值，不是玩家能修的话。
      //   改成正常追问动作，并把原话主语挂成 subjectText，下一句补动作时拼回去重走。
      if(!parsed.cmd.action){
        parsed.cmd.__missing='action';
        const q=parsed.assistantQuestion
          ||'要部队做什么？可以说：移动 / 攻击 / 驻守 / 占领 / 集结 / 撤退 / 戒备 / 常行 / 停止 / 报告。';
        cmdClarify(parsed.cmd,q,src,parsed.options);
        cmdPending.subjectText=(parsed.cmd.explicitNamed&&parsed.cmd.explicitNamed.raw)
          ||(parsed.cmd.explicitCollective&&parsed.cmd.explicitCollective.raw)||'';
        cmdLogCommit({at:sim.simTime,text:src,status:'CLARIFY',interp:'',feedback:q,followUp});
        api.ui.flush();return;
      }
      // 96：单条命令也先摊成 plan 再执行（一段＝一次下发，两段＝排队）。
      //   以前这里直接 `issueCommand(cmd)`——b 层说了"这条命令是两件事"，产品仍只做一次下发。
      const out=execPlanOf(parsed.cmd,src);
      out.intents=lastIntents.slice();
      cmdLogCommit({at:sim.simTime,text:src,status:out.status,interp:out.interp,feedback:out.feedback,
        queued:out.staged||0,followUp});
      api.ui.flush();
    }
  }
  // ── 158：可号令名单——序号主语与追问清单的唯一来源 ───────────────────
  // 「一队／二队」是 b 层产出的 '#N' 记号（b 层不认运行时名单，只给记号）。
  // 它按这张名单解析；玩家数着屏幕上「一队」报令、追问时列出的可选部队，
  // 必须是同一张表——两处各算一遍的话，同一个"一队"会在解析时指弓兵队、
  // 在追问清单里却指主将队（1643 原来把主将算成 1）。
  // 主将队不进这张表：语音、打字、点名都调不动它，只能鼠标手动控制。
  // 溃退的也不进——它们不能受命，列进序号只会让"一队"落到一支不动的兵上。
  function commandableUnits(){
    return api.sim.units.filter(u=>u.hp>0&&!u.isRouted&&u!==api.sim.commander);
  }
  // 166：新编成追问时按**武将**列（本部支 id → label 用武将名）；
  //   选了本部支后 cmdResolveUnits 会给本部支，再由 expandGroups 展开整组。
  function choiceGenerals(){
    if(!newGroups())return null;
    const out=[];
    for(const u of commandableUnits()){
      if(u.role!=='leader')continue;
      if(u===api.sim.commander)continue;
      out.push({id:u.id,label:generalName(u)||String(u.name||'').replace(/部.*$/,'')});
    }
    return out.length?out:null;
  }
  function unitChoiceOptions(){return choiceGenerals()||commandableUnits().map(u=>({id:u.id,label:u.name}));}
  function unitChoiceText(){const g=choiceGenerals();return g?U.numbered(g.map(x=>x.label)):U.numbered(commandableUnits().map(u=>u.name));}
  // 追问清单里主将队不在可选名单里（它只能手动控制），但要单独说明一句，
  // 免得玩家数着屏幕说"一队"却指不到那支看得见的队伍。
  function commanderOnlyNote(){
    const c=api.sim&&api.sim.commander;
    return c&&c.hp>0?'主将队只能手动控制，不参与编号。':'';
  }
  const CN_ORD=['零','一','二','三','四','五','六','七','八','九','十'];
  function cnOrdinal(n){return CN_ORD[n]!=null?CN_ORD[n]:String(n);}
  // ── 166：武将组（新编成才有 group；旧 8 支数据一律不走下面这些路径）────────
  // §0：每方三组、本部支 role='leader'、成员 u.group；主将组不受文字/语音命令。
  // 全部判据都先问 hasGroups()——d 线编成没落地时，行为与 158 一字不差。
  function hasGroups(){ return api.sim.units.some(u=>!!u.group); }
  // 166：只有"组上有真武将"（名字＝`<武将名>部·<兵种>`）的图才走整组/追问/旧名拦截。
  //   没有武将身份的图（`?map=gen` 的编成还是旧名）继续按单支走 158 的老路——
  //   名字没换就把主语规则先换上去，玩家会连「枪兵队乙去北桥」都发不出去。
  function newGroups(){ return hasGroups() && (!api.sim.hasNamedGenerals || api.sim.hasNamedGenerals()); }
  function groupOf(u){ return u&&u.group?u.group:null; }
  function groupMembers(gid){ return api.sim.units.filter(u=>u.group===gid); }
  function groupLeader(gid){ return api.sim.units.find(u=>u.group===gid&&u.role==='leader')||null; }
  function isCommanderGroup(gid){ const c=api.sim.commander; return !!(c&&gid===c.group); }
  function generalName(u){
    const gid=groupOf(u); if(!gid)return null;
    const L=groupLeader(gid); if(!L)return null;
    return L.person||String(L.name||'').replace(/部.*$/,'')||null;
  }
  // 点名武将（或组内任一支）→ 展开成整组三支；溃退的剔除，并写进回执说明。
  function expandGroups(list,cmd){
    // 「所有枪兵」或「关羽部枪兵」里领队可能恰是枪兵，不得顺带拉走他的骑、弓队。
    if(!newGroups()||cmd?.scopedSubject||cmd?.explicitNamed?.kind==='ordinal')return list;
    // 167：侦察不走"整组展开"——只从组里挑移动最快的一支，其余原地待命。
    if(cmd&&cmd.action==='RECON')return pickReconUnits(list,cmd);
    const out=[],skipped=[],seen=new Set();
    for(const u of list){
      const gid=groupOf(u);
      if(u.role!=='leader'){if(!seen.has(u)){seen.add(u);out.push(u);}continue;}
      if(!gid||isCommanderGroup(gid)){ if(!seen.has(u)){seen.add(u);out.push(u);} continue; }
      for(const m of groupMembers(gid)){
        if(seen.has(m)||m.hp<=0)continue;
        seen.add(m);
        if(m.isRouted){skipped.push(m);continue;}
        out.push(m);
      }
    }
    if(skipped.length){
      cmd.__groupSkipped=skipped;
      const notes=[];
      for(const s of skipped){
        const g=generalName(s)||'将军';
        const n=`${g}部的${s.type||'部队'}还在溃散，没跟上`;
        if(notes.indexOf(n)<0)notes.push(n);
      }
      for(const n of notes)if(cmd.unsupported.indexOf(n)<0)cmd.unsupported.push(n);
    }
    return out;
  }
  // ── 167：侦察的"只派一支"──────────────────────────────────────────
  // 侦察和别的命令不一样：点名一位将军，出动的**不是他那三支**，而是**组里移动最快的一支**。
  //   理由是侦察要的是"快去看一眼"——三支一起挪，等于把这一路的兵全带走。
  //   §2.1 只给规则不给加成："骑兵快，自然更适合"，快慢照旧由 d 层的 speed 说话，
  //   这里只做挑选，不动任何速度/视野数值（§1 硬边界：不开图、不加成）。
  // 溃退的不参选；整组都溃退/阵亡时留空，让调用方按"无法受命"回执，而不是编一支出来。
  // 两种"点名"分开对待：点了**具体某一支**（兵种词展开出来的）就照他说的派；
  //   只点了**将军**（`role='leader'` 的本部支）才替他挑最快那支——玩家说"张飞去侦察"，
  //   心里要的是"张飞这一路派个人去"，不是"把张飞本人派出去"。
  function pickReconUnits(list,cmd){
    const out=[],seen=new Set(),picked=[];
    for(const u of list){
      const gid=groupOf(u);
      if(!gid||isCommanderGroup(gid)){ if(!seen.has(u)){seen.add(u);out.push(u);} continue; }
      if(seen.has(gid))continue;
      seen.add(gid);
      if(u.role!=='leader'&&u.hp>0&&!u.isRouted){
        picked.push({gid,unit:u,group:generalName(u)});
        out.push(u);
        continue;
      }
      const cand=groupMembers(gid).filter(m=>m.hp>0&&!m.isRouted)
        .sort((a,b)=>(b.speed||0)-(a.speed||0));
      if(!cand.length)continue;
      picked.push({gid,unit:cand[0],group:generalName(cand[0])});
      out.push(cand[0]);
    }
    if(picked.length)cmd.__reconPicked=picked;
    return out;
  }
  // 旧部队名（枪兵队乙/二队/#N）→ §0：不执行，提示点将军名字。
  function legacyNameCheck(cmd,src){
    if(!newGroups())return null;
    const ids=cmd.unitIds||[];
    const seq=ids.some(x=>typeof x==='string'&&/^#\d+$/.test(x));
    const old=/[枪弓骑]兵队[乙丙丁]|[乙丙丁]队|[一二三四五六七八九]队|第[一二三四五六七八九][队支]/.test(src);
    if(!seq&&!old)return null;
    const msg='请点将军的名字，比如「张飞去北桥」。旧的部队名和编号这一版不认了。';
    emit(src,msg);
    return {status:'FAILED',interp:'',feedback:msg};
  }
  // 武将本部阵亡 → 不能再被点名（§5），他的两队由 d 层处理，这里只回执。
  function deadGeneralCheck(cmd,src){
    if(!newGroups())return null;
    for(const id of cmd.unitIds||[]){
      const u=api.sim.units.find(x=>x.id===id);
      if(!u||u.role!=='leader'||u.hp>0)continue;
      if(groupOf(u)&&isCommanderGroup(u.group))continue;   // 主将阵亡照旧终局，不走这条
      const g=u.person||String(u.name||'').replace(/部.*$/,'');
      const msg=`${g}没了，他的两队往回跑了。`;
      emit(src,msg);
      return {status:'FAILED',interp:'',feedback:msg};
    }
    return null;
  }
  // 兵种词主语（骑兵/弓兵/枪兵，b 层展开成多支跨组同兵种）→ 追问"哪位将军的X？"
  function groupWordClarify(cmd,raw,src){
    if(cmd.scopedSubject||!newGroups()||!raw.length||(cmd.unitIds||[]).indexOf('ALL')>=0)return null;
    const gs=new Set(raw.map(u=>u.group).filter(g=>g&&!isCommanderGroup(g)));
    if(gs.size<2)return null;
    const types=[...new Set(raw.map(u=>u.type).filter(Boolean))];
    if(types.length!==1)return null;
    const type=types[0],opts=[];
    for(const g of gs){
      const L=groupLeader(g);
      if(L&&groupMembers(g).some(m=>m.type===type&&m.hp>0&&!m.isRouted))
        opts.push({id:L.id,label:`${generalName(L)||'将军'}部的${type}`});
    }
    if(opts.length<2)return null;
    const q=`哪位将军的${type}？当前可选：${U.numbered(opts.map(o=>o.label))}。`;
    cmdClarify(cmd,q,src,opts);
    return {status:'CLARIFY',interp:'',feedback:q};
  }
  // ── 167：侦察的两条命令级拦截（都在主语解析之前）──────────────────────
  // 侦察派出去的是**一个人和他的兵**，不是"全军"。所以它比其它动作多两道问：
  //   ① 你说的是主将本人 → 拒；② 你压根没说派谁 → 问。
  // 两条都只判"玩家嘴上说的是谁"，不碰编成数据以外的东西。
  function reconCommanderRefuse(cmd,src){
    const id=cmd.leaderId||(cmd.unitIds||[]).find(x=>typeof x==='string');
    if(!id||typeof id!=='string')return null;
    const u=api.sim.units.find(x=>x.id===id);
    if(!u)return null;
    const c=api.sim.commander;
    const isCmdr=u===c||(c&&u.group&&u.group===c.group);
    if(!isCmdr)return null;
    const name=(c&&(c.person||String(c.name||'').replace(/部.*$/,'')))||'主将';
    const msg=`侦察得派副将去。${name}是全军的根，得留在中军坐镇——主将队也只能手动控制，说话和打字都调不动它。`+
              `\n要侦察就说「${reconAskWhoHints()}」。`;
    emit(src,msg);
    return {status:'FAILED',interp:'',feedback:msg};
  }
  // 没点将：追问"派哪位将军去？"。**不默认全军**，也不落到画面回退——
  //   侦察的全部意义是"派一支去看"，默认全军出去等于把家底全押上，和玩家说的相反。
  // 两套问法：有武将名的图按将军问（§2.1 原话）；还没换名的图只能按部队问，
  //   但**口径是同一条**——"只派一支，你说派哪支"，不因为名字没换就退回"大家一起上"。
  function reconAskWho(cmd,src){
    const gen=choiceGenerals();
    const opts=gen||commandableUnits().map(u=>({id:u.id,label:u.name}));
    if(!opts.length)return null;
    cmd.__missing='unit';
    const q=gen
      ? `侦察只派一支去。派哪位将军？当前可选：${U.numbered(opts.map(o=>o.label))}。`
      : `侦察只派一支去。派哪支部队？当前可选：${U.numbered(opts.map(o=>o.label))}。`;
    cmdClarify(cmd,q,src,opts);
    return {status:'CLARIFY',interp:'',feedback:q};
  }
  function reconAskWhoHints(){
    const opts=choiceGenerals()||commandableUnits().map(u=>({id:u.id,label:u.name}));
    const one=opts&&opts[0]?opts[0].label:'赵云';
    return `${one}去侦察东南树林`;
  }
  function cmdResolveUnits(cmd){
    if(cmd.unitIds.includes('ALL'))return api.sim.units.filter(u=>u.hp>0);
    const pool=commandableUnits();
    const out=[];
    for(const id of cmd.unitIds){
      if(typeof id==='string'&&/^#\d+$/.test(id)){
        const n=parseInt(id.slice(1),10)-1;
        if(n>=0&&n<pool.length&&out.indexOf(pool[n])<0)out.push(pool[n]);
        continue;
      }
      const u=api.sim.units.find(x=>x.id===id);
      if(u&&out.indexOf(u)<0)out.push(u);
    }
    return out;
  }
  // ── 画面内的友军（62）────────────────────────────────────────────
  // "画面"就是主视图＝主将视野框（ui.viewTiles 与相机同源，玩家看到什么，规则就是什么）。
  // 为什么不让 c 层自己按"离主将多少格"再算一套：两套数一定会在边界上打架——
  //   画面内画着、命令却不生效（或者反过来），这种自相矛盾最难解释。
  // 纯逻辑环境（没有 ui.viewTiles）时不设限：宁可放宽，也不要让命令在测试桩里凭空失败。
  function unitsInView(){
    const live=api.sim.units.filter(u=>u.hp>0&&!u.isRouted);
    if(!api.ui||!api.ui.viewTiles)return live;
    const vt=api.ui.viewTiles();
    return live.filter(u=>u.x>=vt.x0&&u.x<=vt.x1&&u.y>=vt.y0&&u.y<=vt.y1);
  }
  function cmdNotes(cmd){
    // 部队回退（选中/沿用上一条）的说明已在回退发生处直接写进 unsupported，这里只收集
    return [...cmd.unsupported];
  }
  // 统一执行入口：文字命令全部经此分发到与鼠标相同的执行器（sim 底部的 c↔d 契约）。
  // 每条路径返回 {status, interp, feedback}，命令日志据此统计"多少命令被正确执行"：
  //   EXECUTED 全部受命 · PARTIAL 部分受命（其余抗命/无路） · FAILED 未能执行 · CLARIFY 需要补信息 · UNSUPPORTED 未实现
  function issueCommand(cmd,src){
    const bad=cmdValidate(cmd);
    if(bad.length){
      const msg=`这条命令没有执行：${violationText(bad)}。`;
      emit(src,msg);
      return {status:'FAILED',interp:'',feedback:msg,violation:bad};
    }
    // 执行层才知道谁真正受令。先收齐分派结果，再一次性生成屏幕回执与语音。
    const tx={units:[],planned:[],excluded:[],actual:new Set(),tracked:false,reason:new Map()};
    const record=result=>{
      tx.tracked=true;
      for(const id of result.acceptedIds||[])tx.actual.add(id);
      for(const r of result.rejected||[])tx.reason.set(r.id,r.reason);
      return result;
    };
    let receipt=null;
    const send=(from,body,status,fb)=>{
      if(body&&typeof body==='object')receipt={from,body,status,fb};
      else emit(from,body,status,fb);
    };
    const priorStance=['STANCE_ON','STANCE_OFF'].includes(cmd.action)?
      new Map(api.sim.units.map(u=>[u.id,u.stance])):null;
    const out=issueCommandInner(cmd,src,tx,record,send);
    const ok=okStatus(out.status);
    const idsOf=us=>[...new Set(us.map(u=>u.id))];
    const live=tx.units.filter(u=>u.hp>0&&!u.isRouted);
    // 只有全有全无的执行器（停止、加速等）可按全员成功处理。
    const accepted=ok?live.filter(u=>tx.tracked?tx.actual.has(u.id):out.status==='EXECUTED'):[];
    const ids=idsOf(accepted);
    const missing=tx.units.filter(u=>!ids.includes(u.id));
    const rejected=missing.map(u=>({id:u.id,reason:tx.reason.get(u.id)||
      (u.hp<=0?'已阵亡':u.isRouted?'溃退中':u===api.sim.commander?'主将本部仅可手控':
       (out.status==='FAILED'&&out.feedback)||'未能受令')}));
    if(ok&&tx.units.length&&missing.length)out.status=ids.length?'PARTIAL':'FAILED';
    if(executingQueue&&tx.units.length)out.acceptedIds=ids.slice();
    if(okStatus(out.status)&&tx.intent){
      // ids 保留 176 及之前的语义主语口径，实际受令只能读 acceptedIds。
      const plannedIds=idsOf(tx.planned);
      lastIntents.push({...tx.intent,plannedIds,ids:plannedIds.slice(),acceptedIds:ids,
        excludedIds:idsOf(tx.excluded),rejected});
      if(accepted.length){
        if(!executingQueue)lastSubjects=accepted;
        if(cmd.action!=='RUSH_ON')api.sim.setRush(accepted,false,true);
        if(cmd.action==='ATTACK')api.sim.setCapture(accepted,false,true);
        api.sim.setHoldFire(accepted,cmd.suppress?'passive':null);
        const task=noteTasking(cmd,accepted,tx.lm,src);
        if(task&&priorStance)task.priorStance=priorStance;
      }
    }else if(out.status==='FAILED')lastRefusals.push(...rejected);
    if(receipt){
      const {from,body,fb}=receipt;
      if(Array.isArray(body.who)&&ids.length&&missing.length){
        const actual=body.who.filter(u=>ids.includes(u.id));
        if(body.who.__excludedCommander)actual.__excludedCommander=true;
        body.who=actual;
        const reasons=new Map();
        for(const u of missing){
          const why=tx.reason.get(u.id)||'未能受令';
          if(!reasons.has(why))reasons.set(why,[]);
          reasons.get(why).push(u.name);
        }
        body.notes=(body.notes||[]).concat([...reasons].map(([why,names])=>names.join('、')+why));
        out.interp=orderText(body);
      }
      emit(from,body,out.status,fb);
    }
    return out;
  }
  function issueCommandInner(cmd,src,tx,record,emit){
    const sim=api.sim,ui=api.ui;
    const lastToast=()=>ui.lastToast();
    const notes=()=>cmdNotes(cmd);
    if(cmd.action==='FOLLOW'&&cmd.followId&&!cmd.leaderId&&!cmd.unitIds?.length&&!cmd.explicitCollective){
      const q='由哪位将军跟随？当前可选：'+unitChoiceText()+'。';
      cmd.__missing='unit';cmdClarify(cmd,q,src,unitChoiceOptions());
      return {status:'CLARIFY',interp:'',feedback:q};
    }
    if(cmd.leaderId && !(cmd.unitIds||[]).length){
      // FOLLOW 的被跟随者必须由 b 明确给出（followId / followAnchor），不能拿主语顶替——
      //   否则「张飞跟随」会把 leaderId 当成 followId，执行成"张飞部领军张飞部"的自跟随。
      //   没有明确对象时不补 unitIds，交给 FOLLOW 分支统一追问"谁跟谁"。
      if(cmd.action==='FOLLOW' && !cmd.followId && cmd.followAnchor!=='COMMANDER'){
        // 留空，由 FOLLOW 分支追问
      } else cmd.unitIds=[cmd.leaderId];
    }
    if(cmd.allDeputies && !(cmd.unitIds||[]).length) cmd.unitIds=['ALL'];
    // 战术词判定（70）：b 层只标了"玩家说了什么"，"现在做不做得到"在这里判。
    //   必须在任何执行器调用之前——capture 放过去就是把活人打死，
    //   这不是"执行得不够好"，是执行结果和玩家说的那句话相反。
    const tb=tacticBlock(cmd);
    if(tb)return rejectTactic(cmd,src,tb);
    // ── 167：侦察（RECON）从"未实现"改成可执行能力 ──────────────────────
    // 这里原来是一条 `UNSUPPORTED` 提前返回，附带一段"当前获取敌情只靠视野…也不再有友军通报"的
    //   替代说明。那段说明的后半句本身就是错的：任何友军看见的敌人都会经 `enemyFogState()`
    //   的 `lagged`（2 秒延迟）报回来（见 sim.js），根本没有"没有友军通报"这回事。
    // 现在整段删掉，侦察走下面的正常执行链（主语 → 追问 → 执行 → 回执）。
    // 留在这里的只有一条**侦察特有**的命令级拦截：主将不能亲自去（见下）。
    //   另一条"没点将就问"不能放在这里——那时主语还没解析，问出来分不清是"没说"还是"说了一支"。
    //   它在主语解析之后、按实际解析结果判（`reconAskWho`）。
    if(cmd.action==='RECON'){
      const refuse=reconCommanderRefuse(cmd,src); if(refuse)return refuse;
    }
    // "掩护我/跟我上"（上司定：护卫主将；主将未实装前以将旗单位为代理）——b 层 GUARD_ME 动作
    if(cmd.action==='GUARD_ME'){
      const bodyguard=sim.units.filter(u=>u.hp>0&&!u.isRouted&&u!==sim.commander);
      if(bodyguard.length){
        tx.planned=tx.units=bodyguard;tx.intent={act:cmd.action,at:null,foe:null};
        const r=record(sim.followUnit(bodyguard,sim.commander,true));
        const label=sim.commander?sim.commander.name:'主将';
        const st=r.n>0?'EXECUTED':'FAILED';
        // 「主将实体未实装，暂以将旗部队代理」是写给开发的话，玩家看了只会以为程序有毛病。
        //   79 起屏幕由副将按字段生成，这类免责说明不进字段，也就不用再从屏幕上删。
        const ord=orderOf({who:bodyguard,act:'护卫',tgt:label});
        emit(src, ord, st, lastToast());
        return {status:st,interp:orderText(ord),feedback:lastToast()};
      }
    }
    // 缺件校验，一次只问一件，按 部队 → 地点 → 目标 的顺序
    // 166：武将组三道检查放在主语解析之后、画面回退之前——
    //   旧名/阵亡直接挡回，兵种词按武将追问；都只对有 group 的新编成生效。
    if(newGroups()){
      const dead=deadGeneralCheck(cmd,src); if(dead)return dead;
      const old=legacyNameCheck(cmd,src);  if(old)return old;
    }
    let rawSubject=cmdResolveUnits(cmd);
    // B 尚未传递将名后的兵种时，仅收窄明确的「某将部+本组兵种」。
    // 只使用当前编成，无法唯一匹配时不推断。
    const named=cmd.explicitNamed;
    if(named?.leaderId&&named.raw&&src.startsWith(named.raw)){
      const suffix=src.slice(named.raw.length);
      const matches=groupMembers(groupOf(sim.units.find(u=>u.id===named.leaderId)))
        .filter(u=>u.type&&suffix.startsWith(u.type));
      if(matches.length===1)rawSubject=matches;
    }
    if(newGroups()){
      const ask=groupWordClarify(cmd,rawSubject,src); if(ask)return ask;
    }
    let list=expandGroups(newGroups()?rawSubject:cmdResolveUnits(cmd),cmd);
    // ── c/B1b：原话点了敌方目标、却没说谁去打 → 必要确认，不默认全军/沿用上一条 ──
    //   只看 b 的原话来源字段：completedSubject 是省略还原／上下文补全，不能冒充玩家点了名。
    //   「进攻张郃队」与「所有人进攻」的缺件分开：前者问"哪位武将去打张郃队？"，
    //   后者主体已明（ALL），按现有 ATTACK 分支的目标追问走。
    if(cmd.action==='ATTACK'&&!cmd.tactics?.length
       &&/^[A-Z][A-Z_]+$/.test(cmd.explicitFoe?.group||'')&&cmd.foeNeedsBranch
       &&!cmd.explicitNamed&&!cmd.explicitCollective&&!cmd.completedSubject
       &&!(cmd.unitIds||[]).length&&!cmd.leaderId
       &&!api.ui.liveSelection().some(u=>u.hp>0&&!u.isRouted&&u!==sim.commander
          )){
      cmd.__missing='unit';
      const foeWord=(cmd.explicitFoe&&(cmd.explicitFoe.raw||cmd.explicitFoe.person||cmd.explicitFoe.group))||'那支敌军';
      const q=`哪位武将去打${foeWord}？当前可选：${unitChoiceText()}。`;
      cmdClarify(cmd,q,src,unitChoiceOptions());
      return {status:'CLARIFY',interp:'',feedback:q};
    }
    // ── 167：侦察不沿用、不选中、不按画面兜底 ─────────────────────────────
    // 上面那几条回退是为"短令"设计的（"戒备""去北桥"不点名就对着眼前这些喊）。
    //   侦察不适用：它是**派一支出去**，沿用上一条的部队或按画面全抓，结果都是"把家底挪走"。
    //   §2.1 的口径是"未点将就追问派谁"，所以这里先拦住——不走进下面那段回退，
    //   否则「侦察北桥」紧跟「枪兵队去北桥」会悄悄继承上一支，玩家根本不知道自己派了谁。
    if(cmd.action==='RECON'&&!list.length){
      const ask=reconAskWho(cmd,src);
      if(ask)return ask;
    }
    // ── 171：撤退没有明确主语、也没有目标信息时不落全军 ────────────────────
    // 下面那段短令回退（选中 → 沿用上一条 → 画面内全部）会把「预队撤退」这类没点名的
    // 撤令扩成全军撤——日志里六支一起跑就是这么来的。撤退是重大行动，必须点将；
    // 主语一个都没解析出来、又没说往哪/退多少，就追问，只列本方副将。
    // 带方向/距离/地点的撤退（「往后退两格」「那就退到北桥」）意图明确，照旧走 62/63 回退；
    // 169c 回退剔除整个主将组的逻辑一行不动。
    const retreatHasTarget=!!(cmd.retreatTo||cmd.locId||cmd.dir||cmd.dist);
    if(cmd.action==='RETREAT'&&!list.length&&!retreatHasTarget){
      cmd.__missing='unit';
      const q=`哪位将军撤？当前可选：${unitChoiceText()}。`;
      cmdClarify(cmd,q,src,unitChoiceOptions());
      return {status:'CLARIFY',interp:'',feedback:q};
    }
    // ── 短令的作用范围（62 定规矩、63 扩到全部动作）──────────────────────
    // 「放箭」「冲锋」「往前走」「原地驻守」「撤」「戒备」这种**没点名**的口令，
    //   是对**画面里的部队**喊的；画面外的部队听不见，要调它必须报名字（"弓兵队放箭"）。
    // 62 只做了战斗口令；63 上司明确"扩到移动/驻守/撤退/戒备"，其余占营/侦察/集合/跟随/停止
    //   一并纳入——不是顺手扩权，而是同一条原则本来就不分动作。例外只有 REPORT：
    //   汇报问的是全军状况，跟"喊谁去做"不是一类事。
    //
    // **顺序很重要**（63 定）：先按老规矩解析主语（点名 → 选中 → 上一条），**最后**才按画面过滤。
    //   反过来的话，"选中弓兵队 + 去北桥"会变成"画面内全军开拔"——玩家选了谁就该是谁动。
    //   只有**一个主语都解析不出来**时，短令才默认取画面内全部（这才是"对附近直接下的命令"）；
    //   这也顺手统一了 62 留下的两种口径（那时「放箭」取画面全部、「戒备」却要追问一句）。
    const SCOPE_VERB={ATTACK:'放箭',MOVE:'去北桥',DEFEND:'驻守',RETREAT:'撤退',STANCE_ON:'戒备',
      STANCE_OFF:'转常行',CAPTURE:'占领营地',RALLY:'到北桥集合',RECON:'去侦察',FOLLOW:'跟着我',
      GUARD_ME:'护驾',STOP:'原地停止',FORCED_ON:'加速行军',FORCED_OFF:'转常速'};
    // “停下”“去北营”的名单来自上文，并非玩家本句点名，仍须按原有短令规则过滤视野。
    const borrowed=cmd.completedSubject?.kind==='subj'&&cmd.scopedSubject?.source==='ctx';
    const unitless=!cmd.unitIds.length||cmd.subjectAuto||borrowed;    // 没点名（"全军"有 ALL，算点名）
    const namedAttack=cmd.action==='ATTACK'&&!cmd.tactics?.length&&!!cmd.explicitFoe;
    const scoped=cmd.action!=='REPORT'&&!!SCOPE_VERB[cmd.action]&&unitless&&!namedAttack;
    // 战斗口令（放箭/冲锋）与其它短令的区别，63 定：
    //   · 放箭/冲锋是**集体喊**，天生没有"单数主语"，所以取画面内**全部**（62 就是这口径，不变）；
    //   · 去/驻守/撤退/戒备是**对某个主语下的令**，所以先认选中、再认上一条，都没有才取画面内全部。
    //   两条都受同一条约束：画面外的一律不认，要认必须点名。
    const attackCry=scoped&&cmd.action==='ATTACK'&&!cmd.explicitFoe&&!cmd.foeId;
    const verb=cmd.action==='ATTACK'?(cmd.arrow?'放箭':'冲锋'):(SCOPE_VERB[cmd.action]||'');
    let fromView=false;   // 主语是不是"画面内全部"补出来的（决定要不要写那条注记）
    if(!list.length){
      if(cmd.multiLocs&&cmd.multiLocs.length>=2)list=sim.units.filter(u=>u.hp>0&&!u.isRouted);   // 分兵：默认全部可用部队（分兵的含义就是拆开它们）
      else if(cmd.action==='REPORT')list=sim.units.filter(u=>u.hp>0);   // 裸"报告"默认报全军，不套用选中回退
      else if(attackCry){list=unitsInView();fromView=true;}           // 战斗口令：就是眼前这些，不看选中
      else{
        let via='';
        if(namedAttack){list=ui.liveSelection();via='selection';}
        else if(ui.isSelectionFresh&&ui.isSelectionFresh()){list=ui.liveSelection();via='selection';}
        else {
          const prior=previousSubjects();
          if(prior?.length){list=prior;via='last';}
          else if(prior&&scoped){
            const q='上一令的分队已交接、结束或分属多路。请点名要调的部队。';
            emit(src,q);return {status:'FAILED',interp:'',feedback:q};
          }
        }
        if(!list.length){list=ui.liveSelection();via='selection';}   // 没有可沿用的历史时仍回退选中
        if(!list.length&&scoped){list=unitsInView();fromView=true;}   // 短令：一个主语都没有 → 就是眼前这些
        if(!list.length){
          cmd.__missing='unit';
          const q=`请问由哪支部队执行？当前可选：${unitChoiceText()}（或"全军"）。${ commanderOnlyNote() }`;
          cmdClarify(cmd,q,src,unitChoiceOptions());
          return {status:'CLARIFY',interp:'',feedback:q};
        }
        if(via)cmd.unsupported.push(via==='last'?'未点名部队，沿用上一条命令的部队':'未点名部队，对当前选中的部队生效');
        if(via==='selection'&&ui.consumeSelectionFresh)ui.consumeSelectionFresh();
      }
    }
    // 最后一道：主语解析完了，短令一律按画面筛一遍（点名的不筛——报了名字就该听得见）。
    if(scoped&&list.length){
      const view=unitsInView();
      const pool=list.filter(u=>view.indexOf(u)>=0);
      if(!pool.length){
        // 玩家手里可能正选着一支画面外的部队（点小地图选中的）。不能只说"画面里没有部队"，
        //   要指名它是谁——否则他会以为命令坏了，而不是"我选的这支部队听不见"。
        const sel=(api.ui&&api.ui.liveSelection)?api.ui.liveSelection():[];
        const who=`${list.map(u=>u.name).join('、')}现在不在你的画面里（主将视野之外）。`;
        const hint=(list[0]&&list[0].name)||(sel[0]&&sel[0].name)||(sim.units.find(u=>u.hp>0)||{name:'骑兵队'}).name;
        const msg=`${who}\n短令只喊给画面里的部队听——画面外的部队要点名，比如「${hint}${verb}」。`;
        emit(src,msg);
        return {status:'FAILED',interp:'',feedback:'画面内没有可受令的部队'};
      }
      // nearScope 的语义是"这句话是冲眼前喊的，目标也由眼前决定"（「放箭」打射程内最近那支）。
      //   只有没点名的短令才配它：点了名的"弓兵队攻击"没给目标，该问"打哪个"，不能替他打眼前的。
      cmd.nearScope=true;
      list=pool;
      // 注记只写一条：主语是"画面内全部"时说明这条规矩；主语是选中的那支就不必再提范围
      if(fromView||cmd.subjectAuto)cmd.unsupported.push('未点名部队：只对画面内的部队生效');
    }
    // 158：结构化意图（entry.intent.ids）记的是**解析出的主语全集**，含主将队；
    //   主将队的剔除只作用于执行列表（下面这一段）。
    //   两件事必须分开：判分器比的是"玩家说的主语"与"系统认的主语"，
    //   而"主将受不受令"是执行侧的产品规则。混在一起会让「全军去打他们」被记成 7 支，
    //   与金标的 ALL（8 支）对不上——那是规则变更，不是系统变笨。
    // Resolve explicit targets before changing any existing task state.
    // 旧编制的“敌弓兵队”由原攻击入口报告不可见；具名图的口述兵种才需补精确目标守卫。
    const preciseBranch=newGroups()&&!!cmd.explicitFoe?.branch;
    if(cmd.action==='ATTACK'&&(!cmd.tactics?.length||preciseBranch||cmd.exactAnswer)
       &&(cmd.exactAnswer||preciseBranch||/^[A-Z][A-Z_]+$/.test(cmd.explicitFoe?.group||'')||cmd.explicitFoe?.raw?.includes('·'))
       &&(cmd.explicitFoe||cmd.foeId)){
      const known=new Map(knownFoes().filter(f=>f.mode==='live'||f.mode==='lagged').map(f=>[f.id,f]));
      const ids=preciseBranch&&!cmd.explicitFoe.exact?[]:
        cmd.foeId?[cmd.foeId]:(cmd.explicitFoe?.candidates||[]);
      const candidates=ids.map(id=>sim.enemies.find(e=>e.id===id&&e.hp>0&&!e.isRouted&&known.has(id))).filter(Boolean);
      const live=list.filter(u=>u.hp>0&&!u.isRouted);
      const own=cmd.explicitNamed?.kind==='leader'&&cmd.leaderId&&live.find(u=>u.id===cmd.leaderId);
      const refs=own?[own]:live;
      if(!refs.length||!candidates.length){
        const name=cmd.explicitFoe?.raw||(!cmd.exactAnswer&&sim.enemies.find(e=>e.id===cmd.foeId)?.name)||'指定敌军';
        const msg=!refs.length?'没有可受令的部队。':`当前没有可攻击的${name}（目标已失去目击或无法作战）。`;
        emit(src,msg);
        return {status:'FAILED',interp:'',feedback:msg};
      }
      const distance=e=>Math.min(...refs.map(u=>Math.hypot(u.x-known.get(e.id).x,u.y-known.get(e.id).y)));
      candidates.sort((a,b)=>distance(a)-distance(b)||(a.id<b.id?-1:a.id>b.id?1:0));
      cmd.foeId=candidates[0].id;
    }
    if(cmd.action==='ATTACK'&&!cmd.foeId&&!cmd.explicitFoe&&!cmd.locId&&!cmd.dir
       &&!cmd.arrow&&!cmd.autoTarget&&!cmd.nearScope&&!cmd.tactics?.length){
      const known=knownFoes().filter(f=>f.mode==='live'||f.mode==='lagged');
      if(!known.length){
        const msg='现在视野里没有敌军，无法攻击。';
        emit(src,msg);return {status:'FAILED',interp:'',feedback:msg};
      }
      cmd.__missing='target';
      const q=`要攻击哪个目标？视野里的敌军：${U.numbered(known.map(f=>f.name))}。`;
      cmdClarify(cmd,q,src,known.map(f=>({id:f.id,label:f.name})));
      return {status:'CLARIFY',interp:'',feedback:q};
    }
    const subjectResolved=(cmd.action==='REPORT')?[]:list.slice();
    // 134→158：主将队只能鼠标手动控制，命令一律调不动它——语音、打字、**点名**都不行。
    //   158 上司更正作废了原来"点名主将队照旧受命"的例外：说了也不可以。
    //   **必须放在这里**，不能放在 `cmdResolveUnits` 那一步：上面几条回退
    //   （分兵取全部、战斗口令取画面内全部、沿用的上一条、选中）会重新把部队填满，
    //   早剔等于白剔——「全军去北桥」正好走的就是"画面内全部"这条回退。
    // 主将本部是手控席位，其余两支直属兵仍可点名。查询不下令，也不排除主将。
    const inCommandGroup=u=>u===sim.commander;
    if(cmd.action!=='REPORT'&&sim.commander&&list.some(inCommandGroup)){
      tx.excluded=[sim.commander];
      list=list.filter(u=>!inCommandGroup(u));
      // 158：回执要说清实际受令的是谁——主将队没算在内，副将据此在称呼后标一句。
      list.__excludedCommander=true;
      if(!list.length){
        // 剔完一支不剩：不许静默落到主将队。两种说法分开——
        // 点名了具体部队（含主将队）→ 明说为什么不动；没点名 → 按画面内其他部队，仍空就追问。
        if(cmd.unitIds.length&&!cmd.subjectAuto){
          tx.units=[sim.commander];
          const msg='主将队只能鼠标手动控制（点它，或拖它）。说话和打字都调不动它——' +
                    '要让别的部队行动，就报它们的名字，比如「弓兵队去北桥」。';
          emit(src,msg);
          return {status:'FAILED',interp:'',feedback:msg};
        }
        {
          const view=unitsInView().filter(u=>!inCommandGroup(u));
          if(view.length&&scoped){
            list=view;
            subjectResolved.push(...view);
            cmd.unsupported.push('未点名部队：只对画面里的其他部队生效（主将队只能手动控制）');
          }else{
            cmd.__missing='unit';
            const q=`请问由哪支部队执行？当前可选：${unitChoiceText()}（或"全军"）。${ commanderOnlyNote() }`;
            cmdClarify(cmd,q,src,unitChoiceOptions());
            return {status:'CLARIFY',interp:'',feedback:q};
          }
        }
      }
    }
    // ── 167：侦察只派一支去，没点将就先问 ────────────────────────────────
    // 位置卡在这里、而不是主语解析之前：上面几段回退（选中 / 上一条 / 主将剔完补画面）
    //   都会替玩家把主语填满——侦察一旦放过去就是"八支一起去看"，那不是侦察，是把家底全挪走。
    // 判据用**最终受令集合**，不看字面：`list.length>1` 才谈得上"派谁"，只有一支就直接派它。
    //   为什么不用"玩家有没有点名"判：b 层的语义兜底会替玩家沿用上一句的部队，
    //   那时 `unitIds` 非空、字面上"点过名"，可玩家其实一个名字都没说（「侦察北桥」紧跟
    //   「枪兵队去北桥」实测就是这样）。按集合判才不会被这一层替玩家做的决定骗过去。
    if(cmd.action==='RECON'&&list.length>1){
      const ask=reconAskWho(cmd,src);
      if(ask)return ask;
    }
    if(cmd.action!=='REPORT'){
      tx.units=list.slice();
      const live=list.filter(u=>u.hp>0&&!u.isRouted);
      if(!live.length){
        const msg=`${list.map(u=>u.name).join('、')}已阵亡或正在溃退，无法受命。`;
        emit(src, `${msg}`);
        return {status:'FAILED',interp:'',feedback:msg};
      }
    }
    // 158：序号主语的回执写"一队＝弓兵队"——把 #N 与实际受令部队的对应关系交给副将，
    //   只标单支（多支写"三支枪兵（不含主将队）"由 grp 称呼链负责）。
    {
      const ords=(cmd.unitIds||[]).filter(x=>typeof x==='string'&&/^#\d+$/.test(x));
      if(ords.length===1&&list.length===1)
        list.__ordLabel=`${cnOrdinal(parseInt(ords[0].slice(1),10))}队＝${list[0].name}`;
    }
    const names=list.filter(u=>u.hp>0).map(u=>u.name).join('、');
    const lmBase=cmd.locId?U.landmarkById(cmd.locId):null;
    // ── 137：过河的落点是**对岸桥头** ──────────────────────────────────
    // 「过河」办成了才是过河。b 层按"我方在哪一岸"从桥地标的两头里挑了对岸那一头
    //   （桥跨两岸，坐标在 `worldgen` 就生成了，不是这里算地形）。
    // 只替换坐标、**不动 id**：任务、回执、点名都还认那座桥，
    //   只有"走到哪儿"变成对岸——所以 `lastIntent.at` 记的是部队真会到的坐标，
    //   判分看位移方向时不会把一次过河读成"原地没动"。
    // ── 138：「到河边」的落点是**本岸桥头**（不过河）────────────────────
    // 同一个"河边"落到哪一岸差一整条河。b 层把"哪一头"算好了（`bankTo`），
    //   这里只负责换坐标——桥的 id 不变，"去北桥的河边"说的还是北桥。
    // 过河的坐标只认 MOVE/RETREAT（守桥要的是桥本身）；河边的落点谁能用：
    //   MOVE/RETREAT/DEFEND/RALLY 都是"人站到哪儿"，一律认；CAPTURE 是据点、STANCE 不动人，不掺。
    const atPt=cmd.crossTo&&(cmd.action==='MOVE'||cmd.action==='RETREAT')?cmd.crossTo
      :cmd.bankTo&&(cmd.action==='MOVE'||cmd.action==='RETREAT'||cmd.action==='DEFEND'||cmd.action==='RALLY')?cmd.bankTo
      :null;
    const lm=lmBase&&atPt
      ?Object.assign({},lmBase,{x:atPt.x,y:atPt.y}):lmBase;
    tx.planned=subjectResolved;
    tx.units=cmd.action==='REPORT'?[]:list.slice();
    tx.lm=lm;
    tx.intent={act:cmd.action,at:lm?{id:lm.id,x:lm.x,y:lm.y}:null,
      foe:cmd.foeId||null,arrow:!!cmd.arrow,dir:cmd.dir||null};
    switch(cmd.action){
      case 'RIVER_ON':{
        const r=record(sim.setRiverBan(list,true));
        const st=r.n>0?'EXECUTED':'FAILED';
        const ord=orderOf({who:list,act:'禁止过河',notes:notes()});
        emit(src, ord, st, lastToast());
        return {status:st,interp:orderText(ord),feedback:lastToast()};
      }
      case 'RIVER_OFF':{
        const r=record(sim.setRiverBan(list,false));
        const st=r.n>0?'EXECUTED':'FAILED';
        const ord=orderOf({who:list,act:'允许过河',notes:notes()});
        emit(src, ord, st, lastToast());
        return {status:st,interp:orderText(ord),feedback:lastToast()};
      }
      case 'CAPTURE_ON':{
        // 97：活捉的**开关**这一段。它只改 d 层的结算开关，不动位置、不动路径。
        //   单独下发（玩家只说「活捉」不给目标）也能成立——那时 foeId 是空的，
        //   回执就不写目标名，不能编一个出来。
        const r=sim.setCapture(list,true);
        const foe=cmd.foeId?sim.enemies.find(e=>e.id===cmd.foeId):null;
        // 措辞跟着 d 层的 CAPTURE.CHANCE 走：那个数是数值设计，将来上司改了，
        //   回执必须说当时的真话。写死在文案里就是"改一个数要改五处字"，迟早有一处漏。
        const ch=sim.CAPTURE?sim.CAPTURE.CHANCE:1;
        const how=ch>=1?'打垮那一刻一律留活口'
          :`打垮那一刻按 ${Math.round(ch*100)}% 改判俘获，没抓到的照常战死`;
        const ns=notes().slice();
        ns.push(`活捉：照常攻击，${how}；随军没有将领的敌人抓不到人`);
        const ord=orderOf({who:list,act:'活捉',tgt:foe?foe.name:null,notes:ns});
        const st=r.n>0?'EXECUTED':'FAILED';
        emit(src, ord, st, lastToast());
        return {status:st,interp:orderText(ord),feedback:lastToast()};
      }
      case 'RUSH_ON':{
        // 98：只改形态，不动位置。100 轮起真加速（+50%）并烧体力，目标从 planOf 第二段保留的 foeId 带来。
        const foe=cmd.foeId?sim.enemies.find(e=>e.id===cmd.foeId):null;
        const r=sim.setRush(list,true,false,foe?foe.id:null);
        const ns=notes().slice();
        // 109 起冲锋**不再破阵**（它隐含转入列阵，见 setRush）。旧回执还写着"阵型散开"，
        //   是 98 的话术——留着就是回执说谎，112+ 顺手改掉。
        ns.push('全力冲锋：速度 +50%、起手提气；代价是体力 4/秒，接战或另下一令即收');
        const ord=orderOf({who:list,act:'全力冲锋',tgt:foe?foe.name:null,notes:ns});
        const st=r.n>0?'EXECUTED':'FAILED';
        emit(src, ord, st, lastToast());
        return {status:st,interp:orderText(ord),feedback:lastToast()};
      }
      case 'FORCED_ON':{
        // 101：行军档位。取真值写进回执，不把 1.2／2.0 抄成两处字——
        //   数值口径只有 d 层一处（85/98 都吃过"改一个数要改五处文案"的亏）。
        const r=sim.setForced(list,true);
        const mult=sim.FORCED?sim.FORCED.SPEED_MULT:1.2;
        const drain=sim.FORCED?sim.FORCED.DRAIN:2;
        const ns=notes().slice();
        ns.push(`加速行军：常行的 ${mult} 倍速度；代价是行军途中体力 ${drain}/秒，接战或体力见底自动转回常行`);
        const ord=orderOf({who:list,act:'加速行军',notes:ns});
        const st=r.n>0?'EXECUTED':'FAILED';
        emit(src, ord, st, lastToast());
        return {status:st,interp:orderText(ord),feedback:lastToast()};
      }
      case 'FORCED_OFF':{
        const r=sim.setForced(list,false);
        const ns=notes().slice();
        ns.push('回到常速行军（常行的 1 倍），行军途中不再扣体力');
        const ord=orderOf({who:list,act:'转常速行军',notes:ns});
        const st=r.n>0?'EXECUTED':'FAILED';
        emit(src, ord, st, lastToast());
        return {status:st,interp:orderText(ord),feedback:lastToast()};
      }
      // ── 167：侦察（RECON）──────────────────────────────────────────
      // 主语已经在 expandGroups 里收窄成"每组移动最快的一支"，这里只管把这一支派出去。
      // 姿态本身（到点停留、见敌不接战、被打即脱离）**归 d 层**：c 层调 `orderRecon`，
      //   它没实装时退回"走到那儿"，绝不自己拿 c 层字段假装开了侦察姿态——
      //   那会让回执说一套、兵做另一套（97/98 单向门都吃过这个亏）。
      case 'RECON':{
        let target=lm;
        if(!target&&cmd.locId===U.HERE){
          const cell=sim.rallyPoint(list);
          target=cell?{id:U.HERE,name:'当前位置',x:cell.x,y:cell.y}:null;
        }
        if(!target){
          cmd.__missing='location';
          const q=`要侦察哪里？${placeChoices()}`;
          cmdClarify(cmd,q,src,null);
          return {status:'CLARIFY',interp:'',feedback:q};
        }
        const reconFn=(typeof sim.orderRecon==='function')?sim.orderRecon:null;
        // 观察时长是**参数位**（§2.2 暂定 8 秒）。这里给的是"建议值"，真值由 d 层定，
        //   所以只在一处传参，别把 8 抄进文案（改一个数要改五处字，85/98 都吃过）。
        // ⚠ 签名以 d 层为准：`orderRecon(单支, {x,y}, {dwell})`。166 那一轮已经吃过一次
        //   "两线各自探针全绿、接口没接上"的亏（b 交 leaderId、c 只读 unitIds），这里同一个坑第二回：
        //   c 线先写的时候 d 层还没有这个函数，走的是下面 groupAssign 的退路，探针自然是绿的；
        //   合并后函数出现了，却按"数组＋两个数字＋watch"喂进去，d 层只回 `{ok:false,why:'没有侦察地点'}`，
        //   于是回执写"这令没下成、可兵没动"——兵一支都没动。改为逐支下发并汇总成 {n,failed}，
        //   与 groupAssign 同一个返回口径，上面的回执逻辑不用分叉。
        let r;
        if(reconFn){
          let n=0,failed=0,why='';
          for(const u of list){
            const one=reconFn(u,{x:target.x,y:target.y},{dwell:8});
            record({acceptedIds:one?.ok?[u.id]:[]});
            if(one&&one.ok)n++;else{failed++;if(one&&one.why)why=one.why;}
          }
          r={n,failed,why};
        }else{
          r=record(sim.groupAssign(list,target.x,target.y,'MOVE',{strictSingle:false}));
        }
        const ns=notes();
        // 说清"侦察是什么、不是什么"——玩家最需要知道的是两件：不开图、见敌不打。
        //   第一句照 §1 硬边界的原话写（视距与同兵种普通部队一样），不吹侦察加成。
        //   d 层姿态没落地时**不写"还没做"这类话**：159 的教训，开发者说明进回执会让玩家以为程序有毛病。
        ns.push('侦察：到点停留观察，见敌不接战，被打了就后撤；视距与同兵种普通部队一样，不开图');
        if(cmd.__reconPicked&&cmd.__reconPicked.length){
          for(const p of cmd.__reconPicked){
            const others=groupMembers(p.gid).filter(m=>m!==p.unit&&m.hp>0&&!m.isRouted);
            if(others.length)ns.push(`${p.group?p.group+'部':'本部'}其余 ${others.length} 支原地待命`);
          }
        }
        const ord=orderOf({who:list,act:'侦察',tgt:target.name,notes:ns});
        const n=(r&&r.n)||0, failed=(r&&r.failed)||0;
        const st=n>0?(failed>0?'PARTIAL':'EXECUTED'):'FAILED';
        emit(src, ord, st, lastToast());
        return {status:st,interp:orderText(ord),feedback:lastToast()};
      }
      case 'MOVE': case 'DEFEND': case 'RALLY': case 'CAPTURE':{
        // 分兵（"兵分两路过桥"）＝原则③ 的第一个真实用例：
        //   一条指令、一个阶段、N 个**同步**主谓宾（每队几支部队 → 各自一个地点）。
        //   以前这里是一段手写的切片循环，分兵"几件事"只存在于这段循环的局部变量里；
        //   现在它先是一张 plan（谁→哪儿，人能读、断言能查重叠），执行只是照着走。
        if(cmd.multiLocs&&cmd.multiLocs.length>=2&&!lm){
          const locs=cmd.multiLocs;
          const slices=splitUnits(list,locs.length);
          // ── 137：分兵过河（「兵分三路过河」）─────────────────────────────
          // 每一路过自己的那座桥，落点都是**对岸桥头**——否则分出去的兵全停在桥面上，
          //   既没守住桥头也没过河，两头不着。
          // 岸别从 d 层读（本营在哪一岸），读不到就退回桥心；桥跨两岸时"这一岸"没有意义，
          //   所以只对 kind==='bridge' 的落点换坐标，营地/树林一律不动。
          // 换在 plan 之前做：plan 与执行必须是同一组落点，否则断言查的是一套、兵走的是另一套。
          const crossHome=(cmd.cross&&cmd.action==='MOVE'&&sim.read&&typeof sim.read.homeSide==='function')
            ?sim.read.homeSide('blue'):null;
          const crossXY=p=>{
            if(!p||!crossHome||p.kind!=='bridge')return p;
            const to=crossHome==='east'?p.west:p.east;
            return to&&typeof to.x==='number'?Object.assign({},p,{x:to.x,y:to.y}):p;
          };
          const plan=planOfParallel(cmd.action,slices.map((us,i)=>{
            const place=crossXY(U.landmarkById(locs[i]));
            // 悬空 id 不在这里报（cmdValidate 已经拦过一道），但 obj 得如实说"没坐标"，
            //   不能编一个 (0,0) 出来——那会让部队真的往地图角上走。
            return {ids:us.map(u=>u.id),
              obj:place?{kind:'loc',id:place.id,name:place.name,x:place.x,y:place.y}
                       :{kind:'loc',id:locs[i],name:locs[i],x:null,y:null}};
          }));
          assertPlan(plan);   // 真实产出的形状也要过一遍，不是只在测试里过

          const kind=cmd.action==='RALLY'?'RALLY':cmd.action==='DEFEND'?'DEFEND':'MOVE';
          let total=0,failed=0,detail=[];
          for(const a of plan.steps[0].assigns){
            const locId=a.obj.id;
            const us=a.subj.map(id=>list.find(u=>u.id===id)).filter(Boolean);
            if(!us.length)continue;
            const place=U.landmarkById(locId);
            if(!place){failed+=us.length;detail.push(`${us.map(u=>u.name).join('、')}去${locId}（没这个地方）`);continue;}
            const spot=crossXY(place);
            const opts={strictSingle:false};
            if(cmd.action==='CAPTURE'){
              const site=captureSiteOf(sim,spot,locId);
              if(site)opts.captureSiteId=site.id;
            }
            const r=record(sim.groupAssign(us,spot.x,spot.y,kind,opts));
            total+=r.n;failed+=r.failed;
            detail.push(`${us.map(u=>u.name).join('、')}去${place.name}`+(r&&r.why?`（${r.why}）`:''));
          }
          const ord=orderOf({head:'分兵',parts:detail});
          const st=total>0?(failed>0?'PARTIAL':'EXECUTED'):'FAILED';
          emit(src, ord, st, lastToast());
          return {status:st,interp:orderText(ord),feedback:lastToast()};
        }
        // 方向推进：命令是"目标"不是"落点"，d 层每帧自己判断走多远、何时停
        if(!lm&&cmd.dir){
          const r=sim.orderAdvance(list,cmd.dir,cmd.dist);
          const ord=orderOf({who:list,act:`向${cmd.dir}推进${cmd.dist?` ${cmd.dist} 格`:''}`,notes:notes()});
          const st=r.n>0?'EXECUTED':'FAILED';
          emit(src, ord, st, lastToast());
          return {status:st,interp:orderText(ord),feedback:lastToast()};
        }
        // 91：默认目标**不许越过"说了但没命中"**。CAPTURE 缺地点时用中央据点兜底，
        //   那是给"根本没说要占哪儿"（「全军占领」）准备的。`placeMissing` 一旦有值，
        //   说明玩家点了地方、图上没有——这时拿默认目标顶上，等于把他的话换成另一件事：
        //   「去我方占领的营地」实际下达的是"去占领中央据点"，他说的营地一处没去。
        //   有 placeMissing 就让它走到下面那条追问，把"为什么没有"说清楚。
        let target=lm||(cmd.action==='CAPTURE'&&!cmd.placeMissing&&!cmd.pronounMissing?U.landmarkById('OBJ'):null);
        // ── 就地驻守（73）：每支守自己脚下 ───────────────────────────────
        // 「全军驻守」没有宾语不是缺件，它的宾语就是"现在站的这块地"——b 层已经把它填成 HERE。
        // 以前这里落到 rallyPoint（全军质心）再铺格，结果是"驻守"把散开的部队聚成一团：
        //   部队被命令挪了窝，而玩家说的是"别动"。这就是"宾语要按执行器最后要什么分"的用处。
        // 形状上是原则③：一个阶段、N 个同步主谓宾，主语各不相同、宾语是各自那一格。
        if(cmd.action==='DEFEND'&&cmd.locId===U.HERE){
          const plan=planOfParallel('DEFEND',list.map(u=>({
            ids:[u.id],
            obj:{kind:'loc',x:Math.round(u.x),y:Math.round(u.y),
                 name:`第 ${Math.round(u.x)+1} 列、第 ${Math.round(u.y)+1} 行`}})));
          assertPlan(plan);
          let n=0,failed=0;
          for(const a of plan.steps[0].assigns){
            const u=list.find(x=>x.id===a.subj[0]);
            if(!u)continue;
            // 单支走 strictSingle：目标就是它自己那一格，不许 collectSlots 再挪它一格
            const r=record(sim.groupAssign([u],a.obj.x,a.obj.y,'DEFEND',{strictSingle:true}));
            n+=r.n;failed+=r.failed;
          }
          const ord=orderOf({who:list,act:'就地驻守',
            notes:[`各守脚下，防区 ${sim.HOLD.R} 格`].concat(notes())});
          const st=n>0?(failed>0?'PARTIAL':'EXECUTED'):'FAILED';
          const fb=`${n} 支部队就地驻守${failed?`，${failed} 支守住不了原位`:''}`;
          emit(src, ord, st, fb);
          return {status:st,interp:orderText(ord),feedback:fb};
        }
        if(!target&&cmd.locId===U.HERE){
          // "原地/站到一起"：目标就是这批部队的质心（d 层算）
          const cell=sim.rallyPoint(list);
          target=cell?{id:U.HERE,name:'当前位置',x:cell.x,y:cell.y}:null;
        }
        if(!target){
          cmd.__missing='location';
          // 91：**有原因时不再问"哪儿"**。原来的句子是「要前往哪里？这张图上目前没有我方占领的营地。可选…」——
          //   先问再自己回答，玩家读到的是"你到底要我说什么"。原因本身就是这一轮的答复：
          //   玩家说的是"去我方的营地"，该告诉他的是"这一处不存在、图上都有哪些"，不是再问一遍地点。
          const why=placeHint(cmd);
          // 137：河这条**不是**"你没说清是哪儿"，列 30 处树林只会把人带偏——
          //   能落脚的地方已经在 why 里点了名（桥头），这里不再堆一张无关的地名表。
          const choices=cmd.placeMissing==='river'?'':placeChoices();
          const q=why
            ? `${why}${choices}`
            : `要${U.CMD_VERBS[cmd.action]}哪里？${placeChoices()}（也可答"北边的树林""敌人占的营地"这类说法）。`;
          cmdClarify(cmd,q,src,null);
          return {status:'CLARIFY',interp:'',feedback:q};
        }
        const kind=cmd.action==='RALLY'?'RALLY':cmd.action==='DEFEND'?'DEFEND':'MOVE';
        const ns=notes();
        // C1：只有显式占领才把真实站点 ID 交给 d 层（约定 opts.captureSiteId）；
        //   普通移动、驻守、集合不传该字段，不给任意 MOVE 猜占领意图。
        const opts={strictSingle:false};
        if(cmd.action==='CAPTURE'){
          const site=captureSiteOf(sim,target,cmd.locId);
          if(site)opts.captureSiteId=site.id;
          if(!lm)ns.push('占领目标默认为中央据点');
        }
        const r=record(sim.groupAssign(list,target.x,target.y,kind,opts));
        // 驻守要说清"守多大一块地"（73）：只报"驻守北桥"，玩家没法判断敌人走到
        //   两格之外算不算"来了"。防区是这条命令的实际含义，不是参数细节。
        //   ★ 这句必须在 orderOf 之前 push：orderOf 会复制 notes，
        //   复制完再 push 等于白写（79 改模板时踩过一次，防区说明整句消失）。
        if(cmd.action==='DEFEND')ns.push(`防区 ${sim.HOLD.R} 格：敌人进圈就迎上去，赶走或出圈就回守位`);
        // 137：过河要说清"去哪一头"。只报"前往北桥"时，玩家看不出部队是停在桥上
        //   还是过了河——而这两种结果在战术上完全不同（桥上是活靶子，对岸才叫过河）。
        if(cmd.crossTo&&cmd.action==='MOVE')ns.push(`过河目标在对岸桥头（${target.name}另一头），桥面不停留`);
        // 138：河边的落点也要说清在哪一头——"去北桥"和"去北桥的河边"落点差半条桥，
        //   玩家看回执要能分辨自己有没有过河。
        if(cmd.bankTo&&cmd.action==='MOVE')ns.push(`落点是我方这一侧的 ${target.name}桥头，不过河`);
        const ord=orderOf({who:list,act:cmd.action==='CAPTURE'?'已受令占领':U.CMD_VERBS[cmd.action],tgt:target.name,notes:ns});
        const st=r.n>0?(r.failed>0?'PARTIAL':'EXECUTED'):'FAILED';
        // C1：d 层占领失败的可读原因（r.why）要进回执，不许只报一句"已领命"就盖过失败。
        const tt=lastToast()||'';
        const fb=(r&&r.why&&tt.indexOf(r.why)<0)?(tt?`${tt}；${r.why}`:r.why):tt;
        emit(src, ord, st, fb);
        return {status:st,interp:orderText(ord),feedback:fb};
      }
      case 'ATTACK':{
        // 97：活捉是**这一道攻击令的收场方式**，不是永久姿态——下一道普通攻击令就复位。
        //   为什么必须复位：活捉没有反向开关（`CAPTURE_OFF` 未做），不复位就成了**单向门**：
        //   玩家说过一次「活捉」，此后每一仗都只能抓活的，想杀人却没有话能收回。单向门比缺功能更坏。
        //   同刻下发时顺序天然对：`ATTACK` 先复位（silent，不出声），`CAPTURE_ON` 再打开。
        //   复位是 d 层执行器调用，不是 c 层去改单位字段——c↔d 契约那一层不许越。
        // 普通合围仍只分配一次围位。明确点敌将时只认本部当前目视的该将，不能用任意同部队伍或残影填空。
        if(hasTactic(cmd,'encircle')&&cmd.explicitFoe){
          const target=cmd.explicitFoe;
          const named=(U.registry().leaders||[]).find(l=>l.side==='red'&&l.name&&
            (target.raw===l.name||target.raw===l.courtesy));
          const specific=named?.id||(preciseBranch||target.raw?.includes('·')?cmd.foeId:null);
          if(specific){
            if(!sim.read.sightedTarget({kind:'sight',foeIds:[specific]},list.map(u=>u.id))){
              const msg='受令部队当前没有目视'+target.raw+'，未改变军令。';
              emit(src,msg);return {status:'FAILED',interp:'',feedback:msg};
            }
            cmd.foeId=specific;
          }
        }
        let foe=cmd.foeId?sim.enemies.find(e=>e.id===cmd.foeId&&e.hp>0):null;

        // ── 合围（72）：一条指令、一个阶段、N 个同步主谓宾 ────────────────
        //   「合围敌弓兵队」不是"打它"，是"你、你、你，各守它周围一个方位"。
        //   每支部队的主语不同、宾语也不同（同一个目标的第 i 个环位），
        //   所以它天然写不成一条 cmd——只能是一张并行主谓宾的 plan。
        //   到点即战（DEFEND 种）：站住围位就打射程内的，没敌就守着。与"进攻地标"同口径，
        //   玩家不会看到"围住了却在发呆"。
        //   只有 1 支部队围不住：照普通攻击走（并在注记里说清，见 b 层 TACTICS）。
        if(hasTactic(cmd,'encircle')&&list.length>=2){
          const tgt=foe||lm;
          if(tgt){
            const ring=sim.ringPositions(list,tgt);
            if(ring.length>=2){
              const plan=planOfRing(ring,tgt);
              assertPlan(plan);
              let total=0,failed=0;const detail=[];
              for(const a of plan.steps[0].assigns){
                const us=a.subj.map(id=>list.find(u=>u.id===id)).filter(Boolean);
                if(!us.length)continue;
                const r=record(sim.groupAssign(us,a.obj.x,a.obj.y,'DEFEND',{strictSingle:false}));
                total+=r.n;failed+=r.failed;
                detail.push(`${us.map(u=>u.name).join('、')}去${a.obj.name}`);
              }
              // 围不满就说围不满：几支部队只站了几个方位，别让玩家以为四面都封死了
              const ord=orderOf({head:`合围 ${tgt.name}`,parts:detail,
                notes:ring.length<8?[`只有 ${ring.length} 支部队，占住 ${ring.length} 个方位`]:null});
              const st=total>0?(failed>0?'PARTIAL':'EXECUTED'):'FAILED';
              // fb 不用 lastToast()：合围是 N 次 groupAssign，最后一次的播报只有一支
              //   （"1 支部队前往驻守位置"）——拿它当整条命令的结论，等于把五支说成一支。
              const fb=`${total} 支部队分头前往围位${failed?`，${failed} 支无路可走`:''}`;
              emit(src, ord, st, fb);
              return {status:st,interp:orderText(ord),feedback:fb};
            }
          }
        }
        // ── 放箭（62）：目标由**射程**决定，不要玩家点名 ────────────────
        // b 层给 arrow 标记（放箭/齐射/射…），这层就用 d 层的射程查询把目标补上。
        // 以前是回一句"要攻击哪个目标？"，等于让玩家把"眼前的敌人"再说一遍——
        //   而这句话的语义本来就是"别问了，射你能射到的"。
        // 116：**点了地点就不走这条**。「弓兵队在北桥放箭」是"到那儿打"，不是"就地放箭"——
        //   走射程分支的话，身边没敌人就回"视野里没有敌军"，而玩家说的是"去北桥打"。
        //   交给下面 `!foe&&lm` 那条（到点即战：沿途接敌、到点打射程内、无敌则驻守）。
        if(!foe&&cmd.arrow&&!lm){
          // 166 §3.3：武将组里没有弓兵却喊"放箭"，明说放不了，不静默跳过。
          if(hasGroups()&&!list.some(u=>u.type==='弓兵')){
            const g=generalName(list[0]);
            const msg=`${g?`${g}部`:'这一组'}没有弓兵，放不了箭。`;
            emit(src,msg);
            return {status:'FAILED',interp:'',feedback:msg};
          }
          // 102：只射**迷雾里认得的**敌人。以前只判距离，弓兵能隔着山脊打一支
          //   玩家看不见的敌人，回执还把它的名字和距离念出来（审查实测：迷雾 0 条仍报"197.2 格"）。
          const known=knownFoes();
          const hit=sim.enemyInRange(list,new Set(known.map(f=>f.id)));
          if(hit){
            const ord=orderOf({who:list,act:'放箭打',tgt:hit.foe.name,
              notes:[`射程内 ${hit.dist.toFixed(1)} 格`].concat(notes())});
            const r=record(sim.orderAttackGroup(list,hit.foe));
            const st=r.ok>0?(r.defied>0?'PARTIAL':'EXECUTED'):'FAILED';
            emit(src, ord, st, lastToast());
            return {status:st,interp:orderText(ord),feedback:lastToast()};
          }
          // 射程内没有：**必须把距离说出来**，否则玩家以为令下去了、只是没射中
          const range=Math.max(...list.map(u=>u.range||1));
          const at=list[0]||sim.commander;
          // 自由文案也得编组：五支部队名并列念出来是这轮要消灭的机器腔之一。
          //   编组规则只有一份（副将的 grp），这里借他的，不另写一套。
          const A=adj();
          const who=A?A.grp(list):names;
          const near=nearestKnown(at,known);
          if(!near){
            emit(src,`${who}的射程是 ${range} 格，现在视野里没有敌军。`);
            return {status:'FAILED',interp:'',feedback:'视野里没有敌军'};
          }
          const msg=`${who}的射程是 ${range} 格，现在射程内没有敌人（我记得最近的一支在 ${near.dist.toFixed(1)} 格外）。`
            +`要他们靠前，或者说「${who}攻击 ${near.foe.name}」让弓兵自己走过去。`;
          emit(src,msg);
          return {status:'FAILED',interp:'',feedback:'射程内没有敌人'};
        }
        if(!foe&&lm){
          // 攻击地标（上司定：到点即战）：移动过去，沿途接敌（groupAssign 走打由交火循环被动还击），
          // 到点后攻击 4 格内敌军；无敌则驻守桥头/据点（进攻据点/夺回据点转占领姿态）
          const kind='DEFEND';   // 到点即战：DEFEND 就地还击＝打射程内敌军，无敌则驻守
          const r=record(sim.groupAssign(list,lm.x,lm.y,kind,{strictSingle:false}));
          const ord=orderOf({who:list,act:'进攻',tgt:lm.name,
            notes:['到点即战：沿途接敌，到点打 4 格内敌军，无敌则驻守'].concat(notes())});
          const st=r.n>0?(r.failed>0?'PARTIAL':'EXECUTED'):'FAILED';
          emit(src, ord, st, lastToast());
          return {status:st,interp:orderText(ord),feedback:lastToast()};
        }
        if(!foe&&cmd.dir&&!lm){
          // 方向性攻击（上司定：A 过去）＝朝方向扫荡前进、沿途接敌即战（attackMove）
          const r=sim.attackMove(list,cmd.dir);
          const ord=orderOf({who:list,act:`向${cmd.dir}扫荡前进`,
            notes:['沿途接敌即战'].concat(notes())});
          const st=r.n>0?'EXECUTED':'FAILED';
          emit(src, ord, st, lastToast());
          return {status:st,interp:orderText(ord),feedback:lastToast()};
        }
        // ── 条件句的动手目标（78）：条件说的是"看到谁"，打的就是谁 ──────────
        // 与下面"冲锋"的区别：冲锋是喊一声往上冲，随便哪支都行；
        //   "看到敌主将才动手"是认人的——打错人等于伏击白设，玩家还得再下一次令。
        // 只认**看得见**的：靠"我记得它在那边"去打，等于替玩家开图。
        if(!foe&&cmd.autoTarget){
          const msg='观察队未确认符合条件的目标，未改攻其他敌军。';
          emit(src,msg);
          return {status:'FAILED',interp:'',feedback:msg};
        }
        // ── 冲锋类短令（62）：没点名、也没指方向 → 打**眼前那一支** ────────
        // 「冲锋」是喊一声就往上冲，不该反过来问"打哪个"——那等于让玩家替他找敌人。
        // 判据是 nearScope（上面按画面筛过部队），而不是"有没有目标"：
        //   点名下令（"骑兵队攻击"）仍然要问清目标，因为那时省下的一句话是有信息量的。
        if(!foe&&cmd.nearScope){
          const anchor=sim.commander||list[0];
          const near=sim.enemyNear(anchor,sim.DETECT);
          const seenKnown=near&&knownFoes().some(f=>f.id===near.foe.id);
          if(seenKnown)foe=near.foe;
          else{
            const one=list[0]?list[0].name:names;
            const msg=`画面里没有敌军（主将视距 ${sim.DETECT} 格内），这一声冲锋没人可冲。远处的敌人要点名，比如「${one}攻击 敌骑兵队」。`;
            emit(src,msg);
            return {status:'FAILED',interp:'',feedback:'画面里没有敌军'};
          }
        }
        if(!foe&&!cmd.foeId&&cmd.explicitFoe&&cmd.foeNeedsBranch){
          // B1b：原话点了一整部敌军（如「张郃队」）却没点兵种 → 由 c 层追问打哪一支，
          //   候选只取 b 给的 explicitFoe.candidates，不擅自挑一支，也不拿视野里别的敌军顶替。
          const msg=`这张图上没有${cmd.explicitFoe.raw||cmd.explicitFoe.person||cmd.explicitFoe.group||'那支部队'}，没法指定打哪一支。`;
          emit(src,msg);
          return {status:'FAILED',interp:'',feedback:msg};
        }
        if(!foe){
          if(cmd.explicitFoe&&cmd.foeNeedsBranch){
            const msg=`当前没有可攻击的${cmd.explicitFoe.raw||'指定敌军'}队伍。`;
            emit(src,msg);return {status:'FAILED',interp:'',feedback:msg};
          }
          // 102：候选只列**迷雾里认得的**。以前列全 `sim.enemies`——迷雾 0 条也把 8 支敌军的
          //   名册念一遍，那是整张战斗序列；玩家照着答一句就能锁定看不见的目标（审查实测 193 格）。
          const known=knownFoes();
          if(!known.length){
            const who=adj()?adj().grp(list):names;
            emit(src,`${who}没有可攻击的目标：现在视野里没有敌军。远处的敌人要先靠近才看得见。`);
            return {status:'FAILED',interp:'',feedback:'视野里没有敌军'};
          }
          cmd.__missing='target';
          const q=`要攻击哪个目标？视野里的敌军：${U.numbered(known.map(f=>f.name))}（也可答"弓兵"这类兵种名）。`;
          cmdClarify(cmd,q,src,known.map(f=>({id:f.id,label:f.name})));
          return {status:'CLARIFY',interp:'',feedback:q};
        }
        const ord=orderOf({who:list,act:'攻击',tgt:foe.name,notes:notes()});
        const r=record(sim.orderAttackGroup(list,foe));
        // 先执行再回执：抗命（士气<50）是 d 层说了算，副将不能抢在它前面说"得令"
        const st=r.ok>0?(r.ok<list.length?'PARTIAL':'EXECUTED'):'FAILED';
        const fb=r.ok
          ?`${r.ok}/${list.length} 支受令攻击${foe.name}${r.defied?`，${r.defied} 支抗命`:''}。已下令，尚未确认接战。`
          :`未能下令攻击${foe.name}：${lastToast()||'没有部队接受命令'}`;
        emit(src, ord, st, fb);
        return {status:st,interp:orderText(ord),feedback:fb};
      }
      case 'STANCE_ON':{
        const r=record(sim.stanceUnitsOn(list));
        const st=r.ok>0?(r.tired>0?'PARTIAL':'EXECUTED'):'FAILED';
        {const ord=orderOf({who:list,act:'转入戒备',notes:notes()});
        emit(src, ord, st, lastToast());
        return {status:st,interp:orderText(ord),feedback:lastToast()};}
      }
      case 'STANCE_OFF':{
        const r=record(sim.stanceUnitsOff(list));
        const st=r.n>0?'EXECUTED':'FAILED';
        {const ord=orderOf({who:list,act:'转为常行',notes:notes()});
        emit(src, ord, st, lastToast());
        return {status:st,interp:orderText(ord),feedback:lastToast()};}
      }
      case 'RETREAT':{
        if(cmd.retreatTo){
          const place0=U.landmarkById(cmd.retreatTo);
          // 137：撤到桥的另一头（「全军撤过河」）——与 MOVE 同口径，坐标换、id 不换。
          // 138：撤到河边只换到本岸桥头（`bankTo`），同样不动 id。
          const at=cmd.crossTo||cmd.bankTo;
          const place=place0&&at
            ?Object.assign({},place0,{x:at.x,y:at.y}):place0;
          if(place){
            const r=record(sim.retreatTo(list,place.x,place.y,place.name));
            // 137：撤退也过河时说清去哪一头——"撤到北桥"和"撤到北桥对岸"是两件事。
            const rn=cmd.crossTo?[`过河目标在对岸桥头（${place.name}另一头），桥面不停留`]
              :cmd.bankTo?[`落点是我方这一侧的 ${place.name}桥头，不过河`]:[];
            const ord=orderOf({who:list,act:'撤到',tgt:place.name,
              notes:rn.concat(['到了就驻守']).concat(notes())});
            const st=r.n>0?'EXECUTED':'FAILED';
            emit(src, ord, st, lastToast());
            return {status:st,interp:orderText(ord),feedback:lastToast()};
          }
        }
        // ── 撤退-2（TASK_retreat §2.1）：方向撤退（「全军往西撤」「张飞后撤 5 格」）──────
        // b 层对 RETREAT 一直填 dir/dist，但以前 c 层只看 retreatTo，dir 没人读 → 静默落到
        //   retreatUnits（撤回本营）。这里按方向算落点：沿方向向量逐格扫到受阻/边缘
        //   （有 dist 按格数），再走 retreatTo（order=RETREAT、到点转驻守、途中不主动接敌）。
        //   走不通的方向：回执明说没撤、部队不动，绝不回落到"撤回后方"。
        if(cmd.dir){
          const ABS={东:[1,0],西:[-1,0],南:[0,1],北:[0,-1],东北:[1,-1],东南:[1,1],西北:[-1,-1],西南:[-1,1]};
          const REL={前:0,右:2,后:4,左:6};
          const live=list.filter(u=>u.hp>0&&!u.isRouted);
          const vecOf=u=>{
            if(ABS[cmd.dir])return ABS[cmd.dir];
            const rel=REL[cmd.dir];
            if(rel==null)return null;
            const f=(typeof u.facing==='number'?u.facing:0);
            return sim.facingVec?sim.facingVec(((f+rel)%8+8)%8):null;
          };
          // 方向向量逐格前扫（与 orderAdvance/goalStep 同口径：地形/禁区/边界、斜向禁穿角）
          const scan=u=>{
            const v=vecOf(u);
            if(!v)return null;
            let x=Math.round(u.x),y=Math.round(u.y),steps=0;
            const max=cmd.dist&&cmd.dist>0?cmd.dist:Infinity;
            while(steps<max){
              const nx=x+v[0],ny=y+v[1];
              if(!sim.inside(nx,ny)||!Number.isFinite(sim.tileCost(u,nx,ny)))break;
              if(v[0]&&v[1]&&(!Number.isFinite(sim.tileCost(u,x+v[0],y))
                ||!Number.isFinite(sim.tileCost(u,x,y+v[1]))))break;
              x=nx;y=ny;steps++;
            }
            return {v,x,y,steps};
          };
          const label=ABS[cmd.dir]?`${cmd.dir}面`:`${cmd.dir}方`;
          const act=cmd.dir==='后'
            ?`后撤${cmd.dist?` ${cmd.dist} 格`:''}`
            :`往${cmd.dir}撤${cmd.dist?` ${cmd.dist} 格`:''}`;
          const moved=[],stuck=[],used=new Set();
          let okN=0,totalN=0;
          for(const u of live){
            totalN++;
            const sc=scan(u);
            if(!sc||sc.steps<=0){stuck.push(u);continue;}
            // 落点＝沿方向走满 steps 格（被占/不可达时在附近找一格，不让多支挤同一格）
            const offs=[[0,0],[0,1],[0,-1],[1,0],[-1,0],[1,1],[-1,1],[1,-1],[-1,-1],[0,2],[0,-2],[2,0],[-2,0]];
            let hit=false;
            for(const [dx,dy] of offs){
              const tx=sc.x+dx,ty=sc.y+dy;
              if(!sim.inside(tx,ty)||!Number.isFinite(sim.tileCost(u,tx,ty)))continue;
              if(used.has(tx+','+ty))continue;
              const r=record(sim.retreatTo([u],tx,ty,label));
              if(r.n>0&&u.hold){used.add(u.hold.x+','+u.hold.y);hit=true;break;}
            }
            if(hit){moved.push(u);okN++;}else stuck.push(u);
          }
          const st=okN>0?(okN<totalN?'PARTIAL':'EXECUTED'):'FAILED';
          const ns=[];
          if(moved.length)ns.push(cmd.dist?`向${cmd.dir}撤 ${cmd.dist} 格，到了就驻守`
            :`向${cmd.dir}撤，走到受阻或边缘就驻守`);
          if(stuck.length)ns.push(`${stuck.map(u=>u.name).join('、')}往${cmd.dir}没有路，没动`);
          const ord=orderOf({who:list,act,notes:ns.concat(notes())});
          const fb=okN>0?lastToast():`往${cmd.dir}没有路，没撤`;
          emit(src,ord,st,fb);
          return {status:st,interp:orderText(ord),feedback:fb};
        }
        // ── 撤退-2（TASK_retreat §2.0①）：按 retreatKind 分支 ────────────────
        // withdraw（收兵/鸣金/撤军/撤回本营/全线撤退/拔寨退兵）→ 整体撤回本营（现行为不变）
        if(cmd.retreatKind==='withdraw'){
          const r=record(sim.retreatUnits(list));
          const st=r.ok>0?(r.ok<r.total?'PARTIAL':'EXECUTED'):'FAILED';
          {const ord=orderOf({who:list,act:'撤退',notes:notes()});
          emit(src, ord, st, lastToast());
          return {status:st,interp:orderText(ord),feedback:lastToast()};}
        }
        // disengage（默认：撤退/后撤/撤下来/退/撤…）→ 就近依托点（d 的 retreatDisengage）
        //   全军/多支按整体位置选同一依托点；站不下余下的按 ①②③ 往下找（d 返回 groups 逐组说明）
        {
          const r=record(typeof sim.retreatDisengage==='function'?sim.retreatDisengage(list):sim.retreatUnits(list));
          const st=r.ok>0?(r.ok<r.total?'PARTIAL':'EXECUTED'):'FAILED';
          const gs=r.groups||[];
          const desc=g=>g.kind==='commander'?'退到主将身边'
            :g.kind==='home'?'撤回本营'
            :`撤向${g.name}——离敌更远`;
          const ns=[];
          if(gs.length===1)ns.push(desc(gs[0]));
          else for(const g of gs)ns.push(`${g.n} 支${desc(g)}`);
          if(gs.length)ns.push('到了就驻守');
          const ord=orderOf({who:list,act:'撤退',notes:ns.concat(notes())});
          emit(src,ord,st,lastToast());
          return {status:st,interp:orderText(ord),feedback:lastToast()};
        }
      }
      case 'STOP':{
        const n=sim.stopUnits(list);
        // 已实际停下的部队由 issueCommand 出口统一交接。
        const st=n?'EXECUTED':'FAILED';
        {const ord=orderOf({who:list,act:'停止',notes:notes()});
        emit(src, ord, st, lastToast());
        return {status:st,interp:orderText(ord),feedback:lastToast()};}
      }
      case 'FOLLOW':{
        // c/B1b：没有明确跟随对象时追问，不许把主语当目标、不许默默执行成"跟随自己"。
        //   明确对象只有两种：b 给 followId（友军逐支 ID）或 followAnchor==='COMMANDER'。
        if(!cmd.followId&&cmd.followAnchor!=='COMMANDER'){
          cmd.__missing='follow';
          const q=(cmd.pronounResolution&&!cmd.pronounResolution.resolved&&cmd.pronounResolution.ask)
            ||`跟随谁？请说清"谁跟谁"，比如「张飞跟随赵云」「全军向我靠拢」。当前可选：${unitChoiceText()}。`;
          cmdClarify(cmd,q,src,unitChoiceOptions());
          return {status:'CLARIFY',interp:'',feedback:q};
        }
        // 跟随/护卫：cmd.followId 是被跟随者（b 层语义）；执行者=list（c 层回退/追问）
        // 锚点（2026-10-28 ㊷）：被跟随者是**主将本人**，坐标由 d 层每帧现取——这就是"持续跟随"。
        const isAnchor=cmd.followAnchor==='COMMANDER';
        let target=cmd.followId?sim.units.find(u=>u.id===cmd.followId&&u.hp>0):null;
        if(isAnchor){
          // 主将阵亡后锚点没有任何意义：必须明说，不能静默落回地图中心（那会让部队往空地走）
          if(!sim.commander||sim.commander.hp<=0){
            const q='主将已经阵亡了，没有可以靠拢的人。要往哪里去？可以说地点，比如"全军撤到北桥"。';
            cmd.__missing='location';
            cmdClarify(cmd,q,src,[]);
            return {status:'CLARIFY',interp:'',feedback:q};
          }
          target=sim.commander;
          // 执行者永远不可能是被跟随者本人。说"向我靠拢"时若只选中了主将自己，
          //   按"叫所有人过来"理解（这是这句话的常态语义），不要反问"谁向你靠拢"。
          //   但**点了名**的情况不这样放宽："枪兵队靠拢主将"而主将正是枪兵队时，
          //   放宽成"全员靠拢"是过度解读，宁可回一句说清楚。
          const named=cmd.unitIds.length>0;
          list=list.filter(u=>u!==target);
          if(named&&!list.length){
            const q=`${target.name}就是主将本人，不用向自己靠拢。要让别的部队过来，说「全军向主将靠拢」。`;
            cmdClarify(cmd,q,src,sim.units.filter(u=>u.hp>0&&u!==target).map(u=>({id:u.id,label:u.name})));
            return {status:'CLARIFY',interp:'',feedback:q};
          }
          if(!list.length)list=sim.units.filter(u=>u.hp>0&&!u.isRouted&&u!==target);
        }
        // 已阵亡或不存在的对象不允许回退为执行者自己。
        const followers=list.filter(u=>u!==target&&u.hp>0);
        if(!target||!followers.length){
          cmd.__missing='unit';
          const q=isAnchor
            ? `当前没有可以靠拢的部队（主将以外都在溃退或已阵亡）。`
            : `护卫/跟随需要"执行部队+被护卫者"。当前可选：${unitChoiceText()}。说如"骑兵队保护弓兵队"。${ commanderOnlyNote() }`;
          cmdClarify(cmd,q,src,unitChoiceOptions());
          return {status:'CLARIFY',interp:'',feedback:q};
        }
        const escort=cmd.unsupported.some(x=>x.includes('护卫'))||/护卫|保护/.test(src);
        tx.units=followers;
        if(list.includes(target))tx.excluded.push(target);
        const r=record(sim.followUnit(followers,target,escort));
        const ord=isAnchor
          ? orderOf({who:followers,act:'向主将靠拢',
              notes:['一直跟着：主将再动，他们也跟着动'].concat(notes())})
          : orderOf({who:followers,act:escort?'已受令护卫':'已受令跟随',tgt:target.name,notes:notes()});
        const st=r.n>0?'EXECUTED':'FAILED';
        emit(src, ord, st, lastToast());
        return {status:st,interp:orderText(ord),feedback:r.n>0?orderText(ord):lastToast()};
      }
      case 'CALL_ARMS':{
        // "派出援军/弓箭手准备"：对系统说的话，需指明哪支部队执行什么
        cmd.__missing='unit';
        const q=`请指明哪支部队、做什么。当前可选：${unitChoiceText()}（如"弓兵队驻守北桥"）。${ commanderOnlyNote() }`;
        cmdClarify(cmd,q,src,unitChoiceOptions());
        return {status:'CLARIFY',interp:'',feedback:q};
      }
      case 'REPORT':{
        // 87：战地问答（地形／过河点／岸别／可达）。b 层已经把结论说完整了——
        //   这里只负责"说出来"。c 层不拿 BattleContext，也不该拿：地图事实只有一个来源。
        if(cmd.mapAnswer){
          emit(src,cmd.mapAnswer);
          return {status:'EXECUTED',interp:'战地问答',feedback:cmd.mapAnswer};
        }
        // 问敌情（83）：**只答看得见的**。数据源是 `enemyFogState()`——它已经按迷雾过滤过
        //   （live 主将亲见 / lagged 友军看见但滞后 / ghost 只剩最后目击点），
        //   绝不遍历 `sim.enemies` 去数"敌军还有 8 支"：那是开图，60 多项迷雾测试守着的就是这条。
        if(cmd.reportFoe){
          const nF=deliverFoeReport(src,cmd.foeId);
          return {status:'EXECUTED',interp:'敌情报告',feedback:`敌情：${nF} 条目击`};
        }
        const pool=list.length?list:sim.units.filter(u=>u.hp>0);
        // 一律走 sim.reported()：薄雾区的部队只有"信使带回的旧情报"，不能按真值汇报
        const views=pool.filter(u=>u.hp>0).map(u=>{
          const v=sim.reported(u);
          return {name:v.name,state:v.state,advancing:v.advancing||null,
            lastStopReason:v.stop||null,
            hp:v.hp,maxHp:v.maxHp,morale:Math.round(v.morale),
            stamina:Math.round(v.stamina),stance:v.stance,alert:sim.alertWord(v),
            stale:v.stale||0};
        });
        const lines=views.map(u=>u.hp>0
          ?`${u.name}：生命 ${Math.round(u.hp)}/${u.maxHp} · 士气 ${Math.round(u.morale)}（${sim.moraleWord(u.morale)}） · 精力 ${Math.round(u.stamina)} · ${u.stance==='FORMED'?'列阵':'未列阵'} · ${u.alert} · ${u.state}`
          :`${u.name}：阵亡`);
        // 副将在就由他汇报（带精力/戒备/认知，翻成人话）；不在则回落到字段式输出
        const a=adj();
        if(a)a.deliverOrder(a.reportU(views));
        else emit(src, lines.join('\n'));
        return {status:'EXECUTED',interp:'状态报告',feedback:`报告 ${pool.length} 支部队`};
      }
      // default（69）：**兜底不是为了容错，是为了不静默**。
      //   走到这里说明 cmdValidate 放行了一个 switch 没有分支的动作——
      //   也就是 ACTION_CAPS 里声明了、但 switch 忘了实现。这种不一致以前会让函数
      //   返回 undefined，崩在调用方。现在它变成一条指名道姓的失败回执。
      default:{
        const msg=`内部不一致：动作 ${cmd.action} 在能力表里声明过，但没有对应的执行分支。这条命令没有执行。`;
        emit(src,msg);
        return {status:'FAILED',interp:'',feedback:msg,
          violation:[{code:'NO_BRANCH',detail:cmd.action,ch:ACTION_CAPS[cmd.action]?ACTION_CAPS[cmd.action].ch:'—'}]};
      }
    }
  }

  // ───── 命令日志：记录每条文字命令与它的反馈，量化"多少命令被正确执行" ─────
  // 每条记录：{n 序号, at 游戏秒, text 原句, status, interp 命令解读, feedback 执行反馈, followUp 是否追问补全}
  // 状态七类：EXECUTED 全部受命 · PARTIAL 部分受命 · FAILED 未能执行 · CLARIFY 已追问 · CANCELLED 已取消 · UNSUPPORTED 未实现 · QUEUED 已挂起等条件
  // 成功率口径：（EXECUTED+PARTIAL）/（EXECUTED+PARTIAL+FAILED+UNSUPPORTED），追问不算失败（补全后另记一条）
  // QUEUED（78）既不进分子也不进分母：兵还没动，现在判它成或败都是猜。
  const CMD_LOG_STATUS_LABEL={EXECUTED:'✅ 执行',PARTIAL:'◐ 部分执行',FAILED:'❌ 未执行',CLARIFY:'❓ 已追问',CANCELLED:'✖ 已取消',UNSUPPORTED:'🚫 未实现',OFFTOPIC:'⬜ 无关内容',QUEUED:'⏳ 已挂起'};
  let CMD_LOG=[];
  let onLogChange=null;   // ui.js 注册的渲染回调
  // 68：**这一条命令要谁、做什么、去哪**——结构化记下来，供执行正确率指标判分（§4.3）。
  //   只在 issueCommand 里写、cmdLogCommit 里取用一次就清空；解析失败/追问时它必须是 null，
  //   否则会把上一条的意图贴到这一条上（宁可没意图，也不许贴错）。
  let lastRefusals=[];
  let lastIntents=[];   // 172：逐段收集（单段命令长度 1；多段命令每段一条）
  let lastSegments=null; // 172：多段命令逐段摘要（entry.segments）
  // 173：每条日志属于哪一局 / 哪一版 / 哪张图。
  //   game：每次 wire()（页面载入＝新开一局；换图/重开都重新载入）现生成一个，模块内唯一；
  //   build：直接读 build.js 挂在全局的唯一真值（缺 build.js 时与 main.js 同口径回落 'dev'，不编版本号）；
  //   map：从 SIM 现取——关卡图自带 scenario.id（生成图不注入 scenario，只有随机种子），
  //        按 id 通用记录 kind、名字从 scenario.name 或地图注册表读；种子不参与关卡图，记 null。
  //        不点名任何具体地图：以后加新图只改关卡文件，不动这里。
  let GAME_ID=null, MAP_INFO=null, GAME_SEQ=0;
  function nextGameId(){
    GAME_SEQ++;
    return 'g-'+Date.now().toString(36)+'-'+GAME_SEQ.toString(36)+'-'+Math.random().toString(36).slice(2,6);
  }
  function currentBuild(){
    return (typeof globalThis.BUILD==='string'&&globalThis.BUILD)?globalThis.BUILD:'dev';
  }
  function mapInfo(){
    const sim=(wired&&wired.sim)||(api&&api.sim)||null;
    if(!sim)return null;
    let scn=null;
    try{scn=sim.scenario||(sim.WORLD&&sim.WORLD.scenario)||null;}catch(e){}
    // 有 scenario.id 就是关卡图（world 线每张关卡图都自带 id/name）：kind 用 id，名字从
    //   scenario 读；scenario 没给名字时再查地图注册表（MAP_REGISTRY[id] 的 name/meta()）。
    //   种子不参与关卡图，记 null。不写死任何地图名——新图上线不用改这个文件。
    if(scn&&scn.id){
      let name=(typeof scn.name==='string'&&scn.name)?scn.name:null;
      if(!name){
        try{
          const reg=globalThis.MAP_REGISTRY;
          const mapApi=reg&&reg[scn.id];
          if(mapApi){
            if(typeof mapApi.meta==='function'&&mapApi.meta().name)name=mapApi.meta().name;
            else if(mapApi.name)name=mapApi.name;
          }
        }catch(e){}
      }
      return {kind:scn.id,name,seed:null};
    }
    // 没有 scenario.id 才是真正的生成图（?map=gen）：记随机种子来源。
    const seed=(typeof sim.SEED==='number'&&Number.isFinite(sim.SEED))?sim.SEED:null;
    return {kind:'gen',name:null,seed};
  }
  try{const saved=localStorage.getItem('cmdLog');if(saved){const parsed=JSON.parse(saved);if(Array.isArray(parsed))CMD_LOG=parsed;}}catch(e){}   // file:// 或测试桩里没有 localStorage，静默跳过
  function cmdLogPersist(){try{localStorage.setItem('cmdLog',JSON.stringify(CMD_LOG.slice(-200)));}catch(e){}}
  function cmdLogCounts(){
    // OFFTOPIC 单独计数：它既不进"成功率"的分母（那不是一次失败的指挥），
    //   也不该被当成"我听懂了但没做到"，所以在统计里自成一列。
    const c={EXECUTED:0,PARTIAL:0,FAILED:0,CLARIFY:0,CANCELLED:0,UNSUPPORTED:0,OFFTOPIC:0,QUEUED:0,total:CMD_LOG.length};
    for(const e of CMD_LOG)if(c[e.status]!=null)c[e.status]++;
    return c;
  }
  function cmdLogCommit(entry){
    entry.n=CMD_LOG.length+1;
    // 173：每条新记录都带上局号/版本/地图（从 localStorage 读进来的旧记录没有这三项，原样保留不动）。
    if(!GAME_ID)GAME_ID=nextGameId();
    entry.game=GAME_ID;
    entry.build=currentBuild();
    entry.map=MAP_INFO||mapInfo();
    entry.source=curIsVoice?'voice':'text';
    entry.rawText=entry.text;
    if(confirmedOrder?.text===entry.text){
      entry.followUp=true;
      entry.mergedFrom=confirmedOrder.original;
      entry.confirmedBy=confirmedOrder.src;
    }
    entry.normalizedText=U.cmdNorm(entry.text||'');
    entry.entities=(api?.sim?.units||[]).map(u=>({id:u.id,name:u.name,group:u.group||null,type:u.type}));
    // 68/172：意图只贴一次。CLARIFY/FAILED 走的多半是 issueCommand 里早退的路径，那时数组是空的。
    //   entry.intent 仍等于第一段；新增 entry.intents（逐段）与 entry.segments（多段摘要）。
    const its=lastIntents.slice();lastIntents=[];
    if(its.length)entry.intent=its[0];
    entry.intents=its;
    entry.plannedIds=[...new Set(its.flatMap(i=>i.plannedIds||i.ids||[]).concat(lastRefusals.map(r=>r.id)))];
    entry.excludedIds=[...new Set(its.flatMap(i=>i.excludedIds||[]))];
    entry.acceptedIds=[...new Set(its.flatMap(i=>i.acceptedIds||i.ids||[]))];
    entry.rejected=its.flatMap(i=>i.rejected||[]).concat(lastRefusals);
    entry.rejectedIds=[...new Set(entry.rejected.map(r=>r.id))];
    lastRefusals=[];
    if(lastSegments){entry.segments=lastSegments;lastSegments=null;}
    CMD_LOG.push(entry);
    // 最终结果（状态/理解/反馈）另存一栏：标注时不许看它，否则等于看着答案判分。
    if(api.rec)api.rec('out',entry);
    cmdLogPersist();
    if(onLogChange)onLogChange();
  }
  function exportLog(){
    // 导出 JSON（含统计＋本局概要），用来离线分析或喂给 AI 复盘解析质量。
    // 173：顶层带 game/build/map 概要，单看导出文件就知道是哪一局哪一版哪张图；
    //   旧格式只有 exportedAt/counts/entries，字段只增不改形状，旧文件照样能读。
    const payload={exportedAt:new Date().toISOString(),game:GAME_ID,build:currentBuild(),
      map:MAP_INFO||mapInfo(),counts:cmdLogCounts(),entries:CMD_LOG};
    const data=`data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(payload,null,2))}`;
    const a=document.createElement('a');a.href=data;a.download='命令日志.json';
    if(a.click)a.click();
  }
  function clearLog(){CMD_LOG=[];cmdLogPersist();if(onLogChange)onLogChange();}

  // 121：实体表要能被**重新注入**。玩家在开局改部队名，而 b 层的别名表是在 wire 那一刻建的，
  //   不重注的话「一队」得等刷新页面才认得。抽成一个函数给 wire 与 rebind 共用——
  //   写第二份映射就必然与第一份漂移（90 假挂账、118 判分器是同一个教训）。
  let wired=null;
  function registryPayload(handles){
    return {
      // 83：`role` / `person` 一起注入。b 层不许读 SIM，所以"谁是主将"这件事必须
      //   从这条唯一注入路径过去（原来只有 id/name，b 层根本不知道有主将这回事）。
      // 85：`type`（兵种）同理——「所有枪兵」要展开成哪几支，是**编成事实**，
      //   不能让 b 层按名字里有没有"枪"字去猜（主将队叫「主将队」，它也是枪兵）。
      units:handles.sim.units.map(u=>({id:u.id,name:u.name,baseName:u.baseName,aliases:(u.aliases||[]).slice(),
        role:u.role||null,person:u.person||null,type:u.type||null})),
      enemies:handles.sim.enemies.map(e=>({id:e.id,name:e.name,role:e.role||null,person:e.person||null})),
      // 166：武将表——b 层「只认这是哪位将」的唯一来源。**这里现取、不另建别名表**：
      //   组的本部支就是武将本人（`leader` 挂在它身上），称呼四字段照 83 的生成规则带过去。
      //   合并当天实测：这张表原来根本没注入，于是 REG.leaders 恒空、b 的主语改写整段不生效，
      //   「张飞去北桥」被当成"画面内全部"执行了 8 支（b 的探针自己注入了一份表，所以是绿的）。
      //   **只在"名字已经换成 `<武将名>部·<兵种>`"的图上开**：166 的主语规则与本单的命名词是一套，
      //   一半一半会出事——`?map=gen` 的编成还是「枪兵队乙」这种旧名，却按"旧名不认"去拒，
      //   玩家说什么都不动。核对的依据就是名字本身，不再另加开关（加开关就会两处各说一次）。
      leaders:(function(){
        if(typeof handles.sim.groupsOf!=='function')return [];
        const all=Array.isArray(handles.sim.allUnits)?handles.sim.allUnits
          :handles.sim.units.concat(handles.sim.enemies);
        const heads=handles.sim.groupsOf().map(g=>{
          const u=(g.leaderUnit&&all.find(x=>x.id===g.leaderUnit))||null;   // 敌方本部支在 enemies 里
          return u&&u.leader&&u.leader.alive!==false?u:null;
        }).filter(Boolean);
        if(!heads.length||!heads.every(u=>/部·/.test(u.name||'')))return [];
        return heads.map(u=>{
          const L=u.leader;
          return {id:u.id, name:L.name||null, courtesy:L.style||null,
                  rank:L.rank||null, title:L.title||null, side:u.team, group:u.group||null};
        });
      })(),
      // 83：主将画面（`viewTiles()` 折出来的格范围）+ 友军此刻的站位。地名分不开时按这两样收窄——
      //   62 定的"短令只对画面内部队有效"用的是同一个矩形，这里只是让地名也认同一套坐标。
      //   **两样都必须传函数**：相机每帧在跟主将、部队每帧在走，快照会在玩家转头的瞬间过期。
      //   站位只给"活着的"：阵亡部队的坐标停在倒下那一格，留着会让"这桥有人守着"永远为真。
      view:()=>(handles.ui&&handles.ui.viewTiles)?handles.ui.viewTiles():null,
      where:()=>handles.sim.units.filter(u=>u.hp>0).map(u=>({x:u.x,y:u.y})),
      // 地标事实表：不再只给 id/name/坐标，也不给别名——b 层要看 kind/band/area/owner 自己推。
      //   营地归属会变，所以 places 是**函数**：每次解析都现取（"敌人占的营地"才追得上局势）。
      landmarks:handles.sim.LANDMARKS.map(l=>Object.assign({},l)),
      places:()=>handles.sim.read.places()
    };
  }
  function wire(handles){
    for(const q of queues)disarm(q);
    cmdPending=null;heardClosed=false;lastSubjects=null;activeQueue=null;executingQueue=null;queues.clear();submitSeq++;
    queueArchive.length=0;queueSeq=0;
    CTX.taskings=[];CTX.focus=null;CTX.link=null;coverLinks.clear();coverArchive.length=0;battleClosed=false;
    lastIntents=[];lastSegments=null;lastRefusals=[];
    api=handles;wired=handles;
    // 173：每次 wire()＝新开一局，换一个新局号；地图信息也在这时从 SIM 现取。
    GAME_ID=nextGameId();
    MAP_INFO=mapInfo();
    U.initRegistry(registryPayload(handles));
    missions=wireMissions(handles.sim);
    // 84：把 CTX 的**只读视图**交给 b 层。传函数不传对象——phase 每 tick 都在变。
    U.wireCtx(ctxView);
    // 86：BattleContext 注入通道。同样传函数（每次现装配），且**这一轮 b 层不消费**——
    //   87 才让理解层拿它做地形/通行性/可达性判断。先建通道的目的见 battle_ctx.js 头注释。
    if(typeof BATTLE_CTX!=='undefined'&&U.wireBattleContext)
      U.wireBattleContext(()=>BATTLE_CTX.build());
    globalThis.__textcmd={submit:submitText,parse:U.parse,
      echo:()=>api.ui.echoText(),pending:()=>!!cmdPending,
      log:()=>CMD_LOG.slice(),counts:cmdLogCounts,clearLog:clearLog,
      queue:()=>activeQueue?queueInfo():null,queues:queueViews};
  }
  // 121：改完部队名重注实体表。**只重注**，不动 CTX / 队列 / 日志——
  //   玩家改名不该把正在执行的那条命令清掉，也不该让命令日志多一条记录。
  function rebind(){ if(wired) U.initRegistry(registryPayload(wired)); }

  // 队列对外的样子（测试与副将读它）：等在第几段、在等什么、挂了多久。
  //   不暴露 plan 本体——外部要的是"当前状态"，不是可以改的内部结构。
  function queueView(q){
    const elapsed=Math.max(0,api.sim.simTime-q.since);
    const operations=q.plan.steps.map((st,i)=>{
      const ids=stepSubjects(st),cmd=st.cmd;
      const what=cmd?chainInterp([cmd]):(st.assigns||[]).map(a=>(U.CMD_VERBS[a.act]||a.act)+objText(a.obj)).join('、');
      return {step:i+1,ids,who:ids.map(unitName).join('、'),what,action:cmd?.action||st.assigns?.[0]?.act,
        sent:i<q.idx,sameTick:!!st.now,condition:st.when?condText(st.when):null};
    });
    const steps=[];
    for(const op of operations){
      if(op.sameTick&&steps.length)steps.at(-1).what+='（'+op.what+'）';
      else steps.push({...op,step:steps.length+1});
    }
    const sent=steps.filter(st=>st.sent).length;
    const current=steps[sent-1]||null,next=steps[sent]||null;
    const w=q.plan.steps[q.idx]?.when||{kind:'arrived'};
    const pending=waitingArrival(q);
    const left=w.kind==='elapsed'&&!pending?Math.max(0,Math.round((w.sec-elapsed)*1e6)/1e6):null;
    const arrival=current?.action==='CAPTURE'?'等待确认占领':'等待部队到位';
    const waiting=pending?arrival+'，再'+(w.kind==='elapsed'?'等 '+w.sec+' 秒':'等'+condText(w)):
      w.kind==='arrived'?arrival:left!=null?'还需 '+Math.ceil(left)+' 秒':'等待'+condText(w);
    const ids=Array.from(q.versions.keys());
    // 发完的末段仍有到达条件，不再允许撤销后续。
    const phase=!next?'finishing':pending||w.kind==='arrived'?'advancing':'waiting';
    const barrierReason=q.obstacle?.reason||'';
    const execution=queueExecution(q,phase,barrierReason||waiting);
    return {id:'Q'+q.number,number:q.number,src:q.src,started:q.started,since:q.since,elapsed,
      phase,sent,total:steps.length,execution,barrierReason,
      ids,who:ids.map(unitName).join('、'),current,next,steps,cancellable:!!next,
      waiting,condition:pending?'arrived':w.kind,remaining:left,watch:watchIds(q),
      pendingArrival:pending,arrivals:(q.arrivals||[]).map(a=>({...a})),
      released:q.released.map(x=>({...x})),receipts:q.receipts.map(x=>({...x,ids:x.ids.slice(),
        stage:operations.slice(0,x.step).filter(op=>!op.sameTick).length,sameTick:!!operations[x.step-1]?.sameTick}))};
  }
  function queueNotice(row){
    const steps=row.steps;
    let line='已排队（'+row.number+'号）'+row.current.what;
    for(let i=row.sent;i<steps.length;i++){
      const prev=steps[i-1],step=steps[i];
      const gate=i===row.sent?(row.pendingArrival||row.condition!=='arrived'?row.waiting+'，':
        prev.action==='CAPTURE'?'确认占领后':'到位后'):step.condition?step.condition+'后':'';
      line+='，'+gate+'再'+(step.who===prev.who?'':step.who)+step.what;
    }
    return line+'。';
  }
  function queueViews(){return Array.from(queues,queueView);}
  function queueSummary(row){
    const action=row.current?row.current.who+row.current.what:row.next?.who||row.who;
    const next=row.next?'，随后'+(row.current&&row.next.who!==row.current.who?row.next.who:'')+row.next.what:'，无后续指令';
    return row.number+'号队列，'+action+'，'+(row.barrierReason||row.waiting)+next+'。';
  }
  function submitQueueRequest(req,src){
    const finish=(status,feedback)=>{
      emit(src,feedback,status);
      cmdLogCommit({at:api.sim.simTime,text:src,status,interp:feedback,feedback,
        queueNumber:req.number,queueAction:req.kind});
      api.ui.flush();
    };
    if(req.kind==='reject')return finish('FAILED',req.message);
    if(req.kind==='list'){
      const rows=queueViews();
      return finish('EXECUTED',rows.length?rows.map(queueSummary).join(''):'本局当前没有排队的军令。');
    }
    const q=Array.from(queues).find(a=>a.number===req.number);
    if(!q){
      const old=queueArchive.find(a=>a.number===req.number);
      const why=old?req.number+'号队列已结束。'+old.reason:'没有找到'+req.number+'号队列。';
      return finish(old&&req.kind==='inspect'?'EXECUTED':'FAILED',why);
    }
    if(req.kind==='inspect')return finish('EXECUTED',queueSummary(queueView(q)));
    if(req.kind!=='cancel'||q.idx>=q.plan.steps.length)
      return finish('FAILED',q.number+'号队列已经全部下达，没有可取消的后续命令。当前行动继续。');
    const reason='玩家已取消后续命令，保留正在执行的行动。';
    dropQueue(null,q,reason,'cancelled');
    CTX.link={kind:'closed'};
    return finish('CANCELLED','已取消'+q.number+'号队列的后续命令，当前行动继续。');
  }
  function queueInfo(){
    const q=activeQueue;
    if(!q)return null;
    const st=q.plan.steps[q.idx];
    const w=st&&!waitingArrival(q)&&st.when;
    return {steps:q.plan.steps.length,idx:q.idx,
      waiting:(w&&w.kind!=='arrived')?{kind:w.kind,text:condText(w),sec:api.sim.simTime-q.since,
        ids:watchIds(q)}:null};
  }

  // 加载即校验：c 层的能力表交给 b 层，让 b 层在产出前就知道边界。
  // 这里**故意让它抛**：表里少一个动作，说明有人只改了词表没改能力表；
  //   这种错必须在启动时停住，而不是等玩家真说到那句话，命令通道才崩在 switch 末尾。
  let capsInfo=null;
  if(typeof U.bindCaps!=='function'){
    console.error('[b→c 契约] understand.js 没有 bindCaps —— 两个文件不是同一版（多半是浏览器缓存）。'
      +'硬刷新一次；仍不行就说明 understand.js 没更新。');
  }else{
    // 第二个参数是战术词能力表：b 层认得出的战术 key 必须在这里有判据，
    //   否则玩家说了「生擒」，b 层标了出来，c 层却当成没说过——那就是静默丢弃。
    try{capsInfo=U.bindCaps(ACTION_CAPS,TACTIC_CAPS);}
    catch(e){console.error(e.message);throw e;}
  }

  globalThis.CMD={
    wire:wire,submit:submitText,tick:tickQueue,queue:()=>activeQueue,
    // 121：改名后重注实体表（界面在确认改名后调用）。别拿 U.initRegistry 直接注——
    //   那要自己重排一份映射，等于复制 wire 里的注入清单。
    rebind:rebind,
    // 78：队列的对外读数（等待哪一段、等什么、挂多久）。外部读这个，不要读 plan 本体。
    queueInfo:queueInfo,condText:condText,stepArrived:stepArrived,gateOpen:gateOpen,
    queues:queueViews,queueHistory:()=>JSON.parse(JSON.stringify(queueArchive)),
    // 84：任务上下文（Tasking）的对外读数。和 queueInfo 一个道理：给界面与真机脚本读，
    //   只返回独立快照；定步推进负责更新任务，查询不会让已结束的任务复活。
    ctx:()=>ctxView(),
    missions:()=>missions?.read()||[],missionHistory:()=>missions?.history()||[],duties,escorts,
    escortHistory:()=>JSON.parse(JSON.stringify(coverArchive)),
    pinOptions:()=>missions?.pinOptions()||[],
    ringOptions:()=>missions?.ringOptions()||[],
    viaOptions:()=>missions?.viaOptions()||[],
    viaPreview:(leaderId,siteId,memberId)=>missions?.viaPreview(leaderId,siteId,memberId)||null,
    secureOptions:()=>missions?.secureOptions()||[],
    splitOptions:()=>missions?.splitOptions()||[],
    splitPreview:(leaderId,first,second)=>missions?.splitPreview(leaderId,first,second)||null,
    reinforcements:()=>missions?.reinforcements()||[],aidHistory:()=>missions?.aidHistory()||[],
    aidOptions:id=>missions?.aidOptions(id)||[],
    reserveOptions:()=>missions?.reserveOptions()||[],
    reserveAdvice:id=>missions?.reserveAdvice(id)||null,
    campGuard:id=>missions?.campGuard(id)||null,
    planning:()=>missions?.planning()||{mode:'fixed',decisions:[]},
    delegationEnabled:()=>!!missions?.enabled,
    // 契约自检（69/70）：供测试与界面查"c 层到底能执行什么、哪些战术词会挡"
    ACTION_CAPS:ACTION_CAPS,TACTIC_CAPS:TACTIC_CAPS,validate:cmdValidate,capsInfo:()=>capsInfo,
    // 四类收拢（71）：OP_KINDS 是唯一的类别全集；opOf 给 b 层出口挂 op；opCount 给测试对账
    OP_KINDS:OP_KINDS,opOf:a=>(ACTION_CAPS[a]?ACTION_CAPS[a].op:null),opCount:()=>OP_COUNT,assertOps:assertOps,
    // 主谓宾/阶段/并行（72）：形状、断言、人话。planOf 把任何命令归一成"1 阶段 × 1 主谓宾"，
    //   所以"这条命令能做几件事"从今天起是一张能查、能断言的结构，不是散在各分支里的循环。
    OP_OBJ:OP_OBJ,planOf:planOf,planOfSteps:planOfSteps,planOfParallel:planOfParallel,
    planOfRing:planOfRing,splitUnits:splitUnits,assertPlan:assertPlan,planText:planText,
    // 118：改令判定（契约 §3.6）对判分器开放。三条理由：
    //   ① 改令的活儿全在 c 层，b 层只吐碎片——判分器只读 b 层就永远量不到（「换成敌主将队」
    //      真实执行是对的，卷子判 0）；
    //   ② 判定只此一处，判分器不许自己再写一套正则（90 假挂账的来历）；
    //   ③ 它是**纯函数**：只读 CTX、只调 U.parse，不 drop、不停部队、不写日志。
    //      评估台连跑 40 句不会把战场改脏。
    correctionOf:correctionOf,
    planSelfTest:()=>PLAN_SELFTEST,hasTactic:hasTactic,
    // 96：执行入口。**对外的执行入口只有 execPlanOf**，`issueCommand` 是它内部的单次下发器
    //   （d 层契约是"一条扁平命令"，所以它必须还在）。导出这三样是给闸门量"下发了几次"用的：
    //   拆分规则写在 execPlan 里，测试必须能直接喂一张 plan 进去验证，而不是靠跑一局猜。
    execPlan:execPlan,execPlanOf:execPlanOf,isSwitchStep:isSwitchStep,pinPlan:pinPlan,
    // 90：**只拆不执行**。评估台必须看"玩家实际会被拆成几步"，不能拿 U.parse(整句) 套 planOf:
    //   后者绕过了这一层的 parseChain，88 的对照实验正是这么量的，于是
    //   「全军去南桥，过河之后攻击敌主将队」被判成 FOLLOW（反向动作），而真实链路一直是对的。
    //   尺子量错地方，比被测对象出错更麻烦——它会把一条不存在的缺陷写进台账。
    //   返回 null ＝ 不是组合句（调用方走单命令那条路）。
    previewPlan:function(src){
      const chain=parseChain(src);
      if(!chain)return null;
      if(!chain.ok)return {ok:false,reason:chain.reason,seg:chain.seg};
      return {ok:true,cmds:chain.cmds,plan:planOfSteps(chain.cmds),parallel:!!chain.parallel};
    },
    // 命令日志
    getLog:()=>CMD_LOG.slice(),counts:cmdLogCounts,exportLog:exportLog,clearLog:clearLog,
    set onLogChange(fn){onLogChange=fn},get onLogChange(){return onLogChange},
    CMD_LOG_STATUS_LABEL:CMD_LOG_STATUS_LABEL
  };
})();
