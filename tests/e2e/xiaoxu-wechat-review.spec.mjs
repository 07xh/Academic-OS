import {test,expect} from '@playwright/test';

test('task review route remains the Chaoxing inbox, not a legacy WeChat task inbox',async({page})=>{
 const paths=[];
 await page.addInitScript(()=>localStorage.setItem('xiaoxu_owner_login_seen','1'));
 await page.route('**/api/v1/auth/me',route=>route.fulfill({json:{authenticated:true,expiresAt:'2099-11-30T04:00:00Z'}}));
 await page.route('**/api/v1/wechat/**',async route=>{
  paths.push(new URL(route.request().url()).pathname);
  await route.fulfill({status:410,json:{error:'wechat_task_pipeline_disabled',canonical:'ticktick'}});
 });
 await page.goto('/#tasks');
 await page.locator('[data-filter="review"]').click();
 await expect(page.locator('[data-task-review-view]')).toBeVisible();
 await expect(page.locator('#xuChaoxingInboxHost')).toBeVisible();
 await expect(page.locator('#xuWechatDevicesHost')).toHaveCount(0);
 await expect(page.getByText('学习通消息线索待核实')).toBeVisible();
 expect(paths.every(path=>!path.includes('/candidates')&&!path.includes('/ingest')&&!path.includes('/monitor'))).toBe(true);
});
