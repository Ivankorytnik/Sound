import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {serve,root} from './test-server.mjs';
import {writeFile,mkdir} from 'node:fs/promises';
const {server,control,url}=await serve({mock:true});
let browser;const checks=[];
try{
  browser=await chromium.launch({channel:process.env.CI?undefined:'chrome',headless:true});const page=await browser.newPage();
  await page.goto(url);await page.waitForSelector('#liveProcessingMode');
  await page.evaluate(()=>{
    window.makeClient=()=>{
      const w=new Worker('./live-transcription-session-worker.mjs',{type:'module'}),pending=new Map();let seq=0;
      const c={w,events:[],call(type,data={},transfer=[]){return new Promise((resolve,reject)=>{const requestId=++seq;pending.set(requestId,{resolve,reject});w.postMessage({type,requestId,...data},transfer);});}};
      w.onmessage=({data})=>{if(data.type==='response'){const p=pending.get(data.requestId);pending.delete(data.requestId);data.error?p.reject(new Error(data.error)):p.resolve(data.value);}else c.events.push(data);};return c;
    };
    window.setup=async(id,{verifyRequested=false,model='onnx-community/whisper-base',paused=false}={})=>{
      window.c=makeClient();const ch=new MessageChannel();window.feed=ch.port1;
      await c.call('init',{session:{id,createdAt:Date.now(),verifyRequested,profile:{model,chunk:8,overlap:2,vad:false,quality:'balanced',cleanup:'off',detailedTimestamps:true},device:'wasm',language:'russian',capturedSamples:0,coveredEnd:0,nextStart:0,captureEnded:false},port:ch.port2,paused},[ch.port2]);
    };
    window.blocks=(from,count)=>{for(let i=from;i<from+count;i++){const a=new Float32Array(16000).fill(.1);feed.postMessage({type:'block',start:i*16000,buffer:a.buffer},[a.buffer]);}};
  });
  control.fail=true;
  await page.evaluate(async()=>{await setup('retry',{model:'onnx-community/whisper-large-v3-turbo'});blocks(0,20);});
  await page.waitForFunction(()=>c.events.some(e=>e.type==='recognition-error'&&e.attempts===4));
  await page.waitForFunction(()=>c.events.some(e=>e.type==='status'&&e.session.capturedSamples===320000));
  assert.equal(control.loads.length,4);assert.ok(control.loads.every(x=>x.modelId==='onnx-community/whisper-large-v3-turbo'&&x.device==='wasm'));
  checks.push('four failed attempts; explicit Large/WASM retained without Base substitution; capture continues');
  control.fail=false;
  await page.evaluate(async()=>{feed.postMessage({type:'end',samples:320000});await c.call('resume');});
  await page.waitForFunction(()=>c.events.some(e=>e.type==='complete'));
  const snapshot=await page.evaluate(()=>c.call('snapshot'));assert.equal(snapshot.session.coveredEnd,320000);assert.equal(snapshot.results.length,3);
  assert.equal(control.loads.length,5);checks.push('resume drains exactly three windows; one warm model reused');
  await page.evaluate(async()=>{window.other=makeClient();window.lockError=await other.call('recover',{id:'retry'}).then(()=>null,e=>e.message);other.w.terminate();});
  assert.match(await page.evaluate(()=>lockError),/другой вкладке/);checks.push('concurrent writer blocked by Web Lock');
  await page.evaluate(async()=>{await c.call('archive',{blob:new Blob(['original-bytes'],{type:'audio/webm'})});c.w.terminate();});
  await page.waitForTimeout(100);
  await page.evaluate(async()=>{window.c=makeClient();await c.call('recover',{id:'retry'});});
  const recovered=await page.evaluate(()=>c.call('snapshot'));assert.equal(recovered.results.length,3);
  assert.equal(await page.evaluate(async()=>await (await c.call('original')).text()),'original-bytes');
  checks.push('worker crash/reopen preserves original bytes and committed results');
  await page.evaluate(async()=>{
    c.w.terminate();await new Promise(r=>setTimeout(r,100));await setup('unfinished');blocks(0,8);
  });
  await page.waitForFunction(()=>c.events.some(e=>e.type==='result'));
  await page.evaluate(()=>blocks(8,3));
  await page.waitForFunction(()=>c.events.some(e=>e.type==='status'&&e.session.capturedSamples===176000));
  await page.evaluate(async()=>{c.w.terminate();await new Promise(r=>setTimeout(r,100));window.c=makeClient();await c.call('recover',{id:'unfinished'});await c.call('resume');});
  await page.waitForFunction(()=>c.events.some(e=>e.type==='complete'));
  const final=await page.evaluate(()=>c.call('snapshot'));assert.equal(final.results.length,2);assert.equal(final.results[0].start,0);assert.equal(final.results[1].start,96000);assert.equal(final.session.coveredEnd,176000);
  checks.push('crash with unfinished tail reprocesses only missing window');
  await page.evaluate(async()=>{
    c.w.terminate();await new Promise(r=>setTimeout(r,100));const store=await import('./live-transcription-store.mjs');const db=await store.openStore();
    await new Promise((resolve,reject)=>{const tx=db.transaction('blocks','readwrite'),os=tx.objectStore('blocks'),req=os.get(['unfinished',0]);req.onsuccess=()=>{const block=req.result;block.samples[0]=.9;os.put(block);};tx.oncomplete=resolve;tx.onerror=reject;});db.close();
    window.c=makeClient();window.corruption=await c.call('recover',{id:'unfinished'}).then(()=>null,e=>e.message);c.w.terminate();
  });
  assert.match(await page.evaluate(()=>corruption),/checksum/);checks.push('corrupted PCM rejected by SHA-256 during recovery');
  await page.evaluate(async()=>{await setup('verification',{verifyRequested:true});blocks(0,10);feed.postMessage({type:'end',samples:160000});});
  await page.waitForFunction(()=>c.events.some(e=>e.type==='complete'));
  const verified=await page.evaluate(()=>c.call('snapshot'));
  assert.equal(verified.session.verified,true);assert.equal(verified.session.draftResults.length,2);assert.equal(verified.results.length,2);
  assert.equal(await page.evaluate(()=>c.events.filter(e=>e.type==='verification-started').length),1);
  checks.push('optional full second pass retains draft, commits final tail, runs only once');
  await page.evaluate(async()=>{c.w.terminate();await setup('gap-error',{paused:true});const a=new Float32Array(16000);feed.postMessage({type:'block',start:16000,buffer:a.buffer},[a.buffer]);});
  await page.waitForFunction(()=>c.events.some(e=>e.type==='storage-error'));
  const gap=await page.evaluate(()=>c.call('snapshot'));assert.equal(gap.session.capturedSamples,0);assert.match(gap.session.captureError,/gap/);
  checks.push('storage sequence failure does not advance saved checkpoint');
  control.inferenceDelay=600;
  const priorLoads=control.loads.length;
  await page.evaluate(async()=>{c.w.terminate();await setup('overload',{model:'onnx-community/whisper-large-v3-turbo'});blocks(0,20);});
  await page.waitForFunction(()=>c.events.some(e=>e.type==='status'&&e.session.capturedSamples===320000));
  const backlog=await page.evaluate(()=>c.call('snapshot'));
  assert.ok(backlog.session.coveredEnd<backlog.session.capturedSamples);
  await page.evaluate(()=>feed.postMessage({type:'end',samples:320000}));
  await page.waitForFunction(()=>c.events.some(e=>e.type==='complete'));
  assert.deepEqual(control.loads.slice(priorLoads).map(({modelId,device})=>[modelId,device]),[['onnx-community/whisper-large-v3-turbo','wasm']]);
  checks.push('slow inference grows the stored queue while one fixed Whisper candidate drains it');
  await mkdir(`${root}/test-results`,{recursive:true});await writeFile(`${root}/test-results/resilience.json`,JSON.stringify({checks,asr:'mocked'},null,2));console.log(JSON.stringify({checks,asr:'mocked'},null,2));
}finally{await browser?.close();server.close();}
