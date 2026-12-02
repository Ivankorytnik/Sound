// Original MediaRecorder bytes, never decoded/re-encoded for archiving.
import {getSession,updateSession} from './live-transcription-store.mjs';
async function handle(id,create=false,index=0){
  const root=await navigator.storage.getDirectory();
  const dir=await root.getDirectoryHandle('speechlab-originals',{create:true});
  return dir.getFileHandle(`${id}${index?`-${index}`:''}.audio`,{create});
}
export async function appendOriginal(db,id,blob){
  const s=await getSession(db,id),index=s.archiveIndex||0;
  const archives=s.archives||[{index:0,bytes:s.originalBytes||0,mime:s.originalMime}];
  const part=archives[index]||{index,bytes:0,mime:blob.type};
  const offset=part.bytes;
  const file=await handle(id,true,index);
  const bytes=new Uint8Array(await blob.arrayBuffer());
  // Dedicated Worker only: append in place, avoiding a full-file copy every second.
  const writer=await file.createSyncAccessHandle();
  try{
    writer.truncate(offset);
    let written=0;
    while(written<bytes.length){
      const n=writer.write(bytes.subarray(written),{at:offset+written});
      if(!n)throw new Error('OPFS write made no progress');
      written+=n;
    }
    writer.flush();
  }finally{writer.close();}
  // Metadata is published only after close has committed the file.
  archives[index]={...part,bytes:offset+blob.size,mime:blob.type||part.mime};
  return updateSession(db,id,{archives,originalBytes:archives.reduce((n,p)=>n+p.bytes,0),originalMime:blob.type||s.originalMime});
}
export async function originalFile(db,id,index){
  const s=await getSession(db,id);
  index??=s?.archiveIndex||0;
  const part=s?.archives?.[index]||{bytes:s?.originalBytes,mime:s?.originalMime};
  if(!part.bytes)throw new Error('Исходное аудио ещё не сохранено.');
  const file=await (await handle(id,false,index)).getFile();
  if(file.size<part.bytes)throw new Error('Исходное аудио повреждено: файл короче контрольной точки.');
  // A File backed by OPFS may become unreadable after the next append. Only an
  // explicit download/preview makes this immutable snapshot (never every block).
  return new Blob([await file.slice(0,part.bytes).arrayBuffer()],{type:part.mime});
}
