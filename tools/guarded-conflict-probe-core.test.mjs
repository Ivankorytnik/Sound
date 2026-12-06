import test from 'node:test';
import assert from 'node:assert/strict';
import {evidence,compareCrop,unanimousEarlier,summarizeMismatch} from './guarded-conflict-probe-core.mjs';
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
