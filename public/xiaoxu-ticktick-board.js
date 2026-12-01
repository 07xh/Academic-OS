/* TickTick read-only board. Tasks remain owned by TickTick; this UI has no mutation controls. */
(function(root){
 'use strict';
 const host=()=>document.getElementById('xuTickTickBoardHost');
 const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 let data=null,busy=false,error='',generation=0,lastReadAt=0,filter='open',query='';
 function date(value){
  if(!value||!Number.isFinite(Date.parse(value)))return '无截止日期';
  return new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}).format(new Date(value));
 }
 function rows(){
  if(!data)return [];
  const needle=query.trim().toLocaleLowerCase();
  return (data.tasks||[]).filter(task=>{
   const open=task.status!==2&&task.status!==-1;
   if(filter==='open'&&!open)return false;
   if(filter==='done'&&open)return false;
   return !needle||[task.title,task.content,task.projectName,(task.tags||[]).join(' ')].join(' ').toLocaleLowerCase().includes(needle);
  }).sort((a,b)=>{
   const aDone=a.status===2,bDone=b.status===2;
   if(aDone!==bDone)return aDone?1:-1;
   const ad=Date.parse(a.dueDate||'')||Infinity,bd=Date.parse(b.dueDate||'')||Infinity;
   return ad-bd;
  });
 }
 function panel(){
  const tasks=rows(),counts=data?.counts||{open:0,completed:0,total:0};
  return '<section class="card xu-ticktick-board" aria-label="滴答清单只读看板">'+
   '<div class="card-header"><div><span class="card-title">滴答清单</span><p class="small muted">唯一任务数据源 · 校序只读</p></div>'+
   '<span class="pill">'+(data?'已读取':'未连接')+'</span></div>'+
   (data?'<div class="xu-tt-metrics"><span><strong>'+counts.open+'</strong> 待完成</span><span><strong>'+counts.completed+'</strong> 近30天已完成</span><span><strong>'+data.projects.length+'</strong> 清单</span></div>':'')+
   (error?'<p class="small" role="alert">'+esc(error)+'</p>':'')+
   '<div class="button-row"><button type="button" class="secondary" data-tt-refresh '+(busy?'disabled':'')+'>'+(busy?'读取中…':'刷新滴答数据')+'</button>'+
   '<a class="action-link" href="https://dida365.com" target="_blank" rel="noopener noreferrer">打开滴答清单 ↗</a></div>'+
   (data?'<div class="xu-tt-filters"><label>状态<select data-tt-filter><option value="open" '+(filter==='open'?'selected':'')+'>待完成</option><option value="done" '+(filter==='done'?'selected':'')+'>近30天已完成</option><option value="all" '+(filter==='all'?'selected':'')+'>全部</option></select></label>'+
    '<label>搜索<input data-tt-search type="search" maxlength="80" value="'+esc(query)+'" placeholder="任务标题、清单或标签"></label></div>'+
    (tasks.length?'<div class="xu-tt-list">'+tasks.slice(0,200).map(task=>
     '<article class="xu-tt-task"><div class="xu-tt-task-main"><strong>'+esc(task.title)+'</strong>'+
     '<span class="small muted">'+esc(task.projectName||'收件箱')+' · '+esc(task.status===2?'已完成':task.status===-1?'已放弃':date(task.dueDate))+'</span>'+
     (task.tags?.length?'<span class="tiny muted">'+esc(task.tags.join(' · '))+'</span>':'')+
     '</div><span class="pill">'+(task.status===2?'完成':task.status===-1?'放弃':'待办')+'</span></article>').join('')+'</div>':
     '<p class="empty">当前筛选没有任务。</p>')+
    (tasks.length>200?'<p class="tiny muted">当前显示前 200 条；完整任务请在滴答清单中查看。</p>':'')+
    '<p class="tiny muted">只读取清单、任务、截止日期和状态。校序不提供完成、编辑、删除或新建操作。已完成任务仅查询最近 30 天。</p>'
    :'<p class="small muted">通过校序账号读取滴答清单中的任务。</p>')+
   '</section>';
 }
 function update(){const el=host();if(el)el.innerHTML=panel();}
 async function refresh(){
  if(busy)return false;
  busy=true;error='';const turn=++generation;update();
  try{
   const response=await fetch('/api/v1/ticktick/readonly',{method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error',headers:{accept:'application/json'}});
   const body=await response.json().catch(()=>null);
   if(!response.ok){
    const messages={
     ticktick_not_configured:'滴答看板缺少生产环境令牌配置。',
     ticktick_auth_failed:'滴答拒绝了校序服务端的访问令牌。',
     ticktick_service_unavailable:'滴答接口暂时不可用。',
     ticktick_connection_failed:'校序服务端无法连接滴答。',
     ticktick_read_tool_unavailable:'滴答缺少看板所需的只读工具。',
     ticktick_tool_failed:'滴答执行只读查询失败。'
    };
    if(response.status===401||response.status===403)throw Error('校序登录状态已失效，请重新登录后刷新。');
    throw Error(messages[body?.error]||(response.status>=500?'校序看板网关异常，请稍后刷新。':'读取滴答任务失败，请稍后重试。'));
   }
   if(!body||body.readOnly!==true||!Array.isArray(body.tasks)||!Array.isArray(body.projects))throw Error('滴答接口返回格式不正确。');
   if(turn!==generation)return false;
   data=body;lastReadAt=Date.now();error='';return true;
  }catch(e){if(turn===generation)error=String(e.message||'读取失败');return false;}
  finally{if(turn===generation){busy=false;update();}}
 }
 function refreshIfStale(minAgeMs=120000){
  if(root.XiaoxuOwnerAuth?.connected?.()!==true||document.hidden||navigator.onLine===false||!host()||busy||Date.now()-lastReadAt<minAgeMs)return Promise.resolve(false);
  return refresh();
 }
 function disconnect(){generation++;data=null;busy=false;error='';lastReadAt=0;update();}
 document.addEventListener('click',e=>{const button=e.target.closest('[data-tt-refresh]');if(button)void refresh();});
 document.addEventListener('change',e=>{if(e.target.matches('[data-tt-filter]')){filter=e.target.value;update();}});
 document.addEventListener('input',e=>{if(e.target.matches('[data-tt-search]')){query=e.target.value;const pos=e.target.selectionStart;update();const next=host()?.querySelector('[data-tt-search]');next?.focus();next?.setSelectionRange(pos,pos);}});
 window.addEventListener('xiaoxu-owner-auth-changed',e=>{if(e.detail?.authenticated===true&&host())void refreshIfStale(0);else if(e.detail?.authenticated!==true)disconnect();});
 root.XiaoxuTickTickBoard=Object.freeze({panel,refresh,refreshIfStale,disconnect});
})(globalThis);
