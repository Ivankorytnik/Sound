import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as store from './live-transcription-store.mjs';
const session=id=>({id,profile:{chunk:8,overlap:2},capturedSamples:0,coveredEnd:0,nextStart:0,captureEnded:false});
test('Atomic checkpoints, duplicate/gap rejection, short blocks after pause',async()=>{
  const db=await store.openStore(),id='pause';await store.createSession(db,session(id));
  for(const [start,n] of [[0,100],[100,16000],[16100,200]])await store.appendBlock(db,id,start,new Float32Array(n).fill(.25));
  await assert.rejects(store.appendBlock(db,id,0,new Float32Array(10)));
  const audio=await store.readWindow(db,id,16050,16300);assert.equal(audio.length,250);assert.ok(audio.every(v=>v===.25));
  assert.equal((await store.getSession(db,id)).capturedSamples,16300);
  await store.updateSession(db,id,{captureEnded:true});
  await assert.rejects(store.appendBlock(db,id,16300,new Float32Array(1)));
  const w={start:0,end:16300,nextStart:96000};
  await assert.rejects(store.commitResult(db,id,{...w,nextStart:1},{text:'bad'}));
  assert.equal((await store.listResults(db,id)).length,0);
  await store.commitResult(db,id,w,{text:'one',chunks:[]});
  await assert.rejects(store.commitResult(db,id,w,{text:'duplicate'}));
  assert.equal((await store.listResults(db,id)).length,1);
  db.close();const reopened=await store.openStore();assert.equal((await store.getSession(reopened,id)).coveredEnd,16300);
  const wav=await store.exportWav(reopened,id);assert.equal(wav.size,44+16300*2);
  await store.deleteSession(reopened,id);assert.equal(await store.getSession(reopened,id),undefined);reopened.close();
});
test('Corrupt/missing samples never silently become zeros',async()=>{
  const db=await store.openStore();await store.createSession(db,session('gap'));
  await assert.rejects(store.appendBlock(db,'gap',0,new Float32Array([NaN])));
  await store.appendBlock(db,'gap',0,new Float32Array(16000));
  await assert.rejects(store.readWindow(db,'gap',0,16001));
  await assert.rejects(store.readWindow(db,'gap',0,16000*31));db.close();
});
test('Recording may cross old 90-minute ceiling',async()=>{
  const db=await store.openStore();const s=session('long');s.capturedSamples=16000*90*60;
  await store.createSession(db,s);await store.appendBlock(db,s.id,s.capturedSamples,new Float32Array(16000));
  assert.equal((await store.getSession(db,s.id)).capturedSamples,16000*5401);db.close();
});
test('Quota exception aborts both audio and metadata checkpoint',async()=>{
  const db=await store.openStore(),id='quota';await store.createSession(db,session(id));
  const add=IDBObjectStore.prototype.add;
  IDBObjectStore.prototype.add=function(value){if(this.name==='blocks')throw new DOMException('Injected disk full','QuotaExceededError');return add.call(this,value);};
  try{await assert.rejects(store.appendBlock(db,id,0,new Float32Array(16000)),{name:'QuotaExceededError'});}
  finally{IDBObjectStore.prototype.add=add;}
  assert.equal((await store.getSession(db,id)).capturedSamples,0);
  await assert.rejects(store.readWindow(db,id,0,1));db.close();
});

test('Export snapshot keeps the archive manifest, PCM boundary and ASR results consistent',async()=>{
  const db=await store.openStore(),id='export-snapshot';await store.createSession(db,session(id));
  try{
    for(let i=0;i<8;i++)await store.appendBlock(db,id,i*16000,new Float32Array(16000).fill(.25));
    await store.commitArchive(db,id,0,0,3,'a'.repeat(64),'audio/webm');
    const before=await store.readSnapshot(db,id);
    const [during]=await Promise.all([
      store.readSnapshot(db,id),
      store.commitResult(db,id,{start:0,end:128000,nextStart:96000},{text:'first',chunks:[]}),
      store.appendBlock(db,id,128000,new Float32Array(16000).fill(.5)),
      store.commitArchive(db,id,0,3,3,'b'.repeat(64),'audio/webm')
    ]);
    const after=await store.readSnapshot(db,id);
    assert.equal(before.session.capturedSamples,128000);
    assert.equal(before.session.coveredEnd,0);
    assert.equal(before.results.length,0);
    assert.equal(before.session.originalBytes,3);
    assert.equal(before.archiveChunks.length,1);
    assert.equal(during.session.coveredEnd,during.results.at(-1)?.end??0);
    assert.equal(during.session.originalBytes,during.archiveChunks.reduce((n,c)=>n+c.size,0));
    assert.equal(after.session.originalBytes,6);assert.equal(after.archiveChunks.length,2);
    assert.equal(after.session.coveredEnd,128000);assert.equal(after.results.length,1);
    assert.equal(after.session.capturedSamples,144000);
    assert.equal((await store.exportWav(db,id,before.session.capturedSamples)).size,44+128000*2);
    await assert.rejects(store.exportWav(db,id,144001));
  }finally{await store.deleteSession(db,id);db.close();}
});
