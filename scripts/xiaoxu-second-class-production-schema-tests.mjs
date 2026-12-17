/* Synthetic, no real identities/rows/credentials: second-class 0011->0012 migration. */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {classifySecondClassVault,ensureSecondClassSessionSchema} from './ensure-second-class-session-schema.mjs';

const previousOptIn=process.env.XIAOXU_ENABLE_LEGACY_SECOND_CLASS_SCHEMA_MIGRATION;
delete process.env.XIAOXU_ENABLE_LEGACY_SECOND_CLASS_SCHEMA_MIGRATION;
await assert.rejects(ensureSecondClassSessionSchema(),/legacy_second_class_schema_migration_disabled/,
 'legacy second-class D1 migration must fail closed without explicit opt-in');
if(previousOptIn===undefined)delete process.env.XIAOXU_ENABLE_LEGACY_SECOND_CLASS_SCHEMA_MIGRATION;
else process.env.XIAOXU_ENABLE_LEGACY_SECOND_CLASS_SCHEMA_MIGRATION=previousOptIn;

const sql1=readFileSync(new URL('../migrations/0011_academic_provider_sessions.sql',import.meta.url),'utf8');
const sql2=readFileSync(new URL('../migrations/0012_academic_second_class_sessions.sql',import.meta.url),'utf8');
const db=new DatabaseSync(':memory:');
db.exec('PRAGMA foreign_keys=ON');
db.exec('CREATE TABLE academic_users (id TEXT PRIMARY KEY)');
db.prepare('INSERT INTO academic_users VALUES(?)').run('synthetic_owner');
const col=()=>db.prepare('PRAGMA table_info(academic_provider_sessions)').all();
const code=()=>db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='academic_provider_sessions'").get()?.sql??null;
assert.equal(classifySecondClassVault({tableSql:null,columns:[]}), 'missing');
db.exec(sql1);
assert.equal(classifySecondClassVault({tableSql:code(),columns:col()}),'legacy_0011');
db.prepare('INSERT INTO academic_provider_sessions VALUES(?,?,?,?,?,?)').run(
 'synthetic_owner','ncwu','SYNTHETIC_CIPHERTEXT','SYNTHETIC_NONCE',
 '2026-11-30T00:00:00.000Z','2026-11-03T00:00:00.000Z');
assert.throws(()=>db.prepare('INSERT INTO academic_provider_sessions VALUES(?,?,?,?,?,?)').run(
 'synthetic_owner','second_class','a','b','2026-11-30','2026-11-03'),/constraint/i);
db.exec(sql2);
assert.equal(classifySecondClassVault({tableSql:code(),columns:col()}),'ready');
const row=db.prepare('SELECT * FROM academic_provider_sessions WHERE provider=?').get('ncwu');
assert.equal(row.ciphertext,'SYNTHETIC_CIPHERTEXT','existing ciphertext must remain intact');
assert.equal(row.nonce,'SYNTHETIC_NONCE');
db.prepare('INSERT INTO academic_provider_sessions VALUES(?,?,?,?,?,?)').run(
 'synthetic_owner','second_class','SYNTHETIC_CIPHER2','SYNTHETIC_NONCE2',
 '2026-11-30T00:00:00.000Z','2026-11-03T00:00:00.000Z');
assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
assert.equal(db.prepare('PRAGMA quick_check').get()?.quick_check,'ok');
assert.equal(classifySecondClassVault({tableSql:code(),columns:col(),
 nextTableExists:true}),'unsafe_partial_migration');
assert.equal(classifySecondClassVault({tableSql:'CREATE TABLE academic_provider_sessions (bad TEXT)',columns:[{name:'bad'}]}),'unexpected_schema');
const workflow=readFileSync(new URL('../.github/workflows/deploy-cloudflare.yml',import.meta.url),'utf8');
const deploy=workflow.indexOf('npx --yes wrangler@4 pages deploy public');
assert.ok(deploy>=0,'the active Pages website must remain deployable');
assert.doesNotMatch(workflow,/ensure-school-session-key[.]mjs|ensure-second-class-session-schema[.]mjs/,
 'routine Pages releases must not provision frozen second-class secrets or D1 schemas');
db.close();
console.log('Second-class production D1: synthetic lossless upgrade and manual opt-in gate passed');
