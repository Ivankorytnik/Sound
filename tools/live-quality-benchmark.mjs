// Real local inference only. Downloads public runtime/model weights; never uploads audio.
import {chromium} from 'playwright';
import {serve,root} from './test-server.mjs';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const {server,url}=await serve({port:8771});let browser;
const model=process.env.BENCH_MODEL||'tiny',quality=process.env.BENCH_QUALITY||'accurate';
const language=process.env.BENCH_LANGUAGE||'english';
const device=process.env.BENCH_DEVICE||'wasm';
const corpus=process.env.BENCH_CORPUS||'synthetic';
const business=corpus==='business-ru';
const sampleName=process.env.BENCH_SAMPLE||'normal';
const samples={normal:'speech-normal.ogg',noise:'speech-over-noise.ogg',music:'speech-over-music.ogg',quiet:'speech-quiet-30db.ogg'};
const browserName=process.env.SPEECHLAB_BROWSER||'chrome';
const timeoutSeconds=Number(process.env.BENCH_TIMEOUT_SECONDS||180);
const offlineAfterFirstWindow=process.env.BENCH_OFFLINE==='1';
const profiles={fast:[29,0,false],balanced:[28,3,false],accurate:[27,4,true],max:[26,5,true],noisy:[20,4,true]};
if(!['synthetic','fleurs-ru','business-ru'].includes(corpus)||(corpus!=='synthetic'&&language!=='russian')||!['tiny','base','small','large-v3-turbo'].includes(model)||!profiles[quality]||!['english','russian'].includes(language)||!['wasm','webgpu'].includes(device)||!samples[sampleName]||!['chromium','chrome','msedge'].includes(browserName)||(language==='russian'&&sampleName!=='normal')||!Number.isFinite(timeoutSeconds)||timeoutSeconds<30||timeoutSeconds>1200){server.close();throw new Error('Unsupported benchmark configuration');}
try{
  browser=await chromium.launch({channel:browserName==='chromium'?undefined:browserName,headless:true});const page=await browser.newPage();
  const fixture=corpus==='fleurs-ru'?'test-results/fleurs-ru/manifest.json':language==='russian'?`test-results/synthetic-russian${business?'-business':''}.wav`:`fixtures/speech-only/${samples[sampleName]}`;
  const fixtureSha256=createHash('sha256').update(await readFile(`${root}/${fixture}`)).digest('hex');
  const manifest=corpus==='fleurs-ru'?JSON.parse(await readFile(`${root}/${fixture}`,'utf8')):null;
  if(manifest)for(const item of manifest.samples){if(createHash('sha256').update(await readFile(`${root}/${item.file}`)).digest('hex')!==item.sha256||createHash('sha256').update(item.reference).digest('hex')!==item.referenceSha256)throw new Error('Corpus checksum mismatch');}
  await page.exposeFunction('disconnectBenchmarkNetwork',()=>page.context().setOffline(true));
  page.on('console',m=>{if(m.text().startsWith('BENCH'))console.log(m.text());});
  await page.goto(url);await page.waitForSelector('#liveProcessingMode');
  const result=await page.evaluate(async({model,quality,profile,language,offlineAfterFirstWindow,device,timeoutSeconds,fixture,manifest,business})=>{
    const {nextWindow,mergeWindow,mergeHistory}=await import('./live-transcription-core.mjs');
    const ctx=new AudioContext();
    async function decode(file){
      const buffer=await ctx.decodeAudioData(await (await fetch(file)).arrayBuffer());
      const offline=new OfflineAudioContext(1,Math.ceil(buffer.duration*16000),16000),src=offline.createBufferSource();src.buffer=buffer;src.connect(offline.destination);src.start();
      return (await offline.startRendering()).getChannelData(0);
    }
    let audio,reference;
    if(manifest){
      const samples=[];for(const item of manifest.samples)samples.push(await decode(item.file));
      audio=new Float32Array(samples.reduce((n,a)=>n+a.length,0)+4000*(samples.length-1));
      let offset=0;for(const sample of samples){audio.set(sample,offset);offset+=sample.length+4000;}
      reference=manifest.samples.map(s=>s.reference).join(' ');
    }else{
      const sample=await decode(fixture);audio=new Float32Array(sample.length*4);for(let i=0;i<4;i++)audio.set(sample,i*sample.length);
      const russian=business?'Иван Петров подтвердил двадцать пять комплектов. Поставка состоится пятого марта. Бюджет составляет сто двадцать тысяч рублей. Просьба подготовить документы заранее.':'Доброе утро коллеги. Сегодня обсудим график поставок на следующую неделю. Новый офис откроется в марте. Просьба подготовить документы к пятнице.';
      const phrase=language==='russian'?russian:'Good morning everyone. We need to discuss the delivery schedule for next week. The new office will open in March.';
      reference=Array(4).fill(phrase).join(' ');
    }
    await ctx.close();
    const config={modelId:`onnx-community/whisper-${model}`,preferredDevice:device,language,quality,chunkSeconds:profile[0],overlapSeconds:profile[1],useVad:true,vadThreshold:quality==='noisy'?.0055:.0035,detailedTimestamps:profile[2],cleanup:'standard'};
    async function run(worker,samples,live){return new Promise((resolve,reject)=>{
      const jobId=crypto.randomUUID(),begin=performance.now();
      const timer=setTimeout(()=>reject(new Error(`Real model benchmark timeout (${timeoutSeconds} seconds)`)),timeoutSeconds*1000);
      worker.onmessage=({data})=>{
        if(data.jobId!==jobId)return;
        if(['engine','backend-fallback','error'].includes(data.type))console.log('BENCH '+JSON.stringify(data));
        if(data.type==='result'){
          clearTimeout(timer);
          if(data.output.meta?.modelId!==config.modelId||data.output.meta?.device!==config.preferredDevice){reject(new Error('Benchmark rejected: actual model/backend differs from requested'));return;}
          resolve({output:data.output,seconds:(performance.now()-begin)/1000});
        }
        if(data.type==='error'){clearTimeout(timer);reject(new Error(data.message));}
      };
      worker.onerror=e=>{clearTimeout(timer);reject(new Error(e.message));};
      const copy=samples.slice();worker.postMessage({type:'transcribe',jobId,live,...config,audioBuffer:copy.buffer},[copy.buffer]);
    });}
    const baselineWorker=new Worker('./transcription-worker.js',{type:'module'});
    let baseline;
    try{baseline=await run(baselineWorker,audio,false);}catch(e){baselineWorker.terminate();return {status:'BLOCKED',reason:e.message,config,duration:audio.length/16000};}
    baselineWorker.terminate();
    const coldStartSeconds=baseline.seconds;
    const warmBaselineWorker=new Worker('./transcription-worker.js',{type:'module'});
    try{baseline=await run(warmBaselineWorker,audio,false);}finally{warmBaselineWorker.terminate();}
    const worker=new Worker('./transcription-worker.js',{type:'module'}),rows=[];let seconds=0;
    let session={profile:{chunk:profile[0],overlap:profile[1]},nextStart:0,coveredEnd:0,capturedSamples:audio.length,captureEnded:true},w;
    try{
      while((w=nextWindow(session))){
        const r=await run(worker,audio.slice(w.start,w.end),true);seconds+=r.seconds;
        rows.push(mergeWindow(rows.at(-1),{...w,text:r.output.text,precision:config.detailedTimestamps?'segment':'window',chunks:r.output.chunks.map(c=>({...c,timestamp:c.timestamp.map(t=>t+w.start/16000)}))},mergeHistory(rows)));
        session={...session,nextStart:w.nextStart,coveredEnd:w.end};
        if(offlineAfterFirstWindow&&rows.length===1)await window.disconnectBenchmarkNetwork();
      }
    }finally{worker.terminate();}
    const clean=s=>s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu,'').replace(/\s+/g,' ').trim();
    function errorRate(ref,hyp,characters=false){
      const units=s=>characters?Array.from(clean(s)):clean(s).split(' ').filter(Boolean);
      const a=units(ref),b=units(hyp);let row=Array.from({length:b.length+1},(_,i)=>i);
      for(let i=1;i<=a.length;i++){let next=[i];for(let j=1;j<=b.length;j++)next[j]=Math.min(next[j-1]+1,row[j]+1,row[j-1]+(a[i-1]===b[j-1]?0:1));row=next;}return row[b.length]/a.length;
    }
    const text=rows.map(r=>r.text).join(' '),duration=audio.length/16000;
    const entities=business?Object.entries({
      name:['иван петров'],
      quantity:['двадцать пять комплектов','25 комплектов'],
      date:['пятого марта','5 марта','5-го марта'],
      amount:['сто двадцать тысяч рублей','120 тысяч рублей','120 000 рублей','120000 рублей'],
    }).map(([kind,forms])=>{
      const matches=value=>[...` ${clean(value)} `.matchAll(new RegExp(`(?<= )(?:${forms.map(clean).join('|')})(?= )`,'g'))].length;
      return {kind,expected:matches(reference),baseline:matches(baseline.output.text),live:matches(text)};
    }):undefined;
    return {status:'MEASURED',config,duration,reference,coldStartSeconds,baseline:{...baseline,wer:errorRate(reference,baseline.output.text),cer:errorRate(reference,baseline.output.text,true),rtf:baseline.seconds/duration},live:{text,seconds,wer:errorRate(reference,text),cer:errorRate(reference,text,true),rtf:seconds/duration,windows:rows.length,rows},entities,limitations:(manifest?'Four public read-speech clips joined with 250 ms silence.':'Synthetic speech only.')+' One warm-cache run each, including model initialization. Live windows submitted immediately. CER includes normalized spaces and ignores punctuation and case.'};
  },{model,quality,profile:profiles[quality],language,offlineAfterFirstWindow,device,timeoutSeconds,fixture,manifest,business});
  result.environment={platform:process.platform,arch:process.arch,node:process.version,browser:browser.version(),browserName,fixture,fixtureSha256,sampleName,measuredAt:new Date().toISOString()};
  result.corpus=manifest?{name:'google/fleurs ru_ru test',revision:manifest.revision,license:manifest.license,samples:manifest.samples.map(({file,sha256,referenceSha256})=>({file,sha256,referenceSha256}))}:{name:corpus};
  result.offlineAfterFirstWindow=offlineAfterFirstWindow;
  if(result.status==='MEASURED')result.qualityRegression=result.live.wer>result.baseline.wer||result.live.cer>result.baseline.cer;
  await mkdir(`${root}/test-results`,{recursive:true});await writeFile(`${root}/test-results/quality-benchmark-${model}-${quality}${language==='english'?'':'-russian'}${device==='wasm'?'':'-webgpu'}${offlineAfterFirstWindow?'-offline':''}${sampleName==='normal'?'':`-${sampleName}`}${corpus==='synthetic'?'':`-${corpus}`}.json`,JSON.stringify(result,null,2));
  if(model==='tiny'&&quality==='accurate'&&language==='english'&&!offlineAfterFirstWindow&&device==='wasm'&&sampleName==='normal')await writeFile(`${root}/test-results/quality-benchmark.json`,JSON.stringify(result,null,2));
  const metrics={status:result.status,reason:result.reason,config:result.config,environment:result.environment,duration:result.duration,qualityRegression:result.qualityRegression,baseline:result.baseline&&{wer:result.baseline.wer,cer:result.baseline.cer,seconds:result.baseline.seconds},live:result.live&&{wer:result.live.wer,cer:result.live.cer,seconds:result.live.seconds,windows:result.live.windows},entities:result.entities};
  await mkdir(`${root}/test-results/metrics`,{recursive:true});
  await writeFile(`${root}/test-results/metrics/quality-${model}-${quality}-${language}-${device}-${sampleName}-${corpus}.json`,JSON.stringify(metrics,null,2)+'\n');
  console.log(JSON.stringify(metrics,null,2));
  if(result.status!=='MEASURED')process.exitCode=1;
  else if(result.qualityRegression)process.exitCode=2;
}finally{await browser?.close();server.close();}
