import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {serve,root} from './test-server.mjs';
const {server,url}=await serve({mock:true,port:8773});let browser;
try{
  browser=await chromium.launch({channel:process.env.CI?undefined:'chrome',headless:true});const page=await browser.newPage();await page.goto(url);
  const result=await page.evaluate(async()=>{
    const source=`
      import * as store from '${location.origin}/live-transcription-store.mjs';
      import {appendOriginal,originalFile,verifyOriginals,closeOriginalWriter} from '${location.origin}/live-transcription-archive.mjs';
      const checks=[];const ok=(v,m)=>{if(!v)throw new Error(m);};
      const rejects=async fn=>{try{await fn();}catch{return;}throw new Error('Expected rejection');};
      try{
        const db=await store.openStore();
        const create=id=>store.createSession(db,{id,createdAt:id==='integrity'?2:1,capturedSamples:0,coveredEnd:0,nextStart:0,captureEnded:false,profile:{chunk:8,overlap:2}});
        const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('speechlab-originals',{create:true});
        const mutate=async(id,fn)=>{closeOriginalWriter();const f=await dir.getFileHandle(id+'.audio',{create:true}),w=await f.createSyncAccessHandle();try{fn(w);w.flush();}finally{w.close();}};
        await create('integrity');await store.appendBlock(db,'integrity',0,new Float32Array(16000).fill(.1));await appendOriginal(db,'integrity',new Blob(['abc']));await appendOriginal(db,'integrity',new Blob(['def']));
        ok((await verifyOriginals(db,'integrity')).verifiedBytes===6,'hash coverage');
        ok(await (await originalFile(db,'integrity')).text()==='abcdef','original bytes');checks.push('All committed original blocks verified by SHA-256');
        const frozen=await store.readSnapshot(db,'integrity');
        const checkpoint={part:frozen.session.archives[0],chunks:frozen.archiveChunks};
        await mutate('integrity',w=>w.write(new TextEncoder().encode('UNCOMMITTED'),{at:6}));
        ok(await (await originalFile(db,'integrity')).text()==='abcdef','tail leaked');
        await appendOriginal(db,'integrity',new Blob(['ghi']));
        ok(await (await originalFile(db,'integrity')).text()==='abcdefghi','tail not truncated');checks.push('Uncommitted OPFS tail excluded and replaced at last checkpoint');
        ok(await (await originalFile(db,'integrity',0,checkpoint)).text()==='abcdef','frozen original must exclude newly committed suffix');
        await rejects(()=>originalFile(db,'integrity',0,{part:{...checkpoint.part,bytes:10},chunks:checkpoint.chunks}));
        await store.appendBlock(db,'integrity',16000,new Float32Array(16000).fill(.2));
        ok((await store.exportWav(db,'integrity',frozen.session.capturedSamples)).size===44+32000,'frozen PCM must exclude later commits');
        checks.push('Frozen original manifest and PCM boundary survive later commits');
        await mutate('integrity',w=>w.write(new Uint8Array([88]),{at:1}));
        await rejects(()=>originalFile(db,'integrity'));await rejects(()=>originalFile(db,'integrity',0,checkpoint));await rejects(()=>verifyOriginals(db,'integrity'));checks.push('Same-length original corruption rejected');
        await create('short');await appendOriginal(db,'short',new Blob(['abcdef']));await mutate('short',w=>w.truncate(2));
        await rejects(()=>appendOriginal(db,'short',new Blob(['ghi'])));ok((await store.getSession(db,'short')).originalBytes===6,'checkpoint advanced');checks.push('Truncated original cannot be extended with fabricated zero bytes');
        await create('missing');await appendOriginal(db,'missing',new Blob(['abc']));closeOriginalWriter();await dir.removeEntry('missing.audio');await rejects(()=>verifyOriginals(db,'missing'));
        await rejects(()=>appendOriginal(db,'missing',new Blob(['def'])));await rejects(()=>dir.getFileHandle('missing.audio'));checks.push('Missing confirmed original rejected without creating an empty replacement');
        await create('legacy');await store.updateSession(db,'legacy',{originalBytes:3});await mutate('legacy',w=>w.write(new TextEncoder().encode('old')));
        await appendOriginal(db,'legacy',new Blob(['new']));const legacy=await verifyOriginals(db,'legacy');
        ok(legacy.legacyBytes===3&&legacy.verifiedBytes===3,'legacy falsely verified');checks.push('Legacy bytes explicitly distinguished from hashed new bytes');
        await store.updateSession(db,'legacy',{originalBytes:7});await rejects(()=>verifyOriginals(db,'legacy'));await store.updateSession(db,'legacy',{originalBytes:6});checks.push('Archive part totals must match the session checkpoint');
        db.close();postMessage({checks});
      }catch(e){postMessage({error:e.message,stack:e.stack});}
    `;
    return new Promise((resolve,reject)=>{const blob=URL.createObjectURL(new Blob([source],{type:'text/javascript'})),w=new Worker(blob,{type:'module'});w.onmessage=({data})=>{w.terminate();URL.revokeObjectURL(blob);data.error?reject(new Error(data.error)):resolve(data);};w.onerror=e=>reject(new Error(e.message));});
  });
  const recovered=await page.evaluate(()=>new Promise((resolve,reject)=>{
    const w=new Worker('./live-transcription-session-worker.mjs',{type:'module'});
    w.onmessage=({data})=>{if(data.type==='response'){w.terminate();data.error?reject(new Error(data.error)):resolve(data.value);}};
    w.postMessage({type:'recover',id:'integrity',requestId:1});
  }));
  assert.equal(recovered.archiveIntegrity.status,'failed');assert.match(recovered.archiveError,/PCM/);
  result.checks.push('Recovery preserves PCM/text access but explicitly marks failed original integrity');
  const legacyPcm=await page.evaluate(async()=>{
    const store=await import('./live-transcription-store.mjs');
    const id=crypto.randomUUID(),db=await store.openStore();
    await store.createSession(db,{id,createdAt:0,backend:'opfs',capturedSamples:2,coveredEnd:0,nextStart:0});
    db.close();
    const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('speechlab-live-v2',{create:true});
    const file=await dir.getFileHandle(id+'.f32',{create:true});
    const writer=await file.createWritable();
    await writer.write(new Float32Array([0.25,0.5,0.75]));await writer.close();
    const w=new Worker('./live-transcription-session-worker.mjs',{type:'module'});
    const ch=new MessageChannel();let seq=0;
    function call(type,options={},transfer=[]){
      const requestId=++seq;
      return new Promise((resolve,reject)=>{
        function response({data}){
          if(data.requestId!==requestId)return;
          w.removeEventListener('message',response);
          data.error?reject(new Error(data.error)):resolve(data.value);
        }
        w.addEventListener('message',response);w.postMessage({type,requestId,...options},transfer);
      });
    }
    try{
      await call('recover',{id});
      await call('continue',{paused:true,port:ch.port2},[ch.port2]);
      await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(new Error('Continued PCM was not committed')),5000);
        ch.port1.onmessage=()=>{clearTimeout(timer);resolve();};
        const block=new Float32Array([-0.25]);ch.port1.postMessage({type:'block',start:2,buffer:block.buffer},[block.buffer]);
      });
      const bytes=await (await call('wav')).arrayBuffer();
      const wav=new DataView(bytes);
      return Array.from({length:(bytes.byteLength-44)/2},(_,i)=>wav.getInt16(44+2*i,true));
    }finally{w.terminate();ch.port1.close();}
  });
  assert.deepEqual(legacyPcm,[8192,16384,-8192]);
  result.checks.push('Earlier OPFS PCM checkpoint restores and continues into IndexedDB without including the unconfirmed tail');
  await page.reload();await page.waitForSelector('#liveRecoveryList button',{state:'attached'});
  await page.locator('.live-session-panel details').evaluate(e=>e.open=true);await page.locator('#liveRecoveryList button').first().click();
  await page.waitForFunction(()=>document.querySelector('#liveSessionStatus').textContent.includes('Исходное аудио не прошло проверку'));
  const downloads=[];page.on('download',d=>downloads.push(d.suggestedFilename()));
  // Chromium delivers download events asynchronously relative to DOM status.
  // Wait for both real files, then validate their contents; do not treat a
  // success notification as evidence that the fallback download completed.
  try{
    const [jsonDownload,wavDownload]=await Promise.all([
      page.waitForEvent('download',{predicate:d=>d.suggestedFilename().endsWith('.json'),timeout:15000}),
      page.waitForEvent('download',{predicate:d=>d.suggestedFilename().endsWith('-recognition-16k.wav'),timeout:15000}),
      (async()=>{await page.click('#liveSaveNow');await page.waitForFunction(()=>document.querySelector('#liveSessionStatus').textContent.includes('выгружено не полностью'));})()
    ]);
    assert.match(await page.locator('#liveSessionStatus').textContent(),/Отдельно выгружен PCM/);
    assert.equal(await jsonDownload.failure(),null);
    assert.equal(await wavDownload.failure(),null);
    const snapshot=JSON.parse(await readFile(await jsonDownload.path(),'utf8'));
    assert.equal(snapshot.session.id,'integrity');
    assert.equal(snapshot.session.capturedSamples,32000);
    assert.equal(snapshot.session.originalBytes,9);
    assert.equal(snapshot.archiveChunks.length,3);
    const wav=await readFile(await wavDownload.path());
    assert.equal(wav.length,44+32000*2);
    assert.equal(wav.toString('ascii',0,4),'RIFF');
    assert.equal(wav.toString('ascii',8,12),'WAVE');
    assert.equal(wav.readUInt32LE(24),16000);
    assert.equal(wav.readUInt16LE(22),1);
    assert.equal(wav.readUInt16LE(34),16);
    assert.equal(wav.toString('ascii',36,40),'data');
    assert.equal(wav.readUInt32LE(40),64000);
    assert.equal(wav.readInt16LE(44),3277);
    assert.equal(wav.readInt16LE(44+15999*2),3277);
    assert.equal(wav.readInt16LE(44+16000*2),6553);
    assert.equal(wav.readInt16LE(wav.length-2),6553);
    assert.equal(downloads.some(n=>/\.(webm|ogg|m4a)$/i.test(n)),false);
  }catch(e){
    console.error('PCM salvage diagnostic:',JSON.stringify({downloads,status:await page.locator('#liveSessionStatus').textContent()}));
    throw e;
  }
  result.checks.push('UI explicitly reports incomplete original export; downloaded JSON and exact PCM WAV contents verified');
  result.status='PASS';result.limitations='Real OPFS/IndexedDB, synthetic bytes and deliberate file corruption; not physical disk failure or OS power loss.';
  await mkdir(`${root}/test-results`,{recursive:true});await writeFile(`${root}/test-results/archive-integrity.json`,JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
}finally{await browser?.close();server.close();}
