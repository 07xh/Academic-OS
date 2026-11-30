/* Production-only, additive schema check for the optional TickTick task link.
 * This inspects table metadata only. It never reads task rows or credentials.
 */
import {api, remoteRows, localWrangler} from './bootstrap-academic-d1-production.mjs';
import {exactProductionDatabase} from './audit-academic-d1-production.mjs';

const TABLES = ['academic_ticktick_connections', 'academic_ticktick_task_links'];
const COLUMNS = {
  academic_ticktick_connections: [
    'user_id','token_ciphertext','token_nonce','token_sha256','status',
    'last_verified_at','last_sync_at','last_sync_created','last_sync_linked',
    'last_sync_skipped','last_error_code','created_at','updated_at'
  ],
  academic_ticktick_task_links: [
    'user_id','assignment_id','project_id','task_id','sync_state',
    'title_snapshot','due_local_date_snapshot','last_sync_at','last_error_code'
  ]
};
const AUTO_COLUMNS = {
  academic_ticktick_connections: [
    'target_project_id','auto_sync_enabled','last_auto_sync_at',
    'last_auto_sync_result','last_auto_sync_error'
  ],
  academic_wechat_candidates: ['review_method']
};
export function classifyTickTickSchema(tableNames, columnNames = {}) {
  if (!Array.isArray(tableNames)) throw Error('invalid_schema');
  const existing = new Set(tableNames.map(item => typeof item === 'string' ? item : item?.name));
  if (existing.has(undefined)) throw Error('invalid_schema');
  const present = TABLES.filter(name => existing.has(name));
  if (!present.length) return 'missing';
  if (present.length !== TABLES.length) return 'partial';
  for (const name of TABLES) {
    const columns = columnNames[name];
    if (!Array.isArray(columns)) return 'partial';
    const found = new Set(columns.map(item => typeof item === 'string' ? item : item?.name));
    if (COLUMNS[name].some(column => !found.has(column))) return 'partial';
  }
  let missingAutoColumns = 0;
  let totalAutoColumns = 0;
  for (const [name, required] of Object.entries(AUTO_COLUMNS)) {
    const columns = columnNames[name];
    if (!Array.isArray(columns)) return 'partial';
    const found = new Set(columns.map(item => typeof item === 'string' ? item : item?.name));
    totalAutoColumns += required.length;
    missingAutoColumns += required.filter(column => !found.has(column)).length;
  }
  if (missingAutoColumns === totalAutoColumns) return 'upgrade_required';
  if (missingAutoColumns > 0) return 'partial';
  return 'ready';
}
function audit(db) {
  const names = remoteRows(db,
    "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'academic_%'");
  const columns = {};
  for (const name of [...TABLES, 'academic_wechat_candidates']) {
    if (names.some(item => item.name === name)) {
      columns[name] = remoteRows(db, 'PRAGMA table_info(' + name + ')');
    }
  }
  return {
    state: classifyTickTickSchema(names, columns),
    hasUsers: names.some(item => item.name === 'academic_users'),
    hasAssignments: names.some(item => item.name === 'academic_assignments'),
    hasWechatCandidates: names.some(item => item.name === 'academic_wechat_candidates'),
    hasWechatLinks: names.some(item => item.name === 'academic_wechat_candidate_links')
  };
}
function integrity(db) {
  if (remoteRows(db, 'PRAGMA foreign_key_check').length) throw Error('foreign_key_check_failed');
  const checked = remoteRows(db, 'PRAGMA quick_check');
  if (checked.length !== 1 || checked[0]?.quick_check !== 'ok') {
    throw Error('sqlite_integrity_check_failed');
  }
}
export async function ensureTickTickSchema() {
  if (process.env.GITHUB_REPOSITORY !== '07xh/dorm-os' ||
      process.env.GITHUB_REF !== 'refs/heads/main') throw Error('production_only');
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!/^[a-f0-9]{32}$/i.test(account || '') || !token) {
    throw Error('cloudflare_credentials_unavailable');
  }
  const project = await api('accounts/' + account + '/pages/projects/dorm-os', token);
  const listing = await api('accounts/' + account + '/d1/database', token);
  const db = exactProductionDatabase(project, listing);
  const before = audit(db);
  if (!before.hasUsers || !before.hasAssignments ||
      !before.hasWechatCandidates || !before.hasWechatLinks) {
    throw Error('academic_wechat_schema_missing');
  }
  if (before.state === 'partial') throw Error('ticktick_schema_partial_requires_manual_review');
  integrity(db);
  if (before.state === 'missing') {
    localWrangler(['d1','execute',db,'--remote','--yes','--json',
      '--file=./migrations/0021_academic_ticktick.sql']);
  }
  const afterBase = audit(db);
  if (afterBase.state === 'partial') throw Error('ticktick_schema_partial_requires_manual_review');
  if (afterBase.state === 'upgrade_required') {
    localWrangler(['d1','execute',db,'--remote','--yes','--json',
      '--file=./migrations/0022_academic_wechat_ticktick_auto.sql']);
  }
  const after = audit(db);
  if (after.state !== 'ready') throw Error('ticktick_schema_not_ready');
  integrity(db);
  console.log('✅ 校序生产 D1 滴答清单与微信自动接入结构就绪（仅新增设置字段，不读取私人任务或令牌）');
  return {ready: true, migrated: before.state !== 'ready'};
}
if (process.argv[1]?.endsWith('/ensure-ticktick-schema.mjs')) {
  try { await ensureTickTickSchema(); }
  catch (error) {
    const code = String(error?.message || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 70);
    console.error('⚠️ 滴答清单数据库结构检查失败：' + code);
    process.exitCode = 1;
  }
}
