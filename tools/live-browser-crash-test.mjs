// Isolated browser profile, synthetic PCM and mocked ASR. Never crashes a user browser.
import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {serve,root} from './test-server.mjs';
const {server,url,control}=await serve({mock:true,port:8772,archiveBarrier:true});
await mkdir(`${root}/test-results`,{recursive:true});
const profile=await mkdtemp(`${root}/test-results/crash-profile-`);
let context;
async function open(){
  context=await chromium.launchPersistentContext(profile,{channel:process.env.CI?undefined:'chrome',headless:true});
  const page=context.pages()[0];await page.goto(url);
  await page.evaluate(()=>{
    const w=new Worker('./live-transcription-session-worker.mjs',{type:'module'}),pending=new Map();let seq=0;
    window.client={events:[],call(type,data={},transfer=[]){return new Promise((resolve,reject)=>{
      const requestId=++seq;pending.set(requestId,{resolve,reject});w.postMessage({type,requestId,...data},transfer);
    });}};
    w.onmessage=({data})=>{if(data.type==='response'){const p=pending.get(data.requestId);pending.delete(data.requestId);data.error?p.reject(new Error(data.error)):p.resolve(data.value);}else client.events.push(data);};
  });return page;
}
try{
  let page=await open();
  await page.evaluate(async()=>{
    const ch=new MessageChannel();window.feed=ch.port1;
    await client.call('init',{session:{id:'browser-crash',createdAt:Date.now(),profile:{model:'onnx-community/whisper-base',chunk:8,overlap:2,vad:false,quality:'balanced',cleanup:'off',detailedTimestamps:true},device:'wasm',language:'russian',capturedSamples:0,coveredEnd:0,nextStart:0,captureEnded:false},port:ch.port2,paused:false},[ch.port2]);
    for(let i=0;i<8;i++){const a=new Float32Array(16000).fill(.1);feed.postMessage({type:'block',start:i*16000,buffer:a.buffer},[a.buffer]);}
  });
  await page.waitForFunction(()=>client.events.some(e=>e.type==='result'));
  await page.evaluate(async()=>{
    await client.call('pause');
    for(let i=8;i<11;i++){const a=new Float32Array(16000).fill(.2);feed.postMessage({type:'block',start:i*16000,buffer:a.buffer},[a.buffer]);}
    await client.call('archive',{blob:new Blob(['original-before-browser-crash'],{type:'audio/webm'})});
    await client.call('edit',{editor:{text:'Manual edit survives browser crash'}});
  });
  await page.waitForFunction(()=>client.events.some(e=>e.type==='status'&&e.session.capturedSamples===176000));
  const before=await page.evaluate(()=>client.call('snapshot'));
  assert.equal(before.results.length,1);
  // Hold metadata commit AFTER the OPFS append/flush. Kill the real browser in
  // that precise gap and prove the extra bytes never become confirmed audio.
  control.holdArchiveCommit=true;
  await page.evaluate(()=>{window.uncommitted=client.call('archive',{blob:new Blob(['UNCOMMITTED'])}).catch(()=>{});});
  const barrierDeadline=Date.now()+10000;
  while(!control.archiveCommitBlocked){if(Date.now()>barrierDeadline)throw new Error('Archive commit barrier not reached');await new Promise(r=>setTimeout(r,25));}
  const closed=new Promise(resolve=>context.once('close',resolve));
  const cdp=await context.newCDPSession(page);
  await cdp.send('Browser.crash').catch(()=>{});
  await Promise.race([closed,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Browser crash did not close context')),10000))]);
  context=null;
  control.holdArchiveCommit=false;
  page=await open();
  await page.evaluate(()=>client.call('recover',{id:'browser-crash'}));
  const after=await page.evaluate(()=>client.call('snapshot'));
  assert.equal(after.session.capturedSamples,176000);
  assert.deepEqual(after.results,before.results);
  assert.deepEqual(after.session.editor,before.session.editor);
  assert.equal(await page.evaluate(async()=>await (await client.call('original')).text()),'original-before-browser-crash');
  await page.evaluate(()=>client.call('archive',{blob:new Blob(['-resumed'])}));
  assert.equal(await page.evaluate(async()=>await (await client.call('original')).text()),'original-before-browser-crash-resumed');
  const calls=control.loads.length;
  await page.evaluate(()=>client.call('resume'));
  await page.waitForFunction(()=>client.events.some(e=>e.type==='complete'));
  const final=await page.evaluate(()=>client.call('snapshot'));
  assert.equal(final.session.coveredEnd,176000);
  assert.equal(final.results.length,2);
  assert.deepEqual(final.results[0],before.results[0]);
  assert.equal(control.loads.length,calls+1);
  const result={status:'PASS',checks:['Abrupt isolated browser crash and persistent-profile restart','Committed PCM, original bytes, results and manual edits preserved','Crash between OPFS flush and metadata commit excludes unconfirmed tail; next append replaces it','Only unfinished tail processed after restart'],capturedSamples:176000,completedWindows:final.results.length,limitations:'Synthetic 11-second PCM, mocked ASR, explicit barrier between OPFS flush and IndexedDB metadata commit. Not OS power loss, real recording or disk-full validation.'};
  await writeFile(`${root}/test-results/browser-crash.json`,JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
}finally{await context?.close();server.close();}
