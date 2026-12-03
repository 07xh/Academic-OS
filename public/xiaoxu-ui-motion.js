/* ==========================================================================
 * 校序 · UI 交互与物理动效引擎 (xiaoxu-ui-motion.js)
 * 零外部依赖，为全站提供：
 *  1. Apple / iOS 级 FLIP 物理滑动指示器（二级 Tab / 分段器 / 日周切换）
 *  2. Spotlight / Linear 级命令面板键盘导航（↑ / ↓ / Enter）
 *  3. 卡片与列表微交错入场动效（Stagger Reveal，尊重 reduced-motion）
 *  4. 专注计时器实时 SVG 圆环进度同步
 *  5. 全局效率快捷键（g + d/t/a/k/b/p 快速切域，n 快速建任务）
 * ========================================================================== */
(() => {
  'use strict';

  const reducedMotion = () =>
    Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  // -------------------------------------------------------------------------
  // 1. FLIP 物理滑动指示器（记住每个容器上一次选中位置，跨 render 也能丝滑滑动）
  // -------------------------------------------------------------------------
  const prevSliderRects = new Map();
  const SLIDER_GROUPS = [
    { key: 'domainTabs', container: '#xuDomainTabs', active: '.xu-tab[aria-current="page"]', mode: 'underline' },
    { key: 'homeDays', container: '.x-v7-day-selector', active: '.x-v7-day-chip.selected', mode: 'pill' },
    { key: 'taskFilters', container: '.v4-filters', active: '.filter-btn.active', mode: 'pill' },
    { key: 'ttMode', container: '.v42-segments', active: 'button.active', mode: 'pill' }
  ];

  function updateSliderFor(group) {
    const host = document.querySelector(group.container);
    if (!host || host.hidden) return;
    const activeEl = host.querySelector(group.active);
    if (!activeEl) {
      host.querySelector('.xu-slider-thumb')?.remove();
      return;
    }

    host.classList.add('xu-has-slider', `xu-slider-${group.mode}`);
    let thumb = host.querySelector(':scope > .xu-slider-thumb');
    if (!thumb) {
      thumb = document.createElement('span');
      thumb.className = 'xu-slider-thumb';
      thumb.setAttribute('aria-hidden', 'true');
      host.prepend(thumb);
    }

    const hostRect = host.getBoundingClientRect();
    const itemRect = activeEl.getBoundingClientRect();
    if (!itemRect.width || !hostRect.width) return;

    const targetX = itemRect.left - hostRect.left + host.scrollLeft;
    const targetW = itemRect.width;
    const targetY = itemRect.top - hostRect.top;
    const targetH = itemRect.height;

    const prev = prevSliderRects.get(group.key);
    const apply = (x, w, y, h, animate) => {
      thumb.style.transition = animate && !reducedMotion()
        ? 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1), width 260ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms ease'
        : 'none';
      if (group.mode === 'underline') {
        thumb.style.width = `${Math.max(16, w - 12)}px`;
        thumb.style.transform = `translate3d(${x + 6}px, 0, 0)`;
      } else {
        thumb.style.width = `${w}px`;
        thumb.style.height = `${h}px`;
        thumb.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      }
      thumb.style.opacity = '1';
    };

    if (prev && (Math.abs(prev.x - targetX) > 1 || Math.abs(prev.w - targetW) > 1) && !reducedMotion()) {
      apply(prev.x, prev.w, prev.y, prev.h, false);
      void thumb.offsetWidth;
      requestAnimationFrame(() => apply(targetX, targetW, targetY, targetH, true));
    } else {
      apply(targetX, targetW, targetY, targetH, false);
    }
    prevSliderRects.set(group.key, { x: targetX, w: targetW, y: targetY, h: targetH });
  }

  function syncAllSliders() {
    for (const g of SLIDER_GROUPS) updateSliderFor(g);
  }

  // -------------------------------------------------------------------------
  // 2. 卡片与列表微交错浮现（Stagger Reveal）
  // -------------------------------------------------------------------------
  let lastRouteKey = '';
  function applyStaggerMotion() {
    if (reducedMotion()) return;
    const app = document.getElementById('app');
    if (!app) return;
    const routeKey = location.hash || '#dashboard';
    if (routeKey === lastRouteKey) return;
    lastRouteKey = routeKey;

    const targets = app.querySelectorAll(
      '.xu-kpi-card, .xu-workbench-main > *, .xu-workbench-side > *, .v4-task-list .task-item, .x-v7-notice-row, .v4-scene-grid .scene-btn, .weekday'
    );
    let idx = 0;
    targets.forEach((el) => {
      if (idx >= 10) return;
      el.style.setProperty('--xu-stagger-delay', `${idx * 26}ms`);
      el.classList.remove('xu-stagger-in');
      void el.offsetWidth;
      el.classList.add('xu-stagger-in');
      idx++;
    });
  }

  // -------------------------------------------------------------------------
  // 3. 专注计时器实时 SVG 圆环同步
  // -------------------------------------------------------------------------
  function syncFocusRing() {
    const widget = document.querySelector('.focus-widget');
    const display = document.getElementById('timerDisplay');
    const ring = widget?.querySelector('.xu-focus-ring-fg');
    if (!widget || !display || !ring) return;

    const text = (display.textContent || '').trim();
    const match = text.match(/^(\d+):(\d{2})$/);
    if (!match) return;
    const remainingSec = Number(match[1]) * 60 + Number(match[2]);
    const activeDurBtn = widget.querySelector('[data-timer-duration][aria-pressed="true"]');
    const totalMin = Number(activeDurBtn?.dataset.timerDuration || 25);
    const totalSec = Math.max(60, totalMin * 60);
    const progress = Math.max(0, Math.min(1, remainingSec / totalSec));

    const circumference = 2 * Math.PI * 54;
    ring.style.strokeDasharray = `${circumference}`;
    ring.style.strokeDashoffset = `${circumference * (1 - progress)}`;

    const toggleBtn = widget.querySelector('[data-action="timer-toggle"]');
    const isRunning = Boolean(toggleBtn && toggleBtn.textContent.includes('暂停'));
    widget.classList.toggle('is-running', isRunning);
  }

  // -------------------------------------------------------------------------
  // 4. Spotlight / Linear 命令面板键盘上下导航 & Enter 执行
  // -------------------------------------------------------------------------
  let cmdIndex = 0;

  function paletteItems() {
    const box = document.getElementById('globalSearchResults');
    if (!box) return [];
    return [...box.querySelectorAll('.xu-palette-item, .search-result')];
  }

  function highlightPaletteItem(nextIdx) {
    const items = paletteItems();
    if (!items.length) { cmdIndex = 0; return; }
    cmdIndex = ((nextIdx % items.length) + items.length) % items.length;
    items.forEach((el, i) => {
      const on = i === cmdIndex;
      el.classList.toggle('xu-cmd-active', on);
      if (on) el.scrollIntoView({ block: 'nearest' });
    });
  }

  function triggerActivePaletteItem() {
    const items = paletteItems();
    const active = items[cmdIndex] || items[0];
    if (!active) return false;
    if (active.matches('button')) {
      active.click();
      return true;
    }
    const openBtn = active.querySelector('[data-search-open]');
    if (openBtn) {
      openBtn.click();
      return true;
    }
    return false;
  }

  document.addEventListener('keydown', (e) => {
    const dialog = document.getElementById('editor');
    if (dialog && dialog.open && dialog.classList.contains('search-editor')) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        highlightPaletteItem(cmdIndex + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        highlightPaletteItem(cmdIndex - 1);
      } else if (e.key === 'Enter' && !e.isComposing) {
        const activeTag = document.activeElement?.tagName;
        if (activeTag === 'INPUT' || document.activeElement?.id === 'globalSearchInput') {
          if (triggerActivePaletteItem()) e.preventDefault();
        }
      }
      return;
    }

    // 全局 g + <key> 快速切域 & n 快速添加任务（非输入态）
    if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing || e.defaultPrevented) return;
    if (dialog?.open || document.getElementById('xuOwnerDialog')?.open) return;
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;

    const key = e.key.toLowerCase();
    if (window.__xuGPrefixTimer) {
      clearTimeout(window.__xuGPrefixTimer);
      window.__xuGPrefixTimer = null;
      const routeMap = {
        d: '#dashboard',
        t: '#timetable',
        a: '#academic/notices',
        k: '#tasks',
        b: '#ticktick',
        p: '#profile',
        s: '#settings'
      };
      if (routeMap[key]) {
        e.preventDefault();
        location.hash = routeMap[key];
      }
      return;
    }

    if (key === 'g') {
      window.__xuGPrefixTimer = setTimeout(() => { window.__xuGPrefixTimer = null; }, 850);
      return;
    }

    if (key === 'n') {
      const quickInput = document.getElementById('xuQuickTaskInput');
      if (quickInput) {
        e.preventDefault();
        quickInput.focus();
        return;
      }
      const addBtn = document.getElementById('quickAdd');
      if (addBtn && !addBtn.hidden) {
        e.preventDefault();
        addBtn.click();
      }
    }
  });

  document.addEventListener('mouseover', (e) => {
    const dialog = document.getElementById('editor');
    if (!dialog || !dialog.open || !dialog.classList.contains('search-editor')) return;
    const item = e.target.closest('.xu-palette-item, .search-result');
    if (!item) return;
    const items = paletteItems();
    const idx = items.indexOf(item);
    if (idx >= 0 && idx !== cmdIndex) highlightPaletteItem(idx);
  });

  // -------------------------------------------------------------------------
  // 5. 观察 DOM 变化自动同步所有滑块、圆环与交错动效
  // -------------------------------------------------------------------------
  let rafId = 0;
  let paletteListDirty = false;
  function scheduleSync(resetPalette = false) {
    if (resetPalette) paletteListDirty = true;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      syncAllSliders();
      syncFocusRing();
      applyStaggerMotion();
      if (paletteListDirty) {
        paletteListDirty = false;
        const dialog = document.getElementById('editor');
        if (dialog?.open && dialog.classList.contains('search-editor')) {
          highlightPaletteItem(0);
        }
      }
    });
  }

  function boot() {
    const app = document.getElementById('app');
    const domainTabs = document.getElementById('xuDomainTabs');
    const editorContent = document.getElementById('editorContent');

    const mainObserver = new MutationObserver(() => scheduleSync(false));
    if (app) mainObserver.observe(app, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-current', 'aria-pressed', 'class', 'hidden'] });
    if (domainTabs) mainObserver.observe(domainTabs, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-current', 'hidden'] });

    // 命令面板仅观察 childList 变化（打开或搜索结果重绘）才重置高亮到第 0 项，绝不干扰 ArrowDown/ArrowUp
    if (editorContent) {
      const paletteObserver = new MutationObserver(() => scheduleSync(true));
      paletteObserver.observe(editorContent, { childList: true, subtree: true });
    }

    window.addEventListener('resize', () => {
      prevSliderRects.clear();
      scheduleSync(false);
    }, { passive: true });

    // 每秒轻同步专注计时圆环与滑块兜底
    setInterval(() => {
      syncFocusRing();
      syncAllSliders();
    }, 500);
    scheduleSync(false);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
