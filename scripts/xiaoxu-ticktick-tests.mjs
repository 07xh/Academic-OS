import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TickTickError,
  encryptTickTickToken,
  decryptTickTickToken,
  connectTickTickMcp,
  callTickTickRpc,
  listTickTickTools,
  buildTickTickBatchArgs,
  buildTickTickCreateArgs,
  buildTickTickQueryArgs,
  planTickTickCreateBatches,
  normalizeTickTickProjects,
  findTickTickDuplicate,
  formatWechatTask,
  unwrapTickTickToolResult,
  rowsFromTool,
  normalizeTickTickBatchItem,
  normalizeTickTickDashboardRows
} from '../lib/academic-ticktick.mjs';
import {classifyTickTickSchema} from './ensure-ticktick-schema.mjs';

const token = 'ticktick-personal-access-token-test';
const env = {SCHOOL_SESSION_KEY: Buffer.alloc(32, 7).toString('base64url')};

test('TickTick token is encrypted, owner-bound and decryptable only by the same owner', async () => {
  const encrypted = await encryptTickTickToken(token, 'owner-a', env);
  assert.notEqual(encrypted.ciphertext, token);
  assert.equal(await decryptTickTickToken({
    token_nonce: encrypted.nonce,
    token_ciphertext: encrypted.ciphertext
  }, 'owner-a', env), token);
  await assert.rejects(
    decryptTickTickToken({
      token_nonce: encrypted.nonce,
      token_ciphertext: encrypted.ciphertext
    }, 'owner-b', env),
    error => error instanceof TickTickError && error.code === 'vault_decryption_failed'
  );
});

test('MCP client uses the standard Streamable HTTP initialize handshake', async () => {
  const calls = [];
  const fetcher = async (_url, init) => {
    const headers = new Headers(init.headers);
    const message = JSON.parse(init.body);
    calls.push({headers, message});
    if (message.method === 'initialize') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0', id: message.id,
        result: {
          protocolVersion: '2025-11-25',
          capabilities: {tools: {}},
          serverInfo: {name: 'dida365', version: 'test'}
        }
      }), {
        status: 200,
        headers: {'content-type': 'application/json', 'Mcp-Session-Id': 'session-test'}
      });
    }
    if (message.method === 'notifications/initialized') {
      return new Response(null, {status: 202});
    }
    if (message.method === 'tools/list') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0', id: message.id,
        result: {tools: [{name: 'list_projects', inputSchema: {type: 'object', properties: {}}}]}
      }), {status: 200, headers: {'content-type': 'application/json'}});
    }
    throw new Error('unexpected method');
  };
  const session = await connectTickTickMcp(token, {fetcher});
  assert.equal(session.protocolVersion, '2025-11-25');
  assert.equal(session.sessionId, 'session-test');
  const initialize = calls.find(call => call.message.method === 'initialize');
  assert.equal(initialize.headers.get('authorization'), 'Bearer ' + token);
  assert.equal(initialize.headers.get('mcp-protocol-version'), null);
  assert.equal(initialize.headers.get('mcp-method'), null);
  assert.equal(initialize.headers.get('mcp-name'), null);
  const initialized = calls.find(call => call.message.method === 'notifications/initialized');
  assert.equal(initialized.headers.get('mcp-protocol-version'), '2025-11-25');
  assert.equal(initialized.headers.get('mcp-session-id'), 'session-test');
  const tools = await listTickTickTools(token, session, {fetcher});
  assert.equal(tools[0].name, 'list_projects');
  const listCall = calls.find(call => call.message.method === 'tools/list');
  assert.equal(listCall.headers.get('mcp-session-id'), 'session-test');
});

test('MCP client falls back to an older protocol version when the server rejects the newest', async () => {
  const offered = [];
  const fetcher = async (_url, init) => {
    const message = JSON.parse(init.body);
    if (message.method === 'initialize') {
      offered.push(message.params.protocolVersion);
      if (message.params.protocolVersion === '2025-11-25') {
        return new Response('', {status: 400});
      }
      return new Response(JSON.stringify({
        jsonrpc: '2.0', id: message.id,
        result: {
          protocolVersion: message.params.protocolVersion,
          capabilities: {tools: {}},
          serverInfo: {name: 'dida365', version: 'test'}
        }
      }), {status: 200, headers: {'content-type': 'application/json'}});
    }
    if (message.method === 'notifications/initialized') return new Response(null, {status: 202});
    throw new Error('unexpected method');
  };
  const session = await connectTickTickMcp(token, {fetcher});
  assert.deepEqual(offered, ['2025-11-25', '2025-06-18']);
  assert.equal(session.protocolVersion, '2025-06-18');
});

test('MCP tool calls use standard tools/call JSON-RPC parameters', async () => {
  let captured;
  const fetcher = async (_url, init) => {
    captured = JSON.parse(init.body);
    return new Response(JSON.stringify({
      jsonrpc: '2.0', id: captured.id, result: {content: [{type: 'text', text: '{"ok":true}'}]}
    }), {status: 200, headers: {'content-type': 'application/json'}});
  };
  const result = await callTickTickRpc(token, {
    protocolVersion: '2025-11-25', sessionId: 'session-test'
  }, 'tools/call', {name: 'list_projects', arguments: {}}, {fetcher, id: 9});
  assert.equal(captured.method, 'tools/call');
  assert.deepEqual(captured.params, {name: 'list_projects', arguments: {}});
  assert.equal(result.content[0].text, '{"ok":true}');
});

test('official batch_add_tasks arguments include projectId in each task', () => {
  const tool = {
    name: 'batch_add_tasks',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              title: {type: 'string'},
              projectId: {type: 'string'},
              content: {type: 'string'},
              dueDate: {type: 'string'},
              isAllDay: {type: 'boolean'},
              timeZone: {type: 'string'},
              priority: {type: 'integer'}
            },
            required: ['title', 'projectId']
          }
        }
      },
      required: ['tasks']
    }
  };
  assert.deepEqual(buildTickTickBatchArgs(tool, 'inbox', [{
    title: '提交高数作业',
    content: '来源：校序微信任务',
    dueDate: '2026-12-03'
  }]), {
    tasks: [{
      title: '提交高数作业',
      projectId: 'inbox',
      content: '来源：校序微信任务',
      dueDate: '2026-12-03T00:00:00+08:00',
      isAllDay: true,
      timeZone: 'Asia/Shanghai',
      priority: 0
    }]
  });
});

test('batch planner respects remote minimum and maximum sizes', () => {
  assert.deepEqual(planTickTickCreateBatches(50, 3, 20), [
    {kind: 'batch', count: 20}, {kind: 'batch', count: 20}, {kind: 'batch', count: 10}
  ]);
  assert.deepEqual(planTickTickCreateBatches(4, 3, 3), [
    {kind: 'batch', count: 3}, {kind: 'single', count: 1}
  ]);
  assert.deepEqual(planTickTickCreateBatches(2, 3, 20), [
    {kind: 'single', count: 1}, {kind: 'single', count: 1}
  ]);
});

test('official create_task schema supports one or two pending tasks', () => {
  const tool = {
    name: 'create_task',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'object',
          properties: {
            title: {type: 'string'},
            projectId: {type: 'string'},
            content: {type: 'string'},
            dueDate: {type: 'string'},
            isAllDay: {type: 'boolean'},
            timeZone: {type: 'string'}
          },
          required: ['title', 'projectId']
        }
      },
      required: ['task']
    }
  };
  assert.deepEqual(buildTickTickCreateArgs(tool, 'inbox', {
    title: '提交高数作业',
    content: '来源：校序微信任务',
    dueDate: '2026-12-03'
  }), {
    task: {
      title: '提交高数作业',
      projectId: 'inbox',
      content: '来源：校序微信任务',
      dueDate: '2026-12-03T00:00:00+08:00',
      isAllDay: true,
      timeZone: 'Asia/Shanghai'
    }
  });
});

test('official filter and completed query arguments use nested filter/search objects', () => {
  const filterTool = {
    name: 'filter_tasks',
    inputSchema: {
      type: 'object',
      properties: {
        filter: {
          type: 'object',
          properties: {
            projectIds: {type: 'array', items: {type: 'string'}},
            status: {type: 'array', items: {type: 'integer', enum: [0, 1, 2]}}
          }
        }
      },
      required: ['filter']
    }
  };
  assert.deepEqual(buildTickTickQueryArgs(filterTool, {
    projectId: 'inbox', undone: true
  }), {filter: {projectIds: ['inbox'], status: [0]}});

  const completedTool = {
    name: 'list_completed_tasks_by_date',
    inputSchema: {
      type: 'object',
      properties: {
        search: {
          type: 'object',
          properties: {
            startDate: {type: 'string'},
            endDate: {type: 'string'},
            projectIds: {type: 'array', items: {type: 'string'}}
          },
          required: ['startDate', 'endDate']
        }
      },
      required: ['search']
    }
  };
  assert.deepEqual(buildTickTickQueryArgs(completedTool, {
    projectId: 'inbox', startDate: '2026-11-01T00:00:00+08:00', endDate: '2026-11-30T23:59:59+08:00'
  }), {
    search: {
      startDate: '2026-11-01T00:00:00+08:00',
      endDate: '2026-11-30T23:59:59+08:00',
      projectIds: ['inbox']
    }
  });

  const searchTool = {
    name: 'search_task',
    inputSchema: {
      type: 'object',
      properties: {query: {type: 'string'}},
      required: ['query']
    }
  };
  assert.deepEqual(buildTickTickQueryArgs(searchTool, {
    projectId: 'inbox', keyword: '提交高数作业'
  }), {query: '提交高数作业'});
});

test('project and tool text results are normalized without trusting malformed rows', () => {
  assert.deepEqual(normalizeTickTickProjects({
    content: [{type: 'text', text: JSON.stringify({projects: [
      {id: 'inbox', name: '收集箱'},
      {id: '', name: 'bad'},
      {id: 'school', name: '学习'}
    ]})}]
  }), [
    {id: 'inbox', name: '收集箱'},
    {id: 'school', name: '学习'}
  ]);
  assert.deepEqual(unwrapTickTickToolResult({
    content: [{type: 'text', text: '{"items":[1,2]}'}]
  }), {items: [1, 2]});
});

test('dedupe is project-scoped, date-aware and merges repeated results by task ID', () => {
  const task = {title: '提交高数作业', dueDate: '2026-12-03'};
  const open = {id: 't1', title: '提交高数作业', dueDate: '2026-12-03', status: '0',
    __tickTickScoped: true};
  const searchCopy = {taskId: 't1', title: '提交高数作业', dueDate: '2026-12-03'};
  assert.deepEqual(findTickTickDuplicate(task, [[open], [], [searchCopy]], 'inbox'),
    {kind: 'linked', taskId: 't1'});
  assert.deepEqual(findTickTickDuplicate({
    title: '提交高数作业', dueDate: '2026-12-03T12:00:00+08:00'
  }, [[{
    id: 'tz1', title: '提交高数作业', dueDate: '2026-12-02T16:00:00.000Z',
    __tickTickScoped: true
  }]], 'inbox'), {kind: 'linked', taskId: 'tz1'});
  assert.deepEqual(findTickTickDuplicate(task, [[], [{
    id: 't2', title: '提交高数作业', dueDate: '2026-12-03', __tickTickScoped: true,
    __tickTickCompleted: true
  }], []], 'inbox'), {kind: 'completed', taskId: 't2'});
  assert.deepEqual(findTickTickDuplicate(task, [[{
    id: 't3', title: '提交高数作业', dueDate: '2026-12-04', __tickTickScoped: true
  }]], 'inbox'), {kind: 'conflict'});
  assert.deepEqual(findTickTickDuplicate(task, [[], [], [{
    id: 'other-project', title: '提交高数作业', dueDate: '2026-12-03'
  }]], 'inbox'), {kind: 'conflict'});
  assert.deepEqual(findTickTickDuplicate(task, [[], [], [{
    title: '提交高数作业', dueDate: '2026-12-03'
  }]], 'inbox'), {kind: 'conflict'});
  assert.deepEqual(findTickTickDuplicate(task, [[], [], []], 'inbox'), {kind: 'none'});
});

test('WeChat task preserves its one due date and provenance without claiming full chat history', () => {
  const task = formatWechatTask({
    id: 'assignment-1',
    title: '提交高数作业',
    personal_target_at: '2026-12-03T12:00:00+08:00',
    due_local_date: '2026-12-03',
    due_at_utc: null,
    chat_label: '高数学习群',
    review_method: 'auto_rule',
    sent_at: '2026-12-01T03:00:00.000Z',
    excerpt: '请在周四前提交作业'
  }, ['https://example.edu/homework']);
  assert.equal(task.dueDate, '2026-12-03T12:00:00+08:00');
  assert.equal(task.isAllDay, false);
  assert.match(task.content, /来源：校序微信任务（规则自动确认）/);
  assert.match(task.content, /来源群：高数学习群/);
  assert.match(task.content, /【原始信息】/);
  assert.match(task.content, /并非完整微信原文/);
  assert.match(task.content, /https:\/\/example\.edu\/homework/);
  assert.ok(task.content.endsWith('并非完整微信原文。'));
});

test('TickTick schema classifier distinguishes missing, partial and automation-upgrade states', () => {
  assert.equal(classifyTickTickSchema([]), 'missing');
  assert.equal(classifyTickTickSchema(['academic_ticktick_connections']), 'partial');
  assert.equal(classifyTickTickSchema([
    'academic_ticktick_connections', 'academic_ticktick_task_links'
  ], {
    academic_ticktick_connections: ['user_id'],
    academic_ticktick_task_links: ['user_id']
  }), 'partial');
  const baseConnections = [
    'user_id','token_ciphertext','token_nonce','token_sha256','status',
    'last_verified_at','last_sync_at','last_sync_created','last_sync_linked',
    'last_sync_skipped','last_error_code','created_at','updated_at'
  ];
  const baseLinks = [
    'user_id','assignment_id','project_id','task_id','sync_state',
    'title_snapshot','due_local_date_snapshot','last_sync_at','last_error_code'
  ];
  const baseTables = ['academic_ticktick_connections','academic_ticktick_task_links',
    'academic_wechat_candidates'];
  const legacyColumns = {
    academic_ticktick_connections: baseConnections,
    academic_ticktick_task_links: baseLinks,
    academic_wechat_candidates: ['id']
  };
  assert.equal(classifyTickTickSchema(baseTables, legacyColumns), 'upgrade_required');
  assert.equal(classifyTickTickSchema(baseTables, {
    ...legacyColumns,
    academic_ticktick_connections: [...baseConnections, 'target_project_id'],
  }), 'partial', 'a partly applied additive migration must fail closed');
  assert.equal(classifyTickTickSchema(baseTables, {
    academic_ticktick_connections: [...baseConnections, 'target_project_id',
      'auto_sync_enabled','last_auto_sync_at','last_auto_sync_result','last_auto_sync_error'],
    academic_ticktick_task_links: baseLinks,
    academic_wechat_candidates: ['id','review_method']
  }), 'ready');
});


test('actual TickTick MCP $ref/$defs and anyOf schemas build valid query and write arguments', () => {
  const filterTool = {
    name: 'filter_tasks',
    inputSchema: {
      $defs: {
        TaskFilterOpenapi: {
          type: 'object',
          properties: {
            projectIds: {anyOf: [{type: 'array', items: {type: 'string'}}, {type: 'null'}]},
            status: {anyOf: [{type: 'array', items: {type: 'integer'}}, {type: 'null'}]}
          }
        }
      },
      properties: {
        filter: {$ref: '#/$defs/TaskFilterOpenapi'},
        client_timezone: {anyOf: [{type: 'string'}, {type: 'null'}]}
      },
      required: ['filter']
    }
  };
  assert.deepEqual(buildTickTickQueryArgs(filterTool, {
    projectId: 'project-1', undone: true
  }), {
    filter: {projectIds: ['project-1'], status: [0]},
    client_timezone: 'Asia/Shanghai'
  });

  const completedTool = {
    name: 'list_completed_tasks_by_date',
    inputSchema: {
      $defs: {
        CompletedTaskSearchOpenapi: {
          type: 'object',
          properties: {
            projectIds: {anyOf: [{type: 'array', items: {type: 'string'}}, {type: 'null'}]},
            startDate: {anyOf: [{type: 'string'}, {type: 'null'}]},
            endDate: {anyOf: [{type: 'string'}, {type: 'null'}]}
          }
        }
      },
      properties: {
        search: {$ref: '#/$defs/CompletedTaskSearchOpenapi'},
        client_timezone: {type: 'string'}
      },
      required: ['search']
    }
  };
  assert.deepEqual(buildTickTickQueryArgs(completedTool, {
    projectId: 'project-1',
    startDate: '2026-11-01T00:00:00+08:00',
    endDate: '2026-11-30T23:59:59+08:00'
  }), {
    search: {
      startDate: '2026-11-01T00:00:00+08:00',
      endDate: '2026-11-30T23:59:59+08:00',
      projectIds: ['project-1']
    },
    client_timezone: 'Asia/Shanghai'
  });

  const taskDefinition = {
    type: 'object',
    properties: {
      title: {type: 'string'},
      projectId: {type: 'string'},
      content: {type: 'string'},
      dueDate: {type: 'string'},
      isAllDay: {type: 'boolean'},
      timeZone: {type: 'string'},
      priority: {type: 'integer'}
    },
    required: ['title', 'projectId']
  };
  const createTool = {
    name: 'create_task',
    inputSchema: {
      $defs: {TaskInput: taskDefinition},
      properties: {
        task: {$ref: '#/$defs/TaskInput'},
        client_timezone: {type: 'string'}
      },
      required: ['task']
    }
  };
  const expectedTask = {
    title: '提交高数作业',
    projectId: 'project-1',
    content: '来源：校序微信任务',
    dueDate: '2026-12-03T00:00:00+08:00',
    isAllDay: true,
    timeZone: 'Asia/Shanghai',
    priority: 0
  };
  assert.deepEqual(buildTickTickCreateArgs(createTool, 'project-1', {
    title: '提交高数作业',
    content: '来源：校序微信任务',
    dueDate: '2026-12-03'
  }), {task: expectedTask, client_timezone: 'Asia/Shanghai'});

  const batchTool = {
    name: 'batch_add_tasks',
    inputSchema: {
      $defs: {TaskInput: taskDefinition},
      properties: {
        tasks: {type: 'array', items: {$ref: '#/$defs/TaskInput'}},
        client_timezone: {type: 'string'}
      },
      required: ['tasks']
    }
  };
  const secondTask = {...expectedTask, title: '提交英语作业'};
  const thirdTask = {...expectedTask, title: '提交电路作业'};
  assert.deepEqual(buildTickTickBatchArgs(batchTool, 'project-1', [
    {title: '提交高数作业', content: '来源：校序微信任务', dueDate: '2026-12-03'},
    {title: '提交英语作业', content: '来源：校序微信任务', dueDate: '2026-12-03'},
    {title: '提交电路作业', content: '来源：校序微信任务', dueDate: '2026-12-03'}
  ]), {
    tasks: [expectedTask, secondTask, thirdTask],
    client_timezone: 'Asia/Shanghai'
  });
  assert.deepEqual(planTickTickCreateBatches(2), [
    {kind: 'single', count: 1}, {kind: 'single', count: 1}
  ]);
  assert.deepEqual(planTickTickCreateBatches(3), [{kind: 'batch', count: 3}]);
});


test('actual TickTick read responses unwrap the result array envelope', () => {
  const rows = [
    {id: 'task-1', projectId: 'project-1', title: 'Existing task', status: 0},
    {id: 'task-2', projectId: 'project-1', title: 'Another task', status: 0}
  ];
  assert.deepEqual(rowsFromTool({structuredContent: {result: rows}}), rows);
});

test('actual batch_add_tasks SyncTaskResultDto maps by index and taskId', () => {
  const response = {
    structuredContent: {
      status: 'partial',
      items: [
        {operation: 'add', index: 0, taskId: 'created-1', etag: 'etag-1'},
        {operation: 'update', index: 1, taskId: 'linked-2', etag: 'etag-2'},
        {operation: 'add', index: 2, errorCode: 'invalid_due_date'}
      ]
    }
  };
  const task = {title: 'Test task', dueDate: '2026-12-03'};
  assert.deepEqual(normalizeTickTickBatchItem(response, 0, task),
    {kind: 'created', taskId: 'created-1'});
  assert.deepEqual(normalizeTickTickBatchItem(response, 1, task),
    {kind: 'linked', taskId: 'linked-2'});
  assert.deepEqual(normalizeTickTickBatchItem(response, 2, task),
    {kind: 'failed', errorCode: 'invalid_due_date'});
  assert.deepEqual(normalizeTickTickBatchItem({
    structuredContent: {status: 'complete', items: [{operation: 'add', taskId: 'created-positional'}]}
  }, 0, task), {kind: 'created', taskId: 'created-positional'});
});

test('batch_add_tasks legacy task-object response remains supported', () => {
  const task = {title: 'Test task', dueDate: '2026-12-03'};
  assert.deepEqual(normalizeTickTickBatchItem({
    structuredContent: {items: [{
      id: 'legacy-created',
      title: 'Test task',
      dueDate: '2026-12-03'
    }]}
  }, 0, task), {kind: 'created', taskId: 'legacy-created'});
});

test('read-only dashboard normalizes safe task fields and separates completed records', () => {
  const result = normalizeTickTickDashboardRows([
    {id:'open-1',title:'完成电路实验报告',dueDate:'2026-12-02'},
    {id:'open-2',title:'无截止日期任务',status:0},
    {id:'done-duplicate',title:'same id but open copy',status:0}
  ], [
    {id:'done-1',title:'已完成高数作业',completedTime:'2026-11-29T12:00:00+08:00',
      content:'private notes must not be returned'},
    {id:'done-duplicate',title:'同一任务已完成',completedTime:'2026-11-28T12:00:00+08:00'},
    {id:'done-date-only',title:'仅有完成日期',completedDate:'2026-11-27'}
  ]);
  assert.deepEqual(result.openTasks.map(row=>row.id),['open-1','open-2']);
  assert.deepEqual(result.completedTasks.map(row=>row.id),['done-1','done-duplicate','done-date-only']);
  assert.equal(result.openTasks[0].dueDate,'2026-12-02');
  assert.equal(result.openTasks[1].dueDate,null);
  assert.equal(result.completedTasks[0].status,'completed');
  assert.equal(result.completedTasks[0].completedAt,'2026-11-29T12:00:00+08:00');
  assert.equal(result.completedTasks[2].completedAt,null);
  assert.equal(result.completedTasks[2].completedDate,'2026-11-27',
    'date-only completion must not be converted into a guessed clock time');
  assert.equal(Object.hasOwn(result.completedTasks[0],'content'),false,
    'the read-only dashboard never exposes task descriptions or notes');
});

test('read-only dashboard reports truncation instead of implying a complete result', () => {
  const openRows = Array.from({length:3},(_,i)=>({id:'open-'+i,title:'任务 '+i}));
  const result = normalizeTickTickDashboardRows(openRows,[],{openLimit:2});
  assert.equal(result.openTasks.length,2);
  assert.equal(result.truncated,true);
});
