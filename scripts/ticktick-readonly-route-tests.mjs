import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { onRequestGet } from '../functions/api/v1/ticktick/readonly.js';

if (!globalThis.crypto) {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto });
}

const encoder = new TextEncoder();
const toBase64Url = value => Buffer.from(value).toString('base64url');
const keys = await crypto.subtle.generateKey({
  name: 'RSASSA-PKCS1-v1_5',
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: 'SHA-256',
}, true, ['sign', 'verify']);
const jwk = await crypto.subtle.exportKey('jwk', keys.publicKey);
jwk.kid = 'ticktick-route-test-key';
jwk.alg = 'RS256';

const now = Math.floor(Date.now() / 1000);
const header = toBase64Url(JSON.stringify({ alg: 'RS256', kid: jwk.kid, typ: 'JWT' }));
const claims = toBase64Url(JSON.stringify({
  iss: 'https://test.cloudflareaccess.com',
  aud: ['ticktick-route-test-audience'],
  sub: 'synthetic-owner-subject',
  iat: now,
  nbf: now - 1,
  exp: now + 300,
}));
const signingInput = header + '.' + claims;
const signature = await crypto.subtle.sign(
  'RSASSA-PKCS1-v1_5',
  keys.privateKey,
  encoder.encode(signingInput),
);
const assertion = signingInput + '.' + toBase64Url(new Uint8Array(signature));

const originalFetch = globalThis.fetch;
const methods = [];
const toolCalls = [];
globalThis.fetch = async (url, options = {}) => {
  const target = String(url);
  if (target === 'https://test.cloudflareaccess.com/cdn-cgi/access/certs') {
    return new Response(JSON.stringify({ keys: [jwk] }), {
      headers: { 'content-type': 'application/json' },
    });
  }
  assert.equal(target, 'https://mcp.dida365.com');
  assert.equal(options.redirect, 'manual');
  const request = JSON.parse(options.body);
  methods.push(request.method);
  if (request.method === 'tools/call') toolCalls.push(request.params?.name);
  const response = result => new Response(JSON.stringify({
    jsonrpc: '2.0',
    id: request.id,
    result,
  }), {
    headers: {
      'content-type': 'application/json',
      'mcp-session-id': 'ticktick-route-test-session',
    },
  });
  if (request.method === 'initialize') {
    return response({ protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'test', version: '1' } });
  }
  if (request.method === 'notifications/initialized') {
    assert.equal(Object.hasOwn(request, 'id'), false);
    return new Response(null, { status: 202 });
  }
  if (request.method === 'tools/list') {
    return response({ tools: [
      { name: 'list_projects' },
      { name: 'filter_tasks' },
      { name: 'list_completed_tasks_by_date' },
    ] });
  }
  if (request.method === 'tools/call') {
    const name = request.params.name;
    const values = name === 'list_projects'
      ? [{ id: 'project-1', name: '学习' }]
      : name === 'filter_tasks'
        ? [{ id: 'task-1', projectId: 'project-1', title: '只读看板验收任务', status: 0 }]
        : [];
    return response({ content: [{ type: 'text', text: JSON.stringify(values) }] });
  }
  throw new Error('Unexpected MCP method: ' + request.method);
};

try {
  const env = {
    ACCESS_TEAM_DOMAIN: 'test.cloudflareaccess.com',
    ACCESS_AUD: 'ticktick-route-test-audience',
    TICKTICK_MCP_TOKEN: 'synthetic-token-that-is-not-a-real-credential',
    // Deliberately no ACADEMIC_DB: Access-authenticated TickTick reads do not use D1.
  };
  const request = new Request('https://dorm.example/api/v1/ticktick/readonly', {
    headers: { 'Cf-Access-Jwt-Assertion': assertion },
  });
  const response = await onRequestGet({ request, env });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control') || '', /no-store/);
  assert.match(response.headers.get('vary') || '', /Cf-Access-Jwt-Assertion/);
  const body = await response.json();
  assert.equal(body.readOnly, true);
  assert.equal(body.tasks.length, 1);
  assert.equal(body.tasks[0].title, '只读看板验收任务');
  assert.deepEqual(toolCalls, ['list_projects', 'filter_tasks', 'list_completed_tasks_by_date']);
  assert.equal(toolCalls.some(name => ['create_task', 'update_task', 'complete_task', 'delete_task'].includes(name)), false);

  const denied = await onRequestGet({
    request: new Request('https://dorm.example/api/v1/ticktick/readonly'),
    env,
  });
  assert.equal(denied.status, 401);
  console.log('TickTick read-only route authentication tests passed');
} finally {
  globalThis.fetch = originalFetch;
}
