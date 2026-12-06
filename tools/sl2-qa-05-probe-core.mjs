// Diagnostic-only: return counts and intervals, never corpus words.
// Segment times are NOT word times. No decision to trim is made here.
import {normalize} from '../live-transcription-core.mjs';
const tokens=t=>normalize(t).split(/\s+/u).filter(Boolean);
const lexical=t=>t.normalize('NFC').toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu,'');
const number=/^(?:нол|нул|один|одна|одно|одну|дв[аеух]|тр[иеё]|четыр|пят|шест|сем[ьи]|восем|девят|десят|двадц|тридц|сорок|сто$|ста$|сот|тысяч|миллион|миллиард|перв|втор|трет|минус|плюс|полтор|дроб|цел|недел|zero$|one$|two$|three$|four$|five$|six$|seven$|eight$|nine$|ten$|hundred|thousand|million|billion|minus|plus)/iu;
const negation=/^(?:не|нет|ни|без|нельзя|not|no|never|without|cannot)$/iu;
const unit=/^(?:рубл|копе|доллар|евро|процент|январ|феврал|март|апрел|ма[йя]|июн|июл|август|сентябр|октябр|ноябр|декабр)/iu;
function shape(t){
  const k=lexical(t);
  return {letters:(t.match(/\p{L}/gu)||[]).length,digits:(t.match(/\p{N}/gu)||[]).length,
    numberWord:number.test(k),unitOrMonth:unit.test(k),negation:negation.test(k),
    capitalized:/^[«"'(]*[А-ЯЁA-Z]/u.test(t),allCaps:/^[А-ЯЁA-Z]{2,}$/u.test(t),
    marks:Array.from(t).flatMap((c,i)=>/[-+−±–—‐‑%‰‱]|\p{Sc}/u.test(c)?
      [{index:i,codePoint:'U+'+c.codePointAt(0).toString(16).toUpperCase().padStart(4,'0'),standalone:Array.from(t).length===1}]:[])};
}
export function rawDifferences(left,right){
  const a=tokens(left),b=tokens(right),out=[];
  for(let i=0;i<Math.max(a.length,b.length);i++){
    const x=a[i]||'',y=b[i]||'';
    if(x===y)continue;
    out.push({index:i,left:shape(x),right:shape(y),sameLexical:lexical(x)===lexical(y),
      sameCaseFold:x.normalize('NFC').toLowerCase()===y.normalize('NFC').toLowerCase(),
      sameDigits:x.replace(/[^\p{N}]/gu,'')===y.replace(/[^\p{N}]/gu,'')});
  }
  return out;
}
export function boundaryEvidence(row,phrase,side,from,to){
  if(!['suffix','prefix'].includes(side)||!Number.isFinite(from)||!Number.isFinite(to)||from>=to)throw Error('Invalid boundary');
  const chunks=row.chunks||[],needle=tokens(phrase),words=[];
  let last=-Infinity;
  for(const s of chunks){
    const [a,b]=s.timestamp||[];
    if(!Number.isFinite(a)||!Number.isFinite(b)||a>=b||a<last||a<row.start/16000-1e-6||b>row.end/16000+1e-6)
      return {valid:false,reason:'invalid-segment'};
    last=a;
    for(const word of tokens(s.text))words.push({word,a,b});
  }
  if(!needle.length||words.length<needle.length||words.map(x=>x.word).join(' ')!==tokens(row.text).join(' '))
    return {valid:false,reason:'unaligned-text'};
  const span=side==='suffix'?words.slice(-needle.length):words.slice(0,needle.length);
  if(!span.every((w,i)=>w.word===needle[i]))return {valid:false,reason:'wrong-boundary'};
  return {valid:true,tokenCount:span.length,
    spans:span.map(({a,b})=>[a,b]),
    fullyInside:span.filter(({a,b})=>a>=from&&b<=to).length,
    intersects:span.filter(({a,b})=>a<to&&b>from).length,
    before:span.filter(({b})=>b<=from).length,after:span.filter(({a})=>a>=to).length};
}
export function acousticSummary(samples){
  // Energy alone does not demonstrate presence/absence of speech.
  let sum=0,peak=0,active=0,frames=0;
  for(let i=0;i<samples.length;i+=320){
    const block=samples.subarray(i,i+320);let square=0;
    for(const x of block){if(!Number.isFinite(x))throw Error('Nonfinite PCM');square+=x*x;peak=Math.max(peak,Math.abs(x));}
    sum+=square;frames++;if(Math.sqrt(square/block.length)>.0035)active++;
  }
  return {samples:samples.length,seconds:samples.length/16000,rms:samples.length?Math.sqrt(sum/samples.length):null,peak,frames,activeFrames:active,frameSeconds:.02,diagnosticThreshold:.0035};
}
