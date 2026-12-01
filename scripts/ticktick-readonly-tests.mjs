import assert from 'node:assert/strict';
import {readTickTickBoard,TickTickReadError} from '../lib/ticktick-readonly.mjs';
const env={TICKTICK_MCP_TOKEN:'test-token-value-that-is-not-real'};
let calls=[];
const fetchImpl=async(_url,options)=>{
 assert.equal(options.redirect,'manual','Workers fetch must explicitly refuse to follow redirects');
 const body=JSON.parse(options.body);calls.push(body.method);
 if(body.method==='notifications/initialized')assert.equal(Object.hasOwn(body,'id'),false,'MCP notifications must not carry request IDs');
 const json=(result,session='test-session')=>new Response(JSON.stringify({jsonrpc:'2.0',id:body.id,result}),{
  headers:{'content-type':'application/json','mcp-session-id':session}
 });
 if(body.method==='initialize')return json({protocolVersion:'2025-03-26',capabilities:{},serverInfo:{name:'test',version:'1'}});
 if(body.method==='notifications/initialized')return new Response(null,{status:202});
 if(body.method==='tools/list')return json({tools:[
  {name:'list_projects'},{name:'filter_tasks'},{name:'list_completed_tasks_by_date'},
  {name:'create_task'},{name:'complete_task'}
 ]});
 if(body.method==='tools/call'){
  const name=body.params.name;
  if(name==='list_projects')return json({content:[{type:'text',text:JSON.stringify([{id:'p1',name:'学习'}])}]});
  if(name==='filter_tasks')return json({content:[{type:'text',text:JSON.stringify([{id:'t1',projectId:'p1',title:'高数作业',status:0}])}]});
  if(name==='list_completed_tasks_by_date')return json({content:[{type:'text',text:JSON.stringify([{id:'t2',projectId:'p1',title:'英语作业',status:2}])}]});
 }
 throw Error('unexpected RPC '+body.method);
};
const result=await readTickTickBoard(env,{fetchImpl,now:()=>new Date('2026-11-30T12:00:00Z')});
assert.equal(result.readOnly,true);
assert.equal(result.counts.open,1);
assert.equal(result.counts.completed,1);
assert.equal(result.tasks.length,2);
assert.equal(calls.includes('tools/list'),true);
assert.equal(calls.filter(x=>x==='tools/call').length,3);
assert.equal(calls.includes('tools/call')&&calls.includes('notifications/initialized'),true);
assert.equal(calls.some(x=>x==='create_task'||x==='complete_task'||x==='create_project'),false);
await assert.rejects(()=>readTickTickBoard({}, {fetchImpl}),e=>e instanceof TickTickReadError&&e.code==='ticktick_not_configured');
const rejectedToken=async()=>new Response('unauthorized',{status:401});
await assert.rejects(()=>readTickTickBoard(env,{fetchImpl:rejectedToken}),e=>
 e instanceof TickTickReadError&&e.code==='ticktick_auth_failed'&&e.status===424&&e.stage==='initialize');
const edgeFailure=async()=>{throw new TypeError('sanitized fixture: network error');};
await assert.rejects(()=>readTickTickBoard(env,{fetchImpl:edgeFailure}),e=>
 e instanceof TickTickReadError&&e.code==='ticktick_connection_failed'&&e.status===424&&e.stage==='initialize');
// workerd's native fetch rejects calls without the global receiver.
const nativeFetch=globalThis.fetch;
try{
 globalThis.fetch=function(url,options){
  assert.equal(this,globalThis,'Workers fetch must receive its global receiver');
  return fetchImpl(url,options);
 };
 const workerResult=await readTickTickBoard(env);
 assert.equal(workerResult.counts.total,2);
}finally{
 globalThis.fetch=nativeFetch;
}
let redirectAttempts=0;
await assert.rejects(()=>readTickTickBoard(env,{fetchImpl:async(_url,options)=>{
 redirectAttempts++;
 assert.equal(options.redirect,'manual');
 return new Response(null,{status:302,headers:{location:'https://other.example/'}});
}}),e=>e.code==='ticktick_service_unavailable'&&e.stage==='initialize');
assert.equal(redirectAttempts,1,'A redirect must not forward the bearer token');
console.log('TickTick read-only MCP tests passed');
