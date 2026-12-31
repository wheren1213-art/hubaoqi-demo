/* 军令簿：卡片仅供查阅。示例只填字，须另按「下令」才能执行。 */
(() => {
  'use strict';
  if(typeof document==='undefined'||!document.documentElement||!document.body||
     typeof location==='undefined'||typeof URLSearchParams==='undefined'||globalThis.HBQ_STUDY)return;
  const d=document,S=globalThis.SIM,C=globalThis.CMD;
  if(!S||!C?.missions||new URLSearchParams(location.search).get('hud')==='0'||d.getElementById('missionBook'))return;
  const people=(S.groupsOf?.('blue')||[]).map(g=>S.units.find(u=>u.id===g.leaderUnit))
    .filter(u=>u?.leader?.name);
  if(!S.hasNamedGenerals?.()||!people.length||!S.sites?.length)return;
  const hero=(people.find(u=>u.leader.name==='张飞'&&u!==S.commander)||people.find(u=>u!==S.commander)||people[0]).id;
  const site=(S.sites.find(s=>s.name==='东哨营'||s.name==='西营')||S.sites[0]).name;
  const fractions=['三','四','五','六','七'];
  const activeLead=u=>u.hp>0&&u.leader.alive!==false;
  const el=(parent,tag,cls,text)=>{
    const node=d.createElement(tag);
    if(cls)node.className=cls;
    if(text)node.textContent=text;
    if(tag==='button')node.type='button';
    parent.appendChild(node);
    return node;
  };
  const book=el(d.body,'aside','mission-book');book.id='missionBook';book.hidden=true;
  book.setAttribute('aria-label','将领军令簿');
  const header=el(book,'header','mb-head');
  el(header,'b','','军令簿');
  const caption=el(header,'span','','点选拟令 · 下令执行');
  const alert=el(header,'button','mb-alert');alert.hidden=true;
  function jumpCard(task,subtask){
    if(tab.id!=='tasks')selectPage('tasks');
    const card=subtask&&Array.from(pages.querySelectorAll('[data-subtask]')).find(n=>n.dataset.subtask===subtask)||
      Array.from(pages.querySelectorAll('[data-task]')).find(n=>n.dataset.task===task);
    if(!card)return;
    pages.scrollTop+=card.getBoundingClientRect().top-pages.getBoundingClientRect().top;
    if(onDesktop()){
      card.tabIndex=-1;
      card.focus({preventScroll:true});
    }else pages.focus({preventScroll:true});
  }
  alert.addEventListener('click',()=>jumpCard(alert.dataset.task,alert.dataset.subtask));
  const close=el(header,'button','mb-close','×');close.setAttribute('aria-label','关闭军令簿');
  const nav=el(book,'div','mb-nav');
  nav.setAttribute('role','tablist');nav.setAttribute('aria-label','军令分类');
  const tabs=[['tasks','任务'],['queues','队列'],['record','战报']].map(([id,title])=>{
    const button=el(nav,'button','mb-tab',title);
    button.id='mb-tab-'+id;button.dataset.page=id;
    button.setAttribute('role','tab');button.setAttribute('aria-controls','mb-page-'+id);
    button.addEventListener('click',()=>selectPage(id));
    return {id,title,button};
  });
  // 桌面任务定位只滚动原卡，不选部队、不移动相机、不改正在编辑的命令。
  const locate=el(book,'nav','mb-locate');
  locate.hidden=true;
  locate.setAttribute('aria-label','定位正在执行的任务');
  let locateKey='';
  function locateRows(tasks,aids,escorts){
    if(!onDesktop()||S.result||tab.id!=='tasks'){locate.hidden=true;return;}
    const phase={approach:'行军',engaged:'接敌',contested:'争夺',capturing:'占营',handing:'接防',
      holding:'驻守',unknown:'待核',blocked:'受阻',retaking:'再夺',relieving:'换防'};
    const rows=tasks.map(m=>({task:m.id,name:m.leader+'·'+m.site,
      state:awaitingRelief(m)?'复查':m.waiting?'待令':m.via?.alert?'受阻':phase[m.phase]||m.label,
      urgent:!!(m.waiting||m.phase==='contested'||m.via?.alert||ringUrgent(m)||awaitingRelief(m))}));
    for(const a of aids){
      const urgent=a.posts.some(p=>p.stalled);
      rows.push({task:a.missionId,sub:a.id,name:a.leader+'援'+a.site,state:urgent?'受阻':a.arrived+'/'+a.posts.length,urgent});
    }
    for(const e of escorts){
      const urgent=e.members.some(p=>p.action==='blocked');
      rows.push({sub:e.id,name:e.who+'护'+e.target,state:urgent?'受阻':e.count+'队',urgent});
    }
    locate.hidden=rows.length<2;
    if(locate.hidden)return;
    const key=JSON.stringify(rows);
    if(key===locateKey)return;
    const last=locate.contains(d.activeElement)?d.activeElement.dataset.jump:null;
    locateKey=key;
    locate.replaceChildren();
    // 多于三条时使用原生列表。每个选项绑定实例号，同名部队复领任务时沿用当前卡。
    if(rows.length>3){
      const keys=rows.map(r=>[r.sub||r.task,(r.urgent?'待处理 · ':'')+r.name+'　'+r.state]);
      const title='定位任务 · '+rows.length+' 项';
      const list=choice(locate,'mb-find','定位任务',[['',title],...keys],'');
      list.addEventListener('change',()=>{
        const r=rows.find(row=>(row.sub||row.task)===list.value);
        if(r)jumpCard(r.task,r.sub);
        list.value='';
      });
      return;
    }
    for(const row of rows){
      const b=el(locate,'button','mb-hop'+(row.urgent?' is-urgent':''));
      b.dataset.jump=row.sub||row.task;
      b.title='定位 '+row.name+' · '+row.state;
      b.setAttribute('aria-label',b.title);
      el(b,'span','',row.name);el(b,'b','',row.state);
      b.addEventListener('click',()=>jumpCard(row.task,row.sub));
      if(last===b.dataset.jump)b.focus({preventScroll:true});
    }
  }
  // 桌面低兵力条。固定选中的受令人，兵力排名变化不替玩家换队。
  // 点击只能生成点名草稿。撤退走近处依托点，撤回本营另作长途寻路。
  const weak=globalThis.HBQ_COURT?.strengthWatch?el(book,'div','mb-weak'):null;
  if(weak){
    weak.hidden=true;
    el(weak,'b','mb-weak-count','兵少');
    const select=el(weak,'select','mb-weak-unit');
    select.setAttribute('aria-label','查阅低兵力部队');
    select.addEventListener('change',()=>refresh());
    for(const [label,order] of [['就近撤退','撤退'],['撤回本营','撤回本营']]){
      const b=el(weak,'button','mb-weak-draft',label);
      b.dataset.order=order;
      b.addEventListener('click',()=>{
        const id=select.value,r=withdrawal(id);
        if(!r?.ok||r.key!==b.dataset.authorized){refresh();return;}
        const msg=(r.duty?'将离开「'+r.duty+'」岗位。':'将替换本队当前行动。')+
          (order==='撤退'?'就近找依托点。':'向本营撤退。')+'按下令确认。';
        fill(r.name+order,()=>withdrawal(id)?.key===r.key,'withdraw',msg);
      });
    }
  }
  function withdrawal(id){
    if(!weak||S.result||!onDesktop())return;
    const u=units(id),r=globalThis.HBQ_COURT.strengthWatch().find(w=>w.id===id);
    if(!u||!r||r.status)return;
    const leader=people.find(a=>a.group===u.group);
    const duty=C.duties()[id]||'',rev=S.read.orderRevision(id);
    const reason=u===S.commander?'主将本部，鼠标直控':
      !leader||!activeLead(leader)||r.name!==leader.leader.name+'部'+u.type||
      S.units.filter(v=>v.group===u.group&&v.type===u.type).length!==1?'请核对编制':
      rev==null?'暂不可调':queueOf(C.queues(),id)?'有候令，先查队列':
      C.missions().some(m=>m.rotation&&m.posts.some(p=>p.id===id))?'换防中，先查任务':'';
    return {...r,duty,reason,ok:!reason,key:reason?'':JSON.stringify([id,rev,r.name,duty,S.commander?.id])};
  }
  function weakRows(rows){
    if(!weak)return;
    weak.hidden=!rows.length;
    if(weak.hidden){weak.querySelector('select').replaceChildren();return;}
    const select=weak.querySelector('select'),ids=new Set(rows.map(w=>w.id)),last=select.value;
    for(const opt of Array.from(select.options))if(!ids.has(opt.value))opt.remove();
    for(const row of rows){
      let opt=Array.from(select.options).find(o=>o.value===row.id);
      if(!opt){opt=el(select,'option');opt.value=row.id;}
      set(opt,row.name+' '+row.pct+'%');
    }
    select.value=ids.has(last)?last:rows[0].id;
    const r=withdrawal(select.value);
    set(weak.firstChild,(r?.level||'兵少')+' '+rows.length);
    weak.dataset.level=r?.level||'';
    for(const button of weak.querySelectorAll('button')){
      button.disabled=!r?.ok;
      button.dataset.authorized=r?.key||'';
      button.title=r?.reason||(r?'拟令 · '+r.name+button.dataset.order:'暂不可调');
      button.hidden=!!r?.reason;
    }
    const text=weak.querySelector('small')||el(weak,'small');
    set(text,r?.reason||'');
    text.hidden=!r?.reason;
  }
  for(const t of tabs){
    t.page=el(book,'div','mb-pages');t.page.id='mb-page-'+t.id;
    t.page.setAttribute('role','tabpanel');t.page.setAttribute('aria-labelledby',t.button.id);
    t.page.tabIndex=0;t.page.hidden=true;t.position=0;t.key='';
  }
  const form=el(book,'form','mb-form');
  const input=el(form,'input','mb-input');input.placeholder='选一条例句或输入军令';input.id='missionEntry';
  input.setAttribute('aria-label','军令簿口令');input.autocomplete='off';input.maxLength=140;
  const submit=el(form,'button','mb-send','下令');submit.type='submit';
  const feedback=el(book,'div','mb-receipt');feedback.setAttribute('role','status');
  const dock=d.querySelector('.cq-legend');
  const launchers=[el(d.body,'button','mb-open mb-small','军令簿')];
  if(dock)launchers.push(el(dock,'button','mb-open mb-dock','军令簿'));
  let tab=tabs[0],pages=tab.page,lastOpener,proposal=null;
  const set=(n,v)=>{if(n.textContent!==v)n.textContent=v;};
  const stamp=t=>{
    const sec=Math.floor(t+1e-6);
    return [Math.floor(sec/60),sec%60].map(n=>String(n).padStart(2,'0')).join(':');
  };
  const units=id=>S.units.find(u=>u.id===id);
  const roles={point:'占营',support:'支援',reserve:'预备',relief:'接防',recover:'休整',watch:'警戒',bridge:'守桥',bridgeBow:'援射'};
  const queueOf=(queues,id)=>queues.find(q=>q.ids.includes(id)&&q.cancellable);
  const taskBy=id=>C.missions().find(m=>m.id===id);
  const aidBy=id=>C.reinforcements().find(a=>a.id===id);
  const roster=list=>list.map(p=>p.id).sort().join('|');
  const belongs=m=>{
    const now=taskBy(m.id);
    return now&&now.leader===m.leader&&now.site===m.site&&now.leaderId===m.leaderId;
  };
  const freeLead=u=>activeLead(u)&&!C.missions().some(m=>m.leaderId===u.id);
  const crew=u=>S.units.filter(a=>a.group===u.group&&a!==S.commander&&a.hp>0&&!a.isRouted);
  const words=u=>u.leader.name+(u===S.commander?'部其余部队':'');
  function fill(command,valid,source,note){
    proposal={command,valid,source};
    input.value=command;
    feedback.textContent=note||'已填入，按下令后执行。';feedback.removeAttribute('title');
    if(!d.body.classList.contains('is-mobile'))input.focus({preventScroll:true});
  }
  function forget(source){
    if(proposal?.source!==source)return;
    proposal=null;input.value='';feedback.textContent='选项已变更，请重新拟令。';
  }
  input.addEventListener('input',()=>{proposal=null;feedback.textContent='';feedback.removeAttribute('title');});
  function hint(parent,label,command,valid,source,note){
    const button=el(parent,'button','mb-example',label);
    button.title='填入“'+command+'”，等待下令';button.dataset.example=command;
    button.addEventListener('click',()=>fill(command,valid,source,note));
    return button;
  }
  function selectPage(id,focus=false){
    const next=tabs.find(t=>t.id===id);
    if(!next)return;
    if(!tab.page.hidden)tab.position=tab.page.scrollTop;
    tab=next;pages=tab.page;
    for(const t of tabs){
      const active=t===tab;
      t.page.hidden=!active;t.button.tabIndex=active?0:-1;
      t.button.setAttribute('aria-selected',String(active));
    }
    refresh();pages.scrollTop=tab.position;
    if(focus)tab.button.focus({preventScroll:true});
  }
  nav.addEventListener('keydown',ev=>{
    const n=tabs.length,k=tabs.indexOf(tab);
    const i={ArrowLeft:(k+n-1)%n,ArrowRight:(k+1)%n,Home:0,End:n-1}[ev.key];
    if(i!=null){ev.preventDefault();selectPage(tabs[i].id,true);}
  });
  function more(parent,key,title,cls=''){
    const wrap=el(parent,'details','mb-detail '+cls);
    wrap.dataset.section=key;
    const label=el(wrap,'summary','',title);
    label.addEventListener('click',()=>requestAnimationFrame(()=>{
      if(!wrap.open||!wrap.isConnected||!pages.contains(wrap))return;
      const box=wrap.getBoundingClientRect(),area=pages.getBoundingClientRect();
      if(box.bottom>area.bottom)pages.scrollTop+=Math.max(0,Math.min(box.top-area.top,box.bottom-area.bottom+4));
    }));
    return wrap;
  }
  const container=(parent,main,sub,urgent=false)=>{
    const section=el(parent,'section','mb-order'+(urgent?' needs-order':''));
    const line=el(section,'h3','mb-title');
    el(line,'b','',main);const status=el(line,'span','',sub);
    return {section,status};
  };
  function choice(parent,cls,label,items,initial){
    const select=el(parent,'select',cls);
    select.setAttribute('aria-label',label);
    for(const [value,text] of items)el(select,'option','',text).value=value;
    if(items.some(([v])=>v===initial))select.value=initial;
    return select;
  }
  const draft={id:hero,site},helpDraft=new Map();
  function compose(free,tasks,candidates){
    const option=u=>candidates?.find(r=>r.leaderId===u.id);
    const next=u=>C.secureOptions().find(r=>r.leaderId===u.id);
    if(candidates){
      free=free.filter(u=>option(u));
      if(!free.length){
        el(pages,'p','mb-muted mb-full','暂无可另派的夺守分队。可查原任务，或明确点名改派。');
        return;
      }
    }
    const section=el(pages,'section','mb-order mb-new');
    const wrapper=tasks.length?more(section,'compose','另派将领','mb-more'):section;
    if(!tasks.length){
      el(section,'h3','',C.delegationEnabled()?'下达夺守任务':'委派关闭 · 只占领一次');
      el(section,'p','','主将本部由你手控。将领带队分工，点名只派一队。');
    }
    const selects=el(wrapper,'div','mb-choices');
    const leader=choice(selects,'mb-person','将领',free.map(u=>{
      const row=option(u);
      const label=u.leader.name+(u===S.commander?' · 部属':'');
      return [u.id,label+(row?'　'+row.posts.length+'/'+row.total+'队':'')];
    }),draft.id);
    const place=choice(selects,'mb-site','目标营地',S.sites.map(s=>[s.name,s.name]),draft.site);
    const available=candidates?el(wrapper,'p','mb-muted mb-available'):null;
    const examples=el(wrapper,'div','mb-examples');
    const suggest=()=>{
      examples.replaceChildren();
      draft.id=leader.value;draft.site=place.value;
      const u=free.find(x=>x.id===draft.id),who=words(u),pool=roster(crew(u));
      const secure=who+'夺取并守住'+draft.site;
      const eligible=option(u);
      const token=eligible&&JSON.stringify(eligible.posts);
      if(eligible){
        const skip=eligible.total-eligible.posts.length;
        const reassign=eligible.posts.some(p=>p.following||p.charging);
        set(available,'可派 '+eligible.posts.map(p=>p.type).join('、')+
          (skip?'　另有 '+skip+' 队不随令':'')+(reassign?'　将解除随军或冲锋':''));
      }
      const check=()=>freeLead(u)&&words(u)===who&&roster(crew(u))===pool&&
        (!eligible||JSON.stringify(next(u)?.posts)===token);
      hint(examples,secure,secure,check,'new');
      const archer=crew(u).find(a=>a.type==='弓兵');
      if(archer&&!C.duties()[archer.id]&&(!eligible||eligible.posts.some(p=>p.id===archer.id)))
        hint(examples,'只派弓兵',u.leader.name+'部弓兵夺守'+draft.site,
          ()=>check()&&!C.duties()[archer.id],'new');
    };
    for(const select of [leader,place])select.addEventListener('change',()=>{
      forget('new');suggest();
    });
    suggest();
    if(!tasks.length)el(section,'p','mb-muted','点例句只会填入口令，须按下令确认。');
  }
  function aidChoices(groups){
    const rows=[];
    for(const g of groups){
      if(g.posts.length>1)rows.push({key:'g/'+g.group,who:g.who,ids:roster(g.posts),
        text:g.leader+' · 空闲 '+g.posts.length+' 队'});
      for(const p of g.posts)rows.push({key:p.id,who:p.who,ids:p.id,text:g.leader+' · '+p.type});
    }
    return rows;
  }
  function callForAid(section,m,groups){
    const key='aid/'+m.id,rows=aidChoices(groups);
    if(!C.delegationEnabled())return;
    const box=more(section,key,'请求增援'+(rows.length?'':' · 暂无空闲分队'),'mb-assist');
    if(!rows.length){
      el(box,'p','mb-muted','援军只从其他将领的空闲分队中挑选。已领军、候令或另有任务者保留原令。');
      return;
    }
    const defaults=helpDraft.get(key)||{};
    const options=el(box,'div','mb-choices');
    const ally=choice(options,'mb-ally','派出援军',rows.map(r=>[r.key,r.text]),defaults.key);
    const terms=[['守到撤令','守到撤令'],['守十秒','到岗守十秒'],['守三十秒','到岗守三十秒']];
    if(!['holding','relieving','handing'].includes(m.phase))terms.push(['直到占领','直到占领']);
    const limit=choice(options,'mb-limit','增援期限',terms,defaults.term);
    const suggestions=el(box,'div','mb-examples');
    const suggest=()=>{
      suggestions.replaceChildren();
      const r=rows.find(x=>x.key===ally.value),term=limit.value;
      helpDraft.set(key,{key:r.key,term});
      const check=()=>{
        const now=aidChoices(C.aidOptions(m.id)).find(x=>x.key===r.key);
        return belongs(m)&&now?.ids===r.ids&&now.who===r.who&&
          (term!=='直到占领'||!['holding','relieving','handing'].includes(taskBy(m.id).phase));
      };
      hint(suggestions,'拟增援令',r.who+'增援'+m.leader+'的'+m.site+term,check,key,
        '只派空闲分队。确认后再核对通路和阵位。');
      el(suggestions,'span','mb-muted','营外策应，原守军留岗');
    };
    for(const pick of [ally,limit])pick.addEventListener('change',()=>{forget(key);suggest();});
    suggest();
  }
  // 卡片保留全程合计，战报另列在位子集。交手数字刷新不会让正在输入的命令失焦。
  const aidBrief=a=>a.combat?.first==null?a.combatText:
    '全程出手 '+a.combat.strikes+' · 受击 '+a.combat.hits+' · 损兵 '+Math.round(a.combat.loss)+' · 明细见战报';
  function updateAidResults(aids){
    for(const node of pages.querySelectorAll('.mb-aid-result')){
      const match=aids.find(x=>x.id===node.dataset.aid);
      if(match)set(node,node.classList.contains('mb-aid-brief')?aidBrief(match):match.combatText);
    }
  }
  // 桌面簿只读协调器公开的状态和可选动作，不从行军文案推断能否重派。
  const onDesktop=()=>!d.body.classList.contains('is-mobile');
  const sameOrders=posts=>posts.map(p=>[p.id,p.orderId,p.role].join('/')).sort().join('|');
  const handoff=m=>m.rotation||m.handover;
  const awaitingRelief=m=>!!handoff(m)?.awaitingPlayer;
  const reliefToken=m=>{
    const r=handoff(m);
    return r&&[r.guardId,r.guardOrder,r.incomingId,r.orderId,r.kind||'rotation',
      r.attempts,r.manualAttempts,r.stage,r.awaitingPlayer,r.barrierReason,r.nextRetryAt].join('/');
  };
  const resumeToken=m=>{
    const r=m.execution?.recovery;
    return r&&[r.stage,r.unitId,r.orderId,r.attempts,r.reasonCode,r.barrier,r.nextRetryAt,r.actions].join('/');
  };
  function recoveryNote(section,m){
    const r=m.execution?.recovery,pair=handoff(m);
    let label='',text='',next=null,blocked=false;
    if(pair&&(pair.attempts||pair.awaitingPlayer)){
      const a=units(pair.guardId)?.type,b=units(pair.incomingId)?.type;
      label=(pair.kind==='march'?'换兵检查':'换防检查')+' '+pair.attempts+'/'+pair.limit;
      const stage=pair.awaitingPlayer?'自动尝试已停':'原两队等待复查';
      text=pair.awaitingPlayer&&pair.barrierReason?pair.barrierReason:
        (a&&b?b+'接替'+a+' · ':'')+stage;
      next=pair.nextRetryAt;blocked=pair.awaitingPlayer;
    }else if(r&&['waiting','awaiting-player','observing'].includes(r.stage)){
      const name=units(r.unitId)?.type||'原队';
      label='原队重试 '+r.attempts+'/'+r.limit;
      if(r.barrierReason)text=r.barrierReason;
      else if(r.stage==='waiting'){text=name+'将自动复查路线';next=r.nextRetryAt;}
      else if(r.stage==='observing'&&r.unitId)text=name+'已受令，等待实际推进';
      else if(r.actions.includes('resume'))text=name+'等待指示，可沿原目标继续';
      else if(r.actions.includes('takeover'))text='占营队缺位，可点名接替';
      else text='请核对现有分工，未调动其他部队';
      blocked=!!r.barrierReason||r.stage==='awaiting-player';
    }
    if(!text)return;
    const line=el(section,'div','mb-check'+(blocked?' is-waiting':''));
    el(line,'b','',label);el(line,'span','',text);
    if(next!=null)el(line,'time','').dataset.retryAt=next;
  }
  function reliefHint(actions,m){
    const checks=handoff(m);
    if(!checks?.actions?.includes('resumeRotation'))return;
    const token=reliefToken(m);
    hint(actions,'复查换防','继续'+m.leader+'的'+m.site+'换防',()=>{
      const now=taskBy(m.id);
      return belongs(m)&&token===reliefToken(now)&&handoff(now)?.actions.includes('resumeRotation');
    },m.id,'只复查原两队。条件不满足，原守军不撤。').classList.add('mb-resume');
  }
  function aidHint(options,a,p){
    if(!p.canResume)return;
    hint(options,'继续'+p.type,'继续'+a.leader+'部'+p.type+'的'+a.site+'增援',()=>{
      const now=aidBy(a.id);
      return now?.missionId===a.missionId&&now.leader===a.leader&&now.site===a.site&&
        now.posts.some(x=>x.id===p.id&&x.orderId===p.orderId&&x.canResume&&x.attempts===p.attempts);
    },a.id,'只让这支援军继续前往原岗位，已守时间保留。').classList.add('mb-resume');
  }
  function showAid(section,a){
    const block=el(section,'div','mb-aid');
    block.dataset.subtask=a.id;
    const line=el(block,'h4','mb-pair');
    el(line,'b','',a.leader+'援'+a.site+' · '+a.label);
    el(line,'span','','外围到位 '+a.arrived+'/'+a.posts.length);
    const guards=el(block,'p','mb-guards');guards.dataset.site=a.siteId;
    const duty=el(block,'p','mb-service',a.limit);
    duty.dataset.aid=a.id;
    const proof=el(block,'p','mb-muted mb-aid-result mb-aid-brief',aidBrief(a));
    proof.dataset.aid=a.id;
    const stalled=onDesktop()?a.posts.filter(p=>p.stalled):[];
    if(stalled.length){
      block.classList.add('needs-order');
      for(const p of stalled)el(block,'p','mb-note',p.type+'未推进 · '+(p.barrierReason||'可按原岗位继续'));
    }
    const options=el(block,'div','mb-examples');
    for(const p of stalled)aidHint(options,a,p);
    for(const p of a.posts){
      const label='撤'+p.type;
      const command='取消'+a.leader+'部'+p.type+'的'+a.site+'增援';
      hint(options,label,command,()=>aidBy(a.id)?.posts.some(x=>x.id===p.id&&x.orderId===p.orderId&&S.read.postActive(x.id,x.orderId)),
        a.id,'只撤该队，其他援军和已排队的军令保留。');
    }
    if(a.posts.length>1&&C.reinforcements().filter(x=>x.leaderId===a.leaderId&&x.siteId===a.siteId).length===1){
      const same=()=>C.reinforcements().filter(x=>x.leaderId===a.leaderId&&x.siteId===a.siteId);
      hint(options,'全撤', '取消'+a.leader+'的'+a.site+'增援',()=>{
        const now=same();
        return now.length===1&&now[0].id===a.id&&sameOrders(now[0].posts)===sameOrders(a.posts)&&now[0].posts.every(p=>S.read.postActive(p.id,p.orderId));
      },a.id,'结束这项援令，守军和独立队列保留。');
    }
    if(!stalled.length&&a.phase!=='station')el(block,'p','mb-muted',a.reason);
  }
  const bridges=S.read.places().filter(p=>p.kind==='bridge'&&!p.hidden);
  const fork={leader:hero,a:S.sites.find(x=>x.name===site)?.id,
    b:(bridges.find(p=>p.name==='东桥'||p.name==='西南桥')||bridges[0])?.id};
  let lastPreview=null;
  function composeSplit(rows){
    if(!C.delegationEnabled()||!bridges.length)return;
    const section=el(pages,'section','mb-order mb-fork');
    const box=more(section,'split','分守两处'+(rows.length?'':' · 兵力不足'));
    if(!rows.length){
      el(box,'p','mb-muted','同一将领至少要有两支空闲分队。主将本部、跟随中和另有军令者均保留原令。');
      return;
    }
    const options=el(box,'div','mb-choices mb-two');
    const people=choice(options,'mb-split-person','分守将领',rows.map(o=>[o.leaderId,o.leader+
      (o.leaderId===S.commander?.id?'部属':'')+' '+o.members.length+'队']),fork.leader);
    const all=[...S.sites,...bridges].map(p=>[p.id,p.name]);
    const first=choice(options,'mb-first','第一路目标',all,fork.a);
    const swap=el(options,'button','mb-swap','⇄');
    swap.setAttribute('aria-label','交换两路目标');swap.title='交换两路目标';
    const second=choice(options,'mb-second','第二路目标',all,fork.b);
    const result=el(box,'div','mb-draft');
    const draw=()=>{
      if(!box.open||!box.isConnected)return;
      result.replaceChildren();
      fork.leader=people.value;fork.a=first.value;fork.b=second.value;
      if(fork.a===fork.b){
        el(result,'p','mb-note','两路目标相同。请另选一处桥头或营地。');
        return;
      }
      const actor=rows.find(u=>u.leaderId===fork.leader),a=fork.a,b=fork.b;
      const key=JSON.stringify([actor,a,b]);
      const read=()=>C.splitPreview(actor.leaderId,a,b);
      const draft=lastPreview?.key===key?lastPreview.draft:read();
      if(!draft){el(result,'p','mb-note','可用兵力已变，请重新选将。');return;}
      lastPreview={key,draft};
      const {lanes,excluded,who,method,stamp}=draft;
      const command=who+'分守'+lanes[0].site+'和'+lanes[1].site;
      for(const [i,p] of lanes.entries()){
        const line=el(result,'div','mb-wing');
        el(line,'small','',i?'二路':'一路');
        el(line,'b','',p.site);
        el(line,'span','',p.members.map(u=>u.type).join('、'));
        el(line,'em',p.single?'mb-note':'',p.single?'单队无替补':p.kind==='bridge'?'守本岸':'夺取并守住');
      }
      if(excluded.length)el(result,'p','mb-muted','保留原令 · '+excluded.map(x=>x.type+x.reason).join('，'));
      if(method)el(result,'p','mb-policy','拟用 · '+method);
      const footer=el(result,'div','mb-examples');
      hint(footer,'拟分守令',command,()=>read()?.stamp===stamp,'split','按下令后复核名单和路线。只派能受令的分队。');
      el(footer,'span','mb-muted','预计分工 · 两路互不调兵');
    };
    for(const select of [people,first,second])select.addEventListener('change',()=>{forget('split');draw();});
    swap.addEventListener('click',()=>{
      forget('split');
      const old=first.value;first.value=second.value;second.value=old;
      draw();
    });
    box.addEventListener('toggle',draw);
  }
  function splitKey(m,all){
    if(!m?.split)return '';
    const group=all?C.missions().filter(x=>x.split?.id===m.split.id):[m];
    const aids=C.reinforcements();
    const signature=p=>[p.id,p.orderId,S.read.orderRevision(p.id)];
    return JSON.stringify(group.map(x=>[x.id,x.posts.map(signature),
      aids.filter(a=>a.missionId===x.id).map(a=>[a.id,a.posts.map(signature)])]));
  }
  const pinDraft={leader:hero,member:'pool',bridge:fork.b,seconds:'30',end:'stay'};
  function composePin(rows){
    if(!C.delegationEnabled()||!bridges.length)return;
    const section=el(pages,'section','mb-order mb-pin-new');
    const box=more(section,'pin','桥头牵制'+(rows.length?'':' · 暂无空闲分队'));
    if(!rows.length){
      el(box,'p','mb-muted','需一支空闲分队。手控本部、另受军令、候令或跟随中的队伍均不调动。');
      return;
    }
    const first=el(box,'div','mb-choices');
    const leader=choice(first,'mb-pin-person','牵制将领',rows.map(o=>[o.leaderId,o.leader+
      (o.leaderId===S.commander?.id?'部属':'')]),pinDraft.leader);
    const member=choice(first,'mb-pin-member','牵制分队',[]);
    const bridge=choice(first,'mb-pin-site','牵制桥头',bridges.map(p=>[p.id,p.name]),pinDraft.bridge);
    const last=el(box,'div','mb-choices');
    const duration=choice(last,'mb-pin-duration','到岗后时长',
      [5,10,20,30,45,60,90,120,180].map(s=>[String(s),s+' 秒']),pinDraft.seconds);
    const end=choice(last,'mb-pin-end','牵制结束条件',[
      ['stay','到期就地警戒'],['back','到期后撤'],['open','直到撤令']],pinDraft.end);
    const preview=el(box,'div','mb-pin-itinerary');
    const list=()=>{
      const actor=rows.find(o=>o.leaderId===leader.value);
      member.replaceChildren();
      el(member,'option','','可用 '+actor.members.length+' 队').value='pool';
      for(const p of actor.members)el(member,'option','',p.type+'一队').value=p.id;
      if(actor.leaderId===pinDraft.leader&&actor.members.some(p=>p.id===pinDraft.member))member.value=pinDraft.member;
    };
    const show=()=>{
      last.querySelector('button')?.remove();
      preview.replaceChildren();
      Object.assign(pinDraft,{leader:leader.value,member:member.value,bridge:bridge.value,seconds:duration.value,end:end.value});
      const actor=rows.find(o=>o.leaderId===leader.value);
      const specific=actor.members.find(p=>p.id===member.value);
      const party=specific?[specific]:actor.members;
      const who=specific?.who||actor.who;
      const site=bridges.find(b=>b.id===bridge.value);
      const open=end.value==='open',back=end.value==='back';
      duration.disabled=open;
      const stamp=JSON.stringify([who,party]);
      const valid=()=>{
        const now=C.pinOptions().find(p=>p.leaderId===actor.leaderId);
        if(!now)return false;
        const fresh=specific?now.members.filter(p=>p.id===specific.id):now.members;
        return JSON.stringify([specific?fresh[0]?.who:now.who,fresh])===stamp;
      };
      const command=who+'牵制'+site.name+(open?'直到撤令':duration.value+'秒'+(back?'后撤':''));
      const note=back?'首队到岗计时。全组有路才撤回出发地附近。':open?'持续守本岸，直到你撤令。':'首队到岗计时。到期留在原地警戒。';
      hint(last,'拟牵制令',command,valid,'pin',note);
      el(preview,'p','mb-muted',party.map(p=>p.type).join('、')+' · '+(open?'守本岸，不追过桥':'首队到岗计时，空岗暂停'));
      if(!specific&&actor.excluded.length)
        el(preview,'p','mb-muted','保留原令 · '+actor.excluded.map(p=>p.type+p.reason).join('，'));
    };
    leader.addEventListener('change',()=>{forget('pin');list();show();});
    for(const item of [member,bridge,duration,end])item.addEventListener('change',()=>{forget('pin');show();});
    list();show();
  }
  function pinMeter(section,m){
    const line=el(section,'div','mb-pin-meter');line.dataset.pinId=m.id;
    const top=el(line,'div','mb-overlap');
    el(top,'b','mb-pin-clock');
    if(m.pin.seconds){
      const time=el(top,'progress','');
      time.setAttribute('aria-label','牵制在岗计时');time.max=m.pin.seconds;
    }
    el(top,'em','',m.pin.after);
    el(line,'div','mb-pin-facts');
    el(line,'div','mb-note mb-pin-extra');
    drawPin(line,m.pin,m.arrived,m.phase==='ended');
  }
  function drawPin(line,p,n,ended=false){
    const first=p.started==null;
    const clock=first?(ended?'未到岗':'到岗后计时'):!n&&!p.returning&&!ended&&p.expired==null?'已暂停':'已守';
    set(line.querySelector('.mb-pin-clock'),clock+(first?'':' '+Math.floor(p.served))+
      (p.seconds?(first?' ':' / ')+p.seconds+' 秒':first?'':' 秒'));
    const bar=line.querySelector('progress');
    if(bar)bar.value=p.served;
    const text=p.first==null?(first?'尚无在岗交手':'在岗未交手'):
      '出手 '+p.strikes+'　受击 '+p.hits+'　损兵 '+Math.round(p.loss);
    set(line.querySelector('.mb-pin-facts'),text);
    const over=line.querySelector('.mb-pin-extra');
    over.hidden=!(p.extraSeconds>0);
    if(!over.hidden)set(over,'其中超时 '+(p.returning||ended?p.extraSeconds:Math.floor(p.extraSeconds))+' 秒'+(p.extraStrikes||p.extraHits?
      ' · 出手 '+p.extraStrikes+'　受击 '+p.extraHits+'　损兵 '+Math.round(p.extraLoss):''));
  }
  function updatePins(tasks){
    for(const node of pages.querySelectorAll('[data-pin-id]')){
      const m=tasks.find(t=>t.id===node.dataset.pinId);
      if(m?.pin)drawPin(node,m.pin,m.arrived);
    }
  }
  function pinActions(section,m){
    const named=m.leader+'的'+m.site+'牵制';
    const key=x=>x?.pin&&JSON.stringify([x.id,x.pin.returning,x.pin.expired,x.posts.map(p=>[p.id,p.orderId,S.read.orderRevision(p.id)])]);
    const lock=key(m),valid=()=>lock===key(taskBy(m.id));
    const bar=el(section,'div','mb-examples');
    if(m.waiting)hint(bar,m.pin.expired!=null?'重查退路':'重查路线','继续'+named,
      ()=>valid()&&taskBy(m.id).waiting,m.id,'只重查原分队的路线，保留已守时间。');
    hint(bar,'查询','查询'+named,()=>belongs(m),m.id);
    hint(bar,'撤销牵制','取消'+named,valid,m.id,'仍受托分队停下，另排的军令保留。').classList.add('mb-revoke');
  }
  const viaDraft={leader:hero,member:'pool',site:fork.a,bridge:fork.b};
  function composeVia(rows){
    if(!C.delegationEnabled()||!bridges.length)return;
    const section=el(pages,'section','mb-order mb-via-new');
    const box=more(section,'via','指定渡口夺守'+(rows.length?'':' · 暂无空闲分队'));
    if(!rows.length){
      el(box,'p','mb-muted','需要空闲分队。主将本部仍由你手控。');return;
    }
    const first=el(box,'div','mb-choices');
    const leader=choice(first,'mb-via-person','迂回将领',rows.map(o=>[o.leaderId,o.leader+
      (o.leaderId===S.commander?.id?'部属':'')]),viaDraft.leader);
    const member=choice(first,'mb-via-member','迂回分队',[]);
    const goal=choice(first,'mb-via-site','迂回目标营地',S.sites.map(p=>[p.id,p.name]),viaDraft.site);
    const last=el(box,'div','mb-choices');
    const bridge=choice(last,'mb-via-bridge','必经的第一座桥',bridges.map(p=>[p.id,p.name]),viaDraft.bridge);
    const preview=el(box,'div','mb-via-preview');
    const list=()=>{
      const actor=rows.find(o=>o.leaderId===leader.value);
      member.replaceChildren();
      el(member,'option','','可用 '+actor.members.length+' 队').value='pool';
      for(const p of actor.members)el(member,'option','',p.type+'一队').value=p.id;
      if(actor.leaderId===viaDraft.leader&&actor.members.some(p=>p.id===viaDraft.member))member.value=viaDraft.member;
    };
    const show=()=>{
      last.querySelector('button')?.remove();
      preview.replaceChildren();
      Object.assign(viaDraft,{leader:leader.value,member:member.value,site:goal.value,bridge:bridge.value});
      const unit=member.value==='pool'?'':member.value;
      const plan=C.viaPreview(leader.value,goal.value,unit);
      if(!plan){el(preview,'p','mb-note','名单已变，请重新点选。');return;}
      for(const opt of bridge.options){
        const b=plan.bridges.find(o=>o.id===opt.value);
        opt.textContent=b?.ok?'先过 '+b.name:b?.name+' · 受限';
      }
      const b=plan.bridges.find(o=>o.id===bridge.value);
      if(!b?.ok){
        el(preview,'p','mb-note',b?.why||'请指定能走的第一座桥。');return;
      }
      const reason=b.more?'过桥后还须渡河。':'后程按实际路线行军。';
      const valid=()=>C.viaPreview(plan.leaderId,plan.siteId,unit)?.stamp===plan.stamp;
      const command=plan.who+'经'+b.name+'迂回夺守'+plan.site;
      hint(last,'拟迂回令',command,valid,'via','先过'+b.name+'。'+reason+'全队有路才下令。');
      el(preview,'p','mb-muted',plan.members.map(p=>p.type).join('、')+' · '+reason);
      if(plan.excluded.length)el(preview,'p','mb-muted','保留原令 · '+plan.excluded.map(p=>p.type+p.reason).join('，'));
    };
    leader.addEventListener('change',()=>{forget('via');list();show();});
    for(const item of [member,bridge,goal])item.addEventListener('change',()=>{forget('via');show();});
    list();show();
  }
  function viaChoice(section,m){
    const v=m.via;
    if(!v.onBridge||v.passedCount)return;
    const row=el(section,'div','mb-fall'+(v.alert?' needs-order':''));
    const state=v.alert?'强渡受阻':'正在渡桥';
    const loss=v.frontLoss==null?'':' · 前队损兵 '+v.frontLoss+'%';
    el(row,'span','',state+loss+(v.shore?' · 预备留岸':''));
    if(!v.canWithdraw){el(row,'span','mb-muted',v.denial);return;}
    const key=x=>x?.via?.canWithdraw&&JSON.stringify([x.id,x.siteId,x.via.id,
      x.posts.map(p=>[p.id,p.orderId,S.read.orderRevision(p.id)]),x.aid.map(a=>[a.id,a.posts.map(p=>p.id)])]);
    const lock=key(m);
    const text=m.leader+'放弃强渡退守'+v.name;
    const note='整组改守本岸，结束原夺守及关联增援。仍可能接敌。';
    hint(row,'退守本岸',text,()=>!!lock&&lock===key(taskBy(m.id)),m.id,note).classList.add('mb-withdraw');
  }
  function viaMeter(section,m){
    const v=m.via;
    const body=more(section,'via-log/'+m.id,(v.stoodDown?'撤前 · ':'')+v.label,'mb-via-meter');
    const routes=[...new Set(v.items.map(p=>p.route.join(' → ')))];
    el(body,'p','mb-via-plan','原定 · '+routes.join(' / '));
    for(const item of v.items){
      const row=el(body,'p','mb-via-log');
      const arm=el(row,'b','',item.type);
      const role=m.posts?.find(p=>p.id===item.id)?.label;
      if(role)el(arm,'span','mb-via-role',' · '+role);
      const progress=item.passed.length?'已过 '+item.passed.join(' → '):
        item.on?'':!item.active||m.phase==='ended'?'未通过':item.entered!=null?'返回原岸':'尚未上桥';
      const at=item.on?(progress?' · ':'')+(m.phase==='ended'?'结束时在':'正在过')+item.on:'';
      el(row,'span','',progress+at+(item.active?'':' · 离令'));
      if(item.cleared!=null){
        const t=el(row,'time','','首渡 '+stamp(item.cleared));t.title='通过第一座桥的时间';
      }
    }
  }
  // 评估只在玩家点比较或最后复核时进行。轮询只刷新候选及快照有效期。
  const reserveDraft={report:null,id:'',term:'守三十秒'};
  const staleReserve=r=>S.simTime-r.at>=15;
  const stampReserve=r=>r&&JSON.stringify([r.id,r.who,r.revision,r.atPost,r.priority,r.fastest,r.recommend,r.hold,
    r.rows.map(a=>[a.missionId,a.leaderId,a.leader,a.siteId,a.site,a.orders,a.support,a.situation,
      a.seen,a.engaged,a.role,a.seconds,a.crossings,a.score,a.why])]);
  function compareReserve(options){
    if(!options.length)return;
    const block=more(pages,'reserve','比较援军去向','mb-compare');
    const select=el(block,'div','mb-choices');
    const member=choice(select,'mb-compare-unit','拟派援兵',options.map(r=>[r.id,r.who]),reserveDraft.id);
    const term=choice(select,'mb-compare-term','援军期限',[
      ['守十秒','到岗守十秒'],['守三十秒','到岗守三十秒'],['守到撤令','守到撤令']],reserveDraft.term);
    const evaluate=el(select,'button','mb-compare-now','比较');
    evaluate.setAttribute('aria-label','比较援军去向');
    const content=el(block,'div','mb-routes');
    function draw(){
      content.replaceChildren();
      const plan=reserveDraft.report;
      if(!plan){
        el(content,'p','mb-muted','选一队比较各营的兵力、战况与行军时间。查看不会调兵。');
        return;
      }
      set(evaluate,'重新比较');
      const best=plan.rows.find(r=>r.missionId===plan.recommend);
      const priority=plan.rows.find(r=>r.missionId===plan.priority);
      const closest=plan.rows.find(r=>r.missionId===plan.fastest);
      const line=el(content,'div','mb-compare-title');
      el(line,'b','',best?'试算先援'+best.site:plan.hold.includes('先找近队')?'建议另找近队':'建议留兵');
      el(line,'span','',closest?'预计最快 · '+closest.site:'路线待核');
      el(line,'time','',stamp(plan.at));
      if(plan.hold)el(content,'p','mb-muted',plan.hold);
      if(staleReserve(plan)){
        el(content,'p','mb-note','旧建议已过期，请重新比较。');return;
      }
      const valid=()=>reserveDraft.report===plan&&!staleReserve(plan)&&
        stampReserve(C.reserveAdvice(plan.id))===stampReserve(plan);
      const list=plan.rows.slice().sort((a,b)=>Number(b===(best||priority))-Number(a===(best||priority))||a.order-b.order);
      for(const r of list){
        const row=el(content,'div','mb-option'+(r===best?' first':''));
        row.dataset.target=r.missionId;
        const main=el(row,'div','mb-compare-body');
        const label=el(main,'p','');
        el(label,'b','',r.leader+' · '+r.site);
        el(label,'span','',r.situation);
        const timing=r.why?'暂不能估时':'约 '+r.seconds+' 秒'+(r.crossings?' · '+r.crossings+' 渡':' · 同岸');
        const detail=more(main,'score/'+r.missionId,timing+' · 前队 '+r.strength+'%','mb-factors');
        el(detail,'p','','受令 '+r.count+' 队 · 外援到岗 '+r.arrived+'/'+r.inbound);
        if(r.seconds>plan.windowSeconds)el(detail,'p','mb-note','超过两个占营周期，可能赶不上。');
        if(r.why){el(detail,'p','mb-muted',r.why);continue;}
        el(detail,'p','mb-muted',r.factors.map(f=>f.text+' '+(f.points>0?'+':'')+f.points).join('，')+'。合计 '+r.score+'。');
        const command=plan.who+'增援'+r.leader+'的'+r.site+reserveDraft.term;
        const role=r.role==='support'?'营外援射':'外围警戒';
        hint(row,'拟援令',command,valid,'reserve',role+'，不接替营内守军。按下令后执行。');
      }
      el(content,'p','mb-muted','点时间看依据。援军在营外策应，接敌、堵桥可能晚到。');
    }
    evaluate.addEventListener('click',()=>{
      forget('reserve');
      if(!input.value)feedback.textContent='';
      reserveDraft.id=member.value;
      reserveDraft.report=C.reserveAdvice(member.value);
      if(!reserveDraft.report){feedback.textContent='可调名单已变，请重新选择。';tab.key='';refresh();return;}
      draw();
      pages.scrollTop+=Math.max(0,block.getBoundingClientRect().top-pages.getBoundingClientRect().top);
    });
    member.addEventListener('change',()=>{
      forget('reserve');reserveDraft.id=member.value;reserveDraft.report=null;set(evaluate,'比较');draw();
    });
    term.addEventListener('change',()=>{forget('reserve');reserveDraft.term=term.value;draw();});
    draw();
  }
  function composeRing(rows){
    if(!C.delegationEnabled())return;
    const section=el(pages,'section','mb-order mb-ring-new');
    if(!rows.length){
      const help=more(section,'ring','持续合围 · 需本部目视');
      el(help,'p','mb-muted','需要同部三队，并由其中一队看见敌将。手控主将、在途、候令和仍有任务的部队不参与。');
      return;
    }
    el(section,'h3','','持续合围');
    el(section,'p','mb-muted','同岸三队分头围堵。失视停追，最多 45 秒。');
    for(const row of rows){
      const stamp=JSON.stringify(row.members);
      const actions=el(section,'div','mb-examples');
      for(const target of row.targets){
        const title=row.leader+'围'+target.name;
        if(target.why){
          el(actions,'span','mb-muted',title+' · '+target.why);continue;
        }
        const check=()=>{
          const actor=C.ringOptions().find(p=>p.leaderId===row.leaderId);
          return actor&&actor.leader===row.leader&&JSON.stringify(actor.members)===stamp&&
            actor.targets.some(t=>t.id===target.id&&t.name===target.name&&!t.why);
        };
        const command=row.leader+'持续合围'+target.name;
        hint(actions,title,command,check,'ring','确认后调动'+row.leader+'部三队，只围当前目视的'+target.name+'。').classList.add('mb-ring-option');
      }
    }
  }
  const ringUrgent=m=>!!m.ring&&(m.ring.pressed.length>0||!m.ring.seen);
  const taskName=m=>m.ring?m.leader+' · 合围'+m.site:m.leader+' · '+m.site+(m.pin?.from?'退守':m.pin?'牵制':'');
  function ringMeter(section,m){
    const box=el(section,'div','mb-ring-meter');
    box.dataset.ringId=m.id;
    const rose=el(box,'div','mb-ring-rose');
    rose.title='上北下南，外圈刻度为真实方位，字牌避让相邻分队。绿色已在射程内，橙色受压。';
    rose.setAttribute('role','img');
    el(rose,'b','mb-ring-center','敌');
    for(const post of m.posts){
      const dot=el(rose,'span','mb-ring-dot',post.type[0]);
      dot.dataset.unit=post.id;
      const tick=el(rose,'i','mb-ring-mark');tick.dataset.mark=post.id;tick.hidden=true;
    }
    const fields=el(box,'div','mb-ring-figures');
    el(fields,'strong','');el(fields,'span','');el(fields,'span','');
    drawRing(box,m);
  }
  function drawRing(box,m){
    const r=m.ring,ended=m.phase==='ended';
    const rose=box.firstChild,fields=box.lastChild;
    rose.classList.toggle('is-formed',r.formed);
    rose.classList.toggle('lost',!r.seen);
    set(rose.firstChild,r.seen?'敌':'？');
    const occupied=[],desc=[];
    for(const dot of rose.querySelectorAll('[data-unit]')){
      const id=dot.dataset.unit,angle=r.bearings[id];
      dot.hidden=!r.seen||!Number.isFinite(angle);
      if(dot.hidden){
        dot.removeAttribute('title');dot.removeAttribute('style');dot.classList.remove('pressed','ready');
        const tick=rose.querySelector('[data-mark="'+id+'"]');
        tick.hidden=true;tick.removeAttribute('style');
        continue;
      }
      const ready=r.ready.includes(id),pressed=r.pressed.includes(id);
      dot.classList.toggle('ready',ready);dot.classList.toggle('pressed',pressed);
      const a=angle*Math.PI/180;
      // 圈外的小刻度保留真实方位。队伍太近时只挪动字牌，不挪刻度。
      const facing=Math.round(((angle+450)%360)/45)%8;
      const dir=['北','东北','东','东南','南','西南','西','西北'][facing];
      const tick=rose.querySelector('[data-mark="'+id+'"]');
      tick.hidden=false;
      tick.style.transform='rotate('+angle+'deg)';
      let show=a;
      for(let i=1;i<=60&&occupied.some(b=>Math.cos(show-b)>.747);i++)
        show=a+(i%2?1:-1)*Math.ceil(i/2)*Math.PI/30;
      occupied.push(show);
      dot.style.left=(50+37*Math.cos(show))+'%';
      dot.style.top=(50+37*Math.sin(show))+'%';
      dot.title=dot.textContent+'兵在'+dir+'侧，'+(pressed?'近战受压':ready?'已在射程内':'射程或目视不足');
      desc.push(dot.title);
    }
    const figure=r.seen?'可攻击 '+r.ready.length+'/3 · 最大缺口 '+r.gap+'°':'已失视 · 方位未知';
    rose.setAttribute('aria-label',r.seen?'上北下南。'+desc.join('。'):'失视，未知方位');
    set(fields.firstChild,figure);
    const clock=ended?'已结束':r.grace!=null&&!r.seen?'停追 '+Math.ceil(r.grace)+'秒后结束':'余 '+Math.ceil(r.remaining)+'秒';
    set(fields.children[1],'围住 '+r.held.toFixed(1)+'秒 · '+clock);
    set(fields.lastChild,'对敌将出手 '+r.onTarget+'次 · 损兵 '+Math.round(r.loss));
  }
  function updateRings(tasks){
    for(const box of pages.querySelectorAll('[data-ring-id]')){
      const m=tasks.find(t=>t.id===box.dataset.ringId);
      if(m?.ring)drawRing(box,m);
    }
  }
  function ringActions(section,m){
    const bar=el(section,'div','mb-examples');
    const valid=()=>belongs(m)&&taskBy(m.id)?.ring?.foeId===m.ring.foeId;
    hint(bar,'查询','查询'+m.leader+'的合围',valid,m.id);
    hint(bar,'撤销合围','取消'+m.leader+'的合围',valid,m.id,'只停止仍受托的分队，保留后续军令。').classList.add('mb-revoke');
  }
  const coverWords={advance:'前出掩护',guard:'近身警戒',intercept:'拦截敌军',engage:'接战',
    rejoin:'回护途中',forming:'整队',perimeter:'营外警戒',blocked:'路线受阻',coordinating:'分队协同',ended:'已结束'};
  const escortTitle=e=>e.who+'护'+e.target+(e.site?' · '+e.site:'');
  const escortKey=e=>JSON.stringify([e.id,e.taskId,e.target,e.protectedIds,e.members.map(p=>[p.unitId,p.orderRevision])]);
  function escortSheet(escorts){
    for(const e of escorts){
      const stuck=e.members.some(p=>p.action==='blocked');
      const {section}=container(pages,escortTitle(e),stuck?'掩护受阻':coverWords[e.stage]||'执行中',stuck);
      section.dataset.subtask=e.id;section.classList.add('mb-cover');
      const badges=el(section,'div','mb-roles');
      const options=el(section,'div','mb-examples');
      const one=!e.who.includes('、');
      for(const p of e.members){
        const u=units(p.unitId);
        if(!u||u===S.commander)continue;
        const leader=nameOf(u.group),who=leader+'部'+u.type,part=one?u.type:who;
        el(badges,'span',p.action==='blocked'?'mb-reserved':'',part+' · '+(coverWords[p.action]||'警戒'));
        const valid=()=>nameOf(u.group)===leader&&S.read.orderRevision(u.id)===p.orderRevision&&
          C.escorts().some(x=>x.id===e.id&&x.members.some(k=>k.unitId===p.unitId&&k.orderRevision===p.orderRevision));
        hint(options,'撤'+part,'取消'+who+'的掩护',valid,'escort/'+e.id,
          '只解除'+who+'的掩护，原任务和独立候令不变。');
      }
      if(e.site)el(section,'p','mb-muted','掩护至确认占领'+e.site+'，随后就地警戒。');
      if(one&&e.members.length>1&&!escorts.some(x=>x.id!==e.id&&x.members.some(p=>nameOf(units(p.unitId)?.group)===e.who))){
        hint(options,'撤本组','取消'+e.who+'的掩护',()=>{
          const group=C.escorts().filter(x=>x.members.some(p=>nameOf(units(p.unitId)?.group)===e.who));
          return group.length===1&&escortKey(group[0])===escortKey(e);
        },'escort/'+e.id,'只取消本组掩护，原任务不变。').classList.add('mb-revoke');
      }
    }
    if(escorts.length>1||escorts[0].who.includes('、')){
      const batch=escorts.map(escortKey).sort().join(';');
      hint(pages,'取消全部掩护','取消掩护',()=>C.escorts().map(escortKey).sort().join(';')===batch,
        'escort','解除所有正在执行的掩护，受护者继续原令。').classList.add('mb-revoke');
    }
  }
  function taskSheet({tasks,queues,escorts,free,aids,available,split,pins,via,rings,reserves,candidates}){
    compareReserve(reserves);
    for(const m of tasks){
      const {section,status}=container(pages,taskName(m),m.label,
        m.waiting||m.phase==='contested'||m.via?.alert||ringUrgent(m)||onDesktop()&&awaitingRelief(m));
      section.dataset.task=m.id;status.className='mb-stage';status.dataset.mission=m.id;
      const lane=m.split;
      const named=lane?m.leader+'的'+m.site:m.leader;
      if(lane){
        section.dataset.split=lane.id;
        status.parentElement.dataset.lane=lane.lane===1?'一路':'二路';
        const tag=el(section,'div','mb-lane');
        el(tag,'b','',lane.lane===1?'一路':'二路');
        el(tag,'span','',m.bridge?'本岸守桥':'夺营留守');
        if(lane.otherLive)el(tag,'span','mb-peer','另一路 · '+lane.other);
        else el(section,'p','mb-note',lane.other+'未在执行 · '+lane.otherReason);
      }
      const chips=el(section,'div','mb-roles');
      for(const p of m.posts){
        const q=queueOf(queues,p.id),chip=el(chips,'span',q?'mb-reserved':'',p.type+' · '+p.label+(q?' 〔'+q.number+'〕':''));
        if(q)chip.title='另候第'+q.number+'号队列';
      }
      const recovery=onDesktop()&&m.execution?.recovery;
      const reasonLine=el(section,'p','',recovery?.reasonCode==='stalled'&&m.waiting?'占营队长时间未推进。':m.reason);
      if(onDesktop())recoveryNote(section,m);
      if(m.ring){
        section.classList.add('mb-ring-active');
        ringMeter(section,m);
        ringActions(section,m);
        continue;
      }
      if(m.via){
        section.classList.add('mb-via-active');
        viaChoice(section,m);
        viaMeter(section,m);
      }
      if(m.pin){
        section.classList.add('mb-pin-active');
        pinMeter(section,m);
        if(m.excluded.length)el(section,'p','mb-muted',m.excluded.map(x=>x.type+x.reason).join('，'));
        pinActions(section,m);
        continue;
      }
      if(m.rotation){
        const track=el(section,'div','mb-overlap');
        track.dataset.mission=m.id;
        el(track,'span','');const meter=el(track,'progress','');
        meter.setAttribute('aria-label','共同守营');meter.max=m.rotation.required;meter.value=0;
      }
      if(m.adjustment&&m.reason!==m.adjustment)el(section,'p','mb-note',m.adjustment);
      if(m.excluded.length)el(section,'p','mb-muted',m.excluded.map(x=>x.type+x.reason).join('，'));
      const compact=!d.body.classList.contains('is-mobile')&&!lane&&!m.bridge&&!m.via;
      if(compact)section.classList.add('mb-compact');
      const policy=m.limit&&compact?'自动换防'+(m.loss?'已开':'已关')+' · 自动补位 '+m.replacements+'/'+m.limit:m.limit?(m.loss?'损兵'+fractions[m.loss-3]+'成可换防':'自动换防已关闭')+
        ' · 已补位 '+m.replacements+'/'+m.limit:lane?
        (m.posts.length===1?'本路单队 · 无替补':'守桥全队 · 不跨路调兵'):'点名执行 · 不自动替补';
      el(section,'p','mb-policy',policy+(m.rotations?' · 已交接 '+m.rotations+' 次':''));
      const valid=()=>belongs(m);
      const samePost=p=>valid()&&S.read.postActive(p.id,p.orderId)&&taskBy(m.id).posts.some(x=>x.id===p.id&&x.orderId===p.orderId)&&
        !queueOf(C.queues(),p.id);
      const actions=el(section,'div','mb-examples');
      if(onDesktop())reliefHint(actions,m);
      if(m.rotation){
        hint(actions,'取消换防','取消'+named+'换防',()=>{
          const r=taskBy(m.id)?.rotation;
          return r&&r.since===m.rotation.since&&r.incomingId===m.rotation.incomingId&&r.guardId===m.rotation.guardId&&
            r.orderId===m.rotation.orderId&&r.guardOrder===m.rotation.guardOrder;
        },m.id,'仅中止这次交接，原任务继续。');
      }else if(m.waiting){
        if(m.bridge||m.posts.some(p=>p.role==='point')){
          if(!recovery||recovery.actions.includes('resume')){
            const token=resumeToken(m);
            hint(actions,compact?'继续原队':'继续任务','继续'+named+(lane?'分守':'的任务'),()=>{
              const now=taskBy(m.id);
              return valid()&&now.waiting&&sameOrders(m.posts)===sameOrders(now.posts)&&
                (!recovery||token===resumeToken(now)&&now.execution.recovery.actions.includes('resume'));
            },m.id,compact?'复查原队路线，仍受阻时保留原令。':'').classList.add('mb-resume');
          }
        }else if(!recovery||recovery.actions.includes('takeover')){
          if(compact)reasonLine.after(actions);
          if(compact)el(actions,'span','mb-muted','缺占营队，请点名接替');
          let candidates=0;
          for(const p of m.posts)if(!queueOf(queues,p.id)){
          candidates++;
          hint(actions,p.type+'接替',m.leader+'部'+p.type+'接替占营',
            ()=>samePost(p)&&taskBy(m.id).waiting&&!taskBy(m.id).posts.some(x=>x.role==='point'),m.id);
          }
          if(compact&&!candidates)el(actions,'span','mb-muted','暂无可接替队');
        }
      }else if(m.phase==='holding'&&m.limit){
        for(const p of m.posts)if(p.role!=='point'&&!queueOf(queues,p.id)&&
          !m.via?.items.some(r=>r.id===p.id&&r.cleared==null))
          hint(actions,p.type+'接防',m.leader+'部'+p.type+'接防'+m.site,()=>{
            const now=taskBy(m.id);
            return samePost(p)&&now.phase==='holding'&&!now.rotation&&
              now.posts.find(x=>x.role==='point')?.id===m.posts.find(x=>x.role==='point')?.id;
          },m.id,'先入营，共同站稳一秒后检查退路。');
      }
      const settings=compact?more(section,'rotation/'+m.id,m.limit?'换防与查询':'任务管理'):null;
      const manage=settings?el(settings,'div','mb-examples'):actions;
      if(compact&&m.limit){
        el(settings,'p','mb-muted','达到损失阈值仅触发检查，并不保证执行。'+(m.replacements?'本次自动换防额度已用。':''));
        if(m.loss)el(settings,'p','mb-muted','检查阈值：损兵'+fractions[m.loss-3]+'成。');
        el(settings,'p','mb-muted','自动行军补位：需合法预备队、兵力不少于七成、未候令且额度未用；双方路线可行，过河时不交叉换兵。');
        el(settings,'p','mb-muted','驻营交接：自动换防另需预备队兵力不少于七成且比守军更完整；点名接防不受这两项兵力限制。两者均须目视确认我方营地、原守军在营；接防队入营共同站稳一秒，无可见争夺且退路安全才交换。');
      }
      if(m.limit&&!m.replacements&&!(compact&&m.rotation)){
        const policyValid=()=>valid()&&!taskBy(m.id).replacements&&taskBy(m.id).loss===m.loss;
        hint(manage,m.loss?'禁止换防':'恢复换防',named+(m.loss?'禁止':'允许')+'自动换防',policyValid,m.id);
        const pick=choice(manage,'mb-fraction','设置自动换防的损兵比例',
          [['','调换防比例'],...fractions.map(f=>[f,'损兵'+f+'成'])],'');
        pick.addEventListener('change',()=>{
          if(pick.value)fill(named+'损兵'+pick.value+'成换防',policyValid,m.id);
          pick.value='';
        });
      }
      const options=available[m.id]||[];
      const ally=free.find(u=>u!==S.commander&&options.some(g=>g.leaderId===u.id&&g.posts.length===crew(u).length));
      if(ally&&!['holding','handing','unknown','blocked','relieving'].includes(m.phase)&&!m.retakes&&
         !escorts.some(e=>e.taskId===m.taskId)){
        const name=ally.leader.name,ids=roster(crew(ally));
        hint(actions,'请'+name+'掩护',name+'掩护'+m.leader+'夺取'+m.site,
          ()=>valid()&&freeLead(ally)&&roster(crew(ally))===ids&&
            !['holding','handing','unknown','blocked','relieving'].includes(taskBy(m.id).phase)&&
            !C.escorts().some(e=>e.taskId===m.taskId)&&
            C.aidOptions(m.id).some(g=>g.leaderId===ally.id&&roster(g.posts)===ids),m.id);
      }
      for(const x of m.excluded)if(m.limit&&x.reason==='已另受令'&&!m.rotation&&!queueOf(queues,x.id)){
        const u=units(x.id);
        if(!u||u.hp<=0||u.isRouted||u===S.commander||u.following)continue;
        const version=S.read.orderRevision(x.id);
        hint(actions,x.type+'归建',m.leader+'部'+x.type+'归建',
          ()=>valid()&&S.read.orderRevision(x.id)===version&&!queueOf(C.queues(),x.id)&&
            !taskBy(m.id).posts.some(p=>p.id===x.id),m.id,
          m.via?'仍须符合原指定渡口，不调走已有其他军令的分队。':'归建将替换该分队的现有军令。');
      }
      hint(manage,'查询',lane?'查询'+named+'分守':m.leader+'任务如何',valid,m.id);
      if(lane){
        const key=splitKey(m,false);
        hint(actions,'只撤本路','取消'+named+'分守',()=>valid()&&splitKey(taskBy(m.id),false)===key,
          m.id,'只撤'+m.site+'和该路援军。其他军令保留。').classList.add('mb-revoke');
        if(lane.lane===1&&lane.otherLive){
          const group=splitKey(m,true);
          hint(actions,'撤两路','取消'+m.leader+'的分守',()=>valid()&&splitKey(taskBy(m.id),true)===group,
            m.id,'将撤销'+m.site+'、'+lane.other+'及两路援军，另排的军令保留。').classList.add('mb-revoke');
        }
      }else hint(compact?actions:manage,'撤令','取消'+m.leader+'的'+m.site+'任务',()=>valid()&&
          sameOrders(taskBy(m.id).posts)===sameOrders(m.posts)&&roster(taskBy(m.id).aid)===roster(m.aid),
          m.id,'停止本任务及关联援军，保留另排的军令。').classList.add('mb-revoke');
      for(const a of aids.filter(a=>a.missionId===m.id))showAid(section,a);
      if(!m.bridge)callForAid(section,m,options);
    }
    if(escorts.length&&onDesktop())escortSheet(escorts);
    else if(escorts.length){
      const section=el(pages,'section','mb-order');
      for(const e of escorts)el(section,'p','',e.who+'部 '+e.count+' 队 · 掩护'+e.target+
        (e.site?'夺取'+e.site+'，占领后就地警戒。':'，跟随其后续行动。'));
      hint(section,'取消全部掩护','取消掩护',()=>roster(C.escorts())===roster(escorts),'escort');
    }
    if(rings.length)composeRing(rings);
    if(free.length)compose(free,tasks,candidates);
    if(free.length)composeSplit(split);
    if(free.length)composePin(pins);
    if(free.length)composeVia(via);
    if(!rings.length&&free.length&&!tasks.some(m=>m.ring))composeRing([]);
    if(!tasks.length){
      const last=C.missionHistory()[0];
      if(last)el(pages,'p','mb-note','上次 · '+last.leader+' · '+last.site+'　'+last.reason);
    }
  }
  const lineup={value:'',gate:'等十秒',site,to:null};
  function composeQueue(queues){
    const area=el(pages,'section','mb-order mb-plan');
    const box=queues.length?more(area,'compose-queue','再排一道军令'):area;
    if(!queues.length){
      el(box,'h3','','安排后续行动');
      el(box,'p','','各队分别等令。时间按战场计算，见敌须由指定部队亲自发现。');
    }
    const rows=[];
    for(const u of people.filter(activeLead).sort((a,b)=>Number(a.id!==hero)-Number(b.id!==hero))){
      const members=crew(u).filter(a=>!queueOf(queues,a.id)&&!a.following);
      if(members.length>1&&members.length===crew(u).length)rows.push({key:'g/'+u.group,lead:u,
        who:words(u),label:u.leader.name+' · '+members.length+' 队',members});
      for(const a of members)rows.push({key:a.id,who:u.leader.name+'部'+a.type,
        label:u.leader.name+' · '+a.type,members:[a]});
    }
    if(!rows.length){el(box,'p','mb-muted','所有可用分队已有队列或正在随军。');return;}
    const picks=el(box,'div','mb-choices mb-route');
    const who=choice(picks,'mb-q-person','候令分队',rows.map(o=>[o.key,o.label]),lineup.value);
    const conditions=[['等三秒','等三秒'],['等十秒','等十秒'],['等三十秒','等三十秒'],
      ['看到敌人','看到敌军'],['看到敌弓兵','看到敌弓兵'],['到营见敌','到营见敌'],['占营见敌','占营见敌']];
    if(S.sites.length>1)conditions.push(['到营等三秒','到营等3秒']);
    const gate=choice(picks,'mb-q-trigger','等待条件',conditions,lineup.gate);
    const sites=S.sites.map(s=>[s.name,s.name]);
    const place=choice(picks,'mb-q-site','行军目的地',sites,lineup.site);
    const route=el(box,'div','mb-choices mb-route mb-next-site');
    const next=el(route,'span','mb-muted');
    const to=choice(route,'mb-q-to','等候后前往',sites,lineup.to);
    const examples=el(box,'div','mb-examples');
    const suggest=()=>{
      examples.replaceChildren();
      const row=rows.find(x=>x.key===who.value),sight=gate.value.startsWith('看到');
      const onward=gate.value==='到营等三秒',capture=gate.value==='占营见敌',station=capture||gate.value==='到营见敌';
      place.hidden=sight;
      route.hidden=!onward;
      if(onward){
        for(const option of to.options)option.disabled=option.value===place.value;
        if(to.value===place.value)to.value=sites.find(([name])=>name!==place.value)[0];
        set(next,'抵达'+place.value+'后等 3 秒，再去');
      }
      Object.assign(lineup,{value:row.key,gate:gate.value,site:place.value,to:to.value});
      const command=row.who+(onward?'到'+place.value+'后等三秒再去'+to.value:
        station?(capture?'占领':'到')+place.value+'后看到敌人就进攻':
        gate.value+(sight?'就进攻':'再去'+place.value));
      const revisions=row.members.map(u=>S.read.orderRevision(u.id));
      const current=S.commander,pool=roster(row.members);
      const valid=()=>current===S.commander&&(!row.lead||activeLead(row.lead)&&roster(crew(row.lead))===pool)&&
        row.members.every((u,i)=>u!==S.commander&&!u.following&&
        S.read.orderRevision(u.id)!=null&&revisions[i]===S.read.orderRevision(u.id)&&!queueOf(C.queues(),u.id));
      const note=onward?'确认后立即出发。全队到达后才计时。':station?
        '确认后立即出发。'+(capture?'确认占领':'到位')+'后才按亲眼所见发动攻击。':'确认后按条件等令，触发时改派所选分队。';
      hint(examples,command,command,valid,'queue',note);
    };
    for(const pick of [who,gate,place,to])pick.addEventListener('change',()=>{forget('queue');suggest();});
    suggest();
    el(box,'p','mb-muted','取消队列只撤还没发出的步骤。要中止当前行动，点名该队下达停止令。');
  }
  function queueSheet({queues}){
    for(const q of queues){
      const {section,status}=container(pages,'第 '+q.number+' 号','已发 '+q.sent+'/'+q.total);
      section.dataset.queue=q.id;
      status.classList.add('mb-count');
      el(section,'p','mb-subject',q.who);
      const condition=el(section,'div','mb-q-condition');
      const wait=el(condition,'p','mb-wait',q.barrierReason||q.waiting);
      wait.dataset.queue=q.id;
      for(const e of q.arrivals)el(condition,'p','mb-muted mb-confirmed',stamp(e.at)+'　'+
        (e.kind==='capture'?'确认占领':'部队到位')+(q.sent===1?'，开始等令':''));
      const line=el(section,'ol','mb-steps');
      for(const step of q.steps){
        const mark=step.sent?'已发':step.step===q.sent+1?'待发':'随后';
        const row=el(line,'li',step.sent?'mb-dispatched':'');
        el(row,'span','',mark);
        const who=step.who===q.who?'':step.who+'　';
        el(row,'b','',who+step.what);
        if(step.condition&&step.step>q.sent+1)el(row,'small','',step.condition);
      }
      if(q.released.length)el(section,'p','mb-muted',q.released.map(r=>r.who+r.reason).join('，'));
      if(!q.cancellable){el(section,'p','mb-muted','最后一步已发出，等待完成。');continue;}
      const revoke=hint(status.parentElement,'撤后续','取消'+q.number+'号队列',()=>{
        const now=C.queues().find(x=>x.id===q.id);
        return now?.cancellable&&now.sent===q.sent&&now.ids.join('|')===q.ids.join('|');
      },q.id,'只撤第'+q.number+'号队列未发出的步骤。当前行动继续。');
      revoke.classList.add('mb-revoke');
      revoke.setAttribute('aria-label','撤销第'+q.number+'号队列的后续命令');
    }
    composeQueue(queues);
  }
  const endings={cancelled:'已取消',failed:'执行中止',released:'已改派',finished:'已完成',ended:'战斗结束'};
  function queueEnd(q){
    const code=q.execution?.runtime?.reasonCode;
    return ({'orders-issued':'已发令','arrival-confirmed':'已到位','capture-confirmed':'已占领',
      'units-unavailable':'分队失能','target-confirmed':'等待解除'})[code]||endings[q.phase]||'已结束';
  }
  const modes={fixed:'固定分工',shadow:'对照观察',htn:'分层规划试验'};
  const nameOf=group=>people.find(p=>p.group===group)?.leader?.name||'友军';
  const postWords=posts=>posts.map(p=>(p.site?p.site+' ': '')+(p.type||units(p.id)?.type||'分队')+
    (roles[p.role]||'待命')).join('，');
  function resultWord(row,fallback){
    const r=onDesktop()&&row.execution?.runtime;
    if(!r)return fallback;
    if(!r.terminal)return r.status==='blocked'?'受阻':r.status==='unknown'?'待核实':fallback;
    if(r.reasonCode==='battle-ended')return '战斗结束';
    if(r.reasonCode==='parent-ended')return '随主令结束';
    if(r.reasonCode==='capture-confirmed')return '已确认占领';
    return ({completed:'已完成',failed:'执行中止',cancelled:'已撤令',superseded:'已改派',ended:'已结束'})[r.status]||'已结束';
  }
  function escortRecord(e){
    const runtime=e.execution.runtime;
    const events=e.events.map(x=>({at:x.at,reason:x.detail||(coverWords[x.stage]||'掩护中')+' · '+x.count+' 队'}));
    return {id:e.id,title:escortTitle(e),at:runtime.finishedAt??runtime.updatedAt??e.startedAt,
      state:resultWord(e,coverWords[e.stage]||'掩护中'),reason:runtime.reason||
        e.members.map(p=>(units(p.unitId)?.type||'分队')+(coverWords[p.action]||'警戒')).join('，'),events};
  }
  function reportData({tasks,aids}){
    const plan=C.planning(),list=[];
    for(const m of [...tasks,...C.missionHistory()]){
      const active=m.phase!=='ended';
      list.push({id:m.id,at:m.events.at(-1)?.at??m.since,title:taskName(m),
        state:resultWord(m,active?m.label:'任务结束'),reason:m.execution?.runtime?.reason||m.reason,events:m.events,
        pin:m.pin,via:m.via,ring:m.ring,posts:m.posts,arrived:m.arrived,phase:m.phase});
    }
    for(const a of [...aids,...C.aidHistory()]){
      list.push({id:a.id,at:a.since,title:a.leader+'援'+a.target+' · '+a.site,
        state:resultWord(a,a.label),reason:a.execution?.runtime?.reason||a.reason,combatText:a.combatText,events:a.events});
    }
    if(onDesktop())for(const e of [...C.escorts(),...C.escortHistory()])list.push(escortRecord(e));
    for(const q of C.queueHistory()){
      const events=q.arrivals.map(e=>({at:e.at,reason:(e.kind==='capture'?'确认占领':'部队到位')+'，开始等令'}));
      for(const r of q.receipts)events.push({at:r.at,reason:'第'+r.stage+'步'+(r.sameTick?'同时':'')+' · '+(r.reason||'已受理')});
      for(const r of q.released)events.push({at:r.at,reason:r.who+r.reason});
      list.push({id:q.id,at:q.ended,title:'第 '+q.number+' 号队列',state:queueEnd(q),
        reason:q.reason,src:q.src,events:events.sort((a,b)=>a.at-b.at)});
    }
    const operations={replace:'补位',takeover:'接替',recapture:'重夺',recover:'自动重试',resume:'继续',
      'march-handover':'行军换兵','relief-enter':'入营接防','relief-cancel':'撤销换防','relief-exchange':'完成交接',
      return:'归建'};
    for(const raw of plan.decisions){
      // 兼容只保存真实受理引用的早期部署。没有引用时显示未受令，决不从当前编制反推。
      const accepted=raw.accepted??(raw.acceptedAssignments||[]).map(p=>({id:p.unitId,role:p.role}));
      const r={...raw,accepted,attempts:raw.attempts||[]};
      const use={fixed:'按固定分工',htn:'按试验方案',fallback:'退回固定分工',veto:'未签发'}[r.source];
      const aim=operations[r.operation||r.goal]||{secure:'夺守',aid:'增援',rotation:'接防',split:'分守'}[r.goal]||'调动';
      list.push({id:'plan/'+r.id,at:r.at,title:nameOf(r.group)+aim+(r.site||''),state:r.outcome==='partial'?'部分受令':r.accepted.length?use:'未签发',
        reason:r.why,decision:r});
    }
    return {mode:plan.mode,list:list.sort((a,b)=>b.at-a.at)};
  }
  function reportSheet({mode,list}){
    const banner=el(pages,'div','mb-mode');
    el(banner,'b','',modes[mode]||modes.fixed);
    el(banner,'span','',mode==='shadow'?'建议仅供比较，实际按固定分工':'战场时间 · 最新在前');
    if(!list.length)el(pages,'p','mb-muted','尚无战报。任务进展与队列结束原因会记在这里。');
    for(const item of list){
      const {id,at,title,state,decision:r,src,reason,events}=item;
      const {section}=container(pages,title,state);
      section.classList.add('mb-record');
      section.dataset.record=id;
      const top=el(section,'p','');
      el(top,'time','',stamp(at));
      if(src)top.appendChild(d.createTextNode(src));
      if(r){
        top.appendChild(d.createTextNode(r.accepted.length?'受令 · '+postWords(r.accepted):'未有分队受令'));
        if(r.relieved?.length)el(section,'p','mb-muted','交出守位 · '+postWords(r.relieved));
        if(reason)el(section,'p','mb-note',reason);
        if(!r.attempts.length)continue;
        const detail=more(section,id,'查看选法与理由');
        for(const a of r.attempts){
          const title=a.title||'未选定方法';
          const adopted=r.source==='htn'&&r.accepted.length&&a===r.attempts.at(-1);
          el(detail,'p','mb-plan-title',(a.failedAt?'退回 · ':r.source==='fixed'?'建议 · ':adopted?'采用 · ':'备选 · ')+title);
          if(a.path?.[0]?.reason)el(detail,'p','',a.path[0].reason);
          if(a.roles?.length)el(detail,'p','mb-muted','拟派 · '+postWords(a.roles));
          if(a.why)el(detail,'p','mb-note',a.why);
          else if(a.expect)el(detail,'p','mb-muted','完成条件 · '+a.expect);
          const reject=a.trace?.filter(x=>x.status==='backtrack'&&x.reason)[0];
          if(reject)el(detail,'p','mb-note','放弃前案 · '+reject.reason);
        }
      }else{
        if(src&&reason)el(section,'p','mb-muted',reason);
        else if(reason)top.appendChild(d.createTextNode(reason));
        if(item.combatText)el(section,'p','mb-muted mb-aid-result',item.combatText).dataset.aid=id;
        if(item.pin)pinMeter(section,item);
        if(item.via)viaMeter(section,item);
        if(item.ring)ringMeter(section,item);
        if(events.length>(src?0:1)){
          const detail=more(section,id,'行动经过');
          for(const e of events){
            const line=el(detail,'p','mb-event');
            el(line,'time','',stamp(e.at));line.appendChild(d.createTextNode(e.reason));
          }
        }
      }
    }
  }
  function repaint(key,draw){
    if(key===tab.key)return;
    const pos=pages.scrollTop,oldFocus=d.activeElement;
    const keepFocus=pages.contains(oldFocus)?oldFocus.getAttribute('aria-label')||oldFocus.dataset.example:null;
    const open=new Set(Array.from(pages.querySelectorAll('details[open]'),n=>n.dataset.section));
    pages.replaceChildren();draw();
    for(const box of pages.querySelectorAll('details'))if(open.has(box.dataset.section))box.open=true;
    if(keepFocus){
      for(const item of pages.querySelectorAll('[aria-label],[data-example]')){
        if((item.getAttribute('aria-label')||item.dataset.example)===keepFocus){
          item.focus({preventScroll:true});break;
        }
      }
    }
    pages.scrollTop=pos;
    tab.key=key;
  }
  function refresh(){
    const tasks=C.missions(),queues=C.queues(),desktop=onDesktop();
    const escorts=desktop||!book.hidden?C.escorts():[];
    const taskCount=tasks.length+(desktop?escorts.length:0),total=taskCount+queues.length;
    const aids=!book.hidden||desktop&&tasks.some(m=>m.aid.length)?C.reinforcements():[];
    const support=desktop&&aids.find(a=>a.posts.some(p=>p.stalled));
    const relief=desktop&&tasks.find(awaitingRelief);
    const focus=relief||tasks.find(m=>m.waiting)||support&&tasks.find(m=>m.id===support.missionId)||
      tasks.find(m=>m.via?.alert)||tasks.find(ringUrgent)||tasks.find(m=>m.phase==='contested')||tasks[0];
    const needsAid=support&&focus?.id===support.missionId&&!relief&&!focus.waiting;
    const alarm=focus&&(relief||needsAid||focus.waiting||focus.phase==='contested'||focus.via?.alert||ringUrgent(focus));
    const stuck=!alarm&&desktop&&escorts.find(e=>e.members.some(p=>p.action==='blocked'));
    const low=desktop&&weak?globalThis.HBQ_COURT.strengthWatch().filter(w=>!w.status):[];
    const urgent=alarm||stuck;
    const lanes=focus?.split?.otherLive?tasks.filter(m=>m.split?.id===focus.split.id):[];
    const pair=lanes.length===2&&!urgent?focus.leader+' · 分守 '+lanes.filter(m=>m.phase==='holding').length+'/2':'';
    for(const button of launchers){
      const state=relief?'换防待复查':needsAid?'援军受阻':focus?.via?.alert?'强渡受阻':focus?.pin?.seconds&&focus.arrived&&!focus.waiting&&!focus.pin.returning?
        (focus.phase==='engaged'?'交战':'牵制')+' '+Math.ceil(focus.pin.remaining)+'秒':
        focus?.via&&focus.phase==='approach'&&focus.via.items.some(p=>p.active&&p.cleared==null)?
          focus.via.name+' '+focus.via.passedCount+'/'+focus.via.total:focus?.label;
      const sep=!book.hidden&&window.innerWidth<=740&&(focus?.via||focus?.ring)?'\n':' · ';
      const summary=button.classList.contains('mb-small')&&focus?
        pair||focus.leader+' · '+focus.site+sep+state:'军令簿'+(total?' '+total:'');
      set(button,summary);button.classList.toggle('needs-order',!!urgent||low.length>0);
    }
    if(desktop)d.body.classList.toggle('hbq-concluded',!!S.result);
    if(book.hidden)return;
    weakRows(low);
    locateRows(tasks,aids,escorts);
    if(S.result){
      const hadDraft=!!input.value||!!proposal;
      input.value='';proposal=null;reserveDraft.report=null;lastPreview=null;
      if(desktop){
        const end=(S.result==='WIN'?'我方胜利':'战斗失败')+' · '+(S.resultWhy||'');
        set(feedback,end);feedback.title=end;
      }else if(hadDraft)feedback.textContent='';
      form.hidden=true;submit.disabled=true;alert.hidden=true;caption.hidden=false;
      set(caption,'战斗已结束 · 只读回顾');
      const history=C.missionHistory(),ended=C.queueHistory();
      for(const t of tabs)set(t.button,t.title+(t.id==='tasks'&&history.length?' '+history.length:
        t.id==='queues'&&ended.length?' '+ended.length:''));
      if(tab.id==='record'){
        const aids=C.reinforcements(),data=reportData({tasks,aids});
        repaint(JSON.stringify(['ended',data.list.map(r=>[r.id,r.at,r.state,r.reason,r.via])]),()=>reportSheet(data));
      }else if(tab.id==='tasks'){
        repaint(JSON.stringify(['ended-tasks',history.map(m=>[m.id,m.reason])]),()=>{
          el(pages,'h3','mb-title',history.length?'本局已结束的任务':'本局没有将领任务');
          for(const m of history){
            const section=el(pages,'section','mb-order');
            el(section,'h3','',m.leader+' · '+m.site);
            el(section,'p','',m.reason||'任务已结束。');
          }
        });
      }else{
        repaint(JSON.stringify(['ended-queues',ended.map(q=>[q.id,q.phase,q.reason])]),()=>{
          el(pages,'h3','mb-title',ended.length?'本局已结束的队列':'本局没有后续队列');
          for(const q of ended){
            const section=el(pages,'section','mb-order');
            el(section,'h3','','第 '+q.number+' 号队列 · '+queueEnd(q));
            el(section,'p','',q.reason||endings[q.phase]||'队列已结束。');
          }
        });
      }
      return;
    }
    form.hidden=false;
    submit.disabled=!!S.result;
    set(caption,S.result?'战斗结束 · 可查战报':'点选拟令 · 下令执行');
    alert.hidden=!urgent;caption.hidden=!!urgent;
    if(urgent){
      alert.dataset.task=focus?.id||'';
      alert.dataset.subtask=stuck?stuck.id:needsAid?support.id:'';
      set(alert,(stuck?stuck.who+' · 掩护受阻':relief?relief.site+' · 换防待复查':needsAid?support.leader+' · 援军受阻':
        focus.via?.alert?focus.via.name+' · 强渡受阻':focus.site+' · '+focus.label)+'　查看');
    }
    for(const t of tabs){
      const n=t.id==='tasks'?taskCount:t.id==='queues'?queues.length:0;
      set(t.button,t.title+(n?' '+n:''));
    }
    const active=people.filter(activeLead);
    const rosterKey=active.map(u=>[u.id,u.leader.name,crew(u).map(a=>[a.id,!!a.following])]);
    const qKey=queues.map(q=>[q.id,q.ids,q.sent,q.condition,q.released]);
    if(tab.id==='queues'){
      const key=JSON.stringify([rosterKey,qKey,S.commander?.id]);
      repaint(key,()=>queueSheet({queues}));
      for(const wait of pages.querySelectorAll('.mb-wait')){
        const q=queues.find(x=>x.id===wait.dataset.queue);
        if(q)set(wait,q.barrierReason||q.waiting);
      }
      return;
    }
    if(tab.id==='record'){
      const data=reportData({tasks,aids});
      const key=JSON.stringify(data.list.map(r=>[r.id,r.at,r.state,r.reason,r.via]));
      repaint(key,()=>reportSheet(data));
      updateAidResults(aids);
      updatePins(tasks);updateRings(tasks);
      return;
    }
    const free=active.filter(u=>!tasks.some(m=>m.leaderId===u.id))
      .sort((a,b)=>Number(a===S.commander)-Number(b===S.commander));
    const candidates=desktop?C.secureOptions():null;
    const available=Object.fromEntries(tasks.map(m=>[m.id,C.aidOptions(m.id)]));
    const split=C.splitOptions(),pins=C.pinOptions(),via=C.viaOptions(),rings=C.ringOptions();
    const reserves=C.reserveOptions(),memo=reserveDraft.report;
    if(memo&&!reserves.some(r=>r.id===memo.id&&r.revision===memo.revision&&
      JSON.stringify(r.targets)===JSON.stringify(memo.rows.map(v=>v.missionId)))){
      reserveDraft.report=null;
    }
    for(const key of helpDraft.keys())if(!tasks.some(m=>'aid/'+m.id===key))helpDraft.delete(key);
    // 军令簿不显示格号和移动时间。行军时保留正在点选的控件，职责或授权变化才重建。
    const key=JSON.stringify([tasks.map(m=>[m.id,m.leader,m.label,
      m.posts.map(p=>[p.id,p.role,p.type,p.label,p.orderId]),m.excluded,m.waiting,m.reason,
      m.adjustment,m.loss,m.replacements,m.retakes,m.rotations,m.rotation?.stage,m.split,m.arrived,m.via,
      onDesktop()&&resumeToken(m),onDesktop()&&reliefToken(m)]),
      tasks.length?null:C.missionHistory()[0]?.id,escorts.map(e=>[e.id,e.taskId,e.who,e.target,e.count,e.site,
        desktop&&e.stage,desktop&&e.members.map(p=>[p.unitId,p.orderRevision,p.action])]),
      aids.map(a=>[a.id,a.label,a.reason,a.arrived,a.posts.map(p=>[p.id,p.orderId,p.stalled,p.barrierReason,p.canResume,p.attempts])]),
      candidates,available,split,pins,via,rings,reserves,!!reserveDraft.report&&staleReserve(reserveDraft.report),qKey,rosterKey,S.commander?.id,C.duties()]);
    repaint(key,()=>taskSheet({tasks,queues,escorts,free,aids,available,split,pins,via,rings,reserves,candidates}));
    updatePins(tasks);updateRings(tasks);
    for(const clock of pages.querySelectorAll('[data-retry-at]')){
      const left=Math.ceil(Number(clock.dataset.retryAt)-S.simTime-1e-6);
      set(clock,left>0?left+'秒':'复核中');
    }
    for(const node of pages.querySelectorAll('[data-mission]')){
      const m=tasks.find(x=>x.id===node.dataset.mission);
      if(!m)continue;
      if(node.classList.contains('mb-stage')){
        set(node,m.label+(m.progress==null?'':' '+Math.floor(m.progress*100)+'%'));
      }else if(m.rotation){
        const r=m.rotation,done=Math.min(r.required,Math.max(0,r.overlap||0));
        set(node.firstChild,'共同在岗 '+done.toFixed(1)+' / '+r.required+' 秒');
        node.lastChild.value=done;
      }
    }
    for(const node of pages.querySelectorAll('.mb-guards')){
      const g=C.campGuard(node.dataset.site);
      const owner=!g?.seen?'归属待报':g.owner==='blue'?'我军持有':g.owner==='red'?'敌军持有':'中立';
      const urgent=g?.shaken||g?.owner==='blue'&&!g.count;
      node.classList.toggle('at-risk',!!urgent);
      set(node,owner+' · 营内友军 '+(g?.count||0)+' 队'+(g?.contested?' · 营内争夺':'')+(g?.shaken?' · '+g.shaken+' 队动摇或濒溃':''));
    }
    updateAidResults(aids);
    for(const node of pages.querySelectorAll('.mb-service')){
      const a=aids.find(x=>x.id===node.dataset.aid);
      const live=a.phase==='station';
      set(node,a.limit+(a.seconds?' · '+(live?'还需 ':'暂停计时 · 余 ')+a.remaining+' 秒':''));
    }
  }
  function toggle(show,source){
    if(!show)tab.position=pages.scrollTop;
    book.hidden=!show;
    for(const button of launchers)button.setAttribute('aria-expanded',String(show));
    if(show){
      const initial=S.result?'record':!C.missions().length&&C.queues().length?'queues':'tasks';
      const page=S.result?'record':!lastOpener?initial:tab.id;
      lastOpener=source;
      if(!input.value)feedback.textContent='';
      selectPage(page);
      close.focus({preventScroll:true});
    }else lastOpener?.focus({preventScroll:true});
    if(S.result&&onDesktop())globalThis.UI?.draw();
  }
  for(const button of launchers){
    button.setAttribute('aria-label','查看军令簿');button.setAttribute('aria-controls',book.id);
    button.setAttribute('aria-expanded','false');
    button.addEventListener('click',()=>toggle(book.hidden,button));
  }
  close.addEventListener('click',()=>toggle(false));
  book.addEventListener('keydown',ev=>{
    if(ev.key==='Escape'){ev.preventDefault();toggle(false);}
    ev.stopPropagation();
  });
  for(const event of ['wheel','pointerdown','touchstart','keyup'])book.addEventListener(event,ev=>ev.stopPropagation());
  form.addEventListener('submit',ev=>{
    ev.preventDefault();
    const raw=input.value.trim();
    if(!raw||S.result)return;
    if(proposal?.command===raw&&proposal.valid&&!proposal.valid()){
      if(proposal.source==='split'){lastPreview=null;tab.key='';}
      if(proposal.source==='via'||proposal.source==='ring')tab.key='';
      if(proposal.source==='reserve'){reserveDraft.report=null;tab.key='';}
      proposal=null;input.value='';feedback.textContent='战况或受令名单已变，未下令。请按当前情况重新拟令。';
      refresh();return;
    }
    proposal=null;
    const before=C.queues().at(-1)?.number||0;
    if(reserveDraft.report){reserveDraft.report=null;tabs[0].key='';}
    C.submit(raw,{source:'text'});
    const r=C.getLog().at(-1);
    if(r?.text===raw&&['pin','via'].includes(r.missionAction)&&r.acceptedIds?.length){
      const picker=book.querySelector('[data-section="'+r.missionAction+'"]');
      if(picker)picker.open=false;
    }
    feedback.textContent='';
    el(feedback,'b','','上次回执 '+stamp(S.simTime)+'　');
    const full=(r?.text===raw?r.feedback:'已送达。请看军令日志。')||'';
    let body=full;
    if(onDesktop()&&r?.status==='EXECUTED'&&r.acceptedIds?.length>3){
      const names=r.acceptedIds.map(id=>r.entities?.find(e=>e.id===id)?.name);
      const prefix=names.join('、');
      if(names.every(Boolean)&&full.startsWith(prefix)){
        body=names.length+' 队'+full.slice(prefix.length)+(r.excludedIds?.includes(S.commander?.id)?'，不含主将本部':'');
      }
    }
    if(onDesktop())feedback.title=full;
    feedback.appendChild(d.createTextNode(body));
    feedback.scrollTop=0;
    input.value='';input.blur();refresh();globalThis.HBQ_COURT?.update();
    const fresh=C.queues().find(q=>q.number>before);
    const card=tab.id==='queues'&&fresh?pages.querySelector('[data-queue="'+fresh.id+'"]'):
      tab.id==='tasks'&&r?.missionId?pages.querySelector('[data-task="'+r.missionId+'"],[data-split="'+r.missionId+'"]'):null;
    if(card)pages.scrollTop+=card.getBoundingClientRect().top-pages.getBoundingClientRect().top;
  });
  refresh();window.setInterval(refresh,250);
})();
