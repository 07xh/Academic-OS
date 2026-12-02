import { readFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';

test('task domain opens reconciliation, filters loaded records and downloads only shown rows',async({page})=>{
 const schoolTask={id:'school-a',title:'工程制图投影作业',course:'工程制图',due:'2026-11-30',
  done:true,source:'chaoxing',sourceId:'work:10:20:30'};
 const tasks=[schoolTask,{id:'personal-a',title:'补记课堂笔记',due:'2026-12-01',done:false}];
 await page.addInitScript(tasks=>localStorage.setItem('dorm-os-state-v1',JSON.stringify({version:1,tasks})),tasks);
 const writes=[];
 let assignmentReads=0;
 page.on('request',req=>{
  if(new URL(req.url()).pathname.startsWith('/api/')&&req.method()!=='GET')writes.push(req.url());
 });
 await page.route('**/api/v1/assignments?*',route=>{
  assignmentReads++;
  return route.fulfill({json:{items:[{
   id:'cloud-a',title:schoolTask.title,kind:'platform',source_provider:'chaoxing',
   source_external_id:schoolTask.sourceId,platform_status:'todo',local_status:'todo',revision:0,
  }]}});
 });
 await page.route('**/api/v1/sources',route=>route.fulfill({json:{connections:[]}}));
 await page.goto('/');
 await page.locator('#sidebarNav [data-page="tasks"]').click();
 await page.locator('#xuDomainTabs [href="#reconcile"]').click();
 await expect(page).toHaveURL(/#reconcile$/);
 await expect(page.getByRole('heading',{name:'任务对账'})).toBeVisible();
 let school=page.getByRole('row').filter({hasText:schoolTask.title});
 await expect(school).toContainText('缺少对照');
 await page.reload({waitUntil:'domcontentloaded'});
 expect(assignmentReads).toBe(0);
 // Use the existing opt-in client after asserting that this route never connects on its own.
 await page.evaluate(async()=>{
  await window.XiaoxuCloudTasks.connect();
  window.dispatchEvent(new Event('xiaoxu-chaoxing-tasks-synced'));
 });
 school=page.getByRole('row').filter({hasText:schoolTask.title});
 await expect(school).toContainText('状态有差异');
 await expect(school).toContainText('已标记完成');
 await expect(school).toContainText('待提交');
 await page.getByLabel('核对结果').selectOption('review');
 await expect(page.getByRole('row').filter({hasText:'补记课堂笔记'})).toHaveCount(0);

 await page.getByLabel('截止起始日').fill('2026-12-01');
 await expect(page.getByRole('button',{name:'导出筛选结果 CSV'})).toBeDisabled();
 await page.getByLabel('截止起始日').fill('2026-11-30');
 const wait=page.waitForEvent('download');
 await page.getByRole('button',{name:'导出筛选结果 CSV'}).click();
 const download=await wait;
 const csv=await readFile(await download.path(),'utf8');
 expect(csv).toContain(schoolTask.title);
 expect(csv).not.toContain('补记课堂笔记');
 expect(csv).not.toContain(schoolTask.sourceId);
 expect(writes).toEqual([]);
 expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('dorm-os-state-v1')).tasks[0].done)).toBe(true);
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});
