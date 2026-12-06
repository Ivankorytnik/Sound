import test from 'node:test';
import assert from 'node:assert/strict';
import {rawDifferences,boundaryEvidence,acousticSummary} from './sl2-qa-05-probe-core.mjs';
const row=(text,chunks)=>({start:0,end:50*16000,text,chunks});
test('Raw minus is distinct from ASCII dash and no lexical text is exported',()=>{
  const r=rawDifferences('это −125 рублей','это -125 рублей');
  assert.equal(r.length,1);assert.equal(r[0].left.marks[0].codePoint,'U+2212');assert.equal(r[0].right.marks[0].codePoint,'U+002D');
  assert.equal(r[0].sameDigits,true);assert.ok(!JSON.stringify(r).includes('125'));
});
test('Preserve exact case and changed critical categories',()=>{
  const r=rawDifferences('Иван не согласовал','иван без согласовал');
  assert.equal(r.length,2);assert.equal(r[0].sameCaseFold,true);assert.equal(r[1].left.negation,true);assert.equal(r[1].right.negation,true);
});
test('Full overlap versus later repeat remains distinct',()=>{
  const a=row('это проверка речи',[{text:'это проверка речи',timestamp:[23,26]}]);
  assert.equal(boundaryEvidence(a,a.text,'suffix',23,27).fullyInside,3);
  const b=row(a.text,[{text:a.text,timestamp:[30,32]}]);
  assert.equal(boundaryEvidence(b,b.text,'prefix',23,27).after,3);
});
test('Crossing and invalid spans never become precise word timestamps',()=>{
  const a=row('это проверка речи',[{text:'это проверка речи',timestamp:[22,30]}]);
  const r=boundaryEvidence(a,a.text,'prefix',23,27);assert.equal(r.fullyInside,0);assert.equal(r.intersects,3);
  assert.equal(boundaryEvidence(a,'другая речь','prefix',23,27).valid,false);
  assert.equal(boundaryEvidence(row(a.text,[{text:a.text,timestamp:[30,20]}]),a.text,'prefix',23,27).valid,false);
});
test('Acoustic energy is measured without speech claims',()=>{
  assert.equal(acousticSummary(new Float32Array(320)).activeFrames,0);
  assert.equal(acousticSummary(new Float32Array(320).fill(.1)).activeFrames,1);
});
