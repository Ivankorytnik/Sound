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
  // Prepare the browser's model cache before measuring the native capture path.
  const modelPreparationSeconds=await page.evaluate(async()=>{
    const begin=performance.now();
    const worker=new Worker('./transcription-worker.js',{type:'module'});
    try{
      await new Promise((resolve,reject)=>{
        const jobId=crypto.randomUUID();
        const timer=setTimeout(()=>reject(new Error('Tiny model preparation timed out')),240000);
        worker.onmessage=({data})=>{
          if(data.jobId!==jobId||!['result','error'].includes(data.type))return;
          clearTimeout(timer);
          data.type==='result'?resolve():reject(new Error(data.message));
        };
        worker.onerror=error=>{clearTimeout(timer);reject(new Error(error.message));};
        worker.postMessage({type:'transcribe',jobId,live:true,prepareOnly:true,audioBuffer:new Float32Array(1).buffer,
          modelId:'onnx-community/whisper-tiny',preferredDevice:'wasm',quality:'accurate'});
      });
      return (performance.now()-begin)/1000;
    }finally{worker.terminate();}
  });
  const started=Date.now();
  await page.click('#startCaptureBtn');
  await page.waitForSelector('#stopCaptureBtn',{timeout:30000});
  await meeting.locator('#speech').evaluate(async audio=>{audio.currentTime=0;await audio.play();});
  let firstTextSeconds=null;
  const expectedWords=['morning','everyone','discuss','delivery','schedule','week','office','open','march'];
  try{
    await page.waitForFunction(words=>{
      const heard=new Set(document.querySelector('#transcript').value.toLowerCase().match(/[a-z]+/g));
      return words.filter(word=>heard.has(word)).length>=2;
    },expectedWords,{timeout:120000});
    firstTextSeconds=(Date.now()-started)/1000;
  }catch(error){
    if(error.name!=='TimeoutError')throw error;
    console.error('First text did not match the test speech:',await page.locator('#liveSessionStatus').textContent());
  }
  assert.equal(await page.locator('#stopCaptureBtn').isVisible(),true);
  await page.click('#liveRecordPause');
  await page.click('#liveRecordPause');
  await meeting.close();
  await page.waitForFunction(()=>document.querySelector('#captureStatusText').textContent.includes('ЗАПИСЬ ПРЕРВАНА'),null,{timeout:30000});
  await page.waitForFunction(()=>document.body.dataset.liveIncomplete==='false',null,{timeout:180000});
  const session=await page.evaluate(async words=>{
    const store=await import('./live-transcription-store.mjs');
    const db=await store.openStore();
    try{
      const [session]=await store.listSessions(db);
      const heard=new Set(document.querySelector('#transcript').value.toLowerCase().match(/[a-z]+/g));
      return {capturedSamples:session.capturedSamples,coveredEnd:session.coveredEnd,originalBytes:session.originalBytes,
        events:session.events,recognizedUniqueWords:heard.size,expectedWordsMatched:words.filter(word=>heard.has(word)).length};
    }finally{db.close();}
  },expectedWords);
  const eventTypes=session.events.map(event=>event.type);
  assert.ok(eventTypes.includes('capture-paused')&&eventTypes.includes('capture-unpaused'));
  assert.ok(eventTypes.some(type=>type==='display-ended'||type==='system-audio-ended'));
  assert.ok(session.originalBytes>0);
  assert.equal(session.coveredEnd,session.capturedSamples);
  assert.deepEqual(errors,[]);
  const result={status:firstTextSeconds===null?'TEXT_NOT_CONFIRMED':'PASS',browser:browser.version(),modelPreparationSeconds,firstTextSeconds,...session,scope:'Native getDisplayMedia tab audio, local synthetic speech, real Whisper Tiny/WASM, browser-native source loss'};
  await mkdir(`${root}/test-results`,{recursive:true});
  await writeFile(`${root}/test-results/meeting-capture.json`,JSON.stringify(result,null,2));
  console.log(JSON.stringify(result,null,2));
  assert.notEqual(firstTextSeconds,null,'Expected words from the source did not appear during recording');
}finally{await browser?.close();server.close();}
