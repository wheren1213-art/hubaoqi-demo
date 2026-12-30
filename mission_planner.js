// 将领任务领域表。只按协调器给出的授权池、已确认的情报和我方状态拆解。
// 这里的完成条件是计划必须声明的后续验收点。占领、到岗与交接由执行时的战场读数裁决。
(function(){
  'use strict';
  const NAMES=Object.freeze({
    preserve:'就地守备',screened:'掩护推进',column:'同渡推进',direct:'直接推进',overwatch:'弓兵援守',
    perimeter:'外围警戒',handoff:'入营接防'
  });
  const GOALS=Object.freeze({secure:'夺守',aid:'增援',rotation:'换防'});
  const AIM=Object.freeze({
    secure:'前队入营且确认归我后继续守备',
    rotation:'共同在岗满一秒并确认退路后交接',
    timed:'全员到位后按军令累计驻守时间',
    capture:'目视确认归我后结束增援',
    withdraw:'支援到玩家撤令或原任务结束'
  });
  const post=(u,role)=>({name:'post',id:u.id,role});
  const watch=condition=>({name:'watch',condition});
  const bow=u=>u.type==='弓兵';
  const members=s=>s.facts.members.filter(u=>s.free.includes(u.id));
  const isReady=u=>u.strength>=.7&&u.morale>=30;
  const safe=s=>s.facts.members.every(u=>!u.manual&&!u.locked&&u.strength>0&&!u.routed);
  const available=(s,u)=>!s.facts.unreachable?.includes(u.id);
  const screen=s=>members(s).filter(bow);
  const method=(id,reason,when,expand)=>({id,reason,when,expand});
  const domain={
    methods:{
      secure:[
        method('preserve','已有受令分队在营，优先保住当前阵位',
          s=>members(s).some(u=>u.inside)||'没有已入营的受令分队',
          ()=>[{name:'front',kind:'present'},{name:'flanks'},watch('secure')]),
        method('column','前队与弓兵原定渡口不同，改由同路近战带队',
          s=>!!s.facts.splitFront||'尚未发现渡口分离',
          ()=>[{name:'front',kind:'column'},{name:'cover'},{name:'flanks'},watch('secure')]),
        method('screened','有可前出的近战分队和弓兵，可分梯次接近',
          s=>!s.facts.splitFront&&!s.facts.arcBlocked&&!!screen(s).length||'缺少同路弓兵或有效射界',
          ()=>[{name:'front',kind:'ready'},{name:'cover'},{name:'flanks'},watch('secure')]),
        method('direct','按可用兵力直接入营，其余分队在外围策应',
          s=>members(s).length>0||'没有获授权的分队',
          ()=>[{name:'front',kind:'any'},{name:'flanks'},watch('secure')])
      ],
      aid:[
        method('overwatch','具备弓兵，优先寻找能覆盖营地的射位',
          s=>!s.facts.arcBlocked&&!!screen(s).length||'缺少可用弓兵或射界',
          s=>[{name:'cover'},{name:'flanks'},watch(s.facts.until)]),
        method('perimeter','按原授权在营外布置警戒，不替守军占营',
          s=>members(s).length>0||'没有可用援军',
          s=>[{name:'flanks',perimeter:true},watch(s.facts.until)])
      ],
      rotation:[
        method('handoff','原守军留营，仅派已获授权的接防队入营',
          s=>s.facts.held&&s.facts.guardValid&&s.free.length===1||'我方驻营、原守军或接防授权尚未确认',
          s=>[post(members(s)[0],'relief'),watch('rotation')])
      ],
      // 保留协调器的稳定次序。多人满足前提时优先营内原队，再考虑兵力足够的近战。
      front:(s,t)=>members(s).map(u=>method('lead/'+u.id,u.type+'负责营内',
        state=>{
          if(!available(state,u))return '战场已退回该队的入营请求';
          if(t.kind==='present'&&!u.inside)return '尚未入营';
          if(t.kind==='column'&&(bow(u)||u.id===state.facts.splitFront))return '需要另一支近战队重新核对过桥路线';
          if(t.kind==='ready'&&bow(u))return '弓兵留作掩护';
          if(t.kind==='ready'&&!isReady(u))return '前队兵力不足七成或士气过低';
          return true;
        },()=>[post(u,'point')])),
      cover:s=>screen(s).map(u=>method('cover/'+u.id,u.type+'负责火力支援',
        ()=>u.strength>=.4||'弓兵不足四成，不承担主动掩护',()=>[post(u,'support')])),
      flanks:[method('remaining','核对余队，保留预备兵力',()=>true,(s,t)=>{
        const rest=members(s);
        return rest.length?rest.map(u=>post(u,!t.perimeter&&!s.facts.arcBlocked&&bow(u)&&u.strength>=.4?'support':'reserve')):
          [{name:'accounted'}];
      })]
    },
    actions:{
      post(s,t){
        const u=members(s).find(a=>a.id===t.id);
        if(!u||u.locked||u.manual||u.routed||u.strength<=0)return {reject:'分队不可用或不在授权内'};
        if(t.role==='point'&&s.facts.point)return {reject:'已经分配占营队'};
        if(t.role==='support'&&!bow(u))return {reject:'该分队不能承担弓兵射位'};
        const set=t.role==='point'?{point:t.id}:t.role==='relief'?{incoming:t.id}:{};
        return {claim:[u.id],set,data:{id:u.id,role:t.role,type:u.type}};
      },
      accounted:s=>s.free.length?{reject:'还有未分工的队伍'}:{},
      watch(s,t){
        if(!Object.hasOwn(AIM,t.condition))return {reject:'缺少可核实的结束条件'};
        return {set:{condition:t.condition},data:{condition:t.condition,expect:AIM[t.condition]}};
      }
    },
    complete(s){
      if(s.free.length||!s.facts.condition||!safe(s))return '授权、分工或结束条件不完整';
      if(s.facts.goal==='secure'&&!s.facts.point)return '缺占营队';
      if(s.facts.goal==='rotation'&&!s.facts.incoming)return '缺接防队';
      if(s.facts.goal==='aid'&&(s.facts.point||s.facts.incoming))return '援军不得替受援方使用营内阵位';
      return true;
    }
  };
  // 一将两路。先各给一队，余力才作掩护。只从本次候选池消耗资源。
  // 两座营、两座桥和一桥一营共用同一个分解。实际阵位和路径仍由战场决定。
  const splitNames={remain:'留守已有阵位',cohesive:'同渡夺营，余队守桥',paired:'两路各设前队',shared:'按现有兵力分守'};
  const splitSteps=mode=>s=>[
    {name:'lead',lane:0,mode},{name:'lead',lane:1,mode},
    ...s.facts.members.slice(2).map((_,i)=>({name:'extra',lane:i%2})),{name:'verify'}
  ];
  const splitDomain={
    methods:{
      split:[
        method('remain','已在目标营内或桥头驻下的分队优先留在原处',
          s=>members(s).some(u=>u.here>=0)||'没有已经到位的分队',splitSteps('remain')),
        method('cohesive','有一组近战和弓兵预计经过不同渡口，改用同渡组合夺营',
          s=>members(s).some(u=>isReady(u)&&u.sameRoute===true)&&
            members(s).some(u=>isReady(u)&&u.sameRoute===false)||'没有需要调整且能同渡的前队',
          splitSteps('cohesive')),
        method('paired','每路留一支状态良好的近战部队，弓兵优先掩护第一路',
          s=>members(s).filter(u=>!bow(u)&&isReady(u)).length>=2||'不足两支可前出的近战分队',splitSteps('paired')),
        method('shared','兵种不足以分别配置近战前队，仍为每处留下受令者',
          s=>members(s).length>=2||'两处至少各需一队',splitSteps('shared'))
      ],
      lead(s,t){
        const bridge=s.facts.sites[t.lane].kind==='bridge';
        const rank=u=>u.here===t.lane?0:bow(u)?5:!isReady(u)?4:
          u.type===(bridge?'枪兵':'骑兵')?1:2;
        return members(s).filter(u=>t.mode==='remain'?u.here<0||u.here===t.lane:
          t.mode==='cohesive'?!bow(u)&&isReady(u)&&(t.lane===1||u.sameRoute===true):
          t.mode!=='paired'||!bow(u)&&isReady(u))
          .sort((a,b)=>rank(a)-rank(b)||a.distance[t.lane]-b.distance[t.lane]||a.id.localeCompare(b.id))
          .map(u=>method('lead/'+u.id,u.here===t.lane?'已在目标处':'在授权内按兵种和行军距离选择',
            ()=>true,()=>[{name:'assign',id:u.id,lane:t.lane,front:true}]));
      },
      extra(s,t){
        const u=members(s)[0];
        if(!u)return [];
        const lane=u.here>=0?u.here:t.lane;
        return [method('additional/'+u.id,'按现有阵位或目标顺序布置剩余分队',()=>true,
          ()=>[{name:'assign',id:u.id,lane}])];
      }
    },
    actions:{
      assign(s,t){
        const u=members(s).find(m=>m.id===t.id),site=s.facts.sites[t.lane];
        if(!u||!site||!safe(s))return {reject:'授权或目标无效'};
        const role=site.kind==='bridge'?(bow(u)?'bridgeBow':'bridge'):t.front?'point':bow(u)?'support':'reserve';
        return {claim:[u.id],set:{['lane'+t.lane]:true},data:{id:u.id,type:u.type,role,lane:t.lane,site:site.name}};
      },
      verify(s){
        if(s.free.length||!s.facts.lane0||!s.facts.lane1)return {reject:'还有一路缺员或有人未分配'};
        return {set:{verify:true},data:{expect:'两路各自核实守桥到岗或占领驻营，互不调兵'}};
      }
    },
    complete:s=>!!s.facts.verify&&safe(s)&&s.free.length===0||'未完成分守授权核对'
  };
  function proposeSplit(input){
    const {members,sites}=input;
    if(!Array.isArray(sites)||sites.length!==2||sites[0].id===sites[1].id||
       sites.some(s=>!['bridge','camp'].includes(s.kind)))return {ok:false,reason:'需两个不同的桥头或营地'};
    const result=HTN.solve(splitDomain,{name:'split'},{members,sites},members.map(u=>u.id));
    const method=result.path[0]?.method||'';
    return {...result,goal:'split',method,title:splitNames[method]||'未分兵',purpose:'两路分守',
      roles:result.actions.filter(a=>a.name==='assign').map(a=>a.data),
      expect:result.actions.find(a=>a.name==='verify')?.data?.expect||''};
  }
  function propose(input){
    if(input.goal==='split')return proposeSplit(input);
    const {goal,members,held,guardValid,until,unreachable,arcBlocked,splitFront}=input;
    const facts={goal,members,held,guardValid,until,unreachable,arcBlocked,splitFront};
    const result=HTN.solve(domain,{name:goal},facts,members.map(u=>u.id));
    const method=result.path[0]?.method||'';
    const roles=result.actions.filter(a=>a.name==='post').map(a=>a.data);
    return {...result,goal,roles,method,title:NAMES[method]||'无可行分工',purpose:GOALS[goal]||goal,
      expect:result.actions.find(a=>a.name==='watch')?.data?.expect||''};
  }
  function mode(search,enabled){
    if(!enabled)return 'fixed';
    const requested=/(?:^|[?&])planner=([^&]*)/.exec(search||'')?.[1];
    return requested==='shadow'||requested==='htn'?requested:'fixed';
  }
  globalThis.MISSION_PLANNER=Object.freeze({propose,mode});
})();
