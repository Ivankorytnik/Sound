import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as store from './live-transcription-store.mjs';
test('Schema upgrade retains v1 sessions and PCM; archive hash/checkpoint commit is atomic',async()=>{
  const old=await new Promise((resolve,reject)=>{
    const r=indexedDB.open('speechlab-live-v2',1);
    r.onupgradeneeded=()=>{r.result.createObjectStore('sessions',{keyPath:'id'});r.result.createObjectStore('blocks',{keyPath:['id','start']});r.result.createObjectStore('results',{keyPath:['id','start']});};
    r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
  });
  await new Promise((resolve,reject)=>{
    const tx=old.transaction(['sessions','blocks'],'readwrite');
    tx.objectStore('sessions').put({id:'upgrade',capturedSamples:2,originalBytes:10});
    tx.objectStore('blocks').put({id:'upgrade',start:0,samples:new Float32Array([.1,.2])});
    tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
  });old.close();
  const db=await store.openStore();assert.equal(db.version,2);
  assert.equal((await store.readWindow(db,'upgrade',0,2)).length,2);
  const hash='a'.repeat(64);
  await assert.rejects(store.commitArchive(db,'upgrade',0,9,3,hash,'audio/webm'));
  assert.equal((await store.listArchiveChunks(db,'upgrade',0)).length,0);
  assert.equal((await store.getSession(db,'upgrade')).originalBytes,10);
  await store.commitArchive(db,'upgrade',0,10,3,hash,'audio/webm');
  const s=await store.getSession(db,'upgrade');
  assert.equal(s.originalBytes,13);assert.equal(s.archives[0].checksumStart,10);
  assert.equal((await store.listArchiveChunks(db,'upgrade',0)).length,1);
  await assert.rejects(store.commitArchive(db,'upgrade',0,10,3,hash,'audio/webm'));
  await store.deleteSession(db,'upgrade');assert.equal((await store.listArchiveChunks(db,'upgrade',0)).length,0);db.close();
});
