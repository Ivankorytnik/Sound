// Compare the real pre-live worker with the current live windows on identical PCM.
import {chromium} from 'playwright';
import {serve,root} from './test-server.mjs';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
const historical='ae5a8ee11f9ba80e325278e00572b30ae2314775';
const git=(cwd)=>execFileSync('git',['-C',cwd,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
const candidate=git(root);
if(git(root+'/test-results/historical')!==historical)throw new Error('Historical checkout mismatch');
const sha=x=>createHash('sha256').update(x).digest('hex');
const holdout=process.env.BENCH_HOLDOUT==='1',third=process.env.BENCH_THIRD==='1',fourth=process.env.BENCH_FOURTH==='1';
if([holdout,third,fourth].filter(Boolean).length>1)throw new Error('Conflicting corpus partitions');
const partition=fourth?'fourth':third?'third':holdout?'holdout':'calibration';
const manifestPath='test-results/fleurs-ru-expanded/'+(fourth?'fourth-manifest.json':third?'third-manifest.json':holdout?'holdout-manifest.json':'manifest.json');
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
if(fourth){
  const frozen=JSON.parse(await readFile(root+'/docs/speechlab-fourth-manifest-evidence.json','utf8'));
  const expected='f023b3a7263d7bb711ce8facba571d5dedd3b4b5c2f0e5bdbba56c341d0caae3';
  if(frozen.status!=='READY_NO_INFERENCE'||frozen.manifestSha256!==expected||
    sha(manifestBytes)!==expected||frozen.samples.length!==24||manifest.partition!=='fourth'||
    manifest.samples.some((s,i)=>['file','sha256','referenceSha256','datasetLabel'].some(k=>s[k]!==frozen.samples[i][k])))
    throw new Error('Frozen fourth corpus changed; stop before inference');
}
if(holdout){
  const prior=JSON.parse(await readFile(root+'/test-results/fleurs-ru-expanded/manifest.json','utf8'));
  const seen=new Set(prior.samples.map(s=>s.referenceSha256)),files=new Set(prior.samples.map(s=>s.file));
  if(manifest.samples.some(s=>seen.has(s.referenceSha256)||files.has(s.file)))throw new Error('Holdout overlaps calibration');
}
for(const item of manifest.samples){
  if(!/^test-results\/fleurs-ru-expanded\/[0-9]+\.wav$/.test(item.file)||sha(await readFile(root+'/'+item.file))!==item.sha256||sha(item.reference)!==item.referenceSha256)throw new Error('Corpus checksum mismatch');
}
const {server,url}=await serve({port:8775});
let browser;
const external=[];
try{
  browser=await chromium.launch({headless:true});
  const context=await browser.newContext({serviceWorkers:'block'}),page=await context.newPage();
  context.on('request',r=>{const target=new URL(r.url());if(['http:','https:'].includes(target.protocol)&&target.origin!==url)external.push({host:target.host,method:r.method(),body:!!r.postDataBuffer()});});
  await page.goto(url+'/?offline=0');
  const metrics=await page.evaluate(async({samples,dump})=>{
    const {nextWindow,mergeWindow,mergeHistory}=await import('./live-transcription-core.mjs');
    const {guardedSeam,normalize:seamNormalize}=await import('./tools/guarded-seam-candidate.mjs');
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
    // Warm shared browser weight cache, then use fresh workers for the two modes.
    const warm=new Worker('./transcription-worker.js',{type:'module'});
    let preparation;
    try{preparation=await run(warm,new Float32Array(1),true,true);}finally{warm.terminate();}
    const oldWorker=new Worker('./test-results/historical/transcription-worker.js',{type:'module'});
    let baseline;
    try{baseline=await run(oldWorker,audio);}finally{oldWorker.terminate();}
    const liveWorker=new Worker('./transcription-worker.js',{type:'module'});
    const rows=[];
    let session={profile:{chunk:config.chunkSeconds,overlap:config.overlapSeconds},nextStart:0,coveredEnd:0,capturedSamples:audio.length,captureEnded:true},w,liveSeconds=0;
    try{
      while((w=nextWindow(session))){
        const r=await run(liveWorker,audio.subarray(w.start,w.end),true);
        liveSeconds+=r.seconds;
        const row=mergeWindow(rows.at(-1),{...w,text:r.output.text,precision:'segment',
          chunks:r.output.chunks.map(c=>({...c,timestamp:c.timestamp.map(t=>t+w.start/16000)}))},mergeHistory(rows));
        rows.push({...row,seconds:r.seconds,meta:r.output.meta});
        session={...session,nextStart:w.nextStart,coveredEnd:w.end};
      }
    }finally{liveWorker.terminate();}
    if(session.coveredEnd!==audio.length||!rows.some(r=>r.meta.totalChunks>r.meta.skipped))throw new Error('Incomplete live inference');
    if(baseline.output.meta.modelId!==config.modelId||baseline.output.meta.device!==config.preferredDevice)throw new Error('Historical model mismatch');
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
    const before=score(baseline.output.text,baseline.seconds),after=score(rows.map(r=>r.text).join(' '),liveSeconds);
    // Diagnostic ablation: preserve the historical assembly algorithm exactly,
    // applying it to the SAME live decodes, not a second model or tuned corpus.
    // This is NOT a candidate for release; its looser fuzzy matching may erase
    // real repetitions/critical words. Only counts, never corpus text, are saved.
    const legacyNormalize=t=>String(t||'').replace(/[ \t\u00A0]+/gu,' ').replace(/\s+([,.;:!?])/gu,'$1').replace(/([,.;:!?])(?=[А-ЯA-ZЁ])/gu,'$1 ').replace(/\s+/gu,' ').trim();
    const legacyWord=t=>String(t||'').toLowerCase().replace(/^[^a-zа-яё0-9]+|[^a-zа-яё0-9]+$/giu,'');
    function closeWord(a,b){
      if(a===b)return true;
      if(!a||!b||a.length<5||b.length<5||Math.abs(a.length-b.length)>1)return false;
      let diff=0;for(let i=0;i<Math.min(a.length,b.length);i++){if(a[i]!==b[i])diff++;if(diff>1)return false;}
      return diff+Math.abs(a.length-b.length)<=1;
    }
    function legacyTrim(previous,current){
      const left=legacyNormalize(previous).split(/\s+/u).filter(Boolean).map(legacyWord);
      const rightRaw=legacyNormalize(current).split(/\s+/u).filter(Boolean),right=rightRaw.map(legacyWord);
      for(let n=Math.min(22,left.length,right.length);n>=3;n--){
        let matches=0;for(let i=0;i<n;i++)if(closeWord(left[left.length-n+i],right[i]))matches++;
        const threshold=n>=8?.72:n>=5?.8:1;
        if(matches/n>=threshold)return {text:rightRaw.slice(n).join(' '),removed:n};
      }
      return {text:rightRaw.join(' '),removed:0};
    }
    let history='',removed=0;const assembled=[];
    const byStart=new Map(baseline.progress.map(p=>[p.startSeconds,p]));
    const seamDiagnostics=rows.map(row=>{
      const legacy=legacyTrim(history,row.rawText);
      if(legacy.text)history=legacyNormalize(history+' '+legacy.text).split(/\s+/u).slice(-42).join(' ');
      assembled.push(legacy.text);removed+=legacy.removed;
      const old=byStart.get(row.start/16000);
      return {startSeconds:row.start/16000,rawWords:words(row.rawText).length,liveRemoved:row.trimmedWords,legacyRemoved:legacy.removed,hasHistoricalProgress:!!old,historicalWords:words(old?.partialText||'').length,matchesHistoricalAfterLegacy:old?legacyNormalize(old.partialText)===legacyNormalize(legacy.text):null};
    });
    // Re-evaluate the diagnostic policies separately on the identical live decodes.
    // The production release gate uses the actual mergeWindow above.
    const policies=['guarded','strict'].map(policy=>{
      let previous=null,history='';const results=[],reasons={};
      for(const row of rows){
        const r=guardedSeam(previous,row,history,policy);results.push({...r,startSeconds:row.start/16000});
        if(r.text)history=seamNormalize(history+' '+r.text).split(/\s+/u).slice(-42).join(' ');
        reasons[r.reason]=(reasons[r.reason]||0)+1;previous=row;
      }
      const measured=score(seamNormalize(results.map(r=>r.text).join(' ')),liveSeconds);
      return {policy,...measured,regression:measured.wer>before.wer||measured.cer>before.cer,reasons,seams:results.map(({startSeconds,removed,candidate,reason,review,timing})=>({startSeconds,removed,candidate,reason,review,timing}))};
    });
    const diagnostics={rawUnmerged:score(rows.map(r=>r.rawText).join(' '),liveSeconds),legacyAssemblyOnLiveDecodes:score(legacyNormalize(assembled.join(' ')),liveSeconds),legacyWordsRemoved:removed,comparedWindows:seamDiagnostics.filter(r=>r.hasHistoricalProgress).length,matchingHistoricalWindows:seamDiagnostics.filter(r=>r.matchesHistoricalAfterLegacy===true).length,seams:seamDiagnostics,experimentalPolicies:policies};
    const seamDump=dump?rows.map(r=>({start:r.start/16000,end:r.end/16000,rawChunks:r.rawChunks,text:r.text,mergeReason:r.mergeReason})):undefined;
    return {seamDump,config,pcmSha256,referenceWords:words(reference).length,durationSeconds:audio.length/16000,
      preparationSeconds:preparation.seconds,baseline:before,live:after,diagnostics,
      windows:rows.map(r=>({start:r.start/16000,end:r.end/16000,seconds:r.seconds,trimmedWords:r.trimmedWords,needsReview:r.boundaryReview,mergeReason:r.mergeReason,mergePolicy:r.mergePolicy})),
      qualityRegression:after.wer>before.wer||after.cer>before.cer,
      scope:'24 concatenated public read-speech clips with 250 ms silence; no natural meetings, overlapping speakers or guaranteed speaker identities. One warm-cache comparison. CER includes normalized spaces.'};
  },{samples:manifest.samples,dump:process.env.BENCH_DUMP==="1"});
  if(metrics.seamDump){await mkdir(root+"/test-results/metrics",{recursive:true});await writeFile(root+"/test-results/metrics/seam-dump-"+partition+".json",JSON.stringify(metrics.seamDump,null,1));delete metrics.seamDump;}
  if(!third&&!holdout&&!fourth&&metrics.pcmSha256!=='7fe718c681ad415e670337b855f80ed58fc58e86a9a6ba2640753a3ca307180c')throw new Error('Original calibration PCM changed');
  if(holdout&&metrics.pcmSha256!=='93e3677f0f04d54a60e6a5bd89853683d12465cd10d47df8985560e60b21c2d6')throw new Error('Original holdout PCM changed');
  const result={candidate,historical,corpusPartition:partition,manifestSha256:sha(manifestBytes),corpusRevision:manifest.revision,corpusLicense:manifest.license,
    sourceHashes:manifest.samples.map(({file,sha256,referenceSha256,datasetLabel})=>({file,sha256,referenceSha256,datasetLabel})),
    browser:browser.version(),node:process.version,platform:process.platform,arch:process.arch,...metrics,
    externalNetwork:{requests:external.length,hosts:[...new Set(external.map(r=>r.host))],uploads:external.filter(r=>r.body||!['GET','HEAD'].includes(r.method)).length}};
  await mkdir(root+'/test-results/metrics',{recursive:true});
  await writeFile(root+'/test-results/metrics/historical-fleurs-'+(fourth?'fourth':third?'third':holdout?'holdout':'expanded')+'.json',JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result,null,2));
  if(result.externalNetwork.uploads)process.exitCode=3;
  else if(result.qualityRegression)process.exitCode=2;
}finally{await browser?.close();server.close();}
