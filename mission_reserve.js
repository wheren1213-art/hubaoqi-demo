// c 层的只读建议。比较的是同一位援兵的去向。看建议不能占用资源、下新令或改变分工。
(function(){
  'use strict';
  const activeFight=u=>['接敌停步','交战','迎敌'].includes(u.state);
  const pct=u=>Math.max(0,Math.min(100,Math.round(u.hp*100/u.maxHp)));
  const byTime=(a,b)=>a.seconds-b.seconds||a.order-b.order;
  const byScore=(a,b)=>b.score-a.score||byTime(a,b);

  // 只用于玩家主动查阅的对照。优先保住已有守军的营地，远处告急另列，不暗中改派。
  function rate(row){
    const factors=[];
    const add=(text,points)=>{if(points)factors.push({text,points});};
    if(row.contested)add('营内争夺',52);
    else if(row.recapture)add('确认失守',40);
    else if(row.engaged)add('本队接战',31);
    if(row.defending)add('受袭守军在营',18);
    if(row.count===1)add('单队担任',19);
    else if(row.count===2)add('两队分担',7);
    if(row.strength<=75)add('前队减员',row.strength<=40?24:row.strength<=55?18:9);
    if(row.inbound)add('已有增援',-Math.min(36,12*(row.inbound+row.arrived)));
    add('预计行军',-Math.ceil(row.seconds/3));
    add('过桥风险',-row.crossings*3);
    return {factors,score:factors.reduce((n,p)=>n+p.points,0)};
  }
  function create({sim,live,enabled,unit,aid}){
    const current=p=>sim.read.postActive(p.id,p.orderId);
    const fighting=u=>activeFight(u)||sim.isEngaged(u);
    function find(){
      const groups=new Map();
      if(!enabled||sim.result||live.size<2)return groups;
      for(const m of live.values()){
        if(m.bridge||m.ring||m.waiting||!m.posts.some(p=>p.role==='point'&&current(p)))continue;
        for(const ally of aid.options(m.id))for(const a of ally.posts){
          const u=unit(a.id);
          if(!u||u.isRouted||u.leader?.alive===false||fighting(u)||u.holdFire||u.path?.length||u.holdWalk||u.forced)continue;
          const record=groups.get(a.id)||{...a,missions:[]};
          record.missions.push(m);
          groups.set(a.id,record);
        }
      }
      for(const [id,r] of groups)if(new Set(r.missions.map(m=>m.site.id)).size<2)groups.delete(id);
      return groups;
    }
    const options=()=>[...find().values()].map(({id,who,type,missions})=>({id,who,type,
      revision:sim.read.orderRevision(id),targets:missions.map(m=>m.id)}));

    // 归属和营内争夺只能取当前情报。失视时仍可依据受令友军自身的交战或伤亡。
    function facts(m){
      const active=m.posts.filter(current);
      const lead=unit(active.find(p=>p.role==='point').id);
      const intel=sim.siteIntel(m.site.id),seen=intel?.mode==='live';
      const contest=seen&&!!intel.contested;
      const recapture=seen&&m.retakes>0&&intel.owner!=='blue';
      const assigned=active.filter(p=>p.role!=='recover'&&p.role!=='relief');
      const engaged=assigned.some(p=>fighting(unit(p.id)));
      const defending=seen&&intel.owner==='blue'&&(contest||engaged)&&sim.read.siteApproach(lead.id,m.site.id)?.inside===true;
      // 同营可能有多名将领，已派给该营的其他外援也计入，不能按任务重复索取。
      const inbound=[...live.values()].filter(a=>a.site.id===m.site.id&&!a.ring&&!a.bridge).flatMap(a=>aid.inbound(a));
      return {missionId:m.id,siteId:m.site.id,site:m.site.name,leader:m.leader,leaderId:m.leaderId,
        seen,contested:contest,recapture,engaged,defending,strength:pct(lead),count:assigned.length,
        inbound:inbound.reduce((s,a)=>s+a.count,0),arrived:inbound.reduce((s,a)=>s+a.arrived,0),
        situation:contest?'营内争夺':recapture?'已失守':defending?'守军接战':engaged?seen?'友军接战':'途中接敌':
          !seen?'营情待报':intel.owner==='blue'?'我军持有':'正在推进',
        // 不暴露营地坐标。只用于比较两次查询的指挥与受理身份。
        orders:active.map(p=>[p.id,p.role,p.orderId]),support:inbound.map(a=>[a.id,a.count,a.arrived])};
    }
    function advice(id){
      const candidate=find().get(id);
      if(!candidate)return null;
      const u=unit(id),rows=candidate.missions.map((m,order)=>{
        const v=facts(m),route=sim.read.aidRoute(id,m.site.id);
        if(!route?.ok)return {...v,order,why:route?.why||'未取得行军估算'};
        const r={...v,order,role:route.role,seconds:route.seconds,crossings:route.crossings};
        return {...r,...rate(r)};
      });
      const ranked=rows.filter(r=>!r.why).sort(byScore);
      const nearest=ranked.slice().sort(byTime)[0];
      const best=ranked.find(p=>p.contested||p.recapture||p.engaged);
      // 两个完整占领周期只是一条保守的出动提示线，不能预测守军倒下的时刻。
      const windowSeconds=sim.CAPTURE_TIME*2;
      const atPost=u.order==='DEFEND'&&!!u.hold;
      const reserve=pct(u);
      const hold=atPost?'原队正在驻守，建议保留原岗。':reserve<=40?'援军余力不足，建议保留。':
        new Set(ranked.map(r=>r.siteId)).size<2?'可估算的去向不足两处，请另行核实。':
        !best||best.score<20?'暂无合适的紧急支援目标，建议留兵。':
        best.seconds>windowSeconds?best.site+'较急，但行军约'+best.seconds+'秒。建议先找近队。':'';
      const snapshot={id,who:candidate.who,type:candidate.type,revision:sim.read.orderRevision(id),
        atPost,strength:reserve,windowSeconds,priority:best?.missionId||null,rows,fastest:nearest?.missionId||null,recommend:hold?null:best.missionId,hold};
      return {...snapshot,at:sim.simTime};
    }
    // 驻军按实到统计。支援点在营外，不能因为援令显示到位就认为营内有人。
    function campGuard(siteId){
      const intel=enabled&&sim.siteIntel(siteId);
      if(!intel)return null;
      const guards=sim.units.filter(u=>u.hp>0&&!u.isRouted&&sim.read.siteApproach(u.id,siteId)?.inside);
      const seen=intel.mode==='live';
      return {siteId,seen,count:guards.length,owner:seen?intel.owner:null,contested:seen?intel.contested:null,
        shaken:guards.filter(u=>['动摇','濒溃'].includes(sim.moraleWord(u.morale))).length};
    }
    return {options,advice,campGuard};
  }
  globalThis.MISSION_RESERVE=Object.freeze({create});
})();
