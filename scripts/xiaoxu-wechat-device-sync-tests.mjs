import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {webcrypto} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {
 createWechatDevice,authenticateWechatDevice,listWechatDevices,revokeWechatDevice,WechatDeviceError
} from '../lib/academic-wechat-device-sync.mjs';

import {listWechatControls,pollWechatControl,reportWechatControl,saveWechatControl}
 from '../lib/academic-wechat-control.mjs';
import {onRequestPost as controlRoute,onRequestPatch as controlPatch} from '../functions/api/v1/wechat/control.js';
import {onRequestPost as devicePairRoute} from '../functions/api/v1/wechat/devices.js';
import {onRequestGet as retiredCandidatesGet} from '../functions/api/v1/wechat/candidates.js';
import {onRequestPost as retiredCandidatePost} from '../functions/api/v1/wechat/candidates/[id].js';
import {onRequest as retiredIngest} from '../functions/api/v1/wechat/ingest.js';
import {onRequestGet as retiredMonitorGet} from '../functions/api/v1/wechat/monitor.js';

globalThis.crypto??=webcrypto;
const sqlite=new DatabaseSync(':memory:');
sqlite.exec('PRAGMA foreign_keys=ON');
for(const name of [
 '0001_academic_core.sql','0002_academic_legacy_links.sql',
 '0003_academic_verified_snapshots.sql','0004_academic_source_course.sql',
 '0005_academic_workspace.sql','0021_academic_wechat_devices.sql',
 '0020_academic_wechat_control.sql'
]) sqlite.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
const db={
 prepare(sql){let params=[];return{
  bind(...args){params=args;return this;},
  first(){return sqlite.prepare(sql).get(...params)??null;},
  all(){return {results:sqlite.prepare(sql).all(...params)};},
  run(){return {meta:{changes:Number(sqlite.prepare(sql).run(...params).changes)}};}
 };},
 async batch(statements){sqlite.exec('BEGIN');try{
  const result=statements.map(x=>x.run());sqlite.exec('COMMIT');return result;
 }catch(error){sqlite.exec('ROLLBACK');throw error;}}
};
const owner='owner-a',str=n=>String(n).repeat(20);
const paired=await createWechatDevice(db,owner,{name:'我的 Windows 电脑'});
assert.ok(/^wxu_[A-Za-z0-9_-]{43}$/.test(paired.token));
assert.equal((await listWechatDevices(db,owner)).length,1);
assert.ok(!JSON.stringify(await listWechatDevices(db,owner)).includes(paired.token),
 'only the initial pairing response exposes the token');
assert.ok(!JSON.stringify(sqlite.prepare('SELECT * FROM academic_wechat_devices').all()).includes(paired.token),
 'the database stores only token digests');
const device=await authenticateWechatDevice(db,'Bearer '+paired.token);
assert.equal(device.userId,owner);
const refused=async(promise,code)=>assert.rejects(promise,e=>e instanceof WechatDeviceError&&e.code===code);
await refused(authenticateWechatDevice(db,'Bearer fake'),'device_unauthorized');
const groupA='a'.repeat(43),groupB='b'.repeat(43);
const roster=[{key:groupA,label:'高数'},{key:groupB,label:'电路'}];
const defaultControl=await pollWechatControl(db,device,roster);
assert.equal(defaultControl.policy.start,420);
assert.equal((await listWechatControls(db,'owner-b')).length,0);
await refused(saveWechatControl(db,'owner-b',{id:device.id,revision:1,run:true}),'device_not_managed');
await refused(saveWechatControl(db,owner,{id:device.id,revision:1,
 policy:{...defaultControl.policy,disabledGroups:['c'.repeat(43)]}}),'invalid_groups');
const changedControl=await saveWechatControl(db,owner,{id:device.id,revision:1,policy:{
 ...defaultControl.policy,start:480,end:1260,interval:45,disabledGroups:[groupB],
}});
assert.equal(changedControl.revision,2);
assert.equal(changedControl.appliedRevision,0,'saved policy is not an applied policy');
const report=(state,request=0,counts={})=>reportWechatControl(db,device,{
 op:'report',revision:2,state,request,counts
});
await refused(reportWechatControl(db,device,{op:'report',revision:1,state:'complete',request:0,counts:{}}),'policy_changed');
await report('waiting');
assert.equal((await listWechatControls(db,owner))[0].appliedRevision,2);
const queued=await saveWechatControl(db,owner,{id:device.id,revision:2,run:true});
assert.equal(queued.waitingForRun,true);
await saveWechatControl(db,owner,{id:device.id,revision:2,run:true});
const updated=await pollWechatControl(db,device,roster);
assert.equal(updated.request,1,'duplicate clicks reuse the pending request');
await report('running',1);
await refused(report('running',1),'request_changed');
await report('complete',0,{[groupA]:0});
const complete=(await listWechatControls(db,owner))[0];
assert.equal(complete.lastRun.state,'complete');
assert.equal(complete.lastRun.count,0);
assert.equal(complete.groupMetrics[groupA].count,0);
assert.equal(complete.waitingForRun,false);
assert.equal(complete.groupMetrics[groupB],undefined);
await assert.rejects(saveWechatControl(db,owner,{id:device.id,revision:1,run:true}),/policy_changed/);
const noAccess=new Proxy({}, {get(){throw new Error('retired endpoints must not access request, auth or D1');}});
const snapshot=()=>JSON.stringify({devices:sqlite.prepare('SELECT * FROM academic_wechat_devices').all(),controls:sqlite.prepare('SELECT * FROM academic_wechat_controls').all()});
const beforeRetirement=snapshot();
for(const [name,handler] of [['device pairing',devicePairRoute],['owner policy write',controlPatch],['device poll/report',controlRoute]]){
 const response=await handler(noAccess);
 assert.equal(response.status,410,name+' must fail before touching request/auth/database');
 const body=await response.json();
 assert.equal(body.error,'wechat_control_retired');
 assert.equal(body.canonical,'wechat-cloud');
}
assert.equal(snapshot(),beforeRetirement,'retired HTTP writes must preserve device and policy data');
console.log('微信管理：设备归属、群范围、版本回执、请求去重及空结果回执通过');
await refused(revokeWechatDevice(db,'owner-b',device.id),'device_not_found');
assert.equal((await revokeWechatDevice(db,owner,device.id)).revoked,true);
await refused(authenticateWechatDevice(db,'Bearer '+paired.token),'device_unauthorized');
assert.ok((await listWechatDevices(db,owner))[0].revokedAt);
for (const [name,response] of [
 ['candidate list',await retiredCandidatesGet()],
 ['candidate review write',await retiredCandidatePost()],
 ['legacy candidate monitor',await retiredMonitorGet()]
]) {
 assert.equal(response.status,410,name+' must stay retired');
 assert.equal((await response.json()).canonical,'ticktick',name+' must direct callers to TickTick');
}
for (const method of ['GET','POST','PUT','PATCH','DELETE','OPTIONS']) {
 const response=await retiredIngest({request:new Request(
  'https://academic.example/api/v1/wechat/ingest',{method}
 )});
 assert.equal(response.status,410,'D1 ingest '+method+' must stay retired');
 assert.equal((await response.json()).canonical,'ticktick',
  'D1 ingest '+method+' must direct callers to TickTick');
}
const legacyTables=sqlite.prepare(
 "SELECT name FROM sqlite_master WHERE type='table' AND name IN ("+
 "'academic_wechat_batches','academic_wechat_candidates','academic_wechat_candidate_links') ORDER BY name"
).all();
assert.deepEqual(legacyTables,[],
 'fresh device/control setup must not provision retired D1 task tables');
assert.equal(sqlite.prepare('PRAGMA quick_check').get().quick_check,'ok');
sqlite.close();
console.log('校序 WeChat: 设备授权/撤销、跨账户隔离、策略轮询、同步回执与隐私边界通过');
