// Real local Tiny inference, persistent isolated browser profile, no user audio.
import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {serve,root} from './test-server.mjs';
const {server,url}=await serve({port:8774});let context;
await mkdir(`${root}/test-results`,{recursive:true});const profile=await mkdtemp(`${root}/test-results/offline-profile-`);
async function open(offline){
  context=await chromium.launchPersistentContext(profile,{channel:'chrome',headless:true});
  await context.setOffline(offline);const page=context.pages()[0];await page.goto(url,{waitUntil:'domcontentloaded'});await page.waitForSelector('#liveProcessingMode');
  await page.evaluate(()=>{
    const w=new Worker('./live-transcription-session-worker.mjs',{type:'module'}),pending=new Map();let seq=0;
    window.testClient={events:[],call(type,data={}){return new Promise((resolve,reject)=>{const requestId=++seq;pending.set(requestId,{resolve,reject});w.postMessage({type,requestId,...data});});}};
    w.onmessage=({data})=>{if(data.type==='response'){const p=pending.get(data.requestId);pending.delete(data.requestId);data.error?p.reject(new Error(data.error)):p.resolve(data.value);}else testClient.events.push(data);};
  });return page;
}
try{
  let page=await open(false);
  assert.equal(await page.evaluate(()=>Promise.race([window.SpeechLabOfflineReady,new Promise(r=>setTimeout(()=>r(false),30000))])),true,'offline shell must be installed');
  console.log('OFFLINE application shell prepared; warming real model');
  await page.evaluate(async()=>{
    const store=await import('./live-transcription-store.mjs'),db=await store.openStore(),ctx=new AudioContext();
    const b=await ctx.decodeAudioData(await (await fetch('./fixtures/speech-only/speech-normal.ogg')).arrayBuffer());
    const off=new OfflineAudioContext(1,Math.ceil(b.duration*16000),16000),src=off.createBufferSource();src.buffer=b;src.connect(off.destination);src.start();const sample=(await off.startRendering()).getChannelData(0);await ctx.close();
    const audio=new Float32Array(sample.length*4);for(let i=0;i<4;i++)audio.set(sample,i*sample.length);
    await store.createSession(db,{id:'offline-restart',createdAt:Date.now(),profile:{model:'onnx-community/whisper-tiny',chunk:27,overlap:4,vad:true,quality:'accurate',cleanup:'standard',detailedTimestamps:true},device:'wasm',language:'english',capturedSamples:0,coveredEnd:0,nextStart:0,captureEnded:false});
    for(let i=0;i<audio.length;i+=16000)await store.appendBlock(db,'offline-restart',i,audio.slice(i,Math.min(audio.length,i+16000)));
    db.close();await testClient.call('recover',{id:'offline-restart'});
    // Keep only the full first window eligible before restart.
    const db2=await store.openStore();await store.updateSession(db2,'offline-restart',{captureEnded:false});db2.close();
    await testClient.call('resume');
  });
  await page.waitForFunction(()=>testClient.events.some(e=>e.type==='result'),{},{timeout:240000});
  const before=await page.evaluate(()=>testClient.call('snapshot'));assert.equal(before.results.length,1);
  console.log('OFFLINE first real window committed; restarting browser without network');
  assert.equal(before.results[0].meta.modelId,'onnx-community/whisper-tiny');assert.equal(before.results[0].meta.device,'wasm');
  await context.close();context=null;
  page=await open(true);
  console.log('OFFLINE application reopened; loading cached model in fresh Worker');
  await page.evaluate(()=>testClient.call('recover',{id:'offline-restart'}));
  const recovered=await page.evaluate(()=>testClient.call('snapshot'));assert.deepEqual(recovered.results,before.results);
  await page.evaluate(()=>testClient.call('resume'));
  await page.waitForFunction(()=>testClient.events.some(e=>e.type==='complete'),{},{timeout:180000});
  const final=await page.evaluate(()=>testClient.call('snapshot'));
  assert.equal(final.results.length,2);assert.equal(final.session.coveredEnd,final.session.capturedSamples);assert.deepEqual(final.results[0],before.results[0]);
  assert.equal(final.results[1].meta.modelId,'onnx-community/whisper-tiny');assert.equal(final.results[1].meta.device,'wasm');
  const keys=await page.evaluate(async()=>{const c=await caches.open('speechlab-static-v3');return (await c.keys()).map(r=>r.url);});
  assert.ok(keys.some(k=>k.includes('cdn.jsdelivr.net')),'runtime code cached');
  assert.ok(keys.every(k=>!/(fixtures|test-results|\.onnx|\.wav|\.ogg)/.test(k)),'audio/model data excluded from code cache');
  await context.setOffline(false);await page.goto(url+'/?offline=0&live=0');
  assert.equal(await page.evaluate(()=>window.SpeechLabOfflineReady),false);await page.reload();
  await page.waitForSelector('#liveProcessingMode');assert.equal(await page.locator('#liveProcessingMode').inputValue(),'legacy');
  assert.equal(await page.evaluate(async()=>(await navigator.serviceWorker.getRegistrations()).filter(r=>r.active?.scriptURL.endsWith('/speechlab-offline-sw.js')).length),0);
  assert.equal(await page.evaluate(async()=>{const s=await import('./live-transcription-store.mjs'),db=await s.openStore();const rows=await s.listResults(db,'offline-restart');db.close();return rows.length;}),2);
  const result={status:'PASS',checks:['Application opens after complete browser restart with browser network disabled','Previously committed PCM and result preserved','Fresh Worker loads cached Tiny/WASM offline and recognizes only remaining tail','Application code cache excludes audio, transcript files and model weights','Offline shell can be disabled independently; legacy mode and saved results retained'],windows:final.results.length,audioSeconds:final.session.capturedSamples/16000,limitations:'Synthetic English, Tiny/WASM, same browser profile and origin after successful online preparation. Not cleared cache, private mode, another machine/model or OS power loss.'};
  await writeFile(`${root}/test-results/offline-restart.json`,JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
}catch(error){
  await writeFile(`${root}/test-results/offline-restart.json`,JSON.stringify({status:'FAILED',reason:error.message},null,2));throw error;
}finally{await context?.close();server.close();}
