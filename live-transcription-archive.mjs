// Original MediaRecorder bytes, never decoded/re-encoded for archiving.
import {getSession,commitArchive,listArchiveChunks} from './live-transcription-store.mjs';
const checksum=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))).map(v=>v.toString(16).padStart(2,'0')).join('');
let openWriter=null;
export function closeOriginalWriter(){
  if(openWriter){const current=openWriter;openWriter=null;current.writer.close();}
}
async function writerFor(id,index,offset){
  if(openWriter?.id===id&&openWriter.index===index)return openWriter.writer;
  closeOriginalWriter();
  const file=await handle(id,offset===0,index),writer=await file.createSyncAccessHandle();
  openWriter={id,index,writer};return writer;
}
async function handle(id,create=false,index=0){
  const root=await navigator.storage.getDirectory();
  const dir=await root.getDirectoryHandle('speechlab-originals',{create:true});
  return dir.getFileHandle(`${id}${index?`-${index}`:''}.audio`,{create});
}
export async function appendOriginal(db,id,blob){
  if(!blob.size)return getSession(db,id);
  if(blob.size>64*1048576)throw new Error('Archive block exceeds 64 MiB');
  const s=await getSession(db,id),index=s.archiveIndex||0;
  const archives=s.archives||[{index:0,bytes:s.originalBytes||0,mime:s.originalMime}];
  const part=archives[index]||{index,bytes:0,mime:blob.type};
  const offset=part.bytes;
  const bytes=new Uint8Array(await blob.arrayBuffer());
  const hash=await checksum(bytes);
  // Dedicated Worker only: append in place, avoiding a full-file copy every second.
  const writer=await writerFor(id,index,offset);
  try{
    const size=writer.getSize();
    if(size<offset)throw new Error('Исходное аудио повреждено: файл короче контрольной точки.');
    if(size>offset)writer.truncate(offset);
    let written=0;
    while(written<bytes.length){
      const n=writer.write(bytes.subarray(written),{at:offset+written});
      if(!n)throw new Error('OPFS write made no progress');
      written+=n;
    }
    writer.flush();
    if(writer.getSize()!==offset+bytes.length)throw new Error('OPFS did not persist the complete archive block');
    // flush() persists bytes before metadata; retain one handle across blocks.
    // Closing/reopening on every block can stall during sustained OPFS writes.
    return await commitArchive(db,id,index,offset,blob.size,hash,blob.type||part.mime);
  }catch(error){closeOriginalWriter();throw error;}
}
async function checkedPart(db,id,index,part,checkpointChunks){
  closeOriginalWriter();
  const file=await (await handle(id,false,index)).getFile();
  if(file.size<part.bytes)throw new Error('Исходное аудио повреждено: файл короче контрольной точки.');
  const chunks=checkpointChunks??await listArchiveChunks(db,id,index);
  let cursor=part.checksumStart??part.bytes;
  if(!Number.isSafeInteger(cursor)||cursor<0||cursor>part.bytes)throw new Error('Invalid archive checksum range');
  for(const chunk of chunks){
    if(chunk.id!==id||chunk.index!==index||chunk.offset!==cursor||!Number.isSafeInteger(chunk.size)||chunk.size<=0||chunk.size>64*1048576||cursor+chunk.size>part.bytes)throw new Error('Archive checksum checkpoint gap');
    if(await checksum(await file.slice(cursor,cursor+chunk.size).arrayBuffer())!==chunk.hash)throw new Error('Исходное аудио повреждено: контрольная сумма SHA-256 не совпадает.');
    cursor+=chunk.size;
  }
  if(cursor!==part.bytes)throw new Error('Archive checksum checkpoint incomplete');
  return file;
}
export async function verifyOriginals(db,id){
  const s=await getSession(db,id),parts=s.archives||[{index:0,bytes:s.originalBytes||0,mime:s.originalMime}];
  let verifiedBytes=0,legacyBytes=0,totalBytes=0;
  for(const [index,part] of parts.entries()){
    if(part.index!==index||!Number.isSafeInteger(part.bytes)||part.bytes<0)throw new Error('Invalid archive part metadata');
    totalBytes+=part.bytes;
    if(!part.bytes)continue;
    await checkedPart(db,id,part.index,part);
    const legacy=part.checksumStart??part.bytes;
    legacyBytes+=legacy;verifiedBytes+=part.bytes-legacy;
  }
  if(totalBytes!==(s.originalBytes||0))throw new Error('Archive byte total does not match checkpoint');
  return {status:legacyBytes?'legacy-length-only':verifiedBytes?'verified':'empty',verifiedBytes,legacyBytes};
}
export async function originalFile(db,id,index,checkpoint){
  const s=await getSession(db,id);
  index??=s?.archiveIndex||0;
  const current=s?.archives?.[index]??(index===0&&!s?.archives?{index:0,bytes:s?.originalBytes,mime:s?.originalMime}:null);
  const part=checkpoint?.part??current;
  if(!part?.bytes)throw new Error('Исходное аудио ещё не сохранено.');
  if(checkpoint&&(!current||part.index!==index||!Number.isSafeInteger(part.bytes)||part.bytes<=0||part.bytes>current.bytes||!Array.isArray(checkpoint.chunks)))throw new Error('Invalid original export checkpoint');
  // Use the frozen manifest, not checksums for bytes appended after the JSON snapshot.
  const file=await checkedPart(db,id,index,part,checkpoint?.chunks);
  // A File backed by OPFS may become unreadable after the next append. Only an
  // explicit download/preview makes this immutable snapshot (never every block).
  return new Blob([await file.slice(0,part.bytes).arrayBuffer()],{type:part.mime});
}
