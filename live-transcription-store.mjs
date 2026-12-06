import {nextWindow,wavHeader,pcm16} from "./live-transcription-core.mjs";
const DB_NAME="speechlab-live-v2";
const durable={durability:'strict'};
function request(r){return new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});}
function done(tx){return new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error||new Error("IndexedDB transaction aborted"));});}
async function checksum(samples){return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',samples))).map(v=>v.toString(16).padStart(2,'0')).join('');}
export async function openStore(){
  const req=indexedDB.open(DB_NAME,2);
  req.onupgradeneeded=()=>{
    const db=req.result;
    if(!db.objectStoreNames.contains('sessions'))db.createObjectStore("sessions",{keyPath:"id"});
    if(!db.objectStoreNames.contains('blocks'))db.createObjectStore("blocks",{keyPath:["id","start"]});
    if(!db.objectStoreNames.contains('results'))db.createObjectStore("results",{keyPath:["id","start"]});
    if(!db.objectStoreNames.contains('archiveChunks'))db.createObjectStore('archiveChunks',{keyPath:['id','index','offset']});
  };
  const db=await request(req);
  db.onversionchange=()=>db.close();
  return db;
}
function range(id,from=0,to=Number.MAX_SAFE_INTEGER){return IDBKeyRange.bound([id,from],[id,to],false,true);}
export async function getSession(db,id){
  return request(db.transaction("sessions").objectStore("sessions").get(id));
}
export async function listSessions(db){
  return request(db.transaction("sessions").objectStore("sessions").getAll());
}
export async function createSession(db,session){
  const tx=db.transaction("sessions","readwrite",durable),end=done(tx);
  tx.objectStore("sessions").add(session); await end;return session;
}
export async function updateSession(db,id,change){
  const tx=db.transaction("sessions","readwrite",durable),end=done(tx),s=tx.objectStore("sessions");
  try{
    const old=await request(s.get(id));
    if(!old)throw new Error("Session not found");
    const updated={...old,...(typeof change==='function'?change(old):change),updatedAt:Date.now()};
    s.put(updated);await end;return updated;
  }catch(e){try{tx.abort();}catch{}await end.catch(()=>{});throw e;}
}
export async function appendBlock(db,id,start,samples){
  if(!(samples instanceof Float32Array)||!samples.length||samples.length>16000||
     samples.some(x=>!Number.isFinite(x))) throw new Error("Invalid PCM block");
  const hash=await checksum(samples);
  const tx=db.transaction(["sessions","blocks"],"readwrite",durable),end=done(tx);
  try{
    const ss=tx.objectStore("sessions"),old=await request(ss.get(id));
    if(!old||old.captureEnded||old.capturedSamples!==start)throw new Error("PCM checkpoint gap");
    tx.objectStore("blocks").add({id,start,samples,hash});
    const updated={...old,capturedSamples:start+samples.length,updatedAt:Date.now()};
    ss.put(updated);await end;return updated;
  }catch(e){try{tx.abort();}catch{}await end.catch(()=>{});throw e;}
}
async function readLegacyPcm(id,start,end){
  if(!/^[a-f0-9-]{36}$/i.test(id))throw new Error('Invalid OPFS session id');
  const root=await navigator.storage.getDirectory();
  const dir=await root.getDirectoryHandle(DB_NAME);
  const file=await (await dir.getFileHandle(`${id}.f32`)).getFile();
  const bytesPerSample=Float32Array.BYTES_PER_ELEMENT;
  if(file.size<end*bytesPerSample)throw new Error('Saved OPFS PCM is shorter than its checkpoint');
  const samples=new Float32Array(await file.slice(start*bytesPerSample,end*bytesPerSample).arrayBuffer());
  if(samples.some(value=>!Number.isFinite(value)))throw new Error('Invalid saved OPFS PCM');
  return samples;
}
export async function readWindow(db,id,start,end){
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<=start||end-start>16000*30)throw new Error("Invalid PCM window");
  const out=new Float32Array(end-start);
  const session=await getSession(db,id);
  // The earlier storage worker kept its committed samples in one OPFS file.
  const legacyEnd=session?.backend==='opfs'?(session.legacyOpfsSamples??session.capturedSamples):0;
  const blockStart=Math.max(start,Math.min(end,legacyEnd));
  if(blockStart>start)out.set(await readLegacyPcm(id,start,blockStart));
  if(blockStart===end)return out;
  // A pause/resume can create a short block at any sample offset.
  const blocks=await request(db.transaction("blocks").objectStore("blocks").getAll(range(id,Math.max(0,blockStart-16000),end)));
  let cursor=blockStart;
  for(const b of blocks){
    if(b.hash && b.hash!==await checksum(b.samples))throw new Error('PCM checksum mismatch');
    const from=Math.max(blockStart,b.start),to=Math.min(end,b.start+b.samples.length);
    if(to<=from)continue;
    if(from!==cursor)throw new Error("PCM block missing");
    out.set(b.samples.subarray(from-b.start,to-b.start),from-start);
    cursor=to;
  }
  if(cursor!==end)throw new Error("PCM window incomplete");
  return out;
}
export async function listResults(db,id){
  return request(db.transaction("results").objectStore("results").getAll(range(id)));
}
// All three stores are read in one transaction. No later ASR/archive commit can
// change the boundary or checksum manifest associated with this export.
export async function readSnapshot(db,id){
  const tx=db.transaction(['sessions','results','archiveChunks'],'readonly'),end=done(tx);
  try{
    const [session,results,archiveChunks]=await Promise.all([
      request(tx.objectStore('sessions').get(id)),
      request(tx.objectStore('results').getAll(range(id))),
      request(tx.objectStore('archiveChunks').getAll(IDBKeyRange.bound([id,0,0],[id,Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER])))
    ]);
    await end;
    if(!session)throw new Error('Session not found');
    return {session,results,archiveChunks};
  }catch(e){try{tx.abort();}catch{}await end.catch(()=>{});throw e;}
}
export async function commitArchive(db,id,index,offset,size,hash,mime){
  if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(size)||size<=0||size>64*1048576||!/^[a-f0-9]{64}$/.test(hash))throw new Error('Invalid archive checkpoint');
  const tx=db.transaction(['sessions','archiveChunks'],'readwrite',durable),end=done(tx);
  try{
    const ss=tx.objectStore('sessions'),s=await request(ss.get(id));
    if(!s||(s.archiveIndex||0)!==index)throw new Error('Archive part changed');
    const archives=s.archives||[{index:0,bytes:s.originalBytes||0,mime:s.originalMime}];
    const part=archives[index]||{index,bytes:0,mime};
    if(part.bytes!==offset)throw new Error('Archive checkpoint gap');
    tx.objectStore('archiveChunks').add({id,index,offset,size,hash});
    archives[index]={...part,bytes:offset+size,mime:mime||part.mime,checksumStart:part.checksumStart??offset};
    const updated={...s,archives,originalBytes:archives.reduce((n,p)=>n+p.bytes,0),originalMime:mime||s.originalMime,archiveIntegrity:null,updatedAt:Date.now()};
    ss.put(updated);await end;return updated;
  }catch(e){try{tx.abort();}catch{}await end.catch(()=>{});throw e;}
}
export async function listArchiveChunks(db,id,index){
  return request(db.transaction('archiveChunks').objectStore('archiveChunks').getAll(IDBKeyRange.bound([id,index,0],[id,index,Number.MAX_SAFE_INTEGER])));
}
export async function commitResult(db,id,window,result){
  const tx=db.transaction(["sessions","results"],"readwrite",durable),end=done(tx);
  try{
    const ss=tx.objectStore("sessions"),old=await request(ss.get(id)),expected=old&&nextWindow(old);
    if(!expected||expected.start!==window.start||expected.end!==window.end||expected.nextStart!==window.nextStart)throw new Error("Result checkpoint mismatch");
    tx.objectStore("results").add({...result,id,start:window.start,end:window.end});
    const updated={...old,nextStart:window.nextStart,coveredEnd:window.end,updatedAt:Date.now()};
    ss.put(updated);await end;return updated;
  }catch(e){try{tx.abort();}catch{}await end.catch(()=>{});throw e;}
}
export async function deleteSession(db,id){
  const tx=db.transaction(["sessions","blocks","results","archiveChunks"],"readwrite",durable),end=done(tx);
  tx.objectStore("sessions").delete(id);
  for(const name of ["blocks","results"])tx.objectStore(name).delete(range(id));
  tx.objectStore('archiveChunks').delete(IDBKeyRange.bound([id,0,0],[id,Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER]));
  await end;
}
export async function beginVerification(db,id){
  const tx=db.transaction(['sessions','results'],'readwrite',durable),end=done(tx);
  try{
    const ss=tx.objectStore('sessions'),results=tx.objectStore('results');
    const s=await request(ss.get(id));
    if(!s?.captureEnded||s.coveredEnd!==s.capturedSamples||s.verifying)throw new Error('Verification checkpoint mismatch');
    const draftResults=await request(results.getAll(range(id)));
    results.delete(range(id));
    ss.put({...s,draftResults,verifying:true,complete:false,nextStart:0,coveredEnd:0,job:null});await end;
  }catch(e){try{tx.abort();}catch{}await end.catch(()=>{});throw e;}
}
export async function exportWav(db,id,samples){
  const s=await getSession(db,id);
  if(!s||!s.capturedSamples)throw new Error("No saved audio");
  samples??=s.capturedSamples;
  if(!Number.isSafeInteger(samples)||samples<=0||samples>s.capturedSamples)throw new Error('Invalid PCM export checkpoint');
  const parts=[wavHeader(samples)];
  // Read only the committed snapshot boundary, even if capture continues.
  for(let start=0;start<samples;start+=16000*25)
    parts.push(pcm16(await readWindow(db,id,start,Math.min(samples,start+16000*25))));
  return new Blob(parts,{type:"audio/wav"});
}
