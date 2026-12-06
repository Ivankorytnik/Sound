import {nextWindow,wavHeader,pcm16} from "./live-transcription-core.mjs";
const DB_NAME="speechlab-live-v2";
function request(r){return new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});}
function done(tx){return new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=tx.onerror=()=>reject(tx.error||new Error("IndexedDB transaction aborted"));});}
export async function openStore(){
  const req=indexedDB.open(DB_NAME,1);
  req.onupgradeneeded=()=>{
    const db=req.result;
    db.createObjectStore("sessions",{keyPath:"id"});
    db.createObjectStore("blocks",{keyPath:["id","start"]});
    db.createObjectStore("results",{keyPath:["id","start"]});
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
  const tx=db.transaction("sessions","readwrite",{durability:"strict"}),end=done(tx);
  tx.objectStore("sessions").add(session); await end;return session;
}
export async function updateSession(db,id,change){
  const tx=db.transaction("sessions","readwrite",{durability:"strict"}),end=done(tx),s=tx.objectStore("sessions");
  try{
    const old=await request(s.get(id));
    if(!old)throw new Error("Session not found");
    const updated={...old,...change,updatedAt:Date.now()};
    s.put(updated);await end;return updated;
  }catch(e){try{tx.abort();}catch{}await end.catch(()=>{});throw e;}
}
export async function appendBlock(db,id,start,samples){
  if(!(samples instanceof Float32Array)||!samples.length||samples.length>16000||
     samples.some(x=>!Number.isFinite(x))) throw new Error("Invalid PCM block");
  const tx=db.transaction(["sessions","blocks"],"readwrite",{durability:"strict"}),end=done(tx);
  try{
    const ss=tx.objectStore("sessions"),old=await request(ss.get(id));
    if(!old||old.captureEnded||old.capturedSamples!==start)throw new Error("PCM checkpoint gap");
    if(start+samples.length>16000*90*60)throw new Error("90-minute recording limit");
    tx.objectStore("blocks").add({id,start,samples});
    const updated={...old,capturedSamples:start+samples.length,updatedAt:Date.now()};
    ss.put(updated);await end;return updated;
  }catch(e){try{tx.abort();}catch{}await end.catch(()=>{});throw e;}
}
export async function readWindow(db,id,start,end){
  const blocks=await request(db.transaction("blocks").objectStore("blocks").getAll(range(id,Math.floor(start/16000)*16000,end)));
  const out=new Float32Array(end-start);
  let cursor=start;
  for(const b of blocks){
    const from=Math.max(start,b.start),to=Math.min(end,b.start+b.samples.length);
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
export async function commitResult(db,id,window,result){
  const tx=db.transaction(["sessions","results"],"readwrite",{durability:"strict"}),end=done(tx);
  try{
    const ss=tx.objectStore("sessions"),old=await request(ss.get(id)),expected=old&&nextWindow(old);
    if(!expected||expected.start!==window.start||expected.end!==window.end)throw new Error("Result checkpoint mismatch");
    tx.objectStore("results").add({...result,id,start:window.start,end:window.end});
    const updated={...old,nextStart:window.nextStart,coveredEnd:window.end,updatedAt:Date.now()};
    ss.put(updated);await end;return updated;
  }catch(e){try{tx.abort();}catch{}await end.catch(()=>{});throw e;}
}
export async function deleteSession(db,id){
  const tx=db.transaction(["sessions","blocks","results"],"readwrite",{durability:"strict"}),end=done(tx);
  tx.objectStore("sessions").delete(id);
  for(const name of ["blocks","results"])tx.objectStore(name).delete(range(id));
  await end;
}
export async function exportWav(db,id){
  const s=await getSession(db,id);
  if(!s||!s.capturedSamples)throw new Error("No saved audio");
  const parts=[wavHeader(s.capturedSamples)];
  let cursor=0;
  await new Promise((resolve,reject)=>{
    const req=db.transaction("blocks").objectStore("blocks").openCursor(range(id));
    req.onerror=()=>reject(req.error);
    req.onsuccess=()=>{
      const c=req.result;
      if(!c){cursor===s.capturedSamples?resolve():reject(new Error("PCM export incomplete"));return;}
      if(c.value.start!==cursor){reject(new Error("PCM gap"));return;}
      cursor+=c.value.samples.length;parts.push(pcm16(c.value.samples));c.continue();
    };
  });
  return new Blob(parts,{type:"audio/wav"});
}

export async function checkpointAudio(db,id,start,length){
  const tx=db.transaction("sessions","readwrite",{durability:"strict"}),end=done(tx),ss=tx.objectStore("sessions");
  try{
    const old=await request(ss.get(id));
    if(!old||old.captureEnded||old.capturedSamples!==start||!Number.isSafeInteger(length)||length<1||
      length>16000||start+length>16000*90*60)throw new Error("PCM checkpoint gap/limit");
    const updated={...old,capturedSamples:start+length,updatedAt:Date.now()};
    ss.put(updated);await end;return updated;
  }catch(e){try{tx.abort();}catch{}await end.catch(()=>{});throw e;}
}
