// Same fixed public holdout and Whisper config as the historical benchmark.
// This diagnostic NEVER changes the product output, quality gate or user data.
import {chromium} from 'playwright';
import {serve,root} from './test-server.mjs';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
const candidate=execFileSync('git',['-C',root,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
const sha=x=>createHash('sha256').update(x).digest('hex');
const manifest=JSON.parse(await readFile(root+'/test-results/fleurs-ru-expanded/holdout-manifest.json','utf8'));
const calibration=JSON.parse(await readFile(root+'/test-results/fleurs-ru-expanded/manifest.json','utf8'));
if(manifest.revision!=='70bb2e84b976b7e960aa89f1c648e09c59f894dd'||manifest.samples.length!==24)throw new Error('Holdout mismatch');
const seen=new Set(calibration.samples.map(s=>s.referenceSha256));
for(const item of manifest.samples){
  if(seen.has(item.referenceSha256)||!/^test-results\/fleurs-ru-expanded\/[0-9]+\.wav$/.test(item.file)||sha(await readFile(root+'/'+item.file))!==item.sha256||sha(item.reference)!==item.referenceSha256)throw new Error('Holdout integrity mismatch');
}
const {server,url}=await serve({port:8776});let browser;
const external=[];
try{
  browser=await chromium.launch({headless:true});
  const context=await browser.newContext({serviceWorkers:'block'}),page=await context.newPage();
  context.on('request',r=>{const target=new URL(r.url());if(['http:','https:'].includes(target.protocol)&&target.origin!==url)external.push({host:target.host,method:r.method(),body:!!r.postDataBuffer()});});
  await page.goto(url+'/?offline=0');
  const metrics=await page.evaluate(async({samples})=>{
    const {nextWindow,mergeWindow,mergeHistory,guardedSeam,normalize}=await import('./live-transcription-core.mjs');
    const {compareCrop,unanimousEarlier,summarizeMismatch,compareReferenceClips,compareCriticalTokens}=await import('./tools/guarded-conflict-probe-core.mjs');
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
    const referenceClips=[];
    for(let i=0;i<clips.length;i++){const clip=clips[i];audio.set(clip,offset);referenceClips.push({from:offset/16000,to:(offset+clip.length)/16000,text:samples[i].reference});offset+=clip.length+4000;}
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
    if(pcmSha256!=='93e3677f0f04d54a60e6a5bd89853683d12465cd10d47df8985560e60b21c2d6')throw new Error('Holdout PCM changed');
    const worker=new Worker('./transcription-worker.js',{type:'module'});
    const rows=[],conflicts=[];
    let session={profile:{chunk:config.chunkSeconds,overlap:config.overlapSeconds},nextStart:0,coveredEnd:0,capturedSamples:audio.length,captureEnded:true},w;
    let inferenceSeconds=0,probeSeconds=0;
    try{
      await run(worker,new Float32Array(1),true,true);
      while((w=nextWindow(session))){
        const r=await run(worker,audio.subarray(w.start,w.end),true);inferenceSeconds+=r.seconds;
        const previous=rows.at(-1),history=mergeHistory(rows);
        const current={...w,text:r.output.text,precision:'segment',
          chunks:r.output.chunks.map(c=>({...c,timestamp:c.timestamp.map(t=>t+w.start/16000)}))};
        const row=mergeWindow(previous,current,history);
        if(row.mergeReason==='protected-disagreement'){
          const decision=guardedSeam(previous,current,history);
          const n=decision.candidate;
          if(n<=0)throw new Error('Protected conflict without candidate');
          const left=normalize(history).split(/\s+/u).slice(-n).join(' '),right=normalize(current.text).split(/\s+/u).slice(0,n).join(' ');
          const from=w.start/16000,to=Math.min(previous.end,current.end)/16000,crops=[];
          // Predeclared 3s and 5s context either side, same model and profile,
          // no reference information used to choose or classify the crop.
          for(const contextSeconds of [3,5]){
            const a=Math.max(0,w.start-contextSeconds*16000),b=Math.min(audio.length,Math.min(previous.end,current.end)+contextSeconds*16000);
            if(b<=a)throw new Error('Invalid diagnostic crop');
            const probe=await run(worker,audio.subarray(a,b),true);probeSeconds+=probe.seconds;
            const chunks=probe.output.chunks.map(c=>({...c,timestamp:c.timestamp.map(t=>t+a/16000)}));
            const evidence=compareCrop(chunks,left,right,from,to);
            crops.push({contextSeconds,cropStart:a/16000,cropEnd:b/16000,seconds:probe.seconds,...evidence,criticalTokens:compareCriticalTokens(chunks,left,right,from,to)});
          }
          conflicts.push({startSeconds:from,sharedEnd:to,candidateWords:n,mismatch:summarizeMismatch(left,right),referenceClips:compareReferenceClips(referenceClips,left,right,from,to),crops,earlierVariantSupported:unanimousEarlier(crops)});
        }
        rows.push(row);
        session={...session,nextStart:w.nextStart,coveredEnd:w.end};
      }
    }finally{worker.terminate();}
    if(session.coveredEnd!==audio.length)throw new Error('Incomplete probe run');
    return {config,pcmSha256,durationSeconds:audio.length/16000,windows:rows.length,inferenceSeconds,probeSeconds,
      conflicts,conflictCount:conflicts.length,supportedEarlier:conflicts.filter(c=>c.earlierVariantSupported).length,
      scope:'Diagnostic only. Same public read-speech holdout. Model agreement is not ground truth. No automatic trimming or product changes.'};
  },{samples:manifest.samples});
  const result={candidate,...metrics,externalNetwork:{requests:external.length,uploads:external.filter(r=>r.body||!['GET','HEAD'].includes(r.method)).length}};
  await mkdir(root+'/test-results/metrics',{recursive:true});
  await writeFile(root+'/test-results/metrics/guarded-holdout-probe.json',JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result,null,2));
  if(result.externalNetwork.uploads)process.exitCode=3;
}finally{await browser?.close();server.close();}
