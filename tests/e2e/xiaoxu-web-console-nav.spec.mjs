import {test,expect} from '@playwright/test';
test('five primary domains and real secondary routes on desktop, tablet and phone',async({page})=>{
 for(const width of [1365,1000,393]){
  await page.setViewportSize({width,height:900});
  await page.goto('/#dashboard');
  const sidebar=page.locator('#sidebarNav'),tabs=page.locator('#xuDomainTabs');
  await expect(sidebar.locator('button[data-page]')).toHaveCount(5);
  await expect(sidebar.locator('a')).toHaveCount(0);
  await expect(sidebar).toHaveCSS('position',width>=768?'sticky':'fixed');
  await expect(page.locator('.xu-audit-entry')).toHaveCount(0);
  await sidebar.locator('[data-page="tasks"]').click();
  await expect(tabs.locator('[href="#ticktick"]')).toBeVisible();
  await tabs.locator('[href="#review"]').click();
  await expect(page).toHaveURL(/#review$/);
  await expect(page.locator('[data-task-review-view]')).toBeVisible();
  await expect(sidebar.locator('[data-page="tasks"]')).toHaveAttribute('aria-current','page');
  await tabs.locator('[href="#reconcile"]').click();
  await expect(page).toHaveURL(/#reconcile$/);
  await sidebar.locator('[data-page="profile"]').click();
  await expect(tabs.locator('[href="#wechat-admin"]')).toBeVisible();
  await tabs.locator('[href="#settings"]').click();
  await expect(page).toHaveURL(/#settings$/);
  await expect(tabs.locator('[href="#settings"]')).toHaveAttribute('aria-current','page');
  await expect(sidebar.locator('[data-page="profile"]')).toHaveAttribute('aria-current','page');
  await page.goto('/#nfc');
  await expect(sidebar.locator('[data-page="profile"]')).toHaveAttribute('aria-current','page');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(2);
 }
});
