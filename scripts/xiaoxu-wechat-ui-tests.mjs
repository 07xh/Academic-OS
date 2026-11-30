// Browser-independent smoke test of the existing Tasks page WeChat panel.
// Synthetic only: no school credentials, group messages or real device token.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const handlers={};let calls=[],renderEvents=[],name='本人电脑',verifiedOwner=false;
const host={querySelector:()=>null,innerHTML:''};
const client='wxd_'+'a'.repeat(24);
const candidate='a'.repeat(20);
const token='wxu_'+'s'.repeat(43);
const record={
 id:candidate,title:'实验报告 <script>alert(1)</script>',
 kind:'homework',chatLabel:'测试群',sentAt:'2026-11-04T12:00:00+08:00',
 duePrecision:'date',dueLocalDate:'2026-11-10',reviewStatus:'needs_review'
};
let devices=[],pending=[record];
let tickConnected=false,tickAutoSyncEnabled=false,tickTargetProjectId=null;
let selectedTickProject='school-project';
const json=data=>({ok:true,status:200,headers:{get:()=> 'application/json'},
 json:async()=>data});
const context={
 location:{origin:'https://academic.test'},navigator:{onLine:true,clipboard:{writeText:async()=>{}}},
 XiaoxuOwnerAuth:{connected:()=>verifiedOwner},
 document:{
  hidden:false,getElementById:id=>id==='xuWechatTasksHost'?host:null,
  querySelector:selector=>selector==='[data-xu-tick-project]'?
   {value:selectedTickProject}:{value:name},
  addEventListener(type,fn){(handlers[type]??=[]).push(fn);}
 },
 fetch:async (url,options)=>{
  calls.push({url,options});
  if(url==='/api/v1/wechat/devices'&&options.method==='GET')
   return json({devices});
  if(url==='/api/v1/wechat/candidates?limit=50')
   return json({status:'personal_candidates',items:pending});
  if(url==='/api/v1/wechat/monitor')
   return json({devices:devices.map(d=>({
    id:d.id,cloudState:'recent',lastConfirmedAt:'2026-11-19T12:00:00.000Z',
    confirmedBatches24h:2,pendingCount:1
   }))});
  if(url==='/api/v1/ticktick'&&options.method==='GET')
   return json({
    schema:'xiaoxu/ticktick-connection-v1',connected:tickConnected,
    status:tickConnected?'connected':null,targetProjectId:tickTargetProjectId,
    autoSyncEnabled:tickAutoSyncEnabled,lastAutoSyncAt:null,
    lastAutoSyncResult:null,lastAutoSyncError:null
   });
  if(url==='/api/v1/ticktick/projects'&&options.method==='GET')
   return json({schema:'xiaoxu/ticktick-projects-v1',
    projects:[{id:'school-project',name:'学校任务'}]});
  if(url==='/api/v1/ticktick/settings'&&options.method==='POST'){
   const body=JSON.parse(options.body);
   assert.equal(body.targetProjectId,'school-project');
   tickTargetProjectId=body.targetProjectId;
   tickAutoSyncEnabled=body.autoSyncEnabled;
   return json({
    schema:'xiaoxu/ticktick-connection-v1',connected:true,status:'connected',
    targetProjectId:tickTargetProjectId,autoSyncEnabled:tickAutoSyncEnabled
   });
  }
  if(url==='/api/v1/ticktick/sync'&&options.method==='POST'){
   assert.deepEqual(JSON.parse(options.body),{projectId:'school-project'});
   return json({scanned:2,created:1,linked:1,completed:0,skipped:0,
    conflicts:0,uncertain:0,truncated:false});
  }
  if(url==='/api/v1/wechat/devices'&&options.method==='POST'){
   devices=[{id:client,name,lastSeenAt:null,revokedAt:null}];
   return json({device:{id:client,name},token});
  }
  if(url==='/api/v1/wechat/candidates/'+candidate&&options.method==='POST'){
   assert.equal(JSON.parse(options.body).decision,'accept');
   pending=[];return json({id:candidate,status:'accepted',assignmentId:'task-1'});
  }
  throw Error('unexpected API '+url+' '+options.method);
 },
 XiaoxuCloudTasks:{isReady:()=>true,refresh:async()=>{}},
 dispatchEvent:event=>{renderEvents.push(event.type);},
 Event:class Event{constructor(type){this.type=type;}},
 confirm:()=>true,
 console
};
context.globalThis=context;
vm.runInNewContext(readFileSync(new URL('../public/xiaoxu-wechat-sync.js',import.meta.url),'utf8'),
 context,{filename:'xiaoxu-wechat-sync.js'});
const ui=context.XiaoxuWechat;
assert.ok(ui&&typeof ui.panel==='function');
assert.equal(calls.length,0,'importing the UI must never poll personal data');
assert.doesNotMatch(ui.panel(),/确认加入待办/,'before login there is no data to accept');
await ui.refreshIfStale();
assert.equal(calls.length,0,'no private auto read before verified owner login');
verifiedOwner=true;
await ui.refreshIfStale();
assert.equal(calls.length,4,'verified owner reads candidates, devices, cloud monitor and TickTick connection status');
assert.match(ui.panel(),/1 条待确认/);
await ui.refreshIfStale();
assert.equal(calls.length,4,'repeated UI render must not poll within throttle window');
context.document.hidden=true;
await ui.refreshIfStale(0);
assert.equal(calls.length,4,'background tab must not auto poll');
context.document.hidden=false;
assert.match(ui.panel(),/微信待审核/);
assert.match(ui.panel(),/确认加入待办/,'verified owner sees candidates but must manually accept');
const click=async attrs=>{
 const button={
  hasAttribute:k=>Object.hasOwn(attrs,k),
  getAttribute:k=>attrs[k]??null
 };
 for(const handler of handlers.click)
  handler({target:{closest:()=>button},preventDefault:()=>{}});
 // Event handlers intentionally start asynchronous work without awaiting it.
 for(let i=0;i<5;i++)await new Promise(resolve=>setImmediate(resolve));
};
await click({'data-xu-wc-refresh':''});
assert.equal(calls.length,8,'manual refresh remains available');
assert.match(ui.panel(),/确认加入待办/);
assert.ok(ui.panel().includes('&lt;script&gt;'));
assert.ok(!ui.panel().includes('<script>'),'message titles must be escaped');
await click({'data-xu-wc-pair':''});
assert.ok(ui.panel().includes(token),'only newly created token appears in this memory view');
assert.match(ui.panel(),/尚未完成首次云端同步/,
 'a paired device without a cloud receipt must not appear connected');
await click({'data-xu-wc-refresh':''});
assert.match(ui.panel(),/24小时确认 2 批/,'cloud receipt count is visible after refresh');
assert.match(ui.panel(),/最近90分钟有云端确认/,'do not claim real-time PC online');
const pairing=calls.find(x=>x.options.method==='POST'&&x.url==='/api/v1/wechat/devices');
assert.equal(pairing.options.headers.origin,'https://academic.test');
await click({'data-xu-wc-review':candidate,'data-xu-wc-decision':'accept'});
assert.ok(renderEvents.includes('xiaoxu-wechat-task-reviewed'));
assert.doesNotMatch(ui.panel(),/实验报告/,'accepted candidate leaves the review list');
ui.disconnect();
assert.ok(!ui.panel().includes(token),'logout clears one-time secret');
assert.equal(calls.length,15,'logout does not trigger a new server request');
verifiedOwner=false;
await ui.refreshIfStale();
assert.equal(calls.length,15,'logout prevents private automatic reads');

// Connected TickTick account: website settings must persist an explicit
// project before auto-ingest can be enabled, and manual sync remains available.
verifiedOwner=true;
tickConnected=true;
const beforeTickPanel=calls.length;
await ui.refreshIfStale(0);
assert.equal(calls.length,beforeTickPanel+5,
 'connected TickTick reads its project list in addition to WeChat state');
assert.match(ui.panel(),/滴答清单自动接入/);
assert.match(ui.panel(),/保存目标清单/);
await click({'data-xu-tick-save':''});
assert.equal(tickTargetProjectId,'school-project');
assert.equal(tickAutoSyncEnabled,false,'saving a target project does not enable automation');
await click({'data-xu-tick-toggle':''});
assert.equal(tickAutoSyncEnabled,true,'the explicit website switch enables automation');
assert.match(ui.panel(),/已开启/);
await click({'data-xu-tick-sync':''});
assert.ok(calls.some(x=>x.url==='/api/v1/ticktick/sync'&&x.options.method==='POST'),
 'manual sync remains available from the website');
assert.match(ui.panel(),/新建 1 · 已关联 1/);
console.log('微信 App 面板：设备/候选/云端监控、登录门控、手动审核、滴答项目选择、自动开关、手动同步通过');
