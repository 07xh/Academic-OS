import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../public/xiaoxu-ticktick-dashboard.js', import.meta.url), 'utf8');

function harness(fetcher) {
  const listeners = {};
  const host = {innerHTML: ''};
  const auth = {value: true};
  const context = {
    document: {
      getElementById: id => id === 'xuTickTickDashboardHost' ? host : null,
      addEventListener: (name, callback) => { listeners[name] = callback; }
    },
    XiaoxuOwnerAuth: {connected: () => auth.value},
    fetch: fetcher,
    Intl, Date, Number, String, Array, Object, Map, Error,
    setTimeout, clearTimeout
  };
  context.globalThis = context;
  vm.runInNewContext(source, context, {filename: 'xiaoxu-ticktick-dashboard.js'});
  return {api: context.XiaoxuTickTickDashboard, host, listeners, auth};
}

test('TickTick dashboard is read-only and renders escaped project task snapshots', async () => {
  const calls = [];
  const data = {
    schema: 'xiaoxu/ticktick-dashboard-v1',
    project: {id: 'school-project', name: '学校任务'},
    fetchedAt: '2026-11-30T12:00:00+08:00',
    openTasks: [{id: 'task-1', title: '<script>alert(1)</script>', status: 'open',
      dueDate: '2026-12-02', dueAt: null, completedAt: null}],
    completedTasks: [{id: 'task-2', title: '已完成任务', status: 'completed',
      dueDate: null, dueAt: null, completedAt: '2026-11-29T12:00:00+08:00'}],
    counts: {open: 1, completed: 1},
    truncated: false
  };
  const h = harness(async (url, init) => {
    calls.push({url, init});
    return new Response(JSON.stringify(data), {
      status: 200, headers: {'content-type': 'application/json'}
    });
  });
  assert.match(h.api.panel(), /只读/);
  assert.equal(await h.api.refresh(), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/v1/ticktick/tasks');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.body, undefined);
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.match(h.host.innerHTML, /学校任务/);
  assert.match(h.host.innerHTML, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(h.host.innerHTML, /<script>alert/);
  assert.match(h.host.innerHTML, /只读展示/);
  h.listeners.click({
    preventDefault() {},
    target: {closest: () => ({
      hasAttribute: name => name === 'data-xu-tick-view',
      getAttribute: name => name === 'data-xu-tick-view' ? 'completed' : null
    })}
  });
  assert.match(h.host.innerHTML, /已完成任务/);
  assert.doesNotMatch(h.host.innerHTML, /alert\(1\)/);
  assert.equal(calls.length, 1, 'switching dashboard filters never calls a write API');
  h.auth.value = false;
  h.api.disconnect();
  assert.match(h.host.innerHTML, /打开数据连接/);
});

test('TickTick dashboard reports an unconfigured connection without creating tasks', async () => {
  const h = harness(async () => new Response(JSON.stringify({
    error: 'connection_not_found'
  }), {status: 404, headers: {'content-type': 'application/json'}}));
  assert.equal(await h.api.refresh(), false);
  assert.match(h.host.innerHTML, /尚未在校序绑定滴答清单/);
  assert.match(h.host.innerHTML, /打开数据连接/);
});
