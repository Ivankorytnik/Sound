let active=null;
const $=id=>document.getElementById(id);
const time=n=>new Date(Math.max(0,n)*1000).toISOString().slice(11,19);
function client(onEvent){
  const worker=new Worker(new URL('./live-transcription-session-worker.mjs',import.meta.url),{type:'module'});
  let seq=0,closed=false;const pending=new Map();
  const fail=message=>{closed=true;worker.terminate();for(const p of pending.values())p.reject(new Error(message));pending.clear();onEvent({type:'storage-error',message});};
  worker.onerror=e=>{e.preventDefault();fail(e.message||'Сбой Worker хранения');};
  worker.onmessageerror=()=>fail('Ошибка сообщения Worker хранения');
  worker.onmessage=({data})=>{
    if(data.type==='response'){
      const p=pending.get(data.requestId);if(!p)return;
      pending.delete(data.requestId);data.error?p.reject(new Error(data.error)):p.resolve(data.value);
    }else onEvent(data);
  };
  return {worker,call(type,payload={},transfer=[]){return new Promise((resolve,reject)=>{
    if(closed){reject(new Error('Worker сессии закрыт; откройте восстановление.'));return;}
    const requestId=++seq;pending.set(requestId,{resolve,reject});
    try{worker.postMessage({type,requestId,...payload},transfer);}catch(e){pending.delete(requestId);reject(e);}
  });},close(){closed=true;worker.terminate();for(const p of pending.values())p.reject(new Error('Сессия закрыта'));pending.clear();}};
}
function output(rows){return {text:rows.map(r=>r.text).filter(Boolean).join(' '),chunks:rows.flatMap(r=>r.chunks)};}
function download(blob,name){const url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);}
async function saveLocal(blob,name,suffix,destination,automatic){
  if(window.SpeechLabFiles?.save)return window.SpeechLabFiles.save(blob,name,{suffix,destination,automatic});
  if(automatic)throw new Error('Модуль сохранения папки недоступен');
  download(blob,name);
}
function audioExt(mime){return mime?.includes('ogg')?'ogg':mime?.includes('mp4')?'m4a':'webm';}
export function install(hooks){
  const panel=document.createElement('section');panel.className='live-session-panel';
  panel.innerHTML=`<label>Обработка записи <select id="liveProcessingMode">
    <option value="parallel">Параллельная</option><option value="verify">Параллельная + итоговая перепроверка</option><option value="record">Только запись</option>
    <option value="legacy">Прежний режим · после стопа</option></select></label>
    <p id="liveSessionStatus" role="status">Аудио и текст сохраняются локально.</p>
    <div class="live-session-actions"><button id="liveRecognitionPause" type="button" disabled>Пауза распознавания</button>
    <button id="liveRecordPause" type="button" disabled>Пауза записи</button>
    <button id="liveContinueCapture" type="button" disabled>Продолжить запись сессии</button>
    <button id="liveSaveNow" type="button" disabled>Скачать сохранённое</button></div>
    <details><summary>Восстановление сессий</summary><div id="liveRecoveryList"></div></details>`;
  $('dictaphoneMode').parentElement.insertBefore(panel,$('dictaphoneMode'));
  const stage=document.createElement('p');stage.id='liveTranscriptStage';stage.style.cssText='font-size:12px;color:var(--muted,#9eb4c2);margin:4px 0';$('transcript').before(stage);
  const style=document.createElement('style');style.textContent='.live-session-panel{padding:10px;border:1px solid var(--line,#35525f);border-radius:10px;font-size:12px;margin:8px 0}.live-session-panel select{max-width:100%}.live-session-panel p{margin:6px 0;overflow-wrap:anywhere}.live-session-actions{display:flex;flex-wrap:wrap;gap:6px}.live-session-panel button{padding:6px;border:1px solid #456;border-radius:6px;background:#102633;color:#dff;cursor:pointer}.live-session-panel button:disabled{opacity:.5}.live-session-panel details{margin-top:6px}';document.head.append(style);
  if(new URLSearchParams(location.search).get('live')==='0')$('liveProcessingMode').value='legacy';
  const syncMode=()=>{
    const legacy=$('liveProcessingMode').value==='legacy';
    for(const id of ['autoTranscribeToggle','dictaphoneAutoTranscribeToggle'])$(id).closest('label').classList.toggle('hidden',!legacy);
  };
  $('liveProcessingMode').addEventListener('change',syncMode);syncMode();
  const report=e=>{$('liveSessionStatus').textContent=e.message||String(e);};
  $('liveRecognitionPause').onclick=async()=>{try{await active?.toggleRecognition();}catch(e){report(e);}};
  $('liveRecordPause').onclick=()=>active?.toggleCapture();
  $('liveSaveNow').onclick=async()=>{try{await active?.save();}catch(e){report(e);}};
  $('liveContinueCapture').onclick=()=>{
    if(!active?.ended||hooks.busy())return;
    if($('liveProcessingMode').value==='legacy')return report(new Error('Для продолжения сессии выберите параллельный режим или только запись.'));
    // The intent belongs to this one capture attempt, not to a later ordinary start.
    hooks.continueCapture(active.session?.source||'dictaphone',active.id);
  };
  async function refresh(){
    const c=client(report);
    try{
      const sessions=await c.call('list');$('liveRecoveryList').replaceChildren();
      for(const s of sessions.sort((a,b)=>b.createdAt-a.createdAt)){
        const row=document.createElement('div'),button=document.createElement('button');
        button.textContent=`${new Date(s.createdAt).toLocaleString()} · ${time(s.capturedSamples/16000)} · ${s.complete?'готово':'восстановить'}`;
        button.onclick=async()=>{
          if(hooks.busy())return report(new Error('Сначала завершите текущую запись или обработку.'));
          try{active?.close();active=new Session(hooks);hooks.attach(active);hooks.begin();await active.recover(s.id);}
          catch(e){hooks.end();report(e);active?.close();active=null;hooks.attach(null);}
        };row.append(button);$('liveRecoveryList').append(row);
      }
    }catch(e){report(e);}finally{c.close();}
  }
  void refresh();
  return {enabled:()=>$('liveProcessingMode').value!=='legacy',
    close(){active?.close();active=null;},
    async start(stream,recorder,profile,language,device,resumeSessionId){
      const resume=resumeSessionId!=null;
      if(resume&&(!active?.ended||active.id!==resumeSessionId))throw new Error('Сессия для продолжения изменилась. Выберите её заново.');
      if(!resume){active?.close();active=new Session(hooks);}
      hooks.attach(active);hooks.begin(!resume);
      try{await active.start(stream,recorder,profile,language,device,$('liveProcessingMode').value==='record',$('liveProcessingMode').value==='verify',resume);return active;}
      catch(e){active.close();active=null;hooks.attach(null);hooks.end();throw e;}
    }};
}
class Session{
  constructor(hooks){
    this.hooks=hooks;this.rows=[];this.speakers=new Map();this.paused=false;this.recording=false;this.ended=false;this.archives=Promise.resolve();
    this.c=client(e=>this.event(e));
    $('liveTranscriptStage').textContent='Предварительная стенограмма · запись и обработка могут продолжаться';
    $('liveSaveNow').disabled=false;$('liveRecognitionPause').disabled=false;
    $('liveContinueCapture').disabled=true;
  }
  event(e){
    if(e.type==='status'){
      this.session=e.session;this.paused=e.paused;
      const s=e.session,seconds=s.capturedSamples/16000,done=s.coveredEnd/16000;
      this.hooks.duration?.(seconds);
      $('liveSessionStatus').textContent=`${s.verifying?'Итоговая перепроверка · ':''}Сохранено аудио ${time(seconds)} · распознано ${time(done)} · очередь ${time(Math.max(0,seconds-done))} · ${seconds?(100*done/seconds).toFixed(1):0}% · исходник ${((s.originalBytes||0)/1048576).toFixed(1)} МБ${(s.archives?.length||0)>1?` · ${s.archives.length} части аудио`:''}${this.paused?' · распознавание на паузе':''}${this.rows.at(-1)?.rtf!=null?` · RTF ${this.rows.at(-1).rtf.toFixed(2)}`:''}${s.lastError||s.job?.error||s.captureError||s.archiveError?` · ОШИБКА: ${s.lastError||s.job?.error||s.captureError||s.archiveError}`:''}`;
      $('liveRecognitionPause').textContent=this.paused?'Продолжить распознавание':'Пауза распознавания';
    }else if(e.type==='verification-started'){
      this.verifying=true;this.draftRows=this.rows;this.rows=[];$('liveSessionStatus').textContent='Итоговая перепроверка всей сохранённой записи';
    }else if(e.type==='result'){this.rows.push(e.result);if(!this.verifying)this.hooks.result(output(this.rows),false);}
    else if(e.type==='restored'){this.rows=e.results;this.hooks.result(output(this.rows),false);}
    else if(e.type==='complete'){
      $('liveTranscriptStage').textContent=this.rows.some(r=>r.boundaryReview)
        ?'Сохранённое аудио обработано · стыки требуют проверки'
        :'Сохранённое аудио обработано · сегментные таймкоды';
      $('liveRecognitionPause').disabled=true;
      this.complete=true;this.hooks.result(output(this.rows),true);if(this.ended){this.hooks.end();$('liveContinueCapture').disabled=false;}
    }else if(e.type==='capture-ended'){this.flushResolve?.();}
    else if(e.type==='storage-error'){
      this.storageError=new Error(e.message);$('liveSessionStatus').textContent=`ОШИБКА СОХРАНЕНИЯ: ${e.message}`;
      this.flushResolve?.();
      if(this.recorder?.state!=='inactive')this.recorder?.stop();
    }else if(e.type==='recognition-error'){$('liveSessionStatus').textContent=`Whisper: ${e.message} · запись продолжается · попытка ${e.attempts||'—'}`;}
    else if(e.type==='engine-event'&&e.event.type==='engine')this.hooks.engine?.(e.event);
  }
  async start(stream,recorder,profile,language,device,paused,verifyRequested,resume=false){
    if(!navigator.storage?.getDirectory)throw new Error('OPFS недоступен. Выберите прежний режим или другой браузер.');
    if(!resume)this.id=crypto.randomUUID();
    this.recorder=recorder;this.ended=false;this.complete=false;this.verifying=false;this.storageError=null;this.archives=Promise.resolve();
    for(const track of stream.getAudioTracks())for(const type of ['ended','mute','unmute'])track.addEventListener(type,()=>this.log({type:`capture-track-${type}`}));
    this.context=new AudioContext({sampleRate:16000});
    await this.context.audioWorklet.addModule(new URL('./live-transcription-worklet.js',import.meta.url));
    await this.context.resume();
    if(this.context.sampleRate!==16000||this.context.state!=='running')throw new Error('Не удалось запустить захват 16 кГц.');
    this.node=new AudioWorkletNode(this.context,'speechlab-live-capture');
    this.node.onprocessorerror=()=>this.event({type:'storage-error',message:'AudioWorklet остановился. Сохранённая часть доступна для восстановления.'});
    this.source=this.context.createMediaStreamSource(stream);this.source.connect(this.node);this.node.connect(this.context.destination);
    const channel=new MessageChannel();this.node.port.postMessage({type:'connect',port:channel.port1},[channel.port1]);
    if(resume){
      this.session=await this.c.call('continue',{paused,port:channel.port2},[channel.port2]);
    }else{
      this.session=await this.c.call('init',{session:{id:this.id,createdAt:Date.now(),profile,language,device,source:profile.source,
        capturedSamples:0,coveredEnd:0,nextStart:0,captureEnded:false,complete:false,verifyRequested},paused,port:channel.port2},[channel.port2]);
    }
    this.activateFolder();
    recorder.addEventListener('dataavailable',({data})=>{
      if(data.size){
        this.pendingArchiveBytes=(this.pendingArchiveBytes||0)+data.size;
        if(this.pendingArchiveBytes>64*1024*1024)this.event({type:'storage-error',message:'Исходное аудио не успевает сохраняться; запись остановлена.'});
        this.archives=this.archives.then(()=>this.c.call('archive',{blob:data})).finally(()=>{this.pendingArchiveBytes-=data.size;});
      }
      this.archives.catch(e=>this.event({type:'storage-error',message:e.message}));
    });
    recorder.addEventListener('start',()=>{this.recording=true;this.node.port.postMessage({type:'start',start:this.session.capturedSamples});});
    this.flushed=new Promise(resolve=>{this.flushResolve=resolve;});
    const stop=recorder.stop.bind(recorder);
    recorder.stop=()=>{this.node.port.postMessage({type:'flush'});stop();};
    $('liveRecordPause').disabled=false;$('liveRecognitionPause').disabled=false;$('liveRecordPause').textContent='Пауза записи';$('liveProcessingMode').disabled=true;$('liveContinueCapture').disabled=true;
    navigator.storage.persist?.().catch(()=>{});
  }
  async finish(){
    this.recording=false;$('liveRecordPause').disabled=true;
    this.node.port.postMessage({type:'flush'});
    let timer;
    try{
      try{await Promise.race([this.flushed,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Нет подтверждения сохранения PCM')),10000);})]);}
      catch(e){this.storageError ||= e;}
      finally{clearTimeout(timer);this.source?.disconnect();this.node?.disconnect();await this.context?.close();}
      await this.archives.catch(e=>{this.storageError ||= e;});
      await this.c.call('seal',{error:this.storageError?.message});
      return await this.c.call('original');
    }finally{
      this.ended=true;
      if(this.complete||this.paused||this.storageError)this.hooks.end();
      $('liveContinueCapture').disabled=false;$('liveProcessingMode').disabled=false;
    }
  }
  async recover(id){
    this.id=id;await this.c.call('recover',{id});this.ended=true;
    this.activateFolder();
    this.complete=!!this.session.complete;this.verifying=!!this.session.verifying;
    $('liveRecognitionPause').disabled=this.complete;
    const blob=await this.c.call('original').catch(()=>null);
    if(blob)this.hooks.audio(blob,this.session.capturedSamples/16000);
    if(this.session.editor)this.hooks.restoreEditor(this.session.editor);
    this.hooks.result(output(this.rows),!!this.session.complete);this.hooks.end();
    $('liveContinueCapture').disabled=false;
  }
  async toggleRecognition(){
    if(this.paused){this.hooks.begin(false);await this.c.call('resume');}
    else {await this.c.call('pause');if(this.ended)this.hooks.end();}
  }
  async recheck(){
    this.complete=false;this.hooks.begin(false);$('liveRecognitionPause').disabled=false;
    await this.c.call('recheck');
  }
  toggleCapture(){
    if(!this.recording)return;
    if(this.recorder.state==='recording'){this.recorder.pause();this.node.port.postMessage({type:'pause'});$('liveRecordPause').textContent='Продолжить запись';this.log({type:'capture-paused'});}
    else if(this.recorder.state==='paused'){this.recorder.resume();this.node.port.postMessage({type:'resume'});$('liveRecordPause').textContent='Пауза записи';this.log({type:'capture-unpaused'});}
  }
  activateFolder(){window.SpeechLabFiles?.setLiveSession?.(this.session,()=>this.autoSave());}
  async autoSave(){
    if(!this.ended||!this.complete||this.closed)return false;
    try{return await this.save(true);}catch(e){window.SpeechLabFiles?.reportLive?.(this.session,`Не удалось полностью сохранить встречу: ${e.message}`,true);return false;}
  }
  save(automatic=false){
    // Capture the source context, selected root and text before any asynchronous writes.
    const text=$('transcript').value.trim();
    const destination=window.SpeechLabFiles?.prepareLiveExport?.(this.session,text);
    if(automatic&&!destination?.root)return Promise.resolve(false);
    this.saving=true;
    const task=(this.saveTail||Promise.resolve()).catch(()=>{}).then(()=>this.saveCheckpoint(automatic,destination,text));
    this.saveTail=task;
    return task.finally(()=>{if(this.saveTail===task)this.saving=false;});
  }
  async saveCheckpoint(automatic,destination,text){
    const snapshot=await this.c.call('snapshot');
    if(!Array.isArray(snapshot.archiveChunks))throw new Error('Несовместимая версия модуля выгрузки. Перезагрузите страницу после завершения записи.');
    if(automatic&&!snapshot.session.complete)return false;
    await saveLocal(new Blob([JSON.stringify(snapshot,null,2)],{type:'application/json'}),`${this.id}.json`,'_session',destination,automatic);
    const parts=snapshot.session.archives?.length?snapshot.session.archives:[{index:0,bytes:snapshot.session.originalBytes||0,mime:snapshot.session.originalMime}];let saved=0;const failed=[];
    for(const part of parts){
      const checkpoint={part,chunks:snapshot.archiveChunks.filter(chunk=>chunk.index===part.index)};
      try{
        const original=await this.c.call('original',{index:part.index,checkpoint});
        await saveLocal(original,`${this.id}-part-${part.index+1}.${audioExt(original.type)}`,`_audio_part_${part.index+1}`,destination,automatic);saved++;
      }catch(e){failed.push(`часть ${part.index+1}: ${e.message}`);}
    }
    if(snapshot.session.complete&&text)await saveLocal(new Blob([text],{type:'text/plain;charset=utf-8'}),`${this.id}.txt`,'',destination,automatic);
    let salvage='';
    if(!automatic&&(!saved||failed.length)){
      try{download(await this.c.call('wav',{samples:snapshot.session.capturedSamples}),`${this.id}-recognition-16k.wav`);salvage='Отдельно выгружен PCM для распознавания; он не заменяет оригинал.';}
      catch(e){salvage=`PCM тоже недоступен: ${e.message}`;}
    }
    if(failed.length||!saved)throw new Error(`Исходное аудио выгружено не полностью (${saved}/${parts.length}). ${failed.join('; ')}. ${salvage}`);
    if(automatic&&(snapshot.session.captureError||snapshot.session.archiveError))throw new Error('Сохранены только подтверждённые части; сессия содержит предупреждение о захвате или архиве.');
    if(automatic)window.SpeechLabFiles?.reportLive?.(snapshot.session,`Сохранены все части аудио (${saved}), стенограмма и контрольная точка`);
    return true;
  }
  log(event){void this.c.call('event',{event}).catch(e=>{this.event({type:'storage-error',message:e.message});});}
  saveEditor(editor){return this.c.call('edit',{editor});}
  close(){
    if(this.closed)return;this.closed=true;
    this.source?.disconnect();this.node?.disconnect();this.context?.close().catch(()=>{});this.c.close();
    for(const id of ['liveRecognitionPause','liveRecordPause','liveSaveNow','liveContinueCapture'])$(id).disabled=true;
    $('liveTranscriptStage').textContent='';
  }
}
