/* Owner-scoped TickTick integration through the same official remote MCP
 * endpoint used by the upstream wechat-todo installer.
 *
 * No school credentials are involved. Tokens are encrypted with a HKDF-derived
 * TickTick-only key from the existing vault root; plaintext never enters D1.
 * Sync is explicit and one-way: reviewed WeChat candidates -> TickTick.
 */
const MCP_URL = 'https://mcp.dida365.com';
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const CLIENT_INFO = Object.freeze({name: 'xiaoxu-academic-os', version: '1.0.0'});
const MAX_BODY_BYTES = 512 * 1024;
const MAX_SYNC_TASKS = 50;
const enc = new TextEncoder();

export class TickTickError extends Error {
  constructor(code, status = 503) {
    super(code);
    this.name = 'TickTickError';
    this.code = code;
    this.status = status;
  }
}
const fail = (code, status) => { throw new TickTickError(code, status); };
const isRecord = value => !!value && typeof value === 'object' && !Array.isArray(value);
const cleanText = (value, max = 4000) =>
  typeof value === 'string' ? value.replace(/\u0000/g, '').trim().slice(0, max) : '';

function b64url(bytes) {
  let binary = '';
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function fromB64url(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) fail('vault_unavailable');
  const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '=');
  return Uint8Array.from(raw, ch => ch.charCodeAt(0));
}
async function vaultKey(env, subtle = crypto.subtle) {
  const rootBytes = fromB64url(env?.SCHOOL_SESSION_KEY);
  const root = await subtle.importKey('raw', rootBytes, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: enc.encode('xiaoxu-credential-vault-v1'),
    info: enc.encode('ticktick-mcp-personal-token-v1')
  }, root, {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']);
}
export async function encryptTickTickToken(token, userId, env, {
  subtle = crypto.subtle, random = crypto.getRandomValues.bind(crypto)
} = {}) {
  if (typeof token !== 'string' || token.length < 12 || token.length > 4096 ||
      typeof userId !== 'string' || !userId) fail('invalid_token', 400);
  const iv = random(new Uint8Array(12));
  const key = await vaultKey(env, subtle);
  const ciphertext = await subtle.encrypt({
    name: 'AES-GCM', iv, additionalData: enc.encode('ticktick-v1\n' + userId)
  }, key, enc.encode(token));
  return {nonce: b64url(iv), ciphertext: b64url(ciphertext)};
}
export async function decryptTickTickToken(row, userId, env, {subtle = crypto.subtle} = {}) {
  if (!row || typeof row.token_nonce !== 'string' ||
      typeof row.token_ciphertext !== 'string' || typeof userId !== 'string' || !userId) {
    fail('connection_not_found', 404);
  }
  try {
    const key = await vaultKey(env, subtle);
    const nonceEncoded = row.token_nonce.replace(/-/g, '+').replace(/_/g, '/');
    const ivRaw = atob(nonceEncoded + '='.repeat((4 - nonceEncoded.length % 4) % 4));
    const iv = Uint8Array.from(ivRaw, ch => ch.charCodeAt(0));
    if (iv.length !== 12) fail('vault_decryption_failed');
    const encoded = row.token_ciphertext.replace(/-/g, '+').replace(/_/g, '/');
    const cipherRaw = atob(encoded + '='.repeat((4 - encoded.length % 4) % 4));
    const plaintext = await subtle.decrypt({
      name: 'AES-GCM', iv, additionalData: enc.encode('ticktick-v1\n' + userId)
    }, key, Uint8Array.from(cipherRaw, ch => ch.charCodeAt(0)));
    return new TextDecoder().decode(plaintext);
  } catch (error) {
    if (error instanceof TickTickError) throw error;
    fail('vault_decryption_failed', 503);
  }
}
function parseSse(text, wantedId) {
  const messages = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trim())
      .join('\n');
    if (!data || data === '[DONE]') continue;
    try { messages.push(JSON.parse(data)); } catch { /* ignore SSE keepalives */ }
  }
  if (wantedId != null) return messages.find(message => message?.id === wantedId) || null;
  return messages.at(-1) || null;
}
async function readRpcResponse(response, id) {
  if (response.status === 202 || response.status === 204) return null;
  if (response.status >= 300 && response.status < 400) fail('mcp_redirect_blocked', 502);
  if (!response.ok) {
    if (response.status === 401) fail('ticktick_unauthorized', 401);
    if (response.status === 403) fail('ticktick_forbidden', 403);
    if (response.status === 429) fail('ticktick_rate_limited', 429);
    if (response.status === 404 || response.status === 405) fail('mcp_method_unavailable', 502);
    fail('ticktick_upstream_unavailable', 502);
  }
  const text = await response.text();
  if (text.length > MAX_BODY_BYTES) fail('mcp_response_too_large', 502);
  const type = (response.headers.get('content-type') || '').toLowerCase();
  let body;
  try {
    body = type.includes('text/event-stream') ? parseSse(text, id) : JSON.parse(text);
  } catch {
    fail('mcp_invalid_response', 502);
  }
  if (!body) fail('mcp_empty_response', 502);
  if (body.error) fail('mcp_rpc_error', 502);
  if (id != null && body.id !== id) fail('mcp_response_id_mismatch', 502);
  return body;
}
async function postRpc(token, method, params, {
  protocolVersion = null, sessionId = null, id = 1,
  notification = false, fetcher = fetch
} = {}) {
  const headers = new Headers({
    authorization: 'Bearer ' + token,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json'
  });
  if (protocolVersion) headers.set('MCP-Protocol-Version', protocolVersion);
  if (sessionId) headers.set('Mcp-Session-Id', sessionId);
  const message = {jsonrpc: '2.0', method, params: params || {}};
  if (!notification) message.id = id;
  let response;
  try {
    response = await fetcher(MCP_URL, {
      method: 'POST', headers, body: JSON.stringify(message),
      redirect: 'manual', signal: AbortSignal.timeout(15000)
    });
  } catch {
    fail('ticktick_network_error', 502);
  }
  const body = await readRpcResponse(response, notification ? null : id);
  return {
    body,
    sessionId: response.headers.get('Mcp-Session-Id') || sessionId
  };
}
export async function connectTickTickMcp(token, {fetcher = fetch} = {}) {
  // The upstream installer configures the official Streamable HTTP endpoint
  // directly. Use the MCP initialize handshake; do not invent vendor headers
  // or depend on a private discovery method.
  let lastError = null;
  for (const offered of PROTOCOL_VERSIONS) {
    try {
      const initialized = await postRpc(token, 'initialize', {
        protocolVersion: offered,
        capabilities: {},
        clientInfo: CLIENT_INFO
      }, {fetcher, id: 1});
      const result = initialized.body?.result;
      if (!isRecord(result) || typeof result.protocolVersion !== 'string') {
        fail('mcp_initialize_invalid', 502);
      }
      if (result.protocolVersion !== offered) fail('mcp_protocol_version_mismatch', 502);
      const session = {
        protocolVersion: offered,
        sessionId: initialized.sessionId
      };
      await postRpc(token, 'notifications/initialized', {}, {
        protocolVersion: offered, sessionId: session.sessionId,
        fetcher, notification: true
      });
      return session;
    } catch (error) {
      lastError = error;
      if (!(error instanceof TickTickError) ||
          !['mcp_method_unavailable', 'mcp_rpc_error', 'mcp_initialize_invalid',
            'mcp_protocol_version_mismatch', 'ticktick_upstream_unavailable',
            'mcp_empty_response', 'mcp_invalid_response'].includes(error.code)) {
        throw error;
      }
    }
  }
  if (lastError instanceof TickTickError) throw lastError;
  fail('mcp_protocol_unsupported', 502);
}
export async function callTickTickRpc(token, session, method, params = {}, {
  fetcher = fetch, id = 10
} = {}) {
  const response = await postRpc(token, method, params, {
    protocolVersion: session.protocolVersion,
    sessionId: session.sessionId,
    fetcher, id
  });
  return response.body?.result ?? null;
}
export async function listTickTickTools(token, session, {fetcher = fetch} = {}) {
  const result = await callTickTickRpc(token, session, 'tools/list', {}, {fetcher, id: 11});
  const tools = result?.tools;
  if (!Array.isArray(tools)) fail('mcp_tools_list_invalid', 502);
  return tools.filter(tool => isRecord(tool) && typeof tool.name === 'string');
}
export async function callTickTickTool(token, session, name, args = {}, {
  fetcher = fetch, id = 12
} = {}) {
  const result = await callTickTickRpc(token, session, 'tools/call', {
    name, arguments: args
  }, {fetcher, name, id});
  if (result?.isError === true) fail('ticktick_tool_failed', 502);
  return result;
}

export function unwrapTickTickToolResult(result) {
  if (isRecord(result?.structuredContent)) return result.structuredContent;
  const content = Array.isArray(result?.content) ? result.content : [];
  for (const item of content) {
    if (typeof item?.text !== 'string') continue;
    const text = item.text.trim();
    try { return JSON.parse(text); } catch { return {text}; }
  }
  return result;
}
export function normalizeTickTickProjects(value) {
  const root = unwrapTickTickToolResult(value);
  const rows = Array.isArray(root) ? root :
    (root?.projects || root?.items || root?.data || root?.result || []);
  if (!Array.isArray(rows)) fail('ticktick_projects_invalid', 502);
  return rows.map(row => ({
    id: cleanText(row?.id || row?.projectId || row?.project_id, 160),
    name: cleanText(row?.name || row?.title, 160)
  })).filter(row => row.id && row.name).slice(0, 200);
}
function getTool(tools, name) {
  const found = tools.find(tool => tool.name === name);
  if (!found) fail('ticktick_tool_missing_' + name, 409);
  return found;
}
function inputSchema(tool) {
  return tool?.inputSchema || tool?.input_schema || {};
}
function resolveSchema(root, schema, seen = new Set()) {
  if (!isRecord(schema)) return {};
  let base = {};
  const ref = schema.$ref;
  if (typeof ref === 'string' && ref.startsWith('#/') && !seen.has(ref)) {
    const parts = ref.slice(2).split('/').map(part =>
      part.replace(/~1/g, '/').replace(/~0/g, '~'));
    let target = root;
    for (const part of parts) target = target?.[part];
    if (isRecord(target)) {
      const nextSeen = new Set(seen);
      nextSeen.add(ref);
      base = resolveSchema(root, target, nextSeen);
    }
  }
  const own = {...schema};
  delete own.$ref;
  const resolved = {...base, ...own};
  if (isRecord(base.properties) || isRecord(own.properties)) {
    resolved.properties = {...(base.properties || {}), ...(own.properties || {})};
  }
  if (Array.isArray(base.required) || Array.isArray(own.required)) {
    resolved.required = [...new Set([...(base.required || []), ...(own.required || [])])];
  }
  if (Array.isArray(resolved.allOf)) {
    for (const part of resolved.allOf) {
      const inherited = resolveSchema(root, part, seen);
      Object.assign(resolved, inherited);
      if (isRecord(inherited.properties)) {
        resolved.properties = {...(resolved.properties || {}), ...inherited.properties};
      }
      if (Array.isArray(inherited.required)) {
        resolved.required = [...new Set([...(resolved.required || []), ...inherited.required])];
      }
    }
  }
  return resolved;
}
function schemaVariant(root, schema, type) {
  const resolved = resolveSchema(root, schema);
  const variants = [
    resolved,
    ...(Array.isArray(resolved.anyOf) ? resolved.anyOf : []),
    ...(Array.isArray(resolved.oneOf) ? resolved.oneOf : [])
  ];
  return variants.map(item => resolveSchema(root, item)).find(item => item.type === type) || resolved;
}
function properties(tool) {
  const root = inputSchema(tool);
  const schema = resolveSchema(root, root);
  return isRecord(schema.properties) ? schema.properties : {};
}
function chooseKey(props, aliases) {
  return aliases.find(key => Object.hasOwn(props, key)) || null;
}
function putAlias(args, props, aliases, value) {
  const key = chooseKey(props, aliases);
  if (key) args[key] = value;
  return key;
}
function validateRequired(tool, args) {
  const root = inputSchema(tool);
  const schema = resolveSchema(root, root);
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const key of required) {
    if (!Object.hasOwn(args, key)) fail('ticktick_schema_unsupported_' + tool.name, 409);
  }
}
function chooseUndoneStatus(prop) {
  const values = Array.isArray(prop?.enum) ? prop.enum : [];
  for (const value of ['0', 0, 'todo', 'undone', 'open', 'active', 'incomplete']) {
    if (values.some(item => item === value)) return value;
  }
  if (prop?.type === 'boolean') return false;
  if (prop?.type === 'integer' || prop?.type === 'number') return 0;
  return '0';
}
export function buildTickTickQueryArgs(tool, {projectId, keyword, startDate, endDate, undone = false}) {
  const root = inputSchema(tool);
  const props = properties(tool);
  const args = {};
  if (tool.name === 'filter_tasks' && props.filter) {
    const filterSchema = resolveSchema(root, props.filter);
    const filterProps = isRecord(filterSchema.properties) ? filterSchema.properties : {};
    const filter = {};
    putAlias(filter, filterProps, ['projectIds', 'project_ids'], [projectId]);
    if (startDate) putAlias(filter, filterProps, ['startDate', 'start_date'], startDate);
    if (endDate) putAlias(filter, filterProps, ['endDate', 'end_date'], endDate);
    if (undone) {
      const statusSchema = schemaVariant(root, filterProps.status, 'array');
      const statusItem = resolveSchema(root, statusSchema.items || statusSchema);
      putAlias(filter, filterProps, ['status'],
        [chooseUndoneStatus(statusItem)]);
    }
    validateRequired({name: 'filter_tasks.filter', inputSchema: filterSchema}, filter);
    args.filter = filter;
    putAlias(args, props, ['client_timezone', 'clientTimezone'], 'Asia/Shanghai');
  } else if (tool.name === 'list_completed_tasks_by_date' && props.search) {
    const searchSchema = resolveSchema(root, props.search);
    const searchProps = isRecord(searchSchema.properties) ? searchSchema.properties : {};
    const search = {};
    putAlias(search, searchProps, ['startDate', 'start_date'], startDate);
    putAlias(search, searchProps, ['endDate', 'end_date'], endDate);
    putAlias(search, searchProps, ['projectIds', 'project_ids'], [projectId]);
    validateRequired({name: 'list_completed_tasks_by_date.search', inputSchema: searchSchema}, search);
    args.search = search;
    putAlias(args, props, ['client_timezone', 'clientTimezone'], 'Asia/Shanghai');
  } else if (tool.name === 'search_task') {
    putAlias(args, props, ['query', 'keyword', 'search', 'text'], keyword);
  } else {
    putAlias(args, props, ['projectId', 'project_id', 'project'], projectId);
    if (keyword) putAlias(args, props, ['keyword', 'query', 'search', 'searchText', 'text', 'title'], keyword);
    if (startDate) putAlias(args, props, ['startDate', 'start_date', 'fromDate', 'from'], startDate);
    if (endDate) putAlias(args, props, ['endDate', 'end_date', 'toDate', 'to'], endDate);
    if (undone) {
      const key = chooseKey(props, ['status', 'taskStatus', 'task_status']);
      if (key) args[key] = chooseUndoneStatus(props[key]);
      putAlias(args, props, ['completed', 'isCompleted'], false);
      putAlias(args, props, ['limit', 'pageSize', 'size'], 100);
      putAlias(args, props, ['page', 'pageNo'], 1);
    }
  }
  validateRequired(tool, args);
  return args;
}
function tickTickDueDate(value) {
  if (typeof value !== 'string') return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value + 'T00:00:00+08:00';
  return value;
}
function taskPayload(root, schema, task) {
  const resolved = resolveSchema(root, schema);
  const props = isRecord(resolved.properties) ? resolved.properties : {};
  const payload = {};
  if (!putAlias(payload, props, ['title', 'name'], task.title)) fail('ticktick_schema_title_missing', 409);
  putAlias(payload, props, ['projectId', 'project_id'], task.projectId);
  putAlias(payload, props, ['content', 'description', 'desc'], task.content);
  if (task.dueDate) {
    putAlias(payload, props, ['dueDate', 'due_date', 'deadline', 'date'], tickTickDueDate(task.dueDate));
    putAlias(payload, props, ['isAllDay', 'is_all_day'],
      task.isAllDay ?? /^\d{4}-\d{2}-\d{2}$/.test(task.dueDate));
    putAlias(payload, props, ['timeZone', 'time_zone'], 'Asia/Shanghai');
  }
  putAlias(payload, props, ['priority'], 0);
  validateRequired({name: 'ticktick_task_item', inputSchema: resolved}, payload);
  return payload;
}
export function buildTickTickCreateArgs(tool, projectId, task) {
  const root = inputSchema(tool);
  const props = properties(tool);
  const taskKey = chooseKey(props, ['task']);
  if (!taskKey) fail('ticktick_create_schema_unsupported', 409);
  const args = {[taskKey]: taskPayload(root, props[taskKey], {...task, projectId})};
  putAlias(args, props, ['client_timezone', 'clientTimezone'], 'Asia/Shanghai');
  validateRequired(tool, args);
  return args;
}
export function planTickTickCreateBatches(total, minimum = 3, maximum = 20) {
  if (!Number.isInteger(total) || total < 0 ||
      !Number.isInteger(minimum) || minimum < 1 ||
      !Number.isInteger(maximum) || maximum < minimum) {
    fail('ticktick_batch_limits_invalid', 409);
  }
  const plan = [];
  let remaining = total;
  while (remaining >= minimum) {
    let size = Math.min(maximum, remaining);
    if (remaining - size > 0 && remaining - size < minimum &&
        remaining >= minimum * 2) {
      size = remaining - minimum;
    }
    if (size < minimum) break;
    plan.push({kind: 'batch', count: size});
    remaining -= size;
  }
  while (remaining > 0) {
    plan.push({kind: 'single', count: 1});
    remaining--;
  }
  return plan;
}
export function buildTickTickBatchArgs(tool, projectId, tasks) {
  const root = inputSchema(tool);
  const props = properties(tool);
  const args = {};
  putAlias(args, props, ['projectId', 'project_id', 'project'], projectId);
  const listKey = chooseKey(props, ['tasks', 'items', 'taskList', 'task_list']);
  if (!listKey || !Array.isArray(tasks) || !tasks.length) fail('ticktick_batch_schema_unsupported', 409);
  const listSchema = resolveSchema(root, props[listKey]);
  const minimum = Number.isInteger(listSchema.minItems) ? listSchema.minItems : 3;
  const maximum = Number.isInteger(listSchema.maxItems) ? listSchema.maxItems : 100;
  if (tasks.length < minimum || tasks.length > maximum) fail('ticktick_batch_size_unsupported', 409);
  const itemSchema = resolveSchema(root, listSchema.items || {});
  args[listKey] = tasks.map(task => taskPayload(root, itemSchema, {...task, projectId}));
  putAlias(args, props, ['client_timezone', 'clientTimezone'], 'Asia/Shanghai');
  validateRequired(tool, args);
  return args;
}
function resultRows(value) {
  const root = unwrapTickTickToolResult(value);
  if (Array.isArray(root)) return root;
  for (const key of ['result', 'tasks', 'items', 'results', 'data', 'list']) {
    if (Array.isArray(root?.[key])) return root[key];
  }
  return [];
}
function normalizeTitle(value) {
  return cleanText(value, 500).replace(/\s+/g, ' ').toLocaleLowerCase();
}
function taskTitle(row) {
  return row?.title || row?.name || row?.taskTitle || row?.task_title || '';
}
function taskId(row) {
  return cleanText(row?.id || row?.taskId || row?.task_id, 160) || null;
}
function taskDue(row) {
  const value = row?.dueDate || row?.due_date || row?.deadline || row?.date || null;
  return typeof value === 'string' ? localDate(value) : null;
}
function taskCompleted(row) {
  if (row?.__tickTickCompleted === true ||
      row?.completed === true || row?.isCompleted === true || row?.is_completed === true) return true;
  const status = String(row?.status ?? '').toLowerCase();
  return ['2', 'completed', 'done', 'closed'].includes(status);
}
function taskProjectId(row) {
  return cleanText(row?.projectId || row?.project_id || row?.project?.id, 160) || null;
}
export function normalizeTickTickBatchItem(value, index, task) {
  const root = unwrapTickTickToolResult(value);
  const items = Array.isArray(root?.items) ? root.items : [];
  const indexed = items.find(item => Number.isInteger(item?.index) && item.index === index);
  const positional = !indexed && items.length > index &&
    items.every(item => item?.index == null &&
      (typeof item?.operation === 'string' || item?.errorCode != null || item?.error_code != null))
    ? items[index] : null;
  const item = indexed || positional;
  if (item) {
    const id = taskId(item);
    const operation = cleanText(item.operation, 20).toLowerCase();
    const errorCode = cleanText(item.errorCode || item.error_code, 120) || null;
    if (id && operation === 'update') return {kind: 'linked', taskId: id};
    if (id && (operation === 'add' || !operation)) return {kind: 'created', taskId: id};
    if (errorCode) return {kind: 'failed', errorCode};
    return {kind: 'uncertain'};
  }

  // Compatibility with servers that return created task objects rather than
  // the current SyncTaskResultDto (items[index].taskId).
  const rows = rowsFromTool(value);
  const titleMatches = rows.filter(row =>
    normalizeTitle(taskTitle(row)) === normalizeTitle(task.title));
  const exactMatches = titleMatches.filter(row =>
    taskDue(row) === (task.dueDate ? task.dueDate.slice(0, 10) : null));
  const candidates = exactMatches.length === 1 ? exactMatches :
    (titleMatches.length === 1 ? titleMatches : []);
  const ids = [...new Set(candidates.map(taskId).filter(Boolean))];
  return ids.length === 1 ? {kind: 'created', taskId: ids[0]} : {kind: 'uncertain'};
}
export function findTickTickDuplicate(task, groups, projectId = null) {
  const title = normalizeTitle(task.title);
  const raw = groups.flat().filter(row => normalizeTitle(taskTitle(row)) === title);
  if (!raw.length) return {kind: 'none'};
  const byId = new Map();
  const idless = [];
  for (const row of raw) {
    const id = taskId(row);
    if (!id) { idless.push(row); continue; }
    const previous = byId.get(id);
    const scoped = row.__tickTickScoped === true ||
      (!!projectId && taskProjectId(row) === projectId);
    const completed = taskCompleted(row);
    if (!previous) {
      byId.set(id, {...row, __tickTickScoped: scoped, __tickTickCompleted: completed});
    } else {
      byId.set(id, {
        ...previous, ...row,
        __tickTickScoped: previous.__tickTickScoped || scoped,
        __tickTickCompleted: previous.__tickTickCompleted || completed
      });
    }
  }
  const candidates = [...byId.values(), ...idless];
  const wantedDate = task.dueDate ? task.dueDate.slice(0, 10) : null;
  const exact = candidates.filter(row => {
    const foundDate = taskDue(row);
    return wantedDate === foundDate || (!wantedDate && !foundDate);
  });
  if (!exact.length) return {kind: 'conflict'};
  const trusted = exact.filter(row => row.__tickTickScoped === true ||
    (!!projectId && taskProjectId(row) === projectId));
  const trustedIds = [...new Set(trusted.map(taskId).filter(Boolean))];
  if (trustedIds.length !== 1) return {kind: 'conflict'};
  const match = trusted.find(row => taskId(row) === trustedIds[0]);
  return {kind: taskCompleted(match) ? 'completed' : 'linked', taskId: trustedIds[0]};
}
function localDate(value) {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(date);
  const part = type => parts.find(item => item.type === type)?.value;
  return part('year') + '-' + part('month') + '-' + part('day');
}
function localIsoDateTime(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date(value));
  const part = type => parts.find(item => item.type === type)?.value;
  return part('year') + '-' + part('month') + '-' + part('day') + 'T' +
    part('hour') + ':' + part('minute') + ':' + part('second') + '+08:00';
}
function formatSentAt(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return '时间未知';
  return new Date(value).toLocaleString('zh-CN', {timeZone: 'Asia/Shanghai'});
}
export function formatWechatTask(row, links = []) {
  const personalTarget = cleanText(row.personal_target_at, 80) || null;
  const exactDeadline = personalTarget ||
    (row.due_precision === 'exact' ? cleanText(row.due_at_utc, 80) : null);
  const exactDueDate = exactDeadline ? localIsoDateTime(exactDeadline) : null;
  const dateOnly = localDate(row.due_local_date) || localDate(row.due_at_utc);
  const dueDate = exactDueDate || dateOnly;
  const isAllDay = !exactDueDate && !!dateOnly;
  const reviewSource = row.review_method === 'auto_rule' ? '规则自动确认' : '人工审核';
  const lines = [
    '来源：校序微信任务（' + reviewSource + '）',
    '来源群：' + (cleanText(row.chat_label, 160) || '未记录'),
    '消息时间：' + formatSentAt(row.sent_at),
    '【校序候选正文（已脱敏，非完整微信聊天记录）】',
    cleanText(row.excerpt, 3000) || '校序未保存消息正文，请回微信原会话核对。'
  ];
  if (Array.isArray(links) && links.length) {
    lines.push('【关联链接】');
    for (const link of links.slice(0, 3)) lines.push(cleanText(link, 512));
  }
  if (!dueDate) lines.push('日期：待补日期');
  // Preserve the upstream workflow's provenance-at-end convention, while
  // accurately disclosing that this database has only a redacted excerpt.
  lines.push('【原始信息】来源群：' + (cleanText(row.chat_label, 160) || '未记录') +
    ' · 消息时间：' + formatSentAt(row.sent_at) +
    ' · 校序仅保存脱敏候选摘要，并非完整微信原文。');
  return {
    assignmentId: row.id,
    title: cleanText(row.title, 200),
    dueDate,
    isAllDay,
    sentAt: row.sent_at || null,
    content: lines.join('\n').slice(0, 3900)
  };
}
async function listProjectsWithTools(token, session, tools, fetcher) {
  const tool = getTool(tools, 'list_projects');
  const result = await callTickTickTool(token, session, tool.name, {}, {fetcher, id: 20});
  return normalizeTickTickProjects(result);
}
async function loadConnection(db, userId) {
  const row = await db.prepare(
    'SELECT user_id,token_ciphertext,token_nonce,token_sha256,status,last_verified_at,last_sync_at,' +
    'last_sync_created,last_sync_linked,last_sync_skipped,last_error_code,target_project_id,' +
    'auto_sync_enabled,last_auto_sync_at,last_auto_sync_result,last_auto_sync_error ' +
    'FROM academic_ticktick_connections WHERE user_id=?'
  ).bind(userId).first();
  if (!row) fail('connection_not_found', 404);
  return row;
}
export async function getTickTickConnection(db, userId) {
  const row = await db.prepare(
    'SELECT status,last_verified_at,last_sync_at,last_sync_created,last_sync_linked,' +
    'last_sync_skipped,last_error_code,target_project_id,auto_sync_enabled,' +
    'last_auto_sync_at,last_auto_sync_result,last_auto_sync_error ' +
    'FROM academic_ticktick_connections WHERE user_id=?'
  ).bind(userId).first();
  if (!row) return {schema: 'xiaoxu/ticktick-connection-v1', connected: false};
  return {
    schema: 'xiaoxu/ticktick-connection-v1',
    connected: row.status === 'connected',
    status: row.status,
    lastVerifiedAt: row.last_verified_at || null,
    lastSyncAt: row.last_sync_at || null,
    lastSync: {
      created: row.last_sync_created || 0,
      linked: row.last_sync_linked || 0,
      skipped: row.last_sync_skipped || 0
    },
    targetProjectId: row.target_project_id || null,
    autoSyncEnabled: row.auto_sync_enabled === 1,
    lastAutoSyncAt: row.last_auto_sync_at || null,
    lastAutoSyncResult: row.last_auto_sync_result || null,
    lastAutoSyncError: row.last_auto_sync_error || null,
    lastErrorCode: row.last_error_code || null
  };
}
export async function getTickTickAutomationConfig(db, userId) {
  const row = await db.prepare(
    'SELECT status,target_project_id,auto_sync_enabled ' +
    'FROM academic_ticktick_connections WHERE user_id=?'
  ).bind(userId).first();
  return {
    enabled: row?.status === 'connected' && row?.auto_sync_enabled === 1 &&
      typeof row?.target_project_id === 'string' && row.target_project_id.length > 0,
    targetProjectId: row?.target_project_id || null
  };
}
export async function setTickTickAutomationSettings(db, userId, {
  targetProjectId = null, autoSyncEnabled = false
} = {}, env, {fetcher = fetch, now = () => new Date().toISOString()} = {}) {
  if (targetProjectId !== null &&
      (typeof targetProjectId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(targetProjectId))) {
    fail('invalid_project_id', 400);
  }
  if (typeof autoSyncEnabled !== 'boolean' || (autoSyncEnabled && !targetProjectId)) {
    fail('invalid_automation_settings', 422);
  }
  const connection = await loadConnection(db, userId);
  if (targetProjectId &&
      (autoSyncEnabled || targetProjectId !== connection.target_project_id)) {
    const projects = await listTickTickProjects(db, userId, env, {fetcher});
    if (!projects.projects.some(project => project.id === targetProjectId)) {
      fail('ticktick_project_not_found', 404);
    }
  }
  const result = await db.prepare(
    'UPDATE academic_ticktick_connections SET target_project_id=?,auto_sync_enabled=?,' +
    'updated_at=?,last_auto_sync_error=NULL WHERE user_id=? AND status=\'connected\''
  ).bind(targetProjectId, autoSyncEnabled ? 1 : 0, now(), userId).run();
  if ((result?.meta?.changes ?? result?.changes ?? 0) !== 1) fail('connection_not_found', 404);
  return getTickTickConnection(db, userId);
}
export async function connectTickTick(db, userId, token, env, {fetcher = fetch, now = () => new Date().toISOString()} = {}) {
  if (typeof token !== 'string' || token.length < 12 || token.length > 4096) fail('invalid_token', 400);
  const session = await connectTickTickMcp(token, {fetcher});
  const tools = await listTickTickTools(token, session, {fetcher});
  for (const name of ['list_projects','filter_tasks','list_completed_tasks_by_date','create_task','batch_add_tasks']) {
    if (!tools.some(tool => tool.name === name)) fail('ticktick_tool_missing_' + name, 409);
  }
  const projects = await listProjectsWithTools(token, session, tools, fetcher);
  const encrypted = await encryptTickTickToken(token, userId, env);
  const tokenHash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(token))),
    byte => byte.toString(16).padStart(2, '0')).join('');
  const timestamp = now();
  const previous = await db.prepare(
    'SELECT token_sha256 FROM academic_ticktick_connections WHERE user_id=?'
  ).bind(userId).first();
  if (previous?.token_sha256 && previous.token_sha256 !== tokenHash) {
    await db.prepare('DELETE FROM academic_ticktick_task_links WHERE user_id=?').bind(userId).run();
  }
  await db.batch([
    db.prepare('INSERT OR IGNORE INTO academic_users(id,created_at) VALUES (?,?)').bind(userId, timestamp),
    db.prepare(
      'INSERT INTO academic_ticktick_connections ' +
      '(user_id,token_ciphertext,token_nonce,token_sha256,status,last_verified_at,last_error_code,created_at,updated_at) ' +
      "VALUES (?,?,?,?, 'connected',?,NULL,?,?) ON CONFLICT(user_id) DO UPDATE SET " +
      "token_ciphertext=excluded.token_ciphertext,token_nonce=excluded.token_nonce," +
      "token_sha256=excluded.token_sha256,status='connected',last_verified_at=excluded.last_verified_at," +
      "target_project_id=CASE WHEN academic_ticktick_connections.token_sha256<>excluded.token_sha256 " +
      "THEN NULL ELSE academic_ticktick_connections.target_project_id END," +
      "auto_sync_enabled=CASE WHEN academic_ticktick_connections.token_sha256<>excluded.token_sha256 " +
      "THEN 0 ELSE academic_ticktick_connections.auto_sync_enabled END," +
      "last_sync_at=CASE WHEN academic_ticktick_connections.token_sha256<>excluded.token_sha256 " +
      "THEN NULL ELSE academic_ticktick_connections.last_sync_at END," +
      "last_sync_created=CASE WHEN academic_ticktick_connections.token_sha256<>excluded.token_sha256 " +
      "THEN 0 ELSE academic_ticktick_connections.last_sync_created END," +
      "last_sync_linked=CASE WHEN academic_ticktick_connections.token_sha256<>excluded.token_sha256 " +
      "THEN 0 ELSE academic_ticktick_connections.last_sync_linked END," +
      "last_sync_skipped=CASE WHEN academic_ticktick_connections.token_sha256<>excluded.token_sha256 " +
      "THEN 0 ELSE academic_ticktick_connections.last_sync_skipped END," +
      "last_auto_sync_at=CASE WHEN academic_ticktick_connections.token_sha256<>excluded.token_sha256 " +
      "THEN NULL ELSE academic_ticktick_connections.last_auto_sync_at END," +
      "last_auto_sync_result=CASE WHEN academic_ticktick_connections.token_sha256<>excluded.token_sha256 " +
      "THEN NULL ELSE academic_ticktick_connections.last_auto_sync_result END," +
      "last_auto_sync_error=CASE WHEN academic_ticktick_connections.token_sha256<>excluded.token_sha256 " +
      "THEN NULL ELSE academic_ticktick_connections.last_auto_sync_error END," +
      'last_error_code=NULL,updated_at=excluded.updated_at'
    ).bind(userId, encrypted.ciphertext, encrypted.nonce, tokenHash, timestamp, timestamp, timestamp)
  ]);
  return {
    ...await getTickTickConnection(db, userId),
    projectCount: projects.length
  };
}
export async function disconnectTickTick(db, userId) {
  await db.batch([
    db.prepare('DELETE FROM academic_ticktick_task_links WHERE user_id=?').bind(userId),
    db.prepare('DELETE FROM academic_ticktick_connections WHERE user_id=?').bind(userId)
  ]);
  return {schema: 'xiaoxu/ticktick-connection-v1', connected: false};
}
export async function listTickTickProjects(db, userId, env, {fetcher = fetch} = {}) {
  const row = await loadConnection(db, userId);
  const token = await decryptTickTickToken(row, userId, env);
  const session = await connectTickTickMcp(token, {fetcher});
  const tools = await listTickTickTools(token, session, {fetcher});
  const projects = await listProjectsWithTools(token, session, tools, fetcher);
  return {schema: 'xiaoxu/ticktick-projects-v1', projects};
}
export async function listTickTickDashboard(db, userId, env, {
  fetcher = fetch, now = () => new Date().toISOString()
} = {}) {
  const connection = await loadConnection(db, userId);
  const projectId = connection.target_project_id;
  if (typeof projectId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(projectId)) {
    fail('ticktick_target_project_not_set', 409);
  }
  const token = await decryptTickTickToken(connection, userId, env);
  const session = await connectTickTickMcp(token, {fetcher});
  const tools = await listTickTickTools(token, session, {fetcher});
  const projects = await listProjectsWithTools(token, session, tools, fetcher);
  const project = projects.find(item => item.id === projectId);
  if (!project) fail('ticktick_project_not_found', 404);
  const openTool = getTool(tools, 'filter_tasks');
  const completedTool = getTool(tools, 'list_completed_tasks_by_date');
  const nowValue = now();
  const [openResult, completedResult] = await Promise.all([
    callTickTickTool(token, session, openTool.name,
      buildTickTickQueryArgs(openTool, {projectId, undone: true}), {fetcher, id: 41}),
    callTickTickTool(token, session, completedTool.name,
      buildTickTickQueryArgs(completedTool, {projectId, ...dashboardDateRange(nowValue)}),
      {fetcher, id: 42})
  ]);
  const normalized = normalizeTickTickDashboardRows(
    rowsFromTool(openResult), rowsFromTool(completedResult)
  );
  return {
    schema: 'xiaoxu/ticktick-dashboard-v1',
    project,
    fetchedAt: nowValue,
    openTasks: normalized.openTasks,
    completedTasks: normalized.completedTasks,
    counts: {
      open: normalized.openTasks.length,
      completed: normalized.completedTasks.length
    },
    truncated: normalized.truncated
  };
}
async function acceptedWechatTasks(db, userId) {
  const result = await db.prepare(
    'SELECT a.id,a.title,a.due_at_utc,a.due_local_date,a.due_precision,a.personal_target_at,a.local_status,' +
    'w.id AS candidate_id,w.chat_label,w.sent_at,w.excerpt,w.review_method ' +
    'FROM academic_assignments a JOIN academic_wechat_candidates w ' +
    'ON w.assignment_id=a.id AND w.user_id=a.user_id ' +
    "WHERE a.user_id=? AND w.review_status='accepted' AND a.local_status<>'done' " +
    "AND NOT EXISTS (SELECT 1 FROM academic_ticktick_task_links l " +
    "WHERE l.user_id=a.user_id AND l.assignment_id=a.id " +
    "AND l.sync_state IN ('created','linked','completed')) " +
    'ORDER BY EXISTS (SELECT 1 FROM academic_ticktick_task_links l ' +
    'WHERE l.user_id=a.user_id AND l.assignment_id=a.id), ' +
    '(a.due_local_date IS NULL),a.due_local_date,a.created_at LIMIT ?'
  ).bind(userId, MAX_SYNC_TASKS + 1).all();
  const rows = result.results || [];
  const limited = rows.slice(0, MAX_SYNC_TASKS);
  if (!limited.length) return {tasks: [], truncated: false};
  const ids = limited.map(row => row.candidate_id);
  const found = await db.prepare(
    'SELECT candidate_id,url FROM academic_wechat_candidate_links WHERE user_id=? AND candidate_id IN (' +
    ids.map(() => '?').join(',') + ') ORDER BY candidate_id,position'
  ).bind(userId, ...ids).all();
  const byCandidate = new Map();
  for (const link of found.results || []) {
    if (!byCandidate.has(link.candidate_id)) byCandidate.set(link.candidate_id, []);
    byCandidate.get(link.candidate_id).push(link.url);
  }
  return {
    tasks: limited.map(row => formatWechatTask(row, byCandidate.get(row.candidate_id) || [])),
    truncated: rows.length > MAX_SYNC_TASKS
  };
}
export function rowsFromTool(result) { return resultRows(result); }
function dashboardDateRange(nowValue) {
  const today = localDate(nowValue) || '2100-01-01';
  const start = new Date(today + 'T00:00:00Z');
  start.setUTCDate(start.getUTCDate() - 30);
  return {
    startDate: start.toISOString().slice(0, 10) + 'T00:00:00+08:00',
    endDate: today + 'T23:59:59+08:00'
  };
}
export function normalizeTickTickDashboardRows(openRows = [], completedRows = [], {
  openLimit = 100, completedLimit = 50
} = {}) {
  const normalize = (row, completed) => {
    const id = taskId(row);
    const title = cleanText(taskTitle(row), 200);
    if (!id || !title) return null;
    const dueRaw = row?.dueDate || row?.due_date || row?.deadline || row?.date || null;
    const completedRaw = row?.completedTime || row?.completed_time ||
      row?.completedAt || row?.completed_at || row?.completedDate ||
      row?.completed_date || row?.doneTime || null;
    return {
      id, title, status: completed || taskCompleted(row) ? 'completed' : 'open',
      dueDate: taskDue(row),
      dueAt: typeof dueRaw === 'string' && /T/.test(dueRaw) && Number.isFinite(Date.parse(dueRaw))
        ? localIsoDateTime(dueRaw) : null,
      completedAt: typeof completedRaw === 'string' && /T/.test(completedRaw) &&
        Number.isFinite(Date.parse(completedRaw)) ? localIsoDateTime(completedRaw) : null,
      completedDate: typeof completedRaw === 'string' && !/T/.test(completedRaw)
        ? localDate(completedRaw) : null
    };
  };
  const open = new Map();
  for (const row of Array.isArray(openRows) ? openRows : []) {
    const item = normalize(row, false);
    if (item && item.status === 'open') open.set(item.id, item);
  }
  const completed = new Map();
  for (const row of Array.isArray(completedRows) ? completedRows : []) {
    const item = normalize(row, true);
    if (item) completed.set(item.id, item);
  }
  for (const id of completed.keys()) open.delete(id);
  const openAll = [...open.values()].sort((a, b) =>
    (a.dueDate || '9999-12-31').localeCompare(b.dueDate || '9999-12-31') ||
    a.title.localeCompare(b.title, 'zh-CN'));
  const completedAll = [...completed.values()].sort((a, b) =>
    (b.completedAt || '').localeCompare(a.completedAt || '') || a.title.localeCompare(b.title, 'zh-CN'));
  return {
    openTasks: openAll.slice(0, openLimit),
    completedTasks: completedAll.slice(0, completedLimit),
    truncated: openAll.length > openLimit || completedAll.length > completedLimit
  };
}
function dateRange(tasks, now = new Date().toISOString()) {
  const sent = tasks.map(task => localDate(task.sentAt)).filter(Boolean).sort();
  const today = localDate(now) || '2100-01-01';
  const start = sent[0] || today;
  const startDate = (start > today ? today : start) + 'T00:00:00+08:00';
  const endDate = today + 'T23:59:59+08:00';
  return {startDate, endDate};
}
function mappingStatus(duplicate) {
  if (duplicate.kind === 'completed') return 'completed';
  if (duplicate.kind === 'linked') return 'linked';
  return duplicate.kind;
}
async function saveLink(db, userId, task, projectId, taskIdValue, state, now, errorCode = null) {
  await db.prepare(
    'INSERT INTO academic_ticktick_task_links ' +
    '(user_id,assignment_id,project_id,task_id,sync_state,title_snapshot,due_local_date_snapshot,last_sync_at,last_error_code) ' +
    'VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,assignment_id) DO UPDATE SET ' +
    'project_id=excluded.project_id,task_id=excluded.task_id,sync_state=excluded.sync_state,' +
    'title_snapshot=excluded.title_snapshot,due_local_date_snapshot=excluded.due_local_date_snapshot,' +
    'last_sync_at=excluded.last_sync_at,last_error_code=excluded.last_error_code'
  ).bind(userId, task.assignmentId, projectId, taskIdValue, state, task.title,
    task.dueDate ? task.dueDate.slice(0, 10) : null, now, errorCode).run();
}
export async function syncWechatTasksToTickTick(db, userId, projectId, env, {
  fetcher = fetch, now = () => new Date().toISOString()
} = {}) {
  if (typeof projectId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(projectId)) fail('invalid_project_id', 400);
  const connection = await loadConnection(db, userId);
  const token = await decryptTickTickToken(connection, userId, env);
  const session = await connectTickTickMcp(token, {fetcher});
  const tools = await listTickTickTools(token, session, {fetcher});
  const projects = await listProjectsWithTools(token, session, tools, fetcher);
  if (!projects.some(project => project.id === projectId)) fail('ticktick_project_not_found', 404);
  const required = ['filter_tasks', 'list_completed_tasks_by_date', 'create_task', 'batch_add_tasks'];
  for (const name of required) getTool(tools, name);
  const source = await acceptedWechatTasks(db, userId);
  if (!source.tasks.length) {
    return {schema: 'xiaoxu/ticktick-sync-v1', scanned: 0, created: 0,
      linked: 0, completed: 0, conflicts: 0, uncertain: 0, truncated: source.truncated};
  }
  const existingRows = await db.prepare(
    'SELECT assignment_id,project_id,task_id,sync_state FROM academic_ticktick_task_links WHERE user_id=?'
  ).bind(userId).all();
  const existing = new Map((existingRows.results || []).map(row => [row.assignment_id, row]));
  const filterTool = getTool(tools, 'filter_tasks');
  const completedTool = getTool(tools, 'list_completed_tasks_by_date');
  const batchTool = getTool(tools, 'batch_add_tasks');
  const createTool = getTool(tools, 'create_task');
  const filterResult = await callTickTickTool(token, session, filterTool.name,
    buildTickTickQueryArgs(filterTool, {projectId, undone: true}), {fetcher, id: 30});
  const completedRange = dateRange(source.tasks);
  const completedResult = await callTickTickTool(token, session, completedTool.name,
    buildTickTickQueryArgs(completedTool, {projectId, ...completedRange}), {fetcher, id: 31});
  const openRows = rowsFromTool(filterResult);
  const completedRows = rowsFromTool(completedResult).map(row => ({...row, __tickTickScoped: true, __tickTickCompleted: true}));
  const scopedOpenRows = openRows.map(row => ({...row, __tickTickScoped: true}));
  const nowValue = now();
  const pendingCreate = [];
  let linked = 0, completed = 0, conflicts = 0, uncertain = 0, skipped = 0;
  const seenSourceTasks = new Set();
  for (const task of source.tasks) {
    const sourceKey = normalizeTitle(task.title) + '\n' + (task.dueDate || '');
    if (seenSourceTasks.has(sourceKey)) {
      // Multiple WeChat candidates can describe the same obligation. Preserve
      // an already-confirmed mapping; only new/unresolved duplicates reconcile
      // on the next run against the first task.
      const duplicatePrior = existing.get(task.assignmentId);
      if (duplicatePrior && ['created', 'linked', 'completed'].includes(duplicatePrior.sync_state)) {
        skipped++;
        continue;
      }
      await saveLink(db, userId, task, projectId, null, 'duplicate_unconfirmed',
        nowValue, 'same_source_title_and_date');
      skipped++;
      continue;
    }
    seenSourceTasks.add(sourceKey);
    const prior = existing.get(task.assignmentId);
    if (prior && ['created', 'linked', 'completed'].includes(prior.sync_state)) {
      skipped++;
      continue;
    }
    // Dedupe only against complete project-scoped open and completed task sets.
    // The remote search_task endpoint is not reliable enough to be a correctness source.
    const duplicate = findTickTickDuplicate(task, [scopedOpenRows, completedRows], projectId);
    if (duplicate.kind === 'linked' || duplicate.kind === 'completed') {
      await saveLink(db, userId, task, projectId, duplicate.taskId,
        mappingStatus(duplicate), nowValue);
      if (duplicate.kind === 'completed') completed++; else linked++;
      continue;
    }
    if (duplicate.kind === 'conflict') {
      await saveLink(db, userId, task, projectId, null, 'conflict', nowValue, 'same_title_date_ambiguous');
      conflicts++;
      continue;
    }
    if (prior && ['syncing', 'uncertain', 'created_unconfirmed', 'duplicate_unconfirmed'].includes(prior.sync_state)) {
      await saveLink(db, userId, task, projectId, null, 'uncertain', nowValue, 'prior_write_needs_reconciliation');
      uncertain++;
      continue;
    }
    let reserve;
    if (prior && ['failed', 'conflict'].includes(prior.sync_state)) {
      // These states prove no remote write was confirmed. Recheck all three
      // remote views first, then permit a fresh reservation if ambiguity cleared.
      reserve = await db.prepare(
        "UPDATE academic_ticktick_task_links SET project_id=?,task_id=NULL,sync_state='syncing'," +
        "title_snapshot=?,due_local_date_snapshot=?,last_sync_at=?,last_error_code=NULL " +
        "WHERE user_id=? AND assignment_id=? AND sync_state IN ('failed','conflict')"
      ).bind(projectId, task.title, task.dueDate, nowValue, userId, task.assignmentId).run();
    } else {
      reserve = await db.prepare(
        "INSERT OR IGNORE INTO academic_ticktick_task_links " +
        "(user_id,assignment_id,project_id,task_id,sync_state,title_snapshot,due_local_date_snapshot,last_sync_at) " +
        "VALUES (?,?,?,NULL,'syncing',?,?,?)"
      ).bind(userId, task.assignmentId, projectId, task.title, task.dueDate, nowValue).run();
    }
    const changes = reserve?.meta?.changes ?? reserve?.changes ?? 0;
    if (changes !== 1) { skipped++; continue; }
    pendingCreate.push(task);
  }
  let created = 0;
  if (pendingCreate.length) {
    const batchRoot = inputSchema(batchTool);
    const batchSchema = properties(batchTool);
    const batchKey = chooseKey(batchSchema, ['tasks', 'items', 'taskList', 'task_list']);
    const listSchema = batchKey ? resolveSchema(batchRoot, batchSchema[batchKey]) : {};
    const batchMinimum = Number.isInteger(listSchema?.minItems) ? listSchema.minItems : 3;
    const batchMaximum = Number.isInteger(listSchema?.maxItems) ? listSchema.maxItems : 20;
    const plan = planTickTickCreateBatches(pendingCreate.length, batchMinimum, batchMaximum);
    let offset = 0;
    for (let operation = 0; operation < plan.length; operation++) {
      const step = plan[operation];
      const chunk = pendingCreate.slice(offset, offset + step.count);
      offset += step.count;
      if (step.kind === 'batch') {
        let args;
        try {
          args = buildTickTickBatchArgs(batchTool, projectId, chunk);
        } catch (error) {
          for (const task of chunk) {
            await saveLink(db, userId, task, projectId, null, 'failed', nowValue,
              error instanceof TickTickError ? error.code : 'batch_schema_invalid');
          }
          throw error;
        }
        let result;
        try {
          result = await callTickTickTool(token, session, batchTool.name, args,
            {fetcher, id: 90 + operation});
        } catch {
          // A timeout or dropped response cannot prove that the remote write did
          // not happen. Mark uncertain; next sync searches before any retry.
          for (const task of chunk) {
            await saveLink(db, userId, task, projectId, null, 'uncertain', now(),
              'remote_write_unconfirmed');
          }
          uncertain += chunk.length;
          continue;
        }
        for (let index = 0; index < chunk.length; index++) {
          const task = chunk[index];
          const outcome = normalizeTickTickBatchItem(result, index, task);
          if (outcome.kind === 'created') {
            await saveLink(db, userId, task, projectId, outcome.taskId,
              'created', now());
            created++;
          } else if (outcome.kind === 'linked') {
            await saveLink(db, userId, task, projectId, outcome.taskId,
              'linked', now());
            linked++;
          } else if (outcome.kind === 'failed') {
            await saveLink(db, userId, task, projectId, null, 'failed',
              now(), outcome.errorCode);
            skipped++;
          } else {
            await saveLink(db, userId, task, projectId, null, 'created_unconfirmed',
              now(), 'remote_created_without_task_id');
            uncertain++;
          }
        }
      } else {
        const task = chunk[0];
        let result;
        try {
          const args = buildTickTickCreateArgs(createTool, projectId, task);
          result = await callTickTickTool(token, session, createTool.name, args,
            {fetcher, id: 120 + operation});
        } catch {
          await saveLink(db, userId, task, projectId, null, 'uncertain', now(),
            'remote_write_unconfirmed');
          uncertain++;
          continue;
        }
        const root = unwrapTickTickToolResult(result);
        const row = resultRows(result)[0] || root?.task || root || {};
        const id = taskId(row);
        await saveLink(db, userId, task, projectId, id,
          id ? 'created' : 'created_unconfirmed', now(),
          id ? null : 'remote_created_without_task_id');
        if (id) created++; else uncertain++;
      }
    }
  }
  await db.prepare(
    'UPDATE academic_ticktick_connections SET last_sync_at=?,last_sync_created=?,' +
    'last_sync_linked=?,last_sync_skipped=?,last_error_code=? WHERE user_id=?'
  ).bind(nowValue, created, linked + completed, skipped, uncertain || conflicts ? 'sync_partial' : null, userId).run();
   return {
    schema: 'xiaoxu/ticktick-sync-v1',
    scanned: source.tasks.length,
    created, linked, completed, skipped, conflicts, uncertain,
    truncated: source.truncated
  };
}

export async function autoSyncWechatTasksToTickTick(db, userId, env, {
  fetcher = fetch, now = () => new Date().toISOString()
} = {}) {
  let config;
  try {
    config = await getTickTickAutomationConfig(db, userId);
  } catch {
    return {enabled: false, attempted: false, error: 'automation_unavailable'};
  }
  if (!config.enabled || !config.targetProjectId) {
    return {enabled: false, attempted: false};
  }
  let pending;
  try {
    pending = await db.prepare(
      'SELECT COUNT(*) AS n FROM academic_assignments a ' +
      'JOIN academic_wechat_candidates w ON w.assignment_id=a.id AND w.user_id=a.user_id ' +
      "WHERE a.user_id=? AND w.review_status='accepted' AND a.local_status<>'done' " +
      "AND NOT EXISTS (SELECT 1 FROM academic_ticktick_task_links l " +
      "WHERE l.user_id=a.user_id AND l.assignment_id=a.id " +
      "AND l.sync_state IN ('created','linked','completed'))"
    ).bind(userId).first();
  } catch {
    return {enabled: true, attempted: false, error: 'automation_unavailable'};
  }
  if (!(pending?.n > 0)) {
    return {enabled: true, attempted: false, reason: 'no_pending_tasks'};
  }
  const at = now();
  try {
    const result = await syncWechatTasksToTickTick(
      db, userId, config.targetProjectId, env, {fetcher, now}
    );
    const partial = result.conflicts > 0 || result.uncertain > 0 || result.truncated;
    await db.prepare(
      'UPDATE academic_ticktick_connections SET last_auto_sync_at=?,' +
      'last_auto_sync_result=?,last_auto_sync_error=NULL WHERE user_id=?'
    ).bind(now(), partial ? 'partial' : 'success', userId).run();
    return {enabled: true, attempted: true, result};
  } catch (error) {
    const code = error instanceof TickTickError ? error.code : 'ticktick_auto_sync_failed';
    try {
      await db.prepare(
        'UPDATE academic_ticktick_connections SET last_auto_sync_at=?,' +
        "last_auto_sync_result='failed',last_auto_sync_error=? WHERE user_id=?"
      ).bind(now(), code, userId).run();
    } catch { /* Keep the WeChat ingest successful if the optional audit write fails. */ }
    return {enabled: true, attempted: true, error: code};
  }
}
