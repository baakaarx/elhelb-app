import {test,expect} from '@playwright/test';
import {signInAsManager} from './helpers';

test('تنزيل تقرير المبيعات الشهري والسنوي مع معالجة فشل التنزيل',async({page})=>{
 await signInAsManager(page);
 await page.getByRole('button',{name:'المبيعات',exact:true}).click();
 const panel=page.getByRole('region',{name:'تقرير المبيعات الشهري والسنوي'});
 await expect(panel).toBeVisible();
 await panel.getByLabel('الشهر').fill('2025-01');
 const excelPromise=page.waitForEvent('download');await panel.getByRole('button',{name:'تنزيل Excel'}).click();
 const excel=await excelPromise;expect(excel.suggestedFilename()).toBe('elhelb-sales-2025-01.xlsx');expect(await excel.failure()).toBeNull();
 await expect(panel.getByText('التقرير جاهز.',{exact:false})).toBeVisible();
 await panel.getByLabel('نوع الفترة').selectOption('year');await panel.getByLabel('السنة').fill('2025');
 const pdfPromise=page.waitForEvent('download');await panel.getByRole('button',{name:'تنزيل PDF'}).click();
 const pdf=await pdfPromise;expect(pdf.suggestedFilename()).toBe('elhelb-sales-2025.pdf');expect(await pdf.failure()).toBeNull();
 await page.route('**/api/sales/period-report.pdf?*',route=>route.fulfill({status:413,contentType:'application/json',body:JSON.stringify({error:'التقرير كبير؛ اختار شهرًا.'})}));
 await panel.getByRole('button',{name:'تنزيل PDF'}).click();await expect(panel.getByRole('alert')).toContainText('التقرير كبير');
 await page.setViewportSize({width:390,height:844});
 const dimensions=await page.evaluate(()=>({width:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth}));expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.width+1);
});
