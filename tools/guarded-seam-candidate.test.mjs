import test from 'node:test';
import assert from 'node:assert/strict';
import {guardedSeam} from './guarded-seam-candidate.mjs';
function rows(left,right,{start=23,firstEnd=27,rightTime=[23,40],leftTime=[20,27]}={}){
  return [{start:0,end:firstEnd*16000,text:left,rawChunks:[{text:left,timestamp:leftTime}]},{start:start*16000,end:50*16000,rawText:right,rawChunks:[{text:right,timestamp:rightTime}]}];
}
test('legacy exact overlap accepted, raw text preserved',()=>{
  const text='мы согласовали график поставки';
  const [a,b]=rows(text,text+' на завтра');
  const r=guardedSeam(a,b,text);
  assert.equal(r.text,'на завтра');assert.equal(r.removed,4);assert.equal(r.rawText,b.rawText);
});
test('genuine non-overlapping repetition is not removed',()=>{
  const text='мы согласовали график поставки';
  const [a,b]=rows(text,text+' на завтра',{start:27});
  assert.equal(guardedSeam(a,b,text).removed,0);
});
test('timing contradicts overlap',()=>{
  const text='мы согласовали график поставки';
  const [a,b]=rows(text,text+' на завтра',{rightTime:[28,39]});
  assert.equal(guardedSeam(a,b,text).reason,'timing-contradiction');
});
test('whole repeated utterance stays available',()=>{
  const text='мы согласовали график поставки';
  const [a,b]=rows(text,text);
  assert.equal(guardedSeam(a,b,text).reason,'whole-utterance');
});
for(const [aWord,bWord] of [['125000','120000'],['тысяч','миллионов'],['Иванов','Петров'],['не','мы'],['марта','мая']]){
  test('protected disagreement '+aWord+' / '+bWord,()=>{
    const a='поставка '+aWord+' была ранее подтверждена отделом продаж';
    const b='поставка '+bWord+' была ранее подтверждена отделом продаж далее обсудим';
    const [left,right]=rows(a,b);
    const r=guardedSeam(left,right,a);
    assert.ok(r.candidate>=5);assert.equal(r.reason,'protected-disagreement');assert.equal(r.removed,0);
  });
}
test('strict candidate preserves a disputed content word; guarded marks it for review',()=>{
  const a='мы согласовали объём работ после проверки договора';
  const b='мы обсудили объём работ после проверки договора затем сроки';
  const [left,right]=rows(a,b);
  assert.equal(guardedSeam(left,right,a,'strict').removed,0);
  const r=guardedSeam(left,right,a);
  assert.equal(r.removed,7);assert.equal(r.review,true);assert.equal(r.rawText,b);
});

for(const [aWord,bWord] of [['-125000','125000'],['12%','12'],['125000₽','125000$'],['₽125000','$125000'],['(125000)','125000'],['−','+']]){
  test('Significant punctuation disagreement '+aWord+' / '+bWord,()=>{
    const a='мы согласовали '+aWord+' рублей по договору';
    const b='мы согласовали '+bWord+' рублей по договору далее сроки';
    const [left,right]=rows(a,b);
    const r=guardedSeam(left,right,a);
    assert.ok(r.candidate>=3);assert.equal(r.reason,'protected-disagreement');assert.equal(r.removed,0);
    assert.equal(r.rawText,b);
  });
}
