import {test,expect} from '@playwright/test';

test('owner schedules and pauses authorized groups, and sees device acknowledgment without fetching candidates',async({page})=>{
 const id='wxd_'+'a'.repeat(24),group='b'.repeat(43),other='c'.repeat(43);
 let device={id,revision:1,appliedRevision:1,state:'waiting',lastContactAt:new Date().toISOString(),
  groups:[{key:group,label:'高数群'},{key:other,label:'制图群'}],groupMetrics:{},
  policy:{enabled:true,start:420,end:1380,interval:15,days:[0,1,2,3,4,5,6],disabledGroups:[],senderRoles:[],scope:{school:'',campus:'',grade:'',major:'',class:'',ownRoles:[],excludePhrases:[]},rules:{extraHomework:[],extraExam:[],extraSignup:[],extraActivity:[],ignorePhrases:[],associationSeconds:180,duplicateWindowDays:7}},
  waitingForRun:false};
 const privatePaths=[];
 const patchRevisions=[];
 const pairedId='wxd_'+'d'.repeat(24),pairedToken='wxu_'+'e'.repeat(43);
 let devices=[{id,name:'REDMI Book'}];
 await page.addInitScript(()=>localStorage.setItem('xiaoxu_owner_login_seen','1'));
 await page.route('**/api/v1/auth/me',route=>route.fulfill({json:{authenticated:true,expiresAt:'2099-11-30T04:00:00Z'}}));
 await page.route('**/api/v1/wechat/**',async route=>{
  const req=route.request(),url=new URL(req.url());
  privatePaths.push(url.pathname);
  const endpoint=url.pathname.split('/').at(-1);
  if(endpoint==='devices'&&req.method()==='GET')return route.fulfill({json:{devices}});
  if(endpoint==='devices'&&req.method()==='POST'){
   const input=req.postDataJSON();
   expect(input.name).toBe('备用电脑');
   devices=[...devices,{id:pairedId,name:input.name}];
   return route.fulfill({status:201,json:{device:{id:pairedId,name:input.name},token:pairedToken}});
  }
  if(endpoint==='control'&&req.method()==='GET')return route.fulfill({json:{devices:[device]}});
  if(endpoint==='control'&&req.method()==='PATCH'){
   const input=req.postDataJSON();
   patchRevisions.push({revision:input.revision,run:Boolean(input.run)});
   expect(input.id).toBe(id);
   expect(input.revision).toBe(device.revision);
   if(input.run)device={...device,waitingForRun:true};
   else{
    expect(input.policy.interval).toBe(30);
    expect(input.policy.start).toBe(480);
    expect(input.policy.disabledGroups).toEqual([other]);
    expect(input.policy.scope.campus).toBe('江淮校区');
    expect(input.policy.scope.ownRoles).toEqual(['学习委员']);
    expect(input.policy.senderRoles).toEqual([{groupKey:group,senderName:'张老师',role:'teacher'}]);
    expect(input.policy.rules).toEqual(device.policy.rules);
    device={...device,revision:device.revision+1,policy:input.policy};
   }
   return route.fulfill({json:{device}});
  }
  return route.fulfill({status:404,json:{error:'not_mocked'}});
 });
 await page.goto('/');
 await page.locator('#sidebarNav [data-page="profile"]').click();
 await page.locator('#xuDomainTabs [href="#wechat-admin"]').click();
 await expect(page).toHaveURL(/#wechat-admin$/);
 await expect(page.getByRole('heading',{name:'REDMI Book'})).toBeVisible();
 await page.getByLabel('电脑名称').fill('备用电脑');
 await page.getByRole('button',{name:'绑定新电脑'}).click();
 await expect(page.locator('#xuWechatAdmin')).toContainText(pairedToken);
 await expect(page.locator('#xuWechatAdmin')).toContainText('备用电脑');
 await page.getByLabel('开始时间').fill('08:00');
 await page.getByLabel('检查间隔').selectOption('30');
 await page.locator('summary').filter({hasText:'群聊范围'}).click();
 await page.getByRole('checkbox',{name:'制图群',exact:true}).uncheck();
 await page.locator('summary').filter({hasText:'个人适用范围与职务'}).click();
 await page.getByLabel('校区').fill('江淮校区');
 await page.getByLabel('本人职务（逗号分隔）').fill('学习委员');
 await page.locator('summary').filter({hasText:'发言人角色与任务优先级'}).click();
 await page.getByLabel('发言人显示名').fill('张老师');
 await page.getByLabel('角色').selectOption('teacher');
 await page.getByRole('button',{name:'保存运行策略'}).click();
 await expect(page.locator('#xuWechatAdmin')).toContainText('运行策略已保存，等待本机运行器读取。');
 device={...device,state:'waiting',appliedRevision:2};
 await page.getByRole('button',{name:'刷新设备'}).click();
 await expect(page.locator('.xu-wm-device')).toContainText('REDMI Book');
 // The refreshed device must expose the persisted policy and exact enabled-group scope.
 await expect(page.getByLabel('开始时间')).toHaveValue('08:00');
 await expect(page.getByLabel('检查间隔')).toHaveValue('30');
 await expect(page.locator('summary').filter({hasText:'群聊范围（1/2 启用）'})).toBeVisible();
 await page.locator('summary').filter({hasText:'群聊范围（1/2 启用）'}).click();
 await expect(page.getByRole('checkbox',{name:'高数群',exact:true})).toBeChecked();
 await expect(page.getByRole('checkbox',{name:'制图群',exact:true})).not.toBeChecked();
 await page.locator('summary').filter({hasText:'个人适用范围与职务'}).click();
 await expect(page.getByLabel('校区')).toHaveValue('江淮校区');
 await expect(page.getByLabel('本人职务（逗号分隔）')).toHaveValue('学习委员');
 await page.getByRole('button',{name:'请求单次同步'}).click();
 await expect(page.getByRole('button',{name:'等待电脑执行'})).toBeDisabled();
 expect(patchRevisions).toEqual([{revision:1,run:false},{revision:2,run:true}]);
 await expect(page.getByRole('heading',{name:'候选审核'})).toHaveCount(0);
 expect(privatePaths.length).toBeGreaterThan(0);
 expect(privatePaths.every(path=>/\/(devices|control)$/.test(path))).toBe(true);
 // Owner logout must clear the one-time device token from the management page.
 await page.evaluate(()=>window.dispatchEvent(new CustomEvent('xiaoxu-owner-auth-changed',{detail:{authenticated:false}})));
 await expect(page.locator('#xuWechatAdmin')).not.toContainText(pairedToken);
});
