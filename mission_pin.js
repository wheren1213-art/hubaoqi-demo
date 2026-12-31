// 桥头牵制。授权、在岗时长、实际出手/受击、退路和归位是不同事实。
// 不读敌军表，不制造接敌，不以到期或敌人出现宣称战术成功。
(function(){
  'use strict';
  function create({sim,live,recent,enabled,unit,name,commands,division,open,close,stop,change,blocked,
    notify,continueOrder,queued,stall}){
    const fail=(feedback,rejected=[])=>({status:'FAILED',feedback,rejected});
    const ids=m=>m.posts.map(p=>p.id);
    const same=(m,who)=>who.scope==='unit'?m.scope==='unit'&&ids(m).includes(who.unitIds[0]):who.scope===m.scope;
    const eligible=l=>commands(l)&&!!l.group&&!!l.leader;
    const bridges=()=>sim.read.places().filter(b=>b.kind==='bridge'&&b.name&&!b.hidden);
    const held=(m,id)=>sim.read.bridgeApproach(id,m.site.id);
    const elapsed=t=>Math.round(t*100)/100;
    const after=p=>p.seconds?(p.withdraw?'到期后撤':'到期就地警戒'):'直到撤令';
    const evidence=p=>p.strikes||p.hits?'在岗出手'+p.strikes+'次、受击'+p.hits+'次、损兵'+Math.round(p.loss):'在岗未交手';
    const extra=p=>p.extraSeconds?'其中超时留守'+elapsed(p.extraSeconds)+'秒'+(p.extraStrikes||p.extraHits?
      '，出手'+p.extraStrikes+'次、受击'+p.extraHits+'次、损兵'+Math.round(p.extraLoss):''):'';
    function options(){
      return bridges().length?division.options(1):[];
    }
    function sample(m){
      const p=m.pin;
      if(!p.returning){
        const info=sim.read.bridgeAction(p.reportId);
        if(info)Object.assign(p,info);
      }
    }
    function view(m){
      const p=m.pin;
      return {seconds:p.seconds,withdraw:p.withdraw,served:p.served,completed:!!p.completed,
        remaining:p.seconds?elapsed(Math.max(0,p.seconds-p.served)):null,
        started:p.started,expired:p.expired,returning:p.returning,returned:p.returned,...(p.from?{from:p.from}:{}),
        strikes:p.strikes,hits:p.hits,loss:p.loss,first:p.first,last:p.last,sent:p.sent,after:after(p),
        extraSeconds:p.extraSeconds,extraStrikes:p.cut?p.strikes-p.cut.strikes:0,
        extraHits:p.cut?p.hits-p.cut.hits:0,extraLoss:p.cut?p.loss-p.cut.loss:0};
    }
    function role(m,id){
      const a=held(m,id);
      if(m.pin.returning)return a?.returned?'归位':'回撤';
      if(m.pin.from&&!a?.stationed)return '退守';
      return !a?.stationed?'赴桥':m.phase==='engaged'?'牵制':'待敌';
    }
    function label(m){
      if(m.phase==='ended')return '已结束';
      if(m.waiting)return '等待指示';
      if(m.pin.returning)return '撤回途中';
      if(m.pin.from&&!m.arrived)return '退向本岸';
      if(m.phase==='engaged')return '桥头交战';
      if(m.arrived)return '在岗待敌';
      return m.pin.started==null?'赴桥牵制':'计时暂停';
    }
    function summary(m){
      const p=view(m);
      const current=p.returning?'归位'+p.returned+'/'+m.posts.length+'队':'在岗'+(m.arrived||0)+'/'+m.posts.length+'队';
      const duration=p.seconds?'已守'+Math.floor(p.served)+'/'+p.seconds+'秒，'+p.after:p.after;
      return [m.leader+' · '+m.site.name+' · '+label(m),current,duration,evidence(p),extra(p),m.waiting]
        .filter(Boolean).map(s=>s.replace(/。$/,'')).join('。')+'。';
    }
    function start(req,src){
      const {who,seconds,withdraw}=req,leader=unit(who?.leaderId);
      if(!eligible(leader))return fail('将领已无法指挥。');
      if(!['group','whole','others','unit'].includes(who.scope)||who.scope==='unit'&&who.unitIds?.length!==1||
        leader===sim.commander&&!['others','unit'].includes(who.scope))
        return fail('主将本部只接受手控。可点名其余部队或其中一支分队。');
      if(seconds!=null&&(!Number.isInteger(seconds)||seconds<5||seconds>180)||withdraw&&!seconds)
        return fail('请点明五至一百八十秒的牵制时长。');
      const site=bridges().find(b=>b.name===req.place);
      if(!site)return fail('请指明本图的一座桥。');
      const old=[...live.values()].find(m=>m.leaderId===leader.id);
      if(old){
        if(old.pin&&same(old,who)&&old.site.id===site.id&&old.pin.seconds===seconds&&old.pin.withdraw===withdraw)
          return {id:old.id,status:'EXECUTED',feedback:'保留原牵制，未重置时间。'+summary(old)};
        return fail('该将领已有任务。请先处理原任务，再改派牵制。');
      }
      const {pool,excluded}=division.candidates(leader,who.scope,who.unitIds);
      if(!pool.length)return fail((excluded.map(e=>e.type+e.reason).join('，')||'无可用分队')+'。未派兵。',excluded);
      const r=division.guard(site,pool,true);
      if(!r.posts?.length)return fail(r.why||'桥头没有合法阵位或路线。',excluded);
      for(const u of pool)if(!r.acceptedIds.includes(u.id))excluded.push({id:u.id,type:u.type,reason:'无可用阵位或路径'});
      const pin={seconds,withdraw,sent:r.posts.length,served:0,started:null,expired:null,returning:false,returned:0,
        strikes:0,hits:0,loss:0,first:null,last:null,extraSeconds:0,reportId:r.posts[0].orderId};
      const m=open(leader,who.scope,site,r.posts,excluded,src,{bridge:true,pin});
      const skip=excluded.map(e=>e.type+e.reason).join('，');
      const duration=seconds?'首队到岗后累计'+seconds+'秒，'+after(pin):after(pin);
      return {id:m.id,siteId:site.id,bridge:true,status:excluded.length?'PARTIAL':'EXECUTED',
        posts:m.posts.map(p=>({...p})),acceptedIds:ids(m),plannedIds:pool.map(u=>u.id).concat(excluded.filter(e=>
          !pool.some(u=>u.id===e.id)).map(e=>e.id)),rejected:excluded,
        feedback:m.leader+'派'+m.posts.map(p=>unit(p.id).type).join('、')+'牵制'+site.name+'。'+duration+'。'+(skip?skip+'。':'')};
    }
    function finish(m){
      const p=m.pin,withdraw=p.withdraw&&!p.returning;
      const r=continueOrder(ids(m),()=>sim.endPin(m.site.id,m.posts,withdraw));
      if(r.n!==m.posts.length){
        blocked(m,(r.why||'未能安全收队。')+'可重查退路或撤令。');
        return r;
      }
      m.waiting=null;
      if(withdraw){
        p.returning=true;p.returned=0;m.posts=r.posts;m.arrived=0;
        change(m,'returning',(p.extraSeconds?'退路已通。':'牵制到期。')+'撤回出发地附近。');
      }else{
        const result=p.returning?'已归位'+p.returned+'队。':'到期转入警戒。';
        const report='按令在岗'+p.served+'秒，'+evidence(p)+'。'+(p.extraSeconds?extra(view(m))+'。':'')+result;
        p.completed=true;
        close(m,report,'done','completed',p.returning?'return-confirmed':'duration-elapsed');
        notify(m.leader+' · '+m.site.name+'，'+report);
      }
      return r;
    }
    function update(m){
      const p=m.pin,now=sim.simTime,posted=[];
      const firstContact=p.first==null;
      sample(m);
      if(firstContact&&p.first!=null&&!m.waiting)change(m,'engaged','桥头首次实际交手。');
      let stalled=false;
      for(const q of m.posts){
        const a=held(m,q.id);
        const ready=p.returning?a?.returned:a?.stationed;
        if(ready)posted.push(q.id);
        const fighting=['交战','迎敌','接敌停步'].includes(unit(q.id).state);
        if(ready||fighting||q.cell!==a?.cell||q.lastMove==null)q.lastMove=now;
        q.cell=a?.cell;
        q.stalled=now-q.lastMove>=stall;
        if(q.stalled)stalled=true;
      }
      if(p.returning){
        p.returned=posted.length;
        if(posted.length===m.posts.length)return finish(m);
        if(stalled)return blocked(m,'回撤长时间未推进，请继续牵制以重查退路，或取消。');
        m.waiting=null;
        return change(m,'returning','正在撤回，归位'+p.returned+'/'+m.posts.length+'队。');
      }
      m.arrived=posted.length;
      const duration=p.previous?.some(id=>posted.includes(id))?Math.max(0,now-p.clock):0;
      p.clock=now;p.previous=posted;
      if(p.expired!=null){
        p.extraSeconds=elapsed(p.extraSeconds+duration);
        return; // 退路不足时只等明确重试，不自动在下一帧重新下令
      }
      if(posted.length){
        if(p.started==null){
          p.started=now;
          change(m,'holding','首队到岗，开始累计在岗时间。');
        }
        p.served=elapsed(p.served+duration);
      }
      if(p.from&&!p.gathered&&posted.length===m.posts.length){
        p.gathered=true;
        change(m,'holding','本岸阵位已到'+posted.length+'队，继续守桥。');
      }
      if(p.seconds&&p.served+1e-9>=p.seconds){
        p.expired=now;p.served=p.seconds;
        p.cut={strikes:p.strikes,hits:p.hits,loss:p.loss};
        return finish(m);
      }
      if(stalled)return blocked(m,'有分队长时间未到岗，请下令继续以重查路线，或取消。');
      m.waiting=null;
      if(!posted.length)return change(m,'approach',p.from?'已改令退守，等待本岸分队到岗。':
        p.started==null?'前往本岸桥头，尚未开始计时。':'阵位无人，暂停计时。');
      const count='到岗'+posted.length+'/'+m.posts.length+'队。';
      if(p.last!=null&&now-p.last<3)return change(m,'engaged',count+'正在桥头交手。');
      change(m,'holding',count+'原地待敌，不追过桥。');
    }
    function operate(req,src){
      if(!enabled)return fail('委派已关闭，无法使用桥头牵制。');
      if(req.kind==='pin')return start(req,src);
      const {who,place}=req;
      const includes=leaderId=>!who||who.leaderId===leaderId;
      const matches=[...live.values()].filter(m=>m.pin&&includes(m.leaderId)&&(!place||m.site.name===place)&&
        (who?.scope!=='unit'||ids(m).includes(who.unitIds[0])));
      if(req.kind==='pinStatus'){
        if(matches.length)return {status:'EXECUTED',feedback:matches.map(summary).join('\n')};
        const last=recent.find(m=>m.pin&&includes(m.leaderId)&&(!place||m.site===place)&&
          (who?.scope!=='unit'||m.posts.some(p=>p.id===who.unitIds[0])));
        return {status:'EXECUTED',feedback:last?last.leader+' · '+last.site+'，'+last.reason+
          (last.pin.completed?'':'累计在岗'+last.pin.served+'秒，'+evidence(last.pin)+'。'):'没有符合条件的牵制任务。'};
      }
      if(!who||matches.length!==1)return fail('没找到该将领的牵制任务，原令不变。');
      const m=matches[0];
      if(who.scope!=='group'&&!same(m,who))
        return fail('原牵制的分队范围不同，未改动原令。可点名将领和桥头调整整路。');
      if(req.kind==='cancelPin'){
        const released=stop(m,true);
        close(m,'玩家已撤销牵制。','superseded','cancelled','player-cancelled');
        return {id:m.id,status:'CANCELLED',acceptedIds:released,
          feedback:'已撤销'+m.leader+'的'+m.site.name+'牵制，仍受托的分队停止。'};
      }
      if(!m.waiting)return fail('牵制未受阻，保留原令。');
      const retryExit=m.pin.expired!=null&&!m.pin.returning;
      const stalled=m.posts.filter(q=>q.stalled&&!queued(q.id));
      if(!retryExit&&!stalled.length)return fail('没有可重查路线的受托分队。');
      const r=retryExit?finish(m):sim.retryPin(m.site.id,stalled);
      if(!r.n)return fail(r.why||'原令保留，暂时无法继续。');
      if(!retryExit){
        for(const q of stalled){q.stalled=false;q.lastMove=sim.simTime;}
        m.waiting=null;
        update(m);
      }
      return {id:m.id,status:'EXECUTED',siteId:m.site.id,bridge:true,returning:m.pin.returning,acceptedIds:r.acceptedIds,
        posts:m.posts.filter(q=>r.acceptedIds.includes(q.id)).map(q=>({...q})),
        feedback:'已重查路线。'+(live.has(m.id)?summary(m):m.reason)};
    }
    function defend(leader,scope,bridge,posts,src,from,previousId){
      const pin={seconds:null,withdraw:false,sent:posts.length,served:0,started:null,expired:null,returning:false,
        returned:0,strikes:0,hits:0,loss:0,first:null,last:null,extraSeconds:0,reportId:posts[0].orderId,from};
      const m=open(leader,scope,bridge,posts,[],src,{bridge:true,pin,previousId});
      return {id:m.id,status:'EXECUTED',siteId:bridge.id,bridge:true,returning:true,acceptedIds:ids(m),
        posts:m.posts.map(p=>({...p})),feedback:m.leader+'放弃夺守'+from+'，'+posts.length+'队退守'+bridge.name+'本岸。到岗后守至撤令。'};
    }
    return {update,operate,view,options,role,label,summary,sample,defend};
  }
  globalThis.MISSION_PIN=Object.freeze({create});
})();
