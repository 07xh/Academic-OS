import {WechatDeviceError} from './academic-wechat-device-sync.mjs';

const initial={
 enabled:true,days:[0,1,2,3,4,5,6],start:420,end:1380,interval:15,disabledGroups:[],
 senderRoles:[],
 scope:{school:'',campus:'',grade:'',major:'',class:'',ownRoles:[],excludePhrases:[]},
 rules:{extraHomework:[],extraExam:[],extraSignup:[],extraActivity:[],ignorePhrases:[],
  associationSeconds:180,duplicateWindowDays:7}
};
const roles=new Set(['teacher','class_rep','monitor','student','other']);

const deviceId=/^wxd_[A-Za-z0-9_-]{24}$/;
const groupId=/^[A-Za-z0-9_-]{43}$/;
const liveGuard='EXISTS (SELECT 1 FROM academic_wechat_devices d WHERE d.id=academic_wechat_controls.device_id AND d.user_id=academic_wechat_controls.user_id AND d.revoked_at IS NULL)';
const fail=(code,status=422)=>{throw new WechatDeviceError(code,status);};
const integer=(value,min,max)=>Number.isSafeInteger(value)&&value>=min&&value<=max;
const unique=values=>new Set(values).size===values.length;
const matches=(value,pattern)=>typeof value==='string'&&pattern.test(value);
const fields=(obj,keys)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&
 Object.keys(obj).length===keys.length&&keys.every(key=>Object.hasOwn(obj,key));
const changed=result=>(result?.meta?.changes??0)===1;

const hasControls=value=>[...value].some(char=>char.charCodeAt(0)<32||char.charCodeAt(0)===127);
function validateTextList(value,maxItems,maxLength){
 if(!Array.isArray(value)||value.length>maxItems||
    !value.every(item=>typeof item==='string'&&item.trim().length>0&&item.trim().length<=maxLength&&
     item===item.trim()&&!hasControls(item))||
    !unique(value.map(item=>item.toLocaleLowerCase())))fail('invalid_policy');
 return [...value];
}
function validateSenderRoles(value){
 if(!Array.isArray(value)||value.length>100)fail('invalid_policy');
 const seen=new Set();
 return value.map(item=>{
  if(!fields(item,['groupKey','senderName','role'])||!matches(item.groupKey,groupId)||
     typeof item.senderName!=='string'||!item.senderName.trim()||item.senderName.length>80||
     item.senderName!==item.senderName.trim()||hasControls(item.senderName)||!roles.has(item.role))
   fail('invalid_policy');
  const key=item.groupKey+'|'+item.senderName.toLocaleLowerCase();
  if(seen.has(key))fail('invalid_policy');
  seen.add(key);
  return {groupKey:item.groupKey,senderName:item.senderName,role:item.role};
 });
}
function validateScope(value){
 if(!fields(value,Object.keys(initial.scope)))fail('invalid_policy');
 const textKeys=['school','campus','grade','major','class'];
 for(const key of textKeys){
  const item=value[key];
  if(typeof item!=='string'||item!==item.trim()||item.length>80||hasControls(item))fail('invalid_policy');
 }
 return {
  school:value.school,campus:value.campus,grade:value.grade,major:value.major,class:value.class,
  ownRoles:validateTextList(value.ownRoles,20,40),
  excludePhrases:validateTextList(value.excludePhrases,40,80)
 };
}
function validateRules(value){
 if(!fields(value,Object.keys(initial.rules)))fail('invalid_policy');
 if(![60,120,180,300].includes(value.associationSeconds)||
    ![3,7,14].includes(value.duplicateWindowDays))fail('invalid_policy');
 return {
  extraHomework:validateTextList(value.extraHomework,40,48),
  extraExam:validateTextList(value.extraExam,40,48),
  extraSignup:validateTextList(value.extraSignup,40,48),
  extraActivity:validateTextList(value.extraActivity,40,48),
  ignorePhrases:validateTextList(value.ignorePhrases,40,80),
  associationSeconds:value.associationSeconds,
  duplicateWindowDays:value.duplicateWindowDays
 };
}
export function validateWechatPolicy(value){
 if(!fields(value,Object.keys(initial))||typeof value.enabled!=='boolean'||
    !Array.isArray(value.days)||!value.days.length||value.days.length>7||!unique(value.days)||
    !value.days.every(day=>integer(day,0,6))||
    !integer(value.start,0,1425)||!integer(value.end,0,1425)||value.start>value.end||
    value.start%15!==0||value.end%15!==0||![15,30,45,60,90,120].includes(value.interval)||
    !Array.isArray(value.disabledGroups)||value.disabledGroups.length>36||!unique(value.disabledGroups)||
    !value.disabledGroups.every(key=>matches(key,groupId)))fail('invalid_policy');
 return {
  enabled:value.enabled,days:[...value.days].sort(),start:value.start,end:value.end,
  interval:value.interval,disabledGroups:[...value.disabledGroups].sort(),
  senderRoles:validateSenderRoles(value.senderRoles),scope:validateScope(value.scope),rules:validateRules(value.rules)
 };
}
function validateGroups(groups){
 if(!Array.isArray(groups)||groups.length<1||groups.length>36||!groups.every(row=>
  fields(row,['key','label'])&&matches(row.key,groupId)&&typeof row.label==='string'&&
  row.label.length>=1&&row.label.length<=80&&!/[\x00-\x1f\x7f]/.test(row.label)
 )||!unique(groups.map(row=>row.key)))fail('invalid_groups');
 return groups;
}
const read=(db,id,user)=>db.prepare('SELECT * FROM academic_wechat_controls WHERE device_id=? AND user_id=? AND '+liveGuard).bind(id,user).first();
const policyOf=row=>{const raw=JSON.parse(row.policy_json);return {...initial,...raw,senderRoles:Array.isArray(raw.senderRoles)?raw.senderRoles:[],scope:{...initial.scope,...(raw.scope&&typeof raw.scope==='object'?raw.scope:{})},rules:{...initial.rules,...(raw.rules&&typeof raw.rules==='object'?raw.rules:{})}};};
const groupsOf=row=>JSON.parse(row.groups_json);
const historyOf=row=>row.last_run_json?JSON.parse(row.last_run_json):[];
function ownerView(row){
 return {id:row.device_id,revision:row.revision,policy:policyOf(row),groups:groupsOf(row),
  appliedRevision:row.applied_revision,state:row.device_state,lastContactAt:row.last_contact_at,
  lastRun:historyOf(row)[0]??null,history:historyOf(row),
  groupMetrics:JSON.parse(row.group_metrics_json),
  waitingForRun:row.requested_run>row.claimed_run};
}
export async function listWechatControls(db,user){
 const result=await db.prepare('SELECT * FROM academic_wechat_controls WHERE user_id=? AND '+liveGuard).bind(user).all();
 return (result.results??[]).map(ownerView);
}
export async function saveWechatControl(db,user,input){
 if(!input||!matches(input.id,deviceId)||!integer(input.revision,1,Number.MAX_SAFE_INTEGER))
  fail('invalid_policy');
 const row=await read(db,input.id,user);
 if(!row)fail('device_not_managed',404);
 if(row.revision!==input.revision)fail('policy_changed',409);
 const before=policyOf(row);
 const groups=new Set(groupsOf(row).map(group=>group.key));
 if(fields(input,['id','revision','run'])&&input.run===true){
  if(!before.enabled||groupsOf(row).every(group=>before.disabledGroups.includes(group.key)))fail('device_paused',409);
  if(row.requested_run===row.claimed_run){
   const result=await db.prepare('UPDATE academic_wechat_controls SET requested_run=requested_run+1 WHERE device_id=? AND user_id=? AND revision=? AND requested_run=claimed_run AND '+liveGuard)
    .bind(input.id,user,input.revision).run();
   if(!changed(result))fail('policy_changed',409);
  }
 }else{
  if(!fields(input,['id','revision','policy']))fail('invalid_policy');
  const policy=validateWechatPolicy(input.policy);
  if(policy.disabledGroups.some(key=>!groups.has(key))||policy.senderRoles.some(item=>!groups.has(item.groupKey)))fail('invalid_groups',409);
  const result=await db.prepare('UPDATE academic_wechat_controls SET policy_json=?,revision=revision+1,claimed_run=requested_run WHERE device_id=? AND user_id=? AND revision=? AND groups_json=? AND '+liveGuard)
   .bind(JSON.stringify(policy),input.id,user,input.revision,row.groups_json).run();
  if(!changed(result))fail('policy_changed',409);
 }
 const current=await read(db,input.id,user);
 if(!current)fail('device_not_managed',404);
 return ownerView(current);
}
export async function pollWechatControl(db,device,groups,now=new Date().toISOString()){
 const roster=JSON.stringify(validateGroups(groups));
 await db.prepare('INSERT INTO academic_wechat_controls(device_id,user_id,policy_json,groups_json,last_contact_at) '+
  'SELECT id,user_id,?,?,? FROM academic_wechat_devices WHERE id=? AND user_id=? AND revoked_at IS NULL '+
  'ON CONFLICT(device_id) DO UPDATE SET groups_json=excluded.groups_json,last_contact_at=excluded.last_contact_at')
  .bind(JSON.stringify(initial),roster,now,device.id,device.userId).run();
 const row=await read(db,device.id,device.userId);
 if(!row)fail('device_unauthorized',401);
 const keys=new Set(groups.map(group=>group.key));
 const policy=policyOf(row);
 policy.disabledGroups=policy.disabledGroups.filter(key=>keys.has(key));
 policy.senderRoles=policy.senderRoles.filter(item=>keys.has(item.groupKey));
 return {revision:row.revision,policy,request:row.requested_run>row.claimed_run?row.requested_run:0};
}
const states=new Set(['paused','local_off','waiting','running','complete','read_error','upload_error']);
export async function reportWechatControl(db,device,input,now=new Date().toISOString()){
 if(!fields(input,['op','revision','state','request','counts'])||
    !integer(input.revision,1,Number.MAX_SAFE_INTEGER)||!states.has(input.state)||
    !integer(input.request,0,Number.MAX_SAFE_INTEGER)||
    !input.counts||typeof input.counts!=='object'||Array.isArray(input.counts))fail('invalid_report');
 const row=await read(db,device.id,device.userId);
 if(!row)fail('device_not_managed',404);
 if(row.revision!==input.revision)fail('policy_changed',409);
 if(input.request&&(input.state!=='running'||row.requested_run!==input.request||input.request<=row.claimed_run))fail('request_changed',409);
 const groupKeys=new Set(groupsOf(row).map(item=>item.key));
 const counts=Object.entries(input.counts);
 if((input.state!=='complete'&&counts.length)||counts.some(([key,count])=>!groupKeys.has(key)||!integer(count,0,1500)))
  fail('invalid_report');
 const metrics=Object.fromEntries(Object.entries(JSON.parse(row.group_metrics_json)).filter(([key])=>groupKeys.has(key)));
 for(const [key,count] of counts)metrics[key]={at:now,count};
 const finished=['complete','read_error','upload_error'].includes(input.state);
 const lastRun=finished?JSON.stringify([
  {state:input.state,at:now,count:counts.reduce((sum,[,count])=>sum+count,0)},
  ...historyOf(row)
 ].slice(0,12)):row.last_run_json;
 const applied=input.state==='local_off'?row.applied_revision:input.revision;
 const result=await db.prepare('UPDATE academic_wechat_controls SET applied_revision=?,device_state=?,claimed_run=?,last_contact_at=?,last_run_json=?,group_metrics_json=? '+
  'WHERE device_id=? AND user_id=? AND revision=? AND claimed_run=? AND groups_json=? AND '+liveGuard)
  .bind(applied,input.state,input.request||row.claimed_run,now,lastRun,JSON.stringify(metrics),
   device.id,device.userId,input.revision,row.claimed_run,row.groups_json).run();
 if(!changed(result))fail('policy_changed',409);
 return {acknowledged:true};
}
