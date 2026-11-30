import assert from 'node:assert/strict';
import {
  TickTickError,
  encryptTickTickToken,
  decryptTickTickToken,
  connectTickTickMcp,
  listTickTickTools,
  callTickTickTool,
  normalizeTickTickProjects,
  buildTickTickBatchArgs,
  findTickTickDuplicate,
  formatWechatTask
} from '../lib/academic-ticktick.mjs';
import {classifyTickTickSchema} from './ensure-ticktick-schema.mjs';

const secret = Buffer.alloc(32, 7).toString('base64url');
const env = {SCHOOL_SESSION_KEY: secret};

{
  const encrypted = await encryptTickTickToken('personal-token-for-test', 'owner-a', env);
  assert.ok(encrypted.nonce);
  assert.ok(encrypted.ciphertext);
  const row = {token_nonce: encrypted.nonce, token_ciphertext: encrypted.ciphertext};
  assert.equal(await decryptTickTickToken(row, 'owner-a', env), 'personal-token-for-test');
  await assert.rejects(
    () => decryptTickTickToken(row, 'owner-b', env),
    error => error instanceof TickTickError && error.code === 'vault_decryption_failed'
  );
}

{
  const calls = [];
  const fetcher = async (_url, options) => {
    const request = JSON.parse(options.body);
    calls.push({request, headers: options.headers});
    if (request.method === 'server/discover') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0', id: request.id, result: {protocolVersion: '2026-07-28'}
      }), {status: 200, headers: {'content-type': 'application/json'}});
    }
    if (request.method === 'tools/list') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0', id: request.id,
        result: {tools: [{name: 'list_projects', inputSchema: {type: 'object', properties: {}}}]}
      }), {status: 200, headers: {'content-type': 'application/json'}});
    }
    if (request.method === 'tools/call') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0', id: request.id,
        result: {structuredContent: {projects: [{id: 'inbox', name: '收集箱'}]}}
      }), {status: 200, headers: {'content-type': 'application/json'}});
    }
    throw new Error('unexpected MCP method: ' + request.method);
  };
  const session = await connectTickTickMcp('test-bearer-token', {fetcher});
  assert.equal(session.era, 'modern');
  const tools = await listTickTickTools('test-bearer-token', session, {fetcher});
  assert.equal(tools[0].name, 'list_projects');
  const result = await callTickTickTool('test-bearer-token', session, 'list_projects', {}, {fetcher});
  const projects = normalizeTickTickProjects(result);
  assert.deepEqual(projects, [{id: 'inbox', name: '收集箱'}]);
  assert.equal(calls[0].headers.get('authorization'), 'Bearer test-bearer-token');
  assert.equal(calls[0].headers.get('Mcp-Method'), 'server/discover');
  assert.equal(calls[2].headers.get('Mcp-Name'), 'list_projects');
}

{
  const methods = [];
  const fetcher = async (_url, options) => {
    const request = JSON.parse(options.body);
    methods.push(request.method);
    if (request.method === 'server/discover') return new Response('not found', {status: 404});
    if (request.method === 'initialize') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0', id: request.id,
        result: {protocolVersion: '2025-11-25', capabilities: {}}
      }), {status: 200, headers: {
        'content-type': 'application/json', 'Mcp-Session-Id': 'legacy-session'
      }});
    }
    if (request.method === 'notifications/initialized') return new Response(null, {status: 202});
    if (request.method === 'tools/list') {
      assert.equal(options.headers.get('Mcp-Session-Id'), 'legacy-session');
      return new Response('event: message\ndata: ' + JSON.stringify({
        jsonrpc: '2.0', id: request.id,
        result: {tools: [{name: 'list_projects', inputSchema: {type: 'object', properties: {}}}]}
      }) + '\n\n', {status: 200, headers: {'content-type': 'text/event-stream'}});
    }
    throw new Error('unexpected legacy method: ' + request.method);
  };
  const session = await connectTickTickMcp('test-bearer-token', {fetcher});
  assert.equal(session.era, 'legacy');
  assert.equal(session.sessionId, 'legacy-session');
  const tools = await listTickTickTools('test-bearer-token', session, {fetcher});
  assert.equal(tools.length, 1);
  assert.deepEqual(methods, ['server/discover', 'initialize', 'notifications/initialized', 'tools/list']);
}

{
  const tool = {
    name: 'batch_add',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {type: 'string'},
        tasks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: {type: 'string'},
              content: {type: 'string'},
              dueDate: {type: 'string'}
            },
            required: ['title', 'content']
          }
        }
      },
      required: ['projectId', 'tasks']
    }
  };
  const args = buildTickTickBatchArgs(tool, 'inbox', [{
    title: '高数作业',
    content: '来源：校序微信任务人工审核',
    dueDate: '2026-12-02'
  }]);
  assert.equal(args.projectId, 'inbox');
  assert.equal(args.tasks[0].title, '高数作业');
  assert.equal(args.tasks[0].dueDate, '2026-12-02');
  assert.equal(args.tasks[0].content, '来源：校序微信任务人工审核');
}

{
  const task = {title: '四级报名', dueDate: '2026-12-01'};
  assert.equal(findTickTickDuplicate(task, [[
    {id: 'open-1', title: '四级报名', dueDate: '2026-12-01', status: '0'}
  ], [], []]).kind, 'linked');
  assert.equal(findTickTickDuplicate(task, [[], [
    {id: 'done-1', title: '四级报名', dueDate: '2026-12-01', status: '2'}
  ], []]).kind, 'completed');
  assert.equal(findTickTickDuplicate(task, [[
    {id: 'open-2', title: '四级报名', dueDate: '2026-12-03', status: '0'}
  ], [], []]).kind, 'conflict');
  assert.equal(findTickTickDuplicate(task, [[], [], []]).kind, 'none');
}

{
  const task = formatWechatTask({
    id: 'assignment-1',
    title: '高数作业',
    due_local_date: '2026-12-02',
    sent_at: '2026-11-30T01:00:00.000Z',
    chat_label: '高数学习群',
    excerpt: '请在周三前完成练习册。',
    local_status: 'todo'
  }, ['https://example.edu/task']);
  assert.equal(task.assignmentId, 'assignment-1');
  assert.equal(task.dueDate, '2026-12-02');
  assert.match(task.content, /已脱敏/);
  assert.match(task.content, /高数学习群/);
  assert.match(task.content, /https:\/\/example\.edu\/task/);
}

{
  const names = ['academic_ticktick_connections', 'academic_ticktick_task_links'];
  const columns = {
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
  assert.equal(classifyTickTickSchema(names, columns), 'ready');
  assert.equal(classifyTickTickSchema(['academic_ticktick_connections'], columns), 'partial');
  assert.equal(classifyTickTickSchema([], {}), 'missing');
}

console.log('校序 TickTick MCP adapter, vault, dedupe and schema tests passed');
