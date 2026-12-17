import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {serve} from './test-server.mjs';
const {server,control,url}=await serve({port:8776});let browser;
try{
  browser=await chromium.launch({channel:process.env.CI?undefined:'chrome',headless:true});const context=await browser.newContext();let page=await context.newPage();await page.goto(url);
  assert.equal(await page.evaluate(()=>Promise.race([window.SpeechLabOfflineReady,new Promise(r=>setTimeout(()=>r(false),30000))])),true);
  await page.evaluate(()=>fetch('./fixtures/speech-only/speech-normal.ogg').then(r=>r.arrayBuffer()));
  // Warm startup must not wait for the network copy of already installed CSS/JS.
  for(const path of ['/compact.css','/meeting-ui.js','/app-core.js','/ui-a.css','/ui-a.js'])control.staticFailures.set(path,'stall');
  control.staticFailures.set('/app-core.js?build=other-release',503);
  control.staticFailures.set('/','stall');
  await page.reload({waitUntil:'domcontentloaded',timeout:8000});
  await page.locator('#fileModeBtn').click({timeout:5000});
  assert.equal(await page.locator('#fileModeBtn').getAttribute('aria-selected'),'true');
  assert.equal(await page.evaluate(()=>Array.from(document.styleSheets).some(s=>s.href?.includes('/compact.css'))),true);
  assert.ok(control.staticHits.includes('/'));
  assert.ok(!control.staticHits.some(path=>path!=='/'));
  assert.equal(await page.evaluate(()=>fetch('./app-core.js?build=other-release').then(r=>r.status)),503);
  control.staticFailures.clear();

  await page.close();await context.setOffline(true);page=await context.newPage();await page.goto(url+'/?live=0');await page.waitForSelector('#liveProcessingMode');
  assert.equal(await page.locator('#liveProcessingMode').inputValue(),'legacy');
  const keys=await page.evaluate(async()=>{const cache=await caches.open('speechlab-static-v6');return (await cache.keys()).map(r=>r.url);});
  assert.ok(keys.some(k=>k.endsWith('/live-transcription-store.mjs')));
  assert.ok(keys.some(k=>k.includes('/ui-a.css?build=ui-a-20261217-02')));
  assert.ok(keys.some(k=>k.includes('/ui-a.js?build=ui-a-20261217-01')));
  assert.ok(keys.every(k=>!/(fixtures|test-results|\.wav|\.ogg|\.onnx)/.test(k)));
  await context.setOffline(false);await page.goto(url+'/?offline=0&live=0');assert.equal(await page.evaluate(()=>window.SpeechLabOfflineReady),false);await page.reload();await page.waitForSelector('#liveProcessingMode');
  assert.equal(await page.evaluate(async()=>(await navigator.serviceWorker.getRegistrations()).filter(r=>r.active?.scriptURL.endsWith('/speechlab-offline-sw.js')).length),0);
  console.log('PASS: offline app shell, code-only cache and independent rollback. No ASR claim.');
}finally{await browser?.close();server.close();}
