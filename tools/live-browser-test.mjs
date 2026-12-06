import {chromium} from 'playwright';
import {createServer} from 'node:http';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {resolve,extname} from 'node:path';
import assert from 'node:assert/strict';
const root=resolve(import.meta.dirname,'..');
let quotaExhausted=false;
const server=createServer(async(req,res)=>{
  try{
    const pathname=new URL(req.url,'http://localhost').pathname;
    if(pathname==='/test-quota'){res.end(quotaExhausted?'full':'available');return;}
    if(pathname==='/transcription-engine.js'){
      res.setHeader('Content-Type','text/javascript');res.end(`self.onmessage=({data})=>setTimeout(()=>postMessage({type:'response',id:data.id,output:data.type==='load'?null:{text:'Проверяем запись встречи и сохранение результатов.',chunks:[{text:'Проверяем запись встречи и сохранение результатов.',timestamp:[0,new Float32Array(data.audioBuffer).length/16000]}]}}),30);`);return;
    }
    const path=resolve(root,'.'+decodeURIComponent(pathname==='/'?'/index.html':pathname));
    if(!path.startsWith(root))throw new Error('path');
    res.setHeader('Content-Type',({'.mjs':'text/javascript','.js':'text/javascript','.css':'text/css','.html':'text/html','.wav':'audio/wav'})[extname(path)]||'application/octet-stream');
    const body=await readFile(path);
    if(pathname==='/live-transcription-archive.mjs'){
      res.end(body.toString().replace('export async function appendOriginal(db,id,blob){',`export async function appendOriginal(db,id,blob){
        if(await (await fetch('/test-quota')).text()==='full')throw new DOMException('Test quota exhausted','QuotaExceededError');`));
    }else res.end(body);
  }catch{res.writeHead(404);res.end();}
});
await new Promise(r=>server.listen(8769,'127.0.0.1',r));
const checks=[],errors=[],network=[];
let browser;
try{
  browser=await chromium.launch({channel:process.env.CI?undefined:'chrome',headless:true,args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required']});
  const context=await browser.newContext({permissions:['microphone'],serviceWorkers:'block'});
  // The model and the quota error are controlled. Capture and storage APIs are real browser implementations.
  await context.route('**/transcription-engine.js*',route=>route.fulfill({contentType:'text/javascript',body:`
    self.onmessage=({data})=>setTimeout(()=>postMessage({type:'response',id:data.id,output:data.type==='load'?null:{text:'Проверяем запись встречи и сохранение результатов.',chunks:[{text:'Проверяем запись встречи и сохранение результатов.',timestamp:[0,new Float32Array(data.audioBuffer).length/16000]}]}}),30);
  `}));
  await context.route('https://**',route=>{network.push(route.request().url());return route.abort();});
  await context.addInitScript(()=>{window.showDirectoryPicker=async()=> (await navigator.storage.getDirectory()).getDirectoryHandle('qa-session-exports',{create:true});});
  const page=await context.newPage();page.on('pageerror',e=>errors.push(String(e)));
  await page.goto('http://127.0.0.1:8769');await page.waitForSelector('#liveProcessingMode');
  assert.equal(await page.locator('#liveProcessingMode').inputValue(),'parallel');checks.push('parallel default');
  await page.locator('#advancedSettings').evaluate(e=>e.open=true);
  await page.selectOption('#qualitySelect','noisy');
  await page.fill('#speakerName1','Контрольный спикер');
  await page.evaluate(()=>{
    navigator.mediaDevices.getUserMedia=async()=>{
      const ctx=new AudioContext(),osc=ctx.createOscillator(),dest=ctx.createMediaStreamDestination();
      osc.frequency.value=220;osc.connect(dest);osc.start();await ctx.resume();window.testAudio=ctx;return dest.stream;
    };
  });
  await page.click('#startDictaphoneBtn');
  await page.waitForFunction(()=>document.querySelector('#dictaphoneStatusText').textContent==='ИДЁТ ЗАПИСЬ');
  try{await page.waitForFunction(()=>document.querySelector('#transcript').value.includes('Проверяем'),{},{timeout:35000});}
  catch(e){console.log(await page.locator('#liveSessionStatus').textContent(),errors,network,await page.evaluate(async()=>{const s=await import('./live-transcription-store.mjs');return s.listSessions(await s.openStore());}));throw e;}
  assert.equal(await page.locator('#stopDictaphoneBtn').isVisible(),true);checks.push('text arrives before stop with real capture');
  // Delay the JSON save while the live writer advances. The exported original
  // must still match the old JSON length and its per-block SHA-256 manifest.
  await page.waitForFunction(()=>!!window.SpeechLabFiles?.save);
  await page.evaluate(()=>{
    const files=window.SpeechLabFiles;window.exportProbe={files};
    window.SpeechLabFiles={...files,save:async blob=>{
      const p=window.exportProbe;
      if(blob.type==='application/json'){
        p.snapshot=JSON.parse(await blob.text());
        await new Promise(resolve=>{p.release=resolve;});
      }else{
        const part=p.snapshot.session.archives[0];
        const valid=await Promise.all(p.snapshot.archiveChunks.map(async chunk=>{
          const bytes=await blob.slice(chunk.offset,chunk.offset+chunk.size).arrayBuffer();
          const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))).map(v=>v.toString(16).padStart(2,'0')).join('');
          return hash===chunk.hash;
        }));
        p.audio={size:blob.size,expected:part.bytes,valid:valid.length>0&&valid.every(Boolean)};
      }
      return true;
    }};
  });
  await page.click('#liveSaveNow');
  await page.waitForFunction(()=>!!window.exportProbe.release);
  await page.waitForFunction(async()=>{
    const store=await import('./live-transcription-store.mjs'),db=await store.openStore();
    const frozen=window.exportProbe.snapshot.session;
    try{const current=await store.getSession(db,frozen.id);return current.originalBytes>frozen.originalBytes&&current.capturedSamples>frozen.capturedSamples;}finally{db.close();}
  });
  await page.evaluate(()=>window.exportProbe.release());
  await page.waitForFunction(()=>!!window.exportProbe.audio);
  const exported=await page.evaluate(()=>{window.SpeechLabFiles=window.exportProbe.files;return window.exportProbe.audio;});
  assert.equal(exported.size,exported.expected);assert.equal(exported.valid,true);
  assert.equal(await page.locator('#stopDictaphoneBtn').isVisible(),true);
  checks.push('SL2-QA-02: live export matches frozen JSON bytes and hashes while recording continues');
  assert.equal(await page.locator('#meetingSummaryBtn').isDisabled(),true);checks.push('summary blocked for preliminary text');
  await page.click('#segmentsViewBtn');
  await page.locator('.segment-speaker').first().selectOption('Контрольный спикер');
  await page.click('#textViewBtn');
  assert.match(await page.locator('#transcript').inputValue(),/^Контрольный спикер:/);
  const second=await context.newPage();
  try{
    await second.goto('http://127.0.0.1:8769');
    await second.waitForSelector('#liveRecoveryList button',{state:'attached'});
    await second.locator('.live-session-panel details').evaluate(e=>e.open=true);
    await second.locator('#liveRecoveryList button').first().click();
    await second.waitForFunction(()=>document.querySelector('#liveSessionStatus').textContent.includes('открыта в другой вкладке'));
    assert.equal(await page.locator('#stopDictaphoneBtn').isVisible(),true);
    checks.push('second browser tab cannot open the writer of an active session');
  }finally{await second.close();}
  await page.locator('#transcript').fill('ПРАВКА '+await page.locator('#transcript').inputValue());
  await page.click('#liveRecognitionPause');
  await page.waitForFunction(()=>document.querySelector('#liveRecognitionPause').textContent.includes('Продолжить'));
  const before=await page.locator('#liveSessionStatus').textContent();await page.waitForTimeout(2100);
  assert.notEqual(await page.locator('#liveSessionStatus').textContent(),before);checks.push('ASR pause does not stop capture/checkpoints');
  await page.click('#liveRecordPause');await page.waitForTimeout(200);await page.click('#liveRecordPause');
  await page.waitForTimeout(1100);await page.click('#stopDictaphoneBtn');
  await page.waitForFunction(()=>document.querySelector('#dictaphoneStatusText').textContent==='ЗАПИСЬ ГОТОВА');
  assert.equal(await page.locator('#audioPreview').isVisible(),true);checks.push('pause/resume + stop preserves original audio');
  await page.click('#liveRecognitionPause');
  await page.waitForFunction(()=>document.body.dataset.liveIncomplete==='false');
  assert.equal(await page.locator('#meetingSummaryBtn').isEnabled(),true);checks.push('queue drains; summary available only after completion');
  const task='Иван подготовит контрольный отчёт к пятнице.';
  await page.locator('#transcript').fill(`${await page.locator('#transcript').inputValue()} ${task}`);
  await page.click('#meetingSummaryBtn');
  assert.equal(await page.locator('#meetingReport').isVisible(),true);
  const tasks=await page.locator('#meetingTaskList .meeting-task input').evaluateAll(fields=>fields.map(field=>field.value));
  assert.ok(tasks.some(text=>text.includes(task)));checks.push('local summary and tasks use the final edited transcript');
  const session=await page.evaluate(async()=>{const s=await import('./live-transcription-store.mjs');const db=await s.openStore();const rows=await s.listSessions(db);db.close();return rows[0];});
  assert.ok(session.originalBytes>0);assert.equal(session.coveredEnd,session.capturedSamples);checks.push('PCM and original archive checkpoints committed');
  assert.ok(session.editor.text.startsWith('ПРАВКА'));
  await page.reload();await page.waitForSelector('#liveRecoveryList button',{state:'attached'});await page.locator('.live-session-panel details').evaluate(e=>e.open=true);
  await page.locator('#liveRecoveryList button').first().click();
  await page.waitForFunction(()=>document.querySelector('#transcript').value.includes('Проверяем'));
  checks.push('reload restores persisted transcript and audio');
  await page.waitForFunction(()=>document.querySelector('#transcript').value.startsWith('ПРАВКА'));checks.push('manual edits survive reload with subsequent machine text');
  await page.click('#segmentsViewBtn');
  assert.equal(await page.locator('.segment-speaker').first().inputValue(),'Контрольный спикер');
  await page.click('#textViewBtn');
  await page.evaluate(()=>{
    navigator.mediaDevices.getUserMedia=async()=>{const ctx=new AudioContext(),osc=ctx.createOscillator(),dest=ctx.createMediaStreamDestination();osc.connect(dest);osc.start();await ctx.resume();window.testAudio=ctx;return dest.stream;};
  });
  await page.click('#liveContinueCapture');
  await page.waitForFunction(()=>document.querySelector('#dictaphoneStatusText').textContent==='ИДЁТ ЗАПИСЬ');
  await page.waitForTimeout(2200);await page.click('#stopDictaphoneBtn');
  await page.waitForFunction(()=>document.querySelector('#dictaphoneStatusText').textContent==='ЗАПИСЬ ГОТОВА'&&document.body.dataset.liveIncomplete==='false');
  const continued=await page.evaluate(async()=>{const s=await import('./live-transcription-store.mjs');return (await s.listSessions(await s.openStore()))[0];});
  assert.equal(continued.id,session.id);assert.equal(continued.archives.length,2);assert.ok(continued.capturedSamples>session.capturedSamples);assert.equal(continued.coveredEnd,continued.capturedSamples);
  checks.push('continued capture after reload retains session, old results and separate original audio parts');
  await page.click('#segmentsViewBtn');
  assert.equal(await page.locator('.segment-speaker').first().inputValue(),'Контрольный спикер');
  await page.click('#textViewBtn');
  assert.match(await page.locator('#transcript').inputValue(),/^ПРАВКА Контрольный спикер:/);
  checks.push('manual speaker assignment and edited text survive streaming, reload and continuation');
  const snapshotOf=id=>page.evaluate(async id=>{const s=await import('./live-transcription-store.mjs'),db=await s.openStore();try{return await s.readSnapshot(db,id);}finally{db.close();}},id);
  const sessionList=()=>page.evaluate(async()=>{const s=await import('./live-transcription-store.mjs'),db=await s.openStore();try{return await s.listSessions(db);}finally{db.close();}});
  const stable=({session:s,results,archiveChunks})=>({id:s.id,source:s.source,capturedSamples:s.capturedSamples,coveredEnd:s.coveredEnd,archives:s.archives,editor:s.editor,results,archiveChunks});
  const beforeDenied=await snapshotOf(continued.id);
  await page.evaluate(()=>{window.allowedMic=navigator.mediaDevices.getUserMedia;navigator.mediaDevices.getUserMedia=async()=>{throw new DOMException('Denied in test','NotAllowedError');};});
  await page.click('#liveContinueCapture');
  await page.waitForFunction(()=>document.querySelector('#dictaphoneStatusText').textContent==='МИКРОФОН НЕДОСТУПЕН'&&!document.querySelector('#startDictaphoneBtn').disabled);
  await page.evaluate(()=>{navigator.mediaDevices.getUserMedia=window.allowedMic;});
  await page.click('#startDictaphoneBtn');
  await page.waitForFunction(()=>document.querySelector('#dictaphoneStatusText').textContent==='ИДЁТ ЗАПИСЬ');
  await page.waitForTimeout(2200);await page.click('#stopDictaphoneBtn');
  await page.waitForFunction(()=>document.querySelector('#dictaphoneStatusText').textContent==='ЗАПИСЬ ГОТОВА'&&document.body.dataset.liveIncomplete==='false');
  const afterDenied=await sessionList();assert.equal(afterDenied.length,2);
  assert.deepEqual(stable(await snapshotOf(continued.id)),stable(beforeDenied));
  checks.push('SL2-QA-01: denied microphone continuation cannot attach a later ordinary recording to the old session');
  // Exercise the other source branch with a synthetic display stream and a
  // controlled browser cancellation, without accessing any real meeting.
  await page.click('#liveModeBtn');await page.uncheck('#micToggle');
  await page.evaluate(()=>{
    window.allowedDisplay=async()=>{
      const ctx=new AudioContext(),osc=ctx.createOscillator(),dest=ctx.createMediaStreamDestination();
      osc.connect(dest);osc.start();await ctx.resume();window.testDisplayAudio=ctx;
      const canvas=document.createElement('canvas');canvas.width=32;canvas.height=32;
      canvas.getContext('2d').fillRect(0,0,32,32);window.testDisplayCanvas=canvas;
      return new MediaStream([...canvas.captureStream(5).getVideoTracks(),...dest.stream.getAudioTracks()]);
    };
    navigator.mediaDevices.getDisplayMedia=window.allowedDisplay;
  });
  await page.click('#startCaptureBtn');await page.waitForFunction(()=>document.querySelector('#captureStatusText').textContent==='ИДЁТ ЗАПИСЬ');
  await page.waitForTimeout(2200);await page.click('#stopCaptureBtn');
  await page.waitForFunction(()=>document.querySelector('#captureStatusText').textContent==='ЗАПИСЬ ГОТОВА'&&document.body.dataset.liveIncomplete==='false');
  const meeting=(await sessionList()).find(s=>s.source==='live');assert.ok(meeting);
  const beforeCancelled=await snapshotOf(meeting.id);
  await page.evaluate(()=>{navigator.mediaDevices.getDisplayMedia=async()=>{throw new DOMException('Cancelled in test','AbortError');};});
  await page.click('#liveContinueCapture');
  await page.waitForFunction(()=>document.querySelector('#captureStatusText').textContent==='ВЫБОР ПРЕРВАН'&&!document.querySelector('#startCaptureBtn').disabled);
  await page.evaluate(()=>{navigator.mediaDevices.getDisplayMedia=window.allowedDisplay;});
  await page.click('#startCaptureBtn');await page.waitForFunction(()=>document.querySelector('#captureStatusText').textContent==='ИДЁТ ЗАПИСЬ');
  await page.waitForTimeout(2200);await page.click('#stopCaptureBtn');
  await page.waitForFunction(()=>document.querySelector('#captureStatusText').textContent==='ЗАПИСЬ ГОТОВА'&&document.body.dataset.liveIncomplete==='false');
  assert.equal((await sessionList()).length,4);
  assert.deepEqual(stable(await snapshotOf(meeting.id)),stable(beforeCancelled));
  checks.push('SL2-QA-01: cancelled display continuation cannot attach the next ordinary meeting to the old session');
  // Real browser filesystem handles, backed by an isolated test OPFS root.
  const chooseFolder=async()=>{
    // The folder picker is inside collapsed advanced settings in the compact UI.
    await page.waitForSelector('#advancedSettings',{state:'attached'});
    if(!await page.locator('#advancedSettings').evaluate(e=>e.open))await page.locator('#advancedSettings > summary').click();
    await page.waitForSelector('#chooseSaveFolderBtn',{state:'visible'});
    await page.locator('#chooseSaveFolderBtn').click();
    await page.waitForFunction(()=>document.querySelector('#chooseSaveFolderBtn').textContent.includes('СМЕНИТЬ'));
  };
  const exportFiles=async id=>page.evaluate(async id=>{
    const root=await (await navigator.storage.getDirectory()).getDirectoryHandle('qa-session-exports');
    for await(const [name,dir] of root.entries()){
      if(dir.kind!=='directory')continue;
      let marker;try{marker=JSON.parse(await (await (await dir.getFileHandle('.speechlab-session.json')).getFile()).text());}catch{continue;}
      if(marker.sessionId!==id)continue;
      const files=[];
      for await(const [filename,handle] of dir.entries()){
        if(handle.kind!=='file')continue;
        const blob=await handle.getFile(),bytes=await blob.arrayBuffer();
        const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))).map(v=>v.toString(16).padStart(2,'0')).join('');
        files.push({name:filename,size:blob.size,hash,text:filename.endsWith('.txt')?await blob.text():null});
      }
      return {name,files:files.sort((a,b)=>a.name.localeCompare(b.name))};
    }
    return null;
  },id);
  // The newest meeting is finished. Choosing a folder triggers its automatic export.
  const last=(await sessionList()).sort((a,b)=>b.createdAt-a.createdAt)[0];
  await chooseFolder();
  await page.waitForFunction(()=>document.querySelector('#saveFolderStatus').textContent.includes('Сохранены все части'));
  const lastExport=await exportFiles(last.id);assert.ok(lastExport.files.some(f=>f.name.endsWith('.txt')));
  // New active recording must never export into the old meeting folder.
  const knownIds=new Set((await sessionList()).map(s=>s.id));
  await page.click('#dictaphoneModeBtn');
  // Use a fresh deterministic live stream, not the previously stopped stream.
  await page.evaluate(()=>{navigator.mediaDevices.getUserMedia=async()=>{const ctx=new AudioContext(),osc=ctx.createOscillator(),dest=ctx.createMediaStreamDestination();osc.connect(dest);osc.start();await ctx.resume();window.testAudio=ctx;return dest.stream;};});
  await page.click('#startDictaphoneBtn');
  await page.waitForFunction(()=>document.querySelector('#dictaphoneStatusText').textContent==='ИДЁТ ЗАПИСЬ');
  let activeId;
  // Explicitly await the IndexedDB query on each poll. An async predicate's
  // truthy promise is not evidence that the stored session exists.
  const activeDeadline=Date.now()+15000;
  while(Date.now()<activeDeadline){
    const rows=await sessionList();const row=rows.find(s=>!knownIds.has(s.id));
    if(row?.captureEnded)throw new Error('New capture ended before archive commit: '+JSON.stringify({id:row.id,captureError:row.captureError,archiveError:row.archiveError,status:await page.locator('#liveSessionStatus').textContent()}));
    if(row&&row.originalBytes>0&&!row.captureEnded){activeId=row.id;break;}
    await new Promise(resolve=>setTimeout(resolve,200));
  }
  assert.ok(activeId,'Expected a new active session with confirmed original bytes; '+await page.locator('#liveSessionStatus').textContent());
  assert.equal(await page.locator('#stopDictaphoneBtn').isVisible(),true);
  await page.click('#liveSaveNow');
  await page.waitForFunction(()=>document.querySelector('#saveFolderStatus').textContent.includes('_audio_part_1'));
  const activeExport=await exportFiles(activeId);assert.ok(activeExport);assert.notEqual(activeExport.name,lastExport.name);
  assert.deepEqual(await exportFiles(last.id),lastExport);
  await page.click('#stopDictaphoneBtn');
  await page.waitForFunction(()=>document.querySelector('#dictaphoneStatusText').textContent==='ЗАПИСЬ ГОТОВА'&&document.body.dataset.liveIncomplete==='false'&&document.querySelector('#saveFolderStatus').textContent.includes('Сохранены все части'));
  checks.push('SL2-QA-03: active export uses the new session folder and leaves old meeting unchanged');
  // Recover the previously continued meeting with two parts, then select the same
  // folder again. A repeated recovery must find its marker and not duplicate audio.
  await page.reload();await page.waitForSelector('#liveRecoveryList button',{state:'attached'});
  await page.locator('.live-session-panel details').evaluate(e=>e.open=true);
  // List is sorted by createdAt descending; original continued session is oldest.
  await page.locator('#liveRecoveryList button').last().click();
  await page.waitForFunction(()=>document.body.dataset.liveIncomplete==='false'&&document.querySelector('#liveContinueCapture').disabled===false);
  await chooseFolder();
  await page.waitForFunction(()=>document.querySelector('#saveFolderStatus').textContent.includes('Сохранены все части аудио (2)'));
  const firstExport=await exportFiles(continued.id);assert.ok(firstExport);
  const audioFiles=firstExport.files.filter(f=>/_audio_part_\d+\.(webm|ogg|m4a)$/.test(f.name));assert.equal(audioFiles.length,2);
  for(const part of continued.archives){const file=audioFiles.find(f=>f.name.includes('_audio_part_'+(part.index+1)+'.'));assert.equal(file?.size,part.bytes);}
  assert.ok(firstExport.files.some(f=>f.name.endsWith('.txt')&&f.text.startsWith('ПРАВКА')));
  await page.reload();await page.waitForSelector('#liveRecoveryList button',{state:'attached'});await page.locator('.live-session-panel details').evaluate(e=>e.open=true);await page.locator('#liveRecoveryList button').last().click();
  await page.waitForFunction(()=>document.body.dataset.liveIncomplete==='false'&&document.querySelector('#liveContinueCapture').disabled===false);
  await chooseFolder();await page.waitForFunction(()=>document.querySelector('#saveFolderStatus').textContent.includes('Сохранены все части аудио (2)'));
  const repeated=await exportFiles(continued.id);assert.equal(repeated.name,firstExport.name);
  assert.deepEqual(repeated.files.filter(f=>/_audio_part_\d+.*\.(webm|ogg|m4a)$/.test(f.name)),audioFiles);
  checks.push('SL2-QA-03: all original parts and final text saved after recovery; repeated export reuses session folder and exact audio files');
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));checks.push('390px layout has no horizontal overflow');
  await mkdir(resolve(root,'test-results'),{recursive:true});await page.screenshot({path:resolve(root,'test-results/live-mobile.png'),fullPage:true});
  await page.goto('http://127.0.0.1:8769/?live=0');await page.waitForSelector('#liveProcessingMode');
  assert.equal(await page.locator('#liveProcessingMode').inputValue(),'legacy');checks.push('rollback query selects original mode');
  await page.click('#fileModeBtn');await page.locator('#fileInput').setInputFiles(resolve(root,'fixtures/live-en-sample.wav'));
  assert.equal(await page.locator('#transcribeBtn').isEnabled(),true);checks.push('existing file upload regression');
  await page.goto('http://127.0.0.1:8769');await page.waitForSelector('#liveProcessingMode');
  await page.selectOption('#liveProcessingMode','record');
  await page.click('#startDictaphoneBtn');
  const quotaDeadline=Date.now()+15000;let quotaReady=false;
  while(Date.now()<quotaDeadline){if((await sessionList()).some(s=>!s.captureEnded&&s.originalBytes>0)){quotaReady=true;break;}await new Promise(resolve=>setTimeout(resolve,200));}
  assert.ok(quotaReady,'Quota scenario needs a confirmed active archive before fault injection');
  quotaExhausted=true;
  await page.waitForFunction(()=>document.querySelector('#liveSessionStatus').textContent.includes('Недостаточно места в локальном хранилище'));
  await page.waitForFunction(()=>document.querySelector('#stopDictaphoneBtn').classList.contains('hidden'));
  checks.push('injected quota exhaustion raises a visible storage warning and ends capture');
  assert.deepEqual(errors,[]);assert.deepEqual(network,[]);checks.push('no page errors or external requests in mocked integration');
  console.log(JSON.stringify({checks,errors,network,asr:'MOCKED; no WER/performance claim'},null,2));
  await writeFile(resolve(root,'test-results/browser.json'),JSON.stringify({checks,errors,network},null,2));
}finally{await browser?.close();server.close();}
