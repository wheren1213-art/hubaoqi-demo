// c 层驻营换防。守军与接防队同属一项持续夺守任务，交换职责要等战场确认。
// 这里不创建新战场订单，不直接写位置。每次动作走协调器的 deploy 并检查实际回执。
(function(){
  'use strict';
  function create({sim,unit,available,point,deploy,notify,change,note,queued,continueOrder,checkRoute}){
    const fail=feedback=>({status:'FAILED',feedback});
    const near=(m,u)=>sim.read.siteApproach(u.id,m.site.id);
    const post=(m,id)=>m.posts.find(p=>p.id===id);
    const matches=(p,id,order)=>p&&p.id===id&&p.orderId===order&&sim.read.postActive(id,order);
    function trial(m,r,step){
      const p=post(m,r.incomingId);
      if(!matches(p,r.incomingId,r.orderId))return {why:'接防队已不受原令。'};
      const rotation={step,orderId:r.orderId,guardId:r.guardId,guardOrder:r.guardOrder};
      const act=()=>deploy(m.site,[unit(p.id)],{rotation},step==='enter'?{goal:'rotation'}:null,
        {m,operation:step==='fill'?'takeover':'relief-'+step});
      return step==='enter'?act():continueOrder(step==='exchange'?[p.id,r.guardId]:[p.id],act);
    }
    function view(m){
      const r=m.rotation;
      if(!r)return null;
      return {guardId:r.guardId,incomingId:r.incomingId,automatic:r.automatic,
        since:r.since,stage:r.stage,overlap:r.overlap,required:r.required};
    }
    function begin(m,u,automatic=false){
      const guard=point(m),incoming=post(m,u?.id);
      if(m.rotation){
        if(m.rotation.incomingId===u?.id)
          return {id:m.id,status:'EXECUTED',feedback:'该队正在接防。'+m.reason};
        return fail('已有接防队。如需另派，请先取消本次换防。');
      }
      if(!guard)return fail('营内缺少守军，可点名“接替占营”补位。');
      if(m.scope==='unit'||!available(u)||!incoming||u.group!==m.group)
        return fail('只能点名本次任务中的分队接防。调离的分队须先归建。');
      if(incoming===guard)return fail('该队已负责守营，无须接替自己。');
      const reason=checkRoute(m,u.id);
      if(reason)return fail(reason);
      const front=unit(guard.id),intel=sim.siteIntel(m.site.id);
      if(!m.held||intel?.mode!=='live'||intel.owner!=='blue'||!near(m,front)?.inside)
        return fail('须确认营地归我方且原守军已经入营，才能换防。');
      if(!matches(guard,guard.id,guard.orderId))return fail('原守军已经改令或失能。');
      const r={automatic,guardId:front.id,guardOrder:guard.orderId,incomingId:u.id,orderId:incoming.orderId,
        stage:'entering',since:sim.simTime,lastMove:sim.simTime,cell:near(m,u)?.cell,
        required:near(m,u)?.requiredOverlap,overlap:null};
      const result=trial(m,r,'enter');
      if(!result.posts?.length)return fail(result.why||'接防队未受令，原分工不变。');
      Object.assign(incoming,result.posts[0]);
      r.orderId=incoming.orderId;
      m.rotation=r;m.settling=null;m.waiting=null;m.adjustment='';m.marchWait='';m.rotationRetry=0;
      const msg=front.type+'继续守营，等'+u.type+'入营站稳后再撤。';
      change(m,'relieving',msg);
      return {id:m.id,status:'EXECUTED',acceptedIds:[u.id],feedback:m.leader+'部'+msg};
    }
    function automatic(m,front){
      if(m.rotation||!m.loss||m.replacements||m.scope==='unit'||sim.simTime<m.rotationRetry||
         front.hp>front.maxHp*(10-m.loss)/10)return false;
      const reserve=m.posts.find(p=>p.role==='reserve'),u=reserve&&unit(reserve.id);
      if(!available(u)||u.hp<u.maxHp*.7||u.hp/u.maxHp<=front.hp/front.maxHp)return false;
      if(queued(front.id)||queued(u.id)){
        m.marchWait='换防涉及候令分队，保留原分工';
        return false;
      }
      const result=begin(m,u,true);
      if(result.status==='FAILED'){
        m.rotationRetry=sim.simTime+4;
        m.adjustment=result.feedback;
        return false;
      }
      notify(result.feedback);
      return true;
    }
    function cancel(m,why){
      const r=m.rotation;
      if(!r)return fail('当前没有正在进行的驻营换防。');
      const p=post(m,r.incomingId);
      let tail='接防队已另受令或失能。',acceptedIds=[];
      if(matches(p,r.incomingId,r.orderId)){
        const result=trial(m,r,'cancel');
        if(!result.posts?.length)return fail(result.why||'尚无法撤回接防队。');
        Object.assign(p,result.posts[0]);
        acceptedIds=[p.id];
        tail=p.role==='watch'?'原位受阻，接防队就地警戒。':'接防队返回原阵位。';
      }
      m.rotation=null;m.adjustment=why+tail;m.rotationRetry=0;
      note(m,m.adjustment);
      return {id:m.id,status:'CANCELLED',acceptedIds,feedback:m.adjustment};
    }
    function finish(m,r,msg){
      if(r.automatic)m.replacements++;
      m.rotation=null;m.lastCell=null;m.lastMove=sim.simTime;m.waiting=null;
      m.adjustment=msg;
      note(m,msg);
      notify(m.leader+'部'+msg+'。');
    }
    // 两种中断分开处理。接防队离开则原守军留守，守军离开则只延续已签发的接防动作。
    function reconcile(m){
      const r=m.rotation;
      if(!r)return;
      const p=post(m,r.incomingId);
      if(!matches(p,r.incomingId,r.orderId)){
        m.rotation=null;
        m.adjustment='接防队已改派或失能，停止本次换防';
        note(m,m.adjustment);
        return;
      }
      if(!matches(point(m),r.guardId,r.guardOrder)){
        const result=trial(m,r,'fill');
        if(!result.posts?.length){
          cancel(m,'原守军已离开，不能确认接替。');
          return;
        }
        Object.assign(p,result.posts[0]);
        finish(m,r,'原守军已离开，'+unit(p.id).type+'沿原接防路线补位');
      }
    }
    function advance(m,intel){
      const r=m.rotation;
      if(!r)return false;
      const p=post(m,r.incomingId),u=unit(p.id),f=point(m);
      const here=near(m,u),now=sim.simTime;
      if(here.cell!==r.cell){r.cell=here.cell;r.lastMove=now;}
      r.overlap=here.overlap;
      const wait=(stage,msg,phase='relieving')=>{
        r.stage=stage;
        change(m,phase,msg);
        return true;
      };
      if(intel?.mode!=='live')return wait('unknown','失去目视，暂停交接，原守军不撤。','unknown');
      if(intel.owner!=='blue')return wait('retake','营地失守，原两队继续入营，重新控制后再换防。','retaking');
      if(intel.contested)return wait('combat','营内正在争夺，两队共同应战，暂不撤军。','contested');
      if(!here.inside||!here.stationed){
        if(now-r.lastMove>=12)return wait('blocked','接防队未能就位，原守军留守，可取消换防。');
        return wait('entering',unit(f.id).type+'继续守营，等'+u.type+'入营站稳后再撤。');
      }
      if(here.overlap==null)return wait('combat','等双方在岗并脱离接敌，原守军不撤。');
      if(here.overlap+1e-9<here.requiredOverlap)return wait('overlap','两队已到位，共同驻守满一秒后检查退路。');
      if(now<r.retryAt)return wait('blocked',r.obstacle);
      const result=trial(m,r,'exchange');
      if(!result.relieved){
        r.attempts=(r.attempts||0)+1;
        r.retryAt=now+2**Math.min(3,r.attempts);
        r.obstacle=result.why||'暂时无法交接，两队继续守营。';
        if(r.attempts===1)notify(m.leader+'部换防暂缓，原守军留守。');
        return wait('blocked',r.obstacle);
      }
      Object.assign(f,result.relieved);Object.assign(p,result.posts[0]);
      m.rotations++;
      m.settling={id:p.id,orderId:p.orderId};
      finish(m,r,u.type+'已接防，'+unit(f.id).type+'退往营外休整');
      change(m,'holding','接防完毕，继续守营。');
      return true;
    }
    function settle(m){
      const pending=m.settling,p=point(m);
      if(!pending)return;
      if(!matches(p,pending.id,pending.orderId)||m.rotation){
        m.settling=null;
        return;
      }
      if(pending.moving){
        const here=near(m,unit(p.id));
        if(here.stationed&&here.inside){
          m.settling=null;
          m.adjustment=unit(p.id).type+'已接防，营内归位完毕';
          note(m,m.adjustment);
        }
        return;
      }
      const res=sim.settleGuard(p.id,p.orderId);
      if(res.post){
        Object.assign(p,res.post);
        pending.moving=true;
        m.adjustment=unit(p.id).type+'已接防，原队离营，向营内收拢';
        note(m,m.adjustment);
      }else if(res.done)m.settling=null;
    }
    return {begin,automatic,cancel,reconcile,advance,settle,view};
  }
  globalThis.MISSION_RELIEF=Object.freeze({create});
})();
