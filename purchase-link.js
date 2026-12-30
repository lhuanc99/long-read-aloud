// The preview remains the default. A live link appears only when the backend
// is healthy; article text is transferred once through same-tab sessionStorage.
(async()=>{try{
  const response=await fetch('/api/live-orders/config',{cache:'no-store'}),config=await response.json();
  if(!config.enabled)return;
  const link=document.getElementById('downloadPricing'),entry=document.getElementById('livePurchaseLink');
  if(entry){entry.hidden=false;entry.textContent=config.acceptNew?'购买 MP3 下载':'查询或找回下载订单';}
  if(link){link.target='_self';link.removeAttribute('rel');link.href='/purchase.html';link.textContent=config.acceptNew?'购买 MP3 下载 / 找回订单':'查询或找回下载订单';const old=document.getElementById('mp3Generate'),status=document.getElementById('mp3Status');if(old)old.hidden=true;if(status)status.hidden=true;
    link.addEventListener('click',event=>{event.preventDefault();if(config.acceptNew){try{sessionStorage.setItem('reader-live-draft-v1',JSON.stringify({text:document.getElementById('articleInput').value,voice:document.getElementById('voiceInput').value,speed:document.getElementById('speedInput').value}));}catch{}}location.assign('/purchase.html');});
  }
}catch{}})();
