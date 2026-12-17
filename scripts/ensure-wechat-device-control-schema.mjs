/* Production migration guard for the current WeChat device-control plane.
 * D1 stores owner-bound device identity and control policy only.
 * Task messages go directly from the Windows collector to TickTick MCP.
 * Legacy candidate/batch/link tables from migrations 0017/0018 are not
 * provisioned here; existing tables and records are intentionally untouched.
 */
import {api,remoteRows,localWrangler} from './bootstrap-academic-d1-production.mjs';
import {exactProductionDatabase} from './audit-academic-d1-production.mjs';

const DEVICE_TABLE='academic_wechat_devices';
const DEVICE_COLUMNS=['id','user_id','display_name','token_sha256','created_at','last_seen_at','revoked_at'];
const CONTROL_TABLE='academic_wechat_controls';
const CONTROL_COLUMNS=['device_id','user_id','revision','policy_json','groups_json','requested_run',
 'claimed_run','applied_revision','device_state','last_contact_at','last_run_json','group_metrics_json'];

function tableSet(tableNames){
 if(!Array.isArray(tableNames))throw Error('invalid_schema');
 const names=tableNames.map(t=>typeof t==='string'?t:t?.name);
 if(names.some(name=>typeof name!=='string'))throw Error('invalid_schema');
 return new Set(names);
}
function columnSet(columns){
 if(!Array.isArray(columns))return null;
 const names=columns.map(x=>typeof x==='string'?x:x?.name);
 if(names.some(name=>typeof name!=='string'))throw Error('invalid_schema');
 return new Set(names);
}
export function classifyWechatDeviceSchema(tableNames,columnNames={}){
 const names=tableSet(tableNames);
 if(!names.has(DEVICE_TABLE))return 'missing';
 const columns=columnSet(columnNames[DEVICE_TABLE]);
 if(!columns)return 'partial';
 return DEVICE_COLUMNS.every(name=>columns.has(name))?'ready':'partial';
}
export function classifyWechatControlSchema(tableNames,columnNames={}){
 const names=tableSet(tableNames);
 if(!names.has(CONTROL_TABLE))return 'missing';
 const columns=columnSet(columnNames[CONTROL_TABLE]);
 if(!columns)return 'partial';
 return CONTROL_COLUMNS.every(name=>columns.has(name))?'ready':'partial';
}
function audit(db){
 const tables=remoteRows(db,
  "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'academic_%'");
 const columns={};
 for(const name of [DEVICE_TABLE,CONTROL_TABLE]){
  if(tables.some(row=>row.name===name))
   columns[name]=remoteRows(db,'PRAGMA table_info('+name+')');
 }
 return {
  deviceState:classifyWechatDeviceSchema(tables,columns),
  controlState:classifyWechatControlSchema(tables,columns),
  hasUsers:tables.some(row=>row.name==='academic_users'),
  hasAssignments:tables.some(row=>row.name==='academic_assignments')
 };
}
function integrity(db){
 if(remoteRows(db,'PRAGMA foreign_key_check').length)throw Error('foreign_key_check_failed');
 const checked=remoteRows(db,'PRAGMA quick_check');
 if(checked.length!==1||checked[0]?.quick_check!=='ok')
  throw Error('sqlite_integrity_check_failed');
}
export async function ensureWechatDeviceControlSchema(){
 if(process.env.XIAOXU_ENABLE_LEGACY_WECHAT_D1_CONTROL_MIGRATION!=='true')
  throw Error('legacy_wechat_d1_control_migration_disabled');
 if(process.env.GITHUB_REPOSITORY_ID!=='1440849305'||
    process.env.GITHUB_REPOSITORY_OWNER_ID!=='313783339'||
    process.env.GITHUB_REF!=='refs/heads/main')throw Error('production_only');
 const account=process.env.CLOUDFLARE_ACCOUNT_ID,token=process.env.CLOUDFLARE_API_TOKEN;
 if(!/^[a-f0-9]{32}$/i.test(account||'')||!token)
  throw Error('cloudflare_credentials_unavailable');
 const project=await api('accounts/'+account+'/pages/projects/dorm-os',token);
 const listing=await api('accounts/'+account+'/d1/database',token);
 const db=exactProductionDatabase(project,listing);
 const before=audit(db);
 if(!before.hasUsers||!before.hasAssignments)
  throw Error('academic_core_schema_missing');
 if(before.deviceState==='partial')
  throw Error('wechat_device_schema_partial_requires_manual_review');
 if(before.controlState==='partial')
  throw Error('wechat_control_schema_partial_requires_manual_review');
 if(before.controlState==='ready'&&before.deviceState!=='ready')
  throw Error('wechat_control_without_device_requires_manual_review');
 integrity(db);
 if(before.deviceState==='missing'){
  // Create only the device table needed by pairing and owner-bound control.
  localWrangler(['d1','execute',db,'--remote','--yes','--json',
   '--file=./migrations/0021_academic_wechat_devices.sql']);
 }
 if(before.controlState==='missing'){
  // Add only control metadata; do not create or rewrite task inbox tables.
  localWrangler(['d1','execute',db,'--remote','--yes','--json',
   '--file=./migrations/0020_academic_wechat_control.sql']);
 }
 const after=audit(db);
 if(after.deviceState!=='ready')throw Error('wechat_device_schema_not_ready');
 if(after.controlState!=='ready')throw Error('wechat_control_schema_not_ready');
 integrity(db);
 console.log('✅ 校序生产 D1 微信设备与控制表就绪；未初始化旧候选任务表');
 return {
  ready:true,
  migratedDevice:before.deviceState==='missing',
  migratedControl:before.controlState==='missing'
 };
}
if(process.argv[1]?.endsWith('/ensure-wechat-device-control-schema.mjs')){
 try{await ensureWechatDeviceControlSchema();}
 catch(e){
  const code=String(e?.message||'unknown').replace(/[^a-zA-Z0-9_-]/g,'').slice(0,70);
  console.error('⚠️ 微信设备/控制数据库迁移失败：'+code);
  process.exitCode=1;
 }
}
