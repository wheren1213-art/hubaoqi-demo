// 小型层次任务网络求解器。输入是领域表与普通数据，只产生候选步骤，不调执行器。
// 复合任务选择有序方法，原子任务检查前提、占用资源并产生局部效果。
// 后继任务不成立时回溯到最近一个仍有备选的方法。每一分支的状态独立，无需手写撤销。
(function(){
  'use strict';
  function snapshot(value){
    if(Array.isArray(value))return Object.freeze(value.map(snapshot));
    if(value&&typeof value==='object')
      return Object.freeze(Object.fromEntries(Object.entries(value).map(([k,v])=>[k,snapshot(v)])));
    return value;
  }
  const cap=(n,d,max)=>Number.isSafeInteger(n)&&n>0?Math.min(n,max):d;
  function solve(domain,goal,initial,resources,limits={}){
    const nodesMax=cap(limits.nodes,96,256),depthMax=cap(limits.depth,8,16);
    const stepsMax=cap(limits.steps,20,32),traceMax=cap(limits.trace,32,64);
    const trace=[];
    let nodes=0,exhausted=false,reason='',truncated=false;
    function event(name,method,status,detail,depth){
      const row={name,method,status,reason:detail||'',depth};
      if(trace.length<traceMax)trace.push(row);
      else truncated=true;
    }
    function fail(why){
      reason=why;
      return null;
    }
    function spend(){
      if(nodes>=nodesMax){exhausted=true;reason='达到展开节点上限';return false;}
      nodes++;
      return true;
    }
    function visit(todo,state,actions,path){
      if(!todo.length){
        const ok=domain.complete?domain.complete(state):true;
        if(ok!==true){
          const detail=typeof ok==='string'?ok:'计划未满足完成条件';
          event('complete','','reject',detail,0);
          return fail(detail);
        }
        return {actions,path,remaining:state.free};
      }
      if(!spend())return null;
      const [{task,depth},...rest]=todo;
      const name=task?.name;
      const reject=why=>{
        event(name||'?','','reject',why,depth);
        return fail(why);
      };
      if(!name||typeof name!=='string')return reject('缺少任务名');
      if(depth>depthMax)return reject('超过任务层数');
      if(Object.hasOwn(domain.actions,name)){
        if(actions.length>=stepsMax)return reject('超过动作数上限');
        const out=domain.actions[name](state,task);
        if(!out||out.reject)return reject(out?.reject||'动作前提不成立');
        const claims=out.claim||[];
        if(!Array.isArray(claims)||new Set(claims).size!==claims.length||
           claims.some(id=>!state.free.includes(id)))return reject('资源无授权或已分配');
        const free=Object.freeze(state.free.filter(id=>!claims.includes(id)));
        const next=Object.freeze({free,facts:Object.freeze({...state.facts,...snapshot(out.set||{})})});
        const step=snapshot({name,claim:claims,...(out.data?{data:out.data}:{})});
        return visit(rest,next,actions.concat(step),path);
      }
      if(!Object.hasOwn(domain.methods,name))return reject('未登记任务方法');
      const definition=domain.methods[name];
      const methods=typeof definition==='function'?definition(state,task):definition;
      if(!Array.isArray(methods)||!methods.length)return reject('没有候选方法');
      for(const method of methods){
        if(!spend())return null;
        const ok=method.when?method.when(state,task):true;
        if(ok!==true){
          reason=typeof ok==='string'?ok:'方法前提不成立';
          event(name,method.id,'reject',reason,depth);
          continue;
        }
        const subtasks=method.expand(state,task);
        if(!Array.isArray(subtasks)||!subtasks.length||subtasks.length+rest.length>nodesMax){
          reason='方法未提供有效的有限分解';
          event(name,method.id,'reject',reason,depth);
          continue;
        }
        const chosen={name,method:method.id,reason:method.reason||'',depth};
        const next=subtasks.map(item=>({task:snapshot(item),depth:depth+1})).concat(rest);
        const result=visit(next,state,actions,path.concat(chosen));
        if(result)return result;
        event(name,method.id,'backtrack',reason,depth);
        if(exhausted)return null;
      }
      return null;
    }
    let result=null;
    if(!Array.isArray(resources)||resources.some(id=>typeof id!=='string'||!id)||new Set(resources).size!==resources.length)
      reason='资源表无效或重复';
    else {
      const start=Object.freeze({facts:snapshot(initial),free:snapshot(resources)});
      result=visit([{task:snapshot(goal),depth:0}],start,[],[]);
    }
    return {ok:!!result,actions:result?.actions||[],path:result?.path||[],remaining:result?.remaining||[],
      nodes,trace,truncated,exhausted,reason:result?'':reason||'没有可行方案'};
  }
  globalThis.HTN=Object.freeze({solve});
})();
