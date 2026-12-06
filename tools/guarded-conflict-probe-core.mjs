// Diagnostic-only. Does not select a production transcript or change stored data.
import {normalize} from '../live-transcription-core.mjs';
const tokenize=text=>normalize(text).split(/\s+/u).filter(Boolean)
  .map(t=>t.normalize('NFC').toLowerCase().replace(/[\u2212\u2010\u2011]/gu,'-').replace(/[.,;!?]+$/u,''))
  .filter(Boolean);
const contains=(haystack,needle,index)=>needle.every((t,j)=>t===haystack[index+j]);
export function evidence(chunks,phrase,from,to){
  const needle=tokenize(phrase),words=[],bounds=[];
  if(!needle.length)return {context:0,within:0,valid:false};
  for(const s of chunks||[]){
    const [a,b]=s.timestamp||[];
    if(!Number.isFinite(a)||!Number.isFinite(b)||a>b)return {context:0,within:0,valid:false};
    for(const word of tokenize(s.text)){words.push(word);bounds.push([a,b]);}
  }
  let context=0,within=0;
  for(let i=0;i+needle.length<=words.length;i++){
    if(!contains(words,needle,i))continue;
    context++;
    // Segment boundaries only; no invented per-word timestamps.
    if(bounds.slice(i,i+needle.length).every(([a,b])=>a>=from&&b<=to&&b>a))within++;
  }
  return {context,within,valid:true};
}
export function compareCrop(chunks,left,right,from,to){
  const a=evidence(chunks,left,from,to),b=evidence(chunks,right,from,to);
  const contextual=a.context&&b.context?'both':a.context?'left-only':b.context?'right-only':'neither';
  const located=a.within&&b.within?'both':a.within?'left-only':b.within?'right-only':'neither';
  return {left:a,right:b,contextual,located};
}
export function unanimousEarlier(crops){
  // Require two distinct context crops, exactly one earlier-variant occurrence
  // inside the shared interval, and no competing occurrence anywhere in either
  // crop. A positive diagnostic still needs independent validation; never
  // treat repeated model agreement as proof of the correct words.
  return crops.length===2&&new Set(crops.map(x=>x.contextSeconds)).size===2&&crops.every(x=>
    x.left.valid&&x.right.valid&&x.left.within===1&&x.left.context===1&&x.right.context===0);
}
export function summarizeMismatch(left,right){
  const a=normalize(left).split(/\s+/u).filter(Boolean),b=normalize(right).split(/\s+/u).filter(Boolean);
  const result={different:0,symbolic:0,capitalized:0,other:0};
  for(let i=0;i<Math.max(a.length,b.length);i++){
    const x=a[i]||'',y=b[i]||'';
    if(tokenize(x).join(' ')===tokenize(y).join(' '))continue;
    result.different++;
    if(/[\p{N}\p{Sc}%‰‱+−±]/u.test(x+y)||/^[-–—]$/u.test(x)||/^[-–—]$/u.test(y))result.symbolic++;
    else if(/^[«"'(]*[А-ЯЁA-Z]/u.test(x)||/^[«"'(]*[А-ЯЁA-Z]/u.test(y))result.capitalized++;
    else result.other++;
  }
  return result;
}
