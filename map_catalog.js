/* 开局选图目录。轻量静态索引，不加载地图、生成器或游戏状态。
 * 固定图展示字段与各模块 info() 同步，由 _map_catalog_test.js 校验。
 * MAP_REGISTRY 仍仅表示已经加载的关卡。
 */
(function (root) {
  'use strict';
  const catalog = Object.freeze([
    Object.freeze({
      id: 'runan', kind: 'fixed', order: 1, name: '汝南之战',
      difficulty: 'normal', difficultyLabel: '普通',
      summary: '关羽率军南下，先取三营，再迎击从三个方向压上的夏侯惇援军。',
    }),
    Object.freeze({
      id: 'sishuiguan', kind: 'fixed', order: 2, name: '汜水关之战',
      difficulty: 'easy', difficultyLabel: '简单',
      summary: '刘备率关羽、张飞与华雄守军隔汜水河对峙，三桥争渡；击破或俘获敌主将，或歼灭守军，均可取胜。',
    }),
    Object.freeze({
      id: 'gen', kind: 'generated', order: 3, name: '随机生成图',
      difficulty: null, difficultyLabel: null,
      summary: '按种子生成地图，可指定种子复现。',
    }),
  ]);
  root.MAP_CATALOG = catalog;
  if (typeof module !== 'undefined' && module.exports) module.exports = catalog;
})(globalThis);
