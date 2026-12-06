// Explicit metric allowlist: never publish generated audio or recognized/reference text.
import {readFile,writeFile} from 'node:fs/promises';
import {root} from './test-server.mjs';
const cases=['base-accurate','base-accurate-russian','tiny-balanced','tiny-fast','tiny-accurate','tiny-max','tiny-noisy','tiny-accurate-offline'];
const measurements=[];
for(const name of cases){
  let r;
  try{r=JSON.parse(await readFile(`${root}/test-results/quality-benchmark-${name}.json`,'utf8'));}
  catch(e){if(e.code==='ENOENT'){measurements.push({case:name,status:'NOT_RUN'});continue;}throw e;}
  const metrics=x=>({wer:x.wer,cer:x.cer,seconds:x.seconds,rtf:x.rtf});
  measurements.push({case:name,status:r.status,config:r.config,duration:r.duration,offlineAfterFirstWindow:!!r.offlineAfterFirstWindow,
    ...(r.status==='MEASURED'?{baseline:metrics(r.baseline),live:metrics(r.live),qualityRegression:r.live.wer>r.baseline.wer}:{reason:r.reason}),limitations:r.limitations});
}
const evidence={date:'2026-12-04',measurements,
  browserCrash:JSON.parse(await readFile(`${root}/test-results/browser-crash.json`,'utf8')),
  limitations:'One synthetic utterance repeated per language. No independent acceptance, multi-speaker/noisy corpus, OS power loss, real full disk or concurrent three-hour conference validation. Timings are individual local observations, not controlled performance statistics.'};
await writeFile(`${root}/docs/live-extended-validation-results.json`,JSON.stringify(evidence,null,2)+'\n');
console.log(measurements.map(r=>({case:r.case,status:r.status,oldWER:r.baseline?.wer,newWER:r.live?.wer})));
