/* Read-only TickTick dashboard for the existing Tasks page.
 * Uses the owner's separately authorized TickTick connection. No task mutations.
 */
(function(root){
 'use strict';
 let data=null,loading=false,error='',errorCode='',lastReadAt=0,view='open',generation=0;
 const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({
  '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
 }[c]));
 const connected=()=>root.XiaoxuOwnerAuth?.connected?.()===true;
 function when(value){
  if(typeof value!=='string'||!Number.isFinite(Date.parse(value)))return '';
  return new Intl.DateTimeFormat('zh-CN',{
   timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',
   hour:'2-digit',minute:'2-digit'
  }).format(new Date(value));
 }
 function dueLabel(row){
  if(row.dueAt)return '截止 '+when(row.dueAt);
  if(row.dueDate)return '截止 '+row.dueDate+'（时间未知）';
  return '未设置截止日期';
 }
 function messageFor(code){
  const messages={
   connection_not_found:'尚未在校序绑定滴答清单。请前往「我的 → 数据连接」完成授权。',
   ticktick_target_project_not_set:'已连接滴答清单，但还没有选择目标清单。',
   ticktick_project_not_found:'保存的目标清单已不存在，请刷新项目列表并重新选择。',
   ticktick_unauthorized:'滴答清单授权已失效，请重新连接。',
   ticktick_dashboard_unavailable:'暂时无法读取滴答清单，请稍后重试。'
  };
  return messages[code]||'读取滴答清单失败，请检查连接状态后重试。';
 }
 async function refresh(){
  if(loading)return false;
  if(!connected()){disconnect();return false;}
  loading=true;error='';errorCode='';const turn=++generation;update();
  try{
   const response=await fetch('/api/v1/ticktick/tasks',{
    method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error',
    headers:{accept:'application/json'}
   });
   if(!(response.headers.get('content-type')||'').toLowerCase().includes('application/json'))
    throw Error('ticktick_dashboard_unavailable');
   const result=await response.json();
   if(!response.ok)throw Error(result?.error||'ticktick_dashboard_unavailable');
   if(turn!==generation)return false;
   if(result?.schema!=='xiaoxu/ticktick-dashboard-v1'||
      !result.project||!Array.isArray(result.openTasks)||!Array.isArray(result.completedTasks))
    throw Error('ticktick_dashboard_unavailable');
   data=result;lastReadAt=Date.now();return true;
  }catch(e){
   if(turn===generation){errorCode=String(e?.message||'');error=messageFor(errorCode);}
   return false;
  }finally{
   if(turn===generation){loading=false;update();}
  }
 }
 async function refreshIfStale(minAgeMs=30000){
  if(loading||Date.now()-lastReadAt<minAgeMs)return false;
  return refresh();
 }
 function taskRows(rows,completed){
  if(!rows.length)return '<p class="empty">'+(completed?'最近30天没有已完成任务。':'当前清单没有未完成任务。')+'</p>';
  return '<div class="xu-ticktick-rows">'+rows.map(row=>
   '<article class="task-item xu-ticktick-row">'+
    '<div class="task-main"><div class="entry-title">'+esc(row.title)+'</div>'+
    '<div class="entry-sub">'+esc(completed?
     (row.completedAt?'完成于 '+when(row.completedAt):
      row.completedDate?'完成于 '+row.completedDate+'（时间未知）':'已完成'):
     dueLabel(row))+'</div></div>'+
    '<span class="pill">'+(completed?'已完成':'未完成')+'</span>'+
   '</article>'
  ).join('')+'</div>';
 }
 function panel(){
  if(!connected()){
   return '<section class="card xu-ticktick-board" aria-label="滴答清单只读看板">'+
    '<div class="card-header"><span class="card-title">滴答清单看板</span><span class="pill">只读</span></div>'+
    '<p class="small muted">登录校序并在「我的 → 数据连接」绑定滴答清单、选择目标清单后，这里会显示真实任务。此面板只读取，不会修改滴答清单。</p>'+
    '<a class="action-link" href="#settings">打开数据连接</a></section>';
  }
  if(!data){
   return '<section class="card xu-ticktick-board" aria-label="滴答清单只读看板">'+
    '<div class="card-header"><span class="card-title">滴答清单看板</span><span class="pill">只读</span></div>'+
    (error?'<p class="small xu-private-error" role="alert">'+esc(error)+'</p>'+
      (['connection_not_found','ticktick_target_project_not_set','ticktick_project_not_found','ticktick_unauthorized'].includes(errorCode)?
       '<a class="action-link" href="#settings">打开数据连接</a>':''):
     '<p class="small muted">读取本人已选定的滴答清单…</p>')+
    '<div class="button-row"><button type="button" class="secondary" data-xu-tick-board-refresh '+(loading?'disabled':'')+'>重新读取</button></div></section>';
  }
  const rows=view==='open'?data.openTasks:data.completedTasks;
  const fetched=when(data.fetchedAt);
  return '<section class="card xu-ticktick-board" aria-label="滴答清单只读看板">'+
   '<div class="card-header"><span class="card-title">滴答清单看板</span><span class="pill">只读</span></div>'+
   '<p class="small muted">目标清单：'+esc(data.project.name)+' · 读取于 '+esc(fetched||'时间未知')+'</p>'+
   '<div class="list-controls v4-filters" role="group" aria-label="滴答任务状态">'+
    '<button type="button" class="filter-btn '+(view==='open'?'active':'')+'" data-xu-tick-view="open" aria-pressed="'+(view==='open')+'">未完成 '+data.counts.open+'</button>'+
    '<button type="button" class="filter-btn '+(view==='completed'?'active':'')+'" data-xu-tick-view="completed" aria-pressed="'+(view==='completed')+'">近30天已完成 '+data.counts.completed+'</button>'+
   '</div>'+
   (error?'<p class="small xu-private-error" role="alert">'+esc(error)+'</p>':'')+
   taskRows(rows,view==='completed')+
   (data.truncated?'<p class="small muted">任务较多，当前仅展示部分记录。</p>':'')+
   '<div class="button-row"><button type="button" class="secondary" data-xu-tick-board-refresh '+(loading?'disabled':'')+'>'+(loading?'读取中…':'刷新滴答清单')+'</button></div>'+
   '<p class="tiny muted">数据来自滴答清单官方 MCP；这里只读展示，不提供新增、编辑、完成或删除操作。</p>'+
  '</section>';
 }
 function update(){
  const host=document.getElementById('xuTickTickDashboardHost');
  if(host)host.innerHTML=panel();
 }
 function disconnect(){
  generation++;data=null;loading=false;error='';errorCode='';lastReadAt=0;view='open';update();
 }
 document.addEventListener('click',event=>{
  const button=event.target.closest('[data-xu-tick-board-refresh],[data-xu-tick-view]');
  if(!button)return;
  if(button.hasAttribute('data-xu-tick-board-refresh')){
   event.preventDefault();void refresh();return;
  }
  const next=button.getAttribute('data-xu-tick-view');
  if(next==='open'||next==='completed'){view=next;update();}
 });
 root.XiaoxuTickTickDashboard=Object.freeze({
  panel,refresh,refreshIfStale,disconnect
 });
})(globalThis);
