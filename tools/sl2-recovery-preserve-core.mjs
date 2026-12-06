// Diagnostic prototype only. Never removes original committed text.
// Trigger needs an exact adjacent whole-window repeat, plus unshared active PCM.
// No corpus words, absolute seam times, Vosk, or reference access.
import {normalize} from '../live-transcription-core.mjs';
const RATE=16000;
const tokens=t=>normalize(t).split(/\s+/u).filter(Boolean);
export function planRecovery(previous,row){
  if(!previous||row.mergeReason!=='whole-utterance'||row.precision!=='segment'||previous.precision!=='segment')return null;
  if(![previous.start,previous.end,row.start,row.end,row.nextStart].every(Number.isSafeInteger)||
    !(previous.start<row.start&&row.start<previous.end&&previous.end<row.end))return null;
  const words=tokens(row.rawText),left=tokens(previous.text);
  if(words.length<3||left.length<words.length||normalize(row.text)!==normalize(row.rawText)||
    !words.every((w,i)=>w===left[left.length-words.length+i]))return null;
  const start=previous.end,end=Math.min(row.end,row.nextStart);
  if(end-start<8*RATE)return null;
  return {start,end};
}
export function activity(pcm){
  if(!(pcm instanceof Float32Array)||!pcm.length||!pcm.every(Number.isFinite))throw Error('Invalid recovery PCM');
  let square=0,n=0,active=0,frames=0;
  const step=pcm.length>64000?4:1;
  for(let i=0;i<pcm.length;i+=step){square+=pcm[i]**2;n++;}
  for(let i=0;i<pcm.length;i+=6400){
    let s=0,k=0;for(let j=i;j<Math.min(pcm.length,i+6400);j+=4){s+=pcm[j]**2;k++;}
    if(Math.sqrt(s/k)>=.006)active++;frames++;
  }
  const rms=Math.sqrt(square/n),activeRatio=active/frames;
  return {rms,activeRatio,shouldRetry:rms>=.0035||activeRatio>=.08};
}
export function appendRecovery(row,plan,result,expected){
  const keep=reason=>({...row,recovery:{state:'unresolved',reason,plan},boundaryReview:true});
  if(!result||!normalize(result.text))return keep('empty');
  if(result.meta?.modelId!==expected.modelId||result.meta?.device!==expected.preferredDevice)return keep('backend-mismatch');
  const chunks=result.chunks||[],a=plan.start/RATE,b=plan.end/RATE;
  if(!chunks.length||normalize(chunks.map(c=>c.text).join(' '))!==normalize(result.text))return keep('unaligned');
  let last=-Infinity;
  for(const c of chunks){
    const [x,y]=c.timestamp||[];
    if(!Number.isFinite(x)||!Number.isFinite(y)||x<a-1e-6||y>b+1e-6||x>=y||x<last)return keep('invalid-timing');
    last=x;
  }
  // This is a reviewable experimental text view, not an accepted automatic
  // correction. Original row, raw decode and segment timings remain unchanged.
  return {...row,text:normalize(row.text+' '+result.text),boundaryReview:true,
    recovery:{state:'appended-for-review',plan,text:result.text,chunks,meta:result.meta}};
}
