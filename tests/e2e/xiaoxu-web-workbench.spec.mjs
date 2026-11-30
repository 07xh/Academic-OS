import { test, expect } from '@playwright/test';

test('workbench offers direct campus links and bookmarkable academic panels', async ({ page }) => {
 await page.goto('/');
 const workbench=page.getByRole('heading',{name:'校园工作台',exact:true});
 await expect(workbench).toBeVisible();
 await expect(page.getByRole('complementary',{name:'校园信息'}).getByRole('link',{name:'青果教务'}))
  .toHaveAttribute('href','https://jwmis.ncwu.edu.cn/jwglxt/');
 await page.getByRole('link',{name:'全部通知 →'}).click();
 await expect(page).toHaveURL(/#academic\/notices$/);
 await page.getByRole('tab',{name:'考试',exact:true}).click();
 await expect(page).toHaveURL(/#academic\/exams$/);
 await page.reload();
 await expect(page.getByRole('heading',{name:'考试安排'})).toBeVisible();
 await page.goBack();
 await expect(page.getByRole('tab',{name:'通知',exact:true})).toHaveAttribute('aria-selected','true');
 await page.goBack();
 await expect(workbench).toBeVisible();
});

test('task search combines with filters without rebuilding nearby tools', async ({ page }) => {
 await page.addInitScript(()=>{
  localStorage.setItem('dorm-os-state-v1', JSON.stringify({
   version:1,
   tasks:[
    {id:'web-math',title:'积分练习',category:'高数',done:false},
    {id:'web-physics',title:'实验报告',course:'大学物理',done:true},
   ],
  }));
 });
 await page.goto('/#tasks');
 const search=page.getByRole('searchbox',{name:'搜索任务'});
 const tools=page.locator('.xu-task-tools');
 await tools.locator('summary').click();
 await search.fill('大学物理');
 await expect(page.locator('.v4-task-list .task-item')).toHaveCount(1);
 await expect(page.locator('.v4-task-list')).toContainText('实验报告');
 await expect(search).toBeFocused();
 await expect(tools).toHaveAttribute('open','');
 await page.getByRole('button',{name:'待完成',exact:true}).click();
 await expect(page.locator('.v4-task-list')).toContainText('没有匹配的任务');
 await search.fill('个人');
 await expect(page.locator('.v4-task-list')).toContainText('积分练习');
});
