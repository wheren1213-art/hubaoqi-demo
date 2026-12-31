// 约束第一渡的夺守任务。只请求公开地形提示和己方分队的过桥回执。
// 路线由战场执行，营地归属、占领、换防与撤令沿用持续夺守。
(function(){
  'use strict';
  function create({sim,live,enabled,unit,commands,division,deploy,open,summary,queued,close,defend}){
    const fail=(feedback,rejected=[])=>({status:'FAILED',feedback,rejected});
    const places=kind=>sim.read.places().filter(p=>p.kind===kind&&p.name&&!p.hidden);
    const options=()=>places('bridge').length&&places('camp').length?division.options(1):[];
    const snapshot=({orderId,offset,...r})=>({...r,route:r.route.slice(),passed:r.passed.slice()});
    const clone=v=>({...v,items:v.items.map(snapshot)});
    function preview(leaderId,siteId,memberId=''){
      const group=options().find(o=>o.leaderId===leaderId);
      const site=places('camp').find(p=>p.id===siteId);
      if(!group||!site)return null;
      const members=group.members.filter(p=>!memberId||p.id===memberId);
      if(!members.length)return null;
      const who=memberId?members[0].who:group.who;
      const bridges=places('bridge').map(b=>{
        const checks=members.map(p=>sim.read.viaBridge(p.id,site.id,b.id));
        const i=checks.findIndex(r=>!r?.ok);
        return {id:b.id,name:b.name,ok:i<0,more:i<0&&checks.some(c=>c.more),
          why:i<0?'':members[i].type+' · '+(checks[i]?.why||'当前不能受令。')};
      });
      const excluded=memberId?[]:group.excluded;
      const stamp=JSON.stringify([leaderId,site.id,who,members,excluded,bridges]);
      return {who,site:site.name,siteId,leaderId,members,excluded,bridges,stamp};
    }
    function view(m){
      const v=m.via;
      const passedCount=v.items.filter(p=>p.cleared!=null).length;
      const crossing=v.items.filter(p=>p.active&&p.on);
      const onBridge=crossing.length;
      const finished=v.items.every(p=>p.cleared!=null);
      const active=v.items.filter(p=>p.active).length;
      const total=v.items.length;
      const spans=[...new Set(crossing.map(p=>p.on))].map(name=>name===v.name?
        crossing.filter(p=>p.on===name).length+'队在桥上':crossing.filter(p=>p.on===name).length+'队正过'+name);
      const label=v.name+'已过'+passedCount+'/'+total+(onBridge?' · '+spans.join('、'):'')+
        (active<total?' · '+(total-active)+'队离令':'');
      const denial=m.phase==='ended'||v.stoodDown?'本令已结束。':passedCount?'已有分队渡过第一座桥。':
        !crossing.some(p=>p.on===v.name)?'当前没有分队在指定渡口。':
        m.rotation?'仍在换防。':m.posts.some(p=>queued(p.id))?'有分队正在候令，请先处理队列。':'';
      return {id:v.id,name:v.name,label,total,passedCount,onBridge,finished,active,items:v.items.map(snapshot),
        canWithdraw:!denial,denial,alert:m.phase!=='ended'&&!!v.alert,alertAt:v.alertAt??null,
        frontLoss:v.loss,shore:!!v.shore,stoodDown:!!v.stoodDown};
    }
    function watch(m){
      if(!m.via||m.via.stoodDown)return;
      const v=m.via;
      for(const item of v.items){
        if(!item.active)continue;
        const post=m.posts.find(p=>p.id===item.id);
        if(!post){item.active=false;item.on='';continue;}
        const proof=sim.read.siteApproach(item.id,m.site.id)?.via;
        if(!proof||proof.id!==v.id&&!(item.cleared!=null&&!proof.id)){item.on='';continue;}
        if(item.orderId!==post.orderId){
          item.orderId=post.orderId;
          item.offset=item.passed.length;
        }
        item.on=proof.on;
        item.entered??=proof.entered;
        item.cleared??=proof.cleared;
        const n=item.passed.length-item.offset;
        if(proof.passed.length>n)item.passed.push(...proof.passed.slice(n));
      }
      // 同一步可以数队同时上岸。仅写战报，不占用交战与等待提示，也不触发额外语音。
      const record=(at,reason)=>{
        m.events.push({at,phase:m.phase,reason});
        if(m.events.length>12)m.events.shift();
      };
      const passed=v.items.filter(p=>p.cleared!=null);
      if(!v.first&&passed.length){
        v.first=true;
        const first=passed.reduce((a,b)=>a.cleared<=b.cleared?a:b);
        record(first.cleared,first.type+'率先渡过'+v.name+'。');
      }
      if(!v.all&&passed.length===v.items.length&&passed.length>1){
        v.all=true;
        record(Math.max(...passed.map(p=>p.cleared)),passed.length+'队均已渡过'+v.name+'。');
      }
      const active=v.items.filter(p=>p.active&&p.on===v.name);
      const resisting=active.some(p=>['接敌停步','交战','迎敌'].includes(unit(p.id)?.state));
      if(!resisting||passed.length)v.underFire=null;
      else v.underFire??=sim.simTime;
      const alert=v.underFire!=null&&sim.simTime-v.underFire+1e-9>=6;
      if(alert&&!v.alertAt){
        v.alertAt=sim.simTime;
        record(sim.simTime,v.name+'桥面接敌已持续六秒，尚无分队通过。');
      }
      v.alert=alert;
      const front=m.posts.find(p=>p.role==='point'),leader=front&&unit(front.id);
      v.loss=leader?Math.max(0,Math.round(100*(1-leader.hp/Math.max(1,leader.maxHp)))):null;
      const reserve=m.posts.find(p=>p.role==='reserve');
      v.shore=!!(reserve&&active.some(p=>p.id===front?.id)&&
        v.items.some(p=>p.id===reserve.id&&p.entered==null&&!p.on));
    }
    function pending(m,id){
      return !!m.via?.items.some(p=>p.id===id&&p.cleared==null);
    }
    function redeploy(m,id){
      return pending(m,id)?{viaId:m.via.id}:m.via?{traceBridges:true}:{};
    }
    function access(m,id,kind){
      if(!m.via)return '';
      const item=m.via.items.find(p=>p.id===id);
      if(!item)return '本次迂回只能使用原受令分队，不能从其他任务调入。';
      if(!item.active&&kind!=='return')
        return '该队已经离令且未获准直接归建，请另发军令。';
      if(kind==='rotate'&&pending(m,id))return '接防队尚未渡过'+m.via.name+'，先保留指定路线。';
      return '';
    }
    function start(req,src){
      if(!enabled||sim.result)return fail('当前不能委派迂回夺守，未派兵。');
      const who=req.who,leader=unit(who?.leaderId);
      if(!leader?.leader||!leader.group||!commands(leader))return fail('将领已无法指挥。');
      if(!['group','whole','others','unit'].includes(who.scope)||who.scope==='unit'&&who.unitIds?.length!==1||
        leader===sim.commander&&!['others','unit'].includes(who.scope))
        return fail('主将本部只接受手控，可点名其余部队或其中一队。');
      const site=places('camp').find(p=>p.name===req.place),bridge=places('bridge').find(p=>p.id===req.viaId);
      if(!site||!bridge)return fail('请点明本图的一座桥和一处营地。');
      const old=[...live.values()].find(m=>m.leaderId===leader.id);
      if(old){
        if(old.via?.id===bridge.id&&old.site.id===site.id&&old.scope===who.scope&&
          (who.scope!=='unit'||old.via.items[0].id===who.unitIds[0]))
          return {id:old.id,status:'EXECUTED',feedback:'原路线仍有效。'+summary(old)};
        return fail('该将领已有任务。请先处理原任务，再改派渡口或目标。');
      }
      const {pool,excluded}=division.candidates(leader,who.scope,who.unitIds);
      const skip=excluded.map(p=>p.type+p.reason).join('，');
      if(!pool.length)return fail((skip||'无可用分队')+'。未派兵。',excluded);
      const r=deploy(site,pool,{viaId:bridge.id},{goal:'secure',scope:'wing'});
      if(!r.posts?.length)return fail((r.why||'指定路线当前不可用。')+'未改动原令。',excluded);
      const items=r.posts.map(p=>{
        const proof=sim.read.siteApproach(p.id,site.id).via;
        return {id:p.id,type:unit(p.id).type,route:proof.route,passed:[],on:'',entered:null,cleared:null,active:true};
      });
      const m=open(leader,who.scope,site,r.posts,excluded,src,{via:{id:bridge.id,name:bridge.name,items}},r);
      const routes=[...new Set(items.map(p=>p.route.join('→')))].join('、');
      return {id:m.id,siteId:site.id,status:excluded.length?'PARTIAL':'EXECUTED',acceptedIds:r.acceptedIds,
        plannedIds:r.acceptedIds.concat(excluded.map(p=>p.id)),rejected:excluded,posts:r.posts.map(p=>({...p})),
        feedback:m.leader+'派'+items.length+'队夺守'+site.name+'。计划经'+routes+'。'+(skip?skip+'。':'')};
    }
    function abort(req,src){
      const m=[...live.values()].find(m=>m.via&&m.leaderId===req.who.leaderId&&m.via.id===req.viaId);
      if(!enabled||!m||sim.result)return fail('没有该将领经此桥夺守的任务。');
      const {who}=req;
      if(who.scope!=='group'&&(who.scope!==m.scope||who.scope==='unit'&&
          (who.unitIds.length!==1||who.unitIds[0]!==m.via.items[0].id)))
        return fail('退守需与原任务范围相符，不能只撤部分分队。');
      watch(m);
      const v=view(m);
      if(!v.canWithdraw)return fail(v.denial||'现在不能退守，原令不变。');
      const bridge=places('bridge').find(b=>b.id===v.id);
      if(!bridge)return fail('该桥已不可用。');
      const r=sim.fallBackVia(m.site.id,v.id,m.posts);
      if(r.n!==m.posts.length)return fail(r.why||'退路未核实，原令不变。');
      m.via.stoodDown=true;
      close(m,'放弃夺守'+m.site.name+'，已改令退守'+bridge.name+'本岸。','superseded','superseded','bridge-fallback');
      return defend(unit(m.leaderId),m.scope,bridge,r.posts,src,m.site.name,m.id);
    }
    return {preview,options,watch,start,abort,pending,access,redeploy,view,clone};
  }
  globalThis.MISSION_VIA=Object.freeze({create});
})();
