// Dedicated storage worker: OPFS PCM + IndexedDB checkpoint; IndexedDB-only
// fallback is chosen once at session creation. Never transmit audio.
import * as dbs from "./live-transcription-store.mjs";
import {wavHeader,pcm16} from "./live-transcription-core.mjs";
let db=null,session=null,handle=null,port=null,failed=false,tail=Promise.resolve();
const RATE=16000,MAX=RATE*90*60;
const notify=(event,payload={})=>self.postMessage({type:"event",event,...payload});
function enqueue(fn){
  const task=tail.then(fn);
  tail=task.catch(()=>{});
  return task;
}
async function database(){return db||(db=await dbs.openStore());}
async function root(){
  if(!navigator.storage?.getDirectory)throw new Error("OPFS unavailable");
  return (await navigator.storage.getDirectory()).getDirectoryHandle("speechlab-live-v2",{create:true});
}
function fileName(id){
  if(!/^[a-f0-9-]{36}$/i.test(id))throw new Error("Invalid session id");
  return id+".f32";
}
async function closeHandle(){if(handle){try{handle.close();}finally{handle=null;}}}
async function openAudio(s,create){
  const dir=await root(),fh=await dir.getFileHandle(fileName(s.id),{create});
  if(!fh.createSyncAccessHandle)throw new Error("OPFS sync handle unavailable");
  handle=await fh.createSyncAccessHandle();
  const expected=s.capturedSamples*4;
  if(handle.getSize()<expected){await closeHandle();throw new Error("Saved OPFS audio is shorter than its checkpoint");}
  if(handle.getSize()>expected){handle.truncate(expected);handle.flush();}
}
async function create(s){
  if(session)throw new Error("Storage session already open");
  await database();
  const draft={...s,capturedSamples:0,coveredEnd:0,nextStart:0,captureEnded:false,updatedAt:Date.now(),backend:"opfs"};
  try{await openAudio(draft,true);}
  catch(e){await closeHandle();draft.backend="idb";draft.storageWarning="OPFS unavailable; using IndexedDB PCM: "+String(e.message||e);
    try{await (await root()).removeEntry(fileName(s.id));}catch{}}
  try{session=await dbs.createSession(db,draft);return session;}
  catch(e){await closeHandle();if(draft.backend==="opfs"){try{await (await root()).removeEntry(fileName(s.id));}catch{}}throw e;}
}
async function resume(id){
  if(session)throw new Error("Storage session already open");
  await database();
  const s=await dbs.getSession(db,id);
  if(!s)throw new Error("Session not found");
  if(s.backend==="opfs")await openAudio(s,false);
  // A reopened browser cannot recover the media stream permission or samples
  // not committed before the crash. It resumes inference over saved audio.
  session=s.captureEnded?s:await dbs.updateSession(db,id,{captureEnded:true,interrupted:true});
  return session;
}
async function append(start,buffer){
  if(!session||session.captureEnded||failed)throw new Error("Storage closed");
  const pcm=new Float32Array(buffer);
  if(start!==session.capturedSamples||!pcm.length||pcm.length>RATE||start+pcm.length>MAX||
      pcm.some(x=>!Number.isFinite(x)))throw new Error("PCM sequence error");
  if(session.backend==="opfs"){
    const bytes=new Uint8Array(buffer);
    const written=handle.write(bytes,{at:start*4});
    if(written!==bytes.length)throw new Error("Incomplete OPFS write");
    handle.flush();
    session=await dbs.checkpointAudio(db,session.id,start,pcm.length);
  }else session=await dbs.appendBlock(db,session.id,start,pcm);
  notify("saved",{session});
}
async function seal(interrupted=false){
  if(!session)throw new Error("No active session");
  if(!session.captureEnded){
    session=await dbs.updateSession(db,session.id,{captureEnded:true,interrupted:!!interrupted});
  }
  notify("ended",{session});
  return session;
}
function attach(p){
  if(port||!session||session.captureEnded)throw new Error("Capture already attached or ended");
  port=p;
  port.onmessage=({data})=>{
    if(failed)return;
    const task=enqueue(async()=>{
      if(failed)return;
      if(data.type==="block")await append(data.start,data.buffer);
      else if(data.type==="end"){
        if(data.samples!==session.capturedSamples)throw new Error("Missing final PCM block");
        await seal(!!data.limit);
        if(data.limit)notify("limit");
      }
    });
    task.catch(e=>{failed=true;notify("storage-error",{message:String(e.message||e),session});});
  };
  port.start();
}
async function read(start,end){
  if(!session||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<=start||end>session.capturedSamples||end-start>29*RATE)throw new Error("Invalid read window");
  if(session.backend!=="opfs")return (await dbs.readWindow(db,session.id,start,end)).buffer;
  const buffer=new ArrayBuffer((end-start)*4),bytes=new Uint8Array(buffer);
  if(handle.read(bytes,{at:start*4})!==bytes.length)throw new Error("Incomplete OPFS read");
  return buffer;
}
async function wav(){
  if(!session?.captureEnded)throw new Error("Stop recording before exporting");
  if(!session.capturedSamples)throw new Error("No saved audio");
  if(session.backend!=="opfs")return dbs.exportWav(db,session.id);
  const parts=[wavHeader(session.capturedSamples)];
  for(let start=0;start<session.capturedSamples;start+=RATE*10){
    const end=Math.min(start+RATE*10,session.capturedSamples);
    parts.push(pcm16(new Float32Array(await read(start,end))));
  }
  return new Blob(parts,{type:"audio/wav"});
}
self.onmessage=({data:m})=>{
  const id=m.id;
  enqueue(async()=>{
    let output=null;
    switch(m.type){
      case "list":output=await dbs.listSessions(await database());break;
      case "create":output=await create(m.session);break;
      case "resume":output=await resume(m.sessionId);break;
      case "attach":attach(m.port);break;
      case "read":output=await read(m.start,m.end);break;
      case "results":output=await dbs.listResults(await database(),session.id);break;
      case "commit":session=await dbs.commitResult(db,session.id,m.window,m.result);output=session;break;
      case "config":session=await dbs.updateSession(db,session.id,{config:m.config});output=session;break;
      case "seal":output=await seal(m.interrupted);break;
      case "wav":output=await wav();break;
      case "remove":{
        if(session)throw new Error("Close active session first");
        const s=await dbs.getSession(await database(),m.sessionId);
        if(s?.backend==="opfs"){
          try{await (await root()).removeEntry(fileName(s.id));}
          catch(e){if(e.name!=="NotFoundError")throw e;}
        }
        await dbs.deleteSession(db,m.sessionId);break;
      }
      case "close":port?.close();port=null;await closeHandle();db?.close();db=null;session=null;break;
      default:throw new Error("Unknown storage request");
    }
    self.postMessage({type:"response",id,output},output instanceof ArrayBuffer?[output]:[]);
  }).catch(e=>self.postMessage({type:"error",id,message:String(e.message||e)}));
};
