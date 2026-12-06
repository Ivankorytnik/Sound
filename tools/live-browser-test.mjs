import {chromium} from 'playwright';
import {createServer} from 'node:http';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {resolve,extname} from 'node:path';
import assert from 'node:assert/strict';
const root=resolve(import.meta.dirname,'..');
let quotaExhausted=false;
const server=createServer(async(req,res)=>{
  try{
    const pathname=new URL(req.url,'http://localhost').pathname;
    if(pathname==='/test-quota'){res.end(quotaExhausted?'full':'available');return;}
    if(pathname==='/transcription-engine.js'){
      res.setHeader('Content-Type','text/javascript');res.end(`self.onmessage=({data})=>setTimeout(()=>postMessage({type:'response',id:data.id,output:data.type==='load'?null:{text:'Проверяем запись встречи и сохранение результатов.',chunks:[{text:'Проверяем запись встречи и сохранение результатов.',timestamp:[0,new Float32Array(data.audioBuffer).length/16000]}]}}),30);`);return;
    }
    const path=resolve(root,'.'+decodeURIComponent(pathname==='/'?'/index.html':pathname));
    if(!path.startsWith(root))throw new Error('path');
    res.setHeader('Content-Type',({'.mjs':'text/javascript','.js':'text/javascript','.css':'text/css','.html':'text/html','.wav':'audio/wav'})[extname(path)]||'application/octet-stream');
    const body=await readFile(path);
    if(pathname==='/live-transcription-archive.mjs'){
      res.end(body.toString().replace('export async function appendOriginal(db,id,blob){',`export async function appendOriginal(db,id,blob){
        if(await (await fetch('/test-quota')).text()==='full')throw new DOMException('Test quota exhausted','QuotaExceededError');`));
    }else res.end(body);
  }catch{res.writeHead(404);res.end();}
});
await new Promise(r=>server.listen(8769,'127.0.0.1',r));
const checks=[],errors=[],network=[];
let browser;
try{
  browser=await chromium.launch({channel:process.env.CI?undefined:'chrome',headless:true,args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required']});
  const context=await browser.newContext({permissions:['microphone'],serviceWorkers:'block'});
  // The model and the quota error are controlled. Capture and storage APIs are real browser implementations.
  await context.route('**/transcription-engine.js*',route=>route.fulfill({contentType:'text/javascript',body:`
    self.onmessage=({data})=>setTimeout(()=>postMessage({type:'response',id:data.id,output:data.type==='load'?null:{text:'Проверяем запись встречи и сохранение результатов.',chunks:[{text:'Проверяем запись встречи и сохранение результатов.',timestamp:[0,new Float32Array(data.audioBuffer).length/16000]}]}}),30);
  `}));
  await context.route('https://**',route=>{network.push(route.request().url());return route.abort();});
  const page=await context.newPage();page.on('pageerror',e=>errors.push(String(e)));
  await page.goto('http://127.0.0.1:8769');await page.waitForSelector('#liveProcessingMode');
  assert.equal(await page.locator('#liveProcessingMode').inputValue(),'parallel');checks.push('parallel default');
  await page.locator('#advancedSettings').evaluate(e=>e.open=true);
  await page.selectOption('#qualitySelect','noisy');
  await page.fill('#speakerName1','Контрольный спикер');
  await page.evaluate(()=>{
    navigator.mediaDevices.getUserMedia=async()=>{
      const ctx=new AudioContext(),osc=ctx.createOscillator(),dest=ctx.createMediaStreamDestination();
      osc.frequency.value=220;osc.connect(dest);osc.start();await ctx.resume();window.testAudio=ctx;return dest.stream;
    };
  });
  await page.click('#startDictaphoneBtn');
  await page.waitForFunction(()=>document.querySelector('#dictaphoneStatusText').textContent==='ИДЁТ ЗАПИСЬ');
  try{await page.waitForFunction(()=>document.querySelector('#transcript').value.includes('Проверяем'),{},{timeout:35000});}
  catch(e){console.log(await page.locator('#liveSessionStatus').textContent(),errors,network,await page.evaluate(async()=>{const s=await import('./live-transcription-store.mjs');return s.listSessions(await s.openStore());}));throw e;}
  assert.equal(await page.locator('#stopDictaphoneBtn').isVisible(),true);checks.push('text arrives before stop with real capture');
  assert.equal(await page.locator('#meetingSummaryBtn').isDisabled(),true);checks.push('summary blocked for preliminary text');
  await page.click('#segmentsViewBtn');
  await page.locator('.segment-speaker').first().selectOption('Контрольный спикер');
  await page.click('#textViewBtn');
  assert.match(await page.locator('#transcript').inputValue(),/^Контрольный спикер:/);
  const second=await context.newPage();
  try{
    await second.goto('http://127.0.0.1:8769');
    await second.waitForSelector('#liveRecoveryList button',{state:'attached'});
    await second.locator('.live-session-panel details').evaluate(e=>e.open=true);
    await second.locator('#liveRecoveryList button').first().click();
    await second.waitForFunction(()=>document.querySelector('#liveSessionStatus').textContent.includes('открыта в другой вкладке'));
    assert.equal(await page.locator('#stopDictaphoneBtn').isVisible(),true);
    checks.push('second browser tab cannot open the writer of an active session');
  }finally{await second.close();}
  await page.locator('#transcript').fill('ПРАВКА '+await page.locator('#transcript').inputValue());
  await page.click('#liveRecognitionPause');
  await page.waitForFunction(()=>document.querySelector('#liveRecognitionPause').textContent.includes('Продолжить'));
  const before=await page.locator('#liveSessionStatus').textContent();await page.waitForTimeout(2100);
  assert.notEqual(await page.locator('#liveSessionStatus').textContent(),before);checks.push('ASR pause does not stop capture/checkpoints');
  await page.click('#liveRecordPause');await page.waitForTimeout(200);await page.click('#liveRecordPause');
  await page.waitForTimeout(1100);await page.click('#stopDictaphoneBtn');
  await page.waitForFunction(()=>document.querySelector('#dictaphoneStatusText').textContent==='ЗАПИСЬ ГОТОВА');
  assert.equal(await page.locator('#audioPreview').isVisible(),true);checks.push('pause/resume + stop preserves original audio');
  await page.click('#liveRecognitionPause');
  await page.waitForFunction(()=>document.body.dataset.liveIncomplete==='false');
  assert.equal(await page.locator('#meetingSummaryBtn').isEnabled(),true);checks.push('queue drains; summary available only after completion');
  const task='Иван подготовит контрольный отчёт к пятнице.';
  await page.locator('#transcript').fill(`${await page.locator('#transcript').inputValue()} ${task}`);
  await page.click('#meetingSummaryBtn');
  assert.equal(await page.locator('#meetingReport').isVisible(),true);
  const tasks=await page.locator('#meetingTaskList .meeting-task input').evaluateAll(fields=>fields.map(field=>field.value));
  assert.ok(tasks.some(text=>text.includes(task)));checks.push('local summary and tasks use the final edited transcript');
  const session=await page.evaluate(async()=>{const s=await import('./live-transcription-store.mjs');const db=await s.openStore();const rows=await s.listSessions(db);db.close();return rows[0];});
  assert.ok(session.originalBytes>0);assert.equal(session.coveredEnd,session.capturedSamples);checks.push('PCM and original archive checkpoints committed');
  assert.ok(session.editor.text.startsWith('ПРАВКА'));
  await page.reload();await page.waitForSelector('#liveRecoveryList button',{state:'attached'});await page.locator('.live-session-panel details').evaluate(e=>e.open=true);
  await page.locator('#liveRecoveryList button').first().click();
  await page.waitForFunction(()=>document.querySelector('#transcript').value.includes('Проверяем'));
  checks.push('reload restores persisted transcript and audio');
  await page.waitForFunction(()=>document.querySelector('#transcript').value.startsWith('ПРАВКА'));checks.push('manual edits survive reload with subsequent machine text');
  await page.click('#segmentsViewBtn');
  assert.equal(await page.locator('.segment-speaker').first().inputValue(),'Контрольный спикер');
  await page.click('#textViewBtn');
  await page.evaluate(()=>{
    navigator.mediaDevices.getUserMedia=async()=>{const ctx=new AudioContext(),osc=ctx.createOscillator(),dest=ctx.createMediaStreamDestination();osc.connect(dest);osc.start();await ctx.resume();window.testAudio=ctx;return dest.stream;};
  });
  await page.click('#liveContinueCapture');
  await page.waitForFunction(()=>document.querySelector('#dictaphoneStatusText').textContent==='ИДЁТ ЗАПИСЬ');
  await page.waitForTimeout(2200);await page.click('#stopDictaphoneBtn');
  await page.waitForFunction(()=>document.querySelector('#dictaphoneStatusText').textContent==='ЗАПИСЬ ГОТОВА'&&document.body.dataset.liveIncomplete==='false');
  const continued=await page.evaluate(async()=>{const s=await import('./live-transcription-store.mjs');return (await s.listSessions(await s.openStore()))[0];});
  assert.equal(continued.id,session.id);assert.equal(continued.archives.length,2);assert.ok(continued.capturedSamples>session.capturedSamples);assert.equal(continued.coveredEnd,continued.capturedSamples);
  checks.push('continued capture after reload retains session, old results and separate original audio parts');
  await page.click('#segmentsViewBtn');
  assert.equal(await page.locator('.segment-speaker').first().inputValue(),'Контрольный спикер');
  await page.click('#textViewBtn');
  assert.match(await page.locator('#transcript').inputValue(),/^ПРАВКА Контрольный спикер:/);
  checks.push('manual speaker assignment and edited text survive streaming, reload and continuation');
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));checks.push('390px layout has no horizontal overflow');
  await mkdir(resolve(root,'test-results'),{recursive:true});await page.screenshot({path:resolve(root,'test-results/live-mobile.png'),fullPage:true});
  await page.goto('http://127.0.0.1:8769/?live=0');await page.waitForSelector('#liveProcessingMode');
  assert.equal(await page.locator('#liveProcessingMode').inputValue(),'legacy');checks.push('rollback query selects original mode');
  await page.click('#fileModeBtn');await page.locator('#fileInput').setInputFiles(resolve(root,'fixtures/live-en-sample.wav'));
  assert.equal(await page.locator('#transcribeBtn').isEnabled(),true);checks.push('existing file upload regression');
  await page.goto('http://127.0.0.1:8769');await page.waitForSelector('#liveProcessingMode');
  await page.selectOption('#liveProcessingMode','record');
  await page.click('#startDictaphoneBtn');
  await page.waitForFunction(async()=>{
    const s=await import('./live-transcription-store.mjs'),db=await s.openStore();
    try{return (await s.listSessions(db)).some(row=>!row.captureEnded&&row.originalBytes>0);}finally{db.close();}
  });
  quotaExhausted=true;
  await page.waitForFunction(()=>document.querySelector('#liveSessionStatus').textContent.includes('Недостаточно места в локальном хранилище'));
  await page.waitForFunction(()=>document.querySelector('#stopDictaphoneBtn').classList.contains('hidden'));
  checks.push('injected quota exhaustion raises a visible storage warning and ends capture');
  assert.deepEqual(errors,[]);assert.deepEqual(network,[]);checks.push('no page errors or external requests in mocked integration');
  console.log(JSON.stringify({checks,errors,network,asr:'MOCKED; no WER/performance claim'},null,2));
  await writeFile(resolve(root,'test-results/browser.json'),JSON.stringify({checks,errors,network},null,2));
}finally{await browser?.close();server.close();}
