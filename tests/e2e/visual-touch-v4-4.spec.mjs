import { test, expect } from '@playwright/test';

test('V7 top-only navigation is accessible at desktop and mobile sizes',async({page})=>{
 await page.goto('/');
 const nav=page.locator('#sidebarNav');
 await expect(nav).toBeVisible();
 await expect(nav.locator('button[data-page]')).toHaveCount(5);
 await expect(page.locator('.sidebar,.mobile-tabs')).toHaveCount(0);
 for(const name of ['总览','课表','学业','任务','我的'])
  await expect(nav.getByRole('button',{name})).toBeVisible();
 await expect(page.locator('.dorm-icon-sprite symbol')).toHaveCount(7);
 await page.setViewportSize({width:360,height:780});
 await expect(nav.locator('#xuRailToggle')).toBeHidden();
 const metrics=await nav.evaluate(el=>({
  nav:el.getBoundingClientRect().toJSON(),vw:window.innerWidth,
  scrollWidth:document.documentElement.scrollWidth
 }));
 expect(metrics.scrollWidth-metrics.vw).toBeLessThanOrEqual(2);
});
test('NFC on a 360px screen has scan status, clear controls and large tag actions',async({page})=>{
 await page.setViewportSize({width:360,height:780});
 await page.goto('/#nfc');
 await expect(page.locator('[data-action="nfc-start"]')).toBeVisible();
 await expect(page.locator('[data-action="nfc-stop"]')).toBeHidden();
 await expect(page.locator('[data-action="nfc-cancel-write"]')).toBeHidden();
 await expect(page.locator('.v44-nfc-live')).toBeVisible();
 await page.locator('[data-action="tag-add"]').click();
 await page.locator('#modalForm [name="name"]').fill('学习标签');
 await page.locator('#modalForm [type="submit"]').click();
 const tag=page.locator('.tag-entry');
 for(const selector of ['[data-tag-write]','[data-tag-edit]','.v41-tag-more summary']){
  const control=tag.locator(selector);
  await expect(control).toBeVisible();
  await expect.poll(async()=>{
   const rect=await control.boundingBox().catch(()=>null);
   return rect?.height??0;
  },{timeout:10000}).toBeGreaterThanOrEqual(44);
 }
 await tag.locator('.v41-tag-more summary').click();
 await expect(tag.locator('[data-tag-delete]')).toBeVisible();
 expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(2);
});

test('360px timetable day and week remain usable',async({page})=>{
 await page.setViewportSize({width:360,height:780});
 await page.goto('/#timetable');
 await page.locator('#quickAdd').click();
 await page.locator('#classSubject').fill('高等数学');
 await page.locator('#modalForm [name="day"]').selectOption('1');
 await page.locator('#modalForm [type="submit"]').click();
 await page.locator('[data-timetable-mode="day"]').click();
 await page.locator('[data-timetable-day="1"]').click();
 const dayButtons=page.locator('[data-timetable-day]');
 await expect(dayButtons).toHaveCount(7);
 for(let i=0;i<7;i++){
  const button=dayButtons.nth(i);
  await expect(button).toBeVisible();
  await expect.poll(async()=>{
   const rect=await button.boundingBox();
   return rect?.height??0;
  }).toBeGreaterThanOrEqual(44);
 }
 const editButton=page.locator('.v42-day-content [data-class-edit]');
 await expect(editButton).toBeVisible();
 await expect.poll(async()=>{
  const edit=await editButton.boundingBox();
  return edit?.height??0;
 }).toBeGreaterThanOrEqual(44);
 await page.locator('[data-timetable-mode="week"]').click();
 await expect(page.locator('.v42-week-grid .v42-day-card')).toHaveCount(7);
 expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(2);
});
