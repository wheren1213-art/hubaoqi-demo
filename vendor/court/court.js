/* 虎豹骑 · 主将常驻，部曲只查阅。沿用 #unitList 的选择权和原生 Q/W/E/F 操作。 */
(() => {
'use strict';
// The classic-script loader can run in a document stub with neither URL nor layout.
if(typeof document==='undefined'||!document.documentElement||!document.body||typeof URLSearchParams==='undefined'||typeof location==='undefined')return;
const S=globalThis.SIM,U=globalThis.UI,d=document,q=s=>d.querySelector(s);
if(!S||!U||d.body.classList.contains('is-mobile')||q('#court')||new URLSearchParams(location.search).get('hud')==='0')return;
const concept=!!globalThis.HBQ_STUDY;
const roster=S.groupsOf('blue'), all=new Map(S.units.map((u,i)=>[u.id,{u,i}]));
if(!roster.length||roster.some(g=>[g.leaderUnit,...g.members].some(id=>!all.has(id))))return;
const portraits=new Set(['LIUBEI','GUANYU','ZHANGFEI','ZHAOYUN','HUZHEN','HUAXIONG','LVGONG','GAOLAN','XIAHOUDUN','ZHANGHE']);
const kinds={'枪兵':'INF','弓兵':'ARC','骑兵':'CAV'};
const text=(el,v)=>{v=String(v??'');if(el.textContent!==v)el.textContent=v};
const put=(el,v)=>el.style.setProperty('--fill',Math.min(1,Math.max(0,v||0))*100+'%');
const stamp=t=>String(Math.floor(t/60)).padStart(2,'0')+':'+String(Math.floor(t%60)).padStart(2,'0');
const section=(cls,tag='div')=>Object.assign(d.createElement(tag),{className:cls});
const num=x=>Math.max(0,Math.round(x||0));
const main=section('battle-court','section');main.id='court';main.setAttribute('aria-label','友军部曲');
main.innerHTML=
  '<section class="cq-control" aria-label="主将及领军指令">'+
  '<div class="cq-focus"><div class="cq-slot"></div><div class="cq-info">'+
  '<div class="cq-authority"></div><div class="cq-lead"><b class="cq-name"></b><span class="cq-role"></span></div>'+
  ['兵力','士气','精力'].map(label=>'<div class="cq-stat"><span>'+label+'</span><b></b><em></em></div>').join('')+
  '<div class="cq-state"></div></div></div><div class="cq-keys"><div class="cq-direct"></div></div></section>'+
  '<section class="cq-intel" aria-label="部曲军情，只供查阅">'+
  '<div class="cq-legend"><span class="cq-eye" aria-hidden="true"></span><b>部曲军情</b><span>点卡查阅</span>'+
  '<span class="cq-brief"></span><span class="cq-hint">语音 / 文字点名下令</span></div>'+
  '<div class="cq-roster"></div></section><div class="cq-mini"><span>舆 图</span><small>M　全图</small></div>';
d.body.appendChild(main);
const top=section('cq-top','header');top.innerHTML='<div class="cq-title"><i>战</i><b></b><span></span></div><div class="cq-time"><div class="cq-clock"><i></i><span></span><i></i></div><div class="cq-goal"><b></b><small></small></div></div><div class="cq-sys"></div>';d.body.appendChild(top);
const gameName=q('#loadedMapName')?.textContent||S.scenario?.name||'随机生成图';text(q('.cq-title b'),gameName);
text(q('.cq-title span'),concept?'关前桥 · 争渡':'虎 豹 骑');
for(const id of ['helpBtn','sysBtn']){const el=q('#'+id);if(el)q('.cq-sys').appendChild(el)}
if(!concept&&q('#buildTag'))q('.cq-sys').prepend(q('#buildTag'));
const moved=[];
function move(el,parent){if(!el)return; const pin=d.createComment('原位');el.replaceWith(pin);moved.push([el,pin,parent]);parent.appendChild(el)}
move(q('.actions'),q('.cq-keys'));move(q('#minimap'),q('.cq-mini'));
const asset=k=>(globalThis.HBQ_CARD_DIR||'vendor/court/cards/')+k+'.webp';
const tiles=[],blocks=[];
const control=q('.cq-slot'),brief=q('.cq-brief'),intel=q('.cq-intel');
let flagId=null;
function arrange(flag){
  if(flagId===flag)return;
  flagId=flag;
  for(const {block,items} of blocks){
    const reports=items.filter(t=>t.u.id!==flag);
    block.style.flex=String(reports.length)+' 1 0%';
    block.style.setProperty('--count',reports.length);
    block.hidden=!reports.length;
    for(const t of items){
      const main=t.u.id===flag;
      t.el.classList.toggle('is-flag',main);
      t.el.dataset.authority=main?'direct':'report';
      (main?control:block).appendChild(t.el);
    }
  }
}
const stateLabel=v=>v.hp<=0?'已覆没':v.isRouted?'溃退':v.stale>0?'旧报 '+num(v.stale)+'秒':String(v.state||'待命').slice(0,5);
for (const [j,g] of roster.entries()){
 const block=section('cq-unit','section'), head=all.get(g.leaderUnit).u;
 const id=portraits.has(head.group)?head.group:'GEN'+(1+j%3);
 const name=head.leader?.name||head.person||head.name.split('部·')[0];
 block.setAttribute('aria-label',name+'部');
 const items=[];blocks.push({block,items,group:g});
 const bar=section('cq-group');bar.innerHTML='<b></b><span></span><em></em>';text(bar.firstChild,name+'部');block.appendChild(bar);
 for (const [order,uid] of [g.leaderUnit,...g.members].entries()){
   const {u,i}=all.get(uid),chief=order===0,k=chief?id:(kinds[u.type]||'INF');
   const el=section('cq-card'+(chief?' is-head':''),'button');el.type='button';el.dataset.uid=uid;
   el.innerHTML='<div class="cq-img"><img alt=""><i></i><strong></strong><span class="cq-seal">主将</span></div><div class="cq-label"><b></b><span></span></div><div class="cq-hp"></div><div class="cq-morale"></div>';
   const img=el.querySelector('img');img.src=asset(k);img.draggable=false;
   text(el.querySelector('i'),u.type[0]);text(el.querySelector('.cq-label b'),chief?name:u.type);
   const item={el,u,bar,chief,k,name,i,group:g,portrait:id};
   el.addEventListener('click',()=>{if(concept)globalThis.HBQ_STUDY.pick(uid);else q('#unitList')?.children[i]?.click();update()});
   tiles.push(item);items.push(item);block.appendChild(el);
 }
 q('.cq-roster').appendChild(block);
}
const meters=[...main.querySelectorAll('.cq-stat')];
function update(){
 if(!enabled)return;
 const reports=new Map(tiles.map(({u})=>[u.id,S.reported(u)]));
 const active=U.selected?.id, command=U.commander?.id;
 // 阵亡时保留本部档案，无法操作时明确去掉直控资格。另立将旗则迁移唯一按钮。
 const flagship=command||S.commander?.id||flagId||roster[0].leaderUnit;
 arrange(flagship);
 let detail='',total=0,alive=0;
 const stance=v=>v.stance==='FORMED'?'列阵':'常行';
 for(const a of tiles){
   const {el,u,bar,chief,name,group}=a,v=reports.get(u.id);if(!v)continue;
   const pinned=flagship===u.id,direct=command===u.id,selected=active===u.id;
   const stale=v.stale>0, hurt=v.hp<=0||!!v.isRouted,status=stateLabel(v);
   if(chief){
     const ids=[u.id,...group.members].filter(id=>id!==flagship);
     const sum=ids.reduce((n,id)=>n+num(reports.get(id)?.hp),0);
     text(bar.firstChild,name+(ids.includes(group.leaderUnit)?'部':'部属'));
     text(bar.lastChild,sum+' 兵');text(bar.children[1],pinned?'':v.leader?.trait||'');
   }
   const hp=num(v.hp),mo=num(v.morale),en=num(v.stamina);
   const info=stale?'旧报 '+v.stale.toFixed(1)+' 秒':status+' · '+stance(v);
   const support=!stale&&hp>0&&(pinned||selected)&&typeof S.friendlyCampSupport==='function'?S.friendlyCampSupport(u):0;
   const bonus=support?' · 营地士气 +'+support:'';
   const sig=[hp,mo,en,info,selected,direct,pinned,hurt,u.name,v.maxHp,bonus].join('/');
   if(sig!==a.last){
     a.last=sig;
     el.dataset.authority=direct?'direct':pinned?'unavailable':'report';
     el.classList.toggle('is-read',!pinned&&selected);
     el.classList.toggle('is-old',stale);el.classList.toggle('is-down',hurt);
     el.disabled=v.hp<=0;
     el.setAttribute('aria-pressed',String(selected));
     el.title=(direct?'主将本部 · 鼠标直控':pinned?'主将本部 · 暂不能操作':'查看军情 · 请点名下令')+
       '　'+u.name+'　'+info+'　兵力 '+hp+'/'+num(v.maxHp)+'　士气 '+mo+'　精力 '+en+bonus;
     el.setAttribute('aria-label',el.title);
     text(el.querySelector('strong'),pinned?u.type+'本部':status);
     text(el.querySelector('.cq-label span'),hp);
     put(el.querySelector('.cq-hp'),hp/v.maxHp);put(el.querySelector('.cq-morale'),mo/100);
     if(pinned){
       text(q('.cq-authority'),direct?'主将本部 · 鼠标直控':'本部暂不可操作');
       text(q('.cq-name'),name);text(q('.cq-role'),v.leader?.trait||u.type);
       text(q('.cq-state'),info+bonus);
       const values=[hp,mo,en],cap=[v.maxHp,100,S.STAMINA?.MAX||100];
       meters.forEach((row,i)=>{text(row.children[1],values[i]+(i===0?' / '+num(cap[i]):''));put(row.lastChild,values[i]/cap[i])});
     }
   }
   if(!pinned){
     if(hp>0)alive++;
     total+=hp;
     if(selected)detail=u.name+'　'+info+'　士气 '+mo+'　精力 '+en+bonus;
   }
 }
 text(brief,detail||('在列 '+alive+' 支　共 '+total+' 兵'));
 brief.title=brief.textContent;intel.classList.toggle('is-reading',!!detail);
 const follow=typeof S.followState==='function'?S.followState():null;
 text(q('.cq-direct'),command?(follow?.on?'领军中 · 跟随 '+num(follow.count)+' 支':'E 召集本屏友军'):'暂无直控');
 text(q('.cq-clock span'),stamp(S.simTime));
 const phase=S.scenario?.phases?.find(p=>p.id===S.phase)||S.scenario?.phases?.[(S.phase||1)-1];
 const map=new URLSearchParams(location.search).get('map');
 let goal=phase?.goal||'保护我方主将，击破敌军';
 if(map==='runan'&&S.phase===1)goal='同时持有北营、西营、东北营';
 if(map==='runan'&&S.phase===2)goal='全歼援军 · 我方不能损失整支部队';
 if(map==='sishuiguan'&&S.phase===2)goal='保护主将 · 击破敌将或全歼守军';
 text(q('.cq-goal b'),goal);
 const sites=typeof U.siteSummary==='function'?U.siteSummary():null;
 detail='';
 if(map==='sishuiguan'&&!goal.includes('敌将'))detail='保护我方主将 · 击破敌将或全歼守军';
 if(map==='runan'&&S.phase===1&&Array.isArray(sites)){
   const mine=sites.filter(s=>s.state==='mine').map(s=>s.name);
   const unknown=sites.filter(s=>s.state==='unknown').map(s=>s.name);
   detail='已确认 '+mine.length+' 营'+(mine.length?' · '+mine.join('、'):'')+(unknown.length?' · 未探明 '+unknown.join('、'):'');
 }
 if(S.result)detail='战斗结束 · '+(S.resultWhy||'');
 text(q('.cq-goal small'),detail);
}
let enabled=false, folded=false;
if(!concept){
 const toggle=section('action cq-switch','button');toggle.type='button';toggle.textContent='收起底栏';
 toggle.setAttribute('aria-expanded','true');toggle.setAttribute('aria-controls','court');
 toggle.onclick=()=>{folded=!folded;d.body.classList.toggle('cq-fold',folded);
  toggle.setAttribute('aria-expanded',String(!folded));toggle.textContent=folded?'展开底栏':'收起底栏';};
 q('.cq-sys').appendChild(toggle);
}
function fit(){
 const next=innerWidth>=1050&&innerHeight>=570;
 if(enabled!==next||!main.dataset.ready){
   enabled=next;main.dataset.ready='1';d.body.classList.toggle('has-court',enabled);
   for(const [el,pin,parent] of moved){if(enabled)parent.appendChild(el);else pin.after(el)}
   if(!enabled){for(const id of ['helpBtn','sysBtn','buildTag']){const el=q('#'+id);if(el)q('.topline')?.appendChild(el)}}
   else for(const id of ['buildTag','helpBtn','sysBtn']){const el=q('#'+id);if(el)q('.cq-sys').appendChild(el)}
 }
 const scale=Math.min(innerWidth/1920,innerHeight/930,1.3);
 d.body.style.setProperty('--cq-s',scale);d.body.style.setProperty('--cq-h',Math.ceil(scale*233)+'px');update();
}
fit();window.addEventListener('resize',fit);
if(!concept)window.setInterval(update,120);
globalThis.HBQ_COURT={update,fit};
})();
