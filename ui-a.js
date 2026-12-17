(() => {
  'use strict';
  const cards = new Map([...document.querySelectorAll('.sl-status[data-status]')].map(el=>[el.dataset.status,el]));
  const nav = document.querySelectorAll('.sl-nav a, .sl-brand');
  let locked = false;
  function show(key, values) {
    const card = cards.get(key);
    if (!card || !values) return;
    const [label,tone,detail] = values;
    const val=card.querySelector('.sl-value'), desc=card.querySelector('small');
    if(val.textContent!==label)val.textContent=label;
    if(desc.textContent!==detail)desc.textContent=detail;
    if(card.dataset.tone!==tone)card.dataset.tone=tone;
  }
  function update() {
    const snapshot = window.SpeechLabUiSnapshot?.();
    if (!snapshot) return;
    for (const key of cards.keys()) show(key,snapshot[key]);
    locked=!!snapshot.locked;
    nav.forEach(link=>{
      if(link.getAttribute('aria-current')==='page') return;
      if(locked)link.setAttribute('aria-disabled','true');
      else link.removeAttribute('aria-disabled');
    });
  }
  nav.forEach(link=>link.addEventListener('click',event=>{
    if(window.SpeechLabUiSnapshot?.()?.locked || locked){
      event.preventDefault();
      const card=cards.get('record');
      card?.scrollIntoView({block:'nearest'});
      const notice=document.getElementById('sl-nav-notice');
      if(notice){notice.hidden=false;clearTimeout(notice._timer);notice._timer=setTimeout(()=>notice.hidden=true,4000);}
    }
  }));
  const message=document.createElement('p');message.id='sl-nav-notice';message.className='sl-nav-notice';message.role='status';message.hidden=true;message.textContent='Сначала завершите текущую запись или обработку.';
  document.querySelector('.sl-statuses')?.after(message);
  let timer=setInterval(update,250);
  window.addEventListener('pagehide',()=>{clearInterval(timer);timer=null;});
  window.addEventListener('pageshow',event=>{if(event.persisted&&!timer){update();timer=setInterval(update,250);}});
  update();
})();
