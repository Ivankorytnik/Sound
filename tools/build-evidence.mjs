// Publish metrics only. Never copy audio, reference transcripts or recognition output.
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {root} from './test-server.mjs';
const read=async name=>JSON.parse(await readFile(`${root}/test-results/${name}.json`,'utf8'));
const quality=await read('quality-benchmark');
const evidence={
  date:'2026-12-02',baselineCommit:'2902dc850469296499fba16ee4c03e8ab90c5b79',
  quality:{status:quality.status,config:quality.config,duration:quality.duration,
    baseline:{seconds:quality.baseline.seconds,wer:quality.baseline.wer,rtf:quality.baseline.rtf},
    live:{seconds:quality.live.seconds,wer:quality.live.wer,rtf:quality.live.rtf,windows:quality.live.windows},
    limitations:quality.limitations},
  capture:await read('real-capture'),load:await read('load'),browser:await read('browser'),
  resilience:await read('resilience'),export:await read('export'),
  unitTests:{passed:11,command:'npm test'},
  regressionPrograms:{passed:[
    'smoke_test.py','compact_smoke_test.py','meeting_folders_test.py','video_smoke_test.py',
    'live_translate_browser_test.py','live_translate_resilience_test.py','video_recorder_test.py',
    'video_e2e_test.py','video_url_test.py','video_source_test.cjs','live_translate_test.cjs'],
    note:'Manually observed successful local exits; not a claim about a remote CI run.'},
  officialAcceptance:{ids:Array.from({length:18},(_,i)=>`LT-${String(i+1).padStart(2,'0')}`),status:'UNAVAILABLE: numbered checklist text missing from the retrieved original specification'}
};
await mkdir(`${root}/docs`,{recursive:true});await writeFile(`${root}/docs/live-validation-results.json`,JSON.stringify(evidence,null,2)+'\n');
