// 将领持续任务，归 c 层。一个目标只占用真正受令的分队。
// 玩家意图、授权池、当前分工与订单引用同寿命。只按仿真步推进，读快照无副作用。
(function(){
  'use strict';
  const ROLE={point:'占营',support:'支援',reserve:'预备',recover:'休整',relief:'接防',watch:'警戒'};
  const PHASE={
    approach:'向营地推进',engaged:'接敌',contested:'争夺中',capturing:'占领中',
    handing:'接防中',holding:'持续守备',unknown:'待核实',blocked:'等待指示',
    retaking:'重新夺取',relieving:'换防中',ended:'已结束'
  };
  const CHECK=0.25, STALL=12;
  function create({sim,enabled,record,claim,locked,assigned,queued,continueOrder,notify,splitUnits}){
    const live=new Map(),recent=[],creationRows=new WeakMap(),executedResults=new WeakSet();
    const ordinary=m=>!m.split&&!m.bridge&&!m.via&&!m.pin&&!m.ring;
    const contact=u=>!!u&&['交战','迎敌','接敌停步'].includes(u.state);
    // 原队恢复只依据同一任务、同一岗位的仍有效授权。读快照、自动复核、手动继续共用。
    // 玩家点名下达全新命令另走原入口，这里不会用“继续”顶掉已排好的命令。
    function resumeBarrier(m,p){
      const u=p&&unit(p.id);
      if(!p||!available(u)||!commands(unit(m.leaderId))||live.get(m.id)!==m||
        !sim.read.postActive(p.id,p.orderId)||sim.result)return 'order-changed';
      if(queued(p.id))return 'queued';
      if(locked(p.id)||u.following||u.order==='FOLLOW'||u.charge||m.rotation)return 'busy';
      if(contact(u))return 'contact';
      if(ordinary(m)&&approach(u,m.site)?.onCrossing)return 'crossing';
      if(ordinary(m)&&m.recovery?.reasonCode==='recapture-no-route'){
        const intel=sim.siteIntel(m.site.id);
        if(intel?.mode!=='live')return 'intel-unconfirmed';
        if(intel.owner==='blue')return 'owned';
      }
      return null;
    }
    const barrierText={
      'order-changed':'原占营队已改令或失能，未派新队。',queued:'占营队另有候令。请先处理队列，再继续任务。',
      busy:'原队已有其他行动，保留原令。',contact:'正与敌军接战，暂不重签路线。',
      crossing:'占营队正在过河，暂不重签路线。','intel-unconfirmed':'失守情报需要重新目视确认。',
      owned:'已确认营地归我方，无须重夺。'
    };
    function clearWait(m){
      m.waiting=null;
      // 只清掉这次阻碍，保留整项任务的尝试次数和上次部署依据。
      if(m.recovery)Object.assign(m.recovery,{stage:'idle',reasonCode:null,nextRetryAt:null,unitId:null,orderId:null});
    }
    function recoveryView(m){
      const r=m.recovery||{},p=point(m),ended=m.phase==='ended';
      const stage=ended?'ended':r.stage||'idle';
      const actions=ended?[]:['cancel'];
      const barrier=!ended&&m.waiting&&p?resumeBarrier(m,p):null;
      if(!ended&&m.waiting&&commands(unit(m.leaderId))&&!sim.result){
        if(p&&!barrier)actions.unshift('resume');
        if(m.scope!=='unit'&&!m.rotation){
          const candidates=sim.units.filter(u=>u.group===m.group&&available(u)&&!queued(u.id)&&!locked(u.id)&&
            !u.following&&!u.charge&&(m.scope!=='others'||u.id!==m.leaderId));
          if(!p&&candidates.length)actions.unshift('takeover');
          if(candidates.some(u=>!ids(m).includes(u.id)))actions.unshift('return');
        }
      }
      return {policy:'same-unit-once',limit:1,attempts:r.attempts||0,stage,reasonCode:r.reasonCode||null,
        barrier,barrierReason:barrierText[barrier]||'',
        nextRetryAt:stage==='waiting'?r.nextRetryAt:null,lastAttemptAt:r.lastAttemptAt??null,
        lastDeploymentId:r.lastDeploymentId||null,unitId:stage==='idle'?(p?.id??null):(r.unitId??p?.id??null),
        orderId:stage==='idle'?(p?.orderId??null):(r.orderId??p?.orderId??null),actions};
    }
    const recoveryState=m=>m.recovery??={stage:'idle',attempts:0};
    function runtime(m){
      const blocked=m.rotation?.stage==='blocked';
      const status=m.runtimeEnd?.status||(blocked?'blocked':null)||({holding:'holding',station:'holding',blocked:'blocked',unknown:'unknown'})[m.phase]||'running';
      const reasonCode=m.runtimeEnd?.reasonCode||(blocked?'relief-blocked':null)||({holding:'holding',station:'holding',blocked:'task-blocked',unknown:'intel-unconfirmed'})[m.phase]||'in-progress';
      return {status,terminal:!!m.runtimeEnd,reasonCode,reason:m.reason,updatedAt:m.task.updatedAt??m.task.createdAt,finishedAt:m.runtimeEnd?.finishedAt??null};
    }
    const finishRuntime=(m,status,reasonCode)=>{m.runtimeEnd={status,reasonCode,finishedAt:sim.simTime};};
    const kindOf=m=>m.ring?'ring':m.pin?(m.pin.from?'fallback':'pin'):
      m.split?(m.bridge?'split-bridge':'split'):m.via?'via':'secure';
    const assignmentRefs=posts=>(posts||[]).map(p=>({unitId:p.id,orderId:p.orderId,role:p.role}));
    const copyDeployment=d=>({...d,acceptedAssignments:d.acceptedAssignments.map(p=>({...p})),relievedAssignments:d.relievedAssignments.map(p=>({...p}))});
    const copyExecution=e=>e&&({...e,runtime:{...e.runtime},
      initialAssignments:e.initialAssignments.map(p=>({...p})),...(e.recovery?{recovery:{...e.recovery,actions:e.recovery.actions.slice()}}:{}),originDecision:e.originDecision&&{...e.originDecision},assignments:e.assignments.map(p=>({...p})),
      ...(e.deployments?{deployments:e.deployments.map(copyDeployment)}:{})});
    function execution(m,kind){
      const active=m.phase!=='ended'&&!['done','lost','superseded'].includes(m.task.phase);
      return {schemaVersion:1,instanceId:m.id,taskId:m.task.id,kind,runtime:runtime(m),
        ...(m.split?{splitId:m.split.id,lane:m.lane+1}:{}),
        ...(kind==='aid'?{parentInstanceId:m.missionId}:{}),
        ...(m.previousId?{previousInstanceId:m.previousId}:{}),
        initialAssignments:m.initialAssignments.map(p=>({...p})),
        originDecision:m.originDecision?{...m.originDecision}:null,taskPhase:m.task.phase,
        ...(kind==='secure'&&ordinary(m)?{recovery:recoveryView(m)}:{}),
        ...(kind!=='aid'||m.deploymentCount?{deploymentCount:m.deploymentCount||0,deployments:(m.deployments||[]).map(copyDeployment)}:{}),
        stage:m.phase,updatedAt:m.task.updatedAt??m.task.createdAt,active,reason:m.reason,
        assignments:m.posts.map(p=>({unitId:p.id,orderId:p.orderId,role:p.role,
          active:active&&sim.read.postActive(p.id,p.orderId)}))};
    }
    let seq=0,nextCheck=0;
    const unit=id=>sim.units.find(u=>u.id===id);
    const available=u=>!!u&&u!==sim.commander&&u.hp>0&&!u.isRouted;
    const commands=u=>!!u&&u.hp>0&&u.leader?.alive!==false;
    const approach=(u,s)=>u?sim.read.siteApproach(u.id,s.id):null;
    const inSite=(u,s)=>approach(u,s)?.inside===true;
    const name=u=>u.leader?.name||u.person||u.name.split('部')[0];
    const point=m=>m.posts.find(p=>p.role==='point');
    const ids=m=>m.posts.map(p=>p.id);
    const fail=(feedback,rejected=[])=>({status:'FAILED',feedback,rejected});
    const copyPosts=m=>m.posts.map(p=>({...p,type:unit(p.id)?.type,label:
        m.ring?encircle.role(m,p):
      m.pin?pressure.role(m,p.id):
      m.via?.items.some(i=>i.id===p.id&&i.on)?'渡桥':
      way.pending(m,p.id)?'赴桥':
      m.bridge?(sim.read.bridgeApproach(p.id,m.site.id)?.stationed?(p.role==='bridgeBow'?'援射':'守桥'):'赴桥'):
      p.role==='point'&&m.held?(inSite(unit(p.id),m.site)?'守营':'赴营'):ROLE[p.role]}));
    const label=m=>m.ring?encircle.label(m):m.pin?pressure.label(m):m.bridge&&m.phase==='approach'?'向桥头推进':PHASE[m.phase];
    const adjustment=m=>m.marchWait||m.adjustment||'';
    const inaccessible=who=>who?.scope==='unit'?'指定分队无法受令，不会改派别队。':'没有可用的分队。';
    function note(m,reason){
      if(m.reason===reason)return;
      m.reason=reason;
      m.events.push({at:sim.simTime,phase:m.phase,reason});
      if(m.events.length>12)m.events.shift();
    }
    function change(m,phase,reason){
      if(m.phase!==phase){m.phase=phase;m.since=sim.simTime;}
      note(m,reason);
      m.task.phase=({engaged:'engaged',contested:'engaged',holding:'holding',relieving:'holding',blocked:'paused',unknown:'paused'})[phase]||'moving';
      m.task.updatedAt=sim.simTime;
    }
    function view(m){
      return {id:m.id,taskId:m.task.id,execution:execution(m,kindOf(m)),leaderId:m.leaderId,leader:m.leader,group:m.group,siteId:m.site.id,
        site:m.site.name,intent:m.ring?'持续合围':m.pin?'桥头牵制':m.bridge?'驻守桥头':m.via?'经桥夺守':'夺取并守住',delegation:m.scope,phase:m.phase,label:label(m),
        ...(m.split?{split:division.view(m),bridge:!!m.bridge,arrived:m.arrived||0}:{}),
        ...(m.pin?{pin:pressure.view(m),bridge:true,arrived:m.arrived||0}:{}),
        ...(m.ring?{ring:encircle.view(m)}:{}),
        ...(m.via?{via:way.view(m)}:{}),
        reason:m.reason,started:m.started,since:m.since,progress:m.progress,retakes:m.retakes,
        replacements:m.replacements,limit:m.scope==='unit'||m.bridge||m.ring?0:1,loss:m.loss,posts:copyPosts(m),
        rotation:relief.view(m),handover:relief.handover(m),rotations:m.rotations,aid:aid.inbound(m),adjustment:adjustment(m),waiting:!!m.waiting,
        excluded:m.excluded.map(x=>({...x})),events:m.events.map(e=>({...e}))};
    }
    function summary(m){
      if(m.ring)return encircle.summary(m);
      if(m.pin)return pressure.summary(m);
      const posts=copyPosts(m).map(p=>p.type+p.label).join('，');
      const ignored=m.excluded.map(x=>x.type+x.reason).join('，');
      const pct=m.progress==null?'':' '+Math.floor(100*m.progress)+'%';
      const policy=m.bridge?'本路守桥，不跨路换兵':m.scope==='unit'?(m.split?'本路单队执行':'点名执行，不换兵'):m.replacements?'已用一次补位':
        m.loss?'前队损兵'+m.loss+'成可换防':'不自动换防';
      const helpers=aid.inbound(m).map(a=>a.who+'部增援到位'+a.arrived+'/'+a.count).join('，');
      const lane=division.view(m);
      const peer=lane&&!lane.otherLive?lane.other+'未在执行。'+lane.otherReason:'';
      return [m.leader+' · '+m.site.name+' · '+label(m)+pct,m.via&&way.view(m).label,posts,helpers,m.reason,adjustment(m),policy,ignored,peer]
        .filter(Boolean).map(x=>x.replace(/。$/,'')).join('。')+'。';
    }
    function close(m,reason,end='superseded',status='ended',code='task-ended'){
      if(m.pin)pressure.sample(m);
      if(m.via)way.watch(m);
      aid.endParent(m,!!sim.result);
      if(m.split)m.split.lanes[m.lane].reason=reason;
      live.delete(m.id);
      m.phase='ended';m.since=sim.simTime;m.progress=null;m.rotation=null;m.marchWait='';
      note(m,reason);
      m.task.phase=end;m.task.updatedAt=sim.simTime;
      finishRuntime(m,status,code);
      recent.unshift(view(m));if(recent.length>8)recent.pop();
    }
    function release(out,why){
      aid.release(out);
      for(const m of live.values()){
        const lost=m.posts.filter(p=>out.includes(p.id));
        if(!lost.length)continue;
        for(const p of lost)m.excluded.push({id:p.id,type:unit(p.id)?.type,reason:'已另受令'});
        m.posts=m.posts.filter(p=>!out.includes(p.id));
        if(m.ring){
          m.task.units=ids(m);
          encircle.finish(m,'分队已改派，合围解除，其余原队就地警戒。','superseded','superseded','orders-reassigned');
          continue;
        }
        if(m.via)way.watch(m);
        if(!m.posts.length){close(m,why,'superseded','superseded','orders-reassigned');continue;}
        m.task.units=ids(m);
        if(lost.some(p=>p.role==='point')){
          clearWait(m);m.progress=null;
          change(m,'blocked','占营队已撤出，核查剩余授权。');
        }
      }
    }
    // 在仿真检查之间也可能发生领军和撤令。只核对授权，不在这里下达补位或变更战果。
    function reconcile(m){
      // 将领阵亡的同一帧，战场会撤回部曲并清掉旧阵位。先识别失去指挥，
      // 只停仍持原阵位凭证的分队，不能把撤退或已改派的分队拉回。
      if(!commands(unit(m.leaderId))){
        const peer=division.view(m);
        stop(m,true);
        close(m,'将领已失去指挥资格。','lost','failed','commander-unavailable');
        if(!peer?.otherLive)notify(m.leader+'无法继续指挥，'+(peer?'分守':m.site.name)+'任务结束。');
        return;
      }
      const taken=m.posts.filter(p=>available(unit(p.id))&&!sim.read.postActive(p.id,p.orderId));
      if(taken.length)release(taken.map(p=>p.id),'已由其他军令接管');
    }
    // 分层规划只提出候选。协调器握有授权池，并在每次试算前核对人员、分工和任务边界。
    // 旁观模式不向战场多询问一次路线，不额外签发任何命令。
    const planningMode=MISSION_PLANNER.mode(globalThis.location?.search,enabled);
    const decisions=[];
    function bindCreation(result,instance,kind){
      if(!instance?.task||!instance.posts?.length)return;
      // 原始分工在受理时冻结。经桥、两路分守分别绑定自己的回执，纯执行动作不造规划记录。
      instance.initialAssignments=assignmentRefs(instance.posts);
      const row=creationRows.get(result);
      if(!row)return;
      row.binding={instanceId:instance.id,taskId:instance.task.id,kind};
      instance.originDecision={decisionId:row.id,mode:row.mode,source:row.source,at:row.at};
    }
    let decisionSeq=0;
    const planning=()=>({mode:planningMode,decisions:JSON.parse(JSON.stringify(decisions))});
    function coordinate(site,list,deployment,request){
      const execute=(actors,d)=>{const result=sim.groupAssign(actors,null,null,'MOVE',{captureSiteId:site.id,deployment:d});
        executedResults.add(result);return result;};
      const tracked=request&&['secure','aid'].includes(request.goal);
      if(planningMode==='fixed'||!request){
        const result=execute(list,deployment);
        if(tracked){
          const row={id:++decisionSeq,at:sim.simTime,goal:request.goal,siteId:site.id,site:site.name,
            group:list[0].group,eligible:list.map(u=>u.id),fixedFront:request.goal==='secure'?list[0].id:null,
            attempts:[],mode:'fixed',source:'fixed',binding:null,acceptedAssignments:[],
            ...(deployment.viaId?{viaId:deployment.viaId}:{}),
            accepted:(result.posts||[]).map(p=>({id:p.id,role:p.role,type:unit(p.id)?.type})),why:result.why||''};
          row.acceptedAssignments=(result.posts||[]).map(p=>({unitId:p.id,orderId:p.orderId,role:p.role}));
          decisions.unshift(row);if(decisions.length>24)decisions.pop();creationRows.set(result,row);
        }
        return result;
      }
      const {goal,scope,until}=request,rotation=deployment.rotation;
      const intel=sim.siteIntel(site.id);
      const blocked=u=>goal==='aid'?assigned(u.id)||locked(u.id)||u.following||u.charge||!!(u.order&&u.order!=='DEFEND'):
        deployment.viaId?assigned(u.id)||locked(u.id)||queued(u.id)||u.following||u.charge||!!(u.order&&u.order!=='DEFEND'):
        goal==='secure'&&!['unit','whole'].includes(scope)&&(locked(u.id)||aid.owns(u.id));
      const facts={goal,until,held:intel?.mode==='live'&&intel.owner==='blue',
        guardValid:!!rotation&&sim.read.postActive(rotation.guardId,rotation.guardOrder)&&
          inSite(unit(rotation.guardId),site),unreachable:[],arcBlocked:false,
        members:list.map(u=>({id:u.id,type:u.type,strength:u.hp/Math.max(1,u.maxHp),morale:u.morale,
          routed:!!u.isRouted,manual:u===sim.commander,inside:inSite(u,site),locked:!!blocked(u)}))};
      const approved=new Map(list.map(u=>[u.id,u]));
      const expected=goal==='rotation'?['relief']:goal==='aid'?['support','reserve']:['point','support','reserve'];
      function valid(plan){
        if(!plan?.ok||plan.goal!==goal||!Array.isArray(plan.roles)||plan.roles.length!==list.length||!plan.expect)return false;
        const allowed={secure:['preserve','screened','column','direct'],aid:['overwatch','perimeter'],rotation:['handoff']};
        if(!allowed[goal]?.includes(plan.method))return false;
        const seen=new Set();
        for(const p of plan.roles){
          const u=approved.get(p?.id);
          if(!u||seen.has(u.id)||!expected.includes(p.role)||(p.role==='support'&&u.type!=='弓兵'))return false;
          seen.add(u.id);
        }
        if(['screened','column','overwatch'].includes(plan.method)&&!plan.roles.some(p=>p.role==='support'))return false;
        if(plan.method==='column'&&(!facts.splitFront||plan.roles.some(p=>p.role==='point'&&p.id===facts.splitFront)))return false;
        if(goal==='secure'&&facts.members.some(u=>u.inside)&&
           !plan.roles.some(p=>p.role==='point'&&inSite(approved.get(p.id),site)))return false;
        return plan.roles.filter(p=>p.role==='point').length===(goal==='secure'?1:0);
      }
      const row={id:++decisionSeq,at:sim.simTime,goal,siteId:site.id,site:site.name,group:list[0].group,
        mode:planningMode,binding:null,acceptedAssignments:[],
        ...(deployment.viaId?{viaId:deployment.viaId}:{}),
        eligible:list.map(u=>u.id),fixedFront:goal==='secure'?list[0].id:null,attempts:[]};
      const versions=deployment.viaId&&list.map(u=>sim.read.orderRevision(u.id));
      function receipt(result,source){
        row.source=source;
        row.acceptedAssignments=(result.posts||[]).map(p=>({unitId:p.id,orderId:p.orderId,role:p.role}));
        row.accepted=(result.posts||[]).map(p=>({id:p.id,role:p.role,type:unit(p.id)?.type}));
        row.why=result.why||'';
        decisions.unshift(row);
        if(decisions.length>24)decisions.pop();
        creationRows.set(result,row);
        return result;
      }
      const authorized=()=>list.every((u,i)=>unit(u.id)===u&&available(u)&&!blocked(u)&&
        (!versions||versions[i]===sim.read.orderRevision(u.id)));
      const deny=()=>receipt({n:0,why:'分队授权已变，未签发新令。'},'veto');
      for(let turn=0;turn<2;turn++){
        let plan;
        try{plan=MISSION_PLANNER.propose(facts)||{};}
        catch(err){
          row.attempts.push({ok:false,why:'规划器异常，使用原分工。',detail:String(err?.message||err).slice(0,120)});
          break;
        }
        const ok=valid(plan);
        const attempt={ok,method:plan.method,title:plan.title,purpose:plan.purpose,roles:plan.roles,
          nodes:plan.nodes,path:plan.path,trace:plan.trace,expect:plan.expect,
          why:plan.reason||(!ok?'未通过授权与分工复核':'')};
        row.attempts.push(attempt);
        if(planningMode==='shadow'||!ok)break;
        if(!authorized())return deny();
        const pointId=plan.roles.find(p=>p.role==='point')?.id;
        // 方法中的角色先后只表达依赖关系。保留既有选位顺序，避免弓兵与预备队互换落点。
        // d 层依 pointId 指定前队，其余阵位仍按本局稳定顺序分配。
        const supportIds=plan.roles.filter(p=>p.role==='support').map(p=>p.id);
        const together=['screened','column'].includes(plan.method);
        const adapted={...deployment,pointId,supportIds,together,requireSupport:together||plan.method==='overwatch'};
        const result=execute(list,adapted);
        if(result.n||result.acceptedIds?.length||result.posts?.length||!result.issue)
          return receipt(result,'htn');
        attempt.why=result.why;
        attempt.failedAt=result.issue;
        // 只有战场明确退回整笔，且没有任何受理者时，才按退回原因改选一次。
        if(result.issue==='point')facts.unreachable.push(pointId);
        else if(result.issue==='arc')facts.arcBlocked=true;
        else if(result.issue==='crossing')facts.splitFront=pointId;
        else break;
      }
      if(!authorized())return deny();
      return receipt(execute(list,deployment),planningMode==='shadow'?'fixed':'fallback');
    }
    // 先按既有规则建立基线顺序。交战、寻路、占领计时与防区回位全归战场执行器。
    function deploy(site,pool,opts={},request=null,trace=null){
      const rank=u=>inSite(u,site)?0:u.type==='枪兵'?1:u.type==='弓兵'?3:2;
      const dist=u=>approach(u,site)?.distance??Infinity;
      const list=pool.slice().sort((a,b)=>rank(a)-rank(b)||dist(a)-dist(b)||a.id.localeCompare(b.id));
      const deployment={supportIds:list.filter(u=>u.type==='弓兵').map(u=>u.id),...opts};
      const result=coordinate(site,list,deployment,request);
      if(trace&&executedResults.has(result)){
        const m=trace.m;
        let row=creationRows.get(result);
        if(!row){
          row={id:++decisionSeq,at:sim.simTime,mode:planningMode,source:'fixed',goal:trace.operation,
            siteId:site.id,site:site.name,attempts:[],binding:null};
          decisions.unshift(row);if(decisions.length>24)decisions.pop();
        }
        const acceptedAssignments=assignmentRefs(result.posts),relievedAssignments=assignmentRefs(result.relieved?[result.relieved]:[]);
        // 战报沿用首次决策的展示字段。新撤回令单列，不把离岗的原守军算入新阵位。
        const display=p=>({id:p.unitId,role:p.role,type:unit(p.unitId)?.type});
        row.operation=trace.operation;
        row.group=m.group;
        row.eligible??=list.map(u=>u.id);
        row.acceptedAssignments=acceptedAssignments.map(p=>({...p}));
        row.accepted=acceptedAssignments.map(display);
        row.relieved=relievedAssignments.map(display);
        row.why=result.why||'';
        const count=acceptedAssignments.length+relievedAssignments.length;
        const deploymentId='D'+row.id;
        row.deploymentId=deploymentId;
        if(count)row.binding={instanceId:m.id,taskId:m.task.id,kind:kindOf(m)};
        const entry={deploymentId,decisionId:row.id,instanceId:m.id,taskId:m.task.id,operation:trace.operation,
          at:sim.simTime,mode:planningMode,source:row.source,outcome:count?(result.failed?'partial':'accepted'):'rejected',
          reason:result.why||'',acceptedAssignments,relievedAssignments};
        row.outcome=entry.outcome;
        m.deploymentCount=(m.deploymentCount||0)+1;
        (m.deployments??=[]).push(entry);if(m.deployments.length>16)m.deployments.shift();
      }
      const accepted=(result.acceptedIds||[]).map(unit);
      if(accepted.length){
        sim.setRush(accepted,false,true);
        sim.setHoldFire(accepted,null);
      }
      return result;
    }
    const relief=MISSION_RELIEF.create({sim,unit,available,point,deploy,notify,change,note,queued,continueOrder,
      checkRoute:(m,id)=>way.access(m,id,'rotate')});
    const aid=MISSION_AID.create({sim,unit,commands,name,live,record,deploy,notify,queued,continueOrder,execution,copyExecution,bindCreation,finishRuntime,
      busy:id=>locked(id)||assigned(id)||[...live.values()].some(m=>ids(m).includes(id))});
    const reserve=MISSION_RESERVE.create({sim,live,enabled,unit,aid});
    function stop(m,silent=false){
      const us=m.posts.filter(p=>sim.read.postActive(p.id,p.orderId)).map(p=>unit(p.id)).filter(available);
      const out=us.map(u=>u.id);
      if(us.length)continueOrder(out,()=>sim.stopUnits(us,silent));
      return out;
    }
    function open(leader,scope,site,posts,excluded,src,extra={},receipt=null){
      const id='M'+(++seq);
      const task=record(id,posts.map(p=>p.id),site,src,extra.ring?'ATTACK':extra.bridge?'DEFEND':'CAPTURE');
      const m={id,leaderId:leader.id,leader:name(leader),group:leader.group,scope,...extra,
        task,site,posts,excluded:excluded.slice(),started:sim.simTime,events:[],progress:null,
        replacements:0,retakes:0,rotations:0,rotation:null,handover:null,
        held:false,lastMove:sim.simTime,lastCell:null,loss:scope==='unit'||extra.bridge||extra.ring?0:5};
      bindCreation(receipt,m,kindOf(m));
      live.set(id,m);
      update(m);
      return m;
    }
    const division=MISSION_SPLIT.create({sim,live,enabled,unit,name,commands,available,locked,assigned,queued,
      deploy,splitUnits,planningMode,open,close,stop,change,blocked,summary,stall:STALL,
      recordPlan:row=>{decisions.unshift({...row,id:++decisionSeq});if(decisions.length>24)decisions.pop();}});
    const pressure=MISSION_PIN.create({sim,live,recent,enabled,unit,name,commands,division,open,close,stop,
      change,blocked,notify,continueOrder,queued,stall:STALL});
    const way=MISSION_VIA.create({sim,live,enabled,unit,commands,division,deploy,open,summary,queued,close,defend:pressure.defend});
    const encircle=MISSION_RING.create({sim,enabled,live,recent,unit,name,commands,available,locked,assigned,
      queued,open,close,stop,change});
    // 拟令只读这一刻“将领夺守”会考虑的分队。手写的点名/全员改派仍走 start 的原权限。
    function secureCrew(who,leader){
      const group=sim.units.filter(u=>u.group&&u.group===leader.group);
      const planned=who.scope==='unit'?group.filter(u=>who.unitIds.includes(u.id)):
        group.filter(u=>who.scope!=='others'||u!==leader);
      const excluded=[],pool=[];
      for(const u of planned){
        const reason=u===sim.commander?'仅可手控':u.hp<=0?'已阵亡':u.isRouted?'溃退中':
          !['unit','whole'].includes(who.scope)&&(locked(u.id)||aid.owns(u.id))?'另有点名、增援或排队任务':'';
        if(reason)excluded.push({id:u.id,type:u.type,reason});
        else pool.push(u);
      }
      return {planned,excluded,pool};
    }
    function secureOptions(){
      if(sim.result)return [];
      const rows=[];
      for(const leader of sim.units){
        if(!leader.leader||!commands(leader)||[...live.values()].some(m=>m.leaderId===leader.id))continue;
        const scope=leader===sim.commander?'others':'group';
        const {planned,pool}=secureCrew({scope},leader);
        if(!pool.length)continue;
        rows.push({leaderId:leader.id,scope,total:planned.length,posts:pool.map(u=>({
          id:u.id,type:u.type,revision:sim.read.orderRevision(u.id),following:!!u.following,charging:!!u.charge
        }))});
      }
      return rows;
    }
    function start(who,site,src){
      const leader=unit(who.leaderId);
      if(!commands(leader))return fail('将领已无法指挥，不能受托。');
      for(const old of live.values())if(old.leaderId===leader.id)reconcile(old);
      if(leader===sim.commander&&!['others','unit'].includes(who.scope))
        return fail('主将本部只接受手动操作。可指定兵种，或说“'+name(leader)+'部其余部队夺守'+site.name+'”。');
      const prior=[...live.values()].find(m=>m.leaderId===leader.id);
      if(prior){
        if(prior.split)return fail(name(leader)+'正在分守。请先撤销原分守，再改派整部。');
        if(prior.ring)return fail(name(leader)+'正在合围'+prior.site.name+'，请先处理原任务。');
        if(prior.pin)return fail(name(leader)+'正在牵制'+prior.site.name+'，请先处理原任务。');
        if(prior.via)return fail('正在经'+prior.via.name+'夺守'+prior.site.name+'，请先处理原迂回任务。');
        if(prior.site.id===site.id&&prior.scope===who.scope&&
           (who.scope!=='unit'||who.unitIds.includes(point(prior)?.id)))
          return {status:'EXECUTED',feedback:'此令仍在执行。'+summary(prior),id:prior.id};
        return fail(name(leader)+'正在夺守'+prior.site.name+'。可单调分队，或先取消原任务再改目标。');
      }
      const {planned,excluded,pool}=secureCrew(who,leader);
      if(!pool.length)return fail(excluded.length?excluded.map(x=>x.type+x.reason).join('，')+'。':inaccessible(who),excluded);
      if(!enabled){
        // 兼容模式只占一次。正常行军到位会由原执行器就地驻守。
        const r=sim.groupAssign(pool,null,null,'MOVE',{captureSiteId:site.id});
        if(!r.acceptedIds?.length)return fail(r.why||'无法占领该营地。');
        record(null,r.acceptedIds,site,src);
        return {status:r.acceptedIds.length===planned.length?'EXECUTED':'PARTIAL',
          acceptedIds:r.acceptedIds,plannedIds:planned.map(u=>u.id),rejected:excluded,
          feedback:'委派已关闭，按普通占领执行。到位后就地守备，不自动重夺。'};
      }
      const r=deploy(site,pool,{},{goal:'secure',scope:who.scope});
      if(!r.posts?.length)return fail((r.why||'没有合法的营内落点。')+'未派出部队。',
        [...excluded,...pool.map(u=>({id:u.id,reason:r.why||'无法到达'}))]);
      for(const u of pool)if(!r.acceptedIds.includes(u.id))
        excluded.push({id:u.id,type:u.type,reason:'无可用支援位'});
      const m=open(leader,who.scope,site,r.posts,excluded,src,{},r),id=m.id;
      const roles=copyPosts(m).map(p=>p.type[0]+p.label).join('，');
      const skip=excluded.map(p=>p.type+p.reason).join('，');
      return {id,acceptedIds:ids(m),plannedIds:planned.map(u=>u.id),posts:copyPosts(m),rejected:excluded,
        status:excluded.length?'PARTIAL':'EXECUTED',feedback:m.leader+'夺守'+site.name+'。'+roles+'。'+(skip?skip+'。':'')};
    }
    function blocked(m,why,cause='task-blocked'){
      if(m.waiting===why)return;
      m.waiting=why;m.progress=null;
      if(ordinary(m)){
        const r=recoveryState(m),p=point(m),eligible=['stalled','recapture-no-route'].includes(cause);
        if(p)m.lastCell=approach(unit(p.id),m.site)?.cell;
        r.reasonCode=cause;r.unitId=p?.id??null;r.orderId=p?.orderId??null;
        r.stage=eligible?(r.attempts?'awaiting-player':'waiting'):'awaiting-player';
        r.nextRetryAt=r.stage==='waiting'?sim.simTime+2:null;
      }
      change(m,'blocked',why);
      notify(m.leader+' · '+m.site.name+'，'+why);
    }
    function recover(m){
      if(!ordinary(m))return;
      const r=m.recovery;if(r?.stage!=='waiting'||sim.simTime<r.nextRetryAt)return;
      r.nextRetryAt=null;r.stage='awaiting-player';
      const p=point(m);
      if(!p||p.id!==r.unitId||p.orderId!==r.orderId||resumeBarrier(m,p))return;
      const u=unit(p.id);
      const count=m.deploymentCount||0;
      const result=continueOrder([u.id],()=>deploy(m.site,[u],way.redeploy(m,u.id),null,{m,operation:'recover'}));
      if((m.deploymentCount||0)>count){
        r.attempts=1;r.lastAttemptAt=sim.simTime;r.lastDeploymentId=m.deployments.at(-1).deploymentId;
      }
      if(!result.posts?.length){notify(m.leader+'部'+m.site.name+'恢复未受理，保留原令，等待指示。');return;}
      Object.assign(p,result.posts[0]);r.unitId=p.id;r.orderId=p.orderId;r.stage='observing';
      m.waiting=null;m.lastMove=sim.simTime;m.lastCell=approach(u,m.site)?.cell;
      notify(m.leader+'部'+m.site.name+'已受令沿原目标重试。');
    }
    function replace(m){
      m.awaitQueue=null;
      if(!m.loss||m.replacements>=1)return blocked(m,'自动换兵受限，请点名接替占营或撤令。','replacement-limit');
      const candidates=m.posts.filter(p=>available(unit(p.id))&&!queued(p.id))
        .sort((a,b)=>Number(b.role==='reserve')-Number(a.role==='reserve'));
      for(const p of candidates){
        if(m.via&&approach(unit(p.id),m.site)?.onCrossing)continue;
        const r=deploy(m.site,[unit(p.id)],way.redeploy(m,p.id),null,{m,operation:'replace'});
        if(!r.posts?.length)continue;
        Object.assign(p,r.posts[0]);
        m.replacements++;m.lastMove=sim.simTime;m.lastCell=null;
        m.adjustment=unit(p.id).type+'接替占营';
        note(m,m.adjustment);
        notify(m.leader+'部'+m.adjustment+'，已用一次补位。');
        return;
      }
      if(m.via&&candidates.some(p=>approach(unit(p.id),m.site)?.onCrossing)){
        m.marchWait='替补正在过桥，到岸后再查补位';
        return change(m,'approach',m.marchWait);
      }
      if(m.posts.some(p=>queued(p.id))){
        m.awaitQueue=ids(m).filter(queued);
        return blocked(m,'留出候令分队，暂无可用替补。撤销队列后将重新核查。','queued-units');
      }
      blocked(m,'没有可达营内的替补，请调整军令。','no-replacement-route');
    }
    function handOver(m,front,manual=false){
      if(!m.loss||m.replacements||inSite(front,m.site)||
         front.hp>front.maxHp*(10-m.loss)/10)return false;
      const reserve=m.posts.find(p=>p.role==='reserve');
      const fresh=reserve&&unit(reserve.id);
      if(!available(fresh)||fresh.hp<fresh.maxHp*.7)return false;
      if(queued(front.id)||queued(fresh.id)){
        m.marchWait='换防涉及候令分队，保留原分工';
        return false;
      }
      // 渡口上不交叉调兵。双方到岸后如仍有接敌和换防授权，重新按当前军令核验。
      const from=approach(front,m.site),to=approach(fresh,m.site);
      if(way.pending(m,front.id)||way.pending(m,fresh.id)){
        m.marchWait='尚未通过指定渡口，保留原分工';
        return false;
      }
      if(from?.onCrossing||to?.onCrossing){
        m.marchWait='正在过河，到岸后再查换防条件';
        return false;
      }
      if(!relief.canTry(m,'march',manual))return false;
      const r=deploy(m.site,[fresh],{relieveId:front.id,...way.redeploy(m,fresh.id)},null,{m,operation:'march-handover'});
      if(!r.relieved){
        relief.refused(m,'march',point(m),reserve,r.why,manual);
        return false;
      }
      m.handover=null;m.marchWait='';
      Object.assign(point(m),r.relieved);
      Object.assign(reserve,r.posts[0]);
      m.replacements++;m.lastMove=sim.simTime;m.lastCell=null;
      m.adjustment=front.type+'损兵'+m.loss+'成，退回休整，'+fresh.type+'接替';
      if(!manual)notify(m.leader+'部'+m.adjustment+'。');
      note(m,m.adjustment);
      return true;
    }
    function update(m){
      // 领军键等战场入口也能接走友军。检查执行器签发的标记，不能把改派者重新叫回。
      reconcile(m);
      if(!live.has(m.id))return;
      m.marchWait='';
      const lost=m.posts.filter(p=>!available(unit(p.id)));
      if(lost.length){
        for(const p of lost){
          const u=unit(p.id);
          m.excluded.push({id:p.id,type:u?.type,reason:u?.isRouted?'溃退中':'已阵亡'});
        }
        if(lost.some(p=>p.role==='point')){clearWait(m);m.progress=null;}
        m.posts=m.posts.filter(p=>available(unit(p.id)));
        if(!m.posts.length){
          close(m,'受托分队均已失能。','lost','failed','units-unavailable');
          notify(m.leader+'的'+m.site.name+'任务已中止，原分队均已失能。');
          return;
        }
        m.task.units=ids(m);
      }
      if(m.ring)return encircle.update(m);
      if(m.pin)return pressure.update(m);
      if(m.bridge)return division.update(m);
      if(m.via)way.watch(m);
      relief.reconcile(m);
      if(m.awaitQueue&&(point(m)||!m.waiting||m.awaitQueue.some(id=>!queued(id)))){
        m.awaitQueue=null;
        clearWait(m);
      }
      // 堵路时不重发指令，原路线自行恢复就撤下停滞提示。缺人等待必须有玩家授权。
      if(m.waiting){
        const current=unit(point(m)?.id);
        if(!current)return;
        const position=approach(current,m.site);
        const intel=position?.inside&&sim.siteIntel(m.site.id);
        const working=intel?.mode==='live'&&(intel.owner==='blue'||intel.contested||intel.captureSide==='blue');
        if(position?.cell===m.lastCell&&!working&&!contact(current)){
          recover(m);
          if(m.waiting)return;
        }else clearWait(m);
      }
      if(!point(m))replace(m);
      const front=unit(point(m)?.id);
      if(!front)return;
      const intel=sim.siteIntel(m.site.id),known=intel?.mode==='live';
      m.progress=known&&intel.captureSide==='blue'?intel.progress:null;
      const fighting=m.posts.some(p=>contact(unit(p.id)));
      if(!m.rotation&&contact(front)&&!m.held&&!(known&&intel.owner==='blue')&&handOver(m,front))return;
      const cell=approach(front,m.site)?.cell;
      if(ordinary(m)&&m.recovery?.stage==='observing'&&(cell!==m.lastCell||contact(front)||
        known&&inSite(front,m.site)&&(intel.owner==='blue'||intel.contested||m.progress!=null)))clearWait(m);
      if(cell!==m.lastCell||fighting||m.progress!=null){
        m.lastCell=cell;m.lastMove=sim.simTime;
      }
      if(known&&intel.owner==='blue'){
        m.task.secured=true;
        if(!m.held)notify(m.leader+'确认'+m.site.name+'归我军，'+(inSite(front,m.site)?'转入守备。':'正在接防。'));
        m.held=true;
      }else if(known&&m.held){
        m.held=false;m.retakes++;
        // 只有本营真实失守才重新下发一次。已在赶回或仍在营内时沿用原动作。
        if(!inSite(front,m.site)&&!front.path.length&&!fighting){
          const r=continueOrder([front.id],()=>deploy(m.site,[front],way.redeploy(m,front.id),null,{m,operation:'recapture'}));
          if(!r.posts?.length)return blocked(m,'失守后无回营路线，请改令。','recapture-no-route');
          Object.assign(point(m),r.posts[0]);
        }
        m.lastMove=sim.simTime;
        notify(m.leader+'确认'+m.site.name+'失守，原部队重新夺取。');
      }
      if(relief.advance(m,intel))return;
      if(known&&m.held&&inSite(front,m.site)&&relief.automatic(m,front))return;
      relief.settle(m);
      if(known&&intel.contested)return change(m,'contested','双方在营内交战，占领暂停。');
      if(m.held&&!known)return change(m,'unknown','营地已失去目视，暂不判断归属。');
      if(m.held&&inSite(front,m.site))return change(m,'holding','留守原营，失守后由原部队再夺。');
      if(fighting)return change(m,'engaged','交战结束后沿原路线继续。');
      if(m.progress!=null)return change(m,'capturing','营内有我军，等候确认归属。');
      if(sim.simTime-m.lastMove>=STALL)return blocked(m,'占营队长时间未推进，可下令继续或取消。','stalled');
      if(m.held)return change(m,'handing','已归我军，等待占营队进驻。');
      if(m.retakes)return change(m,'retaking','原任务仍有效，继续向营内推进。');
      change(m,'approach',known?'正在靠近营内落点。':'到场后核实营地情报。');
    }
    function operate(req,src){
      if(['aid','aidStatus','cancelAid','resumeAid'].includes(req.kind)){
        if(!enabled)return fail('委派已关闭，无法使用任务增援。');
        if(req.kind==='aidStatus')return aid.operate(req);
        for(const old of live.values())reconcile(old);
        return req.kind==='aid'?aid.start(req,src):aid.operate(req);
      }
      const reading=req.kind==='status'||req.kind==='splitStatus'||req.kind==='pinStatus'||req.kind==='ringStatus';
      if(!reading)for(const old of live.values())reconcile(old);
      if(['ring','ringStatus','cancelRing'].includes(req.kind))return encircle.operate(req,src);
      if(req.kind==='split')return division.start(req,src);
      if(req.kind==='via')return way.start(req,src);
      if(req.kind==='fallBackVia')return way.abort(req,src);
      if(['pin','pinStatus','cancelPin','resumePin'].includes(req.kind))return pressure.operate(req,src);
      const splitOnly=['splitStatus','cancelSplit','resumeSplit'].includes(req.kind);
      const campOnly=['threshold','rotate','resumeRotation','cancelRotation','takeOver','return'].includes(req.kind);
      let matches=[...live.values()].filter(m=>(!req.instanceId||m.id===req.instanceId)&&(!req.splitId||m.split?.id===req.splitId)
        &&(!req.who||req.who.leaderId===m.leaderId)
        &&(!req.place||req.place===m.site.name)&&(!splitOnly||m.split)&&(!campOnly||!m.bridge&&!m.ring));
      if(reading){
        if(matches.length)return {status:'EXECUTED',feedback:matches.map(summary).join('\n')};
        const last=recent.find(m=>(!req.who||m.leaderId===req.who.leaderId)&&(!req.place||req.place===m.site)&&(!splitOnly||m.split));
        if(splitOnly&&!last)return {status:'EXECUTED',feedback:'没有符合条件的分守任务。'};
        return {status:'EXECUTED',feedback:last?last.leader+' · '+last.site+'，'+last.reason:'没有符合条件的夺守任务。'};
      }
      if(req.who?.scope==='others'&&matches.some(m=>m.split&&m.split.scope!=='others'))
        return fail('原分守包括将领本部。请点明原将领和目标，未改动两路军令。');
      if(req.kind==='cancelSplit'){
        if(!req.who||matches.some(m=>m.split!==matches[0].split))return fail('请点明要撤销分守的将领。');
        return division.cancel(matches);
      }
      if(req.kind==='resumeSplit')req={...req,kind:'resume'};
      // 双营只从原授权反查分队，不按任务先后来猜。说了营地则始终按原话核对。
      if(matches.length>1&&!req.place&&req.who?.scope==='unit'&&
        ['return','takeOver','rotate'].includes(req.kind)&&matches.every(m=>m.split))
        matches=matches.filter(m=>m.split.lanes[m.lane].authorized.includes(req.who.unitIds[0]));
      if(matches.length!==1)return fail(matches.length?'有多项任务，请指定将领和营地。':'没有可操作的夺守任务。');
      const m=matches[0];
      if(m.ring&&req.kind!=='cancel')return fail('合围由本部目视维持。只能撤销或明确改派分队。');
      if(m.pin&&['resume','cancel'].includes(req.kind))
        return pressure.operate({...req,kind:req.kind==='resume'?'resumePin':'cancelPin'},src);
      if(req.who?.scope==='others'&&['cancel','resumeRotation','cancelRotation','threshold'].includes(req.kind)&&ids(m).includes(m.leaderId))
        return fail('本任务包含将领本部。请点明原任务，未改动军令。');
      if(m.bridge&&req.kind==='resume'){
        if(req.who?.scope==='unit'&&(m.posts.length!==1||!ids(m).includes(req.who.unitIds[0])))
          return fail('继续守桥需与原受托范围相符。');
        return division.resume(m);
      }
      if(m.via&&['return','takeOver','rotate'].includes(req.kind)){
        const id=req.who?.unitIds?.[0],reason=way.access(m,id,req.kind);
        if(reason)return fail(reason);
        if(!ids(m).includes(id)&&(assigned(id)||locked(id)||queued(id)||unit(id)?.following||unit(id)?.charge))
          return fail('该队另有军令，不能调回。');
      }
      if(m.split&&['return','takeOver','rotate'].includes(req.kind)){
        const id=req.who?.unitIds?.[0];
        if(!m.split.lanes[m.lane].authorized.includes(id)||
           !ids(m).includes(id)&&(assigned(id)||locked(id)||unit(id)?.following||unit(id)?.charge))
          return fail('该队未获本路授权或另有军令，不能从别处调入。');
      }
      if(req.kind==='resumeRotation'){
        const pending=m.rotation||relief.handover(m);
        if(!pending||req.who.scope==='unit'&&
          (req.who.unitIds.length!==1||req.who.unitIds[0]!==pending.incomingId))
          return fail('请指定原换防任务或正在接防的分队，未调动其他部队。');
        if(m.rotation)return relief.resume(m);
        if(!pending.actions.includes('resumeRotation'))
          return fail(pending.barrierReason||'自动换防尚在复核，保留原令。');
        const front=unit(pending.guardId),march=pending.kind==='march';
        const accepted=march?handOver(m,front,true):relief.automatic(m,front,true);
        if(!accepted)return fail(m.marchWait||'原换防条件已变，保留原令。');
        const parts=[{act:'DEFEND',missionId:m.id,ids:[pending.incomingId]}];
        if(march)parts.push({act:'RETREAT',missionId:m.id,ids:[pending.guardId]});
        for(const part of parts)part.posts=m.posts.filter(p=>part.ids.includes(p.id)).map(p=>({...p}));
        return {id:m.id,parts,status:'EXECUTED',acceptedIds:parts.flatMap(p=>p.ids),
          feedback:m.leader+'部'+(march?m.adjustment+'。':m.reason)};
      }
      if(req.kind==='cancelRotation'){
        if(!m.rotation)return fail('没有正在进行的驻营换防，夺守任务不变。');
        if(req.who.scope==='unit'&&!req.who.unitIds.includes(m.rotation.incomingId))
          return fail('该队并非正在入营的接防队。');
        const guard=unit(m.rotation.guardId);
        const pause=m.rotation.automatic||!!(m.loss&&!m.replacements&&guard?.hp>0&&
          guard.hp<=guard.maxHp*(10-m.loss)/10);
        const out=relief.cancel(m,pause?'已撤销并暂停自动换防。':'已撤销本次换防。');
        if(out.status==='CANCELLED'){
          if(pause)m.loss=0;
          update(m);
        }
        return out;
      }
      if(req.kind==='rotate'||(req.kind==='takeOver'&&point(m)&&m.held)){
        const out=relief.begin(m,unit(req.who.unitIds[0]));
        return {...out,posts:copyPosts(m),siteId:m.site.id};
      }
      if(req.kind==='threshold'){
        if(m.scope==='unit'||req.who.scope==='unit')return fail('点名分队不自动换防。');
        if(m.replacements)return fail('本次任务已用完一次补位。');
        if(m.loss!==req.loss){
          if(m.rotation?.automatic){
            const out=relief.cancel(m,'换防授权已变更。');
            if(out.status!=='CANCELLED')return out;
          }
          m.handover=null;m.marchWait='';
        }
        m.loss=req.loss;
        if(m.waiting&&!point(m)&&m.loss)clearWait(m);
        if(m.phase==='relieving'&&!m.rotation)update(m);
        return {id:m.id,status:'EXECUTED',feedback:m.leader+'部'+(m.loss?'前队损兵'+m.loss+'成可换防，限一次。':'关闭自动换防。')};
      }
      if(req.kind==='cancel'){
        if(req.who?.scope==='unit'&&(m.scope!=='unit'||!ids(m).includes(req.who.unitIds[0])))
          return fail('如需单独调离一队，请点名该队下达“停止”。');
        const released=stop(m);
        close(m,'玩家已撤令。','superseded','cancelled','player-cancelled');
        return {id:m.id,status:'CANCELLED',acceptedIds:released,
          feedback:'已取消'+m.leader+'的'+m.site.name+'任务，仍受托的分队停止。'};
      }
      if(req.kind==='takeOver'){
        const u=unit(req.who.unitIds[0]);
        if(m.rotation)return fail('接防队正在补位，请勿重复下令。');
        if(!m.waiting||point(m))return fail('当前仍有占营队，未重复派兵。');
        if(m.scope==='unit'||!available(u)||u.group!==m.group)return fail('该队不在可接替范围内。');
        const r=deploy(m.site,[u],way.redeploy(m,u.id),null,{m,operation:'takeover'});
        if(!r.posts?.length)return fail(r.why||'暂时没有接替路线，保留原令。');
        const post=m.posts.find(p=>p.id===u.id);
        if(post)Object.assign(post,r.posts[0]);
        else {claim([u.id]);m.posts.push(r.posts[0]);m.task.units=ids(m);}
        m.excluded=m.excluded.filter(x=>x.id!==u.id);
        m.adjustment='点名'+u.type+'接替占营';clearWait(m);m.lastMove=sim.simTime;
        update(m);
        return {id:m.id,status:'EXECUTED',acceptedIds:[u.id],posts:copyPosts(m),
          feedback:u.name+'已受令接替'+m.site.name+'占营。'};
      }
      if(req.kind==='return'){
        const u=unit(req.who.unitIds[0]);
        if(m.rotation)return fail('正在换防，请在交接结束后再归建。');
        if(m.scope==='unit'||!available(u)||u.group!==m.group||ids(m).includes(u.id))
          return fail('该分队无法归建，或已在任务中。');
        const r=deploy(m.site,[u],{reinforceOnly:!!point(m),reserved:m.posts,
          ...(m.via?{...way.redeploy(m,u.id),routeGuard:point(m)}:{})});
        if(!r.posts?.length)return fail(r.why||'归建受阻，保留原令。');
        claim([u.id]);
        m.posts.push(r.posts[0]);m.task.units=ids(m);
        if(m.via)m.via.items.find(i=>i.id===u.id).active=true;
        m.excluded=m.excluded.filter(x=>x.id!==u.id);
        if(r.posts[0].role==='point'){clearWait(m);m.lastMove=sim.simTime;}
        update(m);
        return {id:m.id,status:'EXECUTED',acceptedIds:[u.id],posts:copyPosts(m),
          feedback:u.name+'已受令归建'+m.leader+'的'+m.site.name+'任务，担任'+ROLE[r.posts[0].role]+'。'};
      }
      if(req.kind==='resume'){
        if(!m.waiting)return fail('任务未暂停，无须重复下令。');
        const f=point(m);
        if(!f)return fail('缺少占营队，请点名接替占营或归建。');
        if(req.who?.scope==='unit'&&!req.who.unitIds.includes(f.id)||
            req.who?.scope==='others'&&f.id===m.leaderId)
          return fail('指定范围不含当前占营队，保留原分工。');
        const denied=resumeBarrier(m,f);
        if(denied)return fail(barrierText[denied]);
        const u=unit(f.id);
        const count=m.deploymentCount||0;
        const r=deploy(m.site,[u],way.redeploy(m,u.id),null,{m,operation:'resume'});
        if(ordinary(m)&&(m.deploymentCount||0)>count){const state=recoveryState(m);
          state.lastAttemptAt=sim.simTime;state.lastDeploymentId=m.deployments.at(-1).deploymentId;}
        if(!r.posts?.length)return fail(r.why||'路线仍受阻。');
        Object.assign(f,r.posts[0]);m.waiting=null;m.lastMove=sim.simTime;
        if(ordinary(m)){const state=recoveryState(m);state.stage='observing';state.nextRetryAt=null;state.unitId=f.id;state.orderId=f.orderId;}
        update(m);
        return {id:m.id,acceptedIds:[u.id],status:'EXECUTED',
          feedback:u.name+'已受令继续'+m.site.name+'占营。'};
      }
      return fail('未识别任务操作。');
    }
    return {
      start,operate,release,enabled,planning,secureOptions,
      splitOptions:division.options,splitPreview:division.preview,
      pinOptions:pressure.options,ringOptions:encircle.options,
      viaOptions:way.options,viaPreview:way.preview,
      reinforcements:aid.read,aidHistory:aid.history,aidOptions:aid.options,
      reserveOptions:reserve.options,reserveAdvice:reserve.advice,campGuard:reserve.campGuard,
      tick(){
        if(!live.size)return;
        const due=sim.simTime+1e-9>=nextCheck;
        if(due)nextCheck=sim.simTime+CHECK;
        for(const m of live.values()){
          if(due||m.pin||m.ring)update(m);
          else if(m.via)way.watch(m);
        }
        aid.tick();
      },
      endBattle(){
        for(const m of live.values()){
          if(m.ring&&encircle.sample(m)?.confirmed)close(m,'已确认击倒'+m.site.name+'本部，战斗结束。','done','completed','target-confirmed');
          else close(m,'战斗已结束。','superseded','ended','battle-ended');
        }
      },
      activeMember(taskId,id){
        const m=live.get(taskId);
        return m?m.posts.some(p=>p.id===id&&sim.read.postActive(id,p.orderId)):aid.owns(id,taskId);
      },
      read(){return [...live.values()].map(view);},
      history(){return recent.map(m=>({...m,...(m.execution?{execution:copyExecution(m.execution)}:{}),...(m.split?{split:{...m.split}}:{}),
        ...(m.pin?{pin:{...m.pin}}:{}),
        ...(m.ring?{ring:encircle.clone(m.ring)}:{}),
        ...(m.via?{via:way.clone(m.via)}:{}),
        aid:m.aid.map(a=>({...a})),rotation:m.rotation&&{...m.rotation},posts:m.posts.map(p=>({...p})),
        events:m.events.map(e=>({...e})),excluded:m.excluded.map(e=>({...e}))}));}
    };
  }
  globalThis.MISSION=Object.freeze({create});
})();
