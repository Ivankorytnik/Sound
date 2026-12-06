import test from 'node:test';
import assert from 'node:assert/strict';
import {mergeWindow} from './live-transcription-core.mjs';
const text='yes that is correct';
const past=(precision, timestamp=[0,27])=>({start:0,end:27*16000,text,precision,chunks:[{text,timestamp}]});
const next=(precision, suffix='', timestamp=[30,32])=>({start:23*16000,end:50*16000,text:text+suffix,precision,chunks:[{text:text+suffix,timestamp}]});
test('Whole later repetition after coarse previous window must survive',()=>{
  const r=mergeWindow(past('window'),next('segment'));
  assert.equal(r.text,text);assert.equal(r.trimmedWords,0);assert.equal(r.boundaryReview,true);
});
test('Later precise prefix outside overlap must survive',()=>{
  const current=next('segment',' and proceed');
  const r=mergeWindow(past('window'),current);
  assert.equal(r.text,current.text);assert.equal(r.trimmedWords,0);assert.equal(r.boundaryReview,true);
});
test('Previous precise suffix outside overlap cannot justify trimming coarse prefix',()=>{
  const current=next('window',' and proceed',[23,50]);
  const r=mergeWindow(past('segment',[10,12]),current);
  assert.equal(r.text,current.text);assert.equal(r.trimmedWords,0);assert.equal(r.boundaryReview,true);
});
test('Mixed precision with overlap evidence can retain ordinary seam trim',()=>{
  const current=next('segment',' and proceed',[23,35]);
  const r=mergeWindow(past('window'),current);
  assert.equal(r.text,'and proceed');assert.equal(r.trimmedWords,4);assert.equal(r.boundaryReview,true);
});
test('Mixed precision without valid detailed timestamps preserves all words',()=>{
  const current={...next('segment',' and proceed'),chunks:[]};
  const r=mergeWindow(past('window'),current);
  assert.equal(r.text,current.text);assert.equal(r.trimmedWords,0);assert.equal(r.boundaryReview,true);
});
test('Whole mixed repetition with ambiguous overlap cannot vanish',()=>{
  const r=mergeWindow(past('window'),next('segment','',[23,26]));
  assert.equal(r.text,text);assert.equal(r.trimmedWords,0);assert.equal(r.boundaryReview,true);
});
test('Exact detailed match still trims ordinary shared prefix',()=>{
  const r=mergeWindow(past('segment',[23,27]),next('segment',' and proceed',[23,35]));
  assert.equal(r.text,'and proceed');assert.equal(r.trimmedWords,4);
});
