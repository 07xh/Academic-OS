import {test,expect} from '@playwright/test';

test('owner schedules and pauses authorized groups, sees pending state, and reviews filtered candidates',async({page})=>{
 const id='wxd_'+'a'.repeat(24),group='b'.repeat(43),other='c'.repeat(43);
 let device={id,revision:1,appliedRevision:1,state:'waiting',lastContactAt:new Date().toISOString(),
  groups:[{key:group,label:'高数群'},{key:other,label:'制图群'}],groupMetrics:{},
  policy:{enabled:true,start:420,end:1380,interval:15,days:[0,1,2,3,4,5,6],disabledGroups:[]},
  waitingForRun:false};
 const rows=[{
  id:'d'.repeat(20),title:'提交高数练习',chatLabel:'高数群',sentAt:'2026-11-30T04:00:00Z',
  duePrecision:'unknown',reviewStatus:'needs_review'
 }];
 let candidateQuery;
 let decisions=0;
 await page.addInitScript(()=>localStorage.setItem('xiaoxu_owner_login_seen','1'));
 await page.route('**/api/v1/auth/me',route=>route.fulfill({json:{authenticated:true,expiresAt:'2099-11-30T04:00:00Z'}}));
 await page.route('**/api/v1/wechat/**',async route=>{
  const req=route.request(),url=new URL(req.url());
  const endpoint=url.pathname.split('/').at(-1);
  if(endpoint==='devices')return route.fulfill({json:{devices:[{id,name:'REDMI Book'}]}});
  if(endpoint==='monitor')return route.fulfill({json:{devices:[]}});
  if(endpoint==='control'&&req.method()==='GET')return route.fulfill({json:{devices:[device]}});
  if(endpoint==='control'&&req.method()==='PATCH'){
   const input=req.postDataJSON();
   expect(input.id).toBe(id);
   expect(input.revision).toBe(device.revision);
   if(input.run)device={...device,waitingForRun:true};
   else{
    expect(input.policy.interval).toBe(30);
    expect(input.policy.start).toBe(480);
    expect(input.policy.disabledGroups).toEqual([other]);
    device={...device,revision:device.revision+1,policy:input.policy};
   }
   return route.fulfill({json:{device}});
  }
  if(endpoint==='candidates'){
   candidateQuery=url.searchParams;
   return route.fulfill({json:{status:'personal_candidates',items:decisions?[]:rows}});
  }
  if(endpoint===rows[0].id){
   expect(req.postDataJSON()).toEqual({decision:'accept'});
   decisions++;
   return route.fulfill({json:{status:'accepted',assignmentId:'existing-task-center'}});
  }
  return route.fulfill({status:404,json:{error:'not_mocked'}});
 });
 await page.goto('/');
 await page.locator('.xu-audit-entry').getByRole('link',{name:'微信采集管理'}).click();
 await expect(page).toHaveURL(/#wechat-admin$/);
 await expect(page.getByRole('heading',{name:'REDMI Book'})).toBeVisible();
 await page.getByLabel('开始时间').fill('08:00');
 await page.getByLabel('同步间隔').selectOption('30');
 await page.getByText(/群聊开关/).click();
 await page.getByLabel('制图群').uncheck();
 await page.getByRole('button',{name:'保存采集设置'}).click();
 await expect(page.locator('.xu-wm-device')).toContainText('等待电脑应用设置');
 device={...device,state:'waiting',appliedRevision:2};
 await page.getByRole('button',{name:'刷新管理后台'}).click();
 await expect(page.locator('.xu-wm-device')).toContainText('等待同步时段');
 await page.getByRole('button',{name:'请求同步'}).click();
 await expect(page.getByRole('button',{name:'等待电脑执行'})).toBeDisabled();
 await page.locator('[name="chat"]').fill('高数');
 await page.getByRole('button',{name:'筛选',exact:true}).click();
 await expect.poll(()=>candidateQuery.get('chat')).toBe('高数');
 await page.getByRole('button',{name:'选择本页'}).click();
 page.once('dialog',dialog=>dialog.accept());
 await page.getByRole('button',{name:'确认所选任务'}).click();
 await expect(page.getByRole('status').filter({hasText:'处理成功 1 条'})).toBeVisible();
 expect(decisions).toBe(1);
});
