/* 连环画兵形。绘制使用 UI 已经算出的兵位、朝向、挤压值和受击位移，绝不回写 SIM。 */
(()=>{
'use strict';
if(typeof document==='undefined'||!document.documentElement||typeof Image==='undefined'||typeof location==='undefined')return;
const query=new URLSearchParams(location.search);
if(query.get('art')==='classic'||query.get('troops')==='0')return;
const sheet=new Image(),root=globalThis.HBQ_TERRAIN_ROOT||'vendor/terrain/';
const tile=112;
let ready=false;
sheet.addEventListener('load',()=>{ready=sheet.naturalWidth===24*tile&&sheet.naturalHeight===72*tile});
sheet.src=root+'men.webp?v='+encodeURIComponent(globalThis.BUILD||'');
const tau=2*Math.PI;
function group(ctx,{u,d,drawn,B,ha,march,hit,clock,combat,routed,still,shot,now,front}){
 if(!ready)return false;
 const kind=u.type==='骑兵'?2:u.type==='弓兵'?1:0,red=u.team==='red';
 const release=shot&&!still?now-shot.t:Infinity;
 const firing=kind===1&&release>=0&&release<550;
 const dir=Math.round(((firing?shot.yaw:ha)+Math.PI*.5)/tau*12+12)%12;
 const sy=((kind+(red?3:0))*12+dir)*tile;
 const side=red?'#b3422e':'#2d6192',timer=still?0:clock;
 const time=timer*(kind===2?2.27:1.91),order=drawn.map((m,i)=>({m,i})).sort((a,b)=>a.m.y-b.m.y);
 ctx.save();ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='medium';
 if(routed)ctx.globalAlpha*=.77;
 // 贴地部分最实，向右后方散开。两层投影不改变选取中心。
 for(const m of drawn){
  for(const r of [1,.61]){
   ctx.fillStyle=r===1?'rgba(21,21,16,.24)':'rgba(18,19,14,.4)';
   ctx.beginPath();ctx.ellipse(m.x+B*(r-.65)*.41,m.y+B*(.31+.10*r),B*(kind===2?.58:.43)*r,B*.216*r,.33,0,tau);ctx.fill();
  }
 }
 for(const {m,i} of order){
  const w=m.leader?B+.6:B,extent=w*80/24;
  const k=((i*41+dir*17)%73)/73;
  const q=(timer*(kind===1?.76:1.13)+k*.34)%1;
  let frame;
  if(hit>.22&&front?.has(i))frame=20+(hit>.5?1:0);
  else if(firing)frame=12+Math.min(7,Math.floor(4+release/145+k*.7));
  else if(combat&&!march&&kind!==1)frame=12+Math.min(7,Math.floor(q*8));
  else if(combat&&!march&&kind===1)frame=12+Math.floor(2+q*2);
  else if(march||routed)frame=2+Math.floor((time+.23*k)%1*8);
  else if(d.stance==='FORMED')frame=10+Math.floor((timer*.67+k)%1*2);
  else frame=Math.floor((timer*.46+k)%1*2);
  ctx.drawImage(sheet,frame*tile,sy,tile,tile,m.x-extent/2,m.y-extent/2,extent,extent);
  // 在将领原有中心处加小旗；保留将与士卒之间原有的 0.6px 兵身差。
  if(m.leader){
    const gold=m.kind==='commander',x=m.x+w*.26,y=m.y-w*.22;
    const wind=w*.088*Math.sin(timer*5+k);
    ctx.fillStyle='#35291c';ctx.fillRect(x,y-w*.98,w*.073,w*1.10);
    ctx.fillStyle=gold?'#f0bc53':side;
    ctx.strokeStyle=gold?'#73401f':'#1e2425';ctx.lineWidth=.07*w;
    ctx.beginPath();ctx.moveTo(x,y-w*.94);ctx.lineTo(x+w*.74,y-w*.91+wind);
    ctx.lineTo(x+w*.54,y-w*.73+wind);
    ctx.lineTo(x+w*.71,y-w*.54+wind);ctx.lineTo(x,y-w*.51);ctx.closePath();ctx.fill();ctx.stroke();
  }
 }
 ctx.restore();return true;
}
// 每支部队的牌框按屏幕像素排版，队形和名字在同一片坐标系下做避让。
function tags(g,queue,positions,{scale,cam,chosen,flag,stamina,unitGlyph}){
 const z=cam.zoom,L=cam.x,T=cam.y,R=L+g.canvas.width/z,B=T+g.canvas.height/z;
 const px=scale*Math.max(.93,Math.min(1.22,g.canvas.width/1600))/z;
 const step=25*px,boxes=[],next=new Map();
 const crowded=queue.length>10&&z<2.8;
 const fronts=queue.filter(o=>o.eng).map(o=>({x:o.ax,y:(o.bb.y0+o.bb.y1)/2}));
 const close=(a,b)=>a.x<b.x+b.w+2*px&&a.x+a.w+2*px>b.x&&a.y<b.y+b.h+2*px&&a.y+a.h+2*px>b.y;
 g.save();
 g.textAlign='left';g.textBaseline='middle';
 for(const t of queue){
  const {u,report:d,by,ax,eng}=t;
  const main=u===flag,selected=chosen.has(u.id),leader=!!u.leader;
  const red=u.team==='red',full=selected||main||leader||z>=2.8||(eng&&!crowded);
  const hp=Math.max(0,d.hp/d.maxHp),mo=Math.max(0,d.morale/100),sta=Math.max(0,d.stamina/stamina.MAX);
  const font='600 '+(11.6*px)+'px "Microsoft YaHei UI",sans-serif';
  g.font=font;
  const fullWidth=26*px+g.measureText(u.name).width;
  let found=null;
  for(const compact of (full?[false,true]:[true])){
   const w=compact?24*px:fullWidth,h=23*px,old=positions.get(u.id);
   const attempts=[[0,0],[0,-1],[.54,-1],[-.54,-1],[0,-2],[-.6,-2],[.6,-2],[0,-3],[.5,-3],[-.5,-3]];
   if(old&&old.compact===compact&&Number.isFinite(old.i)&&Number.isFinite(old.j))attempts.unshift([old.i,old.j]);
   for(const [i,j] of attempts){
    const b={x:ax-w/2+i*w,y:by-h+j*step,w,h};
    if(b.x<L||b.x+w>R||b.y<T||b.y+h>B||boxes.some(o=>close(b,o)))continue;
    if(crowded&&j>-2&&fronts.some(o=>Math.abs(o.x-b.x-w/2)<w/2+7*px&&Math.abs(o.y-b.y-h/2)<h/2+9*px))continue;
    found={b,compact,i,j};break;
   }
   if(found)break;
  }
  if(!found)continue;
  boxes.push(found.b);next.set(u.id,found);
  const {x,y,w,h}=found.b;
  const band=red?'#a7422b':main?'#97602b':'#285868';
  const rim=main?'#ffdf91':selected?'#b4f6e2':eng?'#fd996c':red?'#d49479':'#96b8af';
  if(found.i||found.j){
   g.strokeStyle='rgba(39,31,18,.71)';g.lineWidth=1.7*px;g.beginPath();
   g.moveTo(ax,by+2*px);g.lineTo(x+w/2,y+h);g.stroke();g.strokeStyle=rim;g.lineWidth=.75*px;g.stroke();
  }
  g.fillStyle='#0b100d89';g.fillRect(x+px,y+2*px,w,h);
  g.fillStyle=red?'#40211ae8':main?'#202c28f7':'#112728eb';g.fillRect(x,y,w,h);
  g.strokeStyle=rim;g.lineWidth=(main?1.6:.8)*px;g.strokeRect(x,y,w,h);
  g.fillStyle=band;g.fillRect(x+px,y+px,found.compact?w-2*px:17*px,15*px);
  g.font='700 '+(13*px)+'px "KaiTi",serif';
  g.fillStyle='#fff0d6';g.textAlign='center';g.fillText(unitGlyph(u.type),x+(found.compact?12:9.4)*px,y+9*px);
  g.font=font;g.textAlign='left';
  if(!found.compact)g.fillText(u.name,x+20*px,y+8.8*px);
  const left=x+1.4*px,len=w-2.8*px;
  g.fillStyle='#101310';g.fillRect(left,y+h-6*px,len,5*px);
  g.fillStyle=red?'#ea896d':'#9dc899';g.fillRect(left,y+h-6*px,len*hp,2.35*px);
  g.fillStyle=mo<.4?'#eb774b':'#e9c771';g.fillRect(left,y+h-2.8*px,len*.48*mo,1.75*px);
  g.fillStyle=d.stamina<stamina.TIRED?'#ee714d':d.stance==='FORMED'?'#f9db91':'#7fc1d4';
  g.fillRect(left+.52*len,y+h-2.8*px,len*.48*sta,1.75*px);
  g.fillStyle=d.meet==='已发现'?'#ef795f':d.meet==='有预期'?'#f2ca6c':'#83918b';
  g.fillRect(x+w-3.3*px,y+2*px,2*px,d.meet==='已发现'?10*px:2*px);
 }
 g.restore();
 positions.clear();for(const [id,v] of next)positions.set(id,v);
}

globalThis.HBQ_INK={group,tags,get ready(){return ready}};
})();
