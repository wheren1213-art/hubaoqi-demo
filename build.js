// build.js — 版本指纹（全项目唯一真值）
//
// 为什么单独一个文件（2026-12-06 拆分）：
//   BUILD 是**全局单点**——升版只该动这一行，而装配层（main.js）与界面不该跟着改。
//   以前它长在 main.js 里，于是「升版」这件事每次都要碰装配层：语音、UI、地图三条线
//   谁先升版，谁就改了 main.js，别人的分支随后必撞这一行。搬出来之后，
//   升版只碰本文件，main.js / ui.js / index.html 的 ?v= 由 _bump.js 一次改完。
//
// 读写口径（改这里之前先看这两处，它们钉着形状）：
//   · .workbuddy/_bump.js —— 只从本文件读旧值，号只许往前走
//   · .workbuddy/docver_test.js —— 印章与 ?v= 都拿这里的值比对
//   · index.html 的 15+ 处 `?v=` 必须全体等于本文件里的号（docver_test [3] 把守）
//
// 必须排在 main.js 之前加载（index.html 里第一个 <script>）。
globalThis.BUILD = '2026-12-06 151';
