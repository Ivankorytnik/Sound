// Cache application/runtime code only. Meeting audio, transcripts, model weights,
// arbitrary URLs and non-GET requests are never copied into this cache.
const CACHE='speechlab-static-v3';
const ASSETS=['index.html','app.js','app-core.js','compact.js','compact.css','folder-save.js',
  'meeting-analysis.js','meeting-ui.js','live-transcription.mjs','live-transcription-core.mjs',
  'live-transcription-store.mjs','live-transcription-archive.mjs','live-transcription-session-worker.mjs',
  'live-transcription-worklet.js','transcription-worker.js','transcription-runtime.js','transcription-engine.js',
  'favicon.ico','favicon-32.png','favicon-192.png','apple-touch-icon.png','site.webmanifest'];
const scope=new URL('./',self.location.href);
const paths=new Set(ASSETS.map(p=>new URL(p,scope).pathname));
self.addEventListener('install',event=>event.waitUntil((async()=>{
  const cache=await caches.open(CACHE);
  await Promise.all(ASSETS.map(async p=>{
    const url=new URL(p,scope),response=await fetch(url,{cache:'reload'});
    if(!response.ok)throw new Error(`Offline asset unavailable: ${p}`);
    await cache.put(url,response);
  }));
  await self.skipWaiting();
})()));
self.addEventListener('activate',event=>event.waitUntil((async()=>{
  for(const name of await caches.keys())if(name.startsWith('speechlab-static-')&&name!==CACHE)await caches.delete(name);
  await self.clients.claim();
})()));
self.addEventListener('fetch',event=>{
  const req=event.request,url=new URL(req.url);
  if(req.method!=='GET')return;
  if(url.searchParams.get('offline')==='0')return;
  let key;
  if(url.origin===scope.origin){
    const path=url.pathname===scope.pathname?new URL('index.html',scope).pathname:url.pathname;
    if(!paths.has(path))return;
    key=new URL(path,scope).href;
  }else if(url.origin==='https://cdn.jsdelivr.net'&&url.pathname.startsWith('/npm/')&&
    (/\.(?:m?js|wasm)$/.test(url.pathname)||url.pathname.endsWith('/+esm'))){
    key=url.href;
  }else return;
  // Online code always wins. The cache is a fallback, not a version pin.
  event.respondWith((async()=>{
    const cache=await caches.open(CACHE);
    try{
      const response=await fetch(req);
      if(response.ok){await cache.put(key,response.clone()).catch(()=>{});return response;}
      return (await cache.match(key))||response;
    }catch(error){const cached=await cache.match(key);if(cached)return cached;throw error;}
  })());
});
