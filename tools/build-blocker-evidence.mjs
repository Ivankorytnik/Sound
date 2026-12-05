// Metrics allowlist: original audio and all recognized/reference text stay local.
import {readFile,writeFile} from 'node:fs/promises';
import {root} from './test-server.mjs';
const read=async n=>JSON.parse(await readFile(`${root}/test-results/${n}.json`,'utf8'));
const measurements=[];
for(const name of ['tiny-accurate-webgpu','small-accurate']){
  const r=await read(`quality-benchmark-${name}`),metrics=x=>({wer:x.wer,cer:x.cer,seconds:x.seconds,rtf:x.rtf});
  measurements.push({case:name,status:r.status,config:r.config,duration:r.duration,
    ...(r.status==='MEASURED'?{baseline:metrics(r.baseline),live:metrics(r.live),qualityRegression:r.live.wer>r.baseline.wer}:{reason:r.reason})});
}
const evidence={date:'2026-12-05',measurements,archiveIntegrity:await read('archive-integrity'),browserCrash:await read('browser-crash'),offlineRestart:await read('offline-restart'),archiveLoad:await read('archive-load'),limitations:'Synthetic test data; local timing observations under variable host load, including other tests, not controlled performance statistics. Large-v3-Turbo, actual three-hour conference, physical disk exhaustion and OS power loss not validated.'};
await writeFile(`${root}/docs/live-blocker-validation-results.json`,JSON.stringify(evidence,null,2)+'\n');
console.log(measurements.map(r=>({case:r.case,status:r.status,oldWER:r.baseline?.wer,newWER:r.live?.wer})));
