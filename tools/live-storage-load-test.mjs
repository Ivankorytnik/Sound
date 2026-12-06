import {chromium} from 'playwright';
import {serve,root} from './test-server.mjs';
import {mkdir,writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const {server,url}=await serve({port:8772});let browser;
try{
  browser=await chromium.launch({channel:process.env.CI?undefined:'chrome',headless:true,args:['--enable-precise-memory-info']});const page=await browser.newPage();
  page.on('console',m=>{if(m.text().startsWith('LOAD'))console.log(m.text());});
  await page.goto(url);await page.waitForSelector('#liveProcessingMode');
  const result=await page.evaluate(async()=>{
    const store=await import('./live-transcription-store.mjs'),core=await import('./live-transcription-core.mjs');
    const db=await store.openStore(),id='three-hour-load',profile={chunk:28,overlap:3};
    await store.createSession(db,{id,profile,nextStart:0,coveredEnd:0,capturedSamples:0,captureEnded:false});
    const begin=performance.now(),heap=[];let windows=0;
    for(let second=0;second<10800;second++){
      const a=new Float32Array(16000).fill((second%100)/100);
      const s=await store.appendBlock(db,id,second*16000,a),w=core.nextWindow(s);
      if(w){const audio=await store.readWindow(db,id,w.start,w.end);if(audio.length!==448000)throw new Error('window size');await store.commitResult(db,id,w,{text:'synthetic checkpoint',chunks:[]});windows++;}
      if(second%900===0){heap.push({seconds:second,bytes:performance.memory?.usedJSHeapSize});console.log('LOAD '+second+' seconds of audio stored');}
    }
    let s=await store.updateSession(db,id,{captureEnded:true}),w=core.nextWindow(s);
    if(w){await store.readWindow(db,id,w.start,w.end);s=await store.commitResult(db,id,w,{text:'tail',chunks:[]});windows++;}
    const usage=await navigator.storage.estimate();
    const result={audioSeconds:10800,wallSeconds:(performance.now()-begin)/1000,pcmBytes:10800*16000*4,coveredSamples:s.coveredEnd,windows,heap,storageBytes:usage.usage,limitations:'Accelerated synthetic storage/queue test; no Whisper, actual 3-hour wall time, original codec, or video conference load.'};
    await store.deleteSession(db,id);db.close();return result;
  });
  assert.equal(result.coveredSamples,10800*16000);assert.ok(result.windows>400);
  await mkdir(`${root}/test-results`,{recursive:true});await writeFile(`${root}/test-results/load.json`,JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
}finally{await browser?.close();server.close();}
