import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname} from 'node:path';
export const root=resolve(import.meta.dirname,'..');
export async function serve({mock=false,port=8770,archiveBarrier=false}={}){
  const control={fail:false,loads:[],inferenceDelay:0,holdArchiveCommit:false,archiveCommitBlocked:false,staticFailures:new Map(),staticHits:[]};
  const server=createServer(async(req,res)=>{
    try{
      const url=new URL(req.url,'http://localhost');
      if(url.pathname==='/test-engine-load'){control.loads.push(JSON.parse(url.searchParams.get('candidate')));res.end('ok');return;}
      if(url.pathname==='/test-engine-infer'){
        if(control.inferenceDelay)await new Promise(resolve=>setTimeout(resolve,control.inferenceDelay));
        res.setHeader('Content-Type','application/json');res.end(JSON.stringify({fail:control.fail}));return;
      }
      if(archiveBarrier&&url.pathname==='/test-archive-commit'){
        if(control.holdArchiveCommit){control.archiveCommitBlocked=true;return;}
        res.end('ok');return;
      }
      if(mock&&url.pathname==='/transcription-engine.js'){
        res.setHeader('Content-Type','text/javascript');res.end(`self.onmessage=async({data})=>{
          if(data.type==='load'){await fetch('/test-engine-load?candidate='+encodeURIComponent(JSON.stringify(data.candidate)));postMessage({type:'response',id:data.id,output:null});return;}
          const {fail}=await (await fetch('/test-engine-infer')).json();
          if(fail){postMessage({type:'failure',id:data.id,message:'Injected inference failure'});return;}
          postMessage({type:'response',id:data.id,output:{text:'Контрольный фрагмент успешно распознан.',chunks:[{text:'Контрольный фрагмент успешно распознан.',timestamp:[0,new Float32Array(data.audioBuffer).length/16000]}]}});
        };`);return;
      }
      const staticFailure=control.staticFailures.get(url.pathname+url.search)??control.staticFailures.get(url.pathname);
      if(staticFailure){
        control.staticHits.push(url.pathname+url.search);
        if(staticFailure==='stall')return; // Client timeout closes this response.
        res.writeHead(staticFailure);res.end();return;
      }
      const path=resolve(root,'.'+decodeURIComponent(url.pathname==='/'?'/index.html':url.pathname));
      if(!path.startsWith(root))throw new Error('path');
      res.setHeader('Content-Type',({'.mjs':'text/javascript','.js':'text/javascript','.html':'text/html','.css':'text/css','.ogg':'audio/ogg','.wav':'audio/wav'})[extname(path)]||'application/octet-stream');
      let body=await readFile(path);
      if(archiveBarrier&&url.pathname==='/live-transcription-store.mjs')body=body.toString().replace('export async function commitArchive(db,id,index,offset,size,hash,mime){','export async function commitArchive(db,id,index,offset,size,hash,mime){ await fetch("/test-archive-commit");');
      res.end(body);
    }catch{res.writeHead(404);res.end();}
  });
  await new Promise(r=>server.listen(port,'127.0.0.1',r));
  return {server,control,url:`http://127.0.0.1:${port}`};
}
