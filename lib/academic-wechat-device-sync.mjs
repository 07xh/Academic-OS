// Existing Academic OS owner login stays authoritative for pairing and review.
// Only an explicitly paired Windows collector can ingest candidates; the PC
// never receives an Academic OS owner cookie or a school's authentication data.
import {WechatCandidateError,normalizeWechatCandidateBatch} from './academic-wechat-candidate-contract.mjs';

export class WechatDeviceError extends Error {
 constructor(code,status=400){super(code);this.name='WechatDeviceError';this.code=code;this.status=status;}
}
const fail=(code,status)=>{throw new WechatDeviceError(code,status);};
const toHex=bytes=>Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
const base64url=bytes=>btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const randomBytes=count=>crypto.getRandomValues(new Uint8Array(count));
const nowIso=()=>new Date().toISOString();
async function hash(value){return toHex(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)));}
const validOwner=id=>typeof id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(id);

export async function createWechatDevice(db,userId,input,{now=nowIso,bytes=randomBytes}={}){
 if(!db?.prepare||typeof db.batch!=='function'||!validOwner(userId))fail('not_configured',503);
 if(!input||typeof input!=='object'||Array.isArray(input)||
    Object.keys(input).join(',')!=='name'||typeof input.name!=='string'||
    input.name.trim()!==input.name||input.name.length<1||input.name.length>48||
    /[\x00-\x1f\x7f]/.test(input.name))fail('invalid_device_name',422);
 const total=await db.prepare('SELECT COUNT(*) AS n FROM academic_wechat_devices WHERE user_id=? AND revoked_at IS NULL')
  .bind(userId).first();
 if((total?.n??0)>=3)fail('device_limit_reached',409);
 const id='wxd_'+base64url(bytes(18)),token='wxu_'+base64url(bytes(32));
 const createdAt=now();
 await db.batch([
  db.prepare('INSERT OR IGNORE INTO academic_users(id,created_at) VALUES (?,?)').bind(userId,createdAt),
  db.prepare('INSERT INTO academic_wechat_devices (id,user_id,display_name,token_sha256,created_at) VALUES (?,?,?,?,?)')
   .bind(id,userId,input.name,await hash(token),createdAt)
 ]);
 // This plaintext token is shown exactly once; only its SHA-256 is stored in D1.
 return {device:{id,name:input.name,createdAt},token};
}
export async function listWechatDevices(db,userId){
 if(!db?.prepare||!validOwner(userId))fail('not_configured',503);
 const rows=await db.prepare(
  'SELECT id,display_name AS name,created_at AS createdAt,last_seen_at AS lastSeenAt,revoked_at AS revokedAt '+
  'FROM academic_wechat_devices WHERE user_id=? ORDER BY created_at DESC LIMIT 20'
 ).bind(userId).all();
 return rows?.results||[];
}
export async function revokeWechatDevice(db,userId,id,{now=nowIso}={}){
 if(!db?.prepare||!validOwner(userId)||typeof id!=='string'||!/^[A-Za-z0-9_-]{12,128}$/.test(id))
  fail('invalid_device',400);
 const result=await db.prepare(
  'UPDATE academic_wechat_devices SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL'
 ).bind(now(),id,userId).run();
 if((result?.meta?.changes??result?.changes??0)!==1)fail('device_not_found',404);
 return {revoked:true,id};
}
export async function authenticateWechatDevice(db,header){
 const m=typeof header==='string'&&/^Bearer (wxu_[A-Za-z0-9_-]{43})$/.exec(header);
 if(!m||!db?.prepare)fail('device_unauthorized',401);
 const row=await db.prepare(
  'SELECT id,user_id FROM academic_wechat_devices WHERE token_sha256=? AND revoked_at IS NULL'
 ).bind(await hash(m[1])).first();
 if(!row)fail('device_unauthorized',401);
 return {id:row.id,userId:row.user_id};
}
export async function ingestWechatCandidates(db,device,input,{now=nowIso,id=()=>crypto.randomUUID()}={}){
 if(!db?.prepare||typeof db.batch!=='function'||!device?.id||!device?.userId)
  fail('not_configured',503);
 let batch;
 try{batch=normalizeWechatCandidateBatch(input);}
 catch(e){if(e instanceof WechatCandidateError)fail(e.code,422);throw e;}
 if(batch.deviceId!==device.id)fail('device_mismatch',403);
 if(batch.records.length>25)fail('batch_size_invalid',422);
 const receivedAt=now(),digest=await hash(JSON.stringify(batch));
 const previous=await db.prepare(
  'SELECT content_sha256 FROM academic_wechat_batches WHERE device_id=? AND batch_id=?'
 ).bind(device.id,batch.batchId).first();
 if(previous){
  if(previous.content_sha256!==digest)fail('batch_id_conflict',409);
  // A replay is not a new event. In particular, enabling automation after an
  // earlier upload must never promote old pending candidates via batch retry.
  return {received:batch.records.length,inserted:0,duplicateBatch:true,
   reviewStatus:'needs_review',candidateIds:[]};
 }
 // All inserts are guarded within the D1 transaction: a revoke racing with
 // the initial bearer lookup cannot import new candidates.
 const guard=' WHERE EXISTS (SELECT 1 FROM academic_wechat_devices '+
  'WHERE id=? AND user_id=? AND revoked_at IS NULL)';
 const writes=[
  db.prepare('INSERT INTO academic_wechat_batches (device_id,batch_id,content_sha256,captured_at,received_at) '+
   'SELECT ?,?,?,?,?'+guard)
   .bind(device.id,batch.batchId,digest,batch.capturedAt,receivedAt,device.id,device.userId)
 ];
 const candidateRows=[];
 for(const rec of batch.records){
  // Resolve every stable candidate key, even when no links are present. This
  // keeps retry batches mapped to the original D1 row rather than a throwaway ID.
  const existing=await db.prepare(
   'SELECT id,review_status FROM academic_wechat_candidates '+
   'WHERE device_id=? AND candidate_key=?'
  ).bind(device.id,rec.candidateKey).first();
  const candidateId=existing?existing.id:id();
  // V1.1 historical backfill: a re-synced message may carry links that an
  // older collector batch could not extract. Links are backfilled ONLY while
  // the candidate is still pending review; accepted/dismissed candidates
  // never change, keeping review status and link data consistent.
  if(!existing){
   candidateRows.push({id:candidateId,index:writes.push(db.prepare(
    'INSERT OR IGNORE INTO academic_wechat_candidates '+
    '(id,user_id,device_id,message_key,candidate_key,chat_key,chat_label,kind,title,excerpt,sent_at,'+
    'due_precision,due_local_date,due_at_utc,created_at) '+
    'SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?'+guard
   ).bind(candidateId,device.userId,device.id,rec.messageKey,rec.candidateKey,rec.chatKey,
    rec.chatLabel,rec.kind,rec.title,rec.excerpt,rec.sentAt,rec.deadline.precision,
    rec.deadline.date,rec.deadline.atUtc,receivedAt,device.id,device.userId))-1});
  }
  // Links share the same D1 batch as their candidate: every insert is guarded
  // by the device still being un-revoked, by the target candidate still
  // existing on this device in needs_review, and by the position not being
  // filled yet, so retries and backfills stay idempotent, reviewed candidates
  // are never modified and a revoked device can never persist a link even
  // when the rest of the batch is a no-op replay.
  rec.links.forEach((url,position)=>{
   writes.push(db.prepare(
    'INSERT INTO academic_wechat_candidate_links (candidate_id,user_id,position,url,created_at) '+
    'SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM academic_wechat_devices '+
    'WHERE id=? AND user_id=? AND revoked_at IS NULL) AND EXISTS ('+
    'SELECT 1 FROM academic_wechat_candidates '+
    "WHERE id=? AND user_id=? AND device_id=? AND review_status='needs_review') "+
    'AND NOT EXISTS (SELECT 1 FROM academic_wechat_candidate_links '+
    'WHERE candidate_id=? AND position=?)'
   ).bind(candidateId,device.userId,position,url,receivedAt,
    device.id,device.userId,
    candidateId,device.userId,device.id,candidateId,position));
  });
 }
 writes.push(db.prepare('UPDATE academic_wechat_devices SET last_seen_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL')
  .bind(receivedAt,device.id,device.userId));
 let outcome;
 try{outcome=await db.batch(writes);}
 catch{
  // A concurrent/reused batch is never allowed to partially import records.
  fail('batch_conflict_or_storage_unavailable',409);
 }
 if((outcome[0]?.meta?.changes??outcome[0]?.changes??0)!==1||
    (outcome.at(-1)?.meta?.changes??outcome.at(-1)?.changes??0)!==1)
  fail('device_unauthorized',401);
 const newlyInserted=candidateRows.filter(({index})=>
  (outcome[index]?.meta?.changes??outcome[index]?.changes??0)===1);
 const inserted=newlyInserted.length;
 return {received:batch.records.length,inserted,duplicateBatch:false,
  reviewStatus:'needs_review',candidateIds:newlyInserted.map(row=>row.id)};
}
export async function listWechatCandidates(db,userId,{limit=30,offset=0,status='needs_review',chat='',from='',through=''}={}){
 if(!db?.prepare||!validOwner(userId))fail('not_configured',503);
 if(!Number.isSafeInteger(limit)||limit<1||limit>50||
    !Number.isSafeInteger(offset)||offset<0||offset>10000||
    !['needs_review','accepted','dismissed'].includes(status))fail('invalid_query',400);
 const day=(value,after=false)=>{
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))fail('invalid_query',400);
  const ms=Date.parse(value+'T00:00:00Z');
  if(!Number.isFinite(ms)||new Date(ms).toISOString().slice(0,10)!==value)fail('invalid_query',400);
  // Existing candidate times use UTC. Use julianday in the filter to accept
  // both seconds-only and millisecond historical timestamps.
  return new Date(ms-8*3600000+(after?86400000:0)).toISOString();
 };
 if(typeof chat!=='string'||chat.length>80||from&&through&&from>through)fail('invalid_query',400);
 const filters=[],args=[userId,status];
 if(chat){filters.push(" AND instr(lower(COALESCE(chat_label,'')),lower(?))>0");args.push(chat);}
 if(from){filters.push(' AND julianday(sent_at)>=julianday(?)');args.push(day(from));}
 if(through){filters.push(' AND julianday(sent_at)<julianday(?)');args.push(day(through,true));}
 const result=await db.prepare(
  'SELECT id,kind,title,excerpt,chat_label AS chatLabel,sent_at AS sentAt,'+
  'due_precision AS duePrecision,due_local_date AS dueLocalDate,due_at_utc AS dueAtUtc,'+
  'review_status AS reviewStatus,created_at AS receivedAt '+
  'FROM academic_wechat_candidates WHERE user_id=? AND review_status=? '+filters.join('')+
  'ORDER BY sent_at DESC,id DESC LIMIT ? OFFSET ?'
 ).bind(...args,limit,offset).all();
 const rows=result?.results||[];
 await attachWechatLinks(db,userId,rows,'id');
 return rows;
}

// Attach the ordered, owner-scoped links of each candidate. One bounded query
// per chunk keeps every position explicit; no link ever crosses owners.
async function attachWechatLinks(db,userId,rows,idField){
 if(!rows.length)return;
 const ids=rows.map(r=>r.id);
 for(const row of rows)row.links=[];
 for(let start=0;start<ids.length;start+=50){
  const chunk=ids.slice(start,start+50);
  const found=await db.prepare(
   'SELECT candidate_id AS candidateId,url FROM academic_wechat_candidate_links '+
   'WHERE user_id=? AND candidate_id IN ('+chunk.map(()=>'?').join(',')+') '+
   'ORDER BY candidate_id,position'
  ).bind(userId,...chunk).all();
  const byCandidate=new Map();
  for(const link of (found?.results||[])){
   if(!byCandidate.has(link.candidateId))byCandidate.set(link.candidateId,[]);
   byCandidate.get(link.candidateId).push(link.url);
  }
  for(const row of rows){
   const urls=byCandidate.get(row[idField]);
   if(urls)row.links=urls;
  }
 }
}


// Conservative automatic acceptance is deliberately narrower than candidate
// extraction. The local collector can surface a message because it contains a
// broad task keyword; only an actionable, category-specific title is eligible.
// Questions, cancellations and retrospective status messages stay in review.
const AUTO_TASK_RULES=Object.freeze({
 homework:{
  topic:/作业|实验|报告|互评|作图|结课/i,
  action:/提交|上交|完成|截止|ddl|请|需要|必须|记得|务必|撰写|绘制|上传|交到|做完/i
 },
 exam:{
  topic:/考试|测验|考核/i,
  action:/安排|时间|地点|参加|进行|通知|请|必须|记得|开始|截止|将于|明天|周[一二三四五六日天]|\d{1,2}月\d{1,2}日/i
 },
 activity:{
  topic:/签到|打卡/i,
  action:/请|需要|必须|记得|截止|开始|时间|地点|参加|完成|进行/i
 },
 signup:{
  topic:/报名/i,
  action:/开始|截止|请|需要|必须|填写|提交|参加|开放|时间|地点/i
 }
});
const AUTO_TASK_NEGATIVE=/(?:不需要|无需|不用|取消|已取消|已结束|已截止|已完成|已经完成|已提交|已经提交|已交|已报名|已签到|已打卡|不报名|不参加|有没有|是否|是不是|要不要|需不需要|能不能|可不可以|请问|大家知道|求问|咨询|怎么|为什么|吗[？?]?$)/i;
export function isAutoAcceptableWechatTask({kind,title}={}){
 if(typeof title!=='string'||title.trim()!==title||title.length<6||title.length>120||
    AUTO_TASK_NEGATIVE.test(title))return false;
 const rule=AUTO_TASK_RULES[kind];
 return !!rule&&rule.topic.test(title)&&rule.action.test(title);
}

export async function autoAcceptWechatCandidates(db,userId,candidateIds,{
 now=nowIso,id=()=>crypto.randomUUID()
}={}){
 if(!db?.prepare||typeof db.batch!=='function'||!validOwner(userId))fail('not_configured',503);
 if(!Array.isArray(candidateIds)||candidateIds.length>25||
    candidateIds.some(value=>typeof value!=='string'||!/^[A-Za-z0-9_-]{12,128}$/.test(value)))
  fail('invalid_auto_accept_batch',422);
 const unique=[...new Set(candidateIds)];
 const eligible=[];
 for(const candidateId of unique){
  const row=await db.prepare(
   'SELECT kind,title,review_status FROM academic_wechat_candidates WHERE id=? AND user_id=?'
  ).bind(candidateId,userId).first();
  if(!row||row.review_status!=='needs_review'||!isAutoAcceptableWechatTask(row))continue;
  eligible.push({candidateId,assignmentId:id(),at:now()});
 }
 if(!eligible.length)return {scanned:unique.length,accepted:0};
 // One bounded D1 batch makes this ingest atomic: a storage failure cannot
 // leave half the candidates promoted while the route reports zero accepted.
 const writes=[];
 for(const row of eligible){
  writes.push(
   db.prepare(
    'INSERT INTO academic_assignments '+
    '(id,user_id,course_id,title,kind,due_at_utc,due_local_date,due_timezone,'+
    'due_precision,personal_target_at,local_status,created_at,updated_at) '+
    "SELECT ?,user_id,NULL,title,'manual',due_at_utc,due_local_date,"+
    "'Asia/Shanghai',due_precision,NULL,'todo',?,? "+
    "FROM academic_wechat_candidates WHERE id=? AND user_id=? AND review_status='needs_review'"
   ).bind(row.assignmentId,row.at,row.at,row.candidateId,userId),
   db.prepare(
    "UPDATE academic_wechat_candidates SET review_status='accepted',reviewed_at=?,"+
    "assignment_id=?,review_method='auto_rule' "+
    "WHERE id=? AND user_id=? AND review_status='needs_review'"
   ).bind(row.at,row.assignmentId,row.candidateId,userId)
  );
 }
 const outcome=await db.batch(writes);
 let accepted=0;
 for(let i=0;i<eligible.length;i++){
  const inserted=outcome[i*2]?.meta?.changes??outcome[i*2]?.changes??0;
  const updated=outcome[i*2+1]?.meta?.changes??outcome[i*2+1]?.changes??0;
  if(inserted===1&&updated===1)accepted++;
  else if(inserted!==0||updated!==0)fail('auto_accept_inconsistent',503);
 }
 return {scanned:unique.length,accepted};
}

// Only the signed-in Academic OS owner may approve a candidate. Approval
// inserts a regular manual task into the EXISTING tasks store in one D1 batch;
// no unreviewed chat content enters the official coursework sync pipeline.
export async function reviewWechatCandidate(db,userId,candidateId,decision,{
 now=nowIso,id=()=>crypto.randomUUID()
}={}){
 if(!db?.prepare||typeof db.batch!=='function'||!validOwner(userId))
  fail('not_configured',503);
 if(typeof candidateId!=='string'||!/^[A-Za-z0-9_-]{12,128}$/.test(candidateId)||
    !['accept','dismiss'].includes(decision))fail('invalid_review',422);
 const row=await db.prepare(
  'SELECT review_status FROM academic_wechat_candidates WHERE id=? AND user_id=?'
 ).bind(candidateId,userId).first();
 if(!row)fail('candidate_not_found',404);
 if(row.review_status!=='needs_review')fail('candidate_already_reviewed',409);
 const at=now();
 if(decision==='dismiss'){
  const updated=await db.prepare(
   "UPDATE academic_wechat_candidates SET review_status='dismissed',reviewed_at=? "+
   "WHERE id=? AND user_id=? AND review_status='needs_review'"
  ).bind(at,candidateId,userId).run();
  if((updated?.meta?.changes??updated?.changes??0)!==1)fail('candidate_already_reviewed',409);
  return {id:candidateId,status:'dismissed',assignmentId:null};
 }
 const assignmentId=id();
 const outcome=await db.batch([
  db.prepare(
   'INSERT INTO academic_assignments '+
   '(id,user_id,course_id,title,kind,due_at_utc,due_local_date,due_timezone,'+
   'due_precision,personal_target_at,local_status,created_at,updated_at) '+
   "SELECT ?,user_id,NULL,title,'manual',due_at_utc,due_local_date,"+
   "'Asia/Shanghai',due_precision,NULL,'todo',?,? "+
   "FROM academic_wechat_candidates WHERE id=? AND user_id=? AND review_status='needs_review'"
  ).bind(assignmentId,at,at,candidateId,userId),
  db.prepare(
   "UPDATE academic_wechat_candidates SET review_status='accepted',reviewed_at=?,assignment_id=?,"+
   "review_method='manual' WHERE id=? AND user_id=? AND review_status='needs_review'"
  ).bind(at,assignmentId,candidateId,userId)
 ]);
 if(outcome.some(x=>(x?.meta?.changes??x?.changes??0)!==1))
  fail('candidate_already_reviewed',409);
 return {id:candidateId,status:'accepted',assignmentId};
}
