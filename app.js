(() => {
  'use strict';
  window.SpeechLabOfflineReady=(async()=>{
    if(!window.isSecureContext||!('serviceWorker' in navigator))return false;
    if(new URLSearchParams(location.search).get('offline')==='0'){
      for(const r of await navigator.serviceWorker.getRegistrations()){
        if(r.scope===new URL('./',document.baseURI).href&&r.active?.scriptURL.endsWith('/speechlab-offline-sw.js'))await r.unregister();
      }
      return false;
    }
    await navigator.serviceWorker.register('./speechlab-offline-sw.js');
    await navigator.serviceWorker.ready;
    if(!navigator.serviceWorker.controller)await new Promise(resolve=>{
      const done=()=>{clearTimeout(timer);navigator.serviceWorker.removeEventListener('controllerchange',done);resolve();};
      const timer=setTimeout(done,5000);navigator.serviceWorker.addEventListener('controllerchange',done);
    });
    return !!navigator.serviceWorker.controller;
  })().catch(()=>false);
  const core = document.createElement('script');
  core.src = './app-core.js?build=speechlab-live-20261201-01';
  core.defer = true;
  core.addEventListener('load', () => {
    const folder = document.createElement('script');
    folder.src = './folder-save.js?build=meeting-summary-20261124-02';
    folder.defer = true;
    document.head.appendChild(folder);
  }, { once: true });
  document.head.appendChild(core);
})();
