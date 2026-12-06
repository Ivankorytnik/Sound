import test from 'node:test';
import assert from 'node:assert/strict';
import {planRecovery,activity,appendRecovery} from './sl2-recovery-preserve-core.mjs';
const R=16000;
const previous={start:0,end:27*R,text:'Другой текст Иван не согласовал сумму',precision:'segment'};
const row={start:23*R,end:50*R,nextStart:46*R,text:'Иван не согласовал сумму',rawText:'Иван не согласовал сумму',precision:'segment',mergeReason:'whole-utterance',rawChunks:[],chunks:[]};
const expected={modelId:'base',preferredDevice:'wasm'};
const plan={start:27*R,end:46*R};
const result={text:'Новый текст 500 рублей',chunks:[{text:'Новый текст 500 рублей',timestamp:[28,34]}],meta:{modelId:'base',device:'wasm'}};
test('exclusive retry interval is general and bounded',()=>assert.deepEqual(planRecovery(previous,row),plan));
test('no match, no overlap, short interval, coarse time or critical mismatch do not trigger',()=>{
  for(const changed of [{mergeReason:'no-match'},{start:27*R},{nextStart:30*R},{precision:'window'},{rawText:'Иван согласовал сумму',text:'Иван согласовал сумму'}])
    assert.equal(planRecovery(previous,{...row,...changed}),null);
});
test('silence and active audio use existing VAD energy thresholds',()=>{
  assert.equal(activity(new Float32Array(R)).shouldRetry,false);
  assert.equal(activity(new Float32Array(R).fill(.02)).shouldRetry,true);
  assert.throws(()=>activity(new Float32Array([NaN])));
});
test('original text and raw chunks preserved without mutation',()=>{
  const snapshot=JSON.stringify(row),out=appendRecovery(row,plan,result,expected);
  assert.equal(JSON.stringify(row),snapshot);assert.equal(out.text,row.text+' '+result.text);
  assert.equal(out.rawText,row.rawText);assert.equal(out.rawChunks,row.rawChunks);assert.equal(out.chunks,row.chunks);
  assert.equal(out.boundaryReview,true);assert.equal(out.recovery.state,'appended-for-review');
});
test('true repeated phrase stays in experimental view',()=>{
  const repeated={...result,text:row.text,chunks:[{text:row.text,timestamp:[30,33]}]};
  assert.equal(appendRecovery(row,plan,repeated,expected).text,row.text+' '+row.text);
});
test('empty, wrong model, missing or invalid timestamps are not appended',()=>{
  for(const bad of [{...result,text:''},{...result,meta:{modelId:'other',device:'wasm'}},{...result,chunks:[]},{...result,chunks:[{text:result.text,timestamp:[26,34]}]}]){
    const out=appendRecovery(row,plan,bad,expected);assert.equal(out.text,row.text);assert.equal(out.recovery.state,'unresolved');assert.equal(out.boundaryReview,true);
  }
});
