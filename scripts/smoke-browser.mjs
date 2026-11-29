// Local Chrome-only smoke. No remote browser or provider network requests.
import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';
import { mkdir,writeFile } from 'node:fs/promises';
import path from 'node:path';
const origin='http://localhost:8787';
const output=path.resolve(process.argv[2]??'../shots');
await mkdir(output,{recursive:true});
const browser=await puppeteer.launch({executablePath:'/usr/bin/google-chrome',headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking']});
const checks=[],errors=[];
try {
 const page=await browser.newPage();await page.setRequestInterception(true);
 page.on('request',r=>{if(new URL(r.url()).origin===origin || ['data:','about:'].includes(new URL(r.url()).protocol))void r.continue();else {errors.push(`External request blocked: ${new URL(r.url()).origin}`);void r.abort()}});
 page.on('pageerror',e=>errors.push(String(e)));
 await page.setViewport({width:1280,height:900,deviceScaleFactor:1});await page.goto(origin,{waitUntil:'networkidle0'});await page.waitForSelector('.card');
 assert.equal(await page.$$eval('.card',cards=>cards.length),13);checks.push('13 demo cards render');
 await page.screenshot({path:path.join(output,'demo-desktop-1280x900.png')});
 await page.click('.filters button:nth-child(2)');assert.equal(await page.$$eval('.card',cards=>cards.length),8);checks.push('attention filter shows eight attention cards');
 await page.click('.filters button:first-child');
 assert.match(await page.$eval('.attention-panel',el=>el.textContent),/需要关注.*额度已用尽.*重置券即将过期/);
 assert.deepEqual(await page.$$eval('.attention-panel li',rows=>rows.map(r=>r.dataset.severity)),['critical','critical','warning','warning']);
 assert.equal(await page.$$eval('.windows li',els=>els.length),6);
 assert.equal(await page.$$eval('.card .quota-alert-badge[data-severity=critical]',els=>els.length),2);
 checks.push('collector windows, severity order, reset credits and card badges render');
 await (await page.waitForSelector('.card.warning .reset-credits, .card .reset-credits')).scrollIntoView();await page.screenshot({path:path.join(output,'demo-collector-1280x900.png')});
 await page.click('.filters button:first-child');
 await page.click('[aria-label="Switch to English"]');assert.equal(await page.$eval('h1',el=>el.textContent),'Every allowance, in view.');await page.reload({waitUntil:'networkidle0'});assert.equal(await page.$eval('html',el=>el.lang),'en');checks.push('English toggle persists');
 await page.click('[aria-label="Switch to light"]');await page.reload({waitUntil:'networkidle0'});assert.equal(await page.$eval('html',el=>el.dataset.theme),'light');checks.push('light theme persists');
 await page.click('.intro-actions .primary');await page.waitForSelector('dialog[open]');assert.equal(await page.$eval('input[type=password]',el=>el.autocomplete),'new-password');await page.type('input[type=password]','SYNTHETIC_BROWSER_ONLY');
 await page.click('dialog .full');await page.waitForSelector('dialog .alert');assert.equal(await page.$eval('input[type=password]',el=>el.value),'');assert.match(await page.$eval('dialog .alert',el=>el.textContent),/Demo mode/);checks.push('demo key test rejected and input cleared');
 await page.keyboard.press('Escape');await page.waitForSelector('dialog',{hidden:true});checks.push('Escape closes dialog');
 await (await page.$('.card:has(.provider-chatgpt):not(:has(.windows)) .card-actions button:last-of-type')).click();await page.waitForSelector('dialog.drawer[open]');assert.equal(await page.$$eval('fieldset',els=>els.length),3);checks.push('manual drawer and extension paste input render');await page.keyboard.press('Escape');await page.waitForSelector('dialog',{hidden:true});
 await page.click('[aria-label="切换中文"]');await page.click('[aria-label="切换深色"]');
 for(const {width,height} of [{width:390,height:844},{width:768,height:1024}]){
  await page.setViewport({width,height,deviceScaleFactor:1,hasTouch:true});
  for(const theme of ['dark','light']){
   await page.evaluate(theme=>localStorage.setItem('quota-theme',theme),theme);
   await page.reload({waitUntil:'networkidle0'});
   await page.waitForSelector('.card');
   assert.equal(await page.$eval('html',el=>el.dataset.theme),theme);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true,`${width}px page overflow`);
   assert.equal(await page.$eval('.grid',el=>getComputedStyle(el).gridTemplateColumns.split(' ').length),1);
   const tooSmall=await page.$$eval('header a,header button,main button,.card-actions a,.help a,.alert a',
    els=>els.filter(el=>{const r=el.getBoundingClientRect();return r.height<44||r.width<44}).map(el=>el.textContent));
   assert.deepEqual(tooSmall,[],`${width}px undersized action`);
   assert.match(await page.$eval('.attention-link',el=>el.textContent),/需要关注\s*8/);
   const size=`${width}x${height}-${theme}`;
   await page.screenshot({path:path.join(output,`demo-mobile-${size}.png`)});

   await page.click('.attention-link');
   assert.equal(await page.evaluate(()=>location.hash),'#attention');
   await page.$eval('.card:has(.reset-credits)',el=>el.scrollIntoView({block:'start'}));
   await page.evaluate(()=>window.scrollBy(0,-76));
   assert.equal(Math.round(await page.$eval('.topbar',el=>el.getBoundingClientRect().top)),0,'sticky header');
   const credits=await page.$eval('.reset-credits',el=>({
    text:el.textContent, right:el.getBoundingClientRect().right, bottom:el.getBoundingClientRect().bottom,
   }));
   assert.match(credits.text,/重置券.*张/);
   assert.match(credits.text,/最近过期/);
   assert.ok(credits.right<=width && credits.bottom<=height,'credit row fits on screen');
   await page.screenshot({path:path.join(output,`demo-collector-${size}.png`)});

   for(const opener of ['.intro-actions .primary','.intro-actions button:nth-child(2)',
    '.card:has(.provider-chatgpt):not(:has(.windows)) .card-actions button:last-of-type']){
    await page.click(opener);
    await page.waitForSelector('dialog[open]');
    const fit=await page.$eval('dialog',d=>{
     const r=d.getBoundingClientRect();
     return r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight&&d.scrollWidth<=d.clientWidth;
    });
    assert.ok(fit,`${width}px dialog does not fit: ${opener}`);
    const smallControls=await page.$$eval('dialog button,dialog select,dialog input:not([type=checkbox]),dialog textarea,dialog a', els=>
     els.filter(el=>{const r=el.getBoundingClientRect();return r.height<44||r.width<44}).length);
    assert.equal(smallControls,0,`${width}px undersized dialog control`);
    for(let i=0;i<3;i++){
     await page.keyboard.press('Tab');
     assert.equal(await page.evaluate(()=>document.activeElement?.closest('dialog')?.open),true);
    }
    await page.keyboard.press('Escape');
    await page.waitForSelector('dialog[open]',{hidden:true});
    assert.equal(await page.evaluate(opener=>document.activeElement===document.querySelector(opener),opener),true,'focus returns to opener');
   }
   checks.push(`${size}: single column, no horizontal overflow, 44px actions, sticky attention count, credits and native dialogs`);
  }
 }
 assert.deepEqual(errors,[]);checks.push('no page errors or external page requests');
 await writeFile(path.join(output,'browser-smoke.json'),JSON.stringify({checks,errors},null,2)+'\n');console.log(checks.join('\n'));
}finally {await browser.close()}
