import test from 'node:test';
import assert from 'node:assert/strict';
import {evidence,compareCrop,unanimousEarlier,summarizeMismatch,compareReferenceClips,compareCriticalTokens} from './guarded-conflict-probe-core.mjs';
const left='согласовали -125000 рублей',right='согласовали 125000 рублей';
const crop=(text,timestamp=[23,27],contextSeconds=3)=>({...compareCrop([{text,timestamp}],left,right,23,27),contextSeconds});
test('Preserve the sign of a numeric alternative',()=>{
  const x=crop(left);
  assert.equal(x.located,'left-only');assert.equal(x.right.context,0);
  assert.equal(crop(right).located,'right-only');
});
test('Same phrase after the overlap is context only',()=>{
  const x=crop(left,[28,30]);assert.equal(x.contextual,'left-only');assert.equal(x.located,'neither');
});
test('Segment extending beyond overlap gives no precise evidence',()=>{
  assert.equal(crop(left,[22,28]).left.within,0);
});
test('Only two distinct agreeing crops permit diagnostic support',()=>{
  assert.equal(unanimousEarlier([crop(left),crop(left,[23,27],5)]),true);
  assert.equal(unanimousEarlier([crop(left),crop(left)]),false);
  assert.equal(unanimousEarlier([crop(left),crop(right,[23,27],5)]),false);
});
test('Both alternatives or repeated earlier phrase keep uncertainty',()=>{
  const x=compareCrop([{text:left,timestamp:[23,24]},{text:right,timestamp:[25,26]}],left,right,23,27);
  assert.equal(x.located,'both');
  assert.equal(unanimousEarlier([crop(left),{...x,contextSeconds:5}]),false);
  assert.equal(unanimousEarlier([crop(left),crop(left+' '+left,[23,27],5)]),false);
});
test('Invalid timestamps and symbolic mismatch are not hidden',()=>{
  assert.equal(evidence([{text:left,timestamp:[NaN,27]}],left,23,27).valid,false);
  assert.deepEqual(summarizeMismatch(left,right),{different:1,symbolic:1,capitalized:0,other:0});
  assert.equal(summarizeMismatch('Иван подтвердил','Пётр подтвердил').capitalized,1);
});

test('Reference comparison uses only complete clips intersecting shared interval and preserves sign',()=>{
  const clips=[{from:0,to:10,text:right},{from:10,to:30,text:left},{from:30,to:40,text:right}];
  const r=compareReferenceClips(clips,left,right,23,27);
  assert.equal(r.clipCount,1);assert.equal(r.left.exactOccurrences,1);
  assert.equal(r.right.exactOccurrences,0);assert.equal(r.left.minTokenEditDistance,0);
  assert.equal(r.right.minTokenEditDistance,1);
  assert.equal(r.differences[0].sameNonemptyDigitSequence,true);
  assert.equal(r.differences[0].leftShape.sign,true);assert.equal(r.differences[0].rightShape.sign,false);
  assert.equal(r.differences[0].leftTokenOccurrences,1);assert.equal(r.differences[0].rightTokenOccurrences,0);
  assert.ok(!JSON.stringify(r).includes('125000'));
});
test('Both variants in the same full clip are reported without selection',()=>{
  const r=compareReferenceClips([{from:20,to:30,text:left+' '+right}],left,right,23,27);
  assert.equal(r.left.exactOccurrences,1);assert.equal(r.right.exactOccurrences,1);
});
test('No intersecting clip is not evidence; empty and invalid inputs stay explicit',()=>{
  const r=compareReferenceClips([{from:0,to:20,text:left}],left,right,23,27);
  assert.equal(r.clipCount,0);assert.equal(r.left.minTokenEditDistance,null);
  assert.throws(()=>compareReferenceClips([],left,right,27,23));
  assert.throws(()=>compareReferenceClips([{from:0,to:NaN,text:left}],left,right,23,27));
});
test('Critical token localization does not require the entire five-word phrase',()=>{
  const r=compareCriticalTokens([{text:'итого -125000',timestamp:[24,25]}],left,right,23,27);
  assert.equal(r.length,1);assert.equal(r[0].left.within,1);assert.equal(r[0].right.context,0);
});

test('Diagnostic distinguishes standalone dash from internal hyphen and numeric sign',()=>{
  const clips=[{from:20,to:30,text:'проверка'}];
  const diff=(a,b)=>compareReferenceClips(clips,a,b,23,27).differences[0];
  const dash=diff('-','это');
  assert.equal(dash.leftSymbols[0].codePoint,'U+002D');
  assert.equal(dash.leftSymbols[0].standalone,true);
  assert.equal(dash.sameLetters,false);
  const hyphen=diff('по-русски','порусски');
  assert.equal(hyphen.leftSymbols[0].betweenLetters,true);
  assert.equal(hyphen.sameLetters,true);
  const minus=diff('-125','125');
  assert.equal(minus.leftSymbols[0].adjacentDigit,true);
  const plus=diff('+пять','пять');
  assert.equal(plus.leftSymbols[0].codePoint,'U+002B');
  assert.equal(plus.leftSymbols[0].beforeLetter,true);
});
