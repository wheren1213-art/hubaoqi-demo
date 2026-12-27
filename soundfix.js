// soundfix.js — 拼音级同音/近音纠错（152）
//
// 为什么需要它：144 的纠错是**手工维护的变体表**——地名 27 个字、兵种 11 个字。
// 上司 2026-12-06 的真机日志里「北营」被听成「北银」（营/银：前后鼻音，不在表里）、
// 「二队」被听成「对于」（队/于：不同音），两处都漏了。
// 更硬的证据：40 条**完整音频**（采集一点没丢）里，整句只对 50%，
// 其中 **42.5% 是等长的同音/近音错字**，只有 7.5% 是丢字。
// 也就是说采集修到头也只有 57.5%，剩下的必须靠纠错——手工表覆盖不到这个量级。
//
// 做法：词表驱动 + 拼音比对，**不猜玩家想说什么**。
//   · 词表由 understand.js 收集（地名、部队名、军语短语）——纠出来的词一定解析器认识；
//   · 窗口与词表词**等长且逐字近音**才换（近音 = 无声调同音，或前后鼻音/平翘舌/边鼻音等只差一处）；
//   · 长词优先；已经是词表词的窗口不动；单字只允许**完全同音**且不在任何词表词里。
//
// 依赖 pinyin.js（PINYIN.nearChar / sameSound）。没有它时本模块原样返回，不报错。

(function () {
  const P = (typeof globalThis !== 'undefined' && globalThis.PINYIN) || null;

  // 已知的高确定性错误：拼音比对救不了、但军语里原词没有歧义的整体替换。
  //   「二队」→「对于」：dui vs yu 不同音，但军语里没有「对于」这种说法，而「二队」是部队名。
  //   加新条目前先确认：原词在游戏语境里不会被玩家真地说出来。
  // 169c：目标词必须在本次词表里才替换（见 fix）——「双飞→张飞」只在有张飞的图上生效，
  //   gen 图没有张飞就不凭空纠出一个。「对于→二队」的目标「二队」恒在词表，行为不变。
  const KNOWN = [
    ['对于', '二队'],
    // 12-13 试玩：「张飞」被听成「双飞」（shuang/zhang 声母韵母都不同，拼音比对救不了）。
    ['双飞', '张飞'],
    // 170：命令日志-4（12-12 试玩）实测同音错字，六组都不是正常词，纠了不误伤生活用语。
    //   靠楼/求退/球退/七骑兵/齐步骑 与目标的 nearSound 都是 false（只有车退/撤退 true），
    //   拼音比对救不了，只能靠这张精确替换表。沿用 169c 闸：目标词不在本图词表就不纠
    //   （靠拢/骑兵/撤退都是_parser 认识的军语，见 understand.js 的 SOUND_EXTRA）。
    //   注意这组只走语音链路（voice_wire.js:275 → fixHeard）；打字路径 cmdNorm 不纠——
    //   上一轮草稿放在 CORRECTIONS（打字也纠）是错的，本轮已移出。
    ['靠楼', '靠拢'],
    ['车退', '撤退'], ['求退', '撤退'], ['球退', '撤退'],
    ['七骑兵', '骑兵'], ['齐步骑', '骑兵'],
  ];

  // 军语单字白名单：**只有部队编号字**。
  //   152 实测：把地形/方位/动词单字（桥/营/原/丘/湾/南/到/散…）放进来，改坏 12 条
  //   （「别跑远」→「别跑原」、「就在西岸」→「丘在西岸」），救回只有 5 条——净负。
  //   编号字（甲乙丙丁…）则相反：收益 4 条（「枪兵队以去」→「枪兵队乙去」），改坏 0 条。
  //   道理是「乙/丙/丁」在日常语里几乎不用，而「原/丘/湾/南」都是常用字。
  const SINGLE_CHARS = ['一', '二', '三', '四', '五', '六', '七', '八', '甲', '乙', '丙', '丁', '戊', '己'];

  // 建索引。
  //   target = **可以当替换目标**的词：专有名词与军语专有短语（地名、部队名、急行军/敌营/待命…）。
  //            封闭集合，替换风险低、收益高。
  //   guard  = **只用于保护**的词：通用方位词与动词短语（顶部/上方/守线/坚守…）。
  //            它们与日常语句的片段近音（152 实测：「顶不住」的「顶不」与「顶部」完全同音，
  //            换过去就把玩家原话改坏了），所以只标注重叠保护，绝不当替换目标。
  //   sub    = 所有词（target ∪ guard）的真子串：窗口若是某个更长词的一部分，不动它。
  //   sub = 所有词表词的**真子串**（长度 1..3）。窗口若命中 sub，说明它是某个更长词的一部分，
  //   玩家说的就是这个，别动它。预建集合是为了 O(1) 查——词表几百词，每次窗口都遍历会拖慢解析。
  function buildIndex(vocab, guardVocab) {
    const byLen = {}, set = new Set(), sub = new Set(), all = new Set();
    const words = [];
    const add = (w, asTarget) => {
      if (!w || typeof w !== 'string') return;
      const t = w.trim();
      if (!t.length) return;
      if (all.has(t) && (!asTarget || set.has(t))) return;
      all.add(t);
      if (asTarget) {
        if (set.has(t)) return;
        set.add(t);
        words.push(t);
        (byLen[t.length] = byLen[t.length] || []).push(t);
      }
      // 真子串 = 长度小于整词。注意 `len < t.length` 不能写成 `i + len < t.length`：
      //   后者会漏掉**到词尾**的子串（「骑兵队」只产出「骑」「兵」「骑兵」，没有「兵队」），
      //   于是「骑兵队」里的「兵队」被当成可换窗口，换成「丙队」再换回来，来回震荡。
      for (let i = 0; i < t.length; i++) {
        for (let len = 1; len <= 3 && len < t.length && i + len <= t.length; len++) sub.add(t.slice(i, i + len));
      }
    };
    for (const w of vocab || []) add(w, true);
    for (const w of guardVocab || []) add(w, false);
    // 长词优先：短词先换会把自己嵌进更长的词里，换出一串补丁
    for (const k in byLen) byLen[k].sort((a, b) => b.length - a.length);
    const lens = Object.keys(byLen).map(Number);
    return { byLen, set, sub, all, words, maxLen: lens.length ? Math.max(...lens) : 0 };
  }


  // 标出文本里**已经是词表词**的位置（长度 ≥2 的词；单字词太多，标满整句就没有可换的了）。
  //   这是 152 实测踩出来的坑：没有它，「弓箭手先到河边等着」里的窗口「手先」会被换成
  //   词表词「守线」（shou xian 完全同音），把已经正确的「弓箭手」拆坏。
  //   规则：**替换窗口必须整个落在未标注区间里**，不许跨进任何已识别的词。
  function markKnown(t, idx) {
    const used = new Array(t.length).fill(false);
    const known = idx.all || idx.set;
    let maxLen = idx.maxLen;
    for (const w of known) if (w.length > maxLen) maxLen = w.length;
    for (let len = Math.min(maxLen, t.length); len >= 2; len--) {
      for (let i = 0; i + len <= t.length; i++) {
        if (!known.has(t.slice(i, i + len))) continue;
        let free = true;
        for (let k = i; k < i + len; k++) if (used[k]) { free = false; break; }
        if (!free) continue;
        for (let k = i; k < i + len; k++) used[k] = true;
      }
    }
    return used;
  }

  /**
   * @param {string} text 识别原文
   * @param {object} idx  buildIndex(vocab) 的结果
   * @param {object} [opt] { single:true 允许单字完全同音替换 }
   * @returns {{text:string, notes:string[]}}
   */
  function fix(text, idx, opt) {
    const o = opt || {};
    let t = String(text || '');
    const notes = [];
    if (!t || !idx || !P) return { text: t, notes };

    for (const [wrong, right] of KNOWN) {
      if (wrong==='双飞' && !new RegExp('^(?:让|命令|请)?双飞(?:部|队)?(?:去|到|前往|占领|驻守|撤退|跟着|攻击)').test(t)) continue;
      if (idx.set && !idx.set.has(right)) continue;   // 169c：目标不在本图词表不纠
      if (t.indexOf(wrong) >= 0) { t = t.split(wrong).join(right); notes.push(wrong + '→' + right); }
    }

    // 长词优先；每换一次重新扫（换出来的词可能让旁边的窗口对上）
    //   154：原来用「note 只许出现一次」防震荡，副作用是**同一句里重复的错词只修一处**
    //   （「我去拿…你们去拿」只改了前半句）。改成记「哪些串是本次换出来的」：
    //   只有窗口等于换出来的产物时才拒绝——这才是"别来回换"，不会误伤第二个同名错词。
    const produced = new Set();
    let changed = true, guard = 0;
    while (changed && guard++ < 6) {
      changed = false;
      const maxLen = Math.min(idx.maxLen, t.length);
      for (let len = maxLen; len >= 2; len--) {
        const cands = idx.byLen[len];
        if (!cands) continue;
        const used = markKnown(t, idx);
        for (let i = 0; i + len <= t.length; i++) {
          const win = t.slice(i, i + len);
          if (idx.set.has(win)) continue;                 // 已经对了
          // 不许跨进已识别的词表词（见 markKnown）——**除非**窗口完整包住它、
          //   且换上去的目标词也包住同一个词（「即行军」包住「行军」，「急行军」也包住它）：
          //   这是同义扩展，不是把玩家原话拆坏。
          let clash = false;
          for (let k = i; k < i + len; k++) if (used[k]) { clash = true; break; }
          let hit = '';
          for (const w of cands) {
            if (!P.nearSoundStr(win, w)) continue;
            if (!clash) { hit = w; break; }
            // 有重叠：要求窗口与目标词都完整包含被标注的那几截
            let ok = true;
            for (let k = i; k < i + len; k++) {
              if (!used[k]) continue;
              // 找出覆盖位置 k 的那个已标注词
              let a = k, b = k;
              while (a > i && used[a - 1]) a--;
              while (b < i + len - 1 && used[b + 1]) b++;
              const seg = t.slice(a, b + 1);
              if (w.indexOf(seg) < 0 || win.indexOf(seg) < 0) { ok = false; break; }
            }
            if (ok) { hit = w; break; }
          }
          if (!hit) continue;
          // 保护：窗口本身是某个更长词表词的子串（玩家说的就是这个），不换
          if (idx.sub && idx.sub.has(win)) continue;
          // 别来回换：win 是本次换出来的产物，说明刚把它换过来，再换回去就是震荡
          if (produced.has(win)) continue;
          t = t.slice(0, i) + hit + t.slice(i + len);
          produced.add(hit);
          notes.push(win + '→' + hit);
          changed = true;
          break;
        }
        if (changed) break;
      }
    }

    // 单字：只在**军语单字白名单**里做近音替换，且原字不在任何词表词里。
    //   为什么不能放开：单字近音一旦放开，「打」→「大」、「北」→「被」这类误伤会很多。
    //   白名单 = 解析器真会单独消费的军语单字（到/去/走/散/桥/营…），
    //   外面那个「原字不在任何词表词里」的保护挡掉了「北」这种已是词表字的。
    // 单字近音替换：**关掉**（152 实测三档：全开改坏 12 条；只开编号字改坏 31 条
    //   （「这儿」→「这二」）；只开地形字改坏 12 条）。中文单字同音太密，
    //   收益 3~5 条、代价十几条，净负。要开必须显式传 single:true。
    if (o.single === true && idx.byLen[1]) {
      // 保护只看**专有名词表**（target）：「北」在「北营」里 → 不许换成「被」；
      //   「以」只出现在通用词里（guard）→ 允许换成编号字「乙」。
      const singleSet = new Set();
      for (const w of idx.words) for (const ch of w) singleSet.add(ch);
      const allow = new Set(o.singleChars || SINGLE_CHARS);
      const used1 = markKnown(t, idx);
      for (let i = 0; i < t.length; i++) {
        const ch = t[i];
        if (used1[i]) continue;
        if (singleSet.has(ch)) continue;
        let hit = '';
        for (const w of idx.byLen[1]) {
          if (w !== ch && allow.has(w) && P.nearChar(ch, w)) { hit = w; break; }
        }
        if (!hit) continue;
        t = t.slice(0, i) + hit + t.slice(i + 1);
        notes.push(ch + '→' + hit);
      }
    }

    return { text: t, notes };
  }

  globalThis.SOUNDFIX = { fix, buildIndex, KNOWN, SINGLE_CHARS };
  if (typeof module !== 'undefined' && module.exports) module.exports = globalThis.SOUNDFIX;
})();
