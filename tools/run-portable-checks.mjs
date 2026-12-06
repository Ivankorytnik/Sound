// Same Node/Playwright checks on Windows, macOS and Linux; no absolute local paths.
import {spawnSync} from 'node:child_process';
import {mkdir,writeFile} from 'node:fs/promises';
import {root} from './test-server.mjs';
const cases=[
  ['unit',['--test','live-transcription-core.test.mjs','live-transcription-mixed-precision.test.mjs','live-transcription-store.test.mjs','live-transcription-archive-store.test.mjs']],
  ...['live-browser-test','live-resilience-test','live-browser-crash-test','live-archive-integrity-test','offline-shell-test','live-storage-load-test','live-archive-load-test'].map(n=>[n,[`tools/${n}.mjs`]])
];
const report={platform:process.platform,arch:process.arch,node:process.version,startedAt:new Date().toISOString(),asr:'MOCKED or absent; no recognition-quality claim',checks:cases.map(([name])=>({name,status:'NOT_RUN'}))};
await mkdir(`${root}/test-results`,{recursive:true});
for(let i=0;i<cases.length;i++){
  const [name,args]=cases[i];console.log(`Portable check: ${name}`);
  const started=Date.now(),result=spawnSync(process.execPath,args,{cwd:root,env:{...process.env,CI:'1'},stdio:'inherit',timeout:15*60*1000});
  report.checks[i]={name,status:result.status===0?'PASS':'FAILED',exitCode:result.status,seconds:(Date.now()-started)/1000,error:result.error?.message};
  await writeFile(`${root}/test-results/portable-checks-${process.platform}.json`,JSON.stringify(report,null,2)+'\n');
  if(result.status!==0){process.exitCode=1;break;}
}
console.log(JSON.stringify(report,null,2));
