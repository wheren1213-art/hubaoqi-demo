// 持续合围只调原三队。是否目视、能否接近和实战几何都由战场给出。
(function(){
  'use strict';
  const LIFE=45,WAIT=6;
  const elapsed=n=>Math.round(n*100)/100;
  function create({sim,enabled,live,recent,unit,name,commands,available,locked,assigned,queued,
    open,close,stop,change}){
    const fail=feedback=>({status:'FAILED',feedback});
    const prior=id=>[...live.values()].find(m=>m.leaderId===id);
    function choice(leader){
      if(!enabled||sim.result||!leader?.leader||!commands(leader)||!leader.group||
        leader===sim.commander||prior(leader.id))return null;
      const team=sim.units.filter(u=>u.group===leader.group);
      const ids=team.map(u=>u.id);
      // 完成整组移动后仍可能是“已到地点附近”的暂停态。只在三队实到且收到明确新令后允许交接。
      if(ids.length!==3||team.some(u=>!available(u)||u.following||u.charge||u.holdFire||
        queued(u.id)||locked(u.id)||assigned(u.id,ids)))return null;
      const targets=sim.read.ringTargets(leader.id,ids);
      if(!targets.length)return null;
      return {leaderId:leader.id,leader:name(leader),targets,
        members:team.map(u=>({id:u.id,type:u.type,revision:sim.read.orderRevision(u.id)}))};
    }
    const options=()=>sim.units.filter(u=>u.leader).map(choice).filter(Boolean);
    function label(m){
      if(m.phase==='ended')return '已结束';
      if(m.phase==='unknown')return m.ring.seen?'重见目标':'失视停追';
      if(m.phase==='blocked')return '就地警戒';
      if(m.ring.formed)return '三面合围';
      if(m.ring.pressed.length)return '侧翼受压';
      if(m.ring.ready.length===3)return '仍有缺口';
      return m.phase==='engaged'?'围堵接战':'分头就位';
    }
    function role(m,p){
      const a=m.ring;
      if(!a.seen||m.phase==='blocked')return '警戒';
      if(a.pressed.includes(p.id))return '受压';
      if(a.engaged.includes(p.id))return p.role==='ringBow'?'射击':'接战';
      if(a.ready.includes(p.id))return '围堵';
      return p.role==='ringBow'?'射位':p.role==='ringHorse'?'绕侧':'逼近';
    }
    const clone=a=>({...a,bearings:{...a.bearings},ready:a.ready.slice(),engaged:a.engaged.slice(),pressed:a.pressed.slice()});
    function view(m){
      const {last,stamp,until,pausedAt,...data}=m.ring;
      const at=m.phase==='ended'?m.since:sim.simTime;
      return clone({...data,until,remaining:elapsed(Math.max(0,until-at)),
        grace:pausedAt==null?null:elapsed(Math.max(0,pausedAt+WAIT-at))});
    }
    const evidence=a=>'合围累计'+a.held+'秒，向目标出手'+a.onTarget+'次，本部损兵'+Math.round(a.loss)+'。';
    function summary(m){
      const a=view(m);
      return m.leader+'合围'+m.site.name+' · '+label(m)+'。'+m.reason+evidence(a)+'余'+Math.ceil(a.remaining)+'秒。';
    }
    function start(req,src){
      const {who,foeId}=req;
      const leader=unit(who.leaderId);
      if(!commands(leader)||!leader.leader||leader.isRouted)return fail('该将领已无法指挥。');
      if(leader===sim.commander)return fail('合围需要本部三队，手控主将不接受委派。');
      const m=prior(leader.id);
      if(m){
        if(m.ring&&m.site.id===foeId)return {id:m.id,status:'EXECUTED',feedback:summary(m)};
        return fail(name(leader)+'已有'+m.site.name+'任务。请先处理原任务。');
      }
      const plan=choice(leader);
      const target=plan?.targets.find(t=>t.id===foeId);
      if(!plan)return fail('须有同部三支可用分队并亲眼看见敌将。原令、候令和随军不变。');
      if(!target)return fail('本部没有目视该敌将，不能凭残影合围。');
      if(target.why)return fail(target.why);
      const r=sim.orderRing(leader.id,foeId,plan.members.map(p=>p.id));
      if(r.n!==3)return fail(r.why||'原队伍或围位有变，未下令。');
      const ring={foeId,until:sim.simTime+LIFE,stamp:sim.simTime,held:0,first:null,loss:0,
        seen:true,formed:false,ready:[],engaged:[],pressed:[],gap:null,confirmed:false,pausedAt:null};
      const next=open(leader,who.scope,{id:foeId,name:target.name},r.posts,[],src,{ring});
      return {id:next.id,status:'EXECUTED',acceptedIds:r.acceptedIds,foeId,posts:r.posts.map(p=>({...p})),
        feedback:name(leader)+'部三队合围'+target.name+'，最多'+LIFE+'秒。仅在同岸行动，失视停追。'};
    }
    function finish(m,reason,end='superseded',status='failed',code='formation-invalid'){
      sim.endRing(m.site.id,m.posts);
      close(m,reason,end,status,code);
    }
    function operate(req,src){
      if(!enabled)return fail('委派已关闭。');
      if(req.kind==='ring')return start(req,src);
      const find=m=>m.ring&&m.leaderId===req.who.leaderId;
      const m=[...live.values()].find(find);
      if(req.kind==='ringStatus'){
        const last=!m&&recent.find(find);
        return {status:'EXECUTED',feedback:m?summary(m):last?last.leader+'合围'+last.site+'。'+
          last.reason+evidence(last.ring):'该将领没有合围记录。'};
      }
      if(!m)return fail('该将领没有正在执行的合围。');
      const released=stop(m,true);
      close(m,'玩家撤销合围。','superseded','cancelled','player-cancelled');
      return {id:m.id,status:'CANCELLED',acceptedIds:released,feedback:'已取消'+m.leader+'的合围，仍受令的队伍停止。'};
    }
    function sample(m){
      const a=m.ring,now=sim.simTime;
      const p=sim.read.ringState(a.foeId,m.posts);
      if(!p)return null;
      if(a.formed)a.held=elapsed(a.held+Math.max(0,now-a.stamp));
      a.stamp=now;
      for(const key of ['seen','confirmed','replans','strikes','onTarget','damage','hits','loss'])a[key]=p[key];
      a.ready=p.ready||[];a.engaged=p.engaged||[];a.pressed=p.pressed||[];a.bearings=p.bearings||{};
      a.gap=p.gap??null;a.formed=!!p.formed&&!p.why;
      if(a.formed)a.first??=now;
      return p;
    }
    function update(m){
      const a=m.ring,now=sim.simTime;
      const p=sample(m);
      if(!p)return finish(m,'原三队已不齐或另有命令，余队就地警戒。','lost','failed','units-unavailable');
      if(a.confirmed)return finish(m,'已确认击倒'+m.site.name+'本部，结束合围。','done','completed','target-confirmed');
      if(now+1e-9>=a.until)return finish(m,'合围到时，原队就地警戒。','done','completed','duration-elapsed');
      if(!p.seen){
        if(a.pausedAt==null){
          a.pausedAt=now;
          sim.updateRing(a.foeId,m.posts,'wait');
        }
        if(now-a.pausedAt+1e-9>=WAIT)return finish(m,'持续失视，未确认战果，原队就地警戒。','lost','failed','target-lost');
        return change(m,'unknown','本部已失视，停止追击。短时重见原目标才继续。');
      }
      if(p.why)return finish(m,p.why+'原队就地警戒。');
      if(p.due){
        const out=sim.updateRing(a.foeId,m.posts,'adjust');
        if(!out.ok)return finish(m,out.why+'原队就地警戒。','superseded','failed','formation-blocked');
        a.replans++;
        a.pausedAt=null;
      }else if(p.paused)return change(m,'unknown','已重见原目标，等待核实围位。');
      if(a.formed)return change(m,'holding','三队目视且在射程内，已从三面围住目标。');
      if(a.pressed.length)return change(m,'engaged',a.pressed.map(id=>unit(id).type).join('、')+
        '正迎战近身敌军，围线有缺口。');
      if(a.ready.length===3)return change(m,'engaged','三队都在射程内，敌将仍有突围方向。');
      if(a.engaged.length)return change(m,'engaged','已有分队接战，尚未形成合围。');
      change(m,'approach','分头接近目标，途中接敌可能无法封住缺口。');
    }
    return {options,operate,view,clone,summary,label,role,update,sample,finish};
  }
  globalThis.MISSION_RING=Object.freeze({create});
})();
