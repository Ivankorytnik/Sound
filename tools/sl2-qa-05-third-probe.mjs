// SL2-QA-05: reconstruct first four windows of frozen third corpus; diagnostic only.
// No product changes, no quality scoring, no fourth-corpus inference.
import {chromium} from 'playwright';
import {serve,root} from './test-server.mjs';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
const candidate=execFileSync('git',['-C',root,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
const sha=x=>createHash('sha256').update(x).digest('hex');
const bytes=await readFile(root+'/test-results/fleurs-ru-expanded/third-manifest.json');
const manifest=JSON.parse(bytes),frozen=JSON.parse(await readFile(root+'/docs/speechlab-third-manifest-evidence.json','utf8'));
const expected='2d7f68c92b8037cb2927164978a7008b6723e8e358fb180062aef5ad4d3d0e7c';
if(manifest.revision!=='70bb2e84b976b7e960aa89f1c648e09c59f894dd'||manifest.partition!=='third'||manifest.samples.length!==24||
  frozen.manifestSha256!==expected||sha(bytes)!==expected||frozen.samples.length!==24||
  manifest.samples.some((s,i)=>['file','sha256','referenceSha256','datasetLabel'].some(k=>s[k]!==frozen.samples[i][k])))throw Error('Frozen third changed');
for(const item of manifest.samples){
  if(!/^test-results\/fleurs-ru-expanded\/[0-9]+\.wav$/.test(item.file)||sha(await readFile(root+'/'+item.file))!==item.sha256||sha(item.reference)!==item.referenceSha256)throw Error('Corpus checksum mismatch');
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
    const {compareCrop,compareReferenceClips,compareCriticalTokens}=await import('./tools/guarded-conflict-probe-core.mjs');
    const {rawDifferences,boundaryEvidence,acousticSummary}=await import('./tools/sl2-qa-05-probe-core.mjs');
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
    function run(worker,pcm,live=false,prepareOnly=false,diagnosticNoVad=false){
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
        worker.postMessage({type:'transcribe',jobId,live,prepareOnly,...config,useVad:diagnosticNoVad?false:config.useVad,audioBuffer:copy.buffer},[copy.buffer]);
      });
    }
    if(pcmSha256!=='4210299df8db9e927107581554716e5250cec8fa5737c4b34a2dbd43f7948f84')throw new Error('Third PCM changed');
    const worker=new Worker('./transcription-worker.js',{type:'module'});
    const rows=[],conflicts=[];
    let session={profile:{chunk:config.chunkSeconds,overlap:config.overlapSeconds},nextStart:0,coveredEnd:0,capturedSamples:audio.length,captureEnded:true},w;
    let inferenceSeconds=0,probeSeconds=0;
    try{
      await run(worker,new Float32Array(1),true,true);
      const expected=new Map([[23,{candidate:7,reason:'whole-utterance'}],[69,{candidate:10,reason:'protected-disagreement'}]]);
      const windows=[];
      while((w=nextWindow(session))&&w.start<=69*16000){
        const r=await run(worker,audio.subarray(w.start,w.end),true);inferenceSeconds+=r.seconds;
        const previous=rows.at(-1),history=mergeHistory(rows);
        const current={...w,text:r.output.text,precision:'segment',
          chunks:r.output.chunks.map(c=>({...c,timestamp:c.timestamp.map(t=>t+w.start/16000)}))};
        const row=mergeWindow(previous,current,history),from=w.start/16000;
        const exp=expected.get(from);
        windows.push({start:from,end:w.end/16000,reason:row.mergeReason,trimmed:row.trimmedWords,rawWords:normalize(current.text).split(/\s+/u).filter(Boolean).length});
        if(exp){
          const decision=guardedSeam(previous,current,history),n=decision.candidate;
          if(row.mergeReason!==exp.reason||decision.reason!==exp.reason||n!==exp.candidate||row.trimmedWords!==0)
            throw Error('Observed seam does not reproduce at '+from+'; do not infer from a changed decode');
          const left=normalize(history).split(/\s+/u).slice(-n).join(' '),right=normalize(current.text).split(/\s+/u).slice(0,n).join(' ');
          const to=Math.min(previous.end,current.end)/16000,crops=[];
          // Boundary-aligned and contextual crops predeclared before inference.
          // Whole-window inference runs first in original order; probe uses separate worker below.
          conflicts.push({from,to,n,reason:exp.reason,left,right,previous,current});
        }
        rows.push(row);
        session={...session,nextStart:w.nextStart,coveredEnd:w.end};
      }
      if(windows.length!==4||conflicts.length!==2)throw Error('Target windows incomplete');
      // Keep crop inference separate from original window inference and its cache/state.
      const probeWorker=new Worker('./transcription-worker.js',{type:'module'});
      try{
        await run(probeWorker,new Float32Array(1),true,true);
        const results=[];
        for(const x of conflicts){
          const {from,to,n,reason,left,right,previous,current}=x,crops=[];
          for(const [name,a,b] of [
            ['before',Math.max(0,from-5),from],
            ['shared',from,to],
            ['after',to,Math.min(audio.length/16000,to+5)],
            ['context3',Math.max(0,from-3),Math.min(audio.length/16000,to+3)],
            ['context5',Math.max(0,from-5),Math.min(audio.length/16000,to+5)]]){
            const pcm=audio.subarray(Math.round(a*16000),Math.round(b*16000));
            if(!pcm.length)throw Error('Empty diagnostic crop');
            const r=await run(probeWorker,pcm,true);probeSeconds+=r.seconds;
            const chunks=r.output.chunks.map(c=>({...c,timestamp:c.timestamp.map(t=>t+a)}));
            const skipped=r.output?.meta?.totalChunks>0&&r.output.meta.skipped===r.output.meta.totalChunks;
            let noVad=null;
            if(skipped){
              const verified=await run(probeWorker,pcm,true,false,true);probeSeconds+=verified.seconds;
              const verifiedChunks=verified.output.chunks.map(c=>({...c,timestamp:c.timestamp.map(t=>t+a)}));
              noVad={diagnosticOnly:true,seconds:verified.seconds,meta:verified.output.meta,
                comparison:compareCrop(verifiedChunks,left,right,from,to),
                segmentIntervals:verifiedChunks.map(c=>({timestamp:c.timestamp,words:normalize(c.text).split(/\s+/u).filter(Boolean).length})),
                criticalTokens:compareCriticalTokens(verifiedChunks,left,right,from,to)};
            }
            crops.push({name,from:a,to:b,seconds:r.seconds,skipped,meta:r.output.meta,noVad,acoustic:acousticSummary(pcm),
              comparison:compareCrop(chunks,left,right,from,to),
              segmentIntervals:chunks.map(c=>({timestamp:c.timestamp,words:normalize(c.text).split(/\s+/u).filter(Boolean).length})),
              criticalTokens:compareCriticalTokens(chunks,left,right,from,to)});
          }
          const clipEvidence=referenceClips.filter(c=>c.to>from-5&&c.from<to+5).map(c=>({
            from:c.from,to:c.to,shared:c.to>from&&c.from<to,
            comparison:compareReferenceClips([c],left,right,c.from,c.to)}));
          results.push({startSeconds:from,sharedEnd:to,candidateWords:n,reason,
            rawDifferences:rawDifferences(left,right),sameRawPhrase:left===right,
            leftBoundary:boundaryEvidence(previous,left,'suffix',from,to),
            rightBoundary:boundaryEvidence(current,right,'prefix',from,to),
            referenceShared:compareReferenceClips(referenceClips,left,right,from,to),
            referenceContext:compareReferenceClips(referenceClips,left,right,Math.max(0,from-5),to+5),
            clipEvidence,crops});
        }
        return {config,pcmSha256,durationSeconds:audio.length/16000,windows,inferenceSeconds,probeSeconds,conflicts:results,
          scope:'Diagnostic only. Full reference clips and ASR segment intervals, not word alignment. Crop ASR and energy are not independent ground truth. No trimming decision or fourth inference.'};
      }finally{probeWorker.terminate();}
    }finally{worker.terminate();}
  },{samples:manifest.samples});
  const result={candidate,...metrics,externalNetwork:{requests:external.length,uploads:external.filter(r=>r.body||!['GET','HEAD'].includes(r.method)).length}};
  await mkdir(root+'/test-results/metrics',{recursive:true});
  await writeFile(root+'/test-results/metrics/sl2-qa-05-third-probe.json',JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result,null,2));
  if(result.externalNetwork.uploads)process.exitCode=3;
}finally{await browser?.close();server.close();}
