// Cache application/runtime code only. Meeting audio, transcripts, model weights,
// arbitrary URLs and non-GET requests are never copied into this cache.
const CACHE='speechlab-static-v6';
const ASSETS=['index.html','ui-a.css','ui-a.js','app.js','app-core.js','compact.js','compact.css','folder-save.js',
  'meeting-analysis.js','meeting-ui.js','live-transcription.mjs','live-transcription-core.mjs',
  'live-transcription-store.mjs','live-transcription-archive.mjs','live-transcription-session-worker.mjs',
  'live-transcription-worklet.js','transcription-worker.js','transcription-runtime.js','transcription-engine.js',
  'favicon.ico','favicon-32.png','favicon-192.png','apple-touch-icon.png','site.webmanifest'];
// Match the build-qualified URLs used by index.html and the runtime loaders.
const VERSIONS={
  'app.js':'ui-a-20261217-01',
  'ui-a.css':'ui-a-20261217-02',
  'ui-a.js':'ui-a-20261217-01',
  'app-core.js':'ui-a-20261217-01',
  'compact.js':'compact-20261111-01',
  'compact.css':'compact-20261111-01',
  'folder-save.js':'speechlab-live-20261206-03',
  'meeting-analysis.js':'meeting-summary-20261124-02',
  'meeting-ui.js':'speechlab-live-20261206-01',
  'transcription-worker.js':['speechlab-live-20261206-01','video-isolated-20261109'],
  'transcription-runtime.js':['speechlab-live-20261202-01','v1.6.4-20261021-01'],
  'transcription-engine.js':'v1.6.4-20261021-01',
};
const FALLBACK_TIMEOUT_MS=2000;
const scope=new URL('./',self.location.href);
const paths=new Set(ASSETS.map(p=>new URL(p,scope).pathname));
const index=new URL('index.html',scope).href;
const versioned=Object.entries(VERSIONS).flatMap(([path,builds])=>[builds].flat().map(build=>path+'?build='+build));
self.addEventListener('install',event=>event.waitUntil((async()=>{
  const cache=await caches.open(CACHE);
  await Promise.all([...ASSETS,...versioned].map(async p=>{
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
  let key,revisioned=false,cdn=false;
  if(url.origin===scope.origin){
    if(req.mode==='navigate'&&(url.pathname===scope.pathname||url.pathname===new URL(index).pathname)){
      key=index; // The same offline shell supports the live=0 navigation option.
    }else{
      if(!paths.has(url.pathname))return;
      key=url.href; // Do not substitute a cached response for another build.
      revisioned=url.searchParams.has('build');
    }
  }else if(url.origin==='https://cdn.jsdelivr.net'&&url.pathname.startsWith('/npm/')&&
    (/\.(?:m?js|wasm)$/.test(url.pathname)||url.pathname.endsWith('/+esm'))){
    key=url.href;
    cdn=true;
  }else return;
  if(url.origin===scope.origin&&req.headers.has('range'))return;
  event.respondWith((async()=>{
    let cache,cached;
    try{cache=await caches.open(CACHE);cached=await cache.match(key);}catch{/* network still works */}
    // Installed versioned CSS/JS is ready without waiting for an unreliable connection.
    if(revisioned&&cached)return cached;
    const controller=cached?new AbortController():null;
    const timeout=controller?setTimeout(()=>controller.abort(),FALLBACK_TIMEOUT_MS):null;
    try{
      const response=controller?await fetch(req,{signal:controller.signal}):await fetch(req);
      // Keep the local precache as a coherent install snapshot, not a rolling mix
      // of responses from different releases. Runtime CDN caching stays URL-exact.
      if(response.ok&&cdn&&cache){
        const write=cache.put(key,response.clone()).catch(()=>{});
        event.waitUntil(write);
      }
      return response.ok||!cached?response:cached;
    }catch(error){if(cached)return cached;throw error;}
    finally{if(timeout!==null)clearTimeout(timeout);}
  })());
});
