'use strict';

async function readJson(path) {
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), 6000);
  try {
    const response = await fetch(path, {
      method: 'GET', credentials: 'same-origin', cache: 'no-store',
      redirect: 'manual', headers: { Accept: 'application/json' }, signal: ctrl.signal,
    });
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      return { status: 401, data: null };
    }
    const type = response.headers.get('content-type') || '';
    const data = type.toLowerCase().startsWith('application/json') ? await response.json() : null;
    return { status: response.status, data };
  } finally { clearTimeout(timeout); }
}

function revisionLabel({ status, data }) {
  const sha = data?.commit || data?.sha || data?.revision || data?.gitSha;
  if (status === 200 && typeof sha === 'string' && /^[a-f0-9]{7,64}$/i.test(sha)) {
    return '已响应 · 版本 ' + sha.slice(0, 10);
  }
  if (status === 401 || status === 403) return '需要登录后核对版本';
  return '暂未核对到部署版本';
}

function databaseLabel({ status, data }) {
  if (status === 401 || status === 403) return '需要登录校序，或当前会话无权检查';
  if (status === 200 && data?.databaseReady === true && data?.loginAuthenticated === true) return '已登录 · 云端数据库就绪';
  if (status === 503 && data?.status === 'database_schema_incomplete') return '云端响应了，数据库结构尚未就绪';
  if (status === 503 || status >= 500) return '云端服务暂不可用';
  return '未收到预期的状态回执';
}

const refresh = document.getElementById('refresh');
const revision = document.getElementById('revision');
const database = document.getElementById('database');
const checked = document.getElementById('checked');

async function checkStatus() {
  if (refresh.disabled) return;
  refresh.disabled = true;
  revision.textContent = database.textContent = '检查中…';
  checked.textContent = '';
  try {
    await Promise.all([
      readJson('/revision.json').then(x => {revision.textContent = revisionLabel(x);}, () => {revision.textContent = '网络异常，未能读取部署版本';}),
      readJson('/api/v1/health').then(x => {database.textContent = databaseLabel(x);}, () => {database.textContent = '网络异常，未能检查校序云端';}),
    ]);
    const time = new Intl.DateTimeFormat('zh-CN', {timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(new Date());
    checked.textContent = '本次检查 ' + time + '（北京时间）';
  } finally { refresh.disabled = false; }
}

refresh.hidden = false;
refresh.addEventListener('click', checkStatus);
void checkStatus();
