import { test, expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const STORAGE = 'dorm-os-state-v1';

async function seedVisualState(page) {
  await page.clock.setFixedTime(new Date('2026-12-02T08:30:00+08:00'));
  // Keep this audit deterministic and offline: the notice panel must show a
  // truthful source-unavailable state, never fabricated sample announcements.
  await page.route('**/api/notices', route => route.abort());
  await page.route('**/data/notices.json', route => route.abort());
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto('/');
  await page.evaluate(key => {
    const saved = JSON.parse(localStorage.getItem(key) || 'null') || structuredClone(state);
    const today = now().day;
    saved.tasks = [
      { id: 'visual-open', title: '视觉验收：高数作业', course: '高等数学', due: '2026-12-05', category: '高数', source: 'manual', done: false, createdAt: '2026-12-01' },
      { id: 'visual-done', title: '视觉验收：英语词汇', course: '大学英语', due: '2026-12-01', category: '英语', source: 'manual', done: true, createdAt: '2026-12-01' }
    ];
    saved.classes = [
      { id: 'visual-course-today', subject: '视觉验收：高等数学', day: today, start: '08:00', end: '09:40', location: '江淮校区 A203' },
      { id: 'visual-course-next', subject: '视觉验收：大学英语', day: (today + 1) % 7, start: '10:00', end: '11:40', location: '江淮校区 C301' }
    ];
    saved.settings = { ...(saved.settings || {}), theme: 'light' };
    localStorage.setItem(key, JSON.stringify(saved));
  }, STORAGE);
  await page.reload();
  await expect(page.locator('#sidebarNav')).toBeVisible();
  return pageErrors;
}

async function assertPageFits(page, width) {
  const metrics = await page.evaluate(() => {
    const app = document.querySelector('#app');
    const main = document.querySelector('#shell .workspace main');
    const nav = document.querySelector('#sidebarNav');
    const appRect = app.getBoundingClientRect();
    const navRect = nav.getBoundingClientRect();
    return {
      documentWidth: document.documentElement.scrollWidth,
      app: { left: appRect.left, right: appRect.right, width: appRect.width },
      nav: { left: navRect.left, right: navRect.right, bottom: navRect.bottom },
      navPosition: getComputedStyle(nav).position,
      mainPaddingBottom: parseFloat(getComputedStyle(main).paddingBottom) || 0
    };
  });
  expect(metrics.documentWidth, 'document horizontal overflow').toBeLessThanOrEqual(width + 2);
  expect(metrics.app.width).toBeGreaterThan(0);
  expect(metrics.app.left).toBeGreaterThanOrEqual(-1);
  expect(metrics.app.right).toBeLessThanOrEqual(width + 2);
  expect(metrics.nav.left).toBeGreaterThanOrEqual(-1);
  expect(metrics.nav.right).toBeLessThanOrEqual(width + 2);
  if (width <= 767) {
    expect(metrics.navPosition).toBe('fixed');
    expect(metrics.nav.bottom).toBeLessThanOrEqual((await page.evaluate(() => innerHeight)) + 1);
    // The fixed bottom dock must not cover the final content or task actions.
    expect(metrics.mainPaddingBottom).toBeGreaterThanOrEqual(96);
  } else {
    expect(metrics.navPosition).toBe('sticky');
  }
}

async function capture(page, testInfo, label) {
  const path = testInfo.outputPath('visual-audit', label + '.png');
  await mkdir(dirname(path), { recursive: true });
  await page.screenshot({ path, fullPage: true, animations: 'disabled' });
  await testInfo.attach(label, { path, contentType: 'image/png' });
}

test('five-domain pages render real local state cleanly at desktop, tablet and phone widths', async ({ page }, testInfo) => {
  test.setTimeout(180_000);
  const pageErrors = await seedVisualState(page);
  const viewports = testInfo.project.name === 'mobile-chromium'
    ? [{ width: 393, height: 852 }, { width: 360, height: 780 }]
    : [{ width: 1440, height: 960 }, { width: 1024, height: 900 }];

  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    const suffix = viewport.width + 'px';

    // 1. 总览：真实本地课程、待办与明确的公告来源状态。
    await page.goto('/#dashboard');
    await expect(page.locator('#app .x-v7-home-intro h1')).toContainText('欢迎回到校序');
    await expect(page.locator('[data-home-widget="timetable"]')).toContainText('视觉验收：高等数学');
    await expect(page.locator('[data-home-widget="tasks"]')).toContainText('视觉验收：高数作业');
    await expect(page.locator('.x-v7-home-notices')).toBeVisible();
    await expect(page.locator('.x-v7-home-notices [role="status"]')).toContainText('当前无法读取学校官网');
    const isTwoCol = await page.locator('[data-home-widget="timetable"]').evaluate(el => {
      const left = el.querySelector('.xu-col-left').getBoundingClientRect();
      const right = el.querySelector('.xu-col-right').getBoundingClientRect();
      return left.right <= right.left + 2;
    });
    expect(isTwoCol).toBe(viewport.width >= 960);
    await assertPageFits(page, viewport.width);
    await capture(page, testInfo, '01-dashboard-' + suffix);

    // 2. 课表：单日/整周均展示本地课程；周视图列数随断点变化。
    await page.goto('/#timetable');
    await page.locator('[data-timetable-mode="day"]').click();
    const today = await page.evaluate(() => now().day);
    await page.locator('[data-timetable-day="' + today + '"]').click();
    await expect(page.locator('.v42-day-content')).toContainText('视觉验收：高等数学');
    await assertPageFits(page, viewport.width);
    await capture(page, testInfo, '02-timetable-day-' + suffix);
    await page.locator('[data-timetable-mode="week"]').click();
    const weekGrid = page.locator('.v42-week-grid');
    await expect(weekGrid.locator('.v42-day-card')).toHaveCount(7);
    await expect(weekGrid).toContainText('视觉验收：高等数学');
    const weekColumns = await weekGrid.evaluate(el => getComputedStyle(el).gridTemplateColumns.split(/\s+/).length);
    const expectedWeekColumns = viewport.width <= 480 ? 1 : viewport.width <= 790 ? 2 : viewport.width <= 1300 ? 4 : 7;
    expect(weekColumns).toBe(expectedWeekColumns);
    await assertPageFits(page, viewport.width);
    await capture(page, testInfo, '02-timetable-week-' + suffix);

    // 3. 学业：通知来源失败要如实提示；未连接成绩不能显示演示分数。
    await page.goto('/#academic');
    const tabs = page.locator('#xuDomainTabs [role="tab"]');
    await expect(tabs).toHaveCount(6);
    await expect(page.locator('#xu-academic-panel')).toHaveAttribute('aria-labelledby', 'xu-tab-notices');
    await expect(page.locator('.x-v7-academic-card')).toBeVisible();
    await assertPageFits(page, viewport.width);
    await capture(page, testInfo, '03-academic-notices-' + suffix);
    await page.locator('#xu-tab-grades').click();
    await expect(page.locator('#xu-academic-panel')).toContainText('尚未连接本人账号');
    await expect(page.locator('#xu-academic-panel')).not.toContainText('4.0');
    await assertPageFits(page, viewport.width);
    await capture(page, testInfo, '03-academic-grades-empty-' + suffix);

    // 4. 任务：区分个人本地状态与平台状态；待确认视图不伪造候选任务。
    await page.goto('/#tasks');
    await expect(page.locator('.v4-task-toolbar [data-filter]')).toHaveCount(4);
    await expect(page.locator('.v4-task-list')).toContainText('视觉验收：高数作业');
    await expect(page.locator('.v4-task-list')).toContainText('视觉验收：英语词汇');
    await assertPageFits(page, viewport.width);
    await capture(page, testInfo, '04-tasks-all-' + suffix);
    await page.goto('/#review');
    await expect(page.locator('[data-task-review-view]')).toBeVisible();
    await expect(page.locator('[data-task-list-view]')).toBeHidden();
    await assertPageFits(page, viewport.width);
    await capture(page, testInfo, '04-tasks-review-' + suffix);

    // 5. 我的：未登录状态清楚；数据连接和微信管理仍属于此域。
    await page.goto('/#profile');
    await expect(page.locator('#app h1')).toHaveText('我的与设置');
    await expect(page.locator('[data-owner-auth-entry-title]')).toHaveText('登录校序');
    await expect(page.locator('#app [data-page="settings"]')).toBeVisible();
    await assertPageFits(page, viewport.width);
    await capture(page, testInfo, '05-profile-' + suffix);

    await page.goto('/#settings');
    await expect(page.locator('#app .xu-connections-page')).toBeVisible();
    await expect(page.locator('#app .xu-connection-list')).toBeVisible();
    await assertPageFits(page, viewport.width);
    await capture(page, testInfo, '05-profile-settings-' + suffix);

    await page.goto('/#wechat-admin');
    await expect(page.locator('#app .heading h1')).toHaveText('微信采集管理');
    await assertPageFits(page, viewport.width);

    for (const route of ['nfc', 'scenes', 'life']) {
      await page.goto('/#' + route);
      await expect(page.locator('#app .heading h1')).toBeVisible();
      await assertPageFits(page, viewport.width);
    }
  }

  expect(pageErrors, 'uncaught browser page errors during the five-domain sweep').toEqual([]);
});
