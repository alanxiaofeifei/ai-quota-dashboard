// Local Chrome-only smoke. No remote browser or provider network requests.
import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';
import { mkdir,writeFile } from 'node:fs/promises';
import path from 'node:path';
const origin='http://localhost:8787';
const outputs=(process.argv.length>2?process.argv.slice(2):['docs/images/p4']).map(dir=>path.resolve(dir));
await Promise.all(outputs.map(output=>mkdir(output,{recursive:true})));
const save=(name,data)=>Promise.all(outputs.map(output=>writeFile(path.join(output,name),data)));
const browser=await puppeteer.launch({executablePath:'/usr/bin/google-chrome',headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking']});
const checks=[],errors=[];
try {
 const page=await browser.newPage();
 await page.emulateTimezone('Asia/Taipei');await page.setRequestInterception(true);
 page.on('request',r=>{if(new URL(r.url()).origin===origin || ['data:','about:'].includes(new URL(r.url()).protocol))void r.continue();else {errors.push(`External request blocked: ${new URL(r.url()).origin}`);void r.abort()}});
 page.on('pageerror',e=>errors.push(String(e)));
 const verifyPanel=async(width,theme)=>{
  const layout=await page.$eval('.attention-panel',(panel)=>{
   const css=el=>getComputedStyle(el);
   const luminance=color=>{
    const channels=color.match(/[\d.]+/g).slice(0,3).map(value=>Number(value)/255);
    const linear=channels.map(value=>value<=0.04045?value/12.92:((value+0.055)/1.055)**2.4);
    return linear[0]*0.2126+linear[1]*0.7152+linear[2]*0.0722;
   };
   const contrast=(a,b)=>{
    const [min,max]=[luminance(a),luminance(b)].sort((a,b)=>a-b);
    return (max+0.05)/(min+0.05);
   };
   const heading=panel.querySelector('h2'), header=document.querySelector('.topbar');
   const rows=[...panel.querySelectorAll('li')].map(row=>{
    const label=row.querySelector('.attention-severity'), value=row.querySelector('.attention-message strong');
    const identity=row.querySelector('.attention-identity'), timing=row.querySelector('.attention-reset');
    const background=css(row).backgroundColor;
    return {color:css(label).color,label:label.textContent,body:parseFloat(css(row).fontSize),
     contrast:Math.min(...[label,value,identity,timing].map(el=>contrast(css(el).color,background))),
     fits:row.scrollWidth<=row.clientWidth, iso:row.querySelector('time')?.title};
   });
   return {
    first:document.querySelector('main')?.firstElementChild?.contains(panel),
    offset:panel.getBoundingClientRect().top-header.getBoundingClientRect().bottom,
    heading:parseFloat(css(heading).fontSize),card:parseFloat(css(document.querySelector('.provider-heading h2')).fontSize),
    badge:parseFloat(css(document.querySelector('.quota-alert-badge')).fontSize),
    cols:css(panel.querySelector('ul')).gridTemplateColumns.split(' ').length, rows,
    headingContrast:contrast(css(heading).color,css(panel).backgroundColor),
    sticky:css(header).position==='sticky', overflow:document.documentElement.scrollWidth>innerWidth,
   };
  });
  assert.ok(layout.first&&layout.offset>=0&&layout.offset<=48&&layout.sticky, `${width}px ${theme} panel is immediately after sticky header`);
  assert.ok(layout.heading>=26&&layout.heading>=layout.card+8&&layout.badge<=11);
  assert.equal(layout.cols,width<=768?1:2);
  assert.equal(layout.overflow,false);
  assert.ok(layout.headingContrast>=4.5);
  assert.equal(new Set(layout.rows.map(row=>row.color)).size,2,`${width}px ${theme} severity colors`);
  for(const row of layout.rows){
   assert.ok(row.body>=16&&row.contrast>=4.5&&row.fits, JSON.stringify({width,theme,row}));
   assert.match(row.label,/^(严重|警告)$/);
   if(row.iso)assert.match(row.iso,/^\d{4}-.*Z$/);
  }
  assert.match(await page.$eval('.attention-panel',el=>el.textContent),/user@example\.com/);
  assert.match(await page.$eval('.attention-panel',el=>el.textContent),/个人演示/);
  checks.push(`${width}px ${theme}: top panel, larger type, severity text and colors, ≥4.5:1 contrast, ${layout.cols} column(s), ISO title`);
 };
 const screenshot=async name=>save(name,await page.screenshot({fullPage:name.startsWith('settings-')}));
 const checkSettings=async(width,height,theme)=>{
  await Promise.all([page.waitForNavigation({waitUntil:'networkidle0'}),page.click('.settings-link')]);
  assert.equal(new URL(page.url()).pathname,'/settings');
  await page.waitForSelector('.account-row');
  assert.equal(await page.$eval('h1',el=>el.textContent),'账号管理');
  assert.deepEqual(await page.$$eval('.settings-group h2',els=>els.map(el=>el.textContent)),['Codex','Antigravity','Claude Code']);
  assert.equal(await page.$eval('html',el=>el.dataset.theme),theme);
  const rows=await page.$$eval('.account-row',els=>els.map(el=>el.textContent));
  assert.equal(rows.length,4);
  assert.match(rows[0],/user@example\.com/);
  assert.match(rows[1],/尚未读取邮箱.*~\/\.agy-personal.*已登录/);
  assert.match(rows[2],/~\/\.agy-work.*需要登录/);
  assert.match(rows[3],/已停用.*从未采集/);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  assert.equal(await page.$$eval('.settings-page button, .settings-link',els=>els.filter(el=>{
   const rect=el.getBoundingClientRect();return rect.width<44||rect.height<44;
  }).length),0);
  await screenshot(`settings-${width}x${height}-${theme}.png`);
  await Promise.all([page.waitForNavigation({waitUntil:'networkidle0'}),page.click('.settings-link')]);
  assert.equal(new URL(page.url()).pathname,'/');
  await page.waitForSelector('.card');
 };
 await page.setViewport({width:1280,height:900,deviceScaleFactor:1});await page.goto(origin,{waitUntil:'networkidle0'});await page.waitForSelector('.card');
 assert.equal(await page.$$eval('.card',cards=>cards.length),13);checks.push('13 demo cards render');
 for(const theme of ['dark','light']){
  await page.evaluate(theme=>localStorage.setItem('quota-theme',theme),theme);
  await page.reload({waitUntil:'networkidle0'});
  await page.waitForSelector('.attention-panel');
  await verifyPanel(1280,theme);
  await screenshot(`attention-1280x900-${theme}.png`);
  await checkSettings(1280,900,theme);
 }
 await page.click('[aria-label="切换深色"]');
 await page.click('.filters button:nth-child(2)');assert.equal(await page.$$eval('.card',cards=>cards.length),8);checks.push('attention filter shows eight attention cards');
 await page.click('.filters button:first-child');
 assert.match(await page.$eval('.attention-panel',el=>el.textContent),/需要关注.*额度已用尽.*重置券即将过期/);
 const creditMetric=()=>page.$$eval('.attention-message',rows=>rows.map(r=>r.textContent).find(t=>/^(重置券|Reset credits)/.test(t)));
 assert.match(await creditMetric(),/^重置券\d+ 张可用$/);
 assert.deepEqual(await page.$$eval('.attention-panel li',rows=>rows.map(r=>r.dataset.severity)),['critical','critical','warning','warning']);
 assert.equal(await page.$$eval('.windows li',els=>els.length),6);
 assert.equal(await page.$$eval('.card .quota-alert-badge[data-severity=critical]',els=>els.length),2);
 checks.push('collector windows, severity order, reset credits and card badges render');
 await (await page.waitForSelector('.card.warning .reset-credits, .card .reset-credits')).scrollIntoView();
 await page.click('.filters button:first-child');
 await page.click('[aria-label="Switch to English"]');assert.equal(await page.$eval('h1',el=>el.textContent),'Every allowance, in view.');await page.reload({waitUntil:'networkidle0'});assert.equal(await page.$eval('html',el=>el.lang),'en');checks.push('English toggle persists');
 assert.match(await creditMetric(),/^Reset credits\d+ available$/);checks.push('reset-credit attention row shows the available count in Chinese and English');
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
   await verifyPanel(width,theme);
   await screenshot(`attention-${size}.png`);
   await checkSettings(width,height,theme);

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
 // Exercise mutations against a synthetic Settings API. Demo screenshots above use the real
 // local demo Worker, whose write controls remain read-only.
 const settingsPage=await browser.newPage();
 await settingsPage.setViewport({width:390,height:844,hasTouch:true});
 await settingsPage.setRequestInterception(true);
 const records=[],removed=[],writes=[];
 settingsPage.on('pageerror',error=>errors.push(String(error)));
 settingsPage.on('request',request=>{
  const url=new URL(request.url());
  if(url.origin!==origin){
   if(['data:','about:'].includes(url.protocol))void request.continue();
   else {errors.push(`External request blocked: ${url.origin}`);void request.abort();}
   return;
  }
  if(url.pathname!=='/api/collector-accounts'){void request.continue();return;}
  const reply=(status,body)=>void request.respond({status,contentType:'application/json',body:JSON.stringify(body)});
  if(request.method()==='GET'){reply(200,{mode:'access',accounts:records});return;}
  const body=JSON.parse(request.postData());
  writes.push(body);
  if(body.action==='add'){
   if(records.some(record=>record.provider===body.provider&&record.label===body.label)){
    reply(409,{error:'collector_account_conflict'});return;
   }
   const previous=removed.findIndex(record=>record.provider===body.provider&&record.label===body.label);
   if(previous>=0){
    const [record]=removed.splice(previous,1);
    records.push({...record,home:body.home??record.home,enabled:true});
    reply(200,{id:record.id,home:body.home??record.home,restored:true});return;
   }
   if(body.provider==='antigravity'&&!body.home&&records.some(record=>record.provider==='antigravity'&&!record.home)){
    reply(409,{error:'collector_primary_home_conflict'});return;
   }
   const id=`synthetic-${writes.length}`;
   records.push({id,provider:body.provider,label:body.label,home:body.home??null,enabled:true,accountEmail:null,lastObservedAt:null,loginState:'never'});
   reply(201,{id,home:body.home??null,restored:false});return;
  }
  const index=records.findIndex(record=>record.id===body.id);
  if(body.action==='remove')removed.push(...records.splice(index,1));
  else records[index].enabled=body.action==='enable';
  reply(200,{ok:true});
 });
 await settingsPage.goto(`${origin}/settings`,{waitUntil:'networkidle0'});
 await settingsPage.click('.settings-heading .primary');
 await settingsPage.waitForSelector('dialog[open]');
 await settingsPage.type('dialog label:nth-of-type(2) input','Synthetic Work');
 const home=await settingsPage.$('dialog label:nth-of-type(3) input');
 await home.type('~/../escape');
 await settingsPage.click('dialog [type=submit]');
 await settingsPage.waitForSelector('dialog [role=alert]');
 assert.equal(writes.length,0);
 await home.evaluate(el=>{el.focus();el.select()});
 await home.type("~/agy work's profile");
 await settingsPage.click('dialog [type=submit]');
 await settingsPage.waitForSelector('.account-instructions pre');
 await settingsPage.waitForSelector('.account-row');
 assert.match(await settingsPage.$eval('.account-instructions',el=>el.textContent),/Google.*授权码.*本代理不会代为登录/s);
 assert.ok((await settingsPage.$eval('.account-instructions pre',el=>el.textContent)).includes(String.raw`"$HOME"/'agy work'\''s profile'`));
 async function accountAction(label,action, cancel=false){
  await settingsPage.click(`[aria-label="${label} Synthetic Work"]`);
  await settingsPage.waitForSelector('dialog[open]');
  const prior=writes.length;
  if(cancel)await settingsPage.keyboard.press('Escape');
  else await settingsPage.click('dialog [type=submit]');
  await settingsPage.waitForSelector('dialog[open]',{hidden:true});
  assert.equal(writes.length,prior+Number(!cancel));
  if(!cancel)assert.equal(writes.at(-1).action,action);
  else assert.equal(await settingsPage.evaluate(()=>document.activeElement?.getAttribute('aria-label')),`${label} Synthetic Work`);
 }
 await accountAction('停用','disable',true);
 await accountAction('停用','disable');
 await settingsPage.waitForSelector('[aria-label="启用 Synthetic Work"]');
 await accountAction('启用','enable');
 await settingsPage.waitForSelector('[aria-label="停用 Synthetic Work"]');
 await accountAction('移除','remove');
 await settingsPage.waitForSelector('.account-row',{hidden:true});
 checks.push('Settings validates HOME, shows safely quoted manual sign-in steps, and confirms disable, re-enable and removal');
 // Re-adding the removed label with an empty HOME restores it with its previous HOME.
 const addAccount=async(label,homeValue='')=>{
  await settingsPage.click('.settings-heading .primary');
  await settingsPage.waitForSelector('dialog[open]');
  await settingsPage.type('dialog label:nth-of-type(2) input',label);
  if(homeValue)await settingsPage.type('dialog label:nth-of-type(3) input',homeValue);
  await settingsPage.click('dialog [type=submit]');
 };
 await addAccount('Synthetic Work');
 await settingsPage.waitForSelector('[aria-label="停用 Synthetic Work"]');
 assert.match(await settingsPage.$eval('[role=status]',el=>el.textContent),/已恢复/);
 assert.ok((await settingsPage.$eval('.account-instructions pre',el=>el.textContent)).includes(String.raw`"$HOME"/'agy work'\''s profile'`));
 assert.deepEqual(writes.at(-1),{action:'add',provider:'antigravity',label:'Synthetic Work'});
 // One Antigravity account may use the primary HOME; a second one gets a clear error.
 await addAccount('Google 账号演示');
 await settingsPage.waitForFunction(()=>document.querySelector('.account-instructions')?.textContent?.includes('主 HOME'));
 assert.equal(await settingsPage.$('.account-instructions pre'),null);
 await addAccount('Google 账号演示 2');
 await settingsPage.waitForSelector('dialog [role=alert]');
 assert.match(await settingsPage.$eval('dialog [role=alert]',el=>el.textContent),/已有一个 Antigravity 账号使用采集器主 HOME/);
 assert.match(await settingsPage.$eval('#home-hint',el=>el.textContent),/须填写独立 HOME/);
 await settingsPage.keyboard.press('Escape');
 await settingsPage.waitForSelector('dialog[open]',{hidden:true});
 checks.push('Settings restores a removed label with its previous HOME, allows one primary-HOME Antigravity account and explains the conflict for a second');
 await settingsPage.close();
 assert.deepEqual(errors,[]);checks.push('no page errors or external page requests');
 await save('browser-smoke.json',JSON.stringify({checks,errors},null,2)+'\n');console.log(checks.join('\n'));
}finally {await browser.close()}
