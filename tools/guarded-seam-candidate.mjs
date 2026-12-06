// Experimental QA candidate only. Not imported by the application.
// Preserve the historical text matching, but never silently remove a known
// non-overlapping utterance or a disagreement on protected lexical tokens.
export const normalize=t=>String(t||'').replace(/[ \t\u00A0]+/gu,' ').replace(/\s+([,.;:!?])/gu,'$1').replace(/([,.;:!?])(?=[А-ЯA-ZЁ])/gu,'$1 ').replace(/\s+/gu,' ').trim();
const tokens=t=>normalize(t).split(/\s+/u).filter(Boolean);
const key=t=>String(t||'').toLowerCase().replace(/^[^a-zа-яё0-9]+|[^a-zа-яё0-9]+$/giu,'');
const closeWord=(a,b)=>{
  if(a===b)return true;
  if(!a||!b||a.length<5||b.length<5||Math.abs(a.length-b.length)>1)return false;
  let diff=0;for(let i=0;i<Math.min(a.length,b.length);i++){if(a[i]!==b[i])diff++;if(diff>1)return false;}
  return diff+Math.abs(a.length-b.length)<=1;
};
const numeric=/^(?:нол[ьья]|нул[ьяю]|один|одна|одно|одну|дв[аеух]|тр[иеё]|четыр|пят|шест|сем[ьи]|восем|девят|десят|одиннадц|двенадц|тринадц|четырнадц|пятнадц|шестнадц|семнадц|восемнадц|девятнадц|двадц|тридц|сорок|пятьдесят|шестьдесят|семьдесят|восемьдесят|девяност|сто$|ста$|сот|тысяч|миллион|миллиард|перв|втор|трет|четв[её]рт|zero$|one$|two$|three$|four$|five$|six$|seven$|eight$|nine$|ten$|hundred|thousand|million|billion)/iu;
const negation=/^(?:не|нет|ни|без|нельзя|not|no|never|without|cannot)$/iu;
const unit=/^(?:рубл|копе|доллар|евро|процент|январ|феврал|март|апрел|ма[йя]|июн|июл|август|сентябр|октябр|ноябр|декабр)/iu;
const protectedToken=t=>/\p{N}/u.test(t)||numeric.test(key(t))||negation.test(key(t))||unit.test(key(t))||/^[«"'(]*[А-ЯЁA-Z][а-яёa-z]/u.test(t)||/^[А-ЯЁA-Z]{2,}$/u.test(t);
function historicalCount(left,right){
  for(let n=Math.min(22,left.length,right.length);n>=3;n--){
    let matches=0;
    for(let i=0;i<n;i++)if(closeWord(key(left[left.length-n+i]),key(right[i])))matches++;
    if(matches/n >= (n>=8?.72:n>=5?.8:1))return n;
  }
  return 0;
}
function timeEvidence(previous,current,n,overlapStart,overlapEnd){
  // Segment timestamps are not word timestamps. Refuse candidates contradicted
  // by a wholly disjoint segment; do not infer precise word times from them.
  const left=previous?.rawChunks||previous?.chunks||[],right=current.rawChunks||current.chunks||[];
  const valid=s=>Number.isFinite(s.timestamp?.[0])&&Number.isFinite(s.timestamp?.[1])&&s.timestamp[0]<=s.timestamp[1];
  if(!left.length||!right.length||!left.every(valid)||!right.every(valid))return 'unavailable';
  const suffix=left.filter(s=>s.timestamp[1]>overlapStart&&s.timestamp[0]<overlapEnd);
  const prefix=right.filter(s=>s.timestamp[1]>overlapStart&&s.timestamp[0]<overlapEnd);
  if(tokens(suffix.map(s=>s.text).join(' ')).length<n||tokens(prefix.map(s=>s.text).join(' ')).length<n)return 'contradicted';
  return 'overlap';
}
export function guardedSeam(previous,current,history='',policy='guarded'){
  const right=tokens(current.rawText??current.text),left=tokens(history);
  const n=historicalCount(left,right);
  const unchanged=(reason)=>({text:right.join(' '),removed:0,candidate:n,reason,review:n>0});
  if(!n)return unchanged('no-match');
  if(!previous||current.start<=previous.start||current.start>=previous.end)return unchanged('no-temporal-overlap');
  const end=Math.min(previous.end,current.end),start=current.start;
  if(n>=right.length)return unchanged('whole-utterance');
  const tail=left.slice(-n),prefix=right.slice(0,n);
  const mismatches=tail.map((v,i)=>({left:v,right:prefix[i],same:key(v)===key(prefix[i]),close:closeWord(key(v),key(prefix[i]))})).filter(x=>!x.same);
  if(mismatches.some(x=>protectedToken(x.left)||protectedToken(x.right)))return unchanged('protected-disagreement');
  const timing=timeEvidence(previous,current,n,start/16000,end/16000);
  if(timing==='contradicted')return unchanged('timing-contradiction');
  if(timing==='unavailable'&&mismatches.length)return unchanged('missing-timing');
  if(policy==='strict'&&mismatches.some(x=>!x.close))return unchanged('non-lexical-disagreement');
  return {text:right.slice(n).join(' '),removed:n,candidate:n,reason:'accepted',review:mismatches.length>0,timing,rawText:right.join(' ')};
}
