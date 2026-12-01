import {test,expect} from '@playwright/test';
import {signInAsManager} from './helpers';

/**
 * The credit line in the corner of the map is a licence term of the tile provider, not a caption.
 *
 * Leaflet reads a layer's credit when the layer is added and only again when it is removed. The
 * basemap used to be switched by rewriting `options.attribution` on the live layer, which never
 * reached the control: after «قمر صناعي» the map drew Maxar imagery while still crediting
 * «Esri — World Street Map», and the place-name overlay that belongs to the imagery shipped with no
 * attribution at all — Esri/Maxar tiles on screen, no credit for them anywhere.
 *
 * The satellite basemap is two layers (imagery plus labels). Both must end up credited once, and
 * the street credit must not survive the switch.
 */
test('the map shows exactly the credit of the basemap it is drawing',async({page})=>{
  await signInAsManager(page);
  const map=page.getByRole('application',{name:'خريطة مواقع المهندسين'});
  await expect(map).toBeVisible();
  const credit=page.locator('.leaflet-control-attribution');
  // «World Street Map» is the street service; «Maxar» only appears in the imagery credit.
  const street=/World Street Map/;
  const imagery=/Maxar/;
  await expect(credit).toContainText(street);
  await expect(credit).not.toContainText(imagery);
  await page.getByRole('button',{name:'قمر صناعي'}).click();
  await expect(credit).toContainText(imagery);
  await expect(credit).not.toContainText(street);
  // Switching back is where the counter bug doubled the line: two identical Esri links.
  await page.getByRole('button',{name:'شوارع'}).click();
  await expect(credit).toContainText(street);
  await expect(credit).not.toContainText(imagery);
  const credits=await credit.locator('a',{hasText:'Esri'}).count();
  expect(credits, 'the street basemap must be credited once').toBe(1);
  // And back again, so the satellite overlay is re-created rather than silently reused.
  await page.getByRole('button',{name:'قمر صناعي'}).click();
  await expect(credit).toContainText(imagery);
  expect(await credit.locator('a',{hasText:'Esri'}).count(), 'imagery and its labels are one provider').toBe(1);
});
