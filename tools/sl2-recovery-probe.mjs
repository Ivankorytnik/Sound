// Diagnostic-only recovery ablation on the observed third corpus.
// No product changes, no fourth inference, no raw audio or text in outputs.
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
    const rows=[],conflicts=[],rawRows=[];
    let session={profile:{chunk:config.chunkSeconds,overlap:config.overlapSeconds},nextStart:0,coveredEnd:0,capturedSamples:audio.length,captureEnded:true},w;
    let inferenceSeconds=0,probeSeconds=0;
    try{
      await run(worker,new Float32Array(1),true,true);
      const expected=new Map([[23,{candidate:7,reason:'whole-utterance'}],[69,{candidate:10,reason:'protected-disagreement'}]]);
      const windows=[];
      while((w=nextWindow(session))){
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
        rawRows.push(current);
        rows.push(row);
        session={...session,nextStart:w.nextStart,coveredEnd:w.end};
      }
      if(windows.length!==11||conflicts.length!==2||session.coveredEnd!==audio.length)throw Error('Target windows incomplete');
      const reference=samples.map(s=>s.reference).join(' ');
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

      const baseline=score(rows.map(r=>r.text).join(' '),inferenceSeconds);
      // Original gate: historical WER/CER, as verified in the prior historical job.
      const historicalGate={wer:0.42961165048543687,cer:0.2265361242403781};
      const expectedLive={wer:0.44902912621359226,cer:0.23970290344361916};
      if(Math.abs(baseline.wer-expectedLive.wer)>1e-12||Math.abs(baseline.cer-expectedLive.cer)>1e-12)
        throw Error('Frozen third baseline failed reproduction; no comparative claim');
      const target=referenceClips.find(c=>Math.abs(c.from-27.44)<.011&&Math.abs(c.to-41.3)<.011);
      if(!target||words(target.text).length!==22)throw Error('Target coverage reference mismatch');
      // Bounded local comparison: evaluate every plausible contiguous hypothesis span.
      // This is a coverage indicator, not word alignment or a production gate.
      function localCoverage(text){
        const needle=words(target.text),hay=words(text);
        if(!hay.length)return {minEdits:needle.length,exact:0,words:0};
        let min=needle.length,exact=0;
        for(let i=0;i<hay.length;i++){
          for(let len=Math.max(1,needle.length-8);len<=needle.length+8&&i+len<=hay.length;len++){
            const hyp=hay.slice(i,i+len).join(' ');
            const edits=Math.round(rate(target.text,hyp)*needle.length);
            min=Math.min(min,edits);
            if(edits===0)exact++;
          }
        }
        // Short hypotheses must not appear better just because no full span exists.
        min=Math.min(min,Math.round(rate(target.text,text)*needle.length));
        return {minEdits:min,exact,words:hay.length};
      }
      const original=rawRows.find(r=>r.start===23*16000);
      if(!original||original.end!==50*16000)throw Error('Unexpected original window');
      const next=rawRows.find(r=>r.start===46*16000);
      if(!next)throw Error('Missing following window');
      const probeWorker=new Worker('./transcription-worker.js',{type:'module'});
      const candidates=[];
      try{
        await run(probeWorker,new Float32Array(1),true,true);
        const plans=[
          {name:'unique-suffix-diagnostic',intervals:[[27,50]],scope:'Sensitivity only: no overlap, original seven words excluded from assembled trial; not a safe candidate'},
          {name:'bounded-split-overlap',intervals:[[23,38.5],[34.5,50]],scope:'Full original PCM coverage with two bounded windows and unchanged merge guards'}
        ];
        for(const plan of plans){
          const replacement=[];let seconds=0;
          for(const [a,b] of plan.intervals){
            const start=Math.round(a*16000),end=Math.round(b*16000);
            const r=await run(probeWorker,audio.subarray(start,end),true);seconds+=r.seconds;
            replacement.push({start,end,nextStart:end,text:r.output.text,precision:'segment',
              chunks:r.output.chunks.map(c=>({...c,timestamp:c.timestamp.map(t=>t+a)})),
              diagnosticSeconds:r.seconds,meta:r.output.meta});
          }
          // Reassemble all original rows in order. Only replace the target raw
          // window in this experimental view. Baseline rows stay untouched.
          const all=rawRows.flatMap(r=>r===original?replacement:[r]),out=[];
          for(const raw of all)out.push(mergeWindow(out.at(-1),raw,mergeHistory(out)));
          const measured=score(out.map(r=>r.text).join(' '),inferenceSeconds+seconds);
          const affected=out.filter(r=>r.start>=23*16000&&r.start<=46*16000);
          candidates.push({name:plan.name,scope:plan.scope,intervals:plan.intervals,
            metrics:measured,extraInferenceSeconds:seconds,
            historicalThresholdsMet:measured.wer<=historicalGate.wer&&measured.cer<=historicalGate.cer,
            localRawCoverage:localCoverage(replacement.map(r=>r.text).join(' ')),
            localAssembledCoverage:localCoverage(affected.map(r=>r.text).join(' ')),
            affectedWindows:affected.map(r=>({start:r.start/16000,end:r.end/16000,
              reason:r.mergeReason??null,trimmed:r.trimmedWords,review:r.boundaryReview,
              words:words(r.text).length,rawWords:words(r.rawText).length,precision:r.precision})),
            decodes:replacement.map(r=>({start:r.start/16000,end:r.end/16000,words:words(r.text).length,
              skipped:r.meta.skipped,retried:r.meta.retried,seconds:r.diagnosticSeconds}))});
        }
      }finally{probeWorker.terminate();}
      return {config,pcmSha256,windows,baseline,historicalGate,
        target:{from:target.from,to:target.to,referenceWords:words(target.text).length,
          originalRawCoverage:localCoverage(original.text),
          originalAssembledCoverage:localCoverage(rows.filter(r=>r.start>=23*16000&&r.start<=46*16000).map(r=>r.text).join(' '))},
        candidates,scope:'Targeted observed-third ablation only; historical gate metrics are prior verified values. No corpus tuning claim, no product acceptance, no fourth inference.'};
    }finally{worker.terminate();}
  },{samples:manifest.samples});
  const uploads=external.filter(r=>r.body||!['GET','HEAD'].includes(r.method)).length;
  if(uploads)throw Error('Unexpected browser upload; abort');
  const result={candidate,...metrics,externalNetwork:{requests:external.length,uploads}};
  await mkdir(root+'/test-results/metrics',{recursive:true});
  await writeFile(root+'/test-results/metrics/sl2-recovery-evidence.json',JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result));
}finally{await browser?.close();server.close();}
