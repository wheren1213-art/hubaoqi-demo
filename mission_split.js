// 两路分守属于同一将领。计划只负责分组，行军、占领和接敌仍由原战场执行。
(function(){
  'use strict';
  function create({sim,live,enabled,unit,name,commands,available,locked,assigned,queued,deploy,splitUnits,
    planningMode,recordPlan,open,close,stop,change,blocked,summary,stall}){
    let seq=0;
    const fail=(feedback,rejected=[])=>({status:'FAILED',feedback,rejected});
    const validTarget=l=>l&&!l.hidden&&['bridge','camp'].includes(l.kind);
    const ids=m=>m.posts.map(p=>p.id);
    const here=(u,site)=>site.kind==='bridge'?sim.read.bridgeApproach(u.id,site.id):sim.read.siteApproach(u.id,site.id);
    function unavailable(u){
      if(u===sim.commander)return '主将本部只接受手控';
      if(!available(u))return u.isRouted?'正在溃退':'已阵亡';
      if(u.following||u.charge)return '正随军或冲锋';
      if(queued(u.id))return '已有队列';
      if(locked(u.id)||assigned(u.id)||u.order&&u.order!=='DEFEND')return '已有军令';
      return '';
    }
    function candidates(leader,scope,selection){
      const pool=[],excluded=[];
      for(const u of sim.units){
        if(!leader.group||u.group!==leader.group||scope==='others'&&u===leader)continue;
        if(scope==='unit'&&!selection?.includes(u.id))continue;
        const reason=unavailable(u);
        if(reason)excluded.push({id:u.id,type:u.type,reason});
        else pool.push(u);
      }
      return {pool,excluded};
    }
    function options(minimum=2){
      if(!enabled||sim.result)return [];
      const free=[];
      for(const leader of sim.units){
        if(!leader.leader||!commands(leader)||[...live.values()].some(m=>m.leaderId===leader.id))continue;
        const manual=leader===sim.commander;
        const {pool,excluded}=candidates(leader,manual?'others':'group');
        if(pool.length>=minimum)free.push({leaderId:leader.id,group:leader.group,leader:name(leader),who:name(leader)+(manual?'部其余部队':''),
          members:pool.map(u=>({id:u.id,type:u.type,revision:sim.read.orderRevision(u.id),
            who:name(leader)+(u===leader?'本部':'部'+u.type)})),excluded});
      }
      return free;
    }
    function view(m){
      if(!m.split)return null;
      const peer=m.split.lanes[1-m.lane];
      return {id:m.split.id,lane:m.lane+1,scope:m.split.scope,other:peer.name,otherId:peer.missionId||'',
        otherLive:!!peer.missionId&&live.has(peer.missionId),otherReason:peer.reason||''};
    }
    function facts(sites,pool){
      const input={goal:'split',sites:sites.map(s=>({id:s.id,name:s.name,kind:s.kind})),
        members:pool.map(u=>{
          const reports=sites.map(site=>here(u,site));
          return {id:u.id,type:u.type,strength:u.hp/Math.max(1,u.maxHp),morale:u.morale,
            manual:u===sim.commander,routed:!!u.isRouted,locked:!!unavailable(u),
            here:reports.findIndex(r=>r?.inside||r?.stationed),
            distance:reports.map(r=>r?.distance??Infinity)};
        })};
      // 三队中有两支近战，首路要营，次路守桥时才需比较。地形相同的预估不能保证实际畅通。
      const bows=input.members.filter(u=>u.type==='弓兵');
      if(sites[0].kind==='camp'&&sites[1].kind==='bridge'&&pool.length===3&&bows.length===1&&
          input.members.every(u=>u.here<0)){
        for(const u of input.members)if(u!==bows[0])u.sameRoute=sim.read.screenRoute(u.id,bows[0].id,sites[0].id);
      }
      return input;
    }
    function validate(plan,pool,sites,input){
      if(!plan?.ok||plan.goal!=='split'||!['remain','cohesive','paired','shared'].includes(plan.method)||
         !plan.expect||!Array.isArray(plan.roles)||plan.roles.length!==pool.length)return null;
      const lanes=[[],[]],roster=new Map(pool.map(u=>[u.id,u]));
      for(const p of plan.roles){
        const u=roster.get(p?.id);
        if(!u||![0,1].includes(p.lane)||p.type!==u.type||p.site!==sites[p.lane].name)return null;
        const bridge=sites[p.lane].kind==='bridge',bow=u.type==='弓兵';
        const expected=bridge?(bow?'bridgeBow':'bridge'):!lanes[p.lane].length?'point':bow?'support':'reserve';
        if(p.role!==expected)return null;
        roster.delete(u.id);
        lanes[p.lane].push(u);
      }
      if(plan.method==='cohesive'&&(!lanes[0].some(u=>u.type==='弓兵')||
          !input.members.some(u=>u.id===lanes[0][0]?.id&&u.sameRoute===true)))return null;
      return lanes.every(a=>a.length)&&!roster.size?lanes:null;
    }
    function group(pool,sites){
      const fixed=splitUnits(pool,2);
      if(planningMode==='fixed')return {lanes:fixed};
      const input=facts(sites,pool);
      let proposal;
      try{proposal=MISSION_PLANNER.propose(input);}
      catch(_){proposal={ok:false,reason:'分守规划异常'};}
      const valid=validate(proposal,pool,sites,input);
      const source=planningMode==='shadow'?'fixed':valid?'htn':'fallback';
      const attempt=valid?{ok:true,method:proposal.method,title:proposal.title,roles:proposal.roles,purpose:proposal.purpose,
        path:proposal.path,trace:proposal.trace,nodes:proposal.nodes,expect:proposal.expect}:
        {ok:false,why:proposal?.reason||'分守名单与授权不符'};
      return {lanes:source==='htn'?valid:fixed,row:{at:sim.simTime,source,goal:'split',site:sites.map(s=>s.name).join('、'),
        group:pool[0].group,eligible:pool.map(u=>u.id),attempts:[attempt],accepted:[]}};
    }
    function preview(leaderId,first,second){
      if(!first||!second||first===second)return null;
      const option=options().find(o=>o.leaderId===leaderId);
      if(!option)return null;
      const places=sim.read.places().filter(validTarget);
      const sites=[first,second].map(id=>places.find(l=>l.id===id));
      if(!sites.every(validTarget))return null;
      const pool=option.members.map(u=>unit(u.id));
      const {lanes,row}=group(pool,sites);
      const parts=lanes.map((list,i)=>({siteId:sites[i].id,site:sites[i].name,kind:sites[i].kind,
        members:list.map(u=>({id:u.id,type:u.type})),single:list.length===1}));
      return {leaderId,who:option.who,lanes:parts,excluded:option.excluded,
        stamp:JSON.stringify([leaderId,option.members,parts]),method:row?.source==='htn'?row.attempts[0].title:''};
    }
    function guard(site,team,pinBridge=false){
      const r=sim.groupAssign(team,null,null,'DEFEND',{guardBridgeId:site.id,pinBridge});
      if(r.posts?.length){
        const accepted=r.posts.map(p=>unit(p.id));
        sim.setRush(accepted,false,true);
        sim.setHoldFire(accepted,null);
      }
      return r;
    }
    function start(req,src){
      if(!enabled)return fail('委派已关闭，分守未下达。请分队指定驻守目标。');
      const leader=unit(req.who?.leaderId);
      if(!commands(leader)||!leader.group)return fail('将领已无法指挥。');
      if(!['others','whole','group'].includes(req.who.scope)||leader===sim.commander&&req.who.scope!=='others')
        return fail('分守至少需要两支分队。主将可点名其余部队，本部仍只接受手控。');
      const places=sim.read.places().filter(validTarget);
      const sites=req.targets?.map(id=>places.find(l=>l.id===id));
      if(sites?.length!==2||!sites.every(validTarget)||sites[0].id===sites[1].id)
        return fail('分守需要两处不同的桥头或营地。');
      const prior=[...live.values()].filter(m=>m.leaderId===leader.id);
      if(prior.length){
        const last=prior[0].split;
        if(last&&last.scope===req.who.scope&&last.lanes.every((l,i)=>l.id===sites[i].id))
          return {id:last.id,status:'EXECUTED',feedback:'保留原分守。'+prior.map(summary).join('')};
        return fail('该将领已有任务。请先处理原任务，再改分守目标。');
      }
      const {pool,excluded}=candidates(leader,req.who.scope);
      const skipped=excluded.map(e=>e.type+e.reason).join('，');
      if(pool.length<2)return fail('两路至少各需一队，目前可派'+pool.length+'队。'+(skipped?skipped+'。':'')+'未派兵。',excluded);
      const versions=pool.map(u=>sim.read.orderRevision(u.id));
      const {lanes,row}=group(pool,sites);
      if(!commands(leader)||pool.some((u,i)=>unit(u.id)!==u||unavailable(u)||sim.read.orderRevision(u.id)!==versions[i])){
        if(row)recordPlan({...row,source:'veto',why:'分守名单已变，未发令。'});
        return fail('分队授权已变，未签发分守。');
      }
      const split={id:'D'+(++seq),scope:req.who.scope,
        lanes:sites.map(s=>({id:s.id,name:s.name,missionId:null,reason:''}))};
      const parts=[],details=[],acceptedIds=[],rejected=excluded.slice();
      for(let i=0;i<2;i++){
        const site=sites[i],team=lanes[i],lane=split.lanes[i],bridge=site.kind==='bridge';
        const r=bridge?guard(site,team):deploy(site,team,{},{goal:'secure',scope:'wing'});
        const posts=r.posts||[],got=posts.map(p=>p.id),plannedIds=team.map(u=>u.id);
        const missing=team.filter(u=>!got.includes(u.id)).map(u=>({id:u.id,type:u.type,
          reason:r.why||'没有可用阵位'}));
        rejected.push(...missing);
        acceptedIds.push(...got);
        lane.authorized=got.slice();
        if(got.length){
          const m=open(leader,got.length===1?'unit':'wing',site,posts,missing,src,{split,lane:i,bridge},r);
          lane.missionId=m.id;
          if(row)for(const p of posts)row.accepted.push({id:p.id,type:unit(p.id).type,role:p.role,site:site.name,lane:i});
          details.push(site.name+'派'+got.map(id=>unit(id).type).join('、')+(got.length===1?'，单队无替补':'')+
            (missing.length?'，'+missing.map(e=>e.type).join('、')+'未能就位':''));
        }else{
          lane.reason=r.why||'没有可用的阵位或路线';
          details.push(site.name+'未派出，'+lane.reason);
        }
        parts.push({act:bridge?'DEFEND':'CAPTURE',missionId:lane.missionId,ids:got,acceptedIds:got,plannedIds,
          at:{id:site.id},posts:posts.map(p=>({...p})),rejected:missing});
      }
      const feedback=name(leader)+'分守。'+details.map(s=>s.replace(/。$/,'')+'。').join('')+(skipped?skipped+'。':'');
      if(row)recordPlan({...row,why:rejected.length?feedback:''});
      return {id:split.id,status:!acceptedIds.length?'FAILED':rejected.length?'PARTIAL':'EXECUTED',
        acceptedIds,parts,rejected:excluded,feedback};
    }
    function cancel(matches){
      if(!matches.length)return fail('没有符合条件的分守任务，未改动原令。');
      const list=[],parts=[];
      for(const m of matches){
        const released=stop(m);
        list.push(...released);
        parts.push({act:'STOP',missionId:m.id,ids:released,acceptedIds:released,
          plannedIds:released,at:{id:m.site.id}});
        close(m,'玩家已撤销本路分守。','superseded','cancelled','player-cancelled');
      }
      const order=matches[0].split,active=order.lanes.find(l=>live.has(l.missionId));
      return {id:order.id,status:'CANCELLED',parts,acceptedIds:list,
        feedback:'已撤销'+matches[0].leader+'的'+matches.map(m=>m.site.name).join('、')+'分守。'+
          (active?active.name+'原令继续。':'')};
    }
    function resume(m){
      if(!m.waiting)return fail('该路没有受阻，保留原令。');
      const team=m.posts.filter(p=>p.stalled&&!queued(p.id)&&sim.read.postActive(p.id,p.orderId)).map(p=>unit(p.id));
      if(!team.length)return fail('没有可继续派出的守桥分队。');
      const r=guard(m.site,team);
      if(!r.posts?.length)return fail(r.why||'桥头仍受阻。');
      for(const p of r.posts){
        const old=m.posts.find(q=>q.id===p.id);
        Object.assign(old,p,{stalled:false,lastMove:sim.simTime});
      }
      m.waiting=null;
      update(m);
      return {id:m.id,status:r.posts.length===team.length?'EXECUTED':'PARTIAL',acceptedIds:r.acceptedIds,
        siteId:m.site.id,posts:r.posts.map(p=>({...p})),bridge:true,feedback:'已重查桥头路线。'+summary(m)};
    }
    function update(m){
      let arrived=0,fighting=false,stalled=false;
      for(const p of m.posts){
        const a=sim.read.bridgeApproach(p.id,m.site.id);
        const battle=['交战','迎敌','接敌停步'].includes(unit(p.id).state);
        if(battle)fighting=true;
        if(a?.stationed)arrived++;
        if(p.cell!==a?.cell||battle||a?.stationed||p.lastMove==null)p.lastMove=sim.simTime;
        p.cell=a?.cell;
        p.stalled=sim.simTime-p.lastMove>=stall;
        if(p.stalled)stalled=true;
      }
      m.arrived=arrived;
      if(stalled)return blocked(m,'守桥分队长时间未推进。可指定本路继续，或撤销本路。');
      m.waiting=null;
      const count='桥头到位'+arrived+'/'+m.posts.length+'队。';
      if(fighting)return change(m,'engaged',count+'正在接敌。');
      if(arrived===m.posts.length)return change(m,'holding',count+'驻守本岸，留出中央通路。');
      change(m,'approach',count+'向本岸桥头推进。');
    }
    return {start,options,preview,view,update,cancel,resume,candidates,guard};
  }
  globalThis.MISSION_SPLIT=Object.freeze({create});
})();
