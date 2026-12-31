// c 层增援。绑定一次夺守任务及实际受理的援军，不从营地名称反查新任务。
// 只接受授权内的独立分队。协调器负责资源冲突与委派，战场负责选位、寻路和实际在岗判定。
(function(){
  'use strict';
  const PHASE={march:'驰援中',contact:'途中接敌',partial:'部分到位',station:'援守中',
    blocked:'受阻',unknown:'待核实',ended:'已结束'};
  const limitText=a=>a.until==='timed'?'到岗后守'+a.seconds+'秒':a.until==='capture'?'至确认占领':'守到撤令';
  function create({sim,unit,commands,name,live,record,deploy,busy,queued,notify,continueOrder,execution,copyExecution,bindCreation,finishRuntime}){
    const aids=new Map(),recent=[];
    let seq=0;
    const all=()=>[...aids.values()];
    const ids=a=>a.posts.map(p=>p.id);
    const active=p=>sim.read.postActive(p.id,p.orderId);
    const fail=(feedback,rejected=[])=>({status:'FAILED',feedback,rejected});
    const STALL=12;
    function barrier(a,p){
      if(!p||!p.stalled)return '该队没有停滞，保留原援令。';
      const u=unit(p.id),parent=live.get(a.missionId);
      if(sim.result||aids.get(a.id)!==a||!commands(unit(a.leaderId))||!parent||
        !commands(unit(parent.leaderId))||!parent.posts.some(active))return '原增援或受援任务已经失效。';
      if(!active(p)||!u||u===sim.commander||u.charge||u.following||u.order!=='DEFEND')
        return '原分队已改令或失能，未调动别队。';
      if(queued(p.id))return '援军另有候令，请先处理候令。';
      if(u.targetId!=null||['交战','迎敌','接敌停步'].includes(u.state))return '正在接敌，保留原援令。';
      const near=sim.read.siteApproach(p.id,a.siteId);
      if(near?.onCrossing)return '援军正在过河，暂不重签路线。';
      if(near?.stationed||near?.cell!==p.cell)return '该队已到位或自行恢复行军。';
      const intel=sim.siteIntel(a.siteId);
      if(a.until==='capture'&&intel?.mode==='live'&&intel.owner==='blue')return '已确认占领，无须重签路线。';
      return '';
    }
    const positions=a=>a.posts.map(p=>{
      const stalled=a.phase!=='ended'&&!!p.stalled;
      const barrierReason=stalled?barrier(a,p):'';
      return {id:p.id,type:p.type,role:p.role,label:p.label,
        orderId:p.orderId,arrived:p.arrived,engaged:p.engaged,stalled,barrierReason,
        canResume:stalled&&!barrierReason,attempts:p.attempts||0};
    });
    function resume(a,p){
      const why=barrier(a,p);
      if(why)return fail(why);
      const result=sim.retryAid(a.id,a.siteId,p);
      p.attempts=(p.attempts||0)+1;
      a.lastRetry={unitId:p.id,orderId:p.orderId,at:sim.simTime,accepted:result.acceptedIds.includes(p.id)};
      a.attempts=(a.attempts||0)+1;
      if(!a.lastRetry.accepted)return fail(result.why||'援位仍受阻，保留原令。');
      p.lastMove=sim.simTime;p.stalled=false;
      update(a);
      return {id:a.id,siteId:a.siteId,status:'EXECUTED',acceptedIds:[p.id],posts:positions(a).filter(x=>x.id===p.id),
        feedback:unit(p.id).name+'继续前往'+a.site+'原援位，抵达后再计在岗时间。'};
    }
    function change(a,phase,reason){
      if(a.phase===phase&&a.reason===reason)return;
      a.phase=phase;a.reason=reason;a.since=sim.simTime;
      a.events.push({at:a.since,phase,reason});
      if(a.events.length>12)a.events.shift();
      a.task.phase=({station:'holding',contact:'engaged',blocked:'paused',unknown:'paused'})[phase]||'moving';
      a.task.updatedAt=sim.simTime;
    }
    // 受令范围内的累计实绩。途中出手和在位出手为包含关系，换人后不能按队名追记。
    function evidence(row){
      if(!row)return '交手待核实';
      if(!row.strikes&&!row.hits)return '援军尚未交手';
      return '出手'+row.strikes+'次、受击'+row.hits+'次、损兵'+Math.round(row.loss)+
        '。其中在援位出手'+row.atStrikes+'次、受击'+row.atHits+'次、损兵'+Math.round(row.atLoss);
    }
    function view(a){
      const combat=sim.read.aidAction(a.reportId);
      const combatText=a.phase==='ended'&&combat&&!combat.strikes&&!combat.hits?'援令期间未交手':evidence(combat);
      const posts=positions(a),e=execution(a,'aid');
      const ended=a.phase==='ended',stalled=posts.some(p=>p.stalled),retry=a.lastRetry;
      e.recovery={policy:'explicit-aid',limit:0,attempts:a.attempts||0,
        stage:ended?'ended':stalled?'awaiting-player':'idle',reasonCode:stalled?'stalled':null,
        unitId:retry?.unitId??null,orderId:retry?.orderId??null,lastAttemptAt:retry?.at??null,
        accepted:retry?.accepted??null,nextRetryAt:null,
        actions:ended?[]:posts.some(p=>p.canResume)?['resumeAid','cancelAid']:['cancelAid']};
      return {id:a.id,execution:e,combat,combatText,taskId:a.task.id,missionId:a.missionId,leader:a.leader,leaderId:a.leaderId,group:a.group,
        target:a.target,targetId:a.targetId,site:a.site,siteId:a.siteId,delegation:a.scope,
        until:a.until,seconds:a.seconds,limit:limitText(a),served:a.served,
        remaining:a.seconds?Math.max(0,Math.ceil(a.seconds-a.served-1e-9)):null,
        phase:a.phase,label:PHASE[a.phase],reason:a.reason,started:a.started,since:a.since,
        posts,arrived:a.posts.filter(p=>p.arrived).length,
        excluded:a.excluded.map(e=>({...e})),events:a.events.map(e=>({...e}))};
    }
    function summary(a){
      const v=view(a),miss=v.excluded.map(e=>e.type+e.reason).join('，');
      return [v.leader+'增援'+v.target+'的'+v.site,v.label+'，到位'+v.arrived+'/'+v.posts.length,
        v.limit+(v.seconds?'，还需'+v.remaining+'秒':''),v.reason,v.phase==='ended'||v.combat?.first!=null||v.arrived?v.combatText:'',miss].filter(Boolean).join('。')+'。';
    }
    // 先由执行器按军令号核实归属，再记录结果。主动改派已经由新动作接管，不在这里叫停。
    function close(a,reason,mode='stop',status='ended',code='task-ended'){
      aids.delete(a.id);
      const accepted=mode==='stop'||mode==='guard'?
        continueOrder(ids(a),()=>sim.endAid(a.id,a.posts,mode==='guard')):[];
      change(a,'ended',reason);
      a.task.phase=mode==='guard'?'done':mode==='lost'?'lost':'superseded';
      finishRuntime(a,status,code);
      recent.unshift(view(a));
      if(recent.length>8)recent.pop();
      return accepted;
    }
    function remove(a,out,reason,code='orders-reassigned'){
      const gone=a.posts.filter(p=>out.includes(p.id));
      if(!gone.length)return;
      for(const p of gone)a.excluded.push({id:p.id,type:p.type,reason});
      a.posts=a.posts.filter(p=>!out.includes(p.id));
      if(!a.posts.length){close(a,'援军均'+reason,code==='units-unavailable'?'lost':'detached',code==='units-unavailable'?'failed':'superseded',code);return;}
      a.task.units=ids(a);a.clock=null;
    }
    function reconcile(a){
      if(!commands(unit(a.leaderId))){
        close(a,'援将已失去指挥资格，停止增援','stop','failed','commander-unavailable');
        notify(a.leader+'无法继续指挥，援令结束。');
        return;
      }
      const invalid=a.posts.filter(p=>!active(p));
      for(const p of invalid){
        const u=unit(p.id);
        const lost=!u||u.hp<=0||u.isRouted;
        remove(a,[p.id],lost?'已失能':'已另受令',lost?'units-unavailable':'orders-reassigned');
      }
    }
    function update(a){
      reconcile(a);
      if(!aids.has(a.id))return;
      const parent=live.get(a.missionId);
      if(!parent||!commands(unit(parent.leaderId))||!parent.posts.some(active)){
        close(a,'原夺守任务已失效，援军停止','stop','ended','parent-ended');
        return;
      }
      const intel=sim.siteIntel(a.siteId),known=intel?.mode==='live',now=sim.simTime;
      let stalled=false,contact=false,arrived=0;
      for(const p of a.posts){
        const u=unit(p.id),near=sim.read.siteApproach(p.id,a.siteId);
        p.arrived=!!near?.stationed;
        p.engaged=['交战','迎敌','接敌停步'].includes(u.state);
        if(p.arrived)arrived++;
        if(p.engaged)contact=true;
        if(near?.cell!==p.cell||p.arrived||p.engaged){
          p.cell=near?.cell;p.lastMove=now;
        }
        p.stalled=now-p.lastMove+1e-9>=STALL;
        if(p.stalled)stalled=true;
      }
      const allHere=arrived===a.posts.length;
      if(a.until==='timed'){
        if(known&&allHere){
          if(a.clock!=null)a.served=Math.min(a.seconds,a.served+Math.min(sim.STEP,Math.max(0,now-a.clock)));
          a.clock=now;
        }else a.clock=null;
      }
      const captured=a.until==='capture'&&known&&intel.owner==='blue';
      if(captured||(a.until==='timed'&&a.served+1e-9>=a.seconds)){
        if(!captured)a.served=a.seconds;
        const reason=(captured?'确认占领':'驻守到期')+'，援军就地警戒';
        close(a,reason,'guard','completed',captured?'capture-confirmed':'duration-elapsed');
        notify(a.leader+'部增援'+a.site+'结束，'+reason+'。');
        return;
      }
      if(stalled)return change(a,'blocked','有援军长时间未推进，保留原令，可点名继续或撤援');
      if(!allHere&&contact)return change(a,'contact','接敌后沿援军原路线继续');
      if(!allHere&&arrived)return change(a,'partial','其余分队到岗后再统一计时或驻守');
      if(!allHere)return change(a,'march','前往营外阵位，不替受援方占营');
      if(!known)return change(a,'unknown','已到阵位，营地失去目视，等待复核');
      change(a,'station',intel.contested?'营内争夺，援军已在外围就位':
        contact?'援军在外围迎敌':'在营外支援，原守军保有职责');
    }
    function unavailable(u){
      return u===sim.commander?'仅可手控':u.hp<=0?'已阵亡':u.isRouted?'溃退中':
        u.following||u.order==='FOLLOW'?'正在随军':
        busy(u.id)||owns(u.id)||u.charge||(u.order&&u.order!=='DEFEND')?'另有军令':'';
    }
    // 只列出有资格的分队，不预定阵位或替玩家下令。
    function options(id){
      const m=live.get(id);
      if(sim.result||!m||m.bridge||m.ring||!commands(unit(m.leaderId))||!m.posts.some(active))return [];
      const groups=[];
      for(const lead of sim.units){
        if(!lead.leader||!commands(lead)||!lead.group||m.group===lead.group)continue;
        const leader=name(lead),members=sim.units.filter(u=>u.group===lead.group);
        const free=members.filter(u=>!unavailable(u));
        if(!free.length)continue;
        const posts=free.map(u=>({id:u.id,type:u.type,who:leader+'部'+u.type}));
        const who=lead===sim.commander?leader+'部其余部队':leader;
        groups.push({group:lead.group,leaderId:lead.id,leader,who,posts});
      }
      return groups;
    }
    function start(req,src){
      const leader=unit(req.who.leaderId);
      if(!commands(leader))return fail('援将已无法指挥。');
      const parent=[...live.values()].find(m=>!m.bridge&&!m.ring&&m.leaderId===req.other.leaderId&&m.site.name===req.place);
      if(!parent||!commands(unit(parent.leaderId))||!parent.posts.some(active))
        return fail('未找到该将领仍有效的夺守任务。请先核对将领与营地。');
      if(parent.group===leader.group)return fail('同部可归建或接防，无须另派援军。');
      const {scope,unitIds}=req.who;
      if(leader===sim.commander&&!['others','unit'].includes(scope))
        return fail('主将本部只接受手控。可指定兵种或其余部队。');
      const intel=sim.siteIntel(parent.site.id);
      if(req.until==='capture'&&intel?.mode==='live'&&intel.owner==='blue')
        return fail('已确认占领，如需援军留守，请改为“守到撤令”。');
      const planned=sim.units.filter(u=>u.group&&u.group===leader.group&&
        (scope==='unit'?unitIds.includes(u.id):scope!=='others'||u!==leader));
      if(!planned.length||(scope==='unit'&&planned.length!==1))return fail('没有唯一可用的指定分队。');
      const key=[leader.id,parent.id,scope,...unitIds].join('/');
      for(const prior of aids.values())reconcile(prior);
      const prior=all().find(a=>a.key===key);
      if(prior){
        if(prior.until!==req.until||prior.seconds!==req.seconds)return fail('已有不同期限的援令，须先撤销再变更。');
        return {status:'EXECUTED',id:prior.id,feedback:'原援令仍在执行。'+summary(prior)};
      }
      const excluded=[],pool=[];
      for(const u of planned){
        const reason=unavailable(u);
        if(reason)excluded.push({id:u.id,type:u.type,reason});
        else pool.push(u);
      }
      if(!pool.length)return fail(excluded.map(x=>x.type+x.reason).join('，')+'。未调动其他分队。',excluded);
      const id='A'+(seq+1),site=parent.site;
      const r=deploy(site,pool,{aidId:id,reinforceOnly:true,reserved:parent.posts},{goal:'aid',until:req.until});
      for(const u of pool)if(!r.acceptedIds?.includes(u.id))
        excluded.push({id:u.id,type:u.type,reason:r.posts?.length?'没有可达援位':r.why||'不可达'});
      if(!r.posts?.length)return fail((r.why||'援军无法到达。')+'保留原令。',excluded);
      seq++;
      const task=record(id,r.acceptedIds,site,src,'DEFEND');
      const posts=r.posts.map(p=>({...p,type:unit(p.id).type,label:p.role==='support'?'援射':'外援',
        arrived:false,engaged:false,lastMove:sim.simTime}));
      const a={id,key,task,posts,reportId:posts[0].orderId,excluded,leaderId:leader.id,leader:name(leader),group:leader.group,scope,
        missionId:parent.id,targetId:parent.leaderId,target:parent.leader,siteId:site.id,site:site.name,
        until:req.until,seconds:req.seconds,started:sim.simTime,served:0,clock:null,events:[]};
      aids.set(id,a);
      bindCreation(r,a,'aid');
      update(a);
      return {id,siteId:a.siteId,acceptedIds:ids(a),plannedIds:planned.map(u=>u.id),posts:positions(a),
        status:excluded.length?'PARTIAL':'EXECUTED',feedback:summary(a),rejected:excluded};
    }
    function operate(req){
      const selected=(a,p)=>req.who?.scope==='unit'?req.who.unitIds.includes(p.id):
        req.who?.scope!=='others'||p.id!==a.leaderId;
      const matches=a=>(!req.instanceId||a.id===req.instanceId)&&
        (!req.who||a.leaderId===req.who.leaderId)&&(!req.other||a.targetId===req.other.leaderId)&&
        (!req.place||req.place===a.site)&&(a.posts.some(p=>selected(a,p))||
          (a.phase==='ended'&&a.excluded.some(p=>selected(a,p))));
      if(req.kind==='aidStatus'){
        const rows=all().filter(matches);
        if(rows.length)return {status:'EXECUTED',feedback:rows.map(summary).join('\n')};
        const last=recent.find(matches);
        return {status:'EXECUTED',feedback:last?last.leader+'增援'+last.site+'已结束，'+last.reason+'。':'没有符合条件的增援。'};
      }
      for(const a of aids.values())reconcile(a);
      const rows=all().filter(matches);
      if(rows.length!==1)return fail(rows.length?'有多项增援，请指明将领、兵种与营地。':'没有符合条件的增援，其他军令不变。');
      const a=rows[0],posts=a.posts.filter(p=>selected(a,p)),part=posts.length<a.posts.length;
      if(req.kind==='resumeAid'){
        if(req.who?.scope!=='unit'||req.who.unitIds.length!==1||posts.length!==1||!req.place)
          return fail('请点明一支原援军分队和营地，未改动援令。');
        return resume(a,posts[0]);
      }
      if(req.kind!=='cancelAid')return fail('未识别增援操作，原令不变。');
      const acceptedIds=part?continueOrder(posts.map(p=>p.id),()=>sim.endAid(a.id,posts,false)):
        close(a,'玩家撤回增援','stop','cancelled','player-cancelled');
      if(part){remove(a,acceptedIds,'已撤援');update(a);}
      return {id:a.id,status:'CANCELLED',acceptedIds,feedback:'已撤回'+a.leader+'部'+acceptedIds.length+
        '队对'+a.site+'的增援。'+(part?'其余援军继续执行。':'')};
    }
    const owns=(id,instanceId)=>all().some(a=>(!instanceId||a.id===instanceId)&&a.posts.some(p=>p.id===id&&active(p)));
    return {
      start,operate,owns,options,
      tick(){for(const a of aids.values())update(a);},
      release(out){for(const a of aids.values())remove(a,out,'已另受令');},
      endParent(m,ended){
        for(const a of aids.values())if(a.missionId===m.id)
          close(a,ended?'战斗结束':'原夺守任务结束，援军停止',ended?'done':'stop','ended',ended?'battle-ended':'parent-ended');
      },
      read:()=>all().map(view),
      history:()=>recent.map(v=>({...v,execution:copyExecution(v.execution),combat:v.combat&&{...v.combat},posts:v.posts.map(p=>({...p})),
        excluded:v.excluded.map(e=>({...e})),events:v.events.map(e=>({...e}))})),
      inbound:m=>all().filter(a=>a.missionId===m.id).map(a=>({id:a.id,who:a.leader,count:a.posts.length,
        arrived:a.posts.filter(p=>p.arrived).length,phase:a.phase}))
    };
  }
  globalThis.MISSION_AID=Object.freeze({create});
})();
