// Real local inference only. Downloads public runtime/model weights; never uploads audio.
import {chromium} from 'playwright';
import {serve,root} from './test-server.mjs';
import {mkdir,writeFile} from 'node:fs/promises';
const {server,url}=await serve({port:8771});let browser;
try{
  browser=await chromium.launch({channel:'chrome',headless:true});const page=await browser.newPage();
  page.on('console',m=>{if(m.text().startsWith('BENCH'))console.log(m.text());});
  await page.goto(url);await page.waitForSelector('#liveProcessingMode');
  const result=await page.evaluate(async()=>{
    const {nextWindow,mergeWindow}=await import('./live-transcription-core.mjs');
    const ctx=new AudioContext(),buffer=await ctx.decodeAudioData(await (await fetch('./fixtures/speech-only/speech-normal.ogg')).arrayBuffer());
    const offline=new OfflineAudioContext(1,Math.ceil(buffer.duration*16000),16000),src=offline.createBufferSource();src.buffer=buffer;src.connect(offline.destination);src.start();
    const sample=(await offline.startRendering()).getChannelData(0);await ctx.close();
    const audio=new Float32Array(sample.length*4);for(let i=0;i<4;i++)audio.set(sample,i*sample.length);
    const reference=Array(4).fill('Good morning everyone. We need to discuss the delivery schedule for next week. The new office will open in March.').join(' ');
    const config={modelId:'onnx-community/whisper-tiny',preferredDevice:'wasm',language:'english',quality:'accurate',chunkSeconds:27,overlapSeconds:4,useVad:true,vadThreshold:.0035,detailedTimestamps:true,cleanup:'standard'};
    async function run(worker,samples,live){return new Promise((resolve,reject)=>{
      const jobId=crypto.randomUUID(),begin=performance.now();
      const timer=setTimeout(()=>reject(new Error('Real model benchmark timeout (180 seconds)')),180000);
      worker.onmessage=({data})=>{
        if(data.jobId!==jobId)return;
        if(['engine','backend-fallback','error'].includes(data.type))console.log('BENCH '+JSON.stringify(data));
        if(data.type==='result'){clearTimeout(timer);resolve({output:data.output,seconds:(performance.now()-begin)/1000});}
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
    let session={profile:{chunk:27,overlap:4},nextStart:0,coveredEnd:0,capturedSamples:audio.length,captureEnded:true},w;
    try{
      while((w=nextWindow(session))){
        const r=await run(worker,audio.slice(w.start,w.end),true);seconds+=r.seconds;
        rows.push(mergeWindow(rows.at(-1),{...w,text:r.output.text,precision:'segment',chunks:r.output.chunks.map(c=>({...c,timestamp:c.timestamp.map(t=>t+w.start/16000)}))}));
        session={...session,nextStart:w.nextStart,coveredEnd:w.end};
      }
    }finally{worker.terminate();}
    function wer(ref,hyp){const a=ref.toLowerCase().replace(/[^a-z0-9 ]/g,'').split(/\s+/).filter(Boolean),b=hyp.toLowerCase().replace(/[^a-z0-9 ]/g,'').split(/\s+/).filter(Boolean);let row=Array.from({length:b.length+1},(_,i)=>i);for(let i=1;i<=a.length;i++){let next=[i];for(let j=1;j<=b.length;j++)next[j]=Math.min(next[j-1]+1,row[j]+1,row[j-1]+(a[i-1]===b[j-1]?0:1));row=next;}return row[b.length]/a.length;}
    const text=rows.map(r=>r.text).join(' '),duration=audio.length/16000;
    return {status:'MEASURED',config,duration,reference,coldStartSeconds,baseline:{...baseline,wer:wer(reference,baseline.output.text),rtf:baseline.seconds/duration},live:{text,seconds,wer:wer(reference,text),rtf:seconds/duration,windows:rows.length},limitations:'Synthetic English only; one warm-cache run each, including model initialization. Live windows submitted immediately, not paced like a meeting. Not conference load or a statistically robust speed claim.'};
  });
  await mkdir(`${root}/test-results`,{recursive:true});await writeFile(`${root}/test-results/quality-benchmark.json`,JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
}finally{await browser?.close();server.close();}
