import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { E2E_ADMIN } from './fixtures';
import { submitLogin } from './helpers';

test('البحث والطي في المخازن والطلبيات والزيارات والفريق دون تغيير البيانات',async({page})=>{
 await page.goto('/');await submitLogin(page,E2E_ADMIN.email,E2E_ADMIN.password);await expect(page.getByRole('button',{name:'خروج'})).toBeVisible();
 const token=await page.evaluate(()=>localStorage.getItem('mandoub.token'));
 const admin={'X-Mandoub-Token':token!,'X-Mandoub-Client':'admin'};
 const post=async(path:string,data:object,headers:Record<string,string>=admin)=>{const r=await page.request.post(path,{headers,data});expect(r.ok(),await r.text()).toBeTruthy();return r.json();};
 const suffix=Date.now(),email=`search-rep-${suffix}@example.test`,password='RepPassword123!';
 const rep=(await post('/api/reps',{name:`أحمد بحث ${suffix}`,email,password,region:'القاهرة'})).user;
 const customer=(await post('/api/customers',{name:`عميل طلب بحث ${suffix}`,repId:rep.id})).customer;
 const w=(await post('/api/warehouse/warehouses',{name:`مخزن بحث ${suffix}`})).warehouse;
 const products=[];
 for(let i=0;i<12;i++){const p=(await post('/api/warehouse/products',{name:`صنف بحث ${suffix}-${i}`,category:'other',unit:'عبوة'})).product;products.push(p);await post('/api/warehouse/movements',{id:randomUUID(),kind:'opening',productId:p.id,toWarehouseId:w.id,qty:100});}
 const login=await post('/api/auth/login',{email,password},{}),repHeaders={Authorization:`Bearer ${login.token}`,'X-Mandoub-Client':'rep'};
 const order=randomUUID();await post('/api/orders',{id:order,customerId:customer.id,lines:[{productId:products[11].id,qty:1}],send:true},repHeaders);
 await page.getByRole('button',{name:'المخازن',exact:true}).click();
 await page.getByRole('combobox',{name:'المخزن',exact:true}).selectOption(w.id);
 const stock=page.locator('.panel').filter({has:page.getByRole('heading',{name:'أرصدة المخزن',exact:true})});
 await expect(stock.getByRole('searchbox',{name:'بحث في أرصدة المخزن'})).toBeVisible();
 expect(await stock.locator('tbody tr').count()).toBe(10);
 await stock.getByRole('searchbox',{name:'بحث في أرصدة المخزن'}).fill(products[11].name);
 await expect(stock.locator('tbody tr')).toHaveCount(1);await expect(stock.locator('tbody tr')).toContainText('١٠٠');
 await stock.getByRole('button',{name:'طي القائمة'}).click();await expect(stock.locator('tbody tr')).not.toBeVisible();
 await stock.getByRole('button',{name:'فتح القائمة'}).click();await expect(stock.locator('tbody tr')).toBeVisible();
 const serverStock=await (await page.request.get(`/api/warehouse/stock?warehouseId=${w.id}`,{headers:admin})).json();expect(serverStock.stock.find((x:{id:string})=>x.id===products[11].id).qty).toBe(100);
 await page.locator('button.nav-item').filter({hasText:'الزيارات والطلبيات'}).click();await page.getByRole('tab',{name:/الطلبيات/}).click();
 await page.getByRole('searchbox',{name:'بحث في الطلبيات'}).fill(customer.name);await page.getByRole('button',{name:'بحث',exact:true}).click();
 const card=page.locator('.order-card').filter({hasText:customer.name});await expect(card).toBeVisible();await expect(card).toContainText(products[11].name);
 await page.getByRole('button',{name:'طي القائمة'}).click();await expect(card).not.toBeVisible();await page.getByRole('button',{name:'فتح القائمة'}).click();await expect(card.getByRole('button',{name:'تسجيل فاتورة للطلبية'})).toBeEnabled();
 await page.getByRole('tab',{name:/الزيارات/}).click();const visitSearch=page.getByRole('searchbox',{name:'بحث في الزيارات'});await expect(visitSearch).toBeVisible();await visitSearch.fill('مزرعة النور');await expect(page.locator('.report').filter({hasText:'مزرعة النور'}).first()).toBeVisible();
 await page.getByRole('button',{name:'فريق الميدان',exact:true}).click();const team=page.getByRole('searchbox',{name:'بحث في باقي الفريق'});await team.fill(`احمد بحث ${suffix}`);await expect(page.locator('.team-row').filter({hasText:rep.name})).toBeVisible();
});
