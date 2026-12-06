// Native Chrome tab capture over the local synthetic meeting fixture.
import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {serve,root} from './test-server.mjs';

const {server,url}=await serve({port:8779});
let browser;
try{
  browser=await chromium.launch({channel:'chrome',headless:false,args:[
    '--start-minimized','--autoplay-policy=no-user-gesture-required',
    '--auto-select-tab-capture-source-by-title=SpeechLab Meeting Tab',
  ]});
  const context=await browser.newContext();
  const meeting=await context.newPage();
  await meeting.goto(`${url}/fixtures/meeting-tab.html`);
  await meeting.evaluate(async()=>{
    const audio=document.querySelector('#speech');
    audio.src='./speech-only/speech-normal.ogg';
    await window.play();
  });
  const page=await context.newPage();
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(url);await page.waitForSelector('#liveProcessingMode');
  await page.evaluate(()=>Object.defineProperty(navigator,'gpu',{value:undefined}));
  await page.click('#liveModeBtn');
  await page.uncheck('#micToggle');
  await page.locator('#advancedSettings').evaluate(element=>element.open=true);
  await page.selectOption('#modelSelect','onnx-community/whisper-tiny');
  await page.selectOption('#languageSelect','english');
  await page.selectOption('#qualitySelect','accurate');
  const started=Date.now();
  await page.click('#startCaptureBtn');
  await page.waitForSelector('#stopCaptureBtn',{timeout:30000});
  await page.waitForFunction(()=>/delivery|schedule|office/i.test(document.querySelector('#transcript').value),null,{timeout:150000});
  assert.equal(await page.locator('#stopCaptureBtn').isVisible(),true);
  const firstTextSeconds=(Date.now()-started)/1000;
  await page.click('#liveRecordPause');
  await page.click('#liveRecordPause');
  await meeting.close();
  await page.waitForFunction(()=>document.querySelector('#captureStatusText').textContent.includes('ЗАПИСЬ ПРЕРВАНА'),null,{timeout:30000});
  await page.waitForFunction(()=>document.body.dataset.liveIncomplete==='false',null,{timeout:180000});
  const session=await page.evaluate(async()=>{
    const store=await import('./live-transcription-store.mjs');
    const db=await store.openStore();
    try{
      const [session]=await store.listSessions(db);
      return {capturedSamples:session.capturedSamples,coveredEnd:session.coveredEnd,originalBytes:session.originalBytes,events:session.events};
    }finally{db.close();}
  });
  const eventTypes=session.events.map(event=>event.type);
  assert.ok(eventTypes.includes('capture-paused')&&eventTypes.includes('capture-unpaused'));
  assert.ok(eventTypes.some(type=>type==='display-ended'||type==='system-audio-ended'));
  assert.ok(session.originalBytes>0);
  assert.equal(session.coveredEnd,session.capturedSamples);
  assert.deepEqual(errors,[]);
  const result={status:'PASS',browser:browser.version(),firstTextSeconds,...session,scope:'Native getDisplayMedia tab audio, local synthetic speech, real Whisper Tiny/WASM, browser-native source loss'};
  await mkdir(`${root}/test-results`,{recursive:true});
  await writeFile(`${root}/test-results/meeting-capture.json`,JSON.stringify(result,null,2));
  console.log(JSON.stringify(result,null,2));
}finally{await browser?.close();server.close();}
