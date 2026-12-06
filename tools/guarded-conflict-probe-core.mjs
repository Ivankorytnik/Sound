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


// Reference-aware diagnostics on the public corpus only. The reference spans
// are complete clips, NOT word timestamps. No variant is selected for product.
function occurrences(words,needle){
  if(!needle.length)return 0;
  let count=0;
  for(let i=0;i+needle.length<=words.length;i++)if(contains(words,needle,i))count++;
  return count;
}
function editDistance(a,b){
  let row=Array.from({length:b.length+1},(_,i)=>i);
  for(let i=0;i<a.length;i++){
    const next=[i+1];
    for(let j=0;j<b.length;j++)next.push(Math.min(row[j+1]+1,next[j]+1,row[j]+Number(a[i]!==b[j])));
    row=next;
  }
  return row[b.length];
}
function bestReferenceDistance(words,needle){
  if(!words.length||!needle.length)return null;
  let best=needle.length;
  for(let i=0;i<words.length;i++){
    for(let size=1;size<=Math.min(words.length-i,2*needle.length);size++){
      best=Math.min(best,editDistance(needle,words.slice(i,i+size)));
    }
  }
  return best;
}
function tokenShape(t){
  return {present:!!t,digits:(t.match(/\p{N}/gu)||[]).length,
    sign:/[+−±-]/u.test(t),currency:/\p{Sc}/u.test(t),percent:/[%‰‱]/u.test(t),
    betweenDigits:/\p{N}[.,:/-]\p{N}/u.test(t)};
}
export function differingTokens(left,right){
  const a=tokenize(left),b=tokenize(right),out=[];
  for(let i=0;i<Math.max(a.length,b.length);i++){
    const x=a[i]||'',y=b[i]||'';
    if(x===y)continue;
    out.push({index:i,left:x,right:y});
  }
  return out;
}
function symbolEvidence(t){
  const marks=[];
  for(const [i,c] of Array.from(t).entries()){
    if(!/[-+−±–—‐‑%‰‱]|\p{Sc}/u.test(c))continue;
    const chars=Array.from(t),prev=chars[i-1]||'',next=chars[i+1]||'';
    marks.push({codePoint:'U+'+c.codePointAt(0).toString(16).toUpperCase().padStart(4,'0'),
      standalone:chars.length===1,betweenLetters:/\p{L}/u.test(prev)&&/\p{L}/u.test(next),
      beforeLetter:/\p{L}/u.test(next),afterLetter:/\p{L}/u.test(prev),
      adjacentDigit:/\p{N}/u.test(prev+next)});
  }
  return marks;
}
export function compareReferenceClips(clips,left,right,from,to){
  if(!Number.isFinite(from)||!Number.isFinite(to)||from>=to)throw new Error('Invalid shared interval');
  if(!clips.every(c=>Number.isFinite(c.from)&&Number.isFinite(c.to)&&c.from<c.to&&typeof c.text==='string'))throw new Error('Invalid reference clip');
  const selected=clips.filter(c=>c.to>from&&c.from<to).sort((a,b)=>a.from-b.from);
  const words=tokenize(selected.map(c=>c.text).join(' '));
  const measure=phrase=>{
    const needle=tokenize(phrase);
    return {exactOccurrences:occurrences(words,needle),minTokenEditDistance:bestReferenceDistance(words,needle)};
  };
  return {scope:'Full intersecting public reference clips only, no word-level localization or selection',
    clipCount:selected.length,referenceWords:words.length,left:measure(left),right:measure(right),
    differences:differingTokens(left,right).map(({index,left:x,right:y})=>{
      const dx=x.match(/\p{N}/gu)||[],dy=y.match(/\p{N}/gu)||[];
      return {index,leftShape:tokenShape(x),rightShape:tokenShape(y),
        // Only enumerate predefined symbol classes, not lexical characters or text.
        // This distinguishes hyphenation from plus/minus and standalone punctuation.
        leftSymbols:symbolEvidence(x),rightSymbols:symbolEvidence(y),
        sameLetters:x.replace(/[^\p{L}]/gu,'')===y.replace(/[^\p{L}]/gu,''),
        sameNonemptyDigitSequence:dx.length>0&&dy.length>0&&dx.join('')===dy.join(''),
        leftTokenOccurrences:occurrences(words,tokenize(x)),rightTokenOccurrences:occurrences(words,tokenize(y))};
    })};
}
export function compareCriticalTokens(chunks,left,right,from,to){
  return differingTokens(left,right).map(({index,left:x,right:y})=>({
    index,left:evidence(chunks,x,from,to),right:evidence(chunks,y,from,to)
  }));
}
