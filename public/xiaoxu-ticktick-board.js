/* TickTick read-only board (V2.1 UI & Interaction Refactor).
 * Tasks remain owned by TickTick; this UI has no mutation controls.
 * Public API preserved: XiaoxuTickTickBoard.{panel, refresh, refreshIfStale, disconnect}
 */
(function (root) {
  'use strict';

  const host = () => document.getElementById('xuTickTickBoardHost');
  const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[c]));

  let data = null;
  let busy = false;
  let error = '';
  let generation = 0;
  let lastReadAt = 0;

  // UI & Interaction state
  let filter = 'open';       // 'open' | 'done' | 'all'
  let timeFilter = 'all';    // 'all' | 'dated' | 'undated'
  let projectFilter = 'all'; // 'all' | projectName
  let tagFilter = '';        // '' | tag string
  let reviewOnly = false;
  let viewMode = 'grouped';  // 'grouped' | 'flat'
  let query = '';
  let isComposing = false;
  let selectedTaskKey = '';
  let mobileDrawerOpen = false;
  let collapsed = { dated: false, undated: false, done: false };
  let copyFeedback = '';
  let copyTimer = null;

  function taskKey(task, index) {
    return String(task?.id || task?.taskId || `${task?.projectName || 'inbox'}::${task?.title || ''}::${index}`);
  }

  function isOpenTask(task) {
    return task.status !== 2 && task.status !== -1;
  }

  function isReviewTag(task) {
    const tags = Array.isArray(task.tags) ? task.tags.join(' ') : '';
    const proj = String(task.projectName || '');
    return /待审核|待确认|变更待核/.test(tags + ' ' + proj);
  }

  function formatDate(value) {
    if (!value || !Number.isFinite(Date.parse(value))) return '无截止日期';
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date(value));
  }

  function formatShortDate(value) {
    if (!value || !Number.isFinite(Date.parse(value))) return '无截止日期';
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date(value));
  }

  function formatSyncClock(ts) {
    if (!ts) return '';
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(new Date(ts));
  }

  function dueBadgeInfo(task) {
    if (task.status === 2) return { text: '已完成', tone: 'done' };
    if (task.status === -1) return { text: '已放弃', tone: 'muted' };
    if (!task.dueDate || !Number.isFinite(Date.parse(task.dueDate))) {
      return { text: '无截止日期', tone: 'muted' };
    }
    const dueMs = Date.parse(task.dueDate);
    const diffDays = Math.ceil((dueMs - Date.now()) / 86400000);
    const short = formatShortDate(task.dueDate);
    if (diffDays < 0) return { text: `${short} · 已逾期`, tone: 'danger' };
    if (diffDays === 0) return { text: `${short} · 今天`, tone: 'warn' };
    if (diffDays <= 3) return { text: `${short} · 剩${diffDays}天`, tone: 'warn' };
    return { text: `${short} · 剩${diffDays}天`, tone: 'accent' };
  }

  function safeExternalUrl(raw) {
    try {
      const u = new URL(String(raw || '').trim());
      if (u.protocol === 'https:' || u.protocol === 'http:') return u.href;
    } catch {}
    return '';
  }

  function linkifySafe(text) {
    const raw = String(text || '');
    const re = /https?:\/\/[^\s<>"'）)】》]+/g;
    let out = '';
    let last = 0;
    let match;
    while ((match = re.exec(raw)) !== null) {
      out += esc(raw.slice(last, match.index));
      const candidate = match[0].replace(/[.,;:!?，。；：！？]+$/, '');
      const trailing = match[0].slice(candidate.length);
      const safe = safeExternalUrl(candidate);
      if (safe) {
        out += `<a class="xu-tt2-inline-link" href="${esc(safe)}" target="_blank" rel="noopener noreferrer">${esc(candidate)}</a>${esc(trailing)}`;
      } else {
        out += esc(match[0]);
      }
      last = match.index + match[0].length;
    }
    out += esc(raw.slice(last));
    return out;
  }

  function deduplicatedTags(task) {
    const proj = String(task.projectName || '').trim();
    const tags = Array.isArray(task.tags) ? task.tags : [];
    const seen = new Set();
    const out = [];
    for (const raw of tags) {
      const t = String(raw || '').trim();
      if (!t || t === proj || seen.has(t)) continue;
      seen.add(t);
      out.push(t);
    }
    return out;
  }

  function availableProjects() {
    const names = new Set();
    for (const p of data?.projects || []) {
      const n = String(p?.name || p?.title || (typeof p === 'string' ? p : '')).trim();
      if (n) names.add(n);
    }
    for (const t of data?.tasks || []) {
      names.add(projectName(t));
    }
    return [...names].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }

  function projectName(task) {
    return String(task.projectName || '').trim() || '收件箱';
  }

  function filteredRows() {
    if (!data) return [];
    const needle = query.trim().toLocaleLowerCase();
    return (data.tasks || [])
      .map((task, idx) => ({ task, key: taskKey(task, idx) }))
      .filter(({ task }) => {
        const open = isOpenTask(task);
        if (filter === 'open' && !open) return false;
        if (filter === 'done' && open) return false;
        if (reviewOnly && !isReviewTag(task)) return false;
        if (projectFilter !== 'all' && projectName(task) !== projectFilter) return false;
        if (tagFilter && !(Array.isArray(task.tags) && task.tags.includes(tagFilter))) return false;
        const hasDue = Boolean(task.dueDate && Number.isFinite(Date.parse(task.dueDate)));
        if (timeFilter === 'dated' && !hasDue) return false;
        if (timeFilter === 'undated' && hasDue) return false;
        if (!needle) return true;
        const hay = [
          task.title,
          task.content,
          task.projectName,
          (task.tags || []).join(' ')
        ]
          .join(' ')
          .toLocaleLowerCase();
        return hay.includes(needle);
      })
      .sort((a, b) => {
        const aDone = a.task.status === 2 || a.task.status === -1;
        const bDone = b.task.status === 2 || b.task.status === -1;
        if (aDone !== bDone) return aDone ? 1 : -1;
        const ad = Date.parse(a.task.dueDate || '') || Infinity;
        const bd = Date.parse(b.task.dueDate || '') || Infinity;
        return ad - bd;
      });
  }

  function renderTaskCard({ task, key }) {
    const selected = key === selectedTaskKey;
    const due = dueBadgeInfo(task);
    const tags = deduplicatedTags(task);
    const snippet = String(task.content || '').trim();
    const statusLabel = task.status === 2 ? '已完成' : task.status === -1 ? '已放弃' : '待办';
    const statusTone = task.status === 2 ? 'done' : task.status === -1 ? 'muted' : 'open';

    return `
      <article
        class="xu-tt2-card ${selected ? 'is-selected' : ''}"
        data-tt-select="${esc(key)}"
        role="button"
        tabindex="0"
        aria-pressed="${selected ? 'true' : 'false'}"
      >
        <div class="xu-tt2-card-top">
          <div class="xu-tt2-card-meta">
            <span class="xu-tt2-status xu-tt2-tone-${statusTone}">${statusLabel}</span>
            <span class="xu-tt2-proj">${esc(task.projectName || '收件箱')}</span>
          </div>
          <span class="xu-tt2-due xu-tt2-tone-${due.tone}">${esc(due.text)}</span>
        </div>
        <h3 class="xu-tt2-title">${esc(task.title)}</h3>
        ${snippet ? `<p class="xu-tt2-snippet">${esc(snippet)}</p>` : ''}
        ${tags.length ? `
          <div class="xu-tt2-tags">
            ${tags.slice(0, 4).map((t) => `<button type="button" class="xu-tt2-tag ${tagFilter === t ? 'is-active' : ''}" data-tt-tag="${esc(t)}">#${esc(t)}</button>`).join('')}
          </div>
        ` : ''}
      </article>
    `;
  }

  function renderInspector(items) {
    const entry = items.find((x) => x.key === selectedTaskKey) || items[0] || null;
    if (!entry) {
      return `
        <div class="xu-tt2-inspector-empty">
          <p>选择左侧任意任务，查看完整标题、原始正文与标签详情。</p>
        </div>
      `;
    }
    const { task, key } = entry;
    const due = dueBadgeInfo(task);
    const tags = deduplicatedTags(task);
    const rawContent = String(task.content || '').trim();
    // Long WeChat notices often land in title with empty content; display full body cleanly in inspector
    const displayBody = rawContent || (String(task.title || '').length > 42 ? String(task.title) : '');
    const taskUrl = safeExternalUrl(task.url || task.webUrl || '');

    return `
      <div class="xu-tt2-inspector-inner">
        <div class="xu-tt2-inspector-head">
          <div class="xu-tt2-card-meta">
            <span class="xu-tt2-proj">${esc(task.projectName || '收件箱')}</span>
            <span class="xu-tt2-due xu-tt2-tone-${due.tone}">${esc(due.text)}</span>
          </div>
          <h2 class="xu-tt2-inspector-title">${esc(task.title)}</h2>
        </div>

        <div class="xu-tt2-kv-grid">
          <div class="xu-tt2-kv">
            <span class="xu-tt2-kv-label">截止时间</span>
            <strong class="xu-tt2-kv-val">${esc(formatDate(task.dueDate))}</strong>
          </div>
          <div class="xu-tt2-kv">
            <span class="xu-tt2-kv-label">任务状态</span>
            <strong class="xu-tt2-kv-val">${task.status === 2 ? '已完成' : task.status === -1 ? '已放弃' : '待完成（只读）'}</strong>
          </div>
        </div>

        <div class="xu-tt2-raw-block">
          <div class="xu-tt2-raw-head">
            <span>正文 / 原始采集内容</span>
            <button type="button" class="xu-tt2-copy-btn" data-tt-copy="${esc(key)}">
              ${copyFeedback === key ? '已复制 ✓' : '复制全文'}
            </button>
          </div>
          <div class="xu-tt2-raw-body">${displayBody ? linkifySafe(displayBody) : '<span class="muted">该任务暂无附加正文。</span>'}</div>
        </div>

        ${tags.length ? `
          <div class="xu-tt2-tags">
            ${tags.map((t) => `<button type="button" class="xu-tt2-tag ${tagFilter === t ? 'is-active' : ''}" data-tt-tag="${esc(t)}">#${esc(t)}</button>`).join('')}
          </div>
        ` : ''}

        <div class="xu-tt2-inspector-foot">
          <a class="xu-tt2-primary-link" href="${esc(taskUrl || 'https://dida365.com')}" target="_blank" rel="noopener noreferrer">
            在滴答清单中处理 ↗
          </a>
          <p class="xu-tt2-readonly-hint">快捷键：↑/↓ 切换任务 · / 聚焦搜索 · 滴答清单为唯一执行端。</p>
        </div>
      </div>
    `;
  }

  function renderGroup(groupKey, title, items, tone) {
    if (!items.length) return '';
    const isCollapsed = collapsed[groupKey];
    return `
      <section class="xu-tt2-group">
        <button type="button" class="xu-tt2-group-toggle" data-tt-group="${groupKey}" aria-expanded="${!isCollapsed}">
          <span class="xu-tt2-group-left">
            <span class="xu-tt2-caret">${isCollapsed ? '▸' : '▾'}</span>
            <span>${esc(title)}</span>
            <span class="xu-tt2-count xu-tt2-tone-${tone}">${items.length}</span>
          </span>
        </button>
        ${isCollapsed ? '' : `<div class="xu-tt2-list">${items.map(renderTaskCard).join('')}</div>`}
      </section>
    `;
  }

  function renderListSection(items) {
    if (!items.length) {
      return `
        <div class="xu-tt2-empty">
          <p>当前筛选条件下没有匹配任务。</p>
          <button type="button" class="secondary" data-tt-reset>重置筛选条件</button>
        </div>
      `;
    }
    if (viewMode === 'flat') {
      return `<div class="xu-tt2-list">${items.slice(0, 200).map(renderTaskCard).join('')}</div>`;
    }
    const slice = items.slice(0, 200);
    const dated = slice.filter((x) => isOpenTask(x.task) && x.task.dueDate && Number.isFinite(Date.parse(x.task.dueDate)));
    const undated = slice.filter((x) => isOpenTask(x.task) && (!x.task.dueDate || !Number.isFinite(Date.parse(x.task.dueDate))));
    const done = slice.filter((x) => !isOpenTask(x.task));
    return (
      renderGroup('dated', '近期有截止时间', dated, 'accent') +
      renderGroup('undated', '无截止日期 · 长期提醒', undated, 'muted') +
      renderGroup('done', '已完成 / 已放弃', done, 'done')
    );
  }

  function renderSkeleton() {
    return `
      <div class="xu-tt2-skeleton" aria-busy="true" aria-label="正在读取滴答任务">
        <div class="xu-tt2-skel-card"></div>
        <div class="xu-tt2-skel-card"></div>
        <div class="xu-tt2-skel-card"></div>
      </div>
    `;
  }

  function panel() {
    const allTasks = data?.tasks || [];
    const openCount = allTasks.filter(isOpenTask).length;
    const datedOpenCount = allTasks.filter((t) => isOpenTask(t) && t.dueDate && Number.isFinite(Date.parse(t.dueDate))).length;
    const reviewCount = allTasks.filter((t) => isOpenTask(t) && isReviewTag(t)).length;
    const doneCount = data?.counts?.completed ?? allTasks.filter((t) => !isOpenTask(t)).length;
    const projects = availableProjects();

    const items = filteredRows();
    if (items.length && !items.some((x) => x.key === selectedTaskKey)) {
      selectedTaskKey = items[0].key;
    }

    const listHtml = data ? renderListSection(items) : '';
    const inspectorHtml = data ? renderInspector(items) : '';
    const syncClock = formatSyncClock(lastReadAt);

    return `
      <section class="xu-tt2-shell" aria-label="滴答清单只读看板">
        <header class="xu-tt2-header">
          <div class="xu-tt2-header-left">
            <div class="xu-tt2-header-title">
              <h2>滴答清单</h2>
              <span class="xu-tt2-conn ${data ? 'is-ok' : ''}">${data ? (syncClock ? `已同步 ${syncClock}` : '只读同步已连接') : '未连接'}</span>
            </div>
            <p class="xu-tt2-sub">唯一任务数据源 · 校序只读核对</p>
          </div>
          <div class="xu-tt2-header-actions">
            <button type="button" class="secondary" data-tt-refresh ${busy ? 'disabled' : ''}>
              ${busy ? '读取中…' : '↻ 刷新数据'}
            </button>
            <a class="action-link" href="https://dida365.com" target="_blank" rel="noopener noreferrer">打开滴答清单 ↗</a>
          </div>
        </header>

        ${error ? `<div class="xu-tt2-error" role="alert">${esc(error)}</div>` : ''}

        ${data ? `
          <div class="xu-tt2-kpis">
            <button type="button" class="xu-tt2-kpi ${filter === 'open' && timeFilter === 'all' && !reviewOnly && projectFilter === 'all' && !tagFilter ? 'is-active' : ''}" data-tt-kpi="open">
              <span>全部待办</span><strong>${openCount}</strong>
            </button>
            <button type="button" class="xu-tt2-kpi ${timeFilter === 'dated' ? 'is-active' : ''}" data-tt-kpi="dated">
              <span>含截止时间</span><strong>${datedOpenCount}</strong>
            </button>
            <button type="button" class="xu-tt2-kpi ${reviewOnly ? 'is-active' : ''}" data-tt-kpi="review">
              <span>待审核 / 待确认</span><strong>${reviewCount}</strong>
            </button>
            <button type="button" class="xu-tt2-kpi ${filter === 'done' ? 'is-active' : ''}" data-tt-kpi="done">
              <span>近30天已完成</span><strong>${doneCount}</strong>
            </button>
          </div>

          <div class="xu-tt2-toolbar">
            <div class="xu-tt2-search-wrap">
              <input
                data-tt-search
                type="search"
                maxlength="80"
                value="${esc(query)}"
                placeholder="搜索标题、正文、清单或标签…（按 / 聚焦）"
                aria-label="搜索滴答任务"
              />
              ${query ? `<button type="button" class="xu-tt2-clear" data-tt-clear-search aria-label="清除搜索">×</button>` : ''}
            </div>

            <div class="xu-tt2-controls">
              ${projects.length > 1 ? `
                <select data-tt-project-filter aria-label="清单筛选">
                  <option value="all" ${projectFilter === 'all' ? 'selected' : ''}>全部清单</option>
                  ${projects.map((p) => `<option value="${esc(p)}" ${projectFilter === p ? 'selected' : ''}>${esc(p)}</option>`).join('')}
                </select>
              ` : ''}

              <select data-tt-filter aria-label="任务状态筛选">
                <option value="open" ${filter === 'open' ? 'selected' : ''}>待完成</option>
                <option value="done" ${filter === 'done' ? 'selected' : ''}>近30天已完成</option>
                <option value="all" ${filter === 'all' ? 'selected' : ''}>全部状态</option>
              </select>

              <select data-tt-time-filter aria-label="截止时间筛选">
                <option value="all" ${timeFilter === 'all' ? 'selected' : ''}>全部时间</option>
                <option value="dated" ${timeFilter === 'dated' ? 'selected' : ''}>有截止时间</option>
                <option value="undated" ${timeFilter === 'undated' ? 'selected' : ''}>无截止日期</option>
              </select>

              <div class="xu-tt2-seg" role="group" aria-label="视图模式">
                <button type="button" class="${viewMode === 'grouped' ? 'is-active' : ''}" data-tt-mode="grouped">分组</button>
                <button type="button" class="${viewMode === 'flat' ? 'is-active' : ''}" data-tt-mode="flat">列表</button>
              </div>
            </div>
          </div>

          ${tagFilter ? `
            <div class="xu-tt2-active-chips">
              <span class="xu-tt2-chip-label">已按标签筛选：</span>
              <button type="button" class="xu-tt2-active-chip" data-tt-clear-tag>#${esc(tagFilter)} ×</button>
            </div>
          ` : ''}

          <div class="xu-tt2-workspace">
            <div class="xu-tt2-list-col" data-tt-list-col>
              ${listHtml}
              ${items.length > 200 ? `<p class="xu-tt2-footnote">当前显示前 200 条；完整任务请在滴答清单中查看。</p>` : ''}
            </div>

            <aside class="xu-tt2-inspector-col" data-tt-inspector-col aria-label="任务详情面板">
              ${inspectorHtml}
            </aside>
          </div>

          ${mobileDrawerOpen ? `
            <div class="xu-tt2-drawer-backdrop" data-tt-drawer-backdrop>
              <div class="xu-tt2-drawer" role="dialog" aria-modal="true" aria-label="任务详情">
                <div class="xu-tt2-drawer-bar">
                  <span>任务详情与正文</span>
                  <button type="button" class="xu-tt2-drawer-close" data-tt-close-drawer aria-label="关闭详情">×</button>
                </div>
                <div class="xu-tt2-drawer-body">${inspectorHtml}</div>
              </div>
            </div>
          ` : ''}
        ` : (busy ? renderSkeleton() : `
          <div class="xu-tt2-empty">
            <p>通过校序账号读取滴答清单中的任务。</p>
          </div>
        `)}
      </section>
    `;
  }

  // Partial update for search & selection to avoid input flicker or scroll jumps
  function patchWorkspaceOnly() {
    const el = host();
    if (!el || !data) {
      update();
      return;
    }
    const listCol = el.querySelector('[data-tt-list-col]');
    const inspectorCol = el.querySelector('[data-tt-inspector-col]');
    if (!listCol || !inspectorCol || mobileDrawerOpen) {
      update(true);
      return;
    }
    const items = filteredRows();
    if (items.length && !items.some((x) => x.key === selectedTaskKey)) {
      selectedTaskKey = items[0].key;
    }
    listCol.innerHTML =
      renderListSection(items) +
      (items.length > 200 ? `<p class="xu-tt2-footnote">当前显示前 200 条；完整任务请在滴答清单中查看。</p>` : '');
    inspectorCol.innerHTML = renderInspector(items);

    const clearBtn = el.querySelector('[data-tt-clear-search]');
    const searchWrap = el.querySelector('.xu-tt2-search-wrap');
    if (query && !clearBtn && searchWrap) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'xu-tt2-clear';
      btn.setAttribute('data-tt-clear-search', '');
      btn.setAttribute('aria-label', '清除搜索');
      btn.textContent = '×';
      searchWrap.appendChild(btn);
    } else if (!query && clearBtn) {
      clearBtn.remove();
    }
  }

  function update(preserveSearchFocus = false) {
    const el = host();
    if (!el) return;
    let selection = null;
    if (preserveSearchFocus) {
      const input = el.querySelector('[data-tt-search]');
      if (input && document.activeElement === input) {
        selection = [input.selectionStart, input.selectionEnd];
      }
    }
    el.innerHTML = panel();
    if (selection) {
      const next = el.querySelector('[data-tt-search]');
      if (next) {
        next.focus({ preventScroll: true });
        try { next.setSelectionRange(selection[0], selection[1]); } catch {}
      }
    }
  }

  async function refresh() {
    if (busy) return false;
    busy = true;
    error = '';
    const turn = ++generation;
    update();
    try {
      const response = await fetch('/api/v1/ticktick/readonly', {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        headers: { accept: 'application/json' }
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const messages = {
          ticktick_not_configured: '滴答看板缺少生产环境令牌配置。',
          ticktick_auth_failed: '滴答拒绝了校序服务端的访问令牌。',
          ticktick_service_unavailable: '滴答接口暂时不可用。',
          ticktick_connection_failed: '校序服务端无法连接滴答。',
          ticktick_read_tool_unavailable: '滴答缺少看板所需的只读工具。',
          ticktick_tool_failed: '滴答执行只读查询失败。'
        };
        if (response.status === 401 || response.status === 403) {
          throw Error('校序登录状态已失效，请重新登录后刷新。');
        }
        throw Error(
          messages[body?.error] ||
          (response.status >= 500 ? '校序看板网关异常，请稍后刷新。' : '读取滴答任务失败，请稍后重试。')
        );
      }
      if (!body || body.readOnly !== true || !Array.isArray(body.tasks) || !Array.isArray(body.projects)) {
        throw Error('滴答接口返回格式不正确。');
      }
      if (turn !== generation) return false;
      data = body;
      lastReadAt = Date.now();
      error = '';
      return true;
    } catch (e) {
      if (turn === generation) error = String(e.message || '读取失败');
      return false;
    } finally {
      if (turn === generation) {
        busy = false;
        update();
      }
    }
  }

  function refreshIfStale(minAgeMs = 120000) {
    if (
      root.XiaoxuOwnerAuth?.connected?.() !== true ||
      document.hidden ||
      navigator.onLine === false ||
      !host() ||
      busy ||
      Date.now() - lastReadAt < minAgeMs
    ) {
      return Promise.resolve(false);
    }
    return refresh();
  }

  function disconnect() {
    generation++;
    data = null;
    busy = false;
    error = '';
    lastReadAt = 0;
    mobileDrawerOpen = false;
    tagFilter = '';
    projectFilter = 'all';
    update();
  }

  function copyContentByKey(key) {
    const items = filteredRows();
    const match = items.find((x) => x.key === key);
    if (!match) return;
    const text = [match.task.title, match.task.content].filter(Boolean).join('\n\n');
    const finish = () => {
      copyFeedback = key;
      patchWorkspaceOnly();
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyFeedback = '';
        patchWorkspaceOnly();
      }, 1800);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(finish).catch(() => {
        fallbackCopy(text);
        finish();
      });
    } else {
      fallbackCopy(text);
      finish();
    }
  }

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch {}
    document.body.removeChild(ta);
  }

  // Event delegation scoped to the TickTick board host
  document.addEventListener('click', (e) => {
    const rootEl = host();
    if (!rootEl || !rootEl.contains(e.target)) return;

    if (e.target.closest('[data-tt-refresh]')) {
      void refresh();
      return;
    }
    const tagBtn = e.target.closest('[data-tt-tag]');
    if (tagBtn) {
      e.stopPropagation();
      const t = tagBtn.dataset.ttTag;
      tagFilter = tagFilter === t ? '' : t;
      mobileDrawerOpen = false;
      update();
      return;
    }
    if (e.target.closest('[data-tt-clear-tag]')) {
      tagFilter = '';
      update();
      return;
    }
    const kpiBtn = e.target.closest('[data-tt-kpi]');
    if (kpiBtn) {
      const k = kpiBtn.dataset.ttKpi;
      if (k === 'open') {
        filter = 'open';
        timeFilter = 'all';
        reviewOnly = false;
        projectFilter = 'all';
        tagFilter = '';
      } else if (k === 'dated') {
        filter = 'open';
        timeFilter = timeFilter === 'dated' ? 'all' : 'dated';
      } else if (k === 'review') {
        filter = 'open';
        reviewOnly = !reviewOnly;
      } else if (k === 'done') {
        filter = filter === 'done' ? 'open' : 'done';
        reviewOnly = false;
      }
      update();
      return;
    }
    const modeBtn = e.target.closest('[data-tt-mode]');
    if (modeBtn) {
      viewMode = modeBtn.dataset.ttMode;
      update();
      return;
    }
    const grpBtn = e.target.closest('[data-tt-group]');
    if (grpBtn) {
      const g = grpBtn.dataset.ttGroup;
      collapsed[g] = !collapsed[g];
      patchWorkspaceOnly();
      return;
    }
    if (e.target.closest('[data-tt-clear-search]')) {
      query = '';
      const input = rootEl.querySelector('[data-tt-search]');
      if (input) {
        input.value = '';
        input.focus({ preventScroll: true });
      }
      patchWorkspaceOnly();
      return;
    }
    if (e.target.closest('[data-tt-reset]')) {
      filter = 'open';
      timeFilter = 'all';
      projectFilter = 'all';
      tagFilter = '';
      reviewOnly = false;
      query = '';
      update();
      return;
    }
    const copyBtn = e.target.closest('[data-tt-copy]');
    if (copyBtn) {
      copyContentByKey(copyBtn.dataset.ttCopy);
      return;
    }
    if (e.target.matches('[data-tt-drawer-backdrop]') || e.target.closest('[data-tt-close-drawer]')) {
      mobileDrawerOpen = false;
      update();
      return;
    }
    const card = e.target.closest('[data-tt-select]');
    if (card) {
      selectedTaskKey = card.dataset.ttSelect;
      if (window.innerWidth < 960) {
        mobileDrawerOpen = true;
        update();
      } else {
        patchWorkspaceOnly();
      }
    }
  });

  document.addEventListener('change', (e) => {
    const rootEl = host();
    if (!rootEl || !rootEl.contains(e.target)) return;
    if (e.target.matches('[data-tt-filter]')) {
      filter = e.target.value;
      update();
    } else if (e.target.matches('[data-tt-time-filter]')) {
      timeFilter = e.target.value;
      update();
    } else if (e.target.matches('[data-tt-project-filter]')) {
      projectFilter = e.target.value;
      update();
    }
  });

  // IME-safe search with flicker-free partial DOM patching
  document.addEventListener('compositionstart', (e) => {
    if (e.target.matches('[data-tt-search]')) isComposing = true;
  });
  document.addEventListener('compositionend', (e) => {
    if (e.target.matches('[data-tt-search]')) {
      isComposing = false;
      query = e.target.value;
      patchWorkspaceOnly();
    }
  });
  document.addEventListener('input', (e) => {
    if (e.target.matches('[data-tt-search]') && !isComposing) {
      query = e.target.value;
      patchWorkspaceOnly();
    }
  });

  // Desktop keyboard navigation: / to search, ↑/↓ or j/k to step tasks, Esc to close drawer
  document.addEventListener('keydown', (e) => {
    const rootEl = host();
    if (!rootEl || !data || e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = (e.target && e.target.tagName) || '';
    const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable;

    if (e.key === 'Escape') {
      if (mobileDrawerOpen) {
        mobileDrawerOpen = false;
        update();
      } else if (inInput && rootEl.contains(e.target)) {
        e.target.blur();
      }
      return;
    }

    if (inInput) return;

    if (e.key === '/') {
      const searchEl = rootEl.querySelector('[data-tt-search]');
      if (searchEl) {
        e.preventDefault();
        searchEl.focus();
      }
      return;
    }

    if (e.key === 'ArrowDown' || e.key === 'j' || e.key === 'ArrowUp' || e.key === 'k') {
      const cards = [...rootEl.querySelectorAll('[data-tt-select]')];
      if (!cards.length) return;
      e.preventDefault();
      const idx = cards.findIndex((card) => card.dataset.ttSelect === selectedTaskKey);
      const forward = e.key === 'ArrowDown' || e.key === 'j';
      const start = forward ? -1 : 0;
      const next = cards[((idx < 0 ? start : idx) + (forward ? 1 : -1) + cards.length) % cards.length];
      const restoreFocus = e.target.matches?.('[data-tt-select]');
      selectedTaskKey = next.dataset.ttSelect;
      patchWorkspaceOnly();
      const activeCard = rootEl.querySelector(`[data-tt-select="${CSS.escape(selectedTaskKey)}"]`);
      if (restoreFocus) activeCard?.focus({ preventScroll: true });
      activeCard?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      return;
    }

    const card = e.target.matches?.('[data-tt-select]') ? e.target : null;
    if (card && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      selectedTaskKey = card.dataset.ttSelect;
      if (window.innerWidth < 960) {
        mobileDrawerOpen = true;
        update();
      } else {
        patchWorkspaceOnly();
      }
    }
  });

  window.addEventListener('xiaoxu-owner-auth-changed', (e) => {
    if (e.detail?.authenticated === true && host()) void refreshIfStale(0);
    else if (e.detail?.authenticated !== true) disconnect();
  });

  root.XiaoxuTickTickBoard = Object.freeze({
    panel,
    refresh,
    refreshIfStale,
    disconnect
  });
})(globalThis);
