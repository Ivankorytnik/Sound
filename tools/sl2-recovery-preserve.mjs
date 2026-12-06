// Diagnostic-only append-preserving recovery comparison; three observed corpora, never fourth.
import {chromium} from 'playwright';
import {serve,root} from './test-server.mjs';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
const historical='ae5a8ee11f9ba80e325278e00572b30ae2314775';
const git=(cwd)=>execFileSync('git',['-C',cwd,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
const candidate=git(root);
const sha=x=>createHash('sha256').update(x).digest('hex');
const holdout=process.env.BENCH_HOLDOUT==='1',third=process.env.BENCH_THIRD==='1';
if(holdout&&third)throw new Error('Conflicting corpus partitions');
const partition=third?'third':holdout?'holdout':'calibration';
const manifestPath='test-results/fleurs-ru-expanded/'+(third?'third-manifest.json':holdout?'holdout-manifest.json':'manifest.json');
const manifestBytes=await readFile(root+'/'+manifestPath),manifest=JSON.parse(manifestBytes);
if(manifest.revision!=='70bb2e84b976b7e960aa89f1c648e09c59f894dd'||manifest.samples.length!==24)throw new Error('Expanded corpus mismatch');
if(third){
  const frozen=JSON.parse(await readFile(root+'/docs/speechlab-third-manifest-evidence.json','utf8'));
  const expected='2d7f68c92b8037cb2927164978a7008b6723e8e358fb180062aef5ad4d3d0e7c';
  if(frozen.status!=='READY_NO_INFERENCE'||frozen.manifestSha256!==expected||
    sha(manifestBytes)!==expected||frozen.samples.length!==24||manifest.partition!=='third'||
    manifest.samples.some((s,i)=>['file','sha256','referenceSha256','datasetLabel'].some(k=>s[k]!==frozen.samples[i][k])))
    throw new Error('Frozen third corpus changed; stop before inference');
}
if(holdout){
  const prior=JSON.parse(await readFile(root+'/test-results/fleurs-ru-expanded/manifest.json','utf8'));
  const seen=new Set(prior.samples.map(s=>s.referenceSha256)),files=new Set(prior.samples.map(s=>s.file));
  if(manifest.samples.some(s=>seen.has(s.referenceSha256)||files.has(s.file)))throw new Error('Holdout overlaps calibration');
}
for(const item of manifest.samples){
  if(!/^test-results\/fleurs-ru-expanded\/[0-9]+\.wav$/.test(item.file)||sha(await readFile(root+'/'+item.file))!==item.sha256||sha(item.reference)!==item.referenceSha256)throw new Error('Corpus checksum mismatch');
}
const exclusions=JSON.parse(await readFile(root+'/docs/speechlab-third-exclusions.json','utf8'));
const frozenThird=JSON.parse(await readFile(root+'/docs/speechlab-third-manifest-evidence.json','utf8'));
const fixed=third?frozenThird:exclusions[partition];
const expectedPcm=third?'4210299df8db9e927107581554716e5250cec8fa5737c4b34a2dbd43f7948f84':fixed.pcmSha256;
if(!fixed||fixed.samples.length!==24||sha(manifestBytes)!==fixed.manifestSha256||
  manifest.samples.some((s,i)=>['file','sha256','referenceSha256','datasetLabel'].some(k=>s[k]!==fixed.samples[i][k])))
  throw Error('Frozen source manifest changed');
const historicalGate=third?{wer:.42961165048543687,cer:.2265361242403781}:holdout?
  {wer:.34942084942084944,cer:.19066147859922178}:{wer:.3552036199095023,cer:.16374269005847952};
const expectedLive=third?{wer:.44902912621359226,cer:.23970290344361916}:historicalGate;
const {server,url}=await serve({port:8775});
let browser;
const external=[];
try{
  browser=await chromium.launch({headless:true});
  const context=await browser.newContext({serviceWorkers:'block'}),page=await context.newPage();
  context.on('request',r=>{const target=new URL(r.url());if(['http:','https:'].includes(target.protocol)&&target.origin!==url)external.push({host:target.host,method:r.method(),body:!!r.postDataBuffer()});});
  await page.goto(url+'/?offline=0');
  const metrics=await page.evaluate(async({samples,expectedPcm,historicalGate,expectedLive})=>{
    const {nextWindow,mergeWindow,mergeHistory}=await import('./live-transcription-core.mjs');
    const {planRecovery,activity,appendRecovery}=await import('./tools/sl2-recovery-preserve-core.mjs');
    const config={modelId:'onnx-community/whisper-base',preferredDevice:'wasm',language:'russian',
      quality:'accurate',chunkSeconds:27,overlapSeconds:4,useVad:true,vadThreshold:.0035,detailedTimestamps:true,cleanup:'standard'};
    const ctx=new AudioContext(),clips=[];
    try{
      for(const sample of samples){
        const response=await fetch('./'+sample.file);
        if(!response.ok)throw new Error('Corpus audio unavailable');
        const decoded=await ctx.decodeAudioData(await response.arrayBuffer());
        const offline=new OfflineAudioContext(1,Math.ceil(decoded.duration*16000),16000);
        const source=offline.createBufferSource();source.buffer=decoded;source.connect(offline.destination);source.start();
        clips.push((await offline.startRendering()).getChannelData(0));
      }
    }finally{await ctx.close();}
    const audio=new Float32Array(clips.reduce((n,a)=>n+a.length,0)+4000*(clips.length-1));
    let offset=0;
    for(const clip of clips){audio.set(clip,offset);offset+=clip.length+4000;}
    const reference=samples.map(s=>s.reference).join(' ');
    const pcmSha256=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',audio.buffer))).map(v=>v.toString(16).padStart(2,'0')).join('');
    if(pcmSha256!==expectedPcm)throw Error('Frozen PCM changed before inference');
    function run(worker,pcm,live=false,prepareOnly=false){
      return new Promise((resolve,reject)=>{
        const jobId=crypto.randomUUID(),start=performance.now();
        const timer=setTimeout(()=>reject(new Error('Real ASR inference timeout')),20*60*1000);
        const finish=(fn,value)=>{clearTimeout(timer);fn(value);};
        const progress=[];
        worker.onmessage=({data})=>{
          if(data.jobId!==jobId)return;
          if(data.type==='chunk-progress')progress.push({startSeconds:data.startSeconds,partialText:data.partialText??'',skipped:data.skipped});
          if(data.type==='error')finish(reject,new Error(data.message));
          if(data.type==='result'){
            const output=data.output;
            if(!prepareOnly){
              const silent=output?.meta?.totalChunks>0&&output.meta.skipped===output.meta.totalChunks&&!output.text.trim();
              if(!silent&&(output?.meta?.modelId!==config.modelId||output?.meta?.device!==config.preferredDevice)){
                finish(reject,new Error('Actual model/backend differs from the requested config'));return;
              }
            }
            finish(resolve,{output,progress,seconds:(performance.now()-start)/1000});
          }
        };
        worker.onerror=e=>finish(reject,new Error(e.message||'ASR worker error'));
        worker.onmessageerror=()=>finish(reject,new Error('ASR message error'));
        const copy=pcm.slice();
        worker.postMessage({type:'transcribe',jobId,live,prepareOnly,...config,audioBuffer:copy.buffer},[copy.buffer]);
      });
    }
    const liveWorker=new Worker('./transcription-worker.js',{type:'module'});
    const rows=[];
    let session={profile:{chunk:config.chunkSeconds,overlap:config.overlapSeconds},nextStart:0,coveredEnd:0,capturedSamples:audio.length,captureEnded:true},w,liveSeconds=0;
    try{
      await run(liveWorker,new Float32Array(1),true,true);
      while((w=nextWindow(session))){
        const r=await run(liveWorker,audio.subarray(w.start,w.end),true);liveSeconds+=r.seconds;
        const row=mergeWindow(rows.at(-1),{...w,text:r.output.text,precision:'segment',
          chunks:r.output.chunks.map(c=>({...c,timestamp:c.timestamp.map(t=>t+w.start/16000)}))},mergeHistory(rows));
        rows.push({...row,seconds:r.seconds,meta:r.output.meta});
        session={...session,nextStart:w.nextStart,coveredEnd:w.end};
      }
    }finally{liveWorker.terminate();}
    if(session.coveredEnd!==audio.length)throw Error('Incomplete baseline coverage');
    const clean=t=>t.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu,'').replace(/\s+/g,' ').trim();
    const words=t=>clean(t).split(' ').filter(Boolean);
    function rate(ref,hyp,characters=false){
      const units=s=>characters?Array.from(clean(s)):words(s),a=units(ref),b=units(hyp);
      let row=Array.from({length:b.length+1},(_,i)=>i);
      for(let i=1;i<=a.length;i++){
        const next=[i];
        for(let j=1;j<=b.length;j++)next[j]=Math.min(next[j-1]+1,row[j]+1,row[j-1]+(a[i-1]===b[j-1]?0:1));
        row=next;
      }
      return row[b.length]/a.length;
    }
    const score=(text,seconds)=>({wer:rate(reference,text),cer:rate(reference,text,true),recognizedWords:words(text).length,seconds,rtf:seconds/(audio.length/16000)});
    const baseline=score(rows.map(r=>r.text).join(' '),liveSeconds);
    if(Math.abs(baseline.wer-expectedLive.wer)>1e-12||Math.abs(baseline.cer-expectedLive.cer)>1e-12)
      throw Error('Observed baseline failed reproduction');
    // Keep every original assembled row and every raw decode. Recovery never
    // participates in downstream merge, so no change in prior seam decisions.
    const snapshot=JSON.stringify(rows),views=[],retries=[];
    let extra=0,probeWorker;
    try{
      for(let i=0;i<rows.length;i++){
        const row=rows[i],plan=planRecovery(rows[i-1],row);
        if(!plan){views.push(row);continue;}
        const pcm=audio.subarray(plan.start,plan.end),energy=activity(pcm);
        if(!energy.shouldRetry){views.push(row);retries.push({start:row.start/16000,plan,energy,state:'silence'});continue;}
        if(!probeWorker){
          probeWorker=new Worker('./transcription-worker.js',{type:'module'});
          await run(probeWorker,new Float32Array(1),true,true);
        }
        const decoded=await run(probeWorker,pcm,true);extra+=decoded.seconds;
        const result={...decoded.output,chunks:decoded.output.chunks.map(c=>({...c,timestamp:c.timestamp.map(t=>t+plan.start/16000)}))};
        const view=appendRecovery(row,plan,result,config);views.push(view);
        retries.push({start:row.start/16000,from:plan.start/16000,to:plan.end/16000,energy,
          seconds:decoded.seconds,state:view.recovery.state,reason:view.recovery.reason??null,
          originalWords:words(row.text).length,additionalWords:words(view.text).length-words(row.text).length});
      }
    }finally{probeWorker?.terminate();}
    if(JSON.stringify(rows)!==snapshot||views.length!==rows.length||views.some((v,i)=>
      v.rawText!==rows[i].rawText||v.rawChunks!==rows[i].rawChunks||v.chunks!==rows[i].chunks||
      (v.text!==rows[i].text&&!v.text.startsWith(rows[i].text+' '))))throw Error('Original assembly preservation invariant failed');
    const recovered=score(views.map(r=>r.text).join(' '),liveSeconds+extra);
    return {config,pcmSha256,durationSeconds:audio.length/16000,referenceWords:words(reference).length,
      baseline,historicalGate,recovered,extraInferenceSeconds:extra,retries,originalRowsPreserved:true,
      thresholdPass:recovered.wer<=historicalGate.wer&&recovered.cer<=historicalGate.cer,
      scope:'Diagnostic review view: preserves original assembled and raw text, does not remerge or claim automatic correction. Observed corpora only; no fourth inference.'};
  },{samples:manifest.samples,expectedPcm,historicalGate,expectedLive});
  const result={candidate,corpusPartition:partition,manifestSha256:sha(manifestBytes),...metrics,
    externalNetwork:{requests:external.length,uploads:external.filter(r=>r.body||!['GET','HEAD'].includes(r.method)).length}};
  await mkdir(root+'/test-results/metrics',{recursive:true});
  await writeFile(root+'/test-results/metrics/sl2-preserve-'+partition+'.json',JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result));
  if(result.externalNetwork.uploads)process.exitCode=3;
  else if(!result.thresholdPass)process.exitCode=2;
}finally{await browser?.close();server.close();}
