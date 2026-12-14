import {test,expect} from '@playwright/test';

const fixture={
  source:'ticktick_mcp_readonly',
  readOnly:true,
  asOf:'2026-12-14T12:00:00.000Z',
  projects:[{id:'project-wechat',name:'微信读取'}],
  counts:{total:1,open:1,completed:0},
  tasks:[{
    id:'task-exp7',
    projectId:'project-wechat',
    projectName:'微信读取',
    title:'实验报告七：提交最终报告',
    content:'来自班级微信群的任务摘要。请在截止前提交实验报告七。',
    dueDate:'2026-12-15T23:59:00+08:00',
    startDate:null,
    priority:0,
    progress:0,
    status:0,
    completedTime:null,
    tags:['微信来源'],
    url:'https://dida365.com/task/task-exp7'
  }]
};

test('默认入口只显示滴答看板，并以只读方式呈现微信同步任务',async({page})=>{
  const methods=[];
  await page.route('**/api/v1/ticktick/readonly',async route=>{
    methods.push(route.request().method());
    await route.fulfill({
      status:200,
      contentType:'application/json',
      body:JSON.stringify(fixture)
    });
  });
  await page.goto('/');
  await expect(page.locator('#xuTickTickBoardHost')).toBeVisible();
  const nav=page.locator('#sidebarNav');
  await expect(nav.locator('[data-page]')).toHaveCount(1);
  await expect(nav.locator('[data-page="ticktick"]')).toBeVisible();
  await expect(nav.locator('[data-page="ticktick"]')).toHaveAttribute('aria-current','page');

  const loaded=await page.evaluate(()=>window.XiaoxuTickTickBoard.refresh());
  expect(loaded).toBe(true);
  await expect(page.locator('.xu-tt2-card')).toContainText('实验报告七：提交最终报告');
  await expect(page.locator('.xu-tt2-inspector-inner')).toContainText('来自班级微信群的任务摘要');
  await expect(page.locator('.xu-tt2-readonly-badge')).toHaveText('只读镜像');
  await expect(page.locator('.xu-tt2-primary-link')).toHaveAttribute('href','https://dida365.com/task/task-exp7');
  await expect(page.locator('[data-tt-complete],[data-tt-edit],[data-tt-delete],[data-tt-create]')).toHaveCount(0);
  expect(methods).toEqual(['GET']);
  expect(await page.evaluate(()=>window.XiaoxuWebRouter.fromHash('#dashboard').page)).toBe('dashboard');
  expect(await page.evaluate(()=>window.XiaoxuWebRouter.fromHash('#ticktick').page)).toBe('ticktick');
});

test('滴答看板加载失败时显示明确错误，不伪造任务',async({page})=>{
  await page.route('**/api/v1/ticktick/readonly',route=>route.fulfill({
    status:503,
    contentType:'application/json',
    body:JSON.stringify({error:'ticktick_service_unavailable',readOnly:true})
  }));
  await page.goto('/');
  const loaded=await page.evaluate(()=>window.XiaoxuTickTickBoard.refresh());
  expect(loaded).toBe(false);
  await expect(page.locator('.xu-tt2-error')).toContainText('滴答接口暂时不可用');
  await expect(page.locator('.xu-tt2-card')).toHaveCount(0);
});

test('桌面和手机均保持单入口导航，PWA 启动到滴答看板',async({page,request},testInfo)=>{
  const mobile=testInfo.project.name==='mobile-chromium';
  await page.setViewportSize(mobile?{width:393,height:852}:{width:1365,height:900});
  await page.goto('/');
  const nav=page.locator('#sidebarNav');
  await expect(nav.locator('[data-page]')).toHaveCount(1);
  await expect(nav.locator('[data-page="ticktick"]')).toBeVisible();
  const bounds=await nav.boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x+bounds.width).toBeLessThanOrEqual(mobile?393:1365);
  await expect(nav).toHaveCSS('position',mobile?'fixed':'sticky');
  if(mobile){
    await expect(nav.locator('[data-page="ticktick"]')).toHaveCSS('flex-direction','row');
    expect(bounds.width).toBeLessThanOrEqual(241);
  }else{
    const main=await page.locator('#app').boundingBox();
    expect(bounds.x+bounds.width).toBeLessThanOrEqual(main.x+1);
  }
  const manifest=await request.get('/manifest.webmanifest');
  expect(manifest.ok()).toBe(true);
  expect((await manifest.json()).start_url).toBe('/#ticktick');
});
