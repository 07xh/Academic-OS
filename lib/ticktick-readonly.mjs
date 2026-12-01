// Read-only TickTick MCP bridge for the Academic OS web dashboard.
// This module intentionally exposes only list/search/read operations.
// No task mutation tool name is accepted or forwarded.
const ENDPOINT='https://mcp.dida365.com';
const PROTOCOL='2025-03-26';
const ALLOWED=new Set([
 'list_projects',
 'filter_tasks',
 'list_completed_tasks_by_date'
]);
const MAX_BODY=2_000_000;
export class TickTickReadError extends Error{
 constructor(code,status=424){super(code);this.name='TickTickReadError';this.code=code;this.status=status;}
}
function parseResponse(text,contentType){
 if(!text)return null;
 if(contentType.includes('text/event-stream')){
  const events=text.split(/\r?\n\r?\n/);
  for(const event of events){
   const data=event.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trim()).join('\n');
   if(data){try{return JSON.parse(data);}catch{}}
  }
  return null;
 }
 try{return JSON.parse(text);}catch{throw new TickTickReadError('ticktick_invalid_mcp_response');}
}
function extractResult(value){
 if(value?.isError)throw new TickTickReadError('ticktick_tool_failed');
 if(value&&Object.hasOwn(value,'structuredContent'))return value.structuredContent;
 const text=(value?.content||[]).filter(x=>x.type==='text').map(x=>x.text).join('\n');
 if(!text)return value;
 try{return JSON.parse(text);}catch{return {text};}
}
function arr(value){
 if(Array.isArray(value))return value;
 if(Array.isArray(value?.result))return value.result;
 if(Array.isArray(value?.tasks))return value.tasks;
 if(Array.isArray(value?.items))return value.items;
 if(Array.isArray(value?.projects))return value.projects;
 return [];
}
function cleanTask(task,projectName=''){
 if(!task||typeof task!=='object')return null;
 const id=String(task.id||task.taskId||'');
 const title=String(task.title||'').trim().slice(0,300);
 if(!id||!title)return null;
 const status=Number(task.status);
 return {
  id:id.slice(0,128),projectId:String(task.projectId||'').slice(0,128),
  projectName:String(task.projectName||projectName||'').slice(0,100),
  title,content:String(task.content||task.desc||'').slice(0,1200),
  dueDate:typeof task.dueDate==='string'?task.dueDate:null,
  startDate:typeof task.startDate==='string'?task.startDate:null,
  priority:Number.isFinite(Number(task.priority))?Number(task.priority):0,
  progress:Number.isFinite(Number(task.progress))?Number(task.progress):0,
  status:Number.isFinite(status)?status:0,
  completedTime:typeof task.completedTime==='string'?task.completedTime:null,
  tags:Array.isArray(task.tags)?task.tags.filter(x=>typeof x==='string').slice(0,20):[],
  url:typeof task.url==='string'&&/^https:\/\//.test(task.url)?task.url:null
 };
}
export async function readTickTickBoard(env,{fetchImpl=(url,options)=>globalThis.fetch(url,options),now=()=>new Date()}={}){
 const token=env?.TICKTICK_MCP_TOKEN;
 if(typeof token!=='string'||token.length<20||token.length>4096)
  throw new TickTickReadError('ticktick_not_configured',503);
 let nextId=0,sessionId='',protocol=PROTOCOL,stage='initialize';
 async function rpc(method,params,{notification=false}={}){
  stage=method==='tools/call'?params.name:method;
  const id=notification?undefined:++nextId;
  const payload={jsonrpc:'2.0',method,...(notification?{}:{id}),...(params?{params}:{})};
  const response=await fetchImpl(ENDPOINT,{
   method:'POST',redirect:'manual',signal:AbortSignal.timeout(18000),
   headers:{
    'authorization':'Bearer '+token,
    'content-type':'application/json',
    'accept':'application/json, text/event-stream',
    'mcp-protocol-version':protocol,
    ...(sessionId?{'mcp-session-id':sessionId}:{})
   },
   body:JSON.stringify(payload)
  });
  if(response.status===401||response.status===403)throw new TickTickReadError('ticktick_auth_failed');
  if(notification&&[200,202,204].includes(response.status))return null;
  if(!response.ok)throw new TickTickReadError('ticktick_service_unavailable');
  const sid=response.headers.get('mcp-session-id');if(sid)sessionId=sid;
  const text=await response.text();
  if(text.length>MAX_BODY)throw new TickTickReadError('ticktick_response_too_large');
  const rpcResponse=parseResponse(text,response.headers.get('content-type')||'');
  if(notification)return null;
  if(!rpcResponse)return null;
  if(rpcResponse.error)throw new TickTickReadError('ticktick_mcp_error');
  if(rpcResponse.id!==id)throw new TickTickReadError('ticktick_mcp_id_mismatch');
  return rpcResponse.result;
 }
 try{
  const init=await rpc('initialize',{
   protocolVersion:PROTOCOL,capabilities:{},clientInfo:{name:'xiaoxu-readonly-dashboard',version:'1.0.0'}
  });
  if(!init?.protocolVersion)throw new TickTickReadError('ticktick_initialize_failed');
  protocol=init.protocolVersion;
  await rpc('notifications/initialized',undefined,{notification:true});
  const listed=await rpc('tools/list',{});
  const tools=new Set((listed?.tools||[]).map(x=>x.name));
  const call=async(name,args)=>{
   if(!ALLOWED.has(name)||!tools.has(name))throw new TickTickReadError('ticktick_read_tool_unavailable');
   const result=await rpc('tools/call',{name,arguments:args});
   return extractResult(result);
  };
  const projectData=await call('list_projects',{});
  const projects=arr(projectData).slice(0,80).map(p=>({
   id:String(p.id||''),name:String(p.name||'未命名清单').slice(0,100),closed:p.closed===true
  })).filter(p=>p.id&&!p.closed);
  const current=now();
  if(!(current instanceof Date)||!Number.isFinite(current.getTime()))throw new TickTickReadError('ticktick_clock_invalid',500);
  const start=new Date(current.getTime()-30*86400000).toISOString();
  const end=new Date(current.getTime()+86400000).toISOString();
  // Keep calls sequential on the same MCP session; some streamable HTTP
  // servers serialize tool dispatch per session.
  const openData=await call('filter_tasks',{filter:{status:[0]},client_timezone:'Asia/Shanghai'});
  const doneData=await call('list_completed_tasks_by_date',{search:{startDate:start,endDate:end},client_timezone:'Asia/Shanghai'});
  const open=arr(openData).map(task=>cleanTask(task,projects.find(p=>p.id===String(task.projectId||''))?.name||'')).filter(Boolean);
  const done=arr(doneData).map(task=>cleanTask(task,projects.find(p=>p.id===String(task.projectId||''))?.name||'')).filter(Boolean);
  const unique=new Map();
  for(const task of [...open,...done])unique.set(task.id,task);
  const tasks=[...unique.values()];
  return {
   source:'ticktick_mcp_readonly',readOnly:true,asOf:current.toISOString(),
   projects:projects.map(p=>({id:p.id,name:p.name})),
   counts:{total:tasks.length,open:tasks.filter(t=>t.status!==2&&t.status!==-1).length,
    completed:tasks.filter(t=>t.status===2).length},
   tasks
  };
 }catch(error){
  const failure=error instanceof TickTickReadError?error:new TickTickReadError('ticktick_connection_failed');
  failure.stage=stage;
  throw failure;
 }
}
