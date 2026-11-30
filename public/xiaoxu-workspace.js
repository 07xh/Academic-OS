/* Read-only projections shared by the daily overview and Tasks.
 * No persistence, network calls, authorization, or platform-status mutation. */
(function(root){
 'use strict';
 const names={chaoxing:'学习通',ncwu:'青果教务',second_class:'第二课堂',wechat:'微信',manual:'个人'};
 const sourceKey=(provider,id)=>provider&&id?provider+'|'+id:'';
 const chinaDate=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
 function deadlineOrder(row){
  const instant=row.dueAt?Date.parse(row.dueAt):NaN;
  if(Number.isFinite(instant)){
   const parts=Object.fromEntries(chinaDate.formatToParts(new Date(instant)).map(p=>[p.type,p.value]));
   return {day:parts.year+'-'+parts.month+'-'+parts.day,instant};
  }
  // A date-only task has no known hour. Group it first on its calendar date;
  // never write a guessed time back into the task or its displayed deadline.
  return {day:/^\d{4}-\d{2}-\d{2}$/.test(row.due)?row.due:'9999',instant:null};
 }
 function tasks({local=[],cloud=[],remote=[]}={}, {filter='all',source='all'}={}){
  const rows=[],keys=new Set(),localIds=new Set(local.map(r=>r.id));
  function add(row){
   const key=sourceKey(row.source,row.sourceId);
   if(key&&keys.has(key))return;
   if(key)keys.add(key);
   rows.push(row);
  }
  for(const r of local)add({id:r.id,origin:'local',title:r.title,course:r.course||r.category||'',
   source:r.source||'manual',sourceId:r.sourceId||'',done:r.done===true,
   due:r.due||'',dueAt:r.dueAt||'',platformStatus:r.sourceStatus||'unknown',raw:r});
  for(const r of cloud){
   if(r.legacy_id&&localIds.has(r.legacy_id))continue;
   add({id:r.id,origin:'cloud',title:r.title,course:r.source_course||'',
    source:r.source_provider||'manual',sourceId:r.source_external_id||'',done:r.local_status==='done',
    due:r.due_local_date||'',dueAt:r.due_precision==='exact'?r.due_at_utc||'':'',
    platformStatus:r.platform_status||'unknown',raw:r});
  }
  for(const r of remote){
   if(typeof r.externalId!=='string')continue;
   add({id:r.externalId,origin:'remote',title:r.title,course:r.course||'',source:'chaoxing',
    sourceId:r.externalId,done:false,due:'',dueAt:r.dueAt||'',platformStatus:r.platformStatus||'unknown',raw:r});
  }
  return rows.filter(r=>(filter==='open'?!r.done:filter==='done'?r.done:true)&&
   (source==='all'||r.source===source)).map(row=>({row,deadline:deadlineOrder(row)}))
   .sort((a,b)=>Number(a.row.done)-Number(b.row.done)||a.deadline.day.localeCompare(b.deadline.day)||
    (a.deadline.instant===null?b.deadline.instant===null?0:-1:b.deadline.instant===null?1:a.deadline.instant-b.deadline.instant)||
    String(a.row.id).localeCompare(String(b.row.id))).map(entry=>entry.row);
 }
 const platformLabels=Object.freeze({todo:'待提交',submitted:'已提交',graded:'已批阅',returned:'已退回'});
 const submitted=status=>status==='submitted'||status==='graded';
 const auditLabels=Object.freeze({
  review:'状态有差异',conflict:'平台记录有差异',missing:'缺少对照',aligned:'状态一致',personal:'个人事项'
 });
 const auditDateTime=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',
  day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
 function taskAudit(input,filter={}){
  const {source='all',result='all',from='',through='',trustedRemote=false}=filter;
  const evidence=new Map();
  function addEvidence(id,status,origin){
   if(!/^work:\d{1,24}:\d{1,24}:\d{1,24}$/.test(id)||!Object.hasOwn(platformLabels,status))return;
   const observations=evidence.get(id)||[];
   observations.push({status,origin});
   evidence.set(id,observations);
  }
  for(const row of input.cloud){
   if(row.source_provider==='chaoxing'&&row.kind==='platform'){
    addEvidence(row.source_external_id,row.platform_status,'云端作业记录');
   }
  }
  if(trustedRemote){
   for(const row of input.remote)addEvidence(row.externalId,row.platformStatus,'授权作业快照');
  }
  return tasks(input,{source}).map(row=>{
   const deadline=deadlineOrder(row);
   const day=deadline.day==='9999'?'':deadline.day;
   const observations=row.source==='chaoxing'?evidence.get(row.sourceId)||[]:[];
   const official=observations.at(-1);
   const personal=row.origin!=='remote';
   const school=['chaoxing','ncwu','second_class'].includes(row.source);
   const conflict=official&&observations.some(entry=>submitted(entry.status)!==submitted(official.status));
   const difference=conflict?'conflict':!school?'personal':!official||!personal?'missing':
    row.done===submitted(official.status)?'aligned':'review';
   const platform=conflict?observations.map(entry=>entry.origin+'：'+platformLabels[entry.status]).join(' / '):
    official?platformLabels[official.status]+' · '+official.origin:school?'未取得可核对的状态':'—';
   return {title:row.title,course:row.course,source:row.source,day,
    sourceLabel:names[row.source]||row.source,
    personal:personal?(row.done?'已标记完成':'未标记完成')+' · '+(row.origin==='local'?'浏览器':'云端'):'无个人标记',
    deadline:deadline.instant!==null?auditDateTime.format(new Date(deadline.instant)):day?day+'（时间未知）':'未取得',
    platform,difference,label:auditLabels[difference]};
  }).filter(row=>(result==='all'||row.difference===result)&&
   (!from||row.day&&row.day>=from)&&(!through||row.day&&row.day<=through));
 }
 function taskAuditCsv(rows){
  function cell(value){
   const raw=String(value??'');
   const safe=/^[\t\r\n]|^[\s\uFEFF]*[=+@-]/u.test(raw.normalize('NFKC'))?"'"+raw:raw;
   return '"'+safe.replaceAll('"','""')+'"';
  }
  const header=['任务','课程','来源','截止（北京时间）','个人标记','平台记录','核对结果'];
  return '\uFEFF'+[header,...rows.map(row=>[row.title,row.course,row.sourceLabel,row.deadline,row.personal,row.platform,row.label])]
   .map(line=>line.map(cell).join(',')).join('\r\n')+'\r\n';
 }
 function courses({classes=[],calendarEvents=[]}={},date,day){
  return [...classes.filter(r=>r.day===day).map(r=>({...r,origin:'local'})),
   ...calendarEvents.filter(r=>r.date===date).map(r=>({...r,day,origin:'calendar'}))]
   .sort((a,b)=>String(a.start).localeCompare(String(b.start)));
 }
 root.XiaoxuWorkspace=Object.freeze({tasks,courses,names,taskAudit,taskAuditCsv,auditLabels});
})(globalThis);
