// Guarded detailed-timestamp seam matching. Historical lexical candidates
// must pass temporal and protected-token checks before any words are removed.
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
// Word keys alone discard leading signs and trailing currency/percent marks.
// Use a second signature for critical tokens, retaining numeric punctuation,
// signs, units and accounting parentheses. Harmless terminal sentence marks
// may be ignored; unknown forms remain distinct rather than guessed equivalent.
const symbolic=t=>/[\p{N}\p{Sc}%‰‱+−±]/u.test(t)||/^[-–—]$/u.test(t);
const signature=t=>String(t).normalize('NFC').toLowerCase().replace(/[\u2212\u2010\u2011]/gu,'-').replace(/[.,;!?]+$/u,'');
function protectedDifference(a,b){
  if((symbolic(a)||symbolic(b))&&signature(a)!==signature(b))return true;
  return key(a)!==key(b)&&(protectedToken(a)||protectedToken(b));
}
function financialDifference(a,b){
  if((symbolic(a)||symbolic(b))&&signature(a)!==signature(b))return true;
  return key(a)!==key(b)&&(numeric.test(key(a))||numeric.test(key(b))||negation.test(key(a))||negation.test(key(b))||unit.test(key(a))||unit.test(key(b)));
}
// Narrow punctuation exception: raw ASCII hyphen and en dash ONLY.
// Never normalize a mathematical minus, attached sign, list marker, range,
// numerical/financial context or any other lexical disagreement to this pair.
const standaloneDashPair=(a,b)=>(a==='-'&&b==='–')||(a==='–'&&b==='-');
const additionalNumberContext=/^(?:минус|плюс|полтор|половин|четверт|дроб|цел|десяты|соты|тысячны|триллион|квадриллион|двое|трое|четверо|пятеро|шестеро|семеро|восьмеро|девятеро|десятеро|minus|plus|half|quarter|negative|positive)/iu;
const plainAnchor=t=>t.normalize('NFC').replace(/[.,;!?]+$/u,'');
function dashAnchor(a,b){
  const x=plainAnchor(a),y=plainAnchor(b);
  if(!/^\p{L}+$/u.test(x)||!/^\p{L}+$/u.test(y))return false;
  if([a,b].some(t=>symbolic(t)||numeric.test(key(t))||unit.test(key(t))||
    negation.test(key(t))||additionalNumberContext.test(key(t))))return false;
  // Do not collapse different spellings or capitalization of protected names.
  return (protectedToken(a)||protectedToken(b))?a.normalize('NFC')===b.normalize('NFC'):x.toLowerCase()===y.toLowerCase();
}
function actualBoundaryTokens(row,raw,n,suffix){
  const text=raw?(row.rawText??row.text):row.text;
  const chunks=raw?(row.rawChunks||row.chunks):row.chunks;
  if(!Array.isArray(chunks)||!chunks.length||
    normalize(chunks.map(s=>s.text).join(' '))!==normalize(text))return null;
  let last=-Infinity;const all=[];
  for(const s of chunks){
    const [a,b]=s.timestamp||[];
    if(!Number.isFinite(a)||!Number.isFinite(b)||a>=b||a<last||
      a<row.start/16000-1e-6||b>row.end/16000+1e-6)return null;
    last=a;
    for(const word of tokens(s.text))all.push({word,a,b});
  }
  if(all.length<n)return null;
  return suffix?all.slice(-n):all.slice(0,n);
}
function dashSeamEvidence(previous,current,tail,prefix,from,to){
  if(tail.length<5||tail.length!==prefix.length)return false;
  let at=-1;
  for(let i=0;i<tail.length;i++){
    if(standaloneDashPair(tail[i],prefix[i])){
      if(at!==-1)return false;
      at=i;
    }else if(!dashAnchor(tail[i],prefix[i]))return false;
  }
  // An interior dash between ordinary multi-letter words only; an isolated
  // leading/trailing sign or a one-letter variable is not punctuation evidence.
  if(at<=0||at>=tail.length-1)return false;
  for(const i of [at-1,at+1]){
    if(!/^[А-Яа-яЁё]{2,}$/u.test(plainAnchor(tail[i]))||
      !/^[А-Яа-яЁё]{2,}$/u.test(plainAnchor(prefix[i])))return false;
  }
  const left=actualBoundaryTokens(previous,false,tail.length,true);
  const right=actualBoundaryTokens(current,true,prefix.length,false);
  // Match the actual committed adjacent suffix, not merely a history suffix
  // or unrelated overlapping raw segments. Segment times are NOT word times.
  if(!left||!right)return false;
  return left.every((l,i)=>l.word===tail[i]&&right[i].word===prefix[i]&&
    Math.max(from,l.a,right[i].a)<Math.min(to,l.b,right[i].b));
}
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
// SL2-QA-05: a second decode of the SAME shared audio is removed only when the
// incoming copy fits inside the shared interval. Its end is the actual end of
// its last segment, or, when the copy ends inside a segment that continues
// with new words, a word-proportional estimate within that segment. A copy
// that would run past the shared audio is a genuine repetition (SL2-QA-04).
// The committed copy must be the adjacent suffix and reach into the overlap.
// Numbers, amounts, units, signs and negations must agree IN ORDER; two
// different capitalized names keep both readings. Raw alternative and review
// flag are retained for every removal.
const CONTAINED_TOLERANCE=0.5,SAME_SOUND_SLACK=2.5;
const comparative=/^(?:больш|меньш|выше|ниже|более|менее|дороже|дешевле|раньше|позже|понедельник|вторник|сред[аеуы]|четверг|пятниц|суббот|воскресен|вчера|сегодня|завтра|утр[аоу]|утром|вечер|ноч[иьью]|дн[яё]м?$|полдень|полночь|morning|evening|night|more|less|higher|lower|monday|tuesday|wednesday|thursday|friday|saturday|sunday)/iu;
const strictCritical=t=>symbolic(t)||numeric.test(key(t))||unit.test(key(t))||additionalNumberContext.test(key(t))||comparative.test(key(t));
const strongNegation=/^(?:не|нет|ни|без|нельзя|никогда|ничего|ничто|никто|нигде|никак|нисколько|not|no|never|without|cannot|nothing|nobody|none)$/iu;
// Ordered meaning signature. A standalone negation carries the next word, a
// "не-" prefixed word is itself, so "неподгласно" equals "не подгласно".
function criticalSequence(list){
  const out=[];
  for(let i=0;i<list.length;i++){
    const k=key(list[i]);
    if(strongNegation.test(k))out.push('N:'+k+(key(list[i+1]||'')));
    else if(/^не\p{L}{3,}/u.test(k))out.push('N:'+k);
    else if(strictCritical(list[i]))out.push('C:'+signature(list[i]));
  }
  return out.join('|');
}
const sameCritical=(a,b)=>criticalSequence(a)===criticalSequence(b);
// Any capitalized word (also sentence-initial) on either side whose word key
// does not occur on the other side is a possible name: keep both readings.
// "В"/"в" case variants of the same word are not a conflict.
function nameConflict(a,b){
  const ka=new Set(a.map(key)),kb=new Set(b.map(key));
  const cap=t=>/^[«"'(]*[А-ЯЁA-Z]/u.test(t);
  if(a.some(t=>cap(t)&&!kb.has(key(t)))||b.some(t=>cap(t)&&!ka.has(key(t))))return true;
  // Names capitalized on both sides must keep their order (QA CX19).
  const ca=new Set(a.filter(cap).map(key)),cb=new Set(b.filter(cap).map(key));
  const order=list=>list.filter(t=>cap(t)&&ca.has(key(t))&&cb.has(key(t))).map(key).join(' ');
  return order(a)!==order(b);
}
function segmentTokens(row,raw){
  const text=raw?(row.rawText??row.text):row.text;
  const chunks=raw?(row.rawChunks||row.chunks):row.chunks;
  if(!Array.isArray(chunks)||!chunks.length||normalize(chunks.map(s=>s.text).join(' '))!==normalize(text))return null;
  let last=-Infinity;const all=[];
  for(let k=0;k<chunks.length;k++){
    const [a,b]=chunks[k].timestamp||[];
    if(!Number.isFinite(a)||!Number.isFinite(b)||a>=b||a<last||
      a<row.start/16000-1e-6||b>row.end/16000+1e-6)return null;
    last=a;
    const words=tokens(chunks[k].text);
    words.forEach((word,i)=>all.push({word,a,b,k,i,count:words.length}));
  }
  return all;
}
// Estimated end time of the first n incoming tokens.
function copyEnd(right,n){
  const t=right[n-1];
  return t.i===t.count-1?t.b:t.a+(t.b-t.a)*(t.i+1)/t.count;
}
function fitsShared(right,n,from,to){
  return right[0].a>=from-1e-6&&right[0].a<to&&copyEnd(right,n)<=to+CONTAINED_TOLERANCE;
}
function containedRepeat(previous,current,tail,n,from,to){
  if(previous?.precision!=='segment'||current?.precision!=='segment')return false;
  const left=segmentTokens(previous,false),right=segmentTokens(current,true);
  if(!left||!right||left.length<n||right.length<n)return false;
  const suffix=left.slice(-n),prefix=right.slice(0,n).map(t=>t.word);
  if(!suffix.every((t,i)=>t.word===tail[i]&&t.b>from&&t.a<to))return false;
  if(!fitsShared(right,n,from,to))return false;
  return sameCritical(tail,prefix)&&!nameConflict(tail,prefix);
}
// Decoders re-split words at a clipped seam ("неподгласно" / "не подгласно",
// "к усадке" / "кусадки"), which defeats positional matching: compare spans by
// letters with spaces removed, under the same temporal and meaning checks.
const letters=list=>list.map(key).join('');
function charDistance(a,b){
  let row=Array.from({length:b.length+1},(_,i)=>i);
  for(let i=1;i<=a.length;i++){const next=[i];for(let j=1;j<=b.length;j++)next[j]=Math.min(next[j-1]+1,row[j]+1,row[j-1]+(a[i-1]===b[j-1]?0:1));row=next;}
  return row[b.length];
}
function alignedSeam(previous,current,history){
  if(previous?.precision!=='segment'||current?.precision!=='segment')return null;
  if(!previous||current.start<=previous.start||current.start>=previous.end||!previous.text?.trim())return null;
  const from=current.start/16000,to=Math.min(previous.end,current.end)/16000;
  const left=segmentTokens(previous,false),right=segmentTokens(current,true),hist=tokens(history);
  if(!left||!right||!left.length||!right.length)return null;
  // The FIRST (longest, least skipped) lexical match decides: the whole
  // matched copy is removed or nothing is. Never fall back to a shorter
  // prefix when the full copy fails the time or meaning checks (QA D10).
  for(let skip=0;skip<=2;skip++){
    if(skip&&!(left.length>skip&&left.slice(-skip).every(t=>/^\p{L}+$/u.test(t.word)&&t.b>=previous.end/16000-CONTAINED_TOLERANCE&&t.k===left.at(-1).k)))break;
    const body=left.slice(0,left.length-skip),hb=hist.length-skip;
    for(let k=Math.min(22,right.length);k>=3;k--){
      const prefix=right.slice(0,k).map(t=>t.word),b=letters(prefix);
      if(b.length<12)continue;
      for(let m=Math.min(22,body.length,hb,k+2);m>=Math.max(3,k-2);m--){
        const suffix=body.slice(-m);
        if(!suffix.every((t,i)=>t.word===hist[hb-m+i]))continue;
        if(!(suffix.at(-1).b>from&&suffix.at(-1).a<to))return null;
        const tail=suffix.map(t=>t.word),a=letters(tail);
        if(charDistance(a,b)>Math.floor(.2*Math.max(a.length,b.length)))continue;
        if(a.slice(0,4)!==b.slice(0,4)||a.slice(-4)!==b.slice(-4))continue;
        if(!fitsShared(right,k,from,to)||!sameCritical(tail,prefix)||nameConflict(tail,prefix))return null;
        return {removed:k,matched:m,skipped:skip};
      }
    }
  }
  return null;
}
export function guardedSeam(previous,current,history='',policy='guarded'){
  const right=tokens(current.rawText??current.text),left=tokens(history);
  const n=historicalCount(left,right);
  const unchanged=(reason)=>({text:right.join(' '),removed:0,candidate:n,reason,review:n>0&&reason!=='no-temporal-overlap',rawText:current.rawText??current.text});
  if(!n)return unchanged('no-match');
  if(!previous||current.start<=previous.start||current.start>=previous.end)return unchanged('no-temporal-overlap');
  if(!previous.text?.trim())return unchanged('no-adjacent-text');
  const end=Math.min(previous.end,current.end),start=current.start;
  const tail=left.slice(-n),prefix=right.slice(0,n);
  const contained=()=>({text:right.slice(n).join(' '),removed:n,candidate:n,reason:'contained-repeat-review',review:true,timing:'contained',rawText:current.rawText??current.text});
  const overlapEvidence=()=>policy!=='strict'&&containedRepeat(previous,current,tail,n,start/16000,end/16000);
  if(n>=right.length)return overlapEvidence()?contained():unchanged('whole-utterance');
  const mismatches=tail.map((v,i)=>({left:v,right:prefix[i],same:key(v)===key(prefix[i]),close:closeWord(key(v),key(prefix[i]))})).filter(x=>!x.same);
  const protectedConflict=tail.some((v,i)=>protectedDifference(v,prefix[i]));
  const dashReview=protectedConflict&&dashSeamEvidence(previous,current,tail,prefix,start/16000,end/16000);
  if(protectedConflict&&!dashReview)return overlapEvidence()?contained():unchanged('protected-disagreement');
  const timing=timeEvidence(previous,current,n,start/16000,end/16000);
  if(timing==='contradicted')return unchanged('timing-contradiction');
  if(timing==='unavailable')return unchanged('missing-timing');
  if(policy==='strict'&&mismatches.some(x=>!x.close))return unchanged('non-lexical-disagreement');
  // Signed/negating words outside the protected token list (минус/плюс,
  // никогда/ничего) must also agree in order before any removal.
  if(!dashReview&&!sameCritical(tail,prefix))return unchanged('protected-disagreement');
  if(!dashReview&&nameConflict(tail,prefix))return unchanged('protected-disagreement');
  // The incoming copy must fit inside the shared audio on this path too: a
  // copy running past it is a genuine repetition (QA CX1b).
  // Both copies describe the same sound, so their end times must agree within
  // Whisper's segment-timestamp jitter (observed up to ~2.2 s, integer-rounded).
  let uncertainEnd=false;
  if(current.precision==='segment'&&previous.precision==='segment'){
    const rt=segmentTokens(current,true),lt=segmentTokens(previous,false);
    if(rt&&lt&&rt.length>=n&&lt.length>=n){
      // Checked where the copy's end is known: it ends at a segment boundary.
      const last=rt[n-1];
      if(last.i===last.count-1&&last.b>lt.at(-1).b+SAME_SOUND_SLACK)return unchanged('copy-exceeds-overlap');
      // Inside a segment the end is only estimated: flag for review (QA D11).
      if(last.i<last.count-1&&copyEnd(rt,n)>lt.at(-1).b+SAME_SOUND_SLACK)uncertainEnd=true;
    }
  }
  return {text:right.slice(n).join(' '),removed:n,candidate:n,reason:dashReview?'standalone-dash-review':'accepted',review:dashReview||mismatches.length>0||uncertainEnd,timing,rawText:current.rawText??current.text};
}

export function windowSpec(profile) {
  if(!profile||!Number.isFinite(profile.chunk)||profile.chunk<8||!Number.isFinite(profile.overlap)||profile.overlap<0)throw new Error("Invalid profile");
  const rate=16000;
  const size=Math.max(rate*8,Math.floor(Math.min(29,profile.chunk)*rate));
  const overlap=Math.max(0,Math.floor(Math.min(profile.overlap,profile.chunk/4)*rate));
  if(!Number.isSafeInteger(size)||!Number.isSafeInteger(overlap)||overlap>=size) throw new Error("Invalid profile");
  return {size,overlap,step:Math.max(rate,size-overlap)};
}

export function nextWindow(session) {
  const {size,step}=windowSpec(session.profile);
  const start=session.nextStart, limit=session.capturedSamples;
  if(limit>=start+size) return {start,end:start+size,nextStart:start+step};
  if(session.captureEnded && limit>session.coveredEnd && limit>start) return {start,end:limit,nextStart:start+step};
  return null;
}

export function normalizedWords(text) {
  return String(text||"").trim().split(/\s+/u).filter(Boolean);
}

export function wordKey(word) {
  return word.toLocaleLowerCase("ru").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu,"");
}

function clippedPrefix(previous,current,words){
  const left=previous.chunks?.at(-1),right=current.chunks?.[0];
  if(!left||!right)return 0;
  const [leftStart,leftEnd]=left.timestamp||[],[rightStart,rightEnd]=right.timestamp||[];
  const seam=current.start/16000;
  if(!(leftStart<seam-0.25&&rightStart===seam&&rightEnd>seam&&rightEnd<=Math.min(leftEnd,previous.end/16000)))return 0;
  const clipped=normalizedWords(right.text).map(wordKey);
  if(clipped.length<2||clipped.length>3||clipped.length>=words.length)return 0;
  // Keep the earlier complete segment when the decoder emitted only its tail.
  // Preserve the alternative decoding in rawChunks for review.
  const anchor=clipped.at(-1);
  if(anchor.length<4||anchor!==wordKey(normalizedWords(left.text).at(-1)||''))return 0;
  return clipped.every((word,index)=>word&&word===wordKey(words[index]))?clipped.length:0;
}

// Retained for coarse timestamps and regression comparison with the prior algorithm.
export function mergeWindowConservative(previous, current) {
  const words=normalizedWords(current.text);
  const overlap=previous&&current.start>previous.start?Math.max(0,Math.min(previous.end,current.end)-current.start):0;
  let trim=0, approximateTrim=false;
  if(overlap>0&&previous?.text&&words.length) {
    const left=normalizedWords(previous.text);
    const rate=16000;
    let bound=Math.min(left.length,words.length,Math.ceil(overlap/rate*5),22);
    // When detailed timing is present, only remove whole words in segments
    // whose timestamps fit in the actual shared audio interval.
    if(current.precision==="segment"&&previous.precision==="segment") {
      // A decoder segment can cross the seam and contain both shared and NEW words.
      // Bound the lexical match by segments intersecting the shared interval, not
      // only segments fully enclosed in it. Raw output is retained for review.
      const prefix=(current.chunks||[]).filter(s=>Number.isFinite(s.timestamp?.[0])&&s.timestamp[0]<previous.end/rate);
      const suffix=(previous.chunks||[]).filter(s=>Number.isFinite(s.timestamp?.[1])&&s.timestamp[1]>current.start/rate);
      bound=Math.min(bound,normalizedWords(prefix.map(s=>s.text).join(" ")).length,normalizedWords(suffix.map(s=>s.text).join(" ")).length);
    }
    // Never erase a whole repeated utterance based on coarse timing alone.
    if(current.precision!=='segment')bound=Math.min(bound,words.length-1);
    for(let n=bound;n>=3;n--) {
      if(left.slice(-n).every((w,i)=>wordKey(w)&&wordKey(w)===wordKey(words[i]))) {trim=n;break;}
    }
    // At a clipped window start the decoder may substitute one word (e.g.
    // "office will open ..." / "we will open ..."). Keep the temporal bound,
    // require a long match and three exact trailing anchors. Never remove an
    // entire utterance. Segment timestamps can also cross a clipped word;
    // keep the segment-derived bound above and flag any approximate trim.
    if(!trim){
      for(let n=Math.min(bound,words.length-1);n>=8;n--){
        const tail=left.slice(-n).map(wordKey),prefix=words.slice(0,n).map(wordKey);
        const mismatches=tail.reduce((count,w,i)=>count+(!w||w!==prefix[i]?1:0),0);
        if(mismatches===1&&tail.slice(-3).every((w,i)=>w&&w===prefix[n-3+i])){trim=n;approximateTrim=true;break;}
      }
    }
    if(!trim&&current.precision==='segment'&&previous.precision==='segment'){
      trim=clippedPrefix(previous,current,words);
      approximateTrim=trim>0;
    }
  }
  const text=words.slice(trim).join(" ");
  let remaining=trim;
  const chunks=[];
  for(const segment of current.chunks||[]) {
    const raw=normalizedWords(segment.text);
    const cut=Math.min(raw.length,remaining);
    remaining-=cut;
    const value=raw.slice(cut).join(" ");
    if(!value) continue;
    const start=Math.max(current.start/16000,Math.min(current.end/16000,Number(segment.timestamp?.[0])||0));
    const end=Math.max(start,Math.min(current.end/16000,Number(segment.timestamp?.[1])||current.end/16000));
    chunks.push({...segment,text:value,timestamp:[start,end]});
  }
  const aligned=normalizedWords(chunks.map(s=>s.text).join(" ")).map(wordKey).join(" ")===normalizedWords(text).map(wordKey).join(" ");
  const finalChunks=aligned?chunks:text?[{text,timestamp:[current.start/16000,current.end/16000]}]:[];
  return {...current,rawText:current.text,rawChunks:current.chunks,text,chunks:finalChunks,trimmedWords:trim,boundaryReview:approximateTrim||(overlap>0&&current.precision!=='segment'),precision:aligned?current.precision:"window"};
}

// The last 42 committed words are reconstructed after recovery as well as in
// the running worker. Memory does not grow with meeting length for this step.
export function mergeHistory(rows){
  const tail=[];
  for(let i=rows.length-1;i>=0&&tail.length<42;i--){
    const words=tokens(rows[i]?.text);
    tail.unshift(...words.slice(-(42-tail.length)));
  }
  return tail.join(' ');
}
function renderGuarded(current,decision,review,policy){
  const words=tokens(current.text),text=words.slice(decision.removed).join(' ');
  let remaining=decision.removed;
  const chunks=[];
  for(const segment of current.chunks||[]){
    const raw=tokens(segment.text);
    const cut=Math.min(raw.length,remaining);remaining-=cut;
    const value=raw.slice(cut).join(' ');
    if(!value)continue;
    const start=Math.max(current.start/16000,Math.min(current.end/16000,Number(segment.timestamp?.[0])||0));
    const end=Math.max(start,Math.min(current.end/16000,Number(segment.timestamp?.[1])||current.end/16000));
    chunks.push({...segment,text:value,timestamp:[start,end]});
  }
  const aligned=remaining===0&&normalize(chunks.map(s=>s.text).join(' '))===normalize(text);
  return {...current,rawText:current.text,rawChunks:current.chunks,text,
    chunks:aligned?chunks:text?[{text,timestamp:[current.start/16000,current.end/16000]}]:[],
    trimmedWords:decision.removed,boundaryReview:review||(!aligned&&!!text),
    precision:aligned?current.precision:'window',mergePolicy:policy,mergeReason:decision.reason};
}
// With only one detailed side, its actual committed boundary segments must
// support the candidate. A window-level timestamp alone cannot prove a repeat.
function mixedTimingEvidence(row,n,from,to,side){
  const chunks=row.chunks||[];
  if(!chunks.length||normalize(chunks.map(c=>c.text).join(' '))!==normalize(row.text))return false;
  const start=row.start/16000,end=row.end/16000;
  if(!chunks.every(c=>Number.isFinite(c.timestamp?.[0])&&Number.isFinite(c.timestamp?.[1])&&
    c.timestamp[0]>=start&&c.timestamp[1]<=end&&c.timestamp[0]<=c.timestamp[1]))return false;
  for(let i=1;i<chunks.length;i++)if(chunks[i].timestamp[0]<chunks[i-1].timestamp[0])return false;
  const ordered=side==='suffix'?[...chunks].reverse():chunks;
  let count=0;
  for(const c of ordered){
    if(c.timestamp[1]<=from||c.timestamp[0]>=to)break;
    count+=tokens(c.text).length;
    if(count>=n)return true;
  }
  return false;
}
export function mergeWindow(previous,current,history=previous?.text||''){
  if(current.precision==='segment'&&(!previous||previous.precision==='segment')){
    const decision=guardedSeam(previous,current,history);
    // A clipped short alternative is retained, not erased on one matching
    // anchor; expose the uncertainty and keep raw decoder data.
    const shortAmbiguity=previous&&decision.reason==='no-match'&&
      current.start>previous.start&&current.start<previous.end&&
      clippedPrefix(previous,current,normalizedWords(current.text))>0;
    if(!decision.removed&&decision.reason!=='no-temporal-overlap'&&decision.reason!=='missing-timing'){
      const aligned=alignedSeam(previous,current,history);
      if(aligned)return renderGuarded(current,{removed:aligned.removed,reason:'aligned-overlap-review'},true,'guarded-v2');
    }
    return renderGuarded(current,decision,decision.review||!!shortAmbiguity,decision.reason==='contained-repeat-review'?'guarded-v2':'guarded-v1');
  }
  const result=mergeWindowConservative(previous,current);
  const n=result.trimmedWords;
  if(n){
    const a=normalizedWords(previous?.text).slice(-n),b=normalizedWords(current.text).slice(0,n);
    if(a.length!==n||a.some((word,i)=>financialDifference(word,b[i])))return renderGuarded(current,{removed:0,reason:'protected-disagreement'},true,'conservative-coarse');
    const mixed=previous&&((previous.precision==='segment')!==(current.precision==='segment'));
    if(mixed){
      if(n>=normalizedWords(current.text).length)return renderGuarded(current,{removed:0,reason:'whole-utterance'},true,'conservative-coarse');
      const from=current.start/16000,to=Math.min(previous.end,current.end)/16000;
      const detailed=previous.precision==='segment'?previous:current;
      if(!mixedTimingEvidence(detailed,n,from,to,detailed===previous?'suffix':'prefix'))
        return renderGuarded(current,{removed:0,reason:'uncertain-mixed-precision'},true,'conservative-coarse');
      return {...result,boundaryReview:true,mergePolicy:'conservative-coarse',mergeReason:'mixed-timing-review'};
    }
  }
  return {...result,mergePolicy:'conservative-coarse'};
}

export function wavHeader(samples) {
  if(!Number.isSafeInteger(samples)||samples<0||samples*2+36>0xffffffff) throw new Error("Invalid WAV length");
  const buffer=new ArrayBuffer(44),v=new DataView(buffer);
  const str=(i,s)=>{for(let j=0;j<s.length;j++)v.setUint8(i+j,s.charCodeAt(j));};
  str(0,"RIFF");v.setUint32(4,36+samples*2,true);str(8,"WAVE");str(12,"fmt ");
  v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);
  v.setUint32(24,16000,true);v.setUint32(28,32000,true);v.setUint16(32,2,true);v.setUint16(34,16,true);
  str(36,"data");v.setUint32(40,samples*2,true);return buffer;
}

export function pcm16(samples) {
  const buffer=new ArrayBuffer(samples.length*2),view=new DataView(buffer);
  for(let i=0;i<samples.length;i++){const x=Math.max(-1,Math.min(1,samples[i]));view.setInt16(i*2,Math.round(x*(x<0?32768:32767)),true);}
  return buffer;
}
