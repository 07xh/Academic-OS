import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
 classifyWechatDeviceSchema,classifyWechatControlSchema,ensureWechatDeviceControlSchema
} from './ensure-wechat-device-control-schema.mjs';

const previousOptIn=process.env.XIAOXU_ENABLE_LEGACY_WECHAT_D1_CONTROL_MIGRATION;
delete process.env.XIAOXU_ENABLE_LEGACY_WECHAT_D1_CONTROL_MIGRATION;
await assert.rejects(ensureWechatDeviceControlSchema(),/legacy_wechat_d1_control_migration_disabled/,
 'legacy Academic-OS WeChat D1 migration must fail closed without explicit opt-in');
if(previousOptIn===undefined)delete process.env.XIAOXU_ENABLE_LEGACY_WECHAT_D1_CONTROL_MIGRATION;
else process.env.XIAOXU_ENABLE_LEGACY_WECHAT_D1_CONTROL_MIGRATION=previousOptIn;

const deviceColumns=['id','user_id','display_name','token_sha256','created_at','last_seen_at','revoked_at'];
const controlColumns=['device_id','user_id','revision','policy_json','groups_json','requested_run',
 'claimed_run','applied_revision','device_state','last_contact_at','last_run_json','group_metrics_json'];
const tables=['academic_users','academic_assignments','academic_wechat_devices','academic_wechat_controls'];
const columns={
 academic_wechat_devices:deviceColumns.map(name=>({name})),
 academic_wechat_controls:controlColumns.map(name=>({name}))
};
assert.equal(classifyWechatDeviceSchema([],{}),'missing');
assert.equal(classifyWechatDeviceSchema(['academic_wechat_devices'],{}),'partial');
assert.equal(classifyWechatDeviceSchema(tables,columns),'ready');
assert.equal(classifyWechatDeviceSchema(tables,{
 academic_wechat_devices:['id','user_id']
}),'partial');
assert.equal(classifyWechatControlSchema([],{}),'missing');
assert.equal(classifyWechatControlSchema(['academic_wechat_controls'],{}),'partial');
assert.equal(classifyWechatControlSchema(tables,columns),'ready');
assert.equal(classifyWechatControlSchema(tables,{
 academic_wechat_controls:['device_id','user_id','revision']
}),'partial');
assert.throws(()=>classifyWechatDeviceSchema('invalid',{}),/invalid_schema/);
assert.throws(()=>classifyWechatControlSchema(['academic_wechat_controls'],{
 academic_wechat_controls:['device_id',null]
}),/invalid_schema/);

const source=readFileSync(new URL('./ensure-wechat-device-control-schema.mjs',import.meta.url),'utf8');
const migration=readFileSync(new URL('../migrations/0021_academic_wechat_devices.sql',import.meta.url),'utf8');
const workflow=readFileSync(new URL('../.github/workflows/deploy-cloudflare.yml',import.meta.url),'utf8');
assert.doesNotMatch(source,/academic_wechat_(?:batches|candidates|candidate_links)/,
 'device/control migration must not provision or inspect retired task tables');
assert.match(source,/0021_academic_wechat_devices[.]sql/);
assert.match(source,/0020_academic_wechat_control[.]sql/);
assert.match(migration,/CREATE TABLE IF NOT EXISTS academic_wechat_devices/);
assert.doesNotMatch(migration,/academic_wechat_(?:batches|candidates|candidate_links)/);
assert.doesNotMatch(workflow,/node scripts\/ensure-wechat-device-control-schema[.]mjs/,
 'routine Pages deployment must not migrate the frozen legacy WeChat D1 control plane');
assert.doesNotMatch(workflow,/ensure-wechat-candidates-schema/,
 'production deploy must no longer run the retired candidate-schema migration');
console.log('WeChat D1 schema: device/control-only bootstrap and legacy task-table isolation PASS');
