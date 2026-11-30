import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {webcrypto} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {
 createWechatDevice,authenticateWechatDevice,ingestWechatCandidates,
 listWechatCandidates,listWechatDevices,revokeWechatDevice,reviewWechatCandidate,
 autoAcceptWechatCandidates,isAutoAcceptableWechatTask,WechatDeviceError
} from '../lib/academic-wechat-device-sync.mjs';
import {WECHAT_CANDIDATE_SCHEMA} from '../lib/academic-wechat-candidate-contract.mjs';
import {listAssignments} from '../lib/academic-assignments.mjs';
import {patchPersonalTask,WorkspaceError} from '../lib/academic-workspace.mjs';
import {onRequestPost as ingestRoute} from '../functions/api/v1/wechat/ingest.js';
import {getTickTickAutomationConfig,setTickTickAutomationSettings}
 from '../lib/academic-ticktick.mjs';

import {listWechatControls,pollWechatControl,reportWechatControl,saveWechatControl}
 from '../lib/academic-wechat-control.mjs';
import {onRequestPost as controlRoute} from '../functions/api/v1/wechat/control.js';

globalThis.crypto??=webcrypto;
const sqlite=new DatabaseSync(':memory:');
sqlite.exec('PRAGMA foreign_keys=ON');
for(const name of [
 '0001_academic_core.sql','0002_academic_legacy_links.sql',
 '0003_academic_verified_snapshots.sql','0004_academic_source_course.sql',
 '0005_academic_workspace.sql','0017_academic_wechat_candidates.sql',
 '0018_academic_wechat_candidate_links.sql','0020_academic_wechat_control.sql',
 '0021_academic_ticktick.sql','0022_academic_wechat_ticktick_auto.sql'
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
const post=body=>controlRoute({env:{ACADEMIC_DB:db},request:new Request(
 'https://academic.example/api/v1/wechat/control',{method:'POST',headers:{authorization:'Bearer '+paired.token,'content-type':'application/json'},body:JSON.stringify(body)}
)});
const poll=await post({op:'poll',groups:roster});
assert.equal(poll.status,200);
const defaultControl=await poll.json();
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
const rejectedOrigin=await controlRoute({env:{ACADEMIC_DB:db},request:new Request(
 'https://academic.example/api/v1/wechat/control',{method:'POST',headers:{origin:'https://academic.example','content-type':'application/json'},body:'{}'}
)});
assert.equal(rejectedOrigin.status,403);
assert.equal((await post({op:'powershell',body:'ambiguous'})).status,422);
console.log('微信管理：设备归属、群范围、版本回执、请求去重及空结果记录通过');
const batch={
 schema:WECHAT_CANDIDATE_SCHEMA,deviceId:paired.device.id,batchId:str('q'),
 capturedAt:'2026-11-04T12:00:00+08:00',
 records:[{
  messageKey:str('m'),candidateKey:str('c'),chatKey:str('g'),
  kind:'homework',title:'完成电路实验记录',
  sentAt:'2026-11-04T11:59:00+08:00',
  deadline:{precision:'date',date:'2026-11-06'}
 }]
};
const first=await ingestWechatCandidates(db,device,batch);
assert.deepEqual([first.received,first.inserted,first.duplicateBatch],[1,1,false]);
assert.equal(first.candidateIds.length,1,'only newly inserted candidates are eligible for automatic processing');
assert.equal((await listWechatCandidates(db,owner)).length,1);
assert.equal((await listWechatCandidates(db,'owner-b')).length,0,
 'candidate listings are owner isolated');
assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM academic_assignments').get().n,0,
 'unreviewed WeChat messages are never silently promoted into coursework');
const duplicateReplay=await ingestWechatCandidates(db,device,batch);
assert.equal(duplicateReplay.duplicateBatch,true,'identical batch can safely retry');
assert.deepEqual(duplicateReplay.candidateIds,[],
 'a replay is not a new event and must not re-trigger automatic task promotion');
await refused(ingestWechatCandidates(db,device,{...batch,records:[
 {...batch.records[0],title:'changed'}
]}),'batch_id_conflict');
const repeat=await ingestWechatCandidates(db,device,{...batch,batchId:str('r')});
assert.equal(repeat.inserted,0,'same candidate ID in a different batch is still deduplicated');
assert.deepEqual(repeat.candidateIds,[],
 'an already-existing pending candidate must not be treated as newly imported');
const oldPendingAuto=await autoAcceptWechatCandidates(db,owner,repeat.candidateIds);
assert.deepEqual(oldPendingAuto,{scanned:0,accepted:0},
 'turning automation on later cannot auto-accept a candidate from an earlier batch');
assert.equal((await listWechatCandidates(db,owner)).length,1,
 'the earlier pending candidate remains in the manual review queue');
assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM academic_wechat_candidates').get().n,1);
await refused(ingestWechatCandidates(db,device,{...batch,deviceId:str('x')}),'device_mismatch');
await refused(ingestWechatCandidates(db,device,{...batch,batchId:str('z'),records:[
 {...batch.records[0],cookie:'do not persist'}
]}),'record_invalid');
// A scan with no task candidates is still an authenticated network heartbeat.
const heartbeat={...batch,batchId:str('h'),capturedAt:'2026-11-04T13:00:00+08:00',records:[]};
const hb=await ingestWechatCandidates(db,device,heartbeat);
assert.equal(hb.received,0);
assert.equal(hb.inserted,0);
assert.equal(hb.duplicateBatch,false);
assert.equal((await ingestWechatCandidates(db,device,heartbeat)).duplicateBatch,true);
assert.equal(sqlite.prepare(
 'SELECT COUNT(*) AS n FROM academic_wechat_candidates'
).get().n,1,'heartbeat must not invent tasks');
assert.ok(sqlite.prepare(
 'SELECT last_seen_at FROM academic_wechat_devices WHERE id=?'
).get(device.id)?.last_seen_at,'heartbeat updates verified last sync time');
const http=await ingestRoute({env:{ACADEMIC_DB:db},request:new Request(
 'https://academic.example/api/v1/wechat/ingest',{
  method:'POST',headers:{'authorization':'Bearer '+paired.token,
  'content-type':'application/json'},
  body:JSON.stringify({...batch,batchId:str('s')})
 })});
assert.equal(http.status,202);
assert.equal((await http.json()).inserted,0);
const forbidden=await ingestRoute({env:{ACADEMIC_DB:db},request:new Request(
 'https://academic.example/api/v1/wechat/ingest',{
  method:'POST',headers:{'origin':'https://evil.example',
  'authorization':'Bearer '+paired.token,'content-type':'application/json'},
  body:JSON.stringify(batch)
 })});
assert.equal(forbidden.status,403);
const pending=(await listWechatCandidates(db,owner))[0];
await refused(reviewWechatCandidate(db,'owner-b',pending.id,'accept'),'candidate_not_found');
const accepted=await reviewWechatCandidate(db,owner,pending.id,'accept');
assert.equal(accepted.status,'accepted');
assert.ok(accepted.assignmentId);
assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM academic_assignments').get().n,1,
 'one explicitly approved candidate becomes one existing manual task');
assert.equal(sqlite.prepare('SELECT kind FROM academic_assignments').get().kind,'manual');
const acceptedTasks=await listAssignments(db,owner);
assert.equal(acceptedTasks.length,1);
assert.equal(acceptedTasks[0].id,accepted.assignmentId);
assert.equal(acceptedTasks[0].source_provider,'wechat',
 'reviewed WeChat tasks must carry authenticated source provenance in the normal task API');
assert.equal(acceptedTasks[0].local_status,'todo');
assert.equal(acceptedTasks[0].revision,0);
const done=await patchPersonalTask(db,owner,accepted.assignmentId,
 {revision:0,localStatus:'done'},{now:()=> '2026-11-06T11:00:00.000Z'});
assert.equal(done.revision,1);
assert.deepEqual(
 (await listAssignments(db,owner)).map(t=>[t.source_provider,t.local_status,t.revision]),
 [['wechat','done',1]],
 'reviewed WeChat task personal completion persists without changing its source');
await assert.rejects(
 patchPersonalTask(db,owner,accepted.assignmentId,{revision:0,localStatus:'todo'}),
 e=>e instanceof WorkspaceError && e.code==='revision_conflict');
await assert.rejects(
 patchPersonalTask(db,'owner-b',accepted.assignmentId,{revision:1,localStatus:'todo'}),
 e=>e instanceof WorkspaceError && e.code==='not_found');
const undone=await patchPersonalTask(db,owner,accepted.assignmentId,
 {revision:1,localStatus:'todo'},{now:()=> '2026-11-06T11:01:00.000Z'});
assert.equal(undone.revision,2);
assert.equal((await listAssignments(db,owner))[0].local_status,'todo');
assert.equal(sqlite.prepare(
 'SELECT COUNT(*) AS n FROM academic_assignment_events WHERE assignment_id=?'
).get(accepted.assignmentId).n,2,
 'personal completion and undo must remain auditable');

assert.equal((await listAssignments(db,'owner-b')).length,0,
 'another owner must not see the approved WeChat assignment');
assert.equal((await listWechatCandidates(db,owner)).length,0,
 'approved candidates are removed from pending inbox');
await refused(reviewWechatCandidate(db,owner,pending.id,'accept'),'candidate_already_reviewed');
await refused(reviewWechatCandidate(db,owner,pending.id,'dismiss'),'candidate_already_reviewed');
await ingestWechatCandidates(db,device,{...batch,batchId:str('u'),records:[
 {...batch.records[0],candidateKey:str('n')}
]});
const otherPending=(await listWechatCandidates(db,owner))[0];
assert.equal((await reviewWechatCandidate(db,owner,otherPending.id,'dismiss')).status,'dismissed');
assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM academic_assignments').get().n,1,
 'dismissing a candidate never creates a task');
assert.deepEqual((await listAssignments(db,owner)).map(t=>t.source_provider),['wechat'],
 'dismissing another candidate does not promote or reclassify any task');

// Only explicit, category-specific instructions may bypass the review inbox.
const autoBatch={...batch,batchId:str('a'),capturedAt:'2026-11-04T15:00:00+08:00',records:[
 {
  messageKey:str('j'),candidateKey:str('k'),chatKey:str('g'),
  kind:'homework',title:'请在12月6日前提交电路实验报告',
  sentAt:'2026-11-04T14:58:00+08:00',
  deadline:{precision:'date',date:'2026-12-06'}
 },
 {
  messageKey:str('l'),candidateKey:str('m'),chatKey:str('g'),
  kind:'exam',title:'有人知道期末考试时间吗？',
  sentAt:'2026-11-04T14:59:00+08:00',
  deadline:{precision:'unknown'}
 },
 {
  messageKey:str('n'),candidateKey:str('o'),chatKey:str('g'),
  kind:'other',title:'请阅读这份通知',
  sentAt:'2026-11-04T14:59:30+08:00',
  deadline:{precision:'unknown'}
 }
]};
const autoImported=await ingestWechatCandidates(db,device,autoBatch);
assert.equal(autoImported.candidateIds.length,3);
assert.equal(isAutoAcceptableWechatTask({
 kind:'homework',title:'请在12月6日前提交电路实验报告'
}),true);
assert.equal(isAutoAcceptableWechatTask({
 kind:'exam',title:'有人知道期末考试时间吗？'
}),false);
assert.equal(isAutoAcceptableWechatTask({
 kind:'homework',title:'这次作业是不是要提交？'
}),false,'questions remain in the manual review queue');
assert.equal(isAutoAcceptableWechatTask({
 kind:'signup',title:'这个活动要不要报名？'
}),false,'ambiguous signup questions are not auto-accepted');
assert.equal(isAutoAcceptableWechatTask({
 kind:'homework',title:'电路实验报告已经提交'
}),false,'retrospective completion messages are not new tasks');
assert.equal(isAutoAcceptableWechatTask({
 kind:'other',title:'请阅读这份通知'
}),false);
const autoResult=await autoAcceptWechatCandidates(db,owner,autoImported.candidateIds);
assert.deepEqual(autoResult,{scanned:3,accepted:1});
const autoRow=sqlite.prepare(
 'SELECT review_status,review_method FROM academic_wechat_candidates WHERE candidate_key=?'
).get(str('k'));
assert.equal(autoRow.review_status,'accepted');
assert.equal(autoRow.review_method,'auto_rule');
assert.equal(sqlite.prepare(
 "SELECT COUNT(*) AS n FROM academic_wechat_candidates WHERE review_status='needs_review'"
).get().n,2,'questions and unclassified notices remain in the manual review queue');
assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM academic_assignments').get().n,2,
 'only one explicit candidate is promoted into the existing task ledger');

// The authenticated device ingest event triggers auto-accept + background
// TickTick sync only after the owner has enabled it and selected a project.
// A deliberately invalid encrypted token proves that the sync path fails
// closed before any remote request while preserving the accepted local task.
sqlite.prepare(
 'INSERT INTO academic_ticktick_connections '+
 '(user_id,token_ciphertext,token_nonce,token_sha256,status,last_verified_at,created_at,updated_at,'+
 'target_project_id,auto_sync_enabled) VALUES (?,?,?,?,?,?,?,?,?,?)'
).run(owner,'not-a-ciphertext','bad-nonce','0'.repeat(64),'connected',
 '2026-11-04T15:00:00.000Z','2026-11-04T15:00:00.000Z',
 '2026-11-04T15:00:00.000Z','school-project',1);
assert.equal((await getTickTickAutomationConfig(db,owner)).enabled,true);
const pausedSettings=await setTickTickAutomationSettings(db,owner,{
 targetProjectId:'school-project',autoSyncEnabled:false
},{});
assert.equal(pausedSettings.autoSyncEnabled,false,
 'pausing does not require a live remote project lookup');
sqlite.prepare('UPDATE academic_ticktick_connections SET auto_sync_enabled=1 WHERE user_id=?').run(owner);
const autoRouteBatch={...batch,batchId:str('v'),capturedAt:'2026-11-04T16:00:00+08:00',records:[
 {
  messageKey:str('p'),candidateKey:str('q'),chatKey:str('g'),
  kind:'homework',title:'请在12月8日前提交电路实验报告',
  sentAt:'2026-11-04T15:59:00+08:00',
  deadline:{precision:'date',date:'2026-12-08'}
 }
]};
const background=[];
const autoHttp=await ingestRoute({
 env:{ACADEMIC_DB:db,SCHOOL_SESSION_KEY:Buffer.alloc(32,7).toString('base64url')},
 waitUntil:job=>background.push(job),
 request:new Request('https://academic.example/api/v1/wechat/ingest',{
  method:'POST',headers:{authorization:'Bearer '+paired.token,'content-type':'application/json'},
  body:JSON.stringify(autoRouteBatch)
 })
});
assert.equal(autoHttp.status,202);
const autoHttpBody=await autoHttp.json();
assert.equal(autoHttpBody.autoAccepted,1);
assert.equal(autoHttpBody.autoSyncQueued,true);
assert.equal(background.length,1,'the ingest route registers the automatic sync as background work');
await Promise.all(background);
const autoAudit=sqlite.prepare(
 'SELECT last_auto_sync_result,last_auto_sync_error FROM academic_ticktick_connections WHERE user_id=?'
).get(owner);
assert.equal(autoAudit.last_auto_sync_result,'failed');
assert.equal(autoAudit.last_auto_sync_error,'vault_decryption_failed',
 'invalid credentials fail before any external TickTick write and are audited');
const autoRouteCandidate=sqlite.prepare(
 'SELECT review_status,review_method FROM academic_wechat_candidates WHERE candidate_key=?'
).get(str('q'));
assert.equal(autoRouteCandidate.review_status,'accepted');
assert.equal(autoRouteCandidate.review_method,'auto_rule');

await refused(revokeWechatDevice(db,'owner-b',device.id),'device_not_found');
assert.equal((await revokeWechatDevice(db,owner,device.id)).revoked,true);
await refused(authenticateWechatDevice(db,'Bearer '+paired.token),'device_unauthorized');
assert.ok((await listWechatDevices(db,owner))[0].revokedAt);
assert.equal(sqlite.prepare('PRAGMA quick_check').get().quick_check,'ok');
sqlite.close();
console.log('校序 WeChat: 设备授权/撤销、跨账户隔离、事务入库、批次重放、去重、隐私字段拒绝、未审核不入正式任务通过');
