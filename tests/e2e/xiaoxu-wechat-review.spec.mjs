import {test,expect} from '@playwright/test';

test('website task review leaves WeChat processing to the local workflow and keeps device binding',async({page})=>{
 const device='wxd_'+'a'.repeat(24);
 const token='wxu_'+'c'.repeat(43);
 let devices=[];
 const calls=[];
 await page.addInitScript(()=>localStorage.setItem('xiaoxu_owner_login_seen','1'));
 await page.route('**/api/v1/auth/me',async route=>route.fulfill({
  status:200,contentType:'application/json',body:JSON.stringify({authenticated:true,expiresAt:'2099-11-07T00:00:00Z'})
 }));
 await page.route('**/api/v1/wechat/**',async route=>{
  const req=route.request(),url=new URL(req.url());
  calls.push({path:url.pathname,method:req.method(),origin:req.headers()['origin']||''});
  let result,code=200;
  if(url.pathname==='/api/v1/wechat/devices'&&req.method()==='GET')
   result={devices};
  else if(url.pathname==='/api/v1/wechat/devices'&&req.method()==='POST'){
   const input=req.postDataJSON();
   expect(input.name).toBe('我的 Windows 电脑');
   devices=[{id:device,name:input.name,lastSeenAt:null,revokedAt:null}];
   result={device:{id:device,name:input.name},token};code=201;
  }else if(url.pathname==='/api/v1/wechat/devices/'+device&&req.method()==='DELETE'){
   devices[0].revokedAt='2026-11-04T12:01:00Z';
   result={revoked:true,id:device};
  }else result={error:'route_not_mocked'},code=404;
  await route.fulfill({status:code,contentType:'application/json',body:JSON.stringify(result)});
 });
 await page.goto('/#tasks');
 await page.locator('[data-filter="review"]').click();
 await expect(page.locator('#xuChaoxingInboxHost')).toBeVisible();
 await expect(page.locator('#xuWechatDevicesHost')).toHaveCount(0);
 expect(calls).toEqual([]);

 await page.goto('/#settings');
 const panel=page.getByRole('region',{name:'微信采集设备'});
 await panel.getByRole('button',{name:'读取已绑定设备'}).click();
 await panel.locator('.xu-wc-devices summary').click();
 await panel.getByPlaceholder('我的 Windows 电脑').fill('我的 Windows 电脑');
 await panel.getByRole('button',{name:'生成一次性设备凭据'}).click();
 await expect(panel.getByText(device)).toBeVisible();
 await expect(panel.getByText(token)).toBeVisible();

 await panel.getByRole('button',{name:'隐藏并清除'}).click();
 await expect(panel.getByText(token)).toHaveCount(0);
 expect(calls.some(x=>x.method==='POST'&&x.path==='/api/v1/wechat/devices')).toBe(true);

 // Recreate the in-memory token to verify it is removed on owner logout.
 await panel.getByPlaceholder('我的 Windows 电脑').fill('我的 Windows 电脑');
 await panel.getByRole('button',{name:'生成一次性设备凭据'}).click();
 await expect(panel.getByText(token)).toBeVisible();
 await page.evaluate(()=>window.XiaoxuWechat.disconnect());
 await expect(panel.getByText(token)).toHaveCount(0);
 expect(calls.every(call=>!call.path.includes('/candidates'))).toBe(true);
});
