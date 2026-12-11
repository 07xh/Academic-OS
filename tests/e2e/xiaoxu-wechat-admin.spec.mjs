import {test,expect} from '@playwright/test';

test('retired WeChat control entry never loads its script or contacts device APIs',async({page})=>{
 const calls=[];
 page.on('request',request=>{
  const path=new URL(request.url()).pathname;
  if(path.includes('xiaoxu-wechat-admin')||path.startsWith('/api/v1/wechat/'))calls.push(path);
 });
 await page.route('**/api/v1/auth/me',route=>route.fulfill({json:{authenticated:true,expiresAt:'2099-11-30T04:00:00Z'}}));
 await page.goto('/#profile');
 await expect(page.locator('#app h1')).toHaveText('我的与设置');
 await expect(page.locator('[href="#wechat-admin"],[data-page="wechat-admin"]')).toHaveCount(0);
 await expect(page.getByRole('button',{name:'绑定新电脑'})).toHaveCount(0);
 await page.goto('/#wechat-admin');
 await expect(page).toHaveURL(/#profile$/);
 await expect(page.locator('#app h1')).toHaveText('我的与设置');
 await expect(page.locator('#xuWechatAdmin')).toHaveCount(0);
 await page.goto('/#tasks');
 await expect(page.locator('#app h1')).toBeVisible();
 await expect(page.locator('[href="#wechat-admin"],[data-page="wechat-admin"]')).toHaveCount(0);
 expect(calls).toEqual([]);
});
