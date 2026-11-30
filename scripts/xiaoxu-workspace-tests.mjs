import assert from 'node:assert/strict';
import { readFileSync,existsSync } from 'node:fs';
import vm from 'node:vm';
assert.ok(existsSync('public/xiaoxu-workspace.js'),'shared workspace presentation model is missing');
const box={};vm.runInNewContext(readFileSync('public/xiaoxu-workspace.js','utf8'),box);
const model=box.XiaoxuWorkspace;
const input={local:[{id:'l',title:'Local',source:'chaoxing',sourceId:'same',due:'2026-11-05',done:false},{id:'m',title:'Unknown',done:true}],cloud:[{id:'c',title:'Duplicate',source_provider:'chaoxing',source_external_id:'same',local_status:'todo'},{id:'w',title:'WeChat',source_provider:'wechat',source_external_id:'same',local_status:'done',due_precision:'exact',due_at_utc:'2026-11-04T12:00:00Z'}],remote:[{externalId:'same',title:'Snapshot duplicate',platformStatus:'submitted'},{externalId:'r',title:'Read only',platformStatus:'submitted',dueAt:null}]};
const original=JSON.stringify(input);const rows=model.tasks(input);
assert.equal(rows.length,4,'cross-store duplicates collapse but other providers remain');
assert.equal(rows[0].id,'l');
assert.equal(rows.find(r=>r.id==='w').platformStatus,'unknown');
assert.equal(model.tasks(input,{filter:'open'}).length,2,'platform submitted is not personal done');
assert.equal(model.tasks(input,{filter:'done'}).length,2);
assert.equal(model.tasks(input,{source:'wechat'}).length,1);
assert.equal(JSON.stringify(input),original,'projection must not mutate records');
assert.equal(model.tasks({cloud:[{id:'x',title:'date',due_precision:'date',due_local_date:'2026-11-06'}]})[0].dueAt,'','date-only does not acquire a fabricated exact time');
const courses=model.courses({classes:[{id:'a',day:3,start:'08:00',end:'09:40',subject:'Weekly'}],calendarEvents:[{id:'b',date:'2026-11-04',start:'10:00',end:'11:40',subject:'Dated'}]},'2026-11-04',3);
assert.equal(courses.length,2,'overview includes date-specific imported classes');
assert.equal(model.courses({classes:[],calendarEvents:[{date:'2026-11-05',subject:'Tomorrow'}]},'2026-11-04',3).length,0);
console.log('Workspace projection: dedup, source filters, personal/platform separation, deadline precision and dated courses passed');

const mixed=model.tasks({
 local:[{id:'local-early',title:'北京时间八点',dueAt:'2026-11-04T08:00:00+08:00',done:false}],
 cloud:[{id:'cloud-later',title:'北京时间九点',due_precision:'exact',due_at_utc:'2026-11-04T01:00:00Z',local_status:'todo'}]
});
assert.deepEqual(Array.from(mixed,r=>r.id),['local-early','cloud-later'],'compare instants across local +08 and cloud UTC');
const boundary=model.tasks({
 local:[{id:'local-next',title:'次日凌晨',dueAt:'2026-11-05T00:30:00+08:00',done:false}],
 cloud:[{id:'cloud-first',title:'当天夜间',due_precision:'exact',due_at_utc:'2026-11-04T15:00:00Z',local_status:'todo'}]
});
assert.deepEqual(Array.from(boundary,r=>r.id),['cloud-first','local-next'],'UTC date boundaries must not reverse deadlines');
const dateOnly=model.tasks({local:[{id:'date-only',title:'当日时间未知',due:'2026-11-04'}],cloud:[{id:'exact',title:'当日精确时间',due_precision:'exact',due_at_utc:'2026-11-03T18:00:00Z'}]});
assert.deepEqual(Array.from(dateOnly,r=>r.id),['date-only','exact'],'unknown time groups by the Beijing calendar date, before timed tasks on that date');
assert.equal(dateOnly[0].dueAt,'','sorting must not invent a precise deadline');
console.log('Workspace deadline ordering: UTC/+08, midnight boundaries and unknown time passed');

const auditInput={
 local:[
  {id:'marked',title:'个人已完成但需核对',done:true,source:'chaoxing',sourceId:'work:1:2:3',due:'2026-11-30'},
  {id:'notice',title:'与平台作业同名',done:true,source:'chaoxing',sourceId:'cxn:notice',sourceStatus:'submitted'},
  {id:'manual',title:'=SUM(1,2)',course:'带"引号"的课程'},
 ],
 cloud:[
  {id:'live',title:'作业副本',kind:'platform',source_provider:'chaoxing',source_external_id:'work:1:2:3',
   local_status:'todo',platform_status:'todo'},
  {id:'fake',title:'旧快照',kind:'platform',source_provider:'chaoxing',source_external_id:'work:legacy',platform_status:'graded'},
 ],
 remote:[
  {externalId:'work:1:2:3',title:'同一作业',platformStatus:'graded'},
  {externalId:'work:1:2:4',title:'与平台作业同名',platformStatus:'submitted',dueAt:'2026-11-30T16:30:00Z'},
 ],
};
const filtered=model.taskAudit(auditInput,{result:'review'});
assert.equal(filtered.length,1);
assert.equal(filtered[0].title,'个人已完成但需核对','local completion is compared with the exact cloud identity');
assert.match(filtered[0].platform,/待提交/,'unverified remote snapshot cannot replace a cloud record');
assert.match(filtered[0].deadline,/时间未知/);
const trusted=model.taskAudit(auditInput,{trustedRemote:true});
assert.equal(trusted.find(row=>row.title==='个人已完成但需核对').difference,'conflict');
const sameName=trusted.filter(row=>row.title==='与平台作业同名');
assert.equal(sameName.length,2,'textually identical titles are not joined');
assert.equal(sameName.find(row=>row.personal==='无个人标记').difference,'missing');
assert.equal(trusted.find(row=>row.title==='旧快照').difference,'missing');
assert.equal(model.taskAudit(auditInput,{from:'2026-12-01',through:'2026-12-01',trustedRemote:true})[0].deadline,'2026-12-01 00:30');
const csv=model.taskAuditCsv(model.taskAudit(auditInput,{source:'manual'}));
assert.ok(csv.startsWith('\uFEFF'));
assert.ok(csv.includes('"\'=SUM(1,2)"'));
assert.ok(csv.includes('"带""引号""的课程"'));
assert.ok(!csv.includes('work:1:2:3'),'export does not carry school identifiers');
console.log('Web task reconciliation: exact identities, provenance, unknown data, Beijing date range and safe spreadsheet exports passed');
