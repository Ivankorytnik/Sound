import * as store from './live-transcription-store.mjs';
import {nextWindow,mergeWindow,mergeHistory} from './live-transcription-core.mjs';
import {appendOriginal,originalFile,verifyOriginals,closeOriginalWriter} from './live-transcription-archive.mjs';
let db,id,port,recognizer,pending,paused=false,pumping=false,failed=false;
let writes=Promise.resolve(),originalWrites=Promise.resolve(),captureFailure=null;
let archiveFailure=null;
let releaseLock;
let idle=Promise.resolve(),resolveIdle;
let warming=null;
const send=(type,data={})=>postMessage({type,...data});
const errorText=e=>e?.name==='QuotaExceededError'?'Недостаточно места в локальном хранилище.':String(e?.message||e);
async function status(){
  const session=await store.getSession(db,id);
  send('status',{session,paused});return session;
}
function kill(){recognizer?.terminate();recognizer=null;pending?.reject(new Error('Whisper Worker перезапущен'));pending=null;}
function infer(audio,s,prepareOnly=false){
  if(!recognizer){
    recognizer=new Worker(new URL('./transcription-worker.js',import.meta.url),{type:'module'});
    recognizer.onmessage=({data})=>{
      if(!pending||data.jobId!==pending.jobId)return;
      if(data.type==='result'){const p=pending;pending=null;p.resolve(data.output);}
      else if(data.type==='error'){const p=pending;pending=null;p.reject(new Error(data.message));}
      else send('engine-event',{event:data});
    };
    recognizer.onerror=e=>{e.preventDefault();pending?.reject(new Error(e.message));pending=null;};
    recognizer.onmessageerror=()=>{pending?.reject(new Error('Whisper message error'));pending=null;};
  }
  const p=s.profile,jobId=crypto.randomUUID();
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{if(pending?.jobId===jobId)kill();},21*60*1000);
    pending={jobId,resolve:value=>{clearTimeout(timer);resolve(value);},reject:e=>{clearTimeout(timer);reject(e);}};
    recognizer.postMessage({type:'transcribe',live:true,prepareOnly,jobId,audioBuffer:audio.buffer,
      modelId:p.model,preferredDevice:s.device,language:s.language,quality:p.quality,
      chunkSeconds:p.chunk,overlapSeconds:p.overlap,useVad:p.vad,
      vadThreshold:p.quality==='noisy'?0.0055:0.0035,
      detailedTimestamps:p.detailedTimestamps,cleanup:p.cleanup},[audio.buffer]);
  });
}
function warm(s){
  if(warming||recognizer)return;
  warming=infer(new Float32Array(1),s,true).catch(e=>{kill();send('recognition-error',{message:errorText(e)});}).finally(()=>{warming=null;});
}
async function pump(){
  if(pumping||paused||failed||!id)return;
  pumping=true;
  idle=new Promise(resolve=>{resolveIdle=resolve;});
  try{
    if(warming)await warming;
    while(!paused&&!failed){
      let s=await store.getSession(db,id),w=nextWindow(s);
      if(!w){
        if(s.captureEnded){
          if(s.verifyRequested&&!s.verifying&&!s.verified){
            await store.beginVerification(db,id);send('verification-started');await status();continue;
          }
          await store.updateSession(db,id,{complete:true,job:null,verified:!!s.verifying||!!s.verified,verifying:false});await status();send('complete');kill();
        }
        break;
      }
      let output,elapsed;
      // Initial attempt plus three retries; every retry uses exactly the same profile/backend.
      let attempts=s.job?.start===w.start?s.job.attempts:0;
      while(attempts<4&&!paused){
        attempts++;
        await store.updateSession(db,id,{job:{...w,attempts,state:'running'},complete:false});
        try{
          const audio=await store.readWindow(db,id,w.start,w.end),begin=performance.now();
          output=await infer(audio,s);elapsed=(performance.now()-begin)/1000;break;
        }catch(e){
          kill();await store.updateSession(db,id,{job:{...w,attempts,state:'error',error:errorText(e)}});
          send('recognition-error',{message:errorText(e),attempts});
        }
      }
      if(!output){paused=true;await status();break;}
      const rows=await store.listResults(db,id),previous=rows.at(-1);
      const offset=w.start/16000;
      const result=mergeWindow(previous,{...w,text:output.text,
        chunks:output.chunks.map(c=>({...c,timestamp:c.timestamp.map(t=>t+offset)})),
        precision:s.profile.detailedTimestamps?'segment':'window',meta:output.meta,
        seconds:elapsed,rtf:elapsed/((w.end-w.start)/16000)},mergeHistory(rows));
      await store.commitResult(db,id,w,result);
      await store.updateSession(db,id,{job:null});
      send('result',{result});await status();
    }
  }catch(e){paused=true;await store.updateSession(db,id,{lastError:errorText(e)});send('recognition-error',{message:errorText(e)});}
  finally{pumping=false;resolveIdle?.();}
}
function enqueue(data){
  writes=writes.then(async()=>{
    if(captureFailure)return;
    if(data.type==='block'){await store.appendBlock(db,id,data.start,new Float32Array(data.buffer));port.postMessage({type:'ack'});}
    if(data.type==='backpressure')throw new Error('Хранилище отстаёт на 10 секунд. Запись остановлена; сохранённые данные доступны.');
    if(data.type==='end'){
      const s=await store.getSession(db,id);
      if(s.capturedSamples!==data.samples)throw new Error('Захват завершился с пропуском PCM.');
      await store.updateSession(db,id,{captureEnded:true});send('capture-ended');
    }
    await status();void pump();
  }).catch(async e=>{captureFailure=e;await store.updateSession(db,id,{captureError:errorText(e)}).catch(()=>{});send('storage-error',{message:errorText(e)});});
}
async function lock(sessionId){
  if(!navigator.locks)throw new Error('Для защиты сессии нужен Web Locks API.');
  await new Promise((resolve,reject)=>{
    navigator.locks.request(`speechlab-${sessionId}`,{ifAvailable:true},async held=>{
      if(!held){reject(new Error('Сессия открыта в другой вкладке.'));return;}
      await new Promise(done=>{releaseLock=done;resolve();});
    }).catch(reject);
  });
}
async function command(m){
  db ||= await store.openStore();
  if(m.type==='list')return store.listSessions(db);
  if(m.type==='init'){
    id=m.session.id;await lock(id);await store.createSession(db,m.session);
    paused=m.paused;port=m.port;port.onmessage=({data})=>enqueue(data);port.start();if(!paused)warm(m.session);return status();
  }
  if(m.type==='recover'){
    id=m.id;await lock(id);
    const s=await store.getSession(db,id);if(!s)throw new Error('Сессия не найдена.');
    // Validate all PCM incrementally; never materialize the full meeting.
    for(let start=0;start<s.capturedSamples;start+=16000*25)
      await store.readWindow(db,id,start,Math.min(s.capturedSamples,start+16000*25));
    let archiveIntegrity,archiveError=null;
    try{
      archiveIntegrity=await verifyOriginals(db,id);
      if(archiveIntegrity.legacyBytes)archiveError='Старая часть исходного аудио: проверена длина, контрольных сумм нет.';
    }catch(e){archiveError=`Исходное аудио не прошло проверку: ${errorText(e)} PCM и текст доступны отдельно.`;archiveIntegrity={status:'failed'};}
    await store.updateSession(db,id,{captureEnded:true,job:null,recoveredAt:Date.now(),archiveIntegrity,archiveError});
    paused=true;send('restored',{results:await store.listResults(db,id)});return status();
  }
  if(m.type==='archive'){
    originalWrites=originalWrites.then(()=>appendOriginal(db,id,m.blob));
    try{return await originalWrites;}catch(e){archiveFailure=e;send('storage-error',{message:errorText(e)});throw e;}
  }
  if(m.type==='original'){
    // Export must finish taking its snapshot before the next append modifies OPFS.
    const snapshot=originalWrites.catch(()=>{}).then(()=>originalFile(db,id,m.index,m.checkpoint));
    originalWrites=snapshot.then(()=>{},()=>{});return snapshot;
  }
  if(m.type==='continue'){
    paused=true;kill();await idle;await writes;await originalWrites.catch(()=>{});
    closeOriginalWriter();
    const s=await store.getSession(db,id);
    if(!s.captureEnded)throw new Error('Сначала завершите предыдущий захват.');
    const archives=s.archives||(s.originalBytes?[{index:0,bytes:s.originalBytes,mime:s.originalMime}]:[]);
    const updated=await store.updateSession(db,id,{captureEnded:false,complete:false,verified:false,verifying:false,
      ...(s.backend==='opfs'?{legacyOpfsSamples:s.legacyOpfsSamples??s.capturedSamples}:{}),
      archiveIndex:archives.length,archives,captureStart:s.capturedSamples,
      nextStart:s.coveredEnd===s.capturedSamples?s.capturedSamples:s.nextStart,
      captureError:null,lastError:null,job:null,
      events:[...(s.events||[]),{type:'capture-resumed',at:Date.now(),sample:s.capturedSamples,previousCheckpointAt:s.updatedAt}].slice(-1000)});
    captureFailure=null;archiveFailure=null;originalWrites=Promise.resolve();paused=m.paused;
    port?.close();port=m.port;port.onmessage=({data})=>enqueue(data);port.start();return updated;
  }
  if(m.type==='event'){
    return store.updateSession(db,id,s=>({events:[...(s.events||[]),{...m.event,at:Date.now(),sample:s.capturedSamples}].slice(-1000)}));
  }
  if(m.type==='edit')return store.updateSession(db,id,{editor:m.editor});
  if(m.type==='recheck'){
    if(pumping)throw new Error('Предыдущая обработка ещё выполняется.');
    await store.beginVerification(db,id);paused=false;send('verification-started');void pump();return status();
  }
  if(m.type==='wav'){await writes;return store.exportWav(db,id,m.samples);}
  if(m.type==='snapshot'){await writes;return store.readSnapshot(db,id);}
  if(m.type==='pause'){paused=true;return status();}
  if(m.type==='resume'){
    paused=false;await store.updateSession(db,id,{job:null,lastError:null});void pump();return status();
  }
  if(m.type==='seal'){
    await writes;await originalWrites.catch(()=>{});
    closeOriginalWriter();
    const failure=captureFailure||archiveFailure;
    await store.updateSession(db,id,{captureEnded:true,captureError:failure?errorText(failure):m.error||null});
    void pump();return status();
  }
  throw new Error('Unknown session command');
}
self.onmessage=({data})=>{
  command(data).then(value=>{if(data.requestId)send('response',{requestId:data.requestId,value});})
    .catch(e=>{send('response',{requestId:data.requestId,error:errorText(e)});});
};
