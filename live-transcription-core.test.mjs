import test from "node:test";
import assert from "node:assert/strict";
import {nextWindow,mergeWindow,mergeWindowConservative,mergeHistory,wavHeader,pcm16,windowSpec} from "./live-transcription-core.mjs";
const p={chunk:28,overlap:3};
const s={profile:p,nextStart:0,coveredEnd:0,capturedSamples:447999,captureEnded:false};
test("Full window, exact step and final partial without redundant overlap",()=>{
  assert.equal(nextWindow(s),null);
  assert.deepEqual(nextWindow({...s,capturedSamples:448000}),{start:0,end:448000,nextStart:400000});
  assert.equal(nextWindow({...s,nextStart:400000,coveredEnd:448000,capturedSamples:448000,captureEnded:true}),null);
  assert.deepEqual(nextWindow({...s,nextStart:400000,coveredEnd:448000,capturedSamples:450000,captureEnded:true}),{start:400000,end:450000,nextStart:800000});
});
test("Trim only adjacent temporal overlap; preserve non-overlap repetition",()=>{
  const a={start:0,end:448000,text:"мы обсудили новые условия договора",precision:"segment",chunks:[{text:"мы обсудили",timestamp:[0,25]},{text:"новые условия договора",timestamp:[25,28]}]};
  const b={start:400000,end:848000,text:"новые условия договора согласованы",precision:"segment",chunks:[{text:"новые условия договора",timestamp:[25,28]},{text:"согласованы",timestamp:[28,53]}]};
  const x=mergeWindow(a,b);
  assert.equal(x.text,"согласованы");
  assert.equal(x.chunks[0].text,"согласованы");
  assert.equal(mergeWindow(a,{...b,start:448000,end:896000}).text,b.text);
});
test('Do not delete genuine repetition with coarse timestamps',()=>{
  const a={start:0,end:448000,text:'да это верно',precision:'window'};
  const b={start:400000,end:848000,text:'да это верно',precision:'window'};
  assert.equal(mergeWindow(a,b).text,b.text);
});
test('Invalid profile is rejected',()=>{
  for(const p of [{chunk:NaN,overlap:3},{chunk:-1,overlap:3},{chunk:28,overlap:-1}])assert.throws(()=>windowSpec(p));
});
test('Coarse seam tolerates one clipped-word substitution with long anchored overlap',()=>{
  const a={start:0,end:28*16000,text:'The new office will open in March. Good morning everyone.',precision:'window'};
  const b={start:25*16000,end:36*16000,text:'We will open in March. Good morning everyone. We need to discuss the schedule.',precision:'window'};
  const result=mergeWindow(a,b);
  assert.equal(result.text,'We need to discuss the schedule.');
  assert.equal(result.rawText,b.text);assert.equal(result.boundaryReview,true);
  assert.equal(mergeWindow(a,{...b,start:28*16000}).text,b.text);
  const repeated={...b,text:'We will open in March. Good morning everyone.'};
  assert.equal(mergeWindow(a,repeated).text,repeated.text);
  const different={...b,text:'We will close in March. Good morning everyone. We need to discuss the schedule.'};
  assert.equal(mergeWindow(a,different).text,different.text);
});
test('A segment crossing the seam may contain duplicate prefix and new suffix',()=>{
  const a={start:0,end:27*16000,text:'The new office will open in March.',precision:'segment',chunks:[{text:'The new office will open in March.',timestamp:[24,27]}]};
  const b={start:23*16000,end:36*16000,text:'The new office will open in March. Good morning everyone.',precision:'segment',chunks:[{text:'The new office will open in March. Good morning everyone.',timestamp:[23,33]}]};
  const r=mergeWindow(a,b);assert.equal(r.text,'Good morning everyone.');assert.equal(r.rawText,b.text);assert.equal(r.chunks.map(c=>c.text).join(' '),r.text);
});
test('Prior conservative detailed seam tolerates one clipped word, retains raw data and review flag',()=>{
  const phrase='Новое соглашение вступит в силу после проверки документов';
  const prefix='Данное соглашение вступит в силу после проверки документов';
  const a={start:0,end:27*16000,text:phrase,precision:'segment',chunks:[{text:phrase,timestamp:[19,27]}]};
  const b={start:23*16000,end:46*16000,text:prefix+' Затем обсудим сроки',precision:'segment',chunks:[{text:prefix,timestamp:[23,30]},{text:'Затем обсудим сроки',timestamp:[30,35]}]};
  const r=mergeWindowConservative(a,b);
  assert.equal(r.text,'Затем обсудим сроки');assert.equal(r.trimmedWords,8);
  assert.equal(r.rawText,b.text);assert.deepEqual(r.rawChunks,b.chunks);
  assert.equal(r.boundaryReview,true);assert.equal(r.chunks.map(c=>c.text).join(' '),r.text);
  // No fuzzy erasure of a whole utterance, non-overlap, two mismatches,
  // or segments whose timestamps exclude the shared interval.
  assert.equal(mergeWindowConservative(a,{...b,text:prefix}).text,prefix);
  assert.equal(mergeWindowConservative(a,{...b,start:27*16000}).text,b.text);
  const changed=b.text.replace('вступит','входит');
  assert.equal(mergeWindowConservative(a,{...b,text:changed}).text,changed);
  assert.equal(mergeWindowConservative(a,{...b,chunks:[{text:b.text,timestamp:[30,40]}]}).text,b.text);
});
test('Prior conservative: drop a clipped segment only when the earlier segment covers its timestamp',()=>{
  const a={start:23*16000,end:50*16000,text:'Бюджет составляет 125000 рублей.',precision:'segment',
    chunks:[{text:'Бюджет составляет 125000 рублей.',timestamp:[43.44,48.2]}]};
  const b={start:46*16000,end:69*16000,text:'тысяч рублей. Подготовьте документы.',precision:'segment',
    chunks:[{text:'тысяч рублей.',timestamp:[46,48]},{text:'Подготовьте документы.',timestamp:[48,52]}]};
  const result=mergeWindowConservative(a,b);
  assert.equal(result.text,'Подготовьте документы.');
  assert.equal(result.trimmedWords,2);
  assert.equal(result.boundaryReview,true);
  assert.deepEqual(result.rawChunks,b.chunks);
  const later={...b,chunks:[{...b.chunks[0],timestamp:[48.3,49.8]},b.chunks[1]]};
  assert.equal(mergeWindowConservative(a,later).text,b.text);
  const otherTopic={...b,text:'тысяч литров. Подготовьте документы.',chunks:[{...b.chunks[0],text:'тысяч литров.'},b.chunks[1]]};
  assert.equal(mergeWindowConservative(a,otherTopic).text,otherTopic.text);
  assert.equal(mergeWindowConservative(a,{...b,text:'тысяч рублей.',chunks:[b.chunks[0]]}).text,'тысяч рублей.');
});
test('Three hours, all profiles, exact coverage and bounded windows',()=>{
  for(const profile of [{chunk:29,overlap:0},p,{chunk:27,overlap:4},{chunk:26,overlap:5},{chunk:20,overlap:4}]){
    let s={profile,nextStart:0,coveredEnd:0,capturedSamples:16000*10800+127,captureEnded:true},w,count=0;
    while((w=nextWindow(s))){assert.ok(w.start<=s.coveredEnd);assert.ok(w.end-w.start<=29*16000);s={...s,nextStart:w.nextStart,coveredEnd:w.end};count++;}
    assert.equal(s.coveredEnd,s.capturedSamples);assert.ok(count>370);
  }
});
test("WAV PCM header and saturation",()=>{
  assert.equal(new DataView(wavHeader(16000)).getUint32(40,true),32000);
  assert.equal(new DataView(pcm16(new Float32Array([-1,1]))).getInt16(0,true),-32768);
});

test('Product detailed merge preserves protected conflicting words and marks uncertainty',()=>{
  const text='Новое соглашение вступит в силу после проверки документов';
  const prefix='Данное соглашение вступит в силу после проверки документов';
  const a={start:0,end:27*16000,text,precision:'segment',chunks:[{text,timestamp:[19,27]}]};
  const b={start:23*16000,end:46*16000,text:prefix+' Затем обсудим сроки',precision:'segment',chunks:[{text:prefix,timestamp:[23,30]},{text:'Затем обсудим сроки',timestamp:[30,35]}]};
  const r=mergeWindow(a,b);
  assert.equal(r.text,b.text);assert.equal(r.boundaryReview,true);
  assert.equal(r.mergeReason,'protected-disagreement');assert.deepEqual(r.rawChunks,b.chunks);
});
test('Product retains short clipped amount alternative for review',()=>{
  const a={start:23*16000,end:50*16000,text:'Бюджет составляет 125000 рублей.',precision:'segment',chunks:[{text:'Бюджет составляет 125000 рублей.',timestamp:[43.44,48.2]}]};
  const b={start:46*16000,end:69*16000,text:'тысяч рублей. Подготовьте документы.',precision:'segment',chunks:[{text:'тысяч рублей.',timestamp:[46,48]},{text:'Подготовьте документы.',timestamp:[48,52]}]};
  const r=mergeWindow(a,b);
  assert.equal(r.text,b.text);assert.equal(r.boundaryReview,true);assert.equal(r.trimmedWords,0);
});
test('Product Guarded merges fuzzy ordinary words within overlapping detailed segments',()=>{
  const left='мы согласовали объём работ после проверки договора';
  const right='мы обсудили объём работ после проверки договора затем сроки';
  const a={start:0,end:27*16000,text:left,precision:'segment',chunks:[{text:left,timestamp:[20,27]}]};
  const b={start:23*16000,end:50*16000,text:right,precision:'segment',chunks:[{text:right,timestamp:[23,40]}]};
  const r=mergeWindow(a,b,mergeHistory([a]));
  assert.equal(r.text,'затем сроки');assert.equal(r.mergePolicy,'guarded-v1');assert.equal(r.boundaryReview,true);
  assert.equal(r.rawText,right);assert.equal(r.chunks.map(c=>c.text).join(' '),r.text);
  assert.equal(mergeWindow(a,{...b,chunks:[{text:right,timestamp:[28,40]}]}).text,right);
});
test('Signed amounts, percentages and currencies are not silently erased, even when word keys match',()=>{
  for(const [aWord,bWord] of [['-125000','125000'],['125000','+125000'],['12%','12'],['₽125000','$125000'],['125000₽','125000$'],['12.5','125'],['(125000)','125000'],['−','+']]){
    for(const precision of ['segment','window']){
      const left='мы согласовали '+aWord+' рублей по договору';
      const right='мы согласовали '+bWord+' рублей по договору далее сроки';
      const a={start:0,end:27*16000,text:left,precision,chunks:[{text:left,timestamp:[20,27]}]};
      const b={start:23*16000,end:50*16000,text:right,precision,chunks:[{text:right,timestamp:[23,40]}]};
      const r=mergeWindow(a,b,mergeHistory([a]));
      assert.equal(r.text,right,aWord+' / '+bWord+' / '+precision);
      assert.equal(r.rawText,right);
    }
  }
});
test('History is bounded and deterministic after reopening stored rows',()=>{
  const rows=Array.from({length:60},(_,i)=>({text:'слово'+i}));
  const h=mergeHistory(rows);
  assert.equal(h.split(' ').length,42);
  assert.equal(h.split(' ')[0],'слово18');assert.equal(h.split(' ').at(-1),'слово59');
  assert.equal(mergeHistory(JSON.parse(JSON.stringify(rows))),h);
  assert.equal(mergeHistory([]),'');
});
test('Detailed full repetition and missing timestamp evidence retain text',()=>{
  const text='мы согласовали график поставки';
  const a={start:0,end:27*16000,text,precision:'segment',chunks:[{text,timestamp:[20,27]}]};
  // Whole repetition extending past the shared audio is a genuine repetition.
  const b={start:23*16000,end:50*16000,text,precision:'segment',chunks:[{text,timestamp:[28,31]}]};
  assert.equal(mergeWindow(a,b).text,text);
  const c={...b,text:text+' завтра',chunks:[]};
  const r=mergeWindow(a,c);assert.equal(r.text,c.text);assert.equal(r.boundaryReview,true);
});

function dashRows(left,right,{leftTime=[23,27],rightTime=[23,27],next='продолжим обсуждение',precision='segment'}={}){
  const a={start:0,end:27*16000,text:left,precision,chunks:[{text:left,timestamp:leftTime}]};
  const b={start:23*16000,end:50*16000,text:right+(next?' '+next:''),precision,
    chunks:[{text:right,timestamp:rightTime},...(next?[{text:next,timestamp:[30,35]}]:[])]};
  return [a,b];
}
test('Standalone ASCII dash / en dash: exact adjacent lexical overlap only; keep raw alternative and review',()=>{
  for(const [x,y] of [['-','–'],['–','-']]){
    const [a,b]=dashRows('это '+x+' важная тема разговора','это '+y+' важная тема разговора');
    const r=mergeWindow(a,b,mergeHistory([a]));
    assert.equal(r.text,'продолжим обсуждение');
    assert.equal(r.trimmedWords,5);assert.equal(r.mergeReason,'standalone-dash-review');
    assert.equal(r.boundaryReview,true);assert.equal(r.rawText,b.text);assert.deepEqual(r.rawChunks,b.chunks);
    assert.deepEqual(r.chunks,[b.chunks[1]]);
  }
});
test('Dash exception does not erase signed amounts, number words, dates, names, negations, codes or other signs',()=>{
  const examples=[
    ['это - 125000 рублей сегодня','это – 125000 рублей сегодня'],
    ['это - пять рублей сегодня','это – пять рублей сегодня'],
    ['это - полтора миллиона сегодня','это – полтора миллиона сегодня'],
    ['это - январь важная дата','это – январь важная дата'],
    ['это - важная тема Иванов','это – важная тема Петров'],
    ['это - важная тема Иванов','это – важная тема иванов'],
    ['это - важная тема не','это – важная тема мы'],
    ['это - важная тема договора','это – важная тема поставки'],
    ['это - важная тема AB12','это – важная тема AB12'],
    ['это − важная тема разговора','это – важная тема разговора'],
    ['это + важная тема разговора','это – важная тема разговора'],
    ['это — важная тема разговора','это – важная тема разговора'],
    ['это - x тема разговора','это – x тема разговора'],
    ['это - важная тема - договора','это – важная тема – договора'],
    ['- это важная тема разговора','– это важная тема разговора'],
    ['это важная тема разговора -','это важная тема разговора –']
  ];
  for(const [left,right] of examples){
    const [a,b]=dashRows(left,right);
    const r=mergeWindow(a,b,mergeHistory([a]));
    assert.equal(r.trimmedWords,0,left+' / '+right);
    assert.equal(r.text,b.text,left+' / '+right);
    assert.equal(r.rawText,b.text);
  }
});
test('Dash exception preserves real non-overlap repetition, whole utterances and incomplete or wrong boundary evidence',()=>{
  const left='это - важная тема разговора',right='это – важная тема разговора';
  const [a,b]=dashRows(left,right);
  const cases=[
    [a,{...b,start:27*16000}],
    dashRows(left,right,{rightTime:[28,30]}),
    dashRows(left,right,{leftTime:[20,23]}),
    dashRows(left,right,{leftTime:[23,24],rightTime:[25,27]}),
    dashRows(left,right,{next:''}),
    [a,{...b,chunks:[]}],
    [{...a,chunks:[{text:'другая речь',timestamp:[23,27]}]},b],
    [{...a,text:'другая речь'},b],
    dashRows(left,right,{precision:'window'})
  ];
  for(const [p,c] of cases){
    const r=mergeWindow(p,c,left);
    assert.equal(r.trimmedWords,0);assert.equal(r.text,c.text);assert.equal(r.rawText,c.text);
  }
  const [p,c]=dashRows(left,right,{next:right});
  const r=mergeWindow(p,c,mergeHistory([p]));
  assert.equal(r.text,right);assert.equal(r.trimmedWords,5);assert.equal(r.boundaryReview,true);
  assert.deepEqual(r.rawChunks,c.chunks);
});

// SL2-QA-05: second decode of the same shared audio.
test('Whole utterance wholly inside the shared audio is a second decode: removed with review and raw alternative',()=>{
  const text='мы согласовали график поставки';
  const a={start:0,end:27*16000,text,precision:'segment',chunks:[{text,timestamp:[20,27]}]};
  const b={start:23*16000,end:50*16000,text,precision:'segment',chunks:[{text,timestamp:[23,27]}]};
  const r=mergeWindow(a,b,mergeHistory([a]));
  assert.equal(r.text,'');assert.equal(r.trimmedWords,4);assert.equal(r.boundaryReview,true);
  assert.equal(r.mergeReason,'contained-repeat-review');assert.equal(r.rawText,text);
  // A lone segment stretched far past the shared audio cannot be proven a second decode: kept.
  const c={...b,chunks:[{text,timestamp:[23,49.36]}]};
  assert.equal(mergeWindow(a,c,mergeHistory([a])).text,text);
  // A repetition starting after the shared audio (SL2-QA-04) is kept.
  const d={...b,chunks:[{text,timestamp:[28,49]}]};
  assert.equal(mergeWindow(a,d,mergeHistory([a])).text,text);
});
test('Contained second decode with a one-sided capitalized variant (possible name) keeps both readings',()=>{
  const left='В то время как Латынзе часто используется в религиозных церемониях.';
  const right='в то время как латынь зачастую используется в религиозных церемониях.';
  const a={start:46*16000,end:73*16000,text:left,precision:'segment',chunks:[{text:left,timestamp:[69,73]}]};
  const b={start:69*16000,end:96*16000,text:right+' На прошлой неделе',precision:'segment',chunks:[{text:right,timestamp:[69,73]},{text:'На прошлой неделе',timestamp:[76,80]}]};
  const r=mergeWindow(a,b,mergeHistory([a]));
  assert.equal(r.text,b.text);assert.equal(r.boundaryReview,true);assert.equal(r.rawText,b.text);
  // A pure case variant of the same word is still a second decode.
  const l2='в то время как латынь часто используется в религиозных церемониях.';
  const a2={...a,text:l2,chunks:[{text:l2,timestamp:[69,73]}]};
  const b2={...b,text:'В'+right.slice(1)+' На прошлой неделе'};b2.chunks=[{text:'В'+right.slice(1),timestamp:[69,73]},b.chunks[1]];
  assert.equal(mergeWindow(a2,b2,mergeHistory([a2])).text,'На прошлой неделе');
  // The same disagreement extending past the shared audio stays.
  const c={...b,chunks:[{text:right,timestamp:[69,76]},{text:'На прошлой неделе',timestamp:[76,80]}]};
  assert.equal(mergeWindow(a,c,mergeHistory([a])).text,c.text);
});
test('Contained second decode never resolves a different number, amount, sign or negation',()=>{
  for(const [l,r] of [['мы перевели 125000 рублей вчера','мы перевели 152000 рублей вчера'],
    ['мы не согласовали график вчера','мы согласовали график вчера'],['счёт составил +5% за месяц','счёт составил -5% за месяц'],
    ['мы заплатили пять тысяч рублей','мы заплатили шесть тысяч рублей']]){
    const a={start:0,end:27*16000,text:l,precision:'segment',chunks:[{text:l,timestamp:[22,27]}]};
    const b={start:23*16000,end:50*16000,text:r+' далее',precision:'segment',chunks:[{text:r,timestamp:[23,27]},{text:'далее',timestamp:[30,31]}]};
    const m=mergeWindow(a,b,mergeHistory([a]));
    assert.equal(m.text,b.text,l+' / '+r);
  }
});
test('Re-split words at a seam are matched by letters within the shared audio only',()=>{
  const left='что может привести к усадке или в очень редкий случай ожогу.';
  const right='может привести кусадки или в очень редкий случай ожогу.';
  const a={start:207*16000,end:234*16000,text:left,precision:'segment',chunks:[{text:left,timestamp:[226,233]}]};
  const b={start:230*16000,end:256*16000,text:right+' Новая тема',precision:'segment',chunks:[{text:right,timestamp:[230,234]},{text:'Новая тема',timestamp:[236,240]}]};
  const r=mergeWindow(a,b,mergeHistory([a]));
  assert.equal(r.text,'Новая тема');assert.equal(r.mergeReason,'aligned-overlap-review');assert.equal(r.boundaryReview,true);
  // Incoming copy starting after the shared audio: never removed.
  const c={...b,chunks:[{text:right,timestamp:[235,236]},{text:'Новая тема',timestamp:[236,240]}]};
  assert.equal(mergeWindow(a,c,mergeHistory([a])).text,c.text);
  // A trailing new word is not swallowed by letter tolerance.
  const s2='неподгласно культурному или политическому влиянию и что в свое очередь';
  const s3='не подгласно культурному или политическому влиянию и что в свою очередь воздействует технологию';
  const d={start:184*16000,end:211*16000,text:s2,precision:'segment',chunks:[{text:s2,timestamp:[205.8,211]}]};
  const e={start:207*16000,end:234*16000,text:s3,precision:'segment',chunks:[{text:s3,timestamp:[207,212]}]};
  assert.equal(mergeWindow(d,e,mergeHistory([d])).text,'воздействует технологию');
});
test('Clipped trailing words of the earlier window are skipped for matching, never deleted; the new year survives',()=>{
  const left='стала горячей темой во время месяца информационных технологий в Тайбэе и в';
  const right='горячей темой во время месяца информационных технологий в Тайбэе 2007 году.';
  const a={start:161*16000,end:188*16000,text:left,precision:'segment',chunks:[{text:left,timestamp:[174,188]}]};
  const b={start:184*16000,end:211*16000,text:right,precision:'segment',chunks:[{text:right,timestamp:[184,189.46]}]};
  const r=mergeWindow(a,b,mergeHistory([a]));
  assert.equal(r.text,'2007 году.');assert.equal(r.boundaryReview,true);assert.equal(r.rawText,right);
  // Without a clipped final segment at the window end the fragment is not skipped.
  const c={...a,chunks:[{text:left,timestamp:[174,184.5]}]};
  assert.equal(mergeWindow(c,b,mergeHistory([c])).trimmedWords,0);
});

// Independent QA counterexamples (CX1-CX8): genuine speech and meaning conflicts are never resolved silently.
function qaRows(left,lt,right,rt,next){
  const a={start:0,end:27*16000,text:left,precision:'segment',chunks:[{text:left,timestamp:lt}]};
  const chunks=[{text:right,timestamp:rt},...(next?[{text:next,timestamp:[36,38]}]:[])];
  const b={start:23*16000,end:50*16000,text:right+(next?' '+next:''),precision:'segment',chunks};
  return [a,b];
}
test('QA CX1/CX6: a repetition starting at the window start but running past the shared audio is kept',()=>{
  const p='повторяю номер договора сорок два дробь семь от первого марта прошу записать';
  let [a,b]=qaRows(p,[5,23.5],p,[23,35]);
  assert.equal(mergeWindow(a,b,mergeHistory([a])).text,b.text);
  [a,b]=qaRows('это может привести к усадке ткани при стирке',[5,23.5],'это может привести кусадке ткани при стирке',[23,35],'и сушке');
  assert.equal(mergeWindow(a,b,mergeHistory([a])).text,b.text);
});
test('QA CX2/CX3/CX4/CX5: moved negation, swapped numbers, minus/plus, never/always keep both readings',()=>{
  for(const [l,r] of [['нет он пришёл вовремя и она пришла да','да он пришёл вовремя и она пришла нет'],
    ['перевод с 5 до 10 числа каждого месяца','перевод с 10 до 5 числа каждого месяца'],
    ['сегодня температура минус пять градусов','сегодня температура плюс пять градусов'],
    ['я никогда так не делал раньше','я всегда так не делал раньше']]){
    const [a,b]=qaRows(l,[22,27],r,[23,27],'далее');
    assert.equal(mergeWindow(a,b,mergeHistory([a])).text,b.text,l+' / '+r);
  }
});
test('QA CX7/CX8: two different names in the same audio keep both readings',()=>{
  for(const [l,r] of [['договор вчера подписала Маша из отдела','договор вчера подписала Саша из отдела'],
    ['договор подписал Иван Петров вчера утром','договор подписал Иван Петрова вчера утром']]){
    const [a,b]=qaRows(l,[22,27],r,[23,27],'далее');
    assert.equal(mergeWindow(a,b,mergeHistory([a])).text,b.text,l+' / '+r);
  }
});

test('QA CX9-CX13 and CX1b: names at any position or on one side, comparisons, weekdays, and genuine repeats past the overlap are kept',()=>{
  for(const [l,r] of [['Саша подписала договор в понедельник утром','Маша подписала договор в понедельник утром'],
    ['мы встретились с вашей командой вчера вечером','мы встретились с Машей командой вчера вечером'],
    ['подписали договор. Саша приедет завтра утром','подписали договор. Маша приедет завтра утром'],
    ['цена выросла на 5 процентов больше чем','цена выросла на 5 процентов меньше чем'],
    ['встречу перенесли на среду после обеда','встречу перенесли на четверг после обеда']]){
    const [a,b]=qaRows(l,[22,27],r,[23,27],'далее');
    // The differing word of the incoming reading must stay visible.
    const word=r.split(' ').find((w,i)=>w!==l.split(' ')[i]);
    assert.ok(mergeWindow(a,b,mergeHistory([a])).text.split(' ').includes(word),l+' / '+r);
  }
  const p='повторяю номер договора сорок два дробь семь от первого марта прошу записать';
  const [a,b]=qaRows(p,[5,23.5],p,[23,35],'и подписать');
  assert.equal(mergeWindow(a,b,mergeHistory([a])).text,b.text);
});
test('QA CX14/CX18: a seam copy is removed whole or not at all, never a time-dependent prefix',()=>{
  const p='мы договорились что отправим финальную версию отчёта клиенту до конца недели';
  for(const b of [27.4,27.8,28.2,28.6]){
    const a={start:0,end:27*16000,text:p,precision:'segment',chunks:[{text:p,timestamp:[21,27]}]};
    const c={start:23*16000,end:50*16000,text:p,precision:'segment',chunks:[{text:p,timestamp:[23,b]}]};
    const out=mergeWindow(a,c,mergeHistory([a])).text;
    assert.ok(out===''||out===p,b+': '+out);
  }
  const q='мы согласовали график поставки';
  const a={start:0,end:27*16000,text:q,precision:'segment',chunks:[{text:q,timestamp:[20,27]}]};
  const c={start:23*16000,end:50*16000,text:q,precision:'segment',chunks:[{text:q,timestamp:[23,27.9]}]};
  const out=mergeWindow(a,c,mergeHistory([a])).text;
  assert.ok(out===''||out===q,out);
});
test('QA CX16r: a repeat continuing inside the same segment past the committed copy is flagged for review',()=>{
  const p='повторяю номер договора сорок два дробь семь от первого марта прошу записать';
  const a={start:0,end:27*16000,text:p,precision:'segment',chunks:[{text:p,timestamp:[17,23.5]}]};
  const t=p+' и подписать сегодня же';
  const c={start:23*16000,end:50*16000,text:t,precision:'segment',chunks:[{text:t,timestamp:[23,31]}]};
  const r=mergeWindow(a,c,mergeHistory([a]));
  assert.ok(r.text===t||r.boundaryReview===true);
});
test('QA CX19/CX20: swapped names and morning/evening keep both readings',()=>{
  for(const [l,r] of [['после обеда Маша отправила Саша проверил отчёт вчера','после обеда Саша отправила Маша проверил отчёт вчера'],
    ['созвон назначен на 9 утра по Москве','созвон назначен на 9 вечера по Москве']]){
    const [a,b]=qaRows(l,[22,27],r,[23,27],'далее');
    assert.equal(mergeWindow(a,b,mergeHistory([a])).text,b.text,l+' / '+r);
  }
});
