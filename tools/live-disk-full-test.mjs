// Linux CI only: an isolated 2 GiB mounted filesystem, never the host/user disk.
import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {openSync,writeSync,fsyncSync,closeSync} from 'node:fs';
import {realpath,stat,statfs,mkdir,unlink,writeFile} from 'node:fs/promises';
import {join,basename} from 'node:path';
import {serve,root} from './test-server.mjs';
assert.equal(process.platform,'linux');assert.equal(process.env.CI,'true');
const disk=await realpath(process.env.SPEECHLAB_DISK_TEST_ROOT||'/nonexistent');
assert.equal(basename(disk),'speechlab-disk-full');
assert.notEqual((await stat(disk)).dev,(await stat(root)).dev,'must be a separate filesystem');
const capacity=await statfs(disk);
assert.ok(capacity.blocks*capacity.bsize>=1024**3&&capacity.blocks*capacity.bsize<=2.2*1024**3,'bounded test disk required');
const filler=join(disk,'test-filler.bin'),profile=join(disk,'browser-profile');
const {server,url}=await serve({port:8778});let context;
async function open(){
  context=await chromium.launchPersistentContext(profile,{headless:true,args:['--disk-cache-size=1','--media-cache-size=1']});
  const page=context.pages()[0];
  const cdp=await context.newCDPSession(page);
  await cdp.send('Browser.setPermission',{permission:{name:'persistent-storage'},setting:'granted',origin:url});
  await page.goto(url+'/?offline=0');
  assert.equal(await page.evaluate(()=>navigator.storage.persist()),true,'persistent origin must survive browser quota eviction');
  await page.evaluate(()=>{
    const source=`
      import * as store from '${location.origin}/live-transcription-store.mjs';
      import {appendOriginal,verifyOriginals,closeOriginalWriter} from '${location.origin}/live-transcription-archive.mjs';
      let db;const id='disk-full';
      onmessage=async({data})=>{try{
        db ||= await store.openStore();
        if(data==='init'){
          await store.createSession(db,{id,capturedSamples:0,coveredEnd:0,nextStart:0,editor:'synthetic saved edit'});
          await store.appendBlock(db,id,0,new Float32Array(16000).fill(.125));
        }
        if(data==='init'||data==='append')await appendOriginal(db,id,new Blob([new Uint8Array(65536).fill(37)]));
        closeOriginalWriter();
        const session=await store.getSession(db,id),integrity=await verifyOriginals(db,id),pcm=await store.readWindow(db,id,0,16000);
        postMessage({originalBytes:session.originalBytes,capturedSamples:session.capturedSamples,editor:session.editor,verifiedBytes:integrity.verifiedBytes,pcmIntact:pcm.every(x=>x===.125)});
      }catch(e){postMessage({error:e.name+': '+e.message});}};
    `;
    const worker=new Worker(URL.createObjectURL(new Blob([source],{type:'text/javascript'})),{type:'module'});
    window.diskCall=command=>new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('Disk operation timeout')),30000);
      worker.onmessage=({data})=>{clearTimeout(timer);data.error?reject(new Error(data.error)):resolve(data);};
      worker.onerror=e=>{clearTimeout(timer);reject(new Error(e.message));};worker.postMessage(command);
    });
  });return page;
}
const result={status:'FAILED',scope:'Real ENOSPC on isolated Linux ext4 volume; persistent origin and synthetic bytes, no ASR or hardware/power-loss claim'};
try{
  let page=await open();const before=await page.evaluate(()=>diskCall('init'));
  assert.equal(before.originalBytes,65536);assert.equal(before.pcmIntact,true);
  let bytes=0,full=false;const fd=openSync(filler,'wx'),block=Buffer.alloc(1048576,91);
  try{
    while(bytes<2.2*1024**3){try{bytes+=writeSync(fd,block);}catch(e){if(e.code!=='ENOSPC')throw e;full=true;break;}}
    try{fsyncSync(fd);}catch(e){if(e.code!=='ENOSPC')throw e;full=true;}
  }finally{closeSync(fd);}
  assert.equal(full,true,'must reach real filesystem ENOSPC');
  const atFull=await statfs(disk);result.fillerBytes=bytes;result.freeBytesAtFailure=atFull.bavail*atFull.bsize;
  assert.ok(result.freeBytesAtFailure<65536,'the disk must lack room for the archive block');
  let failure;try{await page.evaluate(()=>diskCall('append'));}catch(e){failure=e.message;}
  assert.ok(failure,'archive append must not report success on a full disk');
  result.failureObserved=failure;
  await unlink(filler); // Only our fixed-name filler on the verified isolated mount.
  await context.close();context=null;page=await open();
  const recovered=await page.evaluate(()=>diskCall('check'));
  assert.deepEqual(recovered,before,'confirmed original, PCM and edit must survive');
  const resumed=await page.evaluate(()=>diskCall('append'));
  assert.equal(resumed.originalBytes,131072);assert.equal(resumed.verifiedBytes,131072);assert.equal(resumed.pcmIntact,true);
  result.status='PASS';result.checks=['Actual filesystem full','Append rejects instead of committing unavailable bytes','Browser restart preserves confirmed original SHA-256, PCM and edit','Appending succeeds after releasing space'];
}catch(error){result.failureReason=error.message;throw error;}finally{
  await unlink(filler).catch(error=>{if(error.code!=='ENOENT')throw error;});
  await context?.close();server.close();
  await mkdir(`${root}/test-results`,{recursive:true});
  await writeFile(`${root}/test-results/disk-full.json`,JSON.stringify(result,null,2));
  console.log(JSON.stringify(result,null,2));
}
