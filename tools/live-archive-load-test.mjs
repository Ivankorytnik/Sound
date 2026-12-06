import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {serve,root} from './test-server.mjs';
const {server,url}=await serve({port:8775});let context;
try{
  // Use a regular disk-backed profile; Chromium's default test context is incognito.
  context=await chromium.launchPersistentContext('',{channel:process.env.CI?undefined:'chrome',headless:true});
  const page=context.pages()[0];await page.goto(url);
  page.on('console',m=>{if(m.text().startsWith('ARCHIVE'))console.log(m.text());});
  page.on('crash',()=>console.error('ARCHIVE page crashed'));
  const result=await page.evaluate(()=>new Promise((resolve,reject)=>{
    const code=`
      import * as store from '${location.origin}/live-transcription-store.mjs';
      import {appendOriginal,verifyOriginals} from '${location.origin}/live-transcription-archive.mjs';
      try{
        const db=await store.openStore(),id='archive-load',count=5400,bytesPerBlock=32768,begin=performance.now();
        await store.createSession(db,{id,capturedSamples:0,originalBytes:0});
        for(let i=0;i<count;i++){
          const bytes=crypto.getRandomValues(new Uint8Array(bytesPerBlock));
          await appendOriginal(db,id,new Blob([bytes],{type:'application/octet-stream'}));
          if((i+1)%300===0)postMessage({progress:i+1,seconds:(performance.now()-begin)/1000});
        }
        const writeSeconds=(performance.now()-begin)/1000,checkBegin=performance.now();
        const integrity=await verifyOriginals(db,id),session=await store.getSession(db,id);
        const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('speechlab-originals');
        const physicalFileBytes=(await (await dir.getFileHandle(id+'.audio')).getFile()).size;
        const result={status:'PASS',blocks:count,bytesPerBlock,equivalentAudioSeconds:count*2,confirmedBytes:session.originalBytes,physicalFileBytes,integrity,writeSeconds,verifySeconds:(performance.now()-checkBegin)/1000,profile:'regular disk-backed Chromium',limitations:'Accelerated 5400 random blocks representing 2-second archive intervals. Real OPFS file and checksums; not encoded audio, three hours wall time, video conference load or actual disk-full test.'};
        await store.deleteSession(db,id);await dir.removeEntry(id+'.audio');db.close();postMessage(result);
      }catch(e){postMessage({error:e.message});}
    `;
    const objectURL=URL.createObjectURL(new Blob([code],{type:'text/javascript'})),w=new Worker(objectURL,{type:'module'});
    const timer=setTimeout(()=>{w.terminate();URL.revokeObjectURL(objectURL);reject(new Error('Archive load timeout after 15 minutes; not a successful load test'));},900000);
    w.onmessage=({data})=>{if(data.progress){console.log('ARCHIVE '+JSON.stringify(data));return;}clearTimeout(timer);w.terminate();URL.revokeObjectURL(objectURL);data.error?reject(new Error(data.error)):resolve(data);};w.onerror=e=>{clearTimeout(timer);w.terminate();reject(new Error(e.message));};
  }));
  assert.equal(result.confirmedBytes,5400*32768);assert.equal(result.physicalFileBytes,result.confirmedBytes);assert.equal(result.integrity.verifiedBytes,result.confirmedBytes);
  await mkdir(`${root}/test-results`,{recursive:true});await writeFile(`${root}/test-results/archive-load.json`,JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
}finally{await context?.close();server.close();}
