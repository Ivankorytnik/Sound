// Actual AudioWorklet -> IndexedDB -> Whisper -> UI. Local synthetic English only.
import {chromium} from 'playwright';
import {serve,root} from './test-server.mjs';
import {mkdir,writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const {server,url}=await serve({port:8773});let browser;
try{
  browser=await chromium.launch({channel:process.env.CI?undefined:'chrome',headless:true,args:['--autoplay-policy=no-user-gesture-required']});
  const page=await browser.newPage();const errors=[];page.on('pageerror',e=>errors.push(String(e)));
  const externalRequests=[];
  page.context().on('request',request=>{
    const target=new URL(request.url());
    if(['http:','https:'].includes(target.protocol)&&target.origin!==url)externalRequests.push({host:target.host,method:request.method(),body:!!request.postDataBuffer()});
  });
  await page.goto(url);await page.waitForSelector('#liveProcessingMode');
  const duration=await page.evaluate(async()=>{
    Object.defineProperty(navigator,'gpu',{value:undefined});
    const ctx=new AudioContext(),audio=await ctx.decodeAudioData(await (await fetch('./fixtures/speech-only/speech-normal.ogg')).arrayBuffer());
    const all=ctx.createBuffer(1,audio.length*5,audio.sampleRate);for(let n=0;n<5;n++)all.getChannelData(0).set(audio.getChannelData(0),n*audio.length);
    const source=ctx.createBufferSource(),dest=ctx.createMediaStreamDestination();source.buffer=all;source.connect(dest);
    await ctx.resume();window.realSource=source;window.realContext=ctx;window.audioEnded=false;source.onended=()=>{window.audioEnded=true;};
    navigator.mediaDevices.getUserMedia=async()=>dest.stream;return all.duration;
  });
  await page.locator('#advancedSettings').evaluate(e=>e.open=true);
  await page.selectOption('#modelSelect','onnx-community/whisper-tiny');await page.selectOption('#qualitySelect','accurate');
  await page.selectOption('#languageSelect','english');await page.selectOption('#cleanupSelect','standard');
  const begin=Date.now();await page.click('#startDictaphoneBtn');
  await page.waitForFunction(()=>document.querySelector('#dictaphoneStatusText').textContent==='ИДЁТ ЗАПИСЬ');
  await page.evaluate(()=>realSource.start());
  await page.waitForFunction(()=>document.querySelector('#transcript').value.trim().length>0,null,{timeout:120000});
  const firstTextSeconds=(Date.now()-begin)/1000;
  assert.equal(await page.locator('#stopDictaphoneBtn').isVisible(),true);
  console.log('REAL first text while recording, seconds:',firstTextSeconds);
  await page.waitForFunction(()=>audioEnded,null,{timeout:90000});await page.waitForTimeout(500);
  await page.click('#stopDictaphoneBtn');const stoppedSeconds=(Date.now()-begin)/1000;
  await page.waitForFunction(()=>document.body.dataset.liveIncomplete==='false'&&document.querySelector('#dictaphoneStatusText').textContent==='ЗАПИСЬ ГОТОВА',null,{timeout:180000});
  const completedSeconds=(Date.now()-begin)/1000;
  const measured=await page.evaluate(async()=>{
    const ref=Array(5).fill('Good morning everyone. We need to discuss the delivery schedule for next week. The new office will open in March.').join(' ');
    const words=t=>t.toLowerCase().replace(/[^a-z0-9 ]/g,'').split(/\s+/).filter(Boolean),reference=words(ref);
    function score(text){
      const hypothesis=words(text);
      let row=Array.from({length:hypothesis.length+1},(_,i)=>i);
      for(let i=1;i<=reference.length;i++){
        const next=[i];
        for(let j=1;j<=hypothesis.length;j++)next[j]=Math.min(next[j-1]+1,row[j]+1,row[j-1]+(reference[i-1]===hypothesis[j-1]?0:1));
        row=next;
      }
      return {wer:row[hypothesis.length]/reference.length,recognizedWords:hypothesis.length};
    }
    const {openStore,listSessions,listResults,readWindow}=await import('./live-transcription-store.mjs');
    const db=await openStore(),[session]=await listSessions(db),rows=await listResults(db,session.id);
    const pcm=new Float32Array(session.capturedSamples);
    for(let start=0;start<pcm.length;start+=16000*25)pcm.set(await readWindow(db,session.id,start,Math.min(pcm.length,start+16000*25)),start);
    db.close();
    const baselineWorker=new Worker('./transcription-worker.js',{type:'module'});
    let baseline;
    try{
      baseline=await new Promise((resolve,reject)=>{
        const jobId=crypto.randomUUID();
        const timer=setTimeout(()=>reject(new Error('Baseline inference timed out')),180000);
        baselineWorker.onmessage=({data})=>{
          if(data.jobId!==jobId||!['result','error'].includes(data.type))return;
          clearTimeout(timer);
          data.type==='result'?resolve(data.output):reject(new Error(data.message));
        };
        baselineWorker.onerror=error=>{clearTimeout(timer);reject(new Error(error.message));};
        baselineWorker.postMessage({type:'transcribe',jobId,audioBuffer:pcm.buffer,modelId:'onnx-community/whisper-tiny',preferredDevice:'wasm',language:'english',quality:'accurate',chunkSeconds:27,overlapSeconds:4,useVad:true,detailedTimestamps:true,cleanup:'standard'},[pcm.buffer]);
      });
    }finally{baselineWorker.terminate();}
    const profile={modelId:'onnx-community/whisper-tiny',device:'wasm'};
    const inferred=rows.filter(({meta})=>meta.skipped<meta.totalChunks);
    if(baseline.meta.modelId!==profile.modelId||baseline.meta.device!==profile.device||!inferred.length||inferred.some(row=>row.meta.modelId!==profile.modelId||row.meta.device!==profile.device))throw new Error('Model or backend differed between the measured modes');
    return {...score(document.querySelector('#transcript').value),baseline:score(baseline.text),referenceWords:reference.length,
      capturedSeconds:session.capturedSamples/16000,
      windows:rows.map(row=>({start:row.start/16000,end:row.end/16000,rawWords:words(row.rawText).length,trimmedWords:row.trimmedWords,retried:row.meta.retried}))};
  });
  const externalNetwork={requests:externalRequests.length,hosts:[...new Set(externalRequests.map(request=>request.host))],uploads:externalRequests.filter(request=>request.body||!['GET','HEAD'].includes(request.method)).length};
  const result={duration,firstTextSeconds,stoppedSeconds,completedSeconds,...measured,errors,externalNetwork,model:'whisper-tiny',backend:'wasm',profile:'accurate',limitations:'One synthetic English speaker. Both modes use the same committed capture PCM. Baseline uses the sequential worker.'};
  assert.deepEqual(errors,[]);await mkdir(`${root}/test-results`,{recursive:true});await writeFile(`${root}/test-results/real-capture.json`,JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
  assert.equal(externalNetwork.uploads,0);
  assert.ok(measured.wer<=measured.baseline.wer,'Live WER regressed on the same captured PCM');
}finally{await browser?.close();server.close();}
