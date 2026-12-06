// Re-run the product merge on saved real Whisper decodes (seam-dump-*.json from
// BENCH_DUMP=1) without new inference. Local diagnostic only; prints numbers.
import {readFile} from 'node:fs/promises';
import {mergeWindow,mergeHistory} from '../live-transcription-core.mjs';
const partition=process.argv[2]||'third';
const manifestName={calibration:'manifest.json',holdout:'holdout-manifest.json',third:'third-manifest.json',fourth:'fourth-manifest.json'}[partition];
const manifest=JSON.parse(await readFile(new URL('../test-results/fleurs-ru-expanded/'+manifestName,import.meta.url)));
const dump=JSON.parse(await readFile(new URL('../test-results/metrics/seam-dump-'+partition+'.json',import.meta.url)));
const clean=t=>t.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu,'').replace(/\s+/g,' ').trim();
const words=t=>clean(t).split(' ').filter(Boolean);
function rate(ref,hyp,characters=false){
  const units=s=>characters?Array.from(clean(s)):words(s),a=units(ref),b=units(hyp);
  let row=Array.from({length:b.length+1},(_,i)=>i);
  for(let i=1;i<=a.length;i++){const next=[i];for(let j=1;j<=b.length;j++)next[j]=Math.min(next[j-1]+1,row[j]+1,row[j-1]+(a[i-1]===b[j-1]?0:1));row=next;}
  return row[b.length]/a.length;
}
const reference=manifest.samples.map(s=>s.reference).join(' ');
const rows=[];
for(const w of dump){
  const text=w.rawChunks.map(c=>c.text).join(' ').trim();
  const row=mergeWindow(rows.at(-1),{start:Math.round(w.start*16000),end:Math.round(w.end*16000),text,precision:'segment',chunks:w.rawChunks},mergeHistory(rows));
  rows.push(row);
}
const hyp=rows.map(r=>r.text).join(' ');
// Historical assembly on the same decodes (shown to equal the historical worker
// output window-for-window on calibration, holdout and third in CI).
const legacyNormalize=t=>String(t||'').replace(/[ \t ]+/gu,' ').replace(/\s+([,.;:!?])/gu,'$1').replace(/([,.;:!?])(?=[А-ЯA-ZЁ])/gu,'$1 ').replace(/\s+/gu,' ').trim();
const legacyWord=t=>String(t||'').toLowerCase().replace(/^[^a-zа-яё0-9]+|[^a-zа-яё0-9]+$/giu,'');
function closeWord(a,b){if(a===b)return true;if(!a||!b||a.length<5||b.length<5||Math.abs(a.length-b.length)>1)return false;let diff=0;for(let i=0;i<Math.min(a.length,b.length);i++){if(a[i]!==b[i])diff++;if(diff>1)return false;}return diff+Math.abs(a.length-b.length)<=1;}
function legacyTrim(previous,current){
  const left=legacyNormalize(previous).split(/\s+/u).filter(Boolean).map(legacyWord);
  const rightRaw=legacyNormalize(current).split(/\s+/u).filter(Boolean),right=rightRaw.map(legacyWord);
  for(let n=Math.min(22,left.length,right.length);n>=3;n--){let m=0;for(let i=0;i<n;i++)if(closeWord(left[left.length-n+i],right[i]))m++;if(m/n>=(n>=8?.72:n>=5?.8:1))return rightRaw.slice(n).join(' ');}
  return rightRaw.join(' ');
}
let history='';const legacy=[];
for(const w of dump){const t=legacyTrim(history,w.rawChunks.map(c=>c.text).join(' '));if(t)history=legacyNormalize(history+' '+t).split(/\s+/u).slice(-42).join(' ');legacy.push(t);}
const old=legacyNormalize(legacy.join(' '));
console.log(JSON.stringify({partition,historicalWer:rate(reference,old),historicalCer:rate(reference,old,true),wer:rate(reference,hyp),cer:rate(reference,hyp,true),reasons:rows.map(r=>r.start/16000+':'+r.mergeReason+':'+r.trimmedWords)}));
