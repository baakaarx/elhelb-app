import {test,expect} from '@playwright/test';
import {E2E_API,E2E_REPS,E2E_REP_PASSWORD} from './fixtures';

test('شاشة المزامنة توضح نافذة الأسبوع وحدود الجلسة والوردية',async({page})=>{
 await page.setViewportSize({width:420,height:850});await page.goto(`${E2E_API}/app/`);
 await page.getByPlaceholder('rep@company.com').fill(E2E_REPS[0].email);
 await page.getByPlaceholder('••••••••').fill(E2E_REP_PASSWORD);
 await page.getByRole('button',{name:'دخول',exact:true}).click();
 await page.getByRole('tab',{name:'حسابي'}).click();
 await expect(page.getByText('يمكن مزامنة الزيارة ونتيجتها والطلبية حتى ٧ أيام',{exact:false})).toBeVisible();
 await expect(page.getByText('إغلاق الوردية تلقائيًا أو انتهاء الجلسة لا يتغير بهذه المدة',{exact:false})).toBeVisible();
});
