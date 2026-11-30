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

test('إغلاق التقرير لا ينزل ردًا متأخرًا ولا ينشئ رابط ملف ضائعًا',async({page})=>{
 await signInAsManager(page);await page.getByRole('button',{name:'المبيعات',exact:true}).click();
 const panel=page.getByRole('region',{name:'تقرير المبيعات الشهري والسنوي'});await expect(panel).toBeVisible();
 await page.evaluate(()=>{
  const w=window as any, originalFetch=window.fetch.bind(window),originalCreate=URL.createObjectURL.bind(URL);
  w.exportDownloads=0;URL.createObjectURL=(blob)=>{w.exportDownloads++;return originalCreate(blob);};
  window.fetch=(input,init)=>String(input).includes('/api/sales/period-report.xlsx')
   ? new Promise(resolve=>{w.resolveExport=()=>resolve(new Response('late-file',{status:200,headers:{'content-type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}}));})
   :originalFetch(input,init);
 });
 await panel.getByRole('button',{name:'تنزيل Excel'}).click();await page.waitForFunction(()=>typeof (window as any).resolveExport==='function');
 await page.getByRole('button',{name:'تعديل الأسعار'}).click();await expect(panel).toHaveCount(0);
 await page.evaluate(()=>(window as any).resolveExport());
 await page.waitForTimeout(300);expect(await page.evaluate(()=>(window as any).exportDownloads)).toBe(0);
});
