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

export function mergeWindow(previous, current) {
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
